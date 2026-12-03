package codexapp

import (
	"bytes"
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"sync"
	"unicode/utf8"
)

// Retain used IDs (including non-turn requests) so a delayed duplicate response
// cannot satisfy a new request. The cap counts string IDs and noncontiguous
// numeric ranges. A stock client can issue consecutive numeric IDs indefinitely.
const maxTUIRequestIDs = 16384
const maxTUIPending = 128

// TUIObservationLost is a local-only fence for an outbound frame whose
// mutation cannot be safely correlated. The callback is opened before its
// first byte is forwarded and closed after its final write (or failure).
const TUIObservationLost = "pocketctl/tui/observationLost"

type tuiTracker struct {
	disabled bool
	mu       sync.Mutex
	begin    func(string, json.RawMessage) func(json.RawMessage)
	seen     map[string]bool
	numeric  []tuiNumericRange
	pending  map[string]func(json.RawMessage)
}

func newTUITracker(begin func(string, json.RawMessage) func(json.RawMessage)) *tuiTracker {
	return &tuiTracker{begin: begin, seen: make(map[string]bool), pending: make(map[string]func(json.RawMessage))}
}

// tuiObject rejects ambiguous envelope keys. App Server sends one object per text message.
func tuiObject(data []byte) (map[string]json.RawMessage, bool) {
	if !utf8.Valid(data) || !json.Valid(data) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	t, _ := d.Token()
	if t != json.Delim('{') {
		return nil, false
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil, false
		}
		key, ok := t.(string)
		if !ok {
			return nil, false
		}
		if _, exists := fields[key]; exists {
			return nil, false
		}
		var raw json.RawMessage
		if d.Decode(&raw) != nil {
			return nil, false
		}
		fields[key] = raw
	}
	return fields, true
}

// Reject duplicate keys throughout proof-bearing inputs and results. The raw
// payload still goes through unchanged, including future protocol extensions.
func uniqueTUIValue(d *json.Decoder) bool {
	t, err := d.Token()
	if err != nil {
		return false
	}
	switch t {
	case json.Delim('{'):
		keys := make(map[string]bool)
		for d.More() {
			t, err := d.Token()
			k, ok := t.(string)
			if err != nil || !ok || keys[k] {
				return false
			}
			keys[k] = true
			if !uniqueTUIValue(d) {
				return false
			}
		}
	case json.Delim('['):
		for d.More() {
			if !uniqueTUIValue(d) {
				return false
			}
		}
	default:
		return true
	}
	_, err = d.Token()
	return err == nil
}

func validTUIObject(raw json.RawMessage) bool {
	if len(raw) == 0 || raw[0] != '{' {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	return uniqueTUIValue(d)
}

func (t *tuiTracker) disable() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.disableLocked()
}

func (t *tuiTracker) shouldInspect(fromTUI bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.begin != nil && (fromTUI || len(t.pending) > 0)
}

func (t *tuiTracker) cancelPending() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cancelPendingLocked()
}

func (t *tuiTracker) disableLocked() {
	t.disabled = true
	t.cancelPendingLocked()
	clear(t.seen)
	t.numeric = nil
}

func (t *tuiTracker) cancelPendingLocked() {
	for key, done := range t.pending {
		delete(t.pending, key)
		done(nil)
	}
}

func (t *tuiTracker) opaque() func(json.RawMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.opaqueLocked()
}

func (t *tuiTracker) opaqueLocked() func(json.RawMessage) {
	t.disableLocked()
	if t.begin == nil {
		return nil
	}
	return t.begin(TUIObservationLost, json.RawMessage(`{}`))
}

func (t *tuiTracker) request(data []byte) func(json.RawMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.begin == nil {
		return nil
	}
	fields, ok := tuiObject(data)
	if !ok {
		return t.opaqueLocked()
	}
	if fields["method"] == nil {
		return nil
	} // reply to a server-initiated request
	var method string
	if json.Unmarshal(fields["method"], &method) != nil {
		return t.opaqueLocked()
	}
	mutation := false
	switch method {
	case "thread/start", "thread/resume", "thread/fork", "thread/inject_items", "thread/queue/add", "thread/queue/update", "turn/start", "turn/startIfIdle", "turn/steer":
		mutation = true
	}
	if fields["id"] == nil {
		if mutation {
			return t.opaqueLocked()
		}
		return nil
	}
	if t.disabled {
		switch method {
		case TUIObservationLost, "thread/read", "thread/list", "thread/loaded/list", "thread/turns/list", "account/read", "account/rateLimits/read", "model/list", "config/read", "skills/list":
			return nil
		}
		// The connection cannot mint more proofs. Its later writes may still
		// overlap accepted turns on this shared runtime.
		return t.opaqueLocked()
	}
	var id RequestID
	if id.UnmarshalJSON(fields["id"]) != nil {
		return t.opaqueLocked()
	}
	key := tuiIDKey(id)
	if !t.rememberID(key) {
		return t.opaqueLocked()
	}
	if !mutation {
		return nil
	}
	if fields["result"] != nil || fields["error"] != nil || !validTUIVersion(fields) || !validTUIObject(fields["params"]) || len(t.pending) >= maxTUIPending {
		return t.opaqueLocked()
	}
	if done := t.begin(method, fields["params"]); done != nil {
		t.pending[key] = done
	}
	return nil
}

type tuiNumericRange struct{ first, last int64 }

// rememberID keeps exact duplicate detection across out-of-order requests.
// Sequential stock client IDs use a single interval for the whole connection.
func (t *tuiTracker) rememberID(key string) bool {
	if key[0] == 's' {
		if len(key) > 256 || t.seen[key] || len(t.seen)+len(t.numeric) >= maxTUIRequestIDs {
			return false
		}
		t.seen[key] = true
		return true
	}
	n, err := strconv.ParseInt(key[2:], 10, 64)
	if err != nil {
		return false
	}
	i := sort.Search(len(t.numeric), func(i int) bool { return t.numeric[i].last >= n })
	if i < len(t.numeric) && t.numeric[i].first <= n {
		return false
	}
	left := i > 0 && n > math.MinInt64 && t.numeric[i-1].last == n-1
	right := i < len(t.numeric) && n < math.MaxInt64 && t.numeric[i].first == n+1
	switch {
	case left && right:
		t.numeric[i-1].last = t.numeric[i].last
		t.numeric = append(t.numeric[:i], t.numeric[i+1:]...)
	case left:
		t.numeric[i-1].last = n
	case right:
		t.numeric[i].first = n
	default:
		if len(t.seen)+len(t.numeric) >= maxTUIRequestIDs {
			return false
		}
		t.numeric = append(t.numeric, tuiNumericRange{})
		copy(t.numeric[i+1:], t.numeric[i:])
		t.numeric[i] = tuiNumericRange{n, n}
	}
	return true
}

func validTUIVersion(fields map[string]json.RawMessage) bool {
	version := fields["jsonrpc"]
	return version == nil || string(version) == `"2.0"`
}

// For a matching response, complete the observer before the client can register
// a dependent request (e.g. turn/start immediately after thread/start).
func (t *tuiTracker) forwardResponse(data []byte, send func() error) error {
	t.mu.Lock()
	if len(t.pending) == 0 {
		t.mu.Unlock()
		return send()
	}
	fields, ok := tuiObject(data)
	if !ok {
		t.cancelPendingLocked()
		t.mu.Unlock()
		return send()
	}
	var id RequestID
	// Server-initiated requests have an independent ID namespace. A mixed
	// request/result envelope cannot acknowledge an outstanding submission.
	mixed := fields["method"] != nil && (fields["result"] != nil || fields["error"] != nil)
	if (fields["method"] != nil && !mixed) || id.UnmarshalJSON(fields["id"]) != nil {
		t.mu.Unlock()
		return send()
	}
	key := tuiIDKey(id)
	done := t.pending[key]
	if done == nil {
		t.mu.Unlock()
		return send()
	}
	defer t.mu.Unlock()
	delete(t.pending, key)
	err := send()
	result := fields["result"]
	if err != nil || mixed || fields["error"] != nil || !validTUIVersion(fields) || !validTUIObject(result) {
		done(nil)
	} else {
		done(result)
	}
	return err
}

// JSON integers -0 and 0 decode to the same native request ID.
func tuiIDKey(id RequestID) string {
	key := id.Key()
	if key == "n:-0" {
		return "n:0"
	}
	return key
}

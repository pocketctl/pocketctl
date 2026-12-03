package session

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Several requests can be forwarded before any of their native ACKs. A
// mixed or concurrent submission cannot claim independent output.
type codexTUIFlight struct {
	generation uint64
	count      int
	ambiguous  bool
	settled    chan struct{}
}

func codexTUIRequestID(thread, turn, client string) string {
	return "codex-tui:" + dialogueSHA(thread+"\x00"+turn+"\x00"+client)
}

// Fast duplicate rejection for recently acknowledged native submissions.
// The durable root also includes the exact native turn, so eviction and
// listener recovery never make distinct turns share an input event ID.
func (r *codexAppServerRuntime) rememberTUIClientID(thread, client string) bool {
	identity := sha256.Sum256([]byte(thread + "\x00" + client))
	if _, seen := r.tuiInputs[identity]; seen {
		return false
	}
	if r.tuiInputs == nil {
		r.tuiInputs = make(map[[32]byte]struct{})
	}
	const limit = 512
	if len(r.tuiRecent) < limit {
		r.tuiRecent = append(r.tuiRecent, identity)
	} else {
		delete(r.tuiInputs, r.tuiRecent[r.tuiNext])
		r.tuiRecent[r.tuiNext] = identity
		r.tuiNext = (r.tuiNext + 1) % limit
	}
	r.tuiInputs[identity] = struct{}{}
	return true
}

type codexTUIDaemonWrite struct {
	epoch     string
	thread    string
	uncertain bool // protected by coordinator.mu
}

func (b *CodexAppServerBackend) watchTUIOverlap(thread string) (*codexTUIDaemonWrite, func()) {
	c := b.coord
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.tuiRuntimeLocked(b.generation) || (runtime.GOOS != "darwin" && runtime.GOOS != "linux") || !strings.HasPrefix(c.runtime.RemoteURI, "unix://") {
		return nil, func() {}
	}
	r := c.runtime
	epoch, valid := agentcontrol.TUIObservationEpoch(r.RemoteURI)
	w := &codexTUIDaemonWrite{thread: thread, epoch: epoch, uncertain: !valid || r.tuiOpaqueWrites != 0 || c.tuiRequests[thread] != nil}
	if r.tuiDaemonWrites == nil {
		r.tuiDaemonWrites = make(map[*codexTUIDaemonWrite]struct{})
	}
	r.tuiDaemonWrites[w] = struct{}{}
	return w, func() { c.mu.Lock(); delete(r.tuiDaemonWrites, w); c.mu.Unlock() }
}

// An opaque frame can target any thread. Fence only writes and unfinished
// receipts present during its forwarding window; completed turns stay pinned.
func (c *codexCoordinator) invalidateTUIObservation(generation uint64) func(json.RawMessage) {
	c.mu.Lock()
	if !c.tuiRuntimeLocked(generation) {
		c.mu.Unlock()
		return nil
	}
	r := c.runtime
	r.tuiOpaqueWrites++
	for w := range r.tuiDaemonWrites {
		w.uncertain = true
	}
	for _, flight := range c.tuiRequests {
		if flight.generation == generation {
			flight.ambiguous = true
		}
	}
	for key, in := range c.dialogueInputs {
		if in.generation == generation && !in.seen && !in.durableCertificate {
			in.uncertain = true
			c.dialogueInputs[key] = in
		}
	}
	c.persistDialogueResolutionLocked()
	c.mu.Unlock()
	var once sync.Once
	end := func() { once.Do(func() { c.mu.Lock(); r.tuiOpaqueWrites--; c.mu.Unlock() }) }
	// A closed control connection is explicitly settled; this upper bound
	// also frees state if the process disappears without delivering cleanup.
	timer := time.AfterFunc(20*time.Second, end)
	return func(json.RawMessage) { timer.Stop(); end() }
}

func (c *codexCoordinator) tuiEpochCurrentLocked(in codexDialogueInput) bool {
	if !in.guardTUIEpoch || in.durableCertificate {
		return true
	}
	epoch, valid := agentcontrol.TUIObservationEpoch(c.runtime.RemoteURI)
	return valid && epoch == in.tuiEpoch
}

type codexTUITurnRequest struct {
	Thread   string          `json:"threadId"`
	Client   string          `json:"clientUserMessageId"`
	Expected string          `json:"expectedTurnId"`
	Input    json.RawMessage `json:"input"`
}

func tuiOrdinaryText(raw json.RawMessage) (string, bool) {
	var items []map[string]json.RawMessage
	if json.Unmarshal(raw, &items) != nil || len(items) != 1 {
		return "", false
	}
	item := items[0]
	for key, value := range item {
		switch key {
		case "type", "text":
		case "text_elements":
			var spans []json.RawMessage
			if json.Unmarshal(value, &spans) != nil || len(spans) != 0 {
				return "", false
			}
		default:
			return "", false
		}
	}
	var kind, text string
	if json.Unmarshal(item["type"], &kind) != nil || kind != "text" || json.Unmarshal(item["text"], &text) != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(text)
	return text, trimmed != "" && !strings.HasPrefix(trimmed, "/") && !strings.HasPrefix(trimmed, "$")
}

func tuiOrdinaryTurn(raw json.RawMessage, r codexTUITurnRequest, cwd string) (string, bool) {
	if !dispatchIdentifier.MatchString(r.Client) {
		return "", false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return "", false
	}
	for name, value := range fields {
		if bytes.Equal(value, []byte("null")) {
			continue
		}
		switch name {
		case "threadId", "clientUserMessageId", "input":
		case "turnTrigger":
			if string(value) != `"user"` {
				return "", false
			}
		case "collaborationMode":
			if !tuiDefaultCollaboration(value, fields["model"]) {
				return "", false
			}
		case "cwd":
			var path string
			if json.Unmarshal(value, &path) != nil || normalizeCwd(path) != normalizeCwd(cwd) {
				return "", false
			}
		case "effort", "model", "summary", "serviceTier", "serviceTierForTurn", "personality", "approvalPolicy", "approvalsReviewer":
			var option string
			if json.Unmarshal(value, &option) != nil {
				return "", false
			}
		default:
			return "", false
		}
	}
	return tuiOrdinaryText(r.Input)
}

// Codex 0.173.0 includes its own Default-mode instructions on subsequent
// submissions. Only the byte-exact stock template is interchangeable with
// the first turn's nil value. A changed template requires fresh verification.
const codexStockDefaultInstructionsSHA = "1042cc643eb0147ca1039b19287c7462ceb297502f7f310d9664ac323a12feca"

// The stock TUI sends default collaboration settings even for plain text.
func tuiDefaultCollaboration(raw, model json.RawMessage) bool {
	var mode struct {
		Mode     string `json:"mode"`
		Settings *struct {
			Model        string  `json:"model"`
			Effort       *string `json:"reasoning_effort"`
			Instructions *string `json:"developer_instructions"`
		} `json:"settings"`
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&mode) != nil || mode.Mode != "default" || mode.Settings == nil {
		return false
	}
	if instructions := mode.Settings.Instructions; instructions != nil && dialogueSHA(*instructions) != codexStockDefaultInstructionsSHA {
		return false
	}
	var selected string
	if len(model) > 0 && json.Unmarshal(model, &selected) != nil {
		return false
	}
	return selected == "" || mode.Settings.Model == selected
}

func (c *codexCoordinator) tuiRuntimeLocked(generation uint64) bool {
	r := c.runtime
	return generation != 0 && c.generation == generation && !c.shuttingDown && !c.teamProject && c.sm != nil && r != nil && r.Client != nil && !r.PrivateStdio && r.Endpoint != "" && r.RemoteURI != ""
}

func tuiInputMethod(method string) bool {
	switch method {
	case "turn/start", "turn/startIfIdle", "turn/steer", "thread/resume", "thread/inject_items", "thread/queue/add", "thread/queue/update":
		return true
	}
	return false
}

// Called before forwarding a mutation. Also fence an ACK whose live turn
// notification is still queued. Persist the fence across daemon restarts.
func (c *codexCoordinator) fenceTUIInputsLocked(thread, expected string) {
	if flight := c.tuiRequests[thread]; flight != nil && flight.generation == c.generation {
		flight.ambiguous = true
	}
	for w := range c.runtime.tuiDaemonWrites {
		if w.thread == thread {
			w.uncertain = true
		}
	}
	changed := false
	for key, in := range c.dialogueInputs {
		if key.thread != thread || in.generation != c.generation || in.seen || in.durableCertificate || in.ambiguous || (expected != "" && expected != key.turn) {
			continue
		}
		in.ambiguous = true
		c.dialogueInputs[key] = in
		changed = true
	}
	if changed {
		c.persistDialogueResolutionLocked()
	}
}

func (c *codexCoordinator) fenceUntrustedTUIRequest(generation uint64, method string, raw json.RawMessage) func(json.RawMessage) {
	return c.observeTUIRequest(generation, method, raw, "", false)
}

// The bridge calls this hook only for its process-bound frontend and an
// acquired thread. It owns the single native send and pairs each callback
// with the corresponding RPC response, including nil on disconnect.
func (c *codexCoordinator) beginTUIRequest(generation uint64, method string, raw json.RawMessage, leaseCwd string) func(json.RawMessage) {
	return c.observeTUIRequest(generation, method, raw, leaseCwd, true)
}

func (c *codexCoordinator) observeTUIRequest(generation uint64, method string, raw json.RawMessage, leaseCwd string, owned bool) func(json.RawMessage) {
	if !tuiInputMethod(method) {
		return nil
	}
	var r codexTUITurnRequest
	if json.Unmarshal(raw, &r) != nil || !dispatchIdentifier.MatchString(r.Thread) {
		return nil
	}
	text, ordinary := tuiOrdinaryTurn(raw, r, leaseCwd)
	ordinary = owned && ordinary && (method == "turn/start" || method == "turn/startIfIdle")
	if _, adopted := c.adoptedThreads.Load(r.Thread); adopted || c.isCodexObserverOrSubagent(r.Thread) {
		ordinary = false
	}
	c.mu.Lock()
	if !c.tuiRuntimeLocked(generation) {
		c.mu.Unlock()
		return nil
	}
	c.fenceTUIInputsLocked(r.Thread, r.Expected)
	if c.tuiRequests == nil {
		c.tuiRequests = make(map[string]*codexTUIFlight)
	}
	flight := c.tuiRequests[r.Thread]
	if flight == nil || flight.generation != generation {
		if flight == nil && len(c.tuiRequests) >= 512 {
			c.mu.Unlock()
			return nil
		}
		flight = &codexTUIFlight{generation: generation, settled: make(chan struct{})}
		c.tuiRequests[r.Thread] = flight
	}
	epoch, valid := agentcontrol.TUIObservationEpoch(c.runtime.RemoteURI)
	for w := range c.runtime.tuiDaemonWrites {
		if w.thread == r.Thread {
			flight.ambiguous = true
		}
	}
	flight.count++
	if !valid || c.runtime.tuiOpaqueWrites != 0 || !ordinary || flight.count != 1 {
		flight.ambiguous = true
	}
	c.mu.Unlock()

	var once sync.Once
	finish := func(result json.RawMessage) {
		once.Do(func() {
			var reply struct {
				Turn struct {
					ID string `json:"id"`
				} `json:"turn"`
			}
			accepted := ordinary && json.Unmarshal(result, &reply) == nil && dispatchIdentifier.MatchString(reply.Turn.ID)
			c.mu.Lock()
			defer c.mu.Unlock()
			defer func() {
				flight.count--
				if flight.count == 0 {
					close(flight.settled)
					if c.tuiRequests[r.Thread] == flight {
						delete(c.tuiRequests, r.Thread)
					}
				}
			}()
			if !accepted || flight.ambiguous || !c.tuiRuntimeLocked(generation) || c.tuiRequests[r.Thread] != flight {
				return
			}
			currentEpoch, valid := agentcontrol.TUIObservationEpoch(c.runtime.RemoteURI)
			if !valid || currentEpoch != epoch {
				return
			}
			if !c.runtime.rememberTUIClientID(r.Thread, r.Client) {
				return
			}
			for key, in := range c.dialogueInputs {
				if key.thread == r.Thread && in.tuiInput && in.generation == generation && in.clientID == r.Client {
					return
				}
			}
			input := UserMessageInput{SessionID: r.Thread, MsgID: r.Client, RequestID: codexTUIRequestID(r.Thread, reply.Turn.ID, r.Client)}
			key := codexDialogueKey{r.Thread, reply.Turn.ID}
			_, existed := c.dialogueInputs[key]
			c.rememberDialogueInputLocked(input, key.turn, logicalCodexTurnID(key.thread, key.turn), text)
			if !existed {
				in := c.dialogueInputs[key]
				in.tuiInput, in.guardTUIEpoch, in.tuiEpoch = true, true, epoch
				c.dialogueInputs[key] = in
			}
			c.persistDialogueResolutionLocked()
		})
	}
	timer := time.AfterFunc(5*time.Second, func() { finish(nil) })
	return func(result json.RawMessage) { timer.Stop(); finish(result) }
}

func (c *codexCoordinator) waitTUIRequest(generation uint64, thread string) {
	c.mu.Lock()
	flight := c.tuiRequests[thread]
	c.mu.Unlock()
	if flight != nil && flight.generation == generation {
		select {
		case <-flight.settled:
		case <-time.After(5 * time.Second):
		}
	}
}

// Preserve the original native item as the one visible user message. No
// watcher text, history record, or inferred client name grants this proof.
func (c *codexCoordinator) attachTUIInput(generation uint64, raw json.RawMessage, event *protocol.DaemonEvent) {
	if event.MemoryNative == nil || !event.MemoryNative.UserRoot {
		return
	}
	key := codexDialogueKey{event.SessionID, event.MemoryNative.RootID}
	c.mu.Lock()
	entry, tracked := c.dialogueInputs[key]
	c.mu.Unlock()
	if !tracked || !entry.tuiInput || entry.generation != generation {
		return
	}
	var params struct {
		Thread string            `json:"threadId"`
		Turn   string            `json:"turnId"`
		Item   codexDialogueItem `json:"item"`
	}
	if json.Unmarshal(raw, &params) != nil || params.Thread != key.thread || params.Turn != key.turn || params.Item.Type != "userMessage" || params.Item.ID != event.PartID || params.Item.ClientID == "" {
		return
	}
	text, ok := tuiOrdinaryText(params.Item.Content)
	if !ok || event.Text != text {
		return
	}
	if entry.restored && !c.recoveredDialogueThread(params.Thread) || c.classifyAdmission(params.Thread) != codexAdmissionUserThread || c.isCodexObserverOrSubagent(params.Thread) {
		return
	}
	if _, adopted := c.adoptedThreads.Load(params.Thread); adopted {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	in, ok := c.dialogueInputs[key]
	if !ok || !in.tuiInput || in.ambiguous || in.uncertain || in.generation != generation || !c.tuiRuntimeLocked(generation) || in.root.TurnID != event.TurnID || in.clientID != params.Item.ClientID || in.promptHash != dialogueSHA(text) {
		return
	}
	if !c.tuiEpochCurrentLocked(in) || in.scope != "" && in.scope != c.dialogueScopeLocked() || !in.recorded.Add(codexDispatchHandoffTTL).After(time.Now()) {
		return
	}
	if in.tuiItem != "" && in.tuiItem != params.Item.ID {
		in.ambiguous = true
		c.dialogueInputs[key] = in
		c.persistDialogueResolutionLocked()
		return
	}
	if in.tuiItem == "" {
		in.tuiItem = params.Item.ID
		c.dialogueInputs[key] = in
		c.persistDialogueResolutionLocked()
	}
	event.RequestID, event.MsgID, event.MemorySource = in.requestID, in.clientID, in.root
}

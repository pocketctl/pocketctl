package codexapp

import (
	"encoding/json"
	"strconv"
	"testing"
)

func TestTUITrackerRejectsUnconfirmedRequests(t *testing.T) {
	const request = `{"id":"a","method":"turn/steer","params":{"threadId":"t"}}`
	for _, tc := range []struct{ name, second, reply string }{
		{"duplicate-id", request, `{"id":"a","result":{"turnId":"t"}}`},
		{"same-id-unrelated-method", `{"id":"a","method":"initialize","params":{}}`, `{"id":"a","result":{"turnId":"t"}}`},
		{"mixed-request-result", "", `{"id":"a","method":"foo","result":{"turnId":"t"}}`},
		{"result-and-error", "", `{"id":"a","result":{"turnId":"t"},"error":null}`},
		{"error", "", `{"id":"a","error":{"code":101}}`},
		{"wrong-id", "", `{"id":"b","result":{"turnId":"t"}}`},
		{"bad-envelope", "", `{"id":"a","id":"b","result":{"turnId":"t"}}`},
		{"ambiguous-result", "", `{"id":"a","result":{"turnId":"t","turnId":"u"}}`},
		{"missing-result", "", `{"id":"a"}`},
		{"scalar-result", "", `{"id":"a","result":true}`},
		{"null-result", "", `{"id":"a","result":null}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls, ends int
			tracker := newTUITracker(func(method string, _ json.RawMessage) func(json.RawMessage) {
				if method == TUIObservationLost {
					return nil
				}
				calls++
				return func(r json.RawMessage) {
					ends++
					if r != nil {
						t.Errorf("unexpected proof %s", r)
					}
				}
			})
			tracker.request([]byte(request))
			if tc.second != "" {
				tracker.request([]byte(tc.second))
			}
			tracker.response([]byte(tc.reply))
			tracker.disable()
			if calls != 1 || ends != 1 {
				t.Fatalf("calls=%d ends=%d", calls, ends)
			}
		})
	}
}

func TestTUITrackerReordersAndSeparatesRequestIDTypes(t *testing.T) {
	got := map[string]string{}
	tracker := newTUITracker(func(method string, _ json.RawMessage) func(json.RawMessage) {
		if method == TUIObservationLost {
			return nil
		}
		return func(raw json.RawMessage) {
			if _, ok := got[method]; ok {
				t.Fatal("duplicate completion", method)
			}
			got[method] = string(raw)
		}
	})
	tracker.request([]byte(`{"id":1,"method":"thread/resume","params":{}}`))
	tracker.request([]byte(`{"id":"1","method":"turn/startIfIdle","params":{}}`))
	tracker.response([]byte(`{"id":"1","result":{"turn":{"id":"b"}}}`))
	tracker.response([]byte(`{"id":1,"result":{"thread":{"id":"a"}}}`))
	tracker.response([]byte(`{"id":1,"result":{"thread":{"id":"wrong"}}}`))
	tracker.request([]byte(`{"id":1,"method":"turn/start","params":{}}`))
	tracker.response([]byte(`{"id":1,"result":{"turn":{"id":"reuse"}}}`))
	tracker.disable()
	if len(got) != 2 || got["thread/resume"] != `{"thread":{"id":"a"}}` || got["turn/startIfIdle"] != `{"turn":{"id":"b"}}` {
		t.Fatal(got)
	}
}

func (t *tuiTracker) response(data []byte) { _ = t.forwardResponse(data, func() error { return nil }) }

func TestTUITrackerWireCannotEmitLocalFence(t *testing.T) {
	tracker := newTUITracker(func(method string, _ json.RawMessage) func(json.RawMessage) {
		t.Fatalf("wire invoked %s", method)
		return nil
	})
	tracker.request([]byte(`{"id":1,"method":"pocketctl/tui/observationLost","params":{}}`))
}

func TestTUITrackerConsecutiveIDsRemainBounded(t *testing.T) {
	tracker := newTUITracker(nil)
	for i := 0; i < 4*maxTUIRequestIDs; i++ {
		if !tracker.rememberID("n:" + strconv.Itoa(i)) {
			t.Fatalf("rejected fresh numeric ID %d", i)
		}
	}
	if len(tracker.numeric) != 1 || len(tracker.seen) != 0 {
		t.Fatal("consecutive IDs used per-request storage")
	}
	if tracker.rememberID("n:42") || !tracker.rememberID("s:42") || tracker.rememberID("s:42") {
		t.Fatal("duplicate detection or ID namespace broken")
	}
}

func TestTUITrackerRemembersDisjointAndExtremeNumbers(t *testing.T) {
	tracker := newTUITracker(nil)
	for _, id := range []string{"2", "4", "3", "1", "-1", "-9223372036854775808", "9223372036854775807", "0", "9223372036854775806", "-9223372036854775807"} {
		if !tracker.rememberID("n:" + id) {
			t.Fatal("fresh", id)
		}
		if tracker.rememberID("n:" + id) {
			t.Fatal("duplicate", id)
		}
	}
	if len(tracker.numeric) != 3 {
		t.Fatal(tracker.numeric)
	}
}

package session

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
)

// Exercise the same follow retry and discovery snapshot that a Relay reconnect
// sees. The native Host sends one old conversation, disconnects, then accepts
// a new prompt on the second connection.
func TestDSHReconnectPreservesNativeActivity(t *testing.T) {
	const id = "native-old"
	promptAt := time.Date(2020, 11, 21, 1, 15, 52, 123000000, time.UTC)
	replyAt := promptAt.Add(2 * time.Second)
	out := make(chan protocol.DaemonEvent, 64)
	resumeLive := make(chan struct{})
	stop := make(chan struct{})
	var connections atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !websocket.IsWebSocketUpgrade(r) {
			_, _ = w.Write([]byte(`{"result":{"ok":true,"value":{}}}`))
			return
		}
		upgrader := websocket.Upgrader{}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer ws.Close()
		var open struct{ Endpoint string }
		if err := ws.ReadJSON(&open); err != nil || open.Endpoint != "session/follow" {
			t.Errorf("opening native follow: %v, %q", err, open.Endpoint)
			return
		}
		snapshot := fmt.Sprintf(`{"type":"item","value":{"type":"snapshot","records":[
			{"type":"event","event":{"type":"assistant/message","seq":1,"time":%d,
			"data":{"turn":1,"step":1,"message":{"id":"answer","content":[{"type":"text","text":"old reply"}]}}}}
		]}}`, replyAt.UnixMilli())
		if err := ws.WriteMessage(websocket.TextMessage, []byte(snapshot)); err != nil {
			t.Error(err)
			return
		}
		if connections.Add(1) == 1 {
			return
		}
		select {
		case <-stop:
			return
		case <-resumeLive:
		}
		live := fmt.Sprintf(`{"type":"item","value":{"type":"event","event":{
			"type":"user/message","seq":2,"time":%d,
			"data":{"id":"new","source":{"kind":"user"},"content":[{"type":"text","text":"new prompt"}]}
		}}}`, time.Now().UnixMilli())
		if err := ws.WriteMessage(websocket.TextMessage, []byte(live)); err != nil {
			t.Error(err)
			return
		}
		<-stop
	}))
	defer server.Close()
	defer close(stop)
	t.Setenv("POCKETCTL_DSH_URL", server.URL)
	sm := NewSessionManager(out)
	defer sm.ShutdownDSH()
	cwd := t.TempDir()
	policy, err := NewCwdPolicy([]string{cwd})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	sm.ensureDSH().attach(dshSummary{SessionID: id, Cwd: cwd, UpdatedAt: promptAt.UnixMilli()}, "terminal")

	next := func(kind string) protocol.DaemonEvent {
		t.Helper()
		deadline := time.After(6 * time.Second)
		for {
			select {
			case e := <-out:
				if e.Type == kind {
					return e
				}
			case <-deadline:
				t.Fatalf("waiting for %s", kind)
			}
		}
	}
	checkActivity := func(e protocol.DaemonEvent, want time.Time) {
		t.Helper()
		if got, err := time.Parse(time.RFC3339Nano, e.LastActivityAt); err != nil || !got.Equal(want) {
			t.Errorf("%s %s activity = %q, want %s", e.Type, e.Status, e.LastActivityAt, want.Format(time.RFC3339Nano))
		}
	}
	checkActivity(next("session_discovered"), promptAt)
	if e := next("agent_text"); !e.Resync || e.Text != "old reply" {
		t.Errorf("historical reply text=%q resync=%v", e.Text, e.Resync)
	}
	for _, status := range []string{protocol.StatusIdle, protocol.StatusDisconnected, protocol.StatusIdle} {
		e := next("session_status")
		if e.Status != status {
			t.Fatalf("got status %q, want %q", e.Status, status)
		}
		checkActivity(e, replyAt)
	}
	sm.ResyncSessions()
	checkActivity(next("session_discovered"), replyAt)

	liveSince := time.Now().Truncate(time.Millisecond)
	close(resumeLive)
	if e := next("user_text"); e.Resync || e.Text != "new prompt" {
		t.Errorf("live prompt text=%q resync=%v", e.Text, e.Resync)
	}
	// A list poll started before the prompt can finish after it.
	sm.ensureDSH().attach(dshSummary{SessionID: id, Cwd: cwd, UpdatedAt: promptAt.UnixMilli()}, "terminal")
	sm.ResyncSessions()
	stamp := next("session_discovered").LastActivityAt
	if at, err := time.Parse(time.RFC3339Nano, stamp); err != nil || at.Before(liveSince) || at.After(time.Now()) {
		t.Errorf("activity after the live prompt = %q", stamp)
	}
}

func TestDSHDiscoveryWithoutNativeTime(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(out)
	c := sm.ensureDSH()
	sm.ShutdownDSH() // no Host connection needed to inspect discovery
	cwd := t.TempDir()
	policy, err := NewCwdPolicy([]string{cwd})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	for _, tc := range []struct {
		id string
		ms int64
	}{{"missing", 0}, {"invalid", -1}, {"future", 1<<63 - 1}} {
		summary := dshSummary{SessionID: tc.id, Cwd: cwd, UpdatedAt: tc.ms}
		c.attach(summary, "terminal")
		discovered := <-out
		if at, _ := sm.SessionActivityAt(summary.SessionID); !at.IsZero() || discovered.LastActivityAt != "" || !discovered.Resync {
			t.Errorf("%s: source time %s, published %q, resync=%v", tc.id, at, discovered.LastActivityAt, discovered.Resync)
		}
	}
	before := time.Now()
	c.attach(dshSummary{SessionID: "created", Cwd: cwd}, "daemon")
	created := <-out
	stamp, err := time.Parse(time.RFC3339Nano, created.LastActivityAt)
	if err != nil || stamp.Before(before) || stamp.After(time.Now()) || created.Resync {
		t.Errorf("daemon creation time %q, resync=%v", created.LastActivityAt, created.Resync)
	}
}

func TestDSHRestoresOnlyTheMatchingInterruptedTurn(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(out)
	c := sm.ensureDSH()
	defer sm.ShutdownDSH()
	const id = "interrupted-offline"
	key := turn.ActorKey{SessionID: id}
	at := time.Date(2020, 11, 21, 1, 15, 0, 0, time.UTC)
	sm.sessions[id] = &ProcessState{SessionID: id, Agent: adapter.AgentDSH, LastActivityAt: at}
	c.startTurn(id, 2, true, at)
	for _, event := range drainEvents(out) {
		if !event.Resync || (event.Type == "session_status" && event.TurnStartedAt != at.Format(time.RFC3339Nano)) {
			t.Fatalf("restored %s: resync=%v turn_started_at=%q", event.Type, event.Resync, event.TurnStartedAt)
		}
	}
	current := 0
	c.durable(id, dshEvent{Type: "turn/end", Seq: 1, Time: at.Add(-time.Hour).UnixMilli(), Data: json.RawMessage(`{"turn":1,"reason":{"kind":"completed"}}`)}, true, &current)
	if _, active := sm.turns.Active(key); !active {
		t.Fatal("an older turn ended the restored turn")
	}
	c.durable(id, dshEvent{Type: "turn/end", Seq: 2, Time: at.Add(time.Minute).UnixMilli(), Data: json.RawMessage(`{"turn":2,"reason":{"kind":"aborted"}}`)}, true, &current)
	if _, active := sm.turns.Active(key); active {
		t.Fatal("missed native interruption left the turn running after reconnect")
	}
	events := findEvents(drainEvents(out), "turn_status")
	if len(events) != 1 || !events[0].Resync || events[0].TurnStatus != protocol.TurnStateInterrupted {
		t.Fatalf("restored interruption must be published once as history, got %d events", len(events))
	}
}

func TestDSHRestoredApprovalKeepsNativeActivity(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(out)
	c := sm.ensureDSH()
	defer sm.ShutdownDSH()
	at := time.Date(2020, 11, 21, 1, 15, 0, 0, time.UTC)
	sm.sessions["waiting"] = &ProcessState{SessionID: "waiting", Agent: adapter.AgentDSH, LastActivityAt: at, Backend: &dshBackend{coord: c}}
	// The Host reissues outstanding waterfalls when the global event stream reconnects.
	c.hostEvent(json.RawMessage(`{"type":"waterfall","event":"approval/request","eventId":"request","agentId":"waiting","request":{"toolName":"read","callId":"tool"}}`))
	status := <-out
	if status.Status != protocol.StatusWaitingApproval || status.Resync || status.LastActivityAt != at.Format(time.RFC3339Nano) {
		t.Fatalf("restored approval status=%s activity=%s", status.Status, status.LastActivityAt)
	}
	card := <-out
	if !card.Resync || card.Type != "approval_request" || card.RequestID != "request" || c.pending[card.RequestID].CallID != "tool" {
		t.Fatalf("restored approval card type=%q id=%q resync=%v", card.Type, card.RequestID, card.Resync)
	}
	current := 1
	askedAt := at.Add(time.Minute)
	c.durable("waiting", dshEvent{Type: "approval/asked", Seq: 2, Time: askedAt.UnixMilli(), Data: json.RawMessage(`{"id":"approval","callId":"tool"}`)}, false, &current)
	if actual, _ := sm.SessionActivityAt("waiting"); !actual.Equal(askedAt) {
		t.Errorf("native approval activity = %s, want %s", actual, askedAt)
	}
	activity := findEvents(drainEvents(out), "session_status")
	if len(activity) != 1 || activity[0].Status != protocol.StatusWaitingApproval || activity[0].LastActivityAt != askedAt.Format(time.RFC3339Nano) {
		t.Fatal("the live approval journal entry must publish its native time and preserve the waiting status")
	}
	sm.sessions["undated"] = &ProcessState{SessionID: "undated", Agent: adapter.AgentDSH, Backend: &dshBackend{coord: c}}
	c.hostEvent(json.RawMessage(`{"type":"waterfall","event":"user-questions/request","eventId":"question","agentId":"undated","request":{"wait":{"callId":"ask"}}}`))
	status, card = <-out, <-out
	if status.Status != protocol.StatusWaitingQuestion || !status.Resync || status.LastActivityAt != "" || !card.Resync || card.RequestID != "question" {
		t.Fatal("a restored question without a source timestamp must not let clients synthesize activity")
	}
}

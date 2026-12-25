package session

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestOpenCodeBackendDoesNotSharePendingContextAcrossDispatches(t *testing.T) {
	typ := reflect.TypeOf(serverBackend{})
	for _, name := range []string{"pendingContext", "pendingContextMu"} {
		if _, ok := typ.FieldByName(name); ok {
			t.Fatalf("serverBackend stores %s across calls; concurrent dispatches can consume each other's context", name)
		}
	}
}

type deferredReceiptMemory struct {
	sessionMemoryContextClient
	receipts chan memorycontext.ReceiptRequest
}

func (m *deferredReceiptMemory) Receipt(_ context.Context, _, _, _ string, req memorycontext.ReceiptRequest) error {
	m.receipts <- req
	return nil
}

func TestOpenCodeBackendRecordsReceiptAfterNativeUserMessageIsAccepted(t *testing.T) {
	requestStarted := make(chan struct{})
	accepted := make(chan struct{})
	releaseResponse := make(chan struct{})
	messageID := ""
	server := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_1/message":
			select {
			case <-accepted:
				_ = json.NewEncoder(w).Encode([]any{map[string]any{
					"info":  map[string]any{"id": messageID, "sessionID": "ses_1", "role": "user"},
					"parts": []any{map[string]any{"type": "text", "text": "unchanged"}},
				}})
			default:
				_ = json.NewEncoder(w).Encode([]any{})
			}
		case r.Method == http.MethodPost && r.URL.Path == "/session/ses_1/message":
			var body struct {
				System    string `json:"system"`
				MessageID string `json:"messageID"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if body.System == "" {
				http.Error(w, "missing hidden system context", http.StatusBadRequest)
				return
			}
			if body.MessageID == "" {
				http.Error(w, "missing reserved message id", http.StatusBadRequest)
				return
			}
			messageID = body.MessageID
			close(requestStarted)
			<-releaseResponse
			_ = json.NewEncoder(w).Encode(map[string]any{
				"info": map[string]any{
					"id": "msg_assistant", "sessionID": "ses_1", "role": "assistant",
					"parentID": messageID,
				},
				"parts": []any{},
			})
		default:
			http.NotFound(w, r)
		}
	}))

	defer close(releaseResponse)
	receipts := make(chan memorycontext.ReceiptRequest, 1)
	memory := &deferredReceiptMemory{receipts: receipts}
	memoryCoordinator := &memorycontext.Coordinator{
		Grants: grantTransportFunc(func(context.Context, string, string) (*protocol.MemoryContextGrantResult, error) {
			return &protocol.MemoryContextGrantResult{
				Type: "memory_context_grant_result", Grant: "grant", ExpiresIn: 300,
				InstallationID: "install-1", SessionID: "ses_1",
				ProviderPublicOrigin: "https://memory.example", Services: []string{"memory.context"},
			}, nil
		}),
		Memory: memory,
	}
	pack, out := memoryCoordinator.Prepare(context.Background(), memorycontext.TurnRequest{
		ClientRequestID: "req-1", SessionID: "ses_1", Agent: "opencode",
		UserContent: "unchanged", IsNewTurn: true, Mode: memorycontext.ModeEnabled,
		Capability: memorycontext.CapabilityNativeHiddenV1,
	})
	if pack == nil || out.Kind != "injected" {
		t.Fatalf("prepare: %+v", out)
	}

	output := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(output)
	coord := newOpencodeCoordinator(sm)
	coord.server = server
	coord.started = true
	backend := &serverBackend{coord: coord}
	sm.opencode = coord
	sm.sessions["ses_1"] = &ProcessState{
		SessionID: "ses_1", Source: "daemon", Agent: adapter.AgentOpencode,
		ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle, Cwd: "/repo", Backend: backend,
	}
	sm.SetMemoryContext(memoryCoordinator, func() bool { return true }, nil)

	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "req-1", MsgID: "msg-1"})
	if err := backend.SendWithContext(ctx, "ses_1", "unchanged", pack); err != nil {
		t.Fatal(err)
	}
	select {
	case <-requestStarted:
	case <-time.After(time.Second):
		t.Fatal("native prompt did not start")
	}
	if !sm.BusyForDaemonUpdate() {
		t.Fatal("handoff allowed before native acceptance")
	}
	close(accepted)
	select {
	case receipt := <-receipts:
		if !receipt.Delivered || receipt.OutcomeCode != "accepted" || receipt.SessionID != "ses_1" {
			t.Fatalf("receipt = %+v", receipt)
		}
	case <-time.After(time.Second):
		t.Fatal("native user-message acceptance did not record receipt before model completion")
	}
	select {
	case receipt := <-output:
		if receipt.Type != "user_message_receipt" || receipt.Status != "accepted" ||
			receipt.RequestID != "req-1" || receipt.MsgID != "msg-1" {
			t.Fatalf("acceptance receipt = %+v", receipt)
		}
	case <-time.After(time.Second):
		t.Fatal("native user-message acceptance did not reach the client before model completion")
	}
	deadline := time.Now().Add(time.Second)
	for sm.BusyForDaemonUpdate() {
		if time.Now().After(deadline) {
			t.Fatal("accepted prompt blocked handoff until model completion")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestBatchOpenCodeWaitsForNativeReceipt(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		want   string
	}{
		{"refused", 400, "rejected"}, {"unconfirmed", 503, "unknown"}, {"accepted", 200, "accepted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			started := make(chan struct{}, 1)
			release := make(chan struct{})
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			server := startFakeOpenCodeServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path != "/session/ses_1/message" {
					http.NotFound(w, r)
					return
				}
				if r.Method == http.MethodGet {
					_ = json.NewEncoder(w).Encode([]any{})
					return
				}
				var payload struct {
					ID string `json:"messageID"`
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.ID == "" {
					t.Errorf("bad source: %v", err)
					return
				}
				started <- struct{}{}
				<-release
				if tc.status != 200 {
					http.Error(w, "private failure", tc.status)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"info": map[string]any{"id": "msg_assistant", "role": "assistant", "parentID": payload.ID}})
			}))
			output := make(chan protocol.DaemonEvent, 32)
			sm := NewSessionManager(output)
			coord := newOpencodeCoordinator(sm)
			coord.server, coord.started = server, true
			sm.opencode = coord
			sm.sessions["ses_1"] = &ProcessState{SessionID: "ses_1", Source: "daemon", Agent: adapter.AgentOpencode, ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle, Cwd: "/repo", Backend: &serverBackend{coord: coord}}
			out, err := sm.SendMessageWithOutcome(context.Background(), UserMessageInput{SessionID: "ses_1", Content: "marker", RequestID: "r", MsgID: "m", QueueDispatch: true})
			if err != nil || !out.Deferred {
				t.Fatalf("outcome=%+v err=%v", out, err)
			}
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("prompt not started")
			}
			var turnID string
			for _, event := range drainEvents(output) {
				switch event.Type {
				case "user_text":
					turnID = event.TurnID
				case "queue_dispatch_started", "user_message_receipt", "error":
					t.Fatalf("premature %s", event.Type)
				}
			}
			if turnID == "" {
				t.Fatal("missing speculative user_text")
			}
			close(release)
			dispatch := 0
			for {
				select {
				case e := <-output:
					switch e.Type {
					case "queue_dispatch_started":
						dispatch++
						if tc.want != "accepted" || e.TurnID != turnID || e.RequestID != "r" || e.MsgID != "m" {
							t.Fatal("invalid dispatch")
						}
					case "user_message_receipt":
						if e.Status != tc.want || e.TurnID != turnID || e.ReceiptVersion != 0 || e.EventID == "" || e.Error != "" || (dispatch == 1) != (tc.want == "accepted") {
							t.Fatalf("event=%+v dispatch=%d", e, dispatch)
						}
						return
					case "error":
						t.Fatal("second error instead of receipt")
					}
				case <-time.After(2 * time.Second):
					t.Fatal("receipt not emitted")
				}
			}
		})
	}
}

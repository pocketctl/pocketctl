package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCollaborationRegistrationWaitsForOwnedDurableAck(t *testing.T) {
	output := make(chan []byte, 1)
	grants := &memorycontext.GrantClient{
		Send:    func(_ context.Context, payload []byte) error { output <- payload; return nil },
		Timeout: time.Second,
	}
	grants.Reply = grants.WaitReply
	result := make(chan error, 1)
	go func() {
		result <- registerCollaborationSession(context.Background(), grants, "team-call-1", "native-1")
	}()
	var request protocol.SessionRegistration
	select {
	case payload := <-output:
		if err := json.Unmarshal(payload, &request); err != nil {
			t.Fatal(err)
		}
	case err := <-result:
		t.Fatalf("creation passed the registration gate without an owned durable ack: %v", err)
	case <-time.After(time.Second):
		t.Fatal("registration request was not sent")
	}
	if request.Type != "session_registration" || request.SessionID != "native-1" || request.RequestID == "" {
		t.Fatalf("invalid registration request: %+v", request)
	}
	select {
	case err := <-result:
		t.Fatalf("creation passed the gate before the reply: %v", err)
	default:
	}
	grants.Dispatch(protocol.ClientMessage{
		Type: "session_registration_ack", RequestID: request.RequestID, SessionID: "native-1", Status: "ready",
	})
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("owned durable ack rejected: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("registration reply did not release creation")
	}
}

func TestCollaborationRegistrationFailsClosed(t *testing.T) {
	for _, tt := range []struct {
		name     string
		reply    json.RawMessage
		replyErr error
	}{
		{name: "timeout", replyErr: context.DeadlineExceeded},
		{name: "foreign", reply: json.RawMessage(`{"type":"session_registration_error","request_id":"team-register-call","code":"forbidden"}`)},
		{name: "wrong-session", reply: json.RawMessage(`{"type":"session_registration_ack","request_id":"team-register-call","session_id":"foreign","status":"ready"}`)},
		{name: "not-ready", reply: json.RawMessage(`{"type":"session_registration_ack","request_id":"team-register-call","session_id":"native","status":"pending"}`)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			grants := &memorycontext.GrantClient{
				Send:    func(context.Context, []byte) error { return nil },
				Reply:   func(context.Context, string, time.Duration) (json.RawMessage, error) { return tt.reply, tt.replyErr },
				Timeout: 50 * time.Millisecond,
			}
			err := registerCollaborationSession(context.Background(), grants, "call", "native")
			if err == nil {
				t.Fatal("Team creation proceeded without a ready ack for its exact session")
			}
			if tt.replyErr != nil && !errors.Is(err, tt.replyErr) {
				t.Fatalf("registration cause lost: %v", err)
			}
		})
	}
	if err := registerCollaborationSession(context.Background(), nil, "call", "native"); err == nil {
		t.Fatal("Team creation proceeded without registration transport")
	}
}

func TestTeamRegistrationRetriesOnlyTheSameThread(t *testing.T) {
	for _, first := range []string{"registration_busy", "lost_ack"} {
		t.Run(first, func(t *testing.T) {
			var requests []protocol.SessionRegistration
			grants := &memorycontext.GrantClient{Timeout: time.Second}
			grants.Send = func(_ context.Context, payload []byte) error {
				var r protocol.SessionRegistration
				if err := json.Unmarshal(payload, &r); err != nil {
					return err
				}
				requests = append(requests, r)
				return nil
			}
			grants.Reply = func(_ context.Context, id string, _ time.Duration) (json.RawMessage, error) {
				if len(requests) == 1 {
					if first == "lost_ack" {
						return nil, context.DeadlineExceeded
					}
					return json.Marshal(protocol.ClientMessage{Type: "session_registration_error", RequestID: id, GrantErrorCode: first})
				}
				return json.Marshal(protocol.SessionRegistrationAck{Type: "session_registration_ack", RequestID: id, SessionID: "native", Status: "ready"})
			}
			if err := registerCollaborationSession(context.Background(), grants, "call", "native"); err != nil {
				t.Fatal(err)
			}
			if len(requests) != 2 || requests[0].SessionID != "native" || requests[1].SessionID != "native" || requests[0].RequestID == requests[1].RequestID {
				t.Fatalf("unexpected retries: %+v", requests)
			}
		})
	}
}

func TestTeamRegistrationRetryBoundaries(t *testing.T) {
	for _, tt := range []struct {
		name, code string
		attempts   int
		cancel     bool
	}{
		{"busy_budget", "registration_busy", 3, false},
		{"forbidden", "forbidden", 1, false},
		{"unavailable", "registration_unavailable", 1, false},
		{"wrong_correlation", "registration_busy", 1, false},
		{"cancelled", "registration_busy", 1, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			n := 0
			grants := &memorycontext.GrantClient{
				Send: func(context.Context, []byte) error { n++; return nil },
				Reply: func(_ context.Context, id string, _ time.Duration) (json.RawMessage, error) {
					if tt.cancel {
						cancel()
					}
					if tt.name == "wrong_correlation" {
						id = "other"
					}
					return json.Marshal(protocol.ClientMessage{Type: "session_registration_error", RequestID: id, GrantErrorCode: tt.code})
				},
			}
			err := registerCollaborationSession(ctx, grants, "call", "native")
			if err == nil || n != tt.attempts {
				t.Fatalf("attempts=%d error=%v", n, err)
			}
			if tt.cancel && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if tt.name == "busy_budget" && !errors.Is(err, memorycontext.ErrSessionRegistrationBusy) {
				t.Fatal(err)
			}
		})
	}
}

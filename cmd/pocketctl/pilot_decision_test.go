package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestPilotDecisionScope(t *testing.T) {
	ticket := pilotTicket{Action: "approval", Decision: "reject", Session: "s", Request: "r", Turn: "turn", Event: "approval_request:r", Attempt: "a"}
	m := protocol.ClientMessage{Type: "approval_response", SessionID: "s", RequestID: "r", Action: "reject", RequestTurnID: "turn", RequestEventKey: "approval_request:r", InteractionAttemptID: "a"}
	if !ticket.matchesDecision(m) {
		t.Fatal("valid rejection denied")
	}
	cancel := m
	cancel.Action = "cancel"
	if ticket.matchesDecision(cancel) {
		t.Fatal("decision changed")
	}
	ticket.Decision = "cancel"
	if !ticket.matchesDecision(cancel) {
		t.Fatal("explicit cancellation denied")
	}
	ticket.Decision = "reject"
	for i, change := range []func(*protocol.ClientMessage){
		func(c *protocol.ClientMessage) { c.RequestID = "old" },
		func(c *protocol.ClientMessage) { c.SessionID = "other" },
		func(c *protocol.ClientMessage) { c.Action = "approve" },
		func(c *protocol.ClientMessage) { c.Approved = true },
		func(c *protocol.ClientMessage) { c.RequestTurnID = "old" },
		func(c *protocol.ClientMessage) { c.RequestEventKey = "wrong" },
		func(c *protocol.ClientMessage) { c.InteractionAttemptID = "retry" },
		func(c *protocol.ClientMessage) { c.Type = "question_response" },
	} {
		other := m
		change(&other)
		if ticket.matchesDecision(other) {
			t.Fatal("substituted decision", i)
		}
	}
}
func TestPilotRevokeInFlight(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "policy")
	t.Setenv("POCKETCTL_PILOT_FILE", file)
	set := func(rev string) {
		if err := os.WriteFile(file, []byte(`{"1":{"revision":"`+rev+`","hosts":["h"],"sources":["terminal"],"allow":["approval"]}}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ticket := pilotTicket{User: "1", Host: "h", Source: "terminal", Revision: "old", Action: "approval", Request: "r", Expires: time.Now().Add(time.Minute).UnixMilli()}
	raw, err := json.Marshal(ticket)
	if err != nil {
		t.Fatal(err)
	}
	key := uuid.NewString()
	set("old")
	if err = os.WriteFile(filepath.Join(dir, key), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if !ticket.live() {
		t.Fatal("expected live")
	}
	set("renewed")
	if _, ok := consumePilotTicket(dir, key); ok {
		t.Fatal("revoked before consumption")
	}
	if ticket.live() {
		t.Fatal("revoked before native response")
	}
	if _, ok := consumePilotTicket(dir, key); ok {
		t.Fatal("replay")
	}
}

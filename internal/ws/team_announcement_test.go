package ws

import (
	"encoding/json"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestTeamAnnouncementKeepsFastReplyAfterBinding(t *testing.T) {
	c := newTestClient("ws://example")
	release := c.HoldTeamOutput("fast")
	c.pendingEvents = []protocol.DaemonEvent{
		{Type: "agent_text", SessionID: "fast", Text: "first"},
		{Type: "agent_text", SessionID: "other", Text: "other"},
		{Type: "turn_status", SessionID: "fast", TurnStatus: "completed"},
	}
	if !c.sendPendingEvents(nil) || len(c.pendingEvents) != 0 || len(c.outBuf) != 1 {
		t.Fatal("only the other session should enter the durable buffer before binding")
	}
	for _, kind := range []string{"session_created", "collaboration_dispatch_receipt"} {
		c.SendMsg(protocol.DaemonEvent{Type: kind, SessionID: "fast", Collaboration: &protocol.CollaborationAuthorization{CallID: "call"}})
	}
	release()
	release()
	if len(c.outBuf) != 5 {
		t.Fatalf("buffered %d events", len(c.outBuf))
	}
	for i, kind := range []string{"agent_text", "session_created", "collaboration_dispatch_receipt", "agent_text", "turn_status"} {
		var evt protocol.DaemonEvent
		if err := json.Unmarshal(c.outBuf[i].data, &evt); err != nil || evt.Type != kind || (i == 0) != (evt.SessionID == "other") {
			t.Fatalf("event %d got %s on %s, err=%v", i, evt.Type, evt.SessionID, err)
		}
	}
	if c.holdTeamOutput(protocol.DaemonEvent{Type: "agent_text", SessionID: "fast"}) {
		t.Fatal("gate survived release")
	}
}

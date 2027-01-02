package ws

import (
	"encoding/json"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"testing"
)

func TestCreateReceiptRetainedUntilMatchingACK(t *testing.T) {
	for _, kind := range []string{"session_created", "session_create_failed"} {
		c := newTestClient("ws://example")
		c.startedAt = 27
		c.SendMsg(protocol.DaemonEvent{Type: kind, RequestID: "original", ReservationID: "grant", SessionID: "native"})
		if len(c.outBuf) != 1 {
			t.Fatalf("%s not retained", kind)
		}
		for _, ack := range []protocol.EventAckMessage{{DaemonGeneration: 26, UpToSeq: 1}, {DaemonGeneration: 27, UpToSeq: 2}} {
			c.handleEventAck(ack)
		}
		var e protocol.DaemonEvent
		if len(c.outBuf) != 1 || json.Unmarshal(c.outBuf[0].data, &e) != nil || e.Type != kind || e.RequestID != "original" || e.ReservationID != "grant" || e.SessionID != "native" || e.Seq != 1 {
			t.Fatal("lost original witness")
		}
		c.handleEventAck(protocol.EventAckMessage{DaemonGeneration: 27, UpToSeq: 1})
		if len(c.outBuf) != 0 {
			t.Fatal("committed receipt not released")
		}
	}
}

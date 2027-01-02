package session

import (
	"context"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestPilotReviewRejectsAdditionalContext(t *testing.T) {
	ctx := PilotReviewContext(context.Background(), PilotRoot{Role: "review"}, time.Now().Add(time.Second), func(context.Context) bool { t.Fatal("unexpected consume"); return false })
	for _, in := range []UserMessageInput{{HiddenContext: &memorycontext.PreparedContext{}}, {MemoryContextHint: &protocol.MemoryContextHint{}}} {
		if err := new(SessionManager).SendMessageWithInput(ctx, in); err == nil || err.Error() != "unexpected review context" {
			t.Fatal(err)
		}
	}
}

func TestPilotReviewReceiptFollowsEcho(t *testing.T) {
	for _, review := range []bool{true, false} {
		ch := make(chan protocol.DaemonEvent, 4)
		sm := &SessionManager{outputCh: ch}
		var outcome InputOutcome
		ctx := context.WithValue(context.Background(), inputOutcomeKey{}, &outcome)
		if review {
			ctx = PilotReviewContext(ctx, PilotRoot{Role: "review"}, time.Now().Add(time.Second), func(context.Context) bool { t.Fatal("must not consume twice"); return false })
		}
		// Keep the reader stalled until the command returns.
		echo := protocol.DaemonEvent{Type: "user_text", EventID: "native-input:request", SessionID: "target", RequestID: "request", MsgID: "request", TurnID: "logical", SourceTurnID: "native", Text: "fixture"}
		sm.publishAcceptedCodexInput(ctx, echo)
		if len(ch) == 0 || (<-ch).EventID != echo.EventID || outcome.Deferred != review || outcome.Evidence != "native_ack" || outcome.TurnID != echo.TurnID {
			t.Fatal("input or command ownership changed")
		}
		if review {
			if len(ch) != 1 {
				t.Fatal("expected exactly one queued receipt")
			}
			got := <-ch
			if got.Type != "user_message_receipt" || got.SessionID != echo.SessionID || got.MsgID != echo.MsgID || got.RequestID != echo.RequestID || got.TurnID != echo.TurnID || got.ReceiptVersion != 2 || got.Status != "accepted" || got.Evidence != "native_ack" || got.EventID == "" || got.Retryable == nil || *got.Retryable {
				t.Fatal("incorrect input receipt")
			}
		}
		if len(ch) != 0 {
			t.Fatal("duplicate or non-review receipt")
		}
	}
}

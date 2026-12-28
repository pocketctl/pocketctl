package session

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"

	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// InputOutcome belongs to one call. Never infer it from a later ActiveTurn.
// Deferred means that only the asynchronous adapter may publish the result.
type InputOutcome struct {
	TurnID   string
	Evidence string
	Deferred bool
}
type inputOutcomeKey struct{}

func (sm *SessionManager) SendMessageWithOutcome(ctx context.Context, in UserMessageInput) (InputOutcome, error) {
	var out InputOutcome
	managedCodex := in.MsgID != "" && slices.Contains(sm.SessionCapabilities(in.SessionID), InputReceiptCapability)
	err := sm.SendMessageWithInput(context.WithValue(ctx, inputOutcomeKey{}, &out), in)
	if !managedCodex {
		out.Evidence = ""
		return out, err
	}
	switch {
	case IsNativeSessionCreateUncertain(err):
		out.Evidence = "write_unconfirmed"
	case codexCreateRejected(err):
		out.Evidence = "native_rejected"
	case err != nil:
		// Only known preflight failures reach this branch. All potentially
		// transmitted input RPC errors are wrapped by codexInputError.
		out.Evidence = "not_written"
	case out.Evidence == "":
		out.Evidence = "write_unconfirmed"
		err = errNativeSessionCreateUncertain
	}
	return out, err
}

func setInputOutcome(ctx context.Context, out InputOutcome) {
	if p, _ := ctx.Value(inputOutcomeKey{}).(*InputOutcome); p != nil {
		*p = out
	}
}

func codexInputError(err error) error {
	if err == nil || errors.Is(err, codexapp.ErrRequestNotWritten) || codexCreateRejected(err) {
		return err
	}
	return errors.Join(err, errNativeSessionCreateUncertain)
}

// Stable over replay. A later, different native outcome needs its own ID.
func StampInputEvent(e *protocol.DaemonEvent, evidence, turnID string) {
	e.TurnID = turnID
	if evidence != "" {
		e.ReceiptVersion = 2
		if e.Type == "user_message_receipt" {
			e.Evidence = evidence
		}
	}
	key := fmt.Sprintf("%q", []string{e.Type, e.SessionID, e.RequestID, e.MsgID, e.Status, e.Reason, e.Evidence, turnID})
	e.EventID = fmt.Sprintf("input:%x", sha256.Sum256([]byte(key)))
}

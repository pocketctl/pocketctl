package session

import (
	"errors"
	"fmt"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/teamcode"
)

func TestCollaborationCodeReceiptRequiresLocallyPreparedLease(t *testing.T) {
	auth := &protocol.CollaborationAuthorization{BindingID: "binding", Delivery: &protocol.TeamDeliveryBinding{AttemptID: "attempt", Code: &protocol.TeamCodeStep{LeaseGeneration: 23}}}
	sm := &SessionManager{collaborationBindings: map[string]collaborationNativeBinding{}}
	if got := sm.TeamCodeWorkspaceReceipt(auth, "native", nil); got != nil {
		t.Fatalf("unsupported native lifecycle produced preparation receipt: %#v", got)
	}
	b := collaborationNativeBinding{NativeSessionID: "native", CodeLease: 23, PreparedCodeHead: "frozen"}
	sm.collaborationBindings[workspaceKey(auth)] = b
	if got := sm.TeamCodeWorkspaceReceipt(auth, "other", nil); got != nil {
		t.Fatal("another native process attested this lease")
	}
	auth.Delivery.Code.LeaseGeneration = 22
	if got := sm.TeamCodeWorkspaceReceipt(auth, "native", nil); got != nil {
		t.Fatal("stale lease produced a receipt")
	}
	auth.Delivery.Code.LeaseGeneration = 23
	if got := sm.TeamCodeWorkspaceReceipt(auth, "native", nil); got == nil || got.Phase != "prepared" {
		t.Fatal("prepared native receipt missing")
	}
	if got := sm.TeamCodeWorkspaceReceipt(auth, "", errors.New("dispatch never reached Git")); got != nil {
		t.Fatal("unattempted preparation was reported as failed")
	}
	if got := sm.TeamCodeWorkspaceReceipt(auth, "", fmt.Errorf("%w: invalid frozen bundle", teamcode.ErrPreparation)); got == nil || got.Phase != "prepare_failed" {
		t.Fatal("attempted preparation failure missing")
	}
}

package session

import (
	"context"
	"testing"
)

func TestPilotPendingOnlyCurrentNativeCommand(t *testing.T) {
	p := &codexPendingInteraction{threadID: "s", publicID: "a", turnID: "native", kind: codexApprovalCommand}
	turn := logicalCodexTurnID("s", "native")
	ctx := PilotDecisionContext(context.Background(), "s", "a", turn)
	if !pilotDecisionMatches(ctx, p, "reject", turn) {
		t.Fatal("valid decline denied")
	}
	if pilotDecisionMatches(ctx, p, "accept", turn) || pilotDecisionMatches(ctx, p, "reject", "next") || pilotDecisionMatches(context.Background(), p, "reject", turn) {
		t.Fatal("unbound decision")
	}
	p.turnID = "another"
	if pilotDecisionMatches(ctx, p, "reject", turn) {
		t.Fatal("native mismatch")
	}
	p.turnID = "native"
	p.computerUse = true
	if pilotDecisionMatches(ctx, p, "reject", turn) {
		t.Fatal("computer use")
	}
}

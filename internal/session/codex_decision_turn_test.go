package session

import (
	"context"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"testing"
)

func TestCodexDecisionTurnFence(t *testing.T) {
	for _, kind := range []string{"approval", "question"} {
		for _, terminal := range []string{"completed", "failed", "missing"} {
			t.Run(kind+"/"+terminal, func(t *testing.T) {
				b, client, broker, output := interruptFixture(t)
				status := func(turn, state string) {
					b.coord.publishProjected([]protocol.DaemonEvent{{Type: protocol.EventTypeTurnStatus, SessionID: "thread", TurnID: logicalCodexTurnID("thread", turn), TurnStatus: state}})
				}
				ask := func(number int, turn string) protocol.DaemonEvent {
					method, extra := "item/commandExecution/requestApproval", `"command":"git status","availableDecisions":["accept","decline"]`
					if kind == "question" {
						method, extra = "item/tool/requestUserInput", `"questions":[{"id":"choose","question":"Continue?","options":[{"label":"Yes"}]}]`
					}
					broker.Handle(codexServerRequest(t, fmt.Sprint(number), method, fmt.Sprintf(`{"threadId":"thread","turnId":%q,"itemId":"x%d",%s}`, turn, number, extra)))
					return nextCodexEvent(t, output, kind+"_request")
				}
				decide := func(request protocol.DaemonEvent) error {
					if kind == "question" {
						return broker.ResolveQuestion(context.Background(), "thread", request.RequestID, [][]string{{"Yes"}})
					}
					return broker.ResolveApproval(context.Background(), "thread", request.RequestID, "once")
				}
				status("T3", "running")
				old := ask(7, "T3")
				if terminal != "missing" {
					status("T3", terminal)
				}
				status("T4", "running")
				current := ask(8, "T4")
				if err := decide(old); err == nil || len(client.responses) != 0 {
					t.Errorf("old turn %s: err=%v native writes=%d, want rejection and zero writes", terminal, err, len(client.responses))
				}
				if err := decide(current); err != nil || len(client.responses) != 1 || client.responses[0].id != "n:8" {
					t.Errorf("new decision err=%v native writes=%d, want only request 8", err, len(client.responses))
				}
				if err := decide(current); err == nil || len(client.responses) != 1 {
					t.Errorf("duplicate decision err=%v writes=%d", err, len(client.responses))
				}
			})
		}
	}
}

// No app-server in production currently emits this optional assertion. Check
// that when a future provider supplies one, only the exact original identity
// is re-enabled, and that another transition revokes it.
func TestCodexDecisionTurnFenceExplicitProof(t *testing.T) {
	for _, kind := range []string{"approval", "question"} {
		t.Run(kind, func(t *testing.T) {
			b, client, broker, output := interruptFixture(t)
			lifecycle := func(id, state string) {
				b.coord.publishProjected([]protocol.DaemonEvent{{Type: protocol.EventTypeTurnStatus, SessionID: "thread", TurnID: logicalCodexTurnID("thread", id), TurnStatus: state}})
			}
			lifecycle("T3", "running")
			msg := codexServerRequest(t, "73", "item/commandExecution/requestApproval", `{"threadId":"thread","turnId":"T3","itemId":"cmd","command":"git status","availableDecisions":["accept","decline"]}`)
			if kind == "question" {
				msg = codexServerRequest(t, "73", "item/tool/requestUserInput", `{"threadId":"thread","turnId":"T3","itemId":"q","questions":[{"id":"x","question":"Continue?","options":[{"label":"Yes"}]}]}`)
			}
			broker.Handle(msg)
			asked := nextCodexEvent(t, output, kind+"_request")
			decide := func() error {
				if kind == "question" {
					return broker.RejectQuestion(context.Background(), "thread", asked.RequestID)
				}
				return broker.ResolveApproval(context.Background(), "thread", asked.RequestID, "reject")
			}
			lifecycle("T3", "completed")
			lifecycle("T4", "running")
			broker.Handle(msg) // replay alone isn't evidence
			proof := protocol.DaemonEvent{Type: kind + "_revalidated", SessionID: "thread", TurnID: logicalCodexTurnID("thread", "T4"), PreviousTurnID: asked.TurnID, RequestID: asked.RequestID, SourceEventID: asked.EventID, EventID: "proof"}
			bad := proof
			bad.SourceEventID = "other"
			broker.observeDecisionTurn(bad)
			if err := decide(); err == nil || len(client.responses) != 0 {
				t.Fatal("accepted replay or mismatched evidence")
			}
			broker.observeDecisionTurn(proof)
			lifecycle("T4", "completed")
			lifecycle("T5", "running")
			broker.observeDecisionTurn(proof)
			if err := decide(); err == nil || len(client.responses) != 0 {
				t.Fatal("proof carried forward to a different successor")
			}
			proof.TurnID = logicalCodexTurnID("thread", "T5")
			proof.EventID = "proof2"
			broker.observeDecisionTurn(proof)
			if err := decide(); err != nil || len(client.responses) != 1 || client.responses[0].id != "n:73" {
				t.Fatalf("valid exact request err=%v native writes=%d", err, len(client.responses))
			}
			if decide() == nil || len(client.responses) != 1 {
				t.Fatal("duplicate decision")
			}
		})
	}
}

func TestCodexDecisionTurnFenceNativeRace(t *testing.T) {
	b, client, broker, output := interruptFixture(t)
	msg := codexServerRequest(t, "7", "item/commandExecution/requestApproval", `{"threadId":"thread","turnId":"T3","itemId":"cmd","command":"git status","availableDecisions":["accept","decline"]}`)
	broker.Handle(msg)
	asked := nextCodexEvent(t, output, "approval_request")
	start := make(chan struct{})
	done := make(chan error, 2)
	for _, action := range []string{"once", "reject"} {
		go func() {
			<-start
			done <- broker.ResolveApproval(context.Background(), "thread", asked.RequestID, action)
		}()
	}
	close(start)
	a, d := <-done, <-done
	if (a == nil) == (d == nil) || len(client.responses) != 1 {
		t.Fatalf("opposite answers: %v, %v writes=%d", a, d, len(client.responses))
	}
	b.coord.publishProjected([]protocol.DaemonEvent{{Type: protocol.EventTypeTurnStatus, SessionID: "thread", TurnID: logicalCodexTurnID("thread", "T4"), TurnStatus: protocol.TurnStateRunning}})
	resolved := nextCodexEvent(t, output, "approval_resolved")
	if resolved.RequestID != asked.RequestID || resolved.SourceEventID != asked.EventID || resolved.TurnID != asked.TurnID {
		t.Errorf("receipt lost its original event or turn identity")
	}
	broker.Handle(codexNotification("serverRequest/resolved", `{"threadId":"thread","requestId":7}`))
	if len(client.responses) != 1 {
		t.Fatal("duplicate native write after delayed receipt")
	}
}

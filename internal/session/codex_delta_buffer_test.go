package session

import (
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexLiveDeltasKeepQueuedEventsIndependent(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(out)
	sm.sessions["s"] = &ProcessState{SessionID: "s", Agent: "codex"}
	c := newVerifiedTestCodexCoordinator(sm)
	p := newCodexProjection(1)

	// Let all publications finish before the receiver reads any values.
	const text = "item/agentMessage/delta"
	const command = "item/commandExecution/outputDelta"
	c.projectLive(p, codexNotification(text, `{"threadId":"s","turnId":"t","itemId":"i","delta":"猫"}`))
	c.projectLive(p, codexNotification(text, `{"threadId":"s","turnId":"t","itemId":"i","delta":"a"}`))
	c.projectLive(p, codexNotification(command, `{"threadId":"s","turnId":"t","itemId":"cmd","delta":"first"}`))
	c.projectLive(p, codexNotification("item/reasoning/textDelta", `{"threadId":"s","turnId":"t","itemId":"r","delta":"thinking"}`))
	c.projectLive(p, codexNotification(command, `{"threadId":"s","turnId":"t","itemId":"cmd","delta":"last"}`))
	c.projectLive(p, codexNotification(text, `{"threadId":"s","turnId":"t","itemId":"i","delta":"b"}`))
	c.projectLive(p, codexNotification(text, `{}`))

	want := []string{protocol.EventTypeTurnStatus, "session_status", "agent_text", "agent_text", "tool_result", "agent_reasoning", "tool_result", "agent_text"}
	if len(out) != len(want) {
		t.Fatalf("got %d events, want %d", len(out), len(want))
	}
	events := make([]protocol.DaemonEvent, len(want))
	for i, kind := range want {
		events[i] = <-out
		if events[i].Type != kind {
			t.Fatalf("event %d: got %s, want %s", i, events[i].Type, kind)
		}
	}
	if events[2].Snapshot != "猫" || events[3].Snapshot != "猫a" || events[5].Snapshot != "thinking" || events[7].Snapshot != "猫ab" {
		t.Fatal("queued snapshots changed")
	}
	if events[4].Output != "first" || events[6].Output != "last" || events[4].CallMeta == nil || events[4].CallMeta.InvocationID != "cmd" || events[5].CallMeta != nil {
		t.Fatal("command or reasoning metadata crossed delta boundaries")
	}
	if events[3].PreviousEventID != events[2].EventID || events[6].PreviousEventID != events[4].EventID || events[7].PreviousEventID != events[3].EventID {
		t.Fatal("lost predecessor identity")
	}
}

func BenchmarkCodexLiveDeltas(b *testing.B) {
	for _, method := range []string{"item/agentMessage/delta", "item/commandExecution/outputDelta"} {
		b.Run(method, func(b *testing.B) {
			out := make(chan protocol.DaemonEvent, 4)
			sm := NewSessionManager(out)
			sm.sessions["s"] = &ProcessState{SessionID: "s", Agent: "codex"}
			c := newVerifiedTestCodexCoordinator(sm)
			message := codexNotification(method, `{"threadId":"s","turnId":"t","itemId":"i","delta":"`+strings.Repeat("a", 128)+`"}`)
			b.ReportAllocs()
			b.SetBytes(2048 * 128)
			for b.Loop() {
				p := newCodexProjection(1)
				for range 2048 {
					c.projectLive(p, message)
					for len(out) > 0 {
						<-out
					}
				}
			}
		})
	}
}

package main

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

func TestManagedCodexGenerationHydration(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("CODEX_HOME", dir)
	t.Setenv("POCKETCTL_PILOT_RUNTIME", filepath.Join(dir, "fixture"))
	r, err := watcher.NewCodexObserverJSONLTailerFromStart(filepath.Join("..", "..", "internal", "session", "testdata", "generation.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	raw, _, err := r.TailNewLines()
	if err != nil {
		t.Fatal(err)
	}
	sm := session.NewSessionManager(make(chan protocol.DaemonEvent, 32))
	status := terminalHydrationStatus(adapter.AgentCodex, protocol.ControlManaged, protocol.StatusRunning)
	n := 0
	for _, e := range terminalHydrationEvents(raw, "thread-a", status) {
		if !e.Resync || e.Type == "session_status" {
			t.Fatal("historical rollout changed live session")
		}
		if e.Type != "turn_status" && e.Type != "agent_text" {
			continue
		}
		if e.Type == "turn_status" && !sm.ObserveTurnStatusEvent(e) {
			t.Fatal("lost historical lifecycle")
		}
		sm.EnrichOutgoingEvent(&e)
		if e.EventID == "" || e.SourceTurnID != "native-a" || e.SessionID != "thread-a" || e.TurnID == "" {
			t.Fatal("lost native identity")
		}
		if n >= 4 {
			t.Fatal("extra event")
		}
		e.Seq = []int64{3, 5, 6, 7}[n]
		data, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("fixture-row %s", data)
		n++
	}
	if n != 4 {
		t.Fatalf("hydrated %d events", n)
	}
}

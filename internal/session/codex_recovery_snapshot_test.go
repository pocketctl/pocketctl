package session

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestRecoverySnapshot(t *testing.T) {
	pid := os.Getpid()
	birth, err := platform.ProcessStartIdentity(pid)
	if err != nil || birth == "" {
		t.Skip("no process birth proof")
	}
	client := &fakeCodexRuntimeClient{}
	runtime := &codexAppServerRuntime{PID: pid, ProcessStartIdentity: birth, Client: client}
	coord := &codexCoordinator{runtime: runtime, generation: 4, activeTurn: map[string]string{"thread": "T3"}}
	sm := &SessionManager{sessions: map[string]*ProcessState{"thread": {Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged}}}
	sm.sessions["thread"].Backend = newCodexAppServerBackend(sm, coord, client, 4)
	snapshot := func(req string) map[string]any {
		meta := sm.codexSessionMetadata(protocol.DaemonEvent{SessionID: "thread", Type: "session_meta", RequestID: req})
		b, _ := json.Marshal(meta)
		var fields map[string]any
		if err := json.Unmarshal(b, &fields); err != nil {
			t.Fatal(err)
		}
		return fields
	}
	first := snapshot("read")
	if first["recovery_turn"] != "T3" || first["recovery_instance"] == nil {
		t.Fatal("live managed turn has no verifiable instance/turn")
	}
	if snapshot("")["recovery_instance"] != nil {
		t.Fatal("unsolicited metadata is not a proof")
	}
	if snapshot("retry")["recovery_instance"] != first["recovery_instance"] {
		t.Fatal("unstable identity")
	}
	runtime.ProcessStartIdentity = "reused"
	if snapshot("new")["recovery_instance"] != nil {
		t.Fatal("PID reuse")
	}
	runtime.ProcessStartIdentity = birth
	coord.generation++
	if snapshot("new")["recovery_instance"] != nil {
		t.Fatal("replaced generation")
	}
	coord.generation--
	sm.sessions["thread"].ControlMode = protocol.ControlLegacyReadOnly
	if snapshot("new")["recovery_instance"] != nil {
		t.Fatal("read-only")
	}
}

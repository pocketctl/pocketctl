package session

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestRestoreCodexObserverStatusPreservesOwnershipAndActivity(t *testing.T) {
	for _, tc := range []struct {
		name, agent, source, mode, status string
		want                              bool
	}{
		{"desktop", adapter.AgentCodexDesktop, "observer", protocol.ControlLegacyReadOnly, protocol.StatusIdle, true},
		{"managed", adapter.AgentCodex, "daemon", protocol.ControlManaged, protocol.StatusIdle, false},
		{"terminal", adapter.AgentCodex, "terminal", protocol.ControlLegacyReadOnly, protocol.StatusIdle, false},
		{"unsupported status", adapter.AgentCodexDesktop, "observer", protocol.ControlLegacyReadOnly, protocol.StatusExited, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := make(chan protocol.DaemonEvent, 8)
			sm := NewSessionManager(out)
			activity := time.Now().Add(-time.Hour)
			ps := &ProcessState{SessionID: "restore", Agent: tc.agent, Source: tc.source,
				ControlMode: tc.mode, Status: protocol.StatusBusy, LastActivityAt: activity, TurnStartedAt: activity}
			sm.sessions[ps.SessionID] = ps
			if got := sm.RestoreCodexObserverStatus(ps.SessionID, tc.status); got != tc.want {
				t.Fatalf("restored=%v want %v", got, tc.want)
			}
			if !ps.LastActivityAt.Equal(activity) || ps.Agent != tc.agent || ps.Source != tc.source || ps.ControlMode != tc.mode || len(out) != 0 {
				t.Fatalf("restoration changed activity/ownership or emitted live events: %+v", ps)
			}
			if tc.want {
				if ps.Status != tc.status || !ps.TurnStartedAt.IsZero() {
					t.Fatalf("completed history did not clear busy state: %+v", ps)
				}
			} else if ps.Status != protocol.StatusBusy || !ps.TurnStartedAt.Equal(activity) {
				t.Fatalf("rejected restoration changed lifecycle: %+v", ps)
			}
		})
	}
}

func TestDesktopMetadataLookupDoesNotPublishOrBlockFirstRealTurn(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	dir := filepath.Join(home, "sessions", "2026", "12", "18")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-12-18T08-28-09-thread.jsonl")
	const meta = `{"type":"session_meta","payload":{"id":"thread","originator":"Codex Desktop","cwd":"/project"}}` + "\n"
	if err := os.WriteFile(path, []byte(meta), 0600); err != nil {
		t.Fatal(err)
	}
	out := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(out)
	if !sm.EnsureSessionLoaded("thread") {
		t.Fatal("historical observer classification lost")
	}
	sm.ResyncSessions()
	if len(out) != 0 || len(sm.ListSessions()) != 0 || len(sm.ActiveRootSessionIDs()) != 0 {
		t.Fatal("lookup published an empty Desktop session")
	}
	if err := os.WriteFile(path, []byte(meta+`{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		_, start := sm.RegisterObservedSessionForHistory("thread", "/project", protocol.StatusIdle, adapter.AgentCodexDesktop)
		if start != (attempt == 0) {
			t.Fatalf("tailer start=%v on attempt %d", start, attempt)
		}
	}
	if len(sm.ActiveRootSessionIDs()) != 1 || len(sm.ListSessions()) != 1 {
		t.Fatal("real turn missing")
	}
}

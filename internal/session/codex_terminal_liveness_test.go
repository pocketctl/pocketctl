package session

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexUpgradeReconcilesOnlyVerifiedExits(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(out)
	sm.RegisterTerminalSession("old", "/project", 0, "", "busy", "codex")
	var log bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&log, nil))
	process := platform.ProcessSnapshot{PID: 42, Executable: "/bin/codex", CWD: "/project"}
	check := func(ps []platform.ProcessSnapshot, err error) bool {
		return sm.ReconcileNativeCodexTerminals(func() ([]platform.ProcessSnapshot, error) { return ps, err }, true, logger)
	}
	if !check(nil, errors.New("denied")) || !check([]platform.ProcessSnapshot{process, {PID: 43, Executable: "codex", CWD: "/project"}}, nil) {
		t.Fatal("uncertain binding admitted an upgrade")
	}
	if !strings.Contains(log.String(), "session=old") || !strings.Contains(log.String(), "unresolved_terminal_binding") {
		t.Fatal(log.String())
	}
	if len(out) != 0 || sm.HasExitedCodexTerminal("old") {
		t.Fatal("uncertain session retired")
	}
	if check(nil, nil) || !sm.HasExitedCodexTerminal("old") || sm.BusyForDaemonUpdate() {
		t.Fatal("stale observation still blocks upgrade")
	}
	ev := <-out
	if ev.Status != "exited" || ev.SessionID != "old" || ev.ExitReason != protocol.ExitReasonUnknown {
		t.Fatal(ev)
	}
	sm.PublishTerminalDiscovery(context.Background(), protocol.DaemonEvent{
		Type: "session_discovered", SessionID: "old", Agent: "codex", Source: "terminal", Status: "busy",
	})
	if delayed := <-out; delayed.Status != "exited" || delayed.ExitReason != protocol.ExitReasonUnknown {
		t.Fatal(delayed)
	}
	if check(nil, nil) || len(out) != 0 {
		t.Fatal("duplicate exit on retry")
	}
	if !check([]platform.ProcessSnapshot{process}, nil) {
		t.Fatal("cutover ignored CLI started after preflight")
	}
	sm.RegisterTerminalSession("live", "/project", 42, "", "idle", "codex")
	if !check([]platform.ProcessSnapshot{process}, nil) {
		t.Fatal("idle CLI admitted")
	}
	sm.EndMonitoredProcess("live", 41)
	if sm.HasExitedCodexTerminal("live") {
		t.Fatal("stale PID retired live session")
	}
	sm.EndMonitoredProcess("live", 42)
	if !sm.HasExitedCodexTerminal("live") {
		t.Fatal("missed observed process exit")
	}
}

func TestCodexReconcileRetainsConcurrentResumeAndOtherOwners(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.RegisterTerminalSession("resume", "/p", 0, "", "busy", "codex")
	sm.sessions["managed"] = &ProcessState{SessionID: "managed", Agent: "codex", Source: "terminal", ControlMode: protocol.ControlManaged, Status: "idle"}
	sm.sessions["desktop"] = &ProcessState{SessionID: "desktop", Agent: "codex-desktop", Source: "observer", Status: "idle"}
	sm.ReconcileNativeCodexTerminals(func() ([]platform.ProcessSnapshot, error) {
		sm.RegisterTerminalSession("resume", "/p", 37, "", "idle", "codex")
		return nil, nil
	}, false, slog.Default())
	for _, s := range sm.ListSessions() {
		if s.Status != "idle" {
			t.Fatal(s)
		}
	}
}

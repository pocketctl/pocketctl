//go:build linux || darwin

package session

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestDaemonUpdateAdmissionPreservesQuotaAndInteractions(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
	sm.sessions["external"] = &ProcessState{Source: "terminal", Agent: adapter.AgentClaude, Status: protocol.StatusRunning}
	sm.sessions["observe"] = &ProcessState{Source: "observer", Agent: adapter.AgentCodexDesktop, Status: protocol.StatusIdle}
	if p := sm.UpdatePlan(false); p.Wait != "" || p.Live() || len(sm.ActiveRootSessionIDs()) != 2 {
		t.Fatalf("independent sessions: %+v", p)
	}
	sm.sessions["local"] = &ProcessState{Agent: adapter.AgentClaude, Status: protocol.StatusIdle, ClaudePrintSession: true}
	if p := sm.UpdatePlan(false); p.Wait != "" || p.Required["local"].Kind != "print" {
		t.Fatalf("idle: %+v", p)
	}
	sm.sessions["local"].PendingRequestID = "req"
	if p := sm.UpdatePlan(false); p.Wait != "waiting_for_interaction" {
		t.Fatalf("approval: %+v", p)
	}
	sm.sessions["local"].PendingRequestID = ""
	sm.sessions["local"].Status = protocol.StatusRunning
	if p := sm.UpdatePlan(false); p.Wait != "waiting_for_sessions" {
		t.Fatalf("running print process: %+v", p)
	}
	delete(sm.sessions, "local")
	release, err := sm.admitUpdateSensitiveOperation()
	if err != nil {
		t.Fatal(err)
	}
	if !sm.BusyForDaemonUpdate() {
		t.Fatal("missed concurrent operation")
	}
	release()
	sm.UpdateBarrier = func() bool { return true }
	if _, err := sm.admitUpdateSensitiveOperation(); err == nil || sm.BusyForDaemonUpdate() {
		t.Fatal("admission crossed gate or leaked counter")
	}
}

func TestDaemonUpdateLiveExecAndRollback(t *testing.T) {
	root := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDaemonUpdateExecHelper$")
	cmd.Env = append(os.Environ(), "HOME="+root, "POCKETCTL_TEST_EXEC_ROOT="+root)
	cmd.WaitDelay = time.Second
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("exec: %v\n%s", err, out)
	}
	body, err := os.ReadFile(filepath.Join(root, "pty-input"))
	if err != nil || string(body) != "after" {
		t.Fatalf("PTY input: %q %v", body, err)
	}
	calls, err := os.ReadFile(filepath.Join(root, "calls"))
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"session/create", "session/send", "session/stop", "session/close"} {
		if strings.Count(string(calls), method+"\n") != 1 {
			t.Fatalf("missing or repeated %s: %s", method, calls)
		}
	}
}

// Replace a subprocess twice, including a failed exec before the real one.
// A parent using a simulated restart cannot exercise descriptor inheritance.
func TestDaemonUpdateExecHelper(t *testing.T) {
	root := os.Getenv("POCKETCTL_TEST_EXEC_ROOT")
	if root == "" {
		t.Skip("subprocess only")
	}
	h, err := TakeDaemonHandoff()
	if err != nil {
		t.Fatal(err)
	}
	out := make(chan protocol.DaemonEvent, 128)
	sm := NewSessionManager(out)
	policy, err := NewCwdPolicy([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	if h == nil {
		script := filepath.Join(root, "zcode")
		if err := os.WriteFile(script, []byte("#!/bin/sh\nexec '"+os.Args[0]+"' -test.run='^TestZcodeManagedFakeAppServer$'\n"), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("POCKETCTL_ZCODE_FAKE_SERVER", "1")
		t.Setenv("POCKETCTL_ZCODE_FAKE_CALL_LOG", filepath.Join(root, "calls"))
		sm.createDeps.resolveAgentCLI = func(protocol.SessionConfig) (string, error) { return script, nil }
		_, err := sm.CreateSession(context.Background(), protocol.SessionConfig{Cwd: root, Agent: adapter.AgentZcodeManaged, Force: true, Prompt: "wait"})
		if err != nil {
			t.Fatal(err)
		}
		waitForZcodeEvent(t, out, func(e protocol.DaemonEvent) bool {
			return e.Type == "session_status" && e.Status == protocol.StatusRunning
		})
		cmd := exec.Command("/bin/sh", "-c", `read -r line && printf %s "$line" > pty-input`)
		cmd.Dir = root
		master, err := platform.NewPTYProvider().Start(cmd, nil)
		if err != nil {
			t.Fatal(err)
		}
		sm.mu.Lock()
		sm.sessions["pty"] = &ProcessState{SessionID: "pty", Source: "daemon", Agent: adapter.AgentClaude, Status: protocol.StatusIdle, Cwd: root, Cmd: cmd, Pid: cmd.Process.Pid, PTY: master}
		sm.mu.Unlock()
		plan := sm.UpdatePlan(true)
		if plan.Wait != "" || len(plan.Required) != 2 || !plan.Required["zses_vertical"].Busy {
			t.Fatalf("plan: %+v", plan)
		}
		if err := sm.ExecDaemonUpdate(filepath.Join(root, "missing"), "task", "attempt", plan, false); err == nil {
			t.Fatal("missing executable")
		}
		t.Fatal(sm.ExecDaemonUpdate(os.Args[0], "task", "forward", plan, false))
	}
	if err := h.Restore(sm); err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(4 * time.Second)
	for !sm.RecoveredUpdate(h.Plan) {
		if time.Now().After(until) {
			t.Fatalf("recovery failed: %+v", h.Plan)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if h.Challenge == "forward" {
		t.Fatal(sm.ExecDaemonUpdate(os.Args[0], "task", "restore", h.Plan, true))
	}
	if h.Challenge != "restore" || h.Task != "task" {
		t.Fatal(h.Challenge)
	}
	sm.mu.RLock()
	ps := sm.sessions["pty"]
	master, done := ps.PTY, ps.PTYDone
	sm.mu.RUnlock()
	if _, err := master.Write([]byte("after")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("lost PTY child")
	}
	if err := sm.InterruptSession("zses_vertical"); err != nil {
		t.Fatal(err)
	}
	if err := sm.KillSession("zses_vertical"); err != nil {
		t.Fatal(err)
	}
	if err := sm.ShutdownZcodeManaged(); err != nil {
		t.Fatal(err)
	}
}

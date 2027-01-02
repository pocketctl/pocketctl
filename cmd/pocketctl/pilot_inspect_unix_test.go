//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

type pilotTestRuntime struct {
	info     session.SessionInfo
	perm     protocol.PermissionConfig
	identity error
}

func (t pilotTestRuntime) ListSessions() []session.SessionInfo { return []session.SessionInfo{t.info} }
func (t pilotTestRuntime) GetPermissionMeta(string) (*protocol.PermissionConfig, bool, []string, bool) {
	return &t.perm, true, nil, true
}
func (t pilotTestRuntime) ValidateExecutionIdentity(string) error { return t.identity }
func TestPilotInspector(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(root, "work")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	policy, err := session.NewCwdPolicy([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	runtime := pilotTestRuntime{info: session.SessionInfo{SessionID: "s", Agent: "codex", Status: protocol.StatusIdle, StartedAt: time.Now(), Source: "daemon", ControlMode: protocol.ControlManaged, Cwd: cwd}, perm: protocol.PermissionConfig{Agent: "codex", ApprovalPolicy: "never", SandboxMode: "read-only"}}
	result := inspectManagedSession(runtime, policy, "h", "s")
	if result == nil || !result.Idle || !result.Mutable || result.Workspace == "" {
		t.Fatal("incomplete observation")
	}
	for _, change := range []func(*pilotTestRuntime){
		func(r *pilotTestRuntime) { r.info.Source = "observer" },
		func(r *pilotTestRuntime) { r.info.Cwd = filepath.Dir(root) },
		func(r *pilotTestRuntime) { r.perm.DangerousBypass = true },
		func(r *pilotTestRuntime) { r.perm.ApprovalPolicy = "on-request" },
		func(r *pilotTestRuntime) { r.identity = errors.New("identity changed") },
	} {
		candidate := runtime
		change(&candidate)
		if inspectManagedSession(candidate, policy, "h", "s") != nil {
			t.Fatal("unexpected proof")
		}
	}
	if err := os.Rename(cwd, cwd+"-old"); err != nil {
		t.Fatal(err)
	}
	if inspectManagedSession(runtime, policy, "h", "s") != nil {
		t.Fatal("missing directory")
	}
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	after := inspectManagedSession(runtime, policy, "h", "s")
	if after == nil || after.Workspace == result.Workspace {
		t.Fatal("directory identity reused")
	}
}

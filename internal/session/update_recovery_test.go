package session

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestUpdateProjectRecovery(t *testing.T) {
	var mu sync.Mutex
	starts := map[string]int{}
	active, maxActive := 0, 0
	both := make(chan struct{})
	project := func(name string, required bool) projectRecovery {
		return projectRecovery{name: name, required: required, start: func(ctx context.Context) error {
			mu.Lock()
			starts[name]++
			n := starts[name]
			active++
			if active > maxActive {
				maxActive = active
			}
			if active == 2 && n == 1 && len(starts) == 2 {
				close(both)
			}
			if !required && (starts["a"] != 2 || starts["b"] != 1 || starts["c"] != 1) {
				t.Error("optional project ran before handoff")
			}
			mu.Unlock()
			defer func() { mu.Lock(); active--; mu.Unlock() }()
			select {
			case <-both:
			case <-ctx.Done():
				return ctx.Err()
			}
			if name == "a" && n == 1 {
				return fmt.Errorf("initialize: %w", context.DeadlineExceeded)
			}
			return nil
		}}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := recoverProjectBatch(ctx, []projectRecovery{project("z", false), project("a", true), project("b", true), project("c", true)}, true)
	if err != nil || maxActive != 2 || starts["a"] != 2 || starts["z"] != 1 {
		t.Fatalf("starts=%v max=%d err=%v", starts, maxActive, err)
	}
}

func TestUpdateProjectRecoveryStops(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	p := projectRecovery{name: "owner", required: true, start: func(context.Context) error { calls++; cancel(); return context.DeadlineExceeded }}
	if err := recoverProjectBatch(ctx, []projectRecovery{p}, true); err == nil || calls != 1 {
		t.Fatal(err, calls)
	}
	calls = 0
	permanent := errors.New("owner conflict")
	p.start = func(context.Context) error { calls++; return permanent }
	if err := recoverProjectBatch(context.Background(), []projectRecovery{p}, true); !errors.Is(err, permanent) || calls != 1 {
		t.Fatal(err, calls)
	}
}

func TestUpdateProofRequiresEveryOwner(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
	plan := UpdatePlan{Required: map[string]UpdateOwner{}}
	for i := 0; i < 13; i++ {
		id := fmt.Sprintf("%08x-0000-4000-8000-000000000000", i)
		plan.Required[id] = UpdateOwner{Agent: "codex", Kind: "codex-idle", PID: 100 + i}
		client := newFakeCodexRuntimeClient()
		c := &codexCoordinator{runtime: &codexAppServerRuntime{Client: client, PID: 200 + i}, generation: 3}
		sm.sessions[id] = &ProcessState{Agent: "codex", Status: "idle", Backend: newCodexAppServerBackend(sm, c, client, 3)}
	}
	if !sm.RecoveredUpdate(plan) {
		t.Fatal("healthy replacement of idle project was rejected")
	}
	key := "0000000c-0000-4000-8000-000000000000"
	delete(sm.sessions, key)
	report := sm.UpdateRecovery(plan)
	if sm.RecoveredUpdate(plan) || report.Restored != 12 || report.Total != 13 || len(report.Pending) != 1 || report.Pending[0].ID != "0000000c" || report.Pending[0].Reason != "missing" {
		t.Fatal(report)
	}
	plan.Required[key] = UpdateOwner{Agent: "codex", Kind: "codex", PID: 12}
	sm.sessions[key] = sm.sessions["00000001-0000-4000-8000-000000000000"]
	if sm.RecoveredUpdate(plan) {
		t.Fatal("wrong persistent server PID")
	}
}

// Exercise the real on-disk roster, capability check and coordinator path.
// The mandatory project sorts after the optional one, as on a large host.
func TestRecoveryUsesOriginalProjectRoster(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	p := sm.CodexRuntimeProvider()
	p.resolve = func() (string, string, error) { return "/opt/codex", "0.178.0", nil }
	p.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "test", IdleOnlyContext: true, HiddenContext: true}, nil
	}
	var calls []string
	p.coordinatorFactory = func(adapter.CodexHomeProfile) *codexCoordinator {
		c := newCodexCoordinator(sm)
		c.startPrivateProject = func(ctx context.Context, _, _ string, _ uint64) (*codexAppServerRuntime, error) {
			calls = append(calls, c.projectCwd)
			if _, ok := ctx.Deadline(); !ok {
				t.Error("missing attempt deadline")
			}
			return nil, context.DeadlineExceeded
		}
		return c
	}
	a, b := t.TempDir(), t.TempDir()
	a, err := filepath.EvalSymlinks(a)
	if err != nil {
		t.Fatal(err)
	}
	b, err = filepath.EvalSymlinks(b)
	if err != nil {
		t.Fatal(err)
	}
	if projectRuntimeKey(a) > projectRuntimeKey(b) {
		a, b = b, a
	}
	const id = "abcdef12-aaaa-4222-abcd-123412341234"
	for cwd, thread := range map[string]string{a: "other", b: id} {
		state := &daemon.CodexAppServerState{Cwd: cwd, PID: 99999999, PrivateStdio: true, Threads: []string{thread}}
		if err := daemon.WriteCodexAppServerStateAt(filepath.Join(projectStateDir(), projectRuntimeKey(cwd)+".state"), state); err != nil {
			t.Fatal(err)
		}
	}
	plan := UpdatePlan{Required: map[string]UpdateOwner{id: {Kind: "codex-idle", Agent: "codex"}}}
	err = p.recoverProjects(context.Background(), plan)
	if !errors.Is(err, context.DeadlineExceeded) || len(calls) != 4 || calls[0] != b || calls[1] != b || calls[2] != b || calls[3] != a {
		t.Fatalf("launch order %v: %v", calls, err)
	}
	report := sm.UpdateRecovery(plan)
	if len(report.Pending) != 1 || report.Pending[0].Reason != "timeout" || report.Pending[0].ID != "abcdef12" {
		t.Fatal(report)
	}
}

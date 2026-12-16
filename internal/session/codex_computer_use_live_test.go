//go:build darwin

package session

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Opt in with the real Codex executable and a trusted bundled plugin cache.
// Copy only plugin packages, never the user's profile or login. The probe
// starts no model turn, grants no permissions and requires no open browser.
func TestInstalledCodexComputerUseRecovery(t *testing.T) {
	binary, plugins := os.Getenv("POCKETCTL_CU_CODEX"), os.Getenv("POCKETCTL_CU_BUNDLED")
	if binary == "" || plugins == "" {
		t.Skip("requires POCKETCTL_CU_CODEX and POCKETCTL_CU_BUNDLED")
	}
	if !filepath.IsAbs(binary) || !filepath.IsAbs(plugins) {
		t.Fatal("absolute paths required")
	}
	// Darwin's socket path limit can be exceeded by the default temporary
	// directory plus the profile ID and a full-length project generation.
	t.Setenv("TMPDIR", "/tmp")
	t.Setenv("HOME", t.TempDir())
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", shortCodexRuntimeDir(t))
	for _, name := range []string{"unified-computer-use", "computer-use", "browser"} {
		dst := filepath.Join(home, "plugins", "cache", "openai-bundled", name)
		if err := os.CopyFS(dst, os.DirFS(filepath.Join(plugins, name))); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(`[plugins."unified-computer-use@openai-bundled"]
enabled = true
[plugins."computer-use@openai-bundled"]
enabled = true
`), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = binary
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 115*time.Second)
	defer cancel()
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4096))
	allowCwdForTest(t, sm)
	p := sm.CodexRuntimeProvider()
	p.probe = (agentcontrol.CodexProbe{Timeout: 25 * time.Second}).Probe
	defer func() { shutdownInstalledCodexFixture(t, sm) }()
	cwd, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Exercise a managed terminal runtime in addition to the project runtime.
	lease, err := p.Acquire(ctx, agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: cwd, Intent: agentcontrol.IntentNew, OperationID: "cu-smoke"}})
	if err != nil {
		t.Fatal(err)
	}
	if lease.Mode != string(agentcontrol.LaunchManaged) {
		t.Fatal("terminal fallback")
	}
	func() {
		defer func() {
			_ = p.Release(context.Background(), agentcontrol.ReleaseRequest{Agent: agentcontrol.AgentCodex, Payload: agentcontrol.ReleasePayload{LeaseID: lease.LeaseID}})
		}()
		client, generation, ok := p.coordinator.backendClient()
		if !ok {
			t.Fatal("no terminal client")
		}
		p.coordinator.mu.Lock()
		probe := cuPluginProbe{client: client, generation: generation, shared: &p.coordinator.runtime.cuReadyTool}
		p.coordinator.mu.Unlock()
		var previous string
		var proof *cuToolProof
		for i := range 2 {
			var terminal struct{ Thread struct{ ID string } }
			if err := client.Call(ctx, "thread/start", map[string]any{"cwd": cwd, "ephemeral": true, "sandbox": "read-only", "approvalPolicy": "on-request"}, &terminal); err != nil {
				t.Fatal(err)
			}
			if terminal.Thread.ID == "" || terminal.Thread.ID == previous {
				t.Fatal("expected a distinct thread")
			}
			previous = terminal.Thread.ID
			status := pollInstalledCUPlugin(ctx, 500*time.Millisecond, func(check context.Context) string {
				value, _ := probe.wait(check, terminal.Thread.ID)
				return value
			})
			if status != "ready" {
				t.Fatalf("terminal plugin: %s", status)
			}
			current := probe.shared.Load()
			if i == 1 && current != nil && current == proof {
				t.Log("two distinct terminal threads confirmed the same connected tool and reused its validation")
			}
			proof = current
		}
		t.Log("managed terminal plugin ready")
	}()
	id, err := sm.CreateSession(ctx, protocol.SessionConfig{Agent: "codex", Cwd: cwd})
	if err != nil {
		t.Fatal(err)
	}
	checkPlugin := func(id string) *protocol.ComputerUseReport {
		var r *protocol.ComputerUseReport
		pollInstalledCUPlugin(ctx, 500*time.Millisecond, func(check context.Context) string {
			r = sm.ComputerUseReport(check, id)
			if r == nil {
				return "unavailable"
			}
			return r.Plugin
		})
		return r
	}
	orig := checkPlugin(id)
	if orig == nil || orig.Plugin != "ready" || orig.Origin != "project" || orig.Home != "different" || orig.CanRetry {
		t.Fatalf("initial diagnostics %+v", orig)
	}
	t.Logf("diagnostics %+v", orig)
	b, _, _ := sm.computerUseBackend(id)
	// The Go test runner has a temporary HOME. Simulate a known desktop
	// pipe failure and matching HOME only, keeping both actual processes.
	c := b.coord
	c.mu.Lock()
	c.runtime.launch.home = "match"
	c.mu.Unlock()
	c.computerUse.observe(b.generation, []protocol.DaemonEvent{{Type: "tool_result", SessionID: id, Tool: "cua_repl/js", ComputerUse: "desktop_pipe_failed"}}, time.Now())
	check := sm.ComputerUseReport(ctx, id)
	if check == nil || !check.CanRetry {
		t.Fatalf("fault injection %+v", check)
	}
	retry := &protocol.ComputerUseRetry{SourceID: id, Generation: check.Generation}
	newID, err := sm.CreateComputerUseRecovery(ctx, retry)
	if err != nil || newID == id || newID == "" {
		t.Fatalf("recovery %v", err)
	}
	fresh := checkPlugin(newID)
	after := sm.ComputerUseReport(ctx, id)
	t.Logf("fresh %+v; original %+v", fresh, after)
	if fresh == nil || fresh.Generation == check.Generation || fresh.CodexVersion != orig.CodexVersion || fresh.Plugin != "ready" || fresh.Origin != "recovery" || fresh.Last != "unknown" || after == nil || after.Plugin != "ready" || after.Generation != check.Generation || after.CanRetry {
		t.Fatal("runtime mismatch")
	}
	second, dir, _ := sm.computerUseBackend(newID)
	if dir != cwd || second.coord.codexHomeID != c.codexHomeID || second.client == b.client {
		t.Fatal("wrong profile, cwd or client")
	}
	if _, err = sm.CreateComputerUseRecovery(ctx, retry); err == nil {
		t.Fatal("double recovery")
	}
	if _, err = os.Stat(second.coord.runtimeStatePath()); err != nil {
		t.Fatal("missing recovery handoff")
	}
	t.Log("separate processes, same profile and cwd, duplicate refused")

	if err := sm.ShutdownCodex(); err != nil {
		t.Fatal(err)
	}
	sm = NewSessionManager(make(chan protocol.DaemonEvent, 4096))
	allowCwdForTest(t, sm)
	p = sm.CodexRuntimeProvider()
	p.probe = (agentcontrol.CodexProbe{Timeout: 25 * time.Second}).Probe
	if err := p.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	var normal, rec int
	p.projectsMu.Lock()
	projects := make([]*codexCoordinator, 0, len(p.projects))
	for _, q := range p.projects {
		projects = append(projects, q)
	}
	p.projectsMu.Unlock()
	for _, q := range projects {
		if q.projectCwd != cwd || q.codexHomeID != c.codexHomeID {
			continue
		}
		if _, live := q.status(); !live {
			t.Fatal("not live after recovery")
		}
		if q.recoveryProject {
			rec++
		} else {
			normal++
		}
	}
	t.Logf("after restart normal=%d recovery=%d", normal, rec)
	if normal != 1 || rec != 1 {
		t.Fatal("restart: lost project")
	}
}

// Cold plugin discovery can take several bounded reports. This loop belongs
// only to the live fixture. Never repeat a create or retry a definitive failure.
func pollInstalledCUPlugin(ctx context.Context, delay time.Duration, check func(context.Context) string) string {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	status := "unknown"
	for ctx.Err() == nil {
		status = check(ctx)
		switch status {
		case "unknown", "starting", "missing":
		default:
			return status
		}
		select {
		case <-ctx.Done():
			return status
		case <-time.After(delay):
		}
	}
	return status
}

func TestInstalledPluginColdStartFallback(t *testing.T) {
	for _, want := range []string{"ready", "failed", "disabled"} {
		checks := 0
		got := pollInstalledCUPlugin(context.Background(), time.Millisecond, func(context.Context) string {
			checks++
			if want == "ready" && checks < 5 {
				return "unknown"
			}
			return want
		})
		if got != want || want == "ready" && checks != 5 || want != "ready" && checks != 1 {
			t.Fatalf("%s: %v after %d", want, got, checks)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	checks := 0
	if status := pollInstalledCUPlugin(ctx, time.Second, func(context.Context) string { checks++; cancel(); return "starting" }); status != "starting" || checks != 1 {
		t.Fatalf("cancelled lookup: %s (%d)", status, checks)
	}
}

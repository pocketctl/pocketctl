package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexRuntimeStatusRequiresAHealthyExistingEndpoint(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	p := newCodexRuntimeProvider(NewSessionManager(make(chan protocol.DaemonEvent, 1)))
	p.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("status started a runtime")
		return nil, nil
	}
	status, err := p.Status(context.Background(), agentcontrol.RuntimeStatusRequest{})
	if err != nil || status.Mode == string(agentcontrol.LaunchManaged) {
		t.Fatalf("nonexistent runtime reports managed reachability: %+v %v", status, err)
	}
	p.coordinator.runtime = &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/status.sock", RemoteURI: "unix:///tmp/status.sock"}
	p.coordinator.probe = func(context.Context, *codexAppServerRuntime) error { return errors.New("unreachable") }
	status, err = p.Status(context.Background(), agentcontrol.RuntimeStatusRequest{})
	if err != nil || status.Mode == string(agentcontrol.LaunchManaged) || !strings.Contains(status.Reason, "unreachable") {
		t.Fatalf("failed endpoint reports reachable: %+v %v", status, err)
	}
	p.coordinator.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	status, err = p.Status(context.Background(), agentcontrol.RuntimeStatusRequest{})
	if err != nil || status.Mode != string(agentcontrol.LaunchManaged) || status.BaseURL == "" {
		t.Fatalf("healthy endpoint not reported: %+v %v", status, err)
	}
	p.coordinator.probe = func(ctx context.Context, _ *codexAppServerRuntime) error { <-ctx.Done(); return ctx.Err() }
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = p.Status(ctx, agentcontrol.RuntimeStatusRequest{})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("status lost caller cancellation: %v", err)
	}
}

func TestNativeCodexDiscoveryExplicitlyClearsOldManagedClaims(t *testing.T) {
	sm := NewSessionManager(nil)
	sm.sessions["native"] = &ProcessState{SessionID: "native", Agent: adapter.AgentCodex, Source: "terminal", Status: protocol.StatusIdle}
	if got := sm.SessionControlMode("native"); got != protocol.ControlLegacyReadOnly {
		t.Fatalf("native discovery omitted control revocation: %q", got)
	}
	if caps := sm.SessionCapabilities("native"); len(caps) != 1 || caps[0] != "history_sync" {
		t.Fatalf("native discovery lacks explicit history-only capabilities: %v", caps)
	}
	for _, s := range sm.ListSessions() {
		if s.SessionID == "native" && s.ControlMode != protocol.ControlLegacyReadOnly {
			t.Fatalf("snapshot retained ambiguous control: %+v", s)
		}
	}
}

func TestCodexRuntimeAcquireReturnsManagedRemoteAndLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	provider := newCodexRuntimeProvider(sm)
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.144.1", nil }
	provider.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"}, nil
	}
	provider.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock"}, nil
	}
	result, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: "/repo", Intent: agentcontrol.IntentNew, OperationID: "op-1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Mode != string(agentcontrol.LaunchManaged) || result.RemoteURI != "unix:///tmp/codex.sock" || result.Generation != 1 || result.LeaseID == "" {
		t.Fatalf("result=%+v", result)
	}
	if err := provider.BindLease(context.Background(), agentcontrol.LeaseBindRequest{Agent: agentcontrol.AgentCodex, Payload: agentcontrol.LeaseBindPayload{LeaseID: result.LeaseID, PID: os.Getpid()}}); err != nil {
		t.Fatal(err)
	}
	if err := provider.Release(context.Background(), agentcontrol.ReleaseRequest{Agent: agentcontrol.AgentCodex, Payload: agentcontrol.ReleasePayload{LeaseID: result.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	if active := sm.leases.Active(result.Generation); len(active) != 0 {
		t.Fatalf("leases=%+v", active)
	}
}

func TestCodexRuntimeAcquireSeparatesConfiguredHomes(t *testing.T) {
	userHome := t.TempDir()
	primaryHome := filepath.Join(userHome, ".codex")
	extraHome := filepath.Join(userHome, ".codex-proxy")
	for _, home := range []string{primaryHome, extraHome} {
		if err := os.MkdirAll(home, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", userHome)
	t.Setenv("CODEX_HOME", primaryHome)
	t.Setenv("POCKETCTL_CODEX_HOMES", extraHome)
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}

	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	provider := newCodexRuntimeProvider(sm)
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.144.1", nil }
	provider.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"}, nil
	}
	provider.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: 101, Endpoint: "/tmp/codex-primary.sock", RemoteURI: "unix:///tmp/codex-primary.sock"}, nil
	}
	provider.coordinator.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	provider.coordinatorFactory = func(adapter.CodexHomeProfile) *codexCoordinator {
		coord := newCodexCoordinator(sm)
		coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
			return &codexAppServerRuntime{PID: 202, Endpoint: "/tmp/codex-proxy.sock", RemoteURI: "unix:///tmp/codex-proxy.sock"}, nil
		}
		coord.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
		return coord
	}

	resolvedPrimary, err := agentcontrol.ResolveCodexHome(primaryHome, userHome)
	if err != nil {
		t.Fatal(err)
	}
	resolvedExtra, err := agentcontrol.ResolveCodexHome(extraHome, userHome)
	if err != nil {
		t.Fatal(err)
	}
	primaryID := agentcontrol.CodexHomeID(resolvedPrimary)
	extraID := agentcontrol.CodexHomeID(resolvedExtra)
	acquire := func(operationID, homeID string) agentcontrol.AcquireResult {
		result, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{
			Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
			Payload: agentcontrol.AcquirePayload{
				CWD: "/repo", Intent: agentcontrol.IntentNew, OperationID: operationID, CodexHomeID: homeID,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}

	primary := acquire("primary", primaryID)
	extra := acquire("proxy", extraID)
	if primary.RemoteURI != "unix:///tmp/codex-primary.sock" || extra.RemoteURI != "unix:///tmp/codex-proxy.sock" || primary.RemoteURI == extra.RemoteURI {
		t.Fatalf("configured homes shared one runtime: primary=%+v extra=%+v", primary, extra)
	}
	primaryState, err := daemon.ReadCodexAppServerState()
	if err != nil {
		t.Fatal(err)
	}
	if primaryState.Endpoint != "/tmp/codex-primary.sock" {
		t.Fatalf("additional home overwrote primary runtime state: %+v", primaryState)
	}
	extraStates, err := filepath.Glob(filepath.Join(userHome, ".pocketctl", "codex-home-runtimes", "*.state"))
	if err != nil {
		t.Fatal(err)
	}
	if len(extraStates) != 1 {
		t.Fatalf("additional home runtime state files=%v, want one isolated state", extraStates)
	}
	extraState, err := daemon.ReadCodexAppServerStateAt(extraStates[0])
	if err != nil {
		t.Fatal(err)
	}
	if extraState.Endpoint != "/tmp/codex-proxy.sock" {
		t.Fatalf("additional home state=%+v", extraState)
	}
	for path, wantID := range map[string]string{
		daemon.CodexAppServerStatePath(): primaryID,
		extraStates[0]:                   extraID,
	} {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var wire map[string]any
		if err := json.Unmarshal(raw, &wire); err != nil {
			t.Fatal(err)
		}
		if wire["codex_home_id"] != wantID {
			t.Fatalf("runtime state %s has codex_home_id=%v, want %s", path, wire["codex_home_id"], wantID)
		}
	}
	if err := provider.Release(context.Background(), agentcontrol.ReleaseRequest{
		Agent:   agentcontrol.AgentCodex,
		Payload: agentcontrol.ReleasePayload{LeaseID: extra.LeaseID},
	}); err != nil {
		t.Fatal(err)
	}
	extraState, err = daemon.ReadCodexAppServerStateAt(extraStates[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(extraState.Leases) != 0 {
		t.Fatalf("released additional-home lease remained persisted: %+v", extraState.Leases)
	}
}

func TestCodexRuntimeAcquireDoesNotRewriteLauncherOrShellFiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", "/opt/codex/bin:/usr/bin:/bin")
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	configPath, err := agentcontrol.ConfigPath()
	if err != nil {
		t.Fatal(err)
	}
	fixtures := map[string]struct {
		content string
		mode    os.FileMode
	}{
		filepath.Join(home, ".pocketctl", "bin", "codex"):     {"#!/bin/sh\n# pocketctl-agent-launcher-v2\n", 0o755},
		filepath.Join(home, ".pocketctl", "shell", "path.sh"): {"export PATH=fixture\n", 0o600},
		filepath.Join(home, ".zshrc"):                         {"# zsh fixture\n", 0o600},
		filepath.Join(home, ".bash_profile"):                  {"# bash profile fixture\n", 0o600},
		filepath.Join(home, ".bashrc"):                        {"# bashrc fixture\n", 0o600},
	}
	for path, fixture := range fixtures {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(fixture.content), fixture.mode); err != nil {
			t.Fatal(err)
		}
	}

	type fileSnapshot struct {
		info    os.FileInfo
		content string
		mode    os.FileMode
		modTime int64
	}
	paths := []string{configPath}
	for path := range fixtures {
		paths = append(paths, path)
	}
	before := make(map[string]fileSnapshot, len(paths))
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		before[path] = fileSnapshot{info: info, content: string(raw), mode: info.Mode(), modTime: info.ModTime().UnixNano()}
	}
	pathEnv := os.Getenv("PATH")

	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	provider := newCodexRuntimeProvider(sm)
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.144.1", nil }
	provider.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"}, nil
	}
	provider.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock"}, nil
	}
	result, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: "/repo", Intent: agentcontrol.IntentNew, OperationID: "readonly-acquire"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Mode != string(agentcontrol.LaunchManaged) {
		t.Fatalf("result=%+v want normal managed Acquire", result)
	}
	if got := os.Getenv("PATH"); got != pathEnv {
		t.Fatalf("PATH=%q want unchanged %q", got, pathEnv)
	}
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s after Acquire: %v", path, err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s after Acquire: %v", path, err)
		}
		want := before[path]
		if !os.SameFile(want.info, info) || string(raw) != want.content || info.Mode() != want.mode || info.ModTime().UnixNano() != want.modTime {
			t.Errorf("Acquire rewrote %s", path)
		}
	}
}

func TestCodexRuntimeAcquireFallsBackWhenDisabledOrOld(t *testing.T) {
	for _, test := range []struct {
		name    string
		state   string
		version string
	}{
		{"disabled", agentcontrol.StateDisabled, "0.144.1"},
		{"old", agentcontrol.StateEnabled, "0.144.0"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			cfg := agentcontrol.DefaultConfig()
			cfg.Codex.State = test.state
			cfg.Codex.RealBinary = "/opt/codex"
			if err := agentcontrol.SaveConfig(cfg); err != nil {
				t.Fatal(err)
			}
			sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
			provider := newCodexRuntimeProvider(sm)
			provider.resolve = func() (string, string, error) { return "/opt/codex", test.version, nil }
			provider.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
				t.Fatal("fallback must not start app-server")
				return nil, errors.New("unreachable")
			}
			result, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(), Payload: agentcontrol.AcquirePayload{OperationID: "op"}})
			if err != nil {
				t.Fatal(err)
			}
			if result.Mode != string(agentcontrol.LaunchNative) || result.RealBinary != "/opt/codex" {
				t.Fatalf("result=%+v", result)
			}
		})
	}
}

func TestCodexRuntimeAcquireStartsNewGenerationWhilePreviousHasActiveLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}

	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	provider := newCodexRuntimeProvider(sm)
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.147.0", nil }
	provider.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "new-schema"}, nil
	}
	provider.coordinator.runtime = &codexAppServerRuntime{
		PID: 123, Endpoint: "/tmp/codex-old.sock", RemoteURI: "unix:///tmp/codex-old.sock",
		Stop: func() error {
			t.Fatal("active terminal must preserve the old runtime")
			return nil
		},
	}
	provider.coordinator.binary = "/opt/codex"
	provider.coordinator.version = "0.146.1"
	provider.coordinator.schemaHash = "old-schema"
	provider.coordinator.generation = 4
	provider.coordinator.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	if err := sm.leases.Register(agentcontrol.Lease{ID: "active-terminal", Agent: agentcontrol.AgentCodex, PID: os.Getpid(), Generation: 4}); err != nil {
		t.Fatal(err)
	}

	provider.coordinatorFactory = func(adapter.CodexHomeProfile) *codexCoordinator {
		next := newCodexCoordinator(sm)
		next.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
			return &codexAppServerRuntime{PID: 124, Endpoint: "/tmp/new.sock", RemoteURI: "unix:///tmp/new.sock"}, nil
		}
		next.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
		return next
	}
	result, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: "/repo", Intent: agentcontrol.IntentNew, OperationID: "after-upgrade"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Mode != string(agentcontrol.LaunchManaged) || result.Generation != 5 || result.RemoteURI != "unix:///tmp/new.sock" || result.LeaseID == "" {
		t.Fatalf("expected new managed generation, got %+v", result)
	}
	leases := sm.leases.Snapshot()
	if len(leases) != 2 || leases["active-terminal"].Generation != 4 || leases[result.LeaseID].Generation != 5 {
		t.Fatalf("misrouted leases: %+v", leases)
	}
	if provider.coordinatorForGeneration(4) == nil || provider.coordinatorForGeneration(5) == nil {
		t.Fatal("both generations must remain addressable")
	}
	// A third installed release must be usable even when both predecessors
	// have leases and neither has a recoverable terminal client.
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.177.0", nil }
	third, err := provider.Acquire(context.Background(), agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: "/repo", Intent: agentcontrol.IntentNew, OperationID: "third-version"},
	})
	if err != nil || third.Generation != 6 {
		t.Fatalf("third version: %+v, %v", third, err)
	}
	generations := provider.generationStatus(context.Background())
	if len(generations) != 3 {
		t.Fatalf("three generations have live terminals, got %d", len(generations))
	}
	for _, g := range generations {
		if g.Draining && (len(g.RetirementBlockers) != 1 || g.RetirementBlockers[0] != "terminal_lease") {
			t.Fatalf("missing lease blocker: %+v", g)
		}
	}

	// A failed fourth start must leave the healthy default published.
	factory := provider.coordinatorFactory
	provider.coordinatorFactory = func(profile adapter.CodexHomeProfile) *codexCoordinator {
		c := factory(profile)
		c.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
			return nil, errors.New("injected fourth version startup failure")
		}
		return c
	}
	provider.resolve = func() (string, string, error) { return "/opt/codex", "0.178.0", nil }
	_, err = provider.Acquire(context.Background(), agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(), Payload: agentcontrol.AcquirePayload{Intent: agentcontrol.IntentNew, OperationID: "failed-fourth"}})
	if err == nil {
		t.Fatal("injected startup failure ignored")
	}
	current, _, err := provider.coordinatorForHomeID("")
	if err != nil {
		t.Fatal(err)
	}
	if snap, live := current.status(); !live || snap.Generation != third.Generation {
		t.Fatalf("lost healthy default after failed start: %+v", snap)
	}
	report, err := agentcontrol.LoadCodexLaunchReport()
	if err != nil || report == nil || report.Requests != 3 || report.Exposed != 2 || report.TargetSelected != 1 || report.ExposedFailed != 1 {
		t.Fatalf("version overlap report: %+v, err %v", report, err)
	}
}

func TestCodexRuntimeRecoverAdoptsIncompatibleHandoffWithActiveLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	activeLeases := agentcontrol.NewLeaseRegistry()
	if err := activeLeases.Register(agentcontrol.Lease{ID: "active-terminal", Agent: agentcontrol.AgentCodex, PID: os.Getpid(), Generation: 7}); err != nil {
		t.Fatal(err)
	}
	state := &daemon.CodexAppServerState{
		PID: os.Getpid(), OwnerPID: 0, Endpoint: "/tmp/codex-old.sock", RemoteURI: "unix:///tmp/codex-old.sock",
		Binary: "/opt/codex", Version: "0.146.1", SchemaHash: "old-schema", Generation: 7,
		Leases:  activeLeases.Snapshot(),
		Threads: []string{"thr_keep"},
	}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}

	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	provider := newCodexRuntimeProvider(sm)
	provider.resolve = func() (string, string, error) { return "", "", errors.New("npm is replacing the installed CLI") }
	provider.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "new-schema"}, nil
	}
	adopted := false
	provider.coordinator.adopt = func(_ context.Context, got *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		adopted = true
		if got.Generation != state.Generation || got.Version != state.Version || got.SchemaHash != state.SchemaHash {
			t.Fatalf("handoff=%+v want persisted old identity", got)
		}
		return &codexAppServerRuntime{PID: state.PID, Endpoint: state.Endpoint, RemoteURI: state.RemoteURI}, nil
	}
	provider.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("active handoff must be adopted, not replaced")
		return nil, nil
	}

	if err := provider.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !adopted {
		t.Fatal("active incompatible handoff was not adopted")
	}
	snapshot, running := provider.coordinator.status()
	if !running || snapshot.Generation != 7 || snapshot.Version != "0.146.1" || snapshot.SchemaHash != "old-schema" {
		t.Fatalf("snapshot=%+v running=%t want adopted old identity", snapshot, running)
	}
	if !hasActiveCodexLease(sm.leases.Snapshot(), 7) {
		t.Fatalf("leases=%+v want restored active lease", sm.leases.Snapshot())
	}
}

func TestCodexRuntimeRecoverIsLazyWithoutHandoff(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	provider := newCodexRuntimeProvider(NewSessionManager(make(chan protocol.DaemonEvent, 1)))
	provider.resolve = func() (string, string, error) {
		t.Fatal("recovery without a handoff must not probe or start Codex")
		return "", "", nil
	}
	if err := provider.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
}

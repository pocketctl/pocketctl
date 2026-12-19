package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func projectResumeFixture(t *testing.T) (*CodexRuntimeProvider, *codexCoordinator, agentcontrol.AcquireRequest) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State, cfg.Codex.RealBinary = agentcontrol.StateEnabled, "/opt/codex"
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 64))
	p := sm.CodexRuntimeProvider()
	p.resolve = func() (string, string, error) { return "/opt/codex", "0.178.0", nil }
	p.probe = func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) {
		return agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "schema"}, nil
	}
	p.coordinator.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("unexpected second writer")
		return nil, nil
	}
	c, err := p.projectCoordinator(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c.runtime = &codexAppServerRuntime{Client: newFakeCodexRuntimeClient(), PID: os.Getpid(), Endpoint: "/tmp/test-project.sock", RemoteURI: "unix:///tmp/test-project.sock"}
	c.binary, c.version, c.schemaHash = "/opt/codex", "0.178.0", "schema"
	c.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	c.markSubscribed("project")
	sm.sessions["project"] = &ProcessState{SessionID: "project", Agent: "codex", Source: "daemon", Backend: newCodexAppServerBackend(sm, c, c.runtime.Client, c.generation), Status: protocol.StatusRunning}
	req := agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(), Payload: agentcontrol.AcquirePayload{Intent: agentcontrol.IntentResume, OperationID: "resume", CWD: c.projectCwd, SessionID: "project"}}
	return p, c, req
}

func TestCodexProjectResumeLeaseAndRecovery(t *testing.T) {
	p, c, req := projectResumeFixture(t)
	ctx := context.Background()
	c.setActiveTurn("project", "active")
	out, err := p.Acquire(ctx, req)
	if err != nil || out.Generation != c.generation || out.RemoteURI != c.runtime.RemoteURI || out.ResolvedSessionID != "project" {
		t.Fatalf("%+v %v", out, err)
	}
	if generations := p.generationStatus(ctx); len(generations) != 1 || generations[0].Generation != out.Generation || generations[0].Leases != 1 {
		t.Fatalf("project terminal missing from status: %+v", generations)
	}
	req.Payload.OperationID = "duplicate"
	if _, err := p.Acquire(ctx, req); err == nil || !strings.Contains(err.Error(), "already has a terminal") {
		t.Fatalf("duplicate: %v", err)
	}
	if err := p.BindLease(ctx, agentcontrol.LeaseBindRequest{Payload: agentcontrol.LeaseBindPayload{LeaseID: out.LeaseID, PID: os.Getpid()}}); err != nil {
		t.Fatal(err)
	}
	state, err := daemon.ReadCodexAppServerStateAt(c.statePath)
	if err != nil || state.Leases[out.LeaseID].SessionID != "project" {
		t.Fatalf("lease not persisted: %v", err)
	}
	// Adopt into a fresh daemon without its old backend or in-memory leases.
	other := NewSessionManager(make(chan protocol.DaemonEvent, 64)).CodexRuntimeProvider()
	restored, err := other.projectCoordinator(c.projectCwd)
	if err != nil {
		t.Fatal(err)
	}
	restored.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		return c.runtime, nil
	}
	caps, _ := p.probe(ctx, c.binary, c.version)
	if _, err := restored.ensureStarted(ctx, c.binary, c.version, caps); err != nil {
		t.Fatal(err)
	}
	defer restored.shutdown()
	if other.coordinatorForLease(out.LeaseID) != restored {
		t.Fatal("project lease lost on restart")
	}
	if err := other.Release(ctx, agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: out.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	if state, err = daemon.ReadCodexAppServerStateAt(c.statePath); err != nil || len(state.Leases) != 0 {
		t.Fatalf("lease not released: %v", err)
	}
}

func TestCodexProjectResumeRefusesUnverifiedOwner(t *testing.T) {
	for _, reason := range []string{"ambiguous", "private busy", "incompatible busy", "different home", "team", "adoption", "recovering", "backend only"} {
		t.Run(reason, func(t *testing.T) {
			p, c, req := projectResumeFixture(t)
			switch reason {
			case "ambiguous":
				p.coordinator.markSubscribed("project")
			case "private busy":
				c.runtime.RemoteURI = ""
				c.runtime.PrivateStdio = true
			case "incompatible busy":
				c.version = "0.170.0"
			case "different home":
				p.sm.sessions["project"].CodexHomeID = "other"
			case "team":
				c.teamProject = true
			case "adoption":
				c.adoptedThreads.Store("project", true)
			case "recovering":
				p.recovering.Add(1)
			case "backend only":
				c.restoreManagedThreads(nil)
			}
			out, err := p.Acquire(context.Background(), req)
			if reason == "backend only" {
				if err != nil || out.Generation != c.generation {
					t.Fatalf("lost backend owner: %v", err)
				}
				return
			}
			if err == nil || out.Mode != "" || len(p.sm.leases.Active(0)) != 0 {
				t.Fatalf("unsafe resume %+v %v", out, err)
			}
		})
	}
}

func TestCodexProjectMigrationRollback(t *testing.T) {
	b, src := lifecycleBackend(t)
	c := b.coord
	c.codexHome, c.codexHomeID, c.projectCwd = t.TempDir(), "home", t.TempDir()
	dst := newFakeCodexRuntimeClient()
	next := newVerifiedTestCodexCoordinator(b.sm)
	next.codexHome, next.codexHomeID, next.generation = c.codexHome, c.codexHomeID, 2
	next.runtime = &codexAppServerRuntime{Client: dst, PID: os.Getpid()}
	next.statePath = filepath.Join(t.TempDir(), "next.state")
	p := &CodexRuntimeProvider{sm: b.sm, coordinator: next, projects: map[string]*codexCoordinator{"test": c}}
	path := filepath.Join(c.codexHome, "sessions", "test.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("history"), 0600); err != nil {
		t.Fatal(err)
	}
	var r codexTransferThread
	r.Thread.ID, r.Thread.Path, r.Thread.Cwd, r.Thread.Status.Type = "a", path, c.projectCwd, "idle"
	src.results["thread/read"], _ = json.Marshal(r)
	src.results["thread/resume"] = src.results["thread/read"]
	src.results["thread/loaded/list"] = json.RawMessage(`{"data":[]}`)
	dst.results["thread/loaded/list"] = src.results["thread/loaded/list"]
	dst.errs["thread/resume"] = errors.New("unavailable")
	if err := p.transferTerminalThread(context.Background(), c, next, "a"); err == nil {
		t.Fatal("target should fail")
	}
	if !c.ownsTerminalThread("a") || c.threadDetached("a") || next.ownsTerminalThread("a") || len(c.pendingTransferSnapshot()) != 0 {
		t.Fatal("project ownership not restored")
	}
	delete(dst.errs, "thread/resume")
	dst.results["thread/resume"] = src.results["thread/read"]
	if err := p.transferTerminalThread(context.Background(), c, next, "a"); err != nil {
		t.Fatal(err)
	}
	if c.ownsTerminalThread("a") || !next.ownsTerminalThread("a") || b.sm.sessions["a"].Backend.(*CodexAppServerBackend).coord != next {
		t.Fatal("wrong owner after retry")
	}
}

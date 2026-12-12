package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

type queuedCUClient struct {
	codexRuntimeClient
	entered chan string
	release chan struct{}
}

func (c *queuedCUClient) Call(ctx context.Context, method string, params, reply any) error {
	if method != "mcpServerStatus/list" {
		return errors.New("unexpected RPC")
	}
	c.entered <- params.(map[string]any)["threadId"].(string)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.release:
		return json.Unmarshal([]byte(cuReady), reply)
	}
}

func newQueuedCUFixture(t *testing.T) (*SessionManager, *queuedCUClient) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0700); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
	allowCwdForTest(t, sm)
	rpc := &queuedCUClient{entered: make(chan string, 16), release: make(chan struct{}, 16)}
	cwd := t.TempDir()
	configure := func(id string, c *codexCoordinator, path string) {
		c.generation = 11
		c.version = "0.177.3"
		c.runtime = &codexAppServerRuntime{Client: rpc, launch: computerUseLaunch{"match", "default"}}
		b := newCodexAppServerBackend(sm, c, rpc, 11)
		sm.sessions[id] = &ProcessState{SessionID: id, Backend: b, Source: "terminal", Agent: adapter.AgentCodex, Cwd: path, Status: protocol.StatusIdle, ControlMode: protocol.ControlManaged}
	}
	p := sm.CodexRuntimeProvider()
	configure("source", p.coordinator, cwd)
	configure("sibling", p.coordinator, t.TempDir())
	profile, err := p.profileForHomeID(p.coordinator.codexHomeID)
	if err != nil {
		t.Fatal(err)
	}
	same, independent := newCodexCoordinator(sm), newCodexCoordinator(sm)
	same.configureCodexHome(profile)
	independent.configureCodexHome(profile)
	configure("same-project", same, cwd)
	configure("independent", independent, t.TempDir())
	return sm, rpc
}

func TestComputerUseRecoveryQueueScopesBoundsAndFreshness(t *testing.T) {
	sm, rpc := newQueuedCUFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	results := make(chan string, 16)
	queue := func(id string) {
		sm.QueueComputerUseRecovery(ctx, &protocol.ComputerUseRetry{SourceID: id, Generation: "11"}, time.Now().Add(time.Minute).UnixMilli(), func(created string, err error) {
			if created != "" || !errors.Is(err, errCURecovery) {
				results <- "unexpected " + created
				return
			}
			results <- id
		})
	}
	waitFor := func(ch chan string, want string) {
		t.Helper()
		select {
		case got := <-ch:
			if got != want {
				t.Fatalf("got %q, wanted %q", got, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for %s", want)
		}
	}
	queue("source")
	waitFor(rpc.entered, "source")
	queue("sibling")      // same runtime
	queue("same-project") // separate runtime in the same canonical scope
	queue("independent")
	waitFor(rpc.entered, "independent")
	queue("source") // overflow must finish without a fifth RPC
	waitFor(results, "source")
	select {
	case id := <-rpc.entered:
		t.Fatalf("concurrent conflicting RPC for %s", id)
	default:
	}
	sm.mu.Lock()
	sm.sessions["sibling"].PendingRequestID = "in-flight"
	sm.sessions["same-project"].Status = "busy"
	sm.mu.Unlock()
	close(rpc.release)
	seen := map[string]bool{}
	for i := 0; i < maxCURecoveries; i++ {
		select {
		case id := <-results:
			seen[id] = true
		case <-time.After(2 * time.Second):
			t.Fatal("lost receipt")
		}
	}
	if len(seen) != 4 || !seen["source"] || !seen["sibling"] || !seen["same-project"] || !seen["independent"] {
		t.Fatalf("receipts %v", seen)
	}
	select {
	case id := <-rpc.entered:
		t.Fatalf("stale queued request ran for %s", id)
	default:
	}
}

func TestComputerUseRecoveryQueueFIFOExpiryAndCancellation(t *testing.T) {
	sm, rpc := newQueuedCUFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan string, 8)
	queue := func(ctx context.Context, id string, expires time.Time) {
		sm.QueueComputerUseRecovery(ctx, &protocol.ComputerUseRetry{SourceID: "source", Generation: "11"}, expires.UnixMilli(), func(created string, err error) {
			if created != "" || !errors.Is(err, errCURecovery) {
				result <- "unexpected " + created
				return
			}
			result <- id
		})
	}
	valid := time.Now().Add(time.Minute)
	queue(ctx, "first", valid)
	select {
	case <-rpc.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("first did not enter")
	}
	queue(ctx, "second", valid)
	queue(ctx, "expired", time.Now().Add(-time.Second))
	canceled, stop := context.WithCancel(ctx)
	queue(canceled, "canceled", valid)
	stop()
	select {
	case id := <-result:
		if id != "canceled" {
			t.Fatal(id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("canceled request did not leave")
	}
	close(rpc.release)
	for _, want := range []string{"first", "second", "expired"} {
		select {
		case id := <-result:
			if id != want {
				t.Fatalf("queue order got %s want %s", id, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("lost receipt")
		}
	}
	if len(rpc.entered) != 1 {
		t.Fatalf("unexpected extra probes: %d", len(rpc.entered))
	}
}

func TestComputerUseRecoveryQueueRechecksBeforeStart(t *testing.T) {
	for _, scenario := range []string{"success", "uncertain", "generation", "approval", "read-only", "untrusted-cwd", "grant-expired"} {
		t.Run(scenario, func(t *testing.T) {
			sm, rpc := newQueuedCUFixture(t)
			p := sm.CodexRuntimeProvider()
			c := p.coordinator
			c.computerUse.observe(11, []protocol.DaemonEvent{{Type: "tool_result", Tool: "cua_repl/js", SessionID: "source", ComputerUse: "desktop_pipe_failed"}}, time.Now())
			sm.createDeps.resolveAgentCLI = func(protocol.SessionConfig) (string, error) { return "codex", nil }
			attempted := false
			sm.createDeps.startCodexManaged = func(_ *SessionManager, ctx context.Context, config protocol.SessionConfig, _, dir, _, _, _ string) (string, bool, error) {
				if config.Prompt != "" || config.Permission == nil || config.Permission.ApprovalPolicy != "on-request" || config.CodexHomeID != c.codexHomeID {
					return "", true, errors.New("unexpected recovery defaults")
				}
				if scenario == "approval" {
					sm.mu.Lock()
					sm.sessions["source"].PendingRequestID = "late-approval"
					sm.mu.Unlock()
				}
				fresh, err := p.recoveryCoordinator(ctx, dir, config.CodexHomeID)
				if err != nil {
					return "", true, err
				}
				if fresh == c || !fresh.recoveryProject {
					return "", true, errors.New("reused source")
				}
				attempted = true
				if scenario == "uncertain" {
					return "", true, errNativeSessionCreateUncertain
				}
				return "new", true, nil
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			type result struct {
				id  string
				err error
			}
			done := make(chan result, 1)
			expires := time.Now().Add(time.Minute)
			if scenario == "grant-expired" {
				expires = time.Now().Add(time.Second)
			}
			sm.QueueComputerUseRecovery(ctx, &protocol.ComputerUseRetry{SourceID: "source", Generation: "11"}, expires.UnixMilli(), func(id string, err error) { done <- result{id, err} })
			select {
			case <-rpc.entered:
			case <-time.After(2 * time.Second):
				t.Fatal("missing recheck")
			}
			switch scenario {
			case "grant-expired":
				time.Sleep(time.Until(expires) + time.Millisecond)
			case "generation":
				c.mu.Lock()
				c.generation++
				c.mu.Unlock()
			case "read-only":
				sm.mu.Lock()
				sm.sessions["source"].ControlMode = protocol.ControlLegacyReadOnly
				sm.mu.Unlock()
			case "untrusted-cwd":
				policy, err := NewCwdPolicy([]string{t.TempDir()})
				if err != nil {
					t.Fatal(err)
				}
				sm.SetCwdPolicy(policy)
			}
			close(rpc.release)
			select {
			case got := <-done:
				switch scenario {
				case "success":
					if !attempted || got.id != "new" || got.err != nil {
						t.Fatalf("expected isolated create %+v", got)
					}
				case "uncertain":
					if !attempted || !IsNativeSessionCreateUncertain(got.err) {
						t.Fatalf("uncertainty lost %+v", got)
					}
				default:
					if attempted || got.id != "" || got.err == nil {
						t.Fatalf("stale recovery proceeded %+v", got)
					}
				}
			case <-time.After(3 * time.Second):
				t.Fatal("missing completion")
			}
		})
	}
}

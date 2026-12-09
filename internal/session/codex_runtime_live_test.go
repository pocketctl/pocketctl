//go:build !windows

package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexCoordinatorReplacesIncompatibleHandoffWithoutCodexLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldRuntime := exec.Command("sleep", "30")
	oldRuntime.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := oldRuntime.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = syscall.Kill(-oldRuntime.Process.Pid, syscall.SIGKILL)
		_, _ = oldRuntime.Process.Wait()
	}()
	state := &daemon.CodexAppServerState{
		PID: oldRuntime.Process.Pid, OwnerPID: 0,
		Endpoint: "/tmp/old-codex.sock", RemoteURI: "unix:///tmp/old-codex.sock",
		Binary: "/opt/codex", Version: "0.144.1", SchemaHash: "old-schema", Generation: 7,
		Threads: []string{"thr_managed"},
	}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}

	coord := newCodexCoordinator(nil)
	var startedGeneration uint64
	coord.start = func(_ context.Context, _, _ string, generation uint64) (*codexAppServerRuntime, error) {
		startedGeneration = generation
		return &codexAppServerRuntime{PID: os.Getpid(), Endpoint: "/tmp/new-codex.sock", RemoteURI: "unix:///tmp/new-codex.sock"}, nil
	}
	if _, err := coord.ensureStarted(context.Background(), state.Binary, state.Version, agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "new-schema"}); err != nil {
		t.Fatal(err)
	}
	if startedGeneration != 8 {
		t.Fatalf("generation=%d want 8", startedGeneration)
	}
	if threads := coord.managedThreadSnapshot(); len(threads) != 1 || threads[0] != "thr_managed" {
		t.Fatalf("managed threads=%v want persisted thread after runtime replacement", threads)
	}
}

func TestInstalledCodexRuntimeAcquireAndSecondClient(t *testing.T) {
	if os.Getenv("POCKETCTL_CODEX_SMOKE") != "1" {
		t.Skip("set POCKETCTL_CODEX_SMOKE=1 to test the installed Codex CLI")
	}
	binary, err := exec.LookPath("codex")
	if err != nil {
		t.Fatal(err)
	}
	// TestMain has already replaced HOME; its .codex need not exist. An
	// explicit CODEX_HOME must exist, and must not reuse developer credentials.
	t.Setenv("HOME", t.TempDir())
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	// Only the installed app-server and its real native acknowledgement are
	// under test. A synthetic loopback provider receives the model request.
	type modelRequest struct {
		Model     string
		Reasoning struct{ Effort string }
	}
	requested := make(chan modelRequest, 8)
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request modelRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("invalid loopback model request: %v", err)
		}
		requested <- request
		http.Error(w, "local fixture complete", http.StatusBadRequest)
	}))
	defer model.Close()
	settings := fmt.Sprintf("model_provider = %q\nmodel = %q\n[model_providers.smoke]\nname = %q\nbase_url = %q\nwire_api = %q\nrequest_max_retries = 0\nstream_max_retries = 0\n", "smoke", "local-fixture", "Loopback", model.URL, "responses")
	if err := os.WriteFile(filepath.Join(codexHome, "config.toml"), []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", shortCodexRuntimeDir(t))
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = binary
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 512))
	provider := sm.CodexRuntimeProvider()
	provider.probe = (agentcontrol.CodexProbe{Timeout: 25 * time.Second}).Probe
	ctx, cancel := context.WithTimeout(context.Background(), 65*time.Second)
	defer cancel()
	result, err := provider.Acquire(ctx, agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{CWD: t.TempDir(), Intent: agentcontrol.IntentNew, OperationID: "live-smoke"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = provider.Release(context.Background(), agentcontrol.ReleaseRequest{Agent: agentcontrol.AgentCodex, Payload: agentcontrol.ReleasePayload{LeaseID: result.LeaseID}})
		_ = sm.ShutdownCodex()
	}()
	if result.Mode != string(agentcontrol.LaunchManaged) || !strings.HasPrefix(result.RemoteURI, "unix://") {
		t.Fatalf("result=%+v", result)
	}
	second, err := codexapp.DialUnix(ctx, strings.TrimPrefix(result.RemoteURI, "unix://"))
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	var initialized map[string]any
	if err := second.Initialize(ctx, map[string]any{
		"clientInfo":   map[string]string{"name": "pocketctl-second", "title": "Pocketctl Second", "version": "0.1"},
		"capabilities": map[string]any{"experimentalApi": true},
	}, &initialized); err != nil {
		t.Fatal(err)
	}
	client, generation, ok := provider.coordinator.backendClient()
	if !ok {
		t.Fatal("daemon app-server client unavailable")
	}
	backend := newCodexAppServerBackend(sm, provider.coordinator, client, generation)
	threadID, err := backend.Start(ctx, protocol.SessionConfig{
		Agent: "codex", Cwd: t.TempDir(),
		Permission: &protocol.PermissionConfig{Agent: "codex", ApprovalPolicy: "never", SandboxMode: "workspace-write"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if threadID == "" {
		t.Fatal("thread/start returned an empty id")
	}
	// A second client creates a terminal thread, as the native TUI does.
	var terminal struct{ Thread struct{ ID string } }
	nativeSettings := provider.coordinator.usesNativeThreadSettings()
	startParams := map[string]any{"cwd": t.TempDir(), "modelProvider": "smoke", "model": "local-fixture"}
	if nativeSettings {
		startParams["model"] = "gpt-6.2-astra"
		startParams["config"] = map[string]any{"model_reasoning_effort": "xhigh"}
	}
	if err := second.Call(ctx, "thread/start", startParams, &terminal); err != nil {
		t.Fatal(err)
	}
	id := terminal.Thread.ID
	// A new native thread writes its persistent rollout on the first turn.
	// Let the independent client submit first. Its user-looking notification
	// must not gain a direct input proof on the daemon connection.
	var first struct{ Turn struct{ ID string } }
	if err := second.Call(ctx, "turn/start", map[string]any{"threadId": id, "input": []map[string]string{{"type": "text", "text": "native fixture input"}}}, &first); err != nil {
		t.Fatal(err)
	}
	for {
		select {
		case <-ctx.Done():
			t.Fatal("native turn did not complete")
		case message := <-second.Events():
			var params struct {
				ThreadID string
				Turn     struct{ ID string }
			}
			if message.Method != "turn/completed" || json.Unmarshal(message.Params, &params) != nil || params.ThreadID != id || params.Turn.ID != first.Turn.ID {
				continue
			}
		}
		break
	}
	select {
	case request := <-requested:
		if nativeSettings && (request.Model != "gpt-6.2-astra" || request.Reasoning.Effort != "xhigh") {
			t.Fatalf("unexpected initial model request: %+v", request)
		}
	case <-ctx.Done():
		t.Fatal("native model fixture was not reached")
	}
	for !slices.Contains(sm.SessionCapabilities(id), CodexTerminalSubmitCapability) {
		select {
		case <-ctx.Done():
			t.Fatal("terminal did not register")
		case <-time.After(20 * time.Millisecond):
		}
	}
	if nativeSettings {
		if err := second.Call(ctx, "thread/settings/update", map[string]any{"threadId": id, "model": "gpt-6.2-sol", "effort": "high"}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := sm.SendMessageWithInput(ctx, UserMessageInput{TerminalSubmit: true, SessionID: id, RequestID: "terminal-smoke", MsgID: "1227028c-a313-4802-a307-39d38cc9949f", Content: "loopback fixture input"}); err != nil {
		t.Fatal(err)
	}
	for {
		select {
		case <-ctx.Done():
			t.Fatal("missing accepted terminal input")
		case ev := <-sm.outputCh:
			if ev.Type == "session_model_changed" && ev.SessionID == id {
				sm.ProjectSessionModel(ev, slog.Default())
			}
			if ev.Type != "user_text" || ev.RequestID != "terminal-smoke" {
				continue
			}
			if ev.SessionID != id || ev.SourceTurnID == "" || ev.TurnID != logicalCodexTurnID(id, ev.SourceTurnID) || ev.MemorySource == nil || !ev.MemorySource.LineageComplete {
				t.Fatalf("invalid native input receipt for thread %q", id)
			}
			t.Logf("accepted terminal input: native turn %s, source %s", ev.SourceTurnID, ev.MemorySource.EventID)
			select {
			case request := <-requested:
				if nativeSettings && (request.Model != "gpt-6.2-sol" || request.Reasoning.Effort != "high") {
					t.Fatalf("remote follow-up did not inherit CLI settings: %+v", request)
				}
				if nativeSettings {
					model, _ := sm.GetSessionModel(id)
					if model != request.Model || sm.GetSessionEffort(id) != request.Reasoning.Effort {
						t.Fatalf("daemon metadata diverged from the executed turn: model=%s effort=%s", model, sm.GetSessionEffort(id))
					}
				}
				t.Logf("remote follow-up model=%s effort=%s", request.Model, request.Reasoning.Effort)
				return
			case <-ctx.Done():
				t.Fatal("local model fixture was not reached")
			}
		}
	}
}

// Exercise the native activity check without a terminal lease, credentials, or
// a remote model. Both generations run the installed binary in a temporary HOME.
func TestInstalledCodexUpgradeProtectsRunningTurn(t *testing.T) {
	if os.Getenv("POCKETCTL_CODEX_SMOKE") != "1" {
		t.Skip("opt-in native smoke")
	}
	binary, err := exec.LookPath("codex")
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", shortCodexRuntimeDir(t))
	requested := make(chan struct{}, 1)
	release := make(chan struct{})
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case requested <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
		w.Header().Set("Content-Type", "text/event-stream")
		item := map[string]any{"type": "message", "id": "msg_fixture", "role": "assistant", "status": "completed", "content": []any{map[string]string{"type": "output_text", "text": "done"}}}
		for _, event := range []map[string]any{
			{"type": "response.created", "response": map[string]any{"id": "resp_fixture", "status": "in_progress"}},
			{"type": "response.output_item.done", "output_index": 0, "item": item},
			{"type": "response.completed", "response": map[string]any{"id": "resp_fixture", "status": "completed", "output": []any{item}}},
		} {
			payload, _ := json.Marshal(event)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event["type"], payload)
		}
	}))
	defer model.Close()
	settings := fmt.Sprintf("model_provider = %q\nmodel = %q\n[model_providers.smoke]\nname = %q\nbase_url = %q\nwire_api = %q\nrequest_max_retries = 0\nstream_max_retries = 0\n", "smoke", "fixture", "Loopback", model.URL, "responses")
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	c := newCodexCoordinator(nil)
	c.statePath = filepath.Join(t.TempDir(), "state")
	c.projectCwd = t.TempDir()
	c.startPrivateProject = codexPrivateProjectStarter(home)
	caps := agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, IdleOnlyContext: true, SchemaHash: "fixture"}
	old, err := c.ensureStarted(ctx, binary, "old", caps)
	if err != nil {
		t.Fatal(err)
	}
	defer c.shutdown()
	client := c.runtime.Client
	var started struct{ Thread struct{ ID string } }
	if err := client.Call(ctx, "thread/start", map[string]any{"cwd": c.projectCwd, "modelProvider": "smoke", "model": "fixture"}, &started); err != nil {
		t.Fatal(err)
	}
	if err := client.Call(ctx, "turn/start", map[string]any{"threadId": started.Thread.ID, "input": []map[string]string{{"type": "text", "text": "fixture"}}}, nil); err != nil {
		t.Fatal(err)
	}
	select {
	case <-requested:
	case <-ctx.Done():
		t.Fatal("loopback model was not reached")
	}
	busy, err := c.ensureStarted(ctx, binary, "new", caps)
	if !errors.Is(err, errCodexRuntimeUpgradeDeferred) || busy.PID != old.PID {
		t.Fatalf("busy=%+v err=%v", busy, err)
	}
	close(release)
	for {
		select {
		case msg := <-client.Events():
			if msg.Method != "turn/completed" {
				continue
			}
			var params struct {
				ThreadID string
				Turn     struct{ Status string }
			}
			if json.Unmarshal(msg.Params, &params) != nil || params.ThreadID != started.Thread.ID || params.Turn.Status != "completed" {
				t.Fatalf("unexpected turn completion: %s", msg.Params)
			}
		case <-ctx.Done():
			t.Fatal("old runtime did not complete turn")
		}
		break
	}
	next, err := c.ensureStarted(ctx, binary, "new", caps)
	if err != nil || next.PID == old.PID || next.Generation != old.Generation+1 {
		t.Fatalf("replacement=%+v err=%v", next, err)
	}
	t.Logf("protected PID %d through turn completion, replaced with PID %d", old.PID, next.PID)
}

// Opt in with two real executables. All processes, the model, rollout state,
// terminal leases and daemon sockets belong to this temporary test account.
func TestInstalledCodexDualGenerationUpgrade(t *testing.T) {
	oldBin, newBin := os.Getenv("POCKETCTL_TEST_CODEX_OLD"), os.Getenv("POCKETCTL_TEST_CODEX_NEW")
	if oldBin == "" || newBin == "" {
		t.Skip("supply two installed Codex release paths")
	}
	root := t.TempDir()
	home := filepath.Join(root, ".codex")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", root)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_HOMES", "")
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", shortCodexRuntimeDir(t))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		item := map[string]any{"id": "msg_fixture", "type": "message", "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": "fixture complete", "annotations": []string{}}}}
		for _, e := range []map[string]any{
			{"type": "response.created", "response": map[string]any{"id": "resp_fixture", "status": "in_progress", "output": []any{}}},
			{"type": "response.output_item.done", "output_index": 0, "item": item},
			{"type": "response.completed", "response": map[string]any{"id": "resp_fixture", "status": "completed", "output": []any{item}}},
		} {
			b, _ := json.Marshal(e)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", e["type"], b)
		}
	}))
	defer server.Close()
	config := fmt.Sprintf("model_provider='fixture'\nmodel='fixture'\n[model_providers.fixture]\nname='local'\nbase_url=%q\nwire_api='responses'\nrequires_openai_auth=false\n", server.URL)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	installed := filepath.Join(root, "codex")
	switchVersion := func(path string) {
		t.Helper()
		tmp := installed + ".new"
		if err := os.Symlink(path, tmp); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, installed); err != nil {
			t.Fatal(err)
		}
	}
	switchVersion(oldBin)
	cfg.Codex.RealBinary = installed
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 2048))
	p := sm.CodexRuntimeProvider()
	var leases []string
	defer func() {
		for _, id := range leases {
			_ = p.Release(context.Background(), agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: id}})
		}
		_ = sm.ShutdownCodex()
	}()
	acquire := func(op string) agentcontrol.AcquireResult {
		t.Helper()
		got, err := p.Acquire(ctx, agentcontrol.AcquireRequest{Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(), Payload: agentcontrol.AcquirePayload{OperationID: op, CWD: root, Intent: agentcontrol.IntentNew}})
		if err != nil || got.Mode != "managed" {
			t.Fatalf("acquire %s: %+v %v", op, got, err)
		}
		leases = append(leases, got.LeaseID)
		return got
	}
	terminal := func(g agentcontrol.AcquireResult) (*codexapp.Client, string) {
		t.Helper()
		c, err := codexapp.DialUnix(ctx, strings.TrimPrefix(g.RemoteURI, "unix://"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		if err := c.Initialize(ctx, map[string]any{"clientInfo": map[string]string{"name": "codex-tui", "version": "1"}, "capabilities": map[string]any{"experimentalApi": true}}, nil); err != nil {
			t.Fatal(err)
		}
		var result struct{ Thread struct{ ID string } }
		if err := c.Call(ctx, "thread/start", map[string]any{"cwd": root, "model": "fixture", "approvalPolicy": "never", "sandbox": "read-only"}, &result); err != nil {
			t.Fatal(err)
		}
		if err := c.Call(ctx, "turn/start", map[string]any{"threadId": result.Thread.ID, "input": []any{map[string]string{"type": "text", "text": "local seed"}}}, nil); err != nil {
			t.Fatal(err)
		}
		return c, result.Thread.ID
	}
	waitTurn := func(c *codexapp.Client, id string) {
		t.Helper()
		for {
			select {
			case <-ctx.Done():
				t.Fatalf("no completed turn for %s", id)
			case msg, ok := <-c.Events():
				if !ok {
					t.Fatal("terminal disconnected")
				}
				if msg.Method != "turn/completed" {
					continue
				}
				var params struct {
					ThreadID string
					Turn     struct{ Status string }
				}
				if err := json.Unmarshal(msg.Params, &params); err != nil {
					t.Fatal(err)
				}
				if params.ThreadID == id {
					if params.Turn.Status != "completed" {
						t.Fatalf("turn failed: %s", msg.Params)
					}
					return
				}
			}
		}
	}
	send := func(c *codexapp.Client, id, marker string) {
		t.Helper()
		for !slices.Contains(sm.SessionCapabilities(id), CodexTerminalSubmitCapability) {
			select {
			case <-ctx.Done():
				t.Fatalf("thread %s missing terminal capability", id)
			case <-time.After(20 * time.Millisecond):
			}
		}
		if err := sm.SendMessageWithInput(ctx, UserMessageInput{TerminalSubmit: true, SessionID: id, RequestID: marker, MsgID: marker, Content: marker}); err != nil {
			t.Fatal(err)
		}
		waitTurn(c, id)
		var read struct {
			Thread struct{ Turns []json.RawMessage }
		}
		if err := c.Call(ctx, "thread/read", map[string]any{"threadId": id, "includeTurns": true}, &read); err != nil {
			t.Fatal(err)
		}
		if len(read.Thread.Turns) == 0 || !strings.Contains(string(read.Thread.Turns[len(read.Thread.Turns)-1]), marker) {
			t.Fatalf("remote marker absent on %s", id)
		}
		t.Logf("remote submit %s reached thread %s", marker, id)
	}
	a := acquire("a")
	ca, ida := terminal(a)
	waitTurn(ca, ida)
	switchVersion(newBin)
	b := acquire("b")
	cb, idb := terminal(b)
	waitTurn(cb, idb)
	c := acquire("c")
	if c.Generation != b.Generation || a.Generation == b.Generation || a.RemoteURI == b.RemoteURI {
		t.Fatalf("wrong routing A=%+v B=%+v C=%+v", a, b, c)
	}
	resume, err := p.Acquire(ctx, agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{
			Intent: agentcontrol.IntentResume, SessionID: ida, OperationID: "resume-old",
			CWD: root, TUIBridge: true,
		},
	})
	if err != nil || resume.Generation != a.Generation || resume.RemoteURI != a.RemoteURI || !resume.TUIBridge {
		t.Fatalf("resume old thread: %+v %v", resume, err)
	}
	lease, ok := sm.leases.VerifiedTUILauncherLease(resume.LeaseID, os.Getpid(), a.Generation)
	if !ok || lease.TUIBinary == "" || lease.TUIBinary != resume.RealBinary {
		t.Fatal("old-generation bridge lease lost the selected Codex executable")
	}
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{ClientPID: os.Getpid(), Payload: agentcontrol.ReleasePayload{LeaseID: resume.LeaseID}}); err != nil {
		t.Fatal(err)
	}

	// Another installation change while both slots are leased must reuse a
	// matching TUI with the current server and report the selected version.
	switchVersion(oldBin)
	third := acquire("changed-again")
	if third.Generation != b.Generation || third.RealBinary != b.RealBinary || third.Reason == "" {
		t.Fatalf("both generations busy: %+v", third)
	}
	switchVersion(newBin)
	send(ca, ida, "old-before-restart")
	send(cb, idb, "new-before-restart")
	if err := sm.ShutdownCodex(); err != nil {
		t.Fatal(err)
	}
	sm = NewSessionManager(make(chan protocol.DaemonEvent, 2048))
	p = sm.CodexRuntimeProvider()
	if err := p.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	for _, g := range []agentcontrol.AcquireResult{a, b} {
		coord := p.coordinatorForGeneration(g.Generation)
		if coord == nil {
			t.Fatalf("lost generation %d", g.Generation)
		}
		snap, ok := coord.status()
		if !ok || snap.RemoteURI != g.RemoteURI {
			t.Fatal("endpoint changed at restart")
		}
	}
	send(ca, ida, "old-after-restart")
	send(cb, idb, "new-after-restart")
	old := p.coordinatorForGeneration(a.Generation)
	current := p.coordinatorForGeneration(b.Generation)
	_ = ca.Close()
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: a.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	for p.drainingForHome(current.codexHomeID) != nil {
		now := time.Now()
		old.reapIdleThreads(ctx, now)
		old.reapIdleThreads(ctx, now.Add(codexThreadIdleGrace+time.Second))
		if err := p.retireDraining(ctx, current); err != nil {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal("old generation did not retire")
		case <-time.After(50 * time.Millisecond):
		}
	}
	if _, err := os.Stat(old.runtimeStatePath()); !os.IsNotExist(err) {
		t.Fatal("draining handoff left behind")
	}
	if err := sm.SendMessageWithInput(ctx, UserMessageInput{TerminalSubmit: true, SessionID: ida, RequestID: "after-retire", MsgID: "after-retire", Content: "after-retire"}); err != nil {
		t.Fatal(err)
	}
	// Wait for the daemon to see terminal completion before stopping the fixture.
	deadline := time.Now().Add(10 * time.Second)
	for current.currentTurn(ida) != "" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	_ = cb.Close()
}

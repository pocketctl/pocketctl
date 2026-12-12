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
		if _, err := os.Stat(path); err != nil {
			t.Fatal(err)
		}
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
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 2048))
	p := sm.CodexRuntimeProvider()
	var leases []string
	defer func() {
		for _, id := range leases {
			if err := p.Release(context.Background(), agentcontrol.ReleaseRequest{ClientPID: os.Getpid(), Payload: agentcontrol.ReleasePayload{LeaseID: id}}); err != nil {
				t.Errorf("release smoke lease: %v", err)
			}
		}
		shutdownInstalledCodexFixture(t, sm)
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
	sameBinary := func(left, right string) bool {
		a, err := os.Stat(left)
		if err != nil {
			return false
		}
		b, err := os.Stat(right)
		return err == nil && os.SameFile(a, b)
	}
	if !sameBinary(a.RealBinary, oldBin) {
		t.Fatalf("first launch selected %q, expected %q", a.RealBinary, oldBin)
	}
	ca, ida := terminal(a)
	waitTurn(ca, ida)
	sibling := acquire("old-sibling")
	cs, ids := terminal(sibling)
	waitTurn(cs, ids)
	switchVersion(newBin)
	b := acquire("b")
	cb, idb := terminal(b)
	waitTurn(cb, idb)
	c := acquire("c")
	if c.Generation != b.Generation || a.Generation == b.Generation || a.RemoteURI == b.RemoteURI {
		t.Fatalf("wrong routing A=%+v B=%+v C=%+v", a, b, c)
	}
	resumeRequest := agentcontrol.AcquireRequest{
		Agent: agentcontrol.AgentCodex, ClientPID: os.Getpid(),
		Payload: agentcontrol.AcquirePayload{Intent: agentcontrol.IntentResume, SessionID: ida, OperationID: "resume-old", CWD: root, TUIBridge: true},
	}
	if got, err := p.Acquire(ctx, resumeRequest); err == nil || got.LeaseID != "" {
		t.Fatalf("active thread resumed in a second terminal: %+v %v", got, err)
	}
	// Reattaching an existing client connection is independent of the
	// user's explicit request to resume a historical thread on the latest CLI.
	reconnect := resumeRequest
	reconnect.Payload.Intent = agentcontrol.IntentContinue
	reconnect.Payload.SessionID = ""
	reconnect.Payload.GenerationHint = a.Generation
	reconnect.Payload.OperationID = "reattach-old"
	attached, err := p.Acquire(ctx, reconnect)
	if err != nil || attached.Generation != a.Generation || attached.RemoteURI != a.RemoteURI {
		t.Fatalf("reattach: %+v %v", attached, err)
	}
	lease, ok := sm.leases.VerifiedTUILauncherLease(attached.LeaseID, os.Getpid(), a.Generation)
	if !ok || lease.TUIBinary == "" || lease.TUIBinary != attached.RealBinary {
		t.Fatal("reattached lease lost client identity")
	}
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{ClientPID: os.Getpid(), Payload: agentcontrol.ReleasePayload{LeaseID: attached.LeaseID}}); err != nil {
		t.Fatal(err)
	}

	switchVersion(oldBin)
	rollback := acquire("rollback")
	if rollback.Generation != a.Generation || rollback.RemoteURI != a.RemoteURI {
		t.Fatalf("rollback created duplicate runtime: %+v", rollback)
	}
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: rollback.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	switchVersion(newBin)
	if restored := acquire("restore-new"); restored.Generation != b.Generation {
		t.Fatalf("expected running newer generation: %+v", restored)
	}
	// An optional third real release extends the two-version fixture. All
	// leases remain live across restart, including the current generation.
	installedGenerations := []agentcontrol.AcquireResult{a, b}
	currentGen := b.Generation
	for _, name := range []string{"THIRD", "FOURTH"} {
		path := os.Getenv("POCKETCTL_TEST_CODEX_" + name)
		if path == "" {
			continue
		}
		switchVersion(path)
		added := acquire("upgrade-" + name)
		if slices.ContainsFunc(installedGenerations, func(g agentcontrol.AcquireResult) bool { return g.Generation == added.Generation }) || !sameBinary(added.RealBinary, path) {
			t.Fatalf("release %s was not selected: %+v", name, added)
		}
		installedGenerations = append(installedGenerations, added)
		currentGen = added.Generation
	}
	send(ca, ida, "old-before-restart")
	send(cb, idb, "new-before-restart")
	identities := make(map[uint64]codexRuntimeSnapshot)
	for _, g := range installedGenerations {
		coord := p.coordinatorForGeneration(g.Generation)
		if coord == nil {
			t.Fatalf("missing runtime %d before restart", g.Generation)
		}
		snap, live := coord.status()
		if !live {
			t.Fatalf("inactive runtime %d", g.Generation)
		}
		identities[g.Generation] = snap
	}
	if err := sm.ShutdownCodex(); err != nil {
		t.Fatal(err)
	}
	sm = NewSessionManager(make(chan protocol.DaemonEvent, 2048))
	p = sm.CodexRuntimeProvider()
	if err := p.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	for _, g := range installedGenerations {
		coord := p.coordinatorForGeneration(g.Generation)
		if coord == nil {
			t.Fatalf("lost generation %d", g.Generation)
		}
		snap, ok := coord.status()
		before := identities[g.Generation]
		if !ok || snap.RemoteURI != g.RemoteURI || snap.PID != before.PID || snap.Version != before.Version || snap.Binary != before.Binary {
			t.Fatalf("generation %d changed at restart: before=%+v after=%+v", g.Generation, before, snap)
		}
	}
	send(ca, ida, "old-after-restart")
	send(cb, idb, "new-after-restart")
	old := p.coordinatorForGeneration(a.Generation)
	current := p.coordinatorForGeneration(currentGen)
	_ = ca.Close()
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: a.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	// The old executable reference may have disappeared in a historical
	// npm upgrade. The running sibling and the new TUI need only their own
	// process and the target release, respectively.
	if err := os.RemoveAll(pinnedTerminalDir(old.codexHomeID, a.Generation)); err != nil {
		t.Fatal(err)
	}
	type resumeReply struct {
		result agentcontrol.AcquireResult
		err    error
	}
	replies := make(chan resumeReply, 2)
	for _, operation := range []string{"resume-while-sibling-open", "concurrent-resume"} {
		req := resumeRequest
		req.Payload.OperationID = operation
		go func() { result, err := p.Acquire(ctx, req); replies <- resumeReply{result, err} }()
	}
	var moved agentcontrol.AcquireResult
	for range 2 {
		reply := <-replies
		if reply.err != nil {
			if !strings.Contains(reply.err.Error(), "already has a terminal") || reply.result.LeaseID != "" {
				t.Fatalf("concurrent resume: %+v", reply)
			}
			continue
		}
		if moved.LeaseID != "" {
			t.Fatal("concurrent resume acquired a second lease")
		}
		moved = reply.result
	}
	if moved.LeaseID == "" || moved.Generation != currentGen || moved.ResolvedSessionID != ida {
		t.Fatalf("resume while original generation has an unrelated live terminal: %+v", moved)
	}
	leases = append(leases, moved.LeaseID)
	if !old.threadReleased(ida) || old.ownsTerminalThread(ida) || !current.ownsTerminalThread(ida) {
		t.Fatal("moved thread does not have one verified writer")
	}
	send(cs, ids, "sibling-stayed-on-old")
	target, err := codexapp.DialUnix(ctx, strings.TrimPrefix(moved.RemoteURI, "unix://"))
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	if err := target.Initialize(ctx, map[string]any{"clientInfo": map[string]string{"name": "codex-tui", "version": "1"}, "capabilities": map[string]any{"experimentalApi": true}}, nil); err != nil {
		t.Fatal(err)
	}
	var original struct {
		Thread struct {
			ID    string
			Turns json.RawMessage
		}
	}
	if err := target.Call(ctx, "thread/resume", map[string]string{"threadId": ida}, &original); err != nil || original.Thread.ID != ida || !strings.Contains(string(original.Thread.Turns), "old-before-restart") {
		t.Fatalf("transferred history lost on latest runtime: id=%s err=%v", original.Thread.ID, err)
	}
	send(target, ida, "latest-after-transfer")
	if err := sm.ShutdownCodex(); err != nil {
		t.Fatal(err)
	}
	sm = NewSessionManager(make(chan protocol.DaemonEvent, 2048))
	p = sm.CodexRuntimeProvider()
	if err := p.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	old, current = p.coordinatorForGeneration(a.Generation), p.coordinatorForGeneration(currentGen)
	if old == nil || current == nil || !old.threadReleased(ida) || old.ownsTerminalThread(ida) || !current.ownsTerminalThread(ida) {
		t.Fatal("transfer ownership lost on daemon restart")
	}
	send(cs, ids, "old-sibling-after-transfer-restart")
	send(target, ida, "new-owner-after-transfer-restart")
	_ = target.Close()
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{ClientPID: os.Getpid(), Payload: agentcontrol.ReleasePayload{LeaseID: moved.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	_ = cs.Close()
	if err := p.Release(ctx, agentcontrol.ReleaseRequest{Payload: agentcontrol.ReleasePayload{LeaseID: sibling.LeaseID}}); err != nil {
		t.Fatal(err)
	}
	for p.coordinatorForGeneration(a.Generation) != nil {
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
	resumeRequest.Payload.OperationID = "resume-released"
	resumed, err := p.Acquire(ctx, resumeRequest)
	if err != nil || resumed.Generation != currentGen || resumed.ResolvedSessionID != ida {
		t.Fatalf("resume released thread on current generation: %+v, %v", resumed, err)
	}
	leases = append(leases, resumed.LeaseID)
	_ = cb.Close()
}

// ShutdownCodex intentionally hands live work to a successor daemon. A smoke
// fixture has no successor at final teardown. Retain only the handles for
// listeners in this fixture's private socket directory, never discover by name.
func shutdownInstalledCodexFixture(t *testing.T, sm *SessionManager) {
	t.Helper()
	dir := os.Getenv("POCKETCTL_CODEX_RUNTIME_DIR")
	var owned []*codexAppServerRuntime
	for _, coord := range sm.CodexRuntimeProvider().terminalCoordinators() {
		coord.mu.Lock()
		rt := coord.runtime
		if rt != nil && rt.Stop != nil && filepath.IsAbs(dir) && filepath.Dir(rt.Endpoint) == dir && rt.ProcessStartIdentity != "" {
			owned = append(owned, rt)
		}
		coord.mu.Unlock()
	}
	if err := sm.ShutdownCodex(); err != nil {
		t.Errorf("shutdown smoke runtime: %v", err)
	}
	for _, rt := range owned {
		if !codexProcessBirthMatches(rt.PID, rt.ProcessStartIdentity) {
			continue
		}
		if err := rt.Stop(); err != nil {
			t.Errorf("finish smoke listener: %v", err)
		}
		if err := waitForCodexProcessExit(context.Background(), rt.PID, rt.ProcessStartIdentity); err != nil {
			t.Error(err)
		}
	}
}

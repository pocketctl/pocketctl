package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexPermissionCommandReceiptProjectsOnlyFinalSubmissions(t *testing.T) {
	cmd := protocol.ClientMessage{Type: "invoke_command", SessionID: "s", CommandReceiptID: "origin",
		InvocationID: "command:permissions"}
	for _, content := range []string{"/permissions", "/permissions danger-full-access", "/model"} {
		cmd.Content = content
		if _, ok := CodexPermissionCommandReceipt(cmd, map[string]any{"kind": "choose"}, nil); ok {
			t.Fatalf("unexpected receipt for %s", content)
		}
	}
	cmd.Content = "/permissions danger-full-access confirm"
	result := map[string]any{"kind": "text", "text": "applied"}
	receipt, ok := CodexPermissionCommandReceipt(cmd, result, nil)
	if !ok || receipt.RequestID != "origin" || receipt.Command != "/permissions" ||
		receipt.ReceiptStatus != "success" || receipt.PermissionEffective != "next_turn" ||
		receipt.EventID == "" || receipt.Permission == nil || !receipt.Permission.DangerousBypass {
		t.Fatalf("unexpected terminal receipt: %+v", receipt)
	}
	receipt, ok = CodexPermissionCommandReceipt(cmd, nil, context.DeadlineExceeded)
	if !ok || receipt.ReceiptStatus != "unknown" || receipt.PermissionEffective != "" {
		t.Fatalf("unexpected timeout receipt: %+v", receipt)
	}
	cmd.InvocationID = "skill:permissions"
	if _, ok := CodexPermissionCommandReceipt(cmd, result, nil); ok {
		t.Fatal("same-name skill produced a permission receipt")
	}
}

func TestCodexInvocationRecoveryDoesNotPermanentlyDisableCommands(t *testing.T) {
	sm, _, _, _ := invocationFixture(t)
	provider := sm.CodexRuntimeProvider()
	backend := sm.sessions["s"].Backend
	sm.sessions["s"].Backend = nil
	provider.recovering.Add(1)
	for _, id := range []string{"s", "not-hydrated-yet"} {
		if _, err := sm.invocationBackend(id); !errors.Is(err, ErrCodexRuntimeRecovering) {
			t.Fatalf("%s during recovery: %v", id, err)
		}
	}
	// An already restored project remains usable while other projects recover.
	sm.sessions["s"].Backend = backend
	if got, err := sm.invocationBackend("s"); err != nil || got != backend {
		t.Fatalf("restored project blocked: %v", err)
	}
	provider.recovering.Add(-1)
	sm.sessions["s"].Backend = nil
	if _, err := sm.invocationBackend("s"); !errors.Is(err, ErrCodexInvocationsUnsupported) {
		t.Fatalf("terminal session must remain unsupported after recovery: %v", err)
	}
	if _, err := sm.invocationBackend("not-hydrated-yet"); err == nil || errors.Is(err, ErrCodexRuntimeRecovering) {
		t.Fatalf("missing session remained recovering: %v", err)
	}
}

func TestCodexRecoveryClearsProgressAfterFailure(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	path, err := agentcontrol.ConfigPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	p := sm.CodexRuntimeProvider()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := p.Recover(ctx); err == nil {
		t.Fatal("malformed config should fail recovery")
	}
	if p.recovering.Load() != 0 {
		t.Fatal("recovery progress leaked")
	}
}

func invocationFixture(t *testing.T) (*SessionManager, *codexCoordinator, *fakeCodexRuntimeClient, string) {
	t.Helper()
	cwd := t.TempDir()
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 64))
	c := newVerifiedTestCodexCoordinator(sm)
	c.projectCwd = cwd
	c.statePath = filepath.Join(t.TempDir(), "runtime.state")
	rpc := newFakeCodexRuntimeClient()
	c.runtime = &codexAppServerRuntime{Client: rpc}
	c.generation = 1
	paths := []string{filepath.Join(cwd, ".claude", "skills", "review", "SKILL.md"), filepath.Join(cwd, ".codex", "skills", "review", "SKILL.md")}
	var skills []codexapp.SkillMetadata
	for _, path := range paths {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("---\nname: review-code\ndescription: Review fixture\n---\nReview only"), 0600); err != nil {
			t.Fatal(err)
		}
		skills = append(skills, codexapp.SkillMetadata{Name: "review-code", Description: "Review", Path: path, Scope: "repo", Enabled: true})
	}
	raw, _ := json.Marshal(codexapp.SkillsListResponse{Data: []codexapp.SkillsCatalog{{Cwd: cwd, Skills: skills}}})
	rpc.results["skills/list"] = raw
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn-1"}}`)
	sm.sessions["s"] = &ProcessState{SessionID: "s", Cwd: cwd, Agent: "codex", ControlMode: protocol.ControlManaged, Source: "daemon", Status: "idle", Backend: newCodexAppServerBackend(sm, c, rpc, 1)}
	return sm, c, rpc, paths[0]
}
func TestCodexInvocationCatalogAndExplicitSkill(t *testing.T) {
	sm, c, rpc, path := invocationFixture(t)
	ctx := context.Background()
	items, err := sm.CodexInvocations(ctx, "s")
	if err != nil || len(items) != 16 {
		t.Fatalf("catalog %d %v", len(items), err)
	}
	if _, err = sm.InvokeCodexCommand(ctx, "s", "/review-code task", ""); err == nil {
		t.Fatal("ambiguous name accepted")
	}
	id := nativeSkillID("s", path)
	result, err := sm.InvokeCodexCommand(ctx, "s", "/review-code task", id)
	if err != nil || result["kind"] != "skill" {
		t.Fatalf("preflight: %v %v", result, err)
	}
	b := sm.sessions["s"].Backend.(*CodexAppServerBackend)
	ctx = context.WithValue(ctx, codexInvocationKey{}, id)
	ctx = withUserMessageCorrelation(ctx, userMessageCorrelation{MsgID: "message-1"})
	if err = b.Send(ctx, "s", "/review-code task"); err != nil {
		t.Fatal(err)
	}
	call := rpc.lastCall(t, "turn/start")
	var params map[string]any
	_ = json.Unmarshal(call.params, &params)
	inputs := params["input"].([]any)
	if inputs[0].(map[string]any)["text"] != "/review-code task" || inputs[1].(map[string]any)["path"] != path || params["clientUserMessageId"] != "message-1" {
		t.Fatalf("lost native identity or original echo: %s", call.params)
	}
	c.setActiveTurn("s", "running")
	if _, err = sm.InvokeCodexCommand(ctx, "s", "/review-code task", id); err == nil {
		t.Fatal("busy skill accepted")
	}
	if _, err = sm.resolveCodexSkill(context.Background(), "s", "/review-code", nativeSkillID("other-session", path)); err == nil {
		t.Fatal("foreign session identity accepted")
	}
}
func TestCodexSameScopeSkillSourceLabels(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	var response codexapp.SkillsListResponse
	if err := json.Unmarshal(rpc.results["skills/list"], &response); err != nil {
		t.Fatal(err)
	}
	catalog := &response.Data[0]
	for i, root := range []string{".codex", ".agents"} {
		catalog.Skills[i].Path = filepath.Join(t.TempDir(), root, "skills", "review", "SKILL.md")
		catalog.Skills[i].Scope = "user"
	}
	rpc.results["skills/list"], _ = json.Marshal(response)
	items, err := sm.CodexInvocations(context.Background(), "s")
	if err != nil {
		t.Fatal(err)
	}
	var labels []string
	for _, item := range items {
		if item.Kind == "skill" {
			labels = append(labels, item.DisplayPath)
		}
	}
	slices.Sort(labels)
	if !slices.Equal(labels, []string{".agents/skills/review/SKILL.md", ".codex/skills/review/SKILL.md"}) {
		t.Fatalf("unhelpful external source labels: %q", labels)
	}
}

func TestCodexInvocationForkRequiresIndependentSessionConfirmation(t *testing.T) {
	sm, _, _, _ := invocationFixture(t)
	ctx := context.Background()
	choice, err := sm.InvokeCodexCommand(ctx, "s", "/fork", "")
	if err != nil || choice["kind"] != "choose" || !strings.Contains(choice["title"].(string), "原会话不会停止") {
		t.Fatalf("fork confirmation = %v, %v", choice, err)
	}
	for cmd, origin := range map[string]string{"/fork confirm": "s", "/new confirm": ""} {
		result, err := sm.InvokeCodexCommand(ctx, "s", cmd, "")
		if err != nil || result["kind"] != "create" || result["fork_from"] != origin {
			t.Fatalf("%s result = %v, %v", cmd, result, err)
		}
	}
}

func TestCodexInvocationModelsAndExportFailure(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	ctx := context.Background()
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"fixture","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}`)
	if _, err := sm.InvokeCodexCommand(ctx, "s", "/model fixture high", ""); err != nil {
		t.Fatal(err)
	}
	if sm.sessions["s"].Model != "fixture" || sm.sessions["s"].Effort != "high" {
		t.Fatal("model only changed presentation")
	}
	meta := <-sm.outputCh
	if meta.Type != "session_meta" || meta.ControlMode != protocol.ControlManaged ||
		!sameStrings(meta.Capabilities, []string{CodexCapabilityMessageAcceptance, "message_queue_v1", "message_steer_v1", "input_receipt_v2", "targeted_interrupt_v1"}) {
		t.Fatalf("model selection metadata revoked managed composer: %+v", meta)
	}
	rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[],"nextCursor":"same"}`)
	if _, err := sm.InvokeCodexCommand(ctx, "s", "/export", ""); err == nil {
		t.Fatal("partial export accepted on cursor loop")
	}
}
func TestCodexProjectRootsAndLegacyIsolation(t *testing.T) {
	sm, c, _, _ := invocationFixture(t)
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(c.projectCwd, ".claude", "escape")); err != nil {
		t.Fatal(err)
	}
	if _, err := codexProjectSkillRoots(c.projectCwd); err == nil {
		t.Fatal("cross-project link accepted")
	}
	c.projectCwd = ""
	if _, err := sm.CodexInvocations(context.Background(), "s"); err == nil {
		t.Fatal("legacy shared runtime opted in")
	}
}

func TestCodexProjectRuntimeNamespacesPersistWithoutChangingLegacy(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 64))
	provider := newCodexRuntimeProvider(sm)
	a, err := provider.projectCoordinator(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b, err := provider.projectCoordinator(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if a == b || a.runtimeStatePath() == b.runtimeStatePath() || a.generation == b.generation {
		t.Fatal("project runtimes share identity")
	}
	if provider.coordinator.projectCwd != "" {
		t.Fatal("legacy runtime was reconfigured")
	}
	again, err := provider.projectCoordinator(a.projectCwd)
	if err != nil || again != a {
		t.Fatal("same cwd spawned another runtime")
	}
	a.statePath = filepath.Join(t.TempDir(), "project.state")
	a.runtime = &codexAppServerRuntime{PID: 123, Endpoint: "fixture", RemoteURI: "fixture", Client: newFakeCodexRuntimeClient(), Stop: func() error { return nil }}
	if err := a.persist(); err != nil {
		t.Fatal(err)
	}
	state, err := a.readState()
	if err != nil || state.Cwd != a.projectCwd {
		t.Fatalf("lost restart context: %+v %v", state, err)
	}
	if err := a.shutdown(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.readState(); err != nil {
		t.Fatalf("project restart metadata discarded: %v", err)
	}
}

func TestCodexTurnControlsRequireUserMessageAdmission(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	for _, command := range []string{"/compact", "/review uncommitted"} {
		result, err := sm.InvokeCodexCommand(context.Background(), "s", command, "")
		if err != nil || result["kind"] != "turn_command" {
			t.Fatalf("preflight %s: %v %v", command, result, err)
		}
	}
	for _, call := range rpc.calls {
		if call.method == "review/start" || call.method == "thread/compact/start" {
			t.Fatal("preflight executed a model operation without quota admission")
		}
	}
}
func TestCodexProjectTurnUsesNativeSandboxPolicy(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	sm.sessions["s"].Permission = &protocol.PermissionConfig{Agent: "codex", ApprovalPolicy: "on-request", SandboxMode: "read-only"}
	if err := sm.sessions["s"].Backend.Send(context.Background(), "s", "hello"); err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "turn/start").params, &params)
	if params["sandbox"] != nil || params["sandboxPolicy"].(map[string]any)["type"] != "readOnly" {
		t.Fatalf("permission was not applied natively: %v", params)
	}
}
func TestClaudeSkillInvocationMetadata(t *testing.T) {
	_, _, _, path := invocationFixture(t)
	skill := codexapp.SkillMetadata{Name: "review", Path: path, Enabled: true}
	for _, test := range []struct {
		header  string
		allowed bool
	}{{"user-invocable: true", true}, {"user-invocable: false", false}, {"'user-invocable': false", false}, {"allowed-tools: [Read]", false}, {"context: fork", false}} {
		_ = os.WriteFile(path, []byte("---\nname: review\ndescription: fixture\n"+test.header+"\n---\nbody"), 0600)
		if got := skillUnavailable(skill) == ""; got != test.allowed {
			t.Fatalf("metadata %q allowed=%v", test.header, got)
		}
	}
}

func TestCodexInvocationNativeControlsApplyLatestPermissions(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/permissions read-only", "command:permissions"); err != nil {
		t.Fatal(err)
	}
	if _, err := sm.invokeCodexCommand(context.Background(), "s", "/compact", "command:compact", true); err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "thread/resume").params, &params)
	if params["sandbox"] != "read-only" || params["approvalPolicy"] != "on-request" {
		t.Fatalf("stale native permissions: %v", params)
	}
}
func TestCodexModelPickerReadsSessionCatalogWithoutApplyingSelection(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	rpc.results["model/list"] = json.RawMessage(`{"data":[
		{"model":"long","defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"max"},{"reasoningEffort":"ultra"}]},
		{"model":"short","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"},{"reasoningEffort":"max"}]}
	]}`)
	result, err := sm.InvokeCodexCommand(context.Background(), "s", "/model", "command:model")
	if err != nil {
		t.Fatal(err)
	}
	models := result["models"].([]protocol.ModelOption)
	if len(models) != 2 || models[0].Alias != "long" || models[0].DefaultReasoningEffort != "low" ||
		!slices.Equal(models[0].SupportedReasoningEfforts, []string{"low", "max", "ultra"}) ||
		models[1].DefaultReasoningEffort != "medium" || !slices.Equal(models[1].SupportedReasoningEfforts, []string{"medium", "max"}) {
		t.Fatalf("invalid per-model catalog: %+v", models)
	}
	if result["kind"] != "choose" || len(result["options"].([]map[string]any)) != 7 {
		t.Fatalf("missing slash choices: %v", result)
	}
	for _, call := range rpc.calls {
		switch call.method {
		case "thread/settings/update", "thread/resume", "turn/start":
			t.Fatalf("opening the picker changed the thread: %s", call.method)
		}
	}
}

func TestRuntimeCodexModelCatalogRejectsRepeatedCursor(t *testing.T) {
	rpc := newFakeCodexRuntimeClient()
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"first"}],"nextCursor":"page-two"}`)
	models, err := listRuntimeCodexModels(context.Background(), rpc)
	if err == nil || len(models) != 0 || len(rpc.calls) != 2 {
		t.Fatalf("repeated cursor returned a partial catalog or continued: models=%v, calls=%d, err=%v", models, len(rpc.calls), err)
	}
	var nextPage struct {
		Cursor string `json:"cursor"`
	}
	if err := json.Unmarshal(rpc.calls[1].params, &nextPage); err != nil || nextPage.Cursor != "page-two" {
		t.Fatalf("wrong second page request: %s", rpc.calls[1].params)
	}
}

func TestCodexInvocationModelDefaultReplacesPreviousEffort(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	sm.sessions["s"].Effort = "high"
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"fixture","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]}]}`)
	if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/model\tfixture", ""); err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "thread/resume").params, &params)
	if sm.sessions["s"].Effort != "medium" || params["config"].(map[string]any)["model_reasoning_effort"] != "medium" {
		t.Fatalf("stale effort: %v", params)
	}
}

func TestCodexModelSwitchUsesNativeThreadSettings(t *testing.T) {
	sm, coord, rpc, _ := invocationFixture(t)
	coord.runtimeCapabilities.ThreadSettings = true
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"sol","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}`)
	if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/model sol high", ""); err != nil {
		t.Fatal(err)
	}
	var params map[string]string
	if err := json.Unmarshal(rpc.lastCall(t, "thread/settings/update").params, &params); err != nil ||
		params["threadId"] != "s" || params["model"] != "sol" || params["effort"] != "high" {
		t.Fatalf("native settings update: %+v, %v", params, err)
	}
	rpc.errs["thread/settings/update"] = errors.New("native rejection")
	if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/model sol high", ""); err == nil || len(sm.outputCh) != 0 {
		t.Fatal("a model change must be confirmed by the native thread")
	}
}

func TestCodexModelSwitchPublishesConfirmedTransitionOnce(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	sm.sessions["s"].Model = "old-model"
	sm.sessions["s"].Effort = "low"
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"new-model","defaultReasoningEffort":"high","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}`)
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/model new-model high", ""); err != nil {
			t.Fatal(err)
		}
	}
	var changes []map[string]any
	for len(sm.outputCh) > 0 {
		event := <-sm.outputCh
		if event.Type != "session_model_changed" {
			continue
		}
		raw, _ := json.Marshal(event)
		var fields map[string]any
		_ = json.Unmarshal(raw, &fields)
		changes = append(changes, fields)
	}
	if len(changes) != 1 {
		t.Fatalf("want one confirmed transition, got %v", changes)
	}
	if changes[0]["previous_model"] != "old-model" || changes[0]["model"] != "new-model" || changes[0]["reason"] != protocol.TurnReasonUserRequested {
		t.Fatalf("transition lost source or confirmation: %v", changes[0])
	}
}

func TestCodexModelSwitchFailureKeepsPreviousSelection(t *testing.T) {
	sm, _, rpc, _ := invocationFixture(t)
	sm.sessions["s"].Model, sm.sessions["s"].Effort = "old-model", "low"
	rpc.results["model/list"] = json.RawMessage(`{"data":[{"model":"new-model","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}`)
	rpc.errs["thread/resume"] = errors.New("native model rejected")
	if _, err := sm.InvokeCodexCommand(context.Background(), "s", "/model new-model high", ""); err == nil {
		t.Fatal("native rejection was reported as success")
	}
	if sm.sessions["s"].Model != "old-model" || sm.sessions["s"].Effort != "low" || len(sm.outputCh) != 0 {
		t.Fatal("failed selection changed state or published success")
	}
}
func TestCodexProjectNestedDirectoryLinkFailsClosed(t *testing.T) {
	_, c, _, _ := invocationFixture(t)
	target := filepath.Join(c.projectCwd, "shared")
	if err := os.MkdirAll(target, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(target, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(c.projectCwd, ".claude", "nested")); err != nil {
		t.Fatal(err)
	}
	if _, err := codexProjectSkillRoots(c.projectCwd); err == nil {
		t.Fatal("native traversal could escape through a nested link")
	}
}

func TestCodexInvocationPermissionsRequireExplicitExpansion(t *testing.T) {
	sm, _, _, _ := invocationFixture(t)
	result, err := sm.InvokeCodexCommand(context.Background(), "s", "/permissions danger-full-access", "")
	if err != nil || result["kind"] != "choose" || sm.sessions["s"].Permission != nil {
		t.Fatalf("unconfirmed expansion: %v %v", result, err)
	}
	if _, err = sm.InvokeCodexCommand(context.Background(), "s", "/permissions read-only", ""); err != nil {
		t.Fatal(err)
	}
	if _, err = sm.InvokeCodexCommand(context.Background(), "s", "/permissions danger-full-access confirm", ""); err == nil {
		t.Fatal("remote invocation bypassed host policy")
	}
	sm.SetRemotePermissionPolicy(adapter.RemotePermissionPolicy{AllowDangerous: true})
	if _, err = sm.InvokeCodexCommand(context.Background(), "s", "/permissions danger-full-access confirm", ""); err != nil {
		t.Fatal(err)
	}
	if !sm.sessions["s"].Permission.DangerousBypass {
		t.Fatal("confirmed permission was not applied")
	}
}
func TestCodexInvocationCompactionRequiresNativeCompletion(t *testing.T) {
	p := newCodexProjection(1)
	params := json.RawMessage(`{"threadId":"s","turnId":"t","item":{"id":"compact-1","type":"contextCompaction"}}`)
	for _, event := range p.Project(codexapp.Inbound{Method: "item/started", Params: params}) {
		if event.Type == "agent_compaction" {
			t.Fatal("announced completion at start")
		}
	}
	events := p.Project(codexapp.Inbound{Method: "item/completed", Params: params})
	if len(events) != 1 || events[0].Type != "agent_compaction" || events[0].Status != "completed" || events[0].TurnID == "" {
		t.Fatalf("missing completed compaction event: %+v", events)
	}
	if again := p.Project(codexapp.Inbound{Method: "item/completed", Params: params}); len(again) != 0 {
		t.Fatal("duplicate completion")
	}
}

func TestCodexProjectSkillsStopBeforeUserHome(t *testing.T) {
	fixture, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	userHome := filepath.Join(fixture, "home")
	repo := filepath.Join(userHome, "repo")
	subdir := filepath.Join(repo, "subdir")
	claude := filepath.Join(repo, ".claude")
	codex := filepath.Join(subdir, ".codex")
	control := filepath.Join(userHome, ".codex", "app-server-control")
	for _, dir := range []string{filepath.Join(repo, ".git"), control} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, root := range []string{claude, codex} {
		skillDir := filepath.Join(root, "custom", "review")
		if err := os.MkdirAll(skillDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: review\ndescription: Review fixture\n---\nReview only\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(fixture, "socket-target")
	if err := os.WriteFile(outside, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(control, "app-server-control.sock")); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(fixture, "home-alias")
	if err := os.Symlink(userHome, alias); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", alias)

	for _, tc := range []struct {
		name string
		cwd  string
		want []string
	}{
		{name: "home", cwd: userHome},
		{name: "home alias", cwd: alias},
		{name: "nested project", cwd: subdir, want: []string{codex, claude}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rpc := newFakeCodexRuntimeClient()
			c := &codexCoordinator{projectCwd: tc.cwd}
			if err := c.configureProjectSkills(context.Background(), rpc); err != nil {
				t.Fatal(err)
			}
			call := rpc.lastCall(t, "skills/extraRoots/set")
			var params struct {
				ExtraRoots []string `json:"extraRoots"`
			}
			if err := json.Unmarshal(call.params, &params); err != nil {
				t.Fatal(err)
			}
			if params.ExtraRoots == nil || !slices.Equal(params.ExtraRoots, tc.want) {
				t.Fatalf("extraRoots = %s, want array with roots %v", call.params, tc.want)
			}
		})
	}
}

func TestCodexProjectSkillsIgnoreClaudeDebugArtifacts(t *testing.T) {
	for _, linkedDirectory := range []bool{false, true} {
		t.Run(fmt.Sprint(linkedDirectory), func(t *testing.T) {
			sm, c, rpc, _ := invocationFixture(t)
			debug := filepath.Join(c.projectCwd, ".claude", "debug")
			if linkedDirectory {
				if err := os.Symlink(filepath.Join(t.TempDir(), "missing"), debug); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.MkdirAll(debug, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(debug, "deleted.txt"), filepath.Join(debug, "latest")); err != nil {
					t.Fatal(err)
				}
			}
			items, err := sm.CodexInvocations(context.Background(), "s")
			if err != nil || len(items) != 16 {
				t.Fatalf("debug artifacts blocked skills: %d %v", len(items), err)
			}
			rpc.lastCall(t, "skills/extraRoots/set")
		})
	}
}

func TestCodexProjectSkillsStillRejectBrokenSkillLinks(t *testing.T) {
	_, c, rpc, _ := invocationFixture(t)
	if err := os.Symlink(filepath.Join(c.projectCwd, "missing"), filepath.Join(c.projectCwd, ".claude", "skills", "broken")); err != nil {
		t.Fatal(err)
	}
	err := c.configureProjectSkills(context.Background(), rpc)
	if err == nil || !strings.Contains(err.Error(), "codex_project_skills_invalid") {
		t.Fatalf("expected classified skill error, got %v", err)
	}
}

func TestCodexProjectDebugLiveEscapesStillRejected(t *testing.T) {
	for _, directory := range []bool{false, true} {
		t.Run(fmt.Sprint(directory), func(t *testing.T) {
			_, c, _, _ := invocationFixture(t)
			target := t.TempDir()
			if !directory {
				target = filepath.Join(target, "log.txt")
				if err := os.WriteFile(target, []byte("log"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			debug := filepath.Join(c.projectCwd, ".claude", "debug")
			if err := os.MkdirAll(debug, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(debug, "latest")); err != nil {
				t.Fatal(err)
			}
			if _, err := codexProjectSkillRoots(c.projectCwd); err == nil {
				t.Fatal("live escape in debug directory accepted")
			}
		})
	}
}

func TestCodexDollarSkillInvocationPreservesInputAndSource(t *testing.T) {
	sm, coordinator, rpc, path := invocationFixture(t)
	const draft = "请用$review-code 检查本次修改，再按 -$review-code 的要求归纳"
	id := nativeSkillID("s", path)
	input := UserMessageInput{SessionID: "s", Content: draft, InvocationID: id, MsgID: "dollar-1", RequestID: "dollar-1"}
	if err := sm.SendMessageWithInput(context.Background(), input); err != nil {
		t.Fatal(err)
	}
	var params struct {
		Input               []struct{ Type, Text, Name, Path string }
		ClientUserMessageID string
	}
	if err := json.Unmarshal(rpc.lastCall(t, "turn/start").params, &params); err != nil {
		t.Fatal(err)
	}
	if len(params.Input) != 2 || params.Input[0].Text != draft || params.Input[1].Type != "skill" ||
		params.Input[1].Name != "review-code" || params.Input[1].Path != path || params.ClientUserMessageID != input.MsgID {
		t.Fatalf("wrong native input: %+v", params)
	}
	coordinator.setActiveTurn("s", "running")
	input.MsgID, input.RequestID = "dollar-busy", "dollar-busy"
	if err := sm.SendMessageWithInput(context.Background(), input); !errors.Is(err, ErrQueuedSessionBusy) {
		t.Fatalf("wanted correlated busy rejection, got %v", err)
	}
	for _, call := range rpc.calls {
		if call.method == "turn/steer" {
			t.Fatal("explicit skill was sent as a plain steer")
		}
	}
}

func TestCodexDollarSkillInvocationRejectsUnboundSelections(t *testing.T) {
	for _, tt := range []struct {
		name, content string
		foreign       bool
		disable       bool
		distinct      bool
	}{
		{name: "text edited", content: "$different"},
		{name: "longer token", content: "$review-code-long"},
		{name: "escaped", content: "printf \\$review-code"},
		{name: "mid word", content: "prefix$review-code"},
		{name: "double dollar", content: "$$review-code"},
		{name: "foreign session", content: "$review-code", foreign: true},
		{name: "disabled", content: "$review-code", disable: true},
		{name: "two known skills", content: "$review-code and $other-skill", distinct: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sm, _, rpc, path := invocationFixture(t)
			id := nativeSkillID("s", path)
			if tt.foreign {
				id = nativeSkillID("other-session", path)
			}
			if tt.disable || tt.distinct {
				var response codexapp.SkillsListResponse
				if err := json.Unmarshal(rpc.results["skills/list"], &response); err != nil {
					t.Fatal(err)
				}
				if tt.disable {
					response.Data[0].Skills[0].Enabled = false
				} else {
					response.Data[0].Skills[1].Name = "other-skill"
				}
				rpc.results["skills/list"], _ = json.Marshal(response)
			}
			input := UserMessageInput{SessionID: "s", Content: tt.content, InvocationID: id, MsgID: "invalid", RequestID: "invalid"}
			if err := sm.SendMessageWithInput(context.Background(), input); !errors.Is(err, ErrCodexSkillMentionUnavailable) {
				t.Fatalf("wanted unavailable selection, got %v", err)
			}
			for _, call := range rpc.calls {
				if call.method == "turn/start" || call.method == "turn/steer" {
					t.Fatalf("unexpected native turn: %s", call.method)
				}
			}
		})
	}
}

func TestCodexDollarSkillRejectsLostRuntime(t *testing.T) {
	sm, _, rpc, path := invocationFixture(t)
	sm.sessions["s"].Backend = nil
	input := UserMessageInput{SessionID: "s", Content: "$review-code", InvocationID: nativeSkillID("s", path)}
	if err := sm.SendMessageWithInput(context.Background(), input); !errors.Is(err, ErrCodexSkillMentionUnavailable) {
		t.Fatalf("expected unavailable skill after runtime loss, got %v", err)
	}
	if len(rpc.calls) != 0 {
		t.Fatalf("unexpected RPCs: %+v", rpc.calls)
	}
}

func TestDollarMentionUsesNativeCatalogSpelling(t *testing.T) {
	catalog := []codexapp.SkillMetadata{
		{Name: "Market"}, {Name: "Market Research"}, {Name: "pdf"}, {Name: "pdf:pdf"}, {Name: "1password"},
		{Name: "SEO (Site Audit + Content Writer + Competitor Analysis)"},
	}
	for _, name := range []string{"Market Research", "pdf:pdf", "1password", "SEO (Site Audit + Content Writer + Competitor Analysis)"} {
		got := mentionedCodexSkills("请用$"+name+" 处理 $100", catalog)
		if len(got) != 1 || !got[name] {
			t.Fatalf("wrong bindings for %q: %v", name, got)
		}
	}
}

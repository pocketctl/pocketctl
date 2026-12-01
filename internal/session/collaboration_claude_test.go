package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/approval"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCollaborationClaudeRegistersBeforePrintAndPreservesHiddenContext(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	installSentinelResumeCLI(t, "claude")
	output := make(chan protocol.DaemonEvent, 128)
	sm := NewSessionManager(output)
	policy, err := NewCwdPolicy([]string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	sm.SetApprovalServer(approval.NewServer(filepath.Join(t.TempDir(), "approval.sock"), nil), "/fixture/pocketctl")
	enabled := true
	if err := config.SaveTaskTools(adapter.AgentClaude, &enabled); err != nil {
		t.Fatal(err)
	}
	const userSettings = "{ \"env\": {\"PROJECT_FLAG\": \"user\"} }\n"
	starter := newRecordingResumeStarter()
	sm.setResumeStarter(starter.call)
	defer starter.finishAll()
	text := "CONTEXT_ONLY_SECRET"
	digest := sha256.Sum256([]byte(text))
	shared := &protocol.CollaborationContext{SchemaVersion: 1, ContextVersion: 1,
		ContentHash: strings.Repeat("a", 64), PayloadHash: hex.EncodeToString(digest[:]), StableText: text}
	registered := false
	id, err := sm.CreateCollaborationSessionRegistered(context.Background(), collaborationAuth("create", "first"), shared,
		adapter.AgentClaude, "EXACT_USER_INPUT", func(_ context.Context, id string) error {
			if specs, _ := starter.snapshot(); len(specs) != 0 {
				t.Fatal("provider executed before registration")
			}
			if sm.sessions[id].PTY != nil {
				t.Fatal("Team receiver opened an interactive startup terminal")
			}
			dir := filepath.Join(sm.sessions[id].Cwd, ".claude")
			if _, err := os.Stat(filepath.Join(dir, "settings.local.json")); !os.IsNotExist(err) {
				t.Error("creating the Team session wrote project settings")
			}
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "settings.local.json"), []byte(userSettings), 0600); err != nil {
				t.Fatal(err)
			}
			registered = true
			return nil
		})
	if err != nil || !registered {
		t.Fatalf("create: id=%s error=%v registered=%v", id, err, registered)
	}
	specs, procs := starter.snapshot()
	if len(specs) != 1 {
		t.Fatalf("launches=%d", len(specs))
	}
	args := specs[0].Args
	if !strings.Contains(strings.Join(args, " "), "--session-id "+id) || strings.Contains(strings.Join(args, " "), "--resume") {
		t.Fatalf("first launch: %v", args)
	}
	for i, arg := range args {
		if strings.Contains(arg, text) && (i == 0 || args[i-1] != "--append-system-prompt") {
			t.Fatalf("context in visible args: %v", args)
		}
	}
	if !strings.Contains(strings.Join(args, " "), text) {
		t.Fatal("shared system context dropped")
	}
	procs[0].release(nil)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		sm.mu.RLock()
		finished := sm.sessions[id].Status == protocol.StatusCompleted
		sm.mu.RUnlock()
		if finished {
			break
		}
		time.Sleep(time.Millisecond)
	}
	auth := collaborationAuth("message", "second")
	secondText := "SECOND_CALL_FROZEN_SPEC"
	secondDigest := sha256.Sum256([]byte(secondText))
	shared = &protocol.CollaborationContext{SchemaVersion: 1, ContextVersion: 2,
		ContentHash: strings.Repeat("b", 64), PayloadHash: hex.EncodeToString(secondDigest[:]), StableText: secondText}
	if err := sm.DispatchCollaborationMessage(context.Background(), auth, shared, id, "SECOND_EXACT_INPUT", "second", "second"); err != nil {
		t.Fatal(err)
	}
	specs, _ = starter.snapshot()
	if len(specs) != 2 || !strings.Contains(strings.Join(specs[1].Args, " "), "--resume "+id) {
		t.Fatalf("continuation: %v", specs)
	}
	if joined := strings.Join(specs[1].Args, " "); strings.Contains(joined, text) || !strings.Contains(joined, secondText) {
		t.Fatal("continuation must carry only the current Call's frozen context")
	}
	for _, spec := range specs {
		if len(spec.Args) < 2 || spec.Args[0] != "--settings" || !strings.Contains(spec.Args[1], approval.HookMarker) || !strings.Contains(spec.Args[1], "CLAUDE_CODE_ENABLE_TODO_TOOLS") {
			t.Errorf("per-process approval hook or task-tools setting missing")
		}
		if data, err := os.ReadFile(filepath.Join(spec.Dir, ".claude/settings.local.json")); err != nil || string(data) != userSettings {
			t.Errorf("print session changed project settings: %q, %v", data, err)
		}
		if !strings.Contains(strings.Join(spec.Args, " "), "--system-prompt-snapshot off") {
			t.Fatal("Team Call must refresh frozen context on both first launch and resume")
		}
	}
	if err := sm.DispatchCollaborationMessage(context.Background(), auth, shared, id, "SECOND_EXACT_INPUT", "second", "second"); !errors.Is(err, ErrCollaborationDuplicateCall) {
		t.Fatalf("duplicate: %v", err)
	}
	for len(output) > 0 {
		if e := <-output; e.Type == "user_text" && strings.Contains(e.Text, text) {
			t.Fatal("hidden context exposed in user event")
		}
	}
}

func TestCollaborationClaudeRestoreRequiresExactDurableOwnership(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	policy, _ := NewCwdPolicy([]string{t.TempDir()})
	sm.SetCwdPolicy(policy)
	auth := collaborationAuth("message", "after-restart")
	id := "owned-claude-native"
	cwd := collaborationWorkspace(policy.Roots()[0], auth.BindingID)
	if err := os.MkdirAll(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	ps := &ProcessState{SessionID: id, Agent: adapter.AgentClaude, Cwd: cwd, Source: "terminal", Status: protocol.StatusExited}
	sm.sessions[id] = ps
	if sm.restoreCollaborationClaude(auth, id, ps, policy) != nil {
		t.Fatal("terminal history granted ownership without marker")
	}
	binding := collaborationNativeBinding{NativeSessionID: id, TeamSessionID: auth.TeamSessionID, BindingID: auth.BindingID,
		BindingRevision: auth.BindingRevision, OfferID: auth.OfferID, OfferRevision: auth.OfferRevision, OwnerUserID: auth.OwnerUserID, DaemonID: auth.DaemonID, Agent: adapter.AgentClaude}
	if err := persistCollaborationNative(binding, cwd); err != nil {
		t.Fatal(err)
	}
	if sm.restoreCollaborationClaude(auth, id, ps, policy) != nil {
		t.Fatal("marker without native history restored")
	}
	dir := filepath.Join(os.Getenv("HOME"), ".claude", "projects", regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(cwd, "-"))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	foreign := *auth
	foreign.OwnerUserID++
	if sm.restoreCollaborationClaude(&foreign, id, ps, policy) != nil {
		t.Fatal("foreign owner granted existing marker")
	}
	if sm.restoreCollaborationClaude(auth, id, ps, policy) != ps || ps.Source != "daemon" || !ps.ClaudePrintStarted {
		t.Fatal("exact owner and native history did not restore")
	}
	delete(sm.sessions, id)
	if restored := sm.restoreCollaborationClaude(auth, id, nil, policy); restored == nil || restored.Source != "daemon" || !restored.ClaudePrintStarted {
		t.Fatal("a fresh manager did not hydrate the exact durably owned receiver")
	}
}

func TestCollaborationClaudeRegistrationFailureNeverExecutes(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	installSentinelResumeCLI(t, "claude")
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	policy, _ := NewCwdPolicy([]string{t.TempDir()})
	sm.SetCwdPolicy(policy)
	starter := newRecordingResumeStarter()
	sm.setResumeStarter(starter.call)
	_, err := sm.CreateCollaborationSessionRegistered(context.Background(), collaborationAuth("create", "failed"), nil, adapter.AgentClaude, "must not execute", func(context.Context, string) error { return errors.New("registration failed") })
	if err == nil {
		t.Fatal("registration failure accepted")
	}
	if specs, _ := starter.snapshot(); len(specs) != 0 {
		t.Fatal("provider executed after failed registration")
	}
	if len(sm.sessions) != 0 {
		t.Fatal("failed receiver reservation survived")
	}
}

func TestConfiguredClaudeDispatchAfterRestartBeforeDiscovery(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	installSentinelResumeCLI(t, "claude")
	home := os.Getenv("HOME")
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte(`{"model":"sonnet","env":{"ANTHROPIC_DEFAULT_SONNET_MODEL":"test-model"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 64))
	policy, err := NewCwdPolicy([]string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	cap := sm.TeamConfigCapabilities(context.Background(), adapter.AgentClaude)
	if cap == nil {
		t.Fatal("missing fixture capability")
	}
	auth := collaborationAuth("message", "restart-configured")
	auth.RequestedConfig = &protocol.TeamRuntimeConfig{Model: "test-model", PermissionProfile: "acceptEdits"}
	auth.ConfigHash, auth.ConfigRevision, auth.CapabilityRevision = auth.RequestedConfig.Hash(), 1, cap.Revision
	id := "configured-claude-before-discovery"
	cwd := collaborationWorkspace(policy.Roots()[0], auth.BindingID)
	if err := os.MkdirAll(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	binding := collaborationNativeBinding{NativeSessionID: id, TeamSessionID: auth.TeamSessionID, BindingID: auth.BindingID,
		BindingRevision: auth.BindingRevision, OfferID: auth.OfferID, OfferRevision: auth.OfferRevision,
		OwnerUserID: auth.OwnerUserID, DaemonID: auth.DaemonID, Agent: adapter.AgentClaude,
		RuntimeModel: "test-model", RuntimePermission: "acceptEdits", ConfigHash: auth.ConfigHash, ConfigRevision: 1}
	if err := persistCollaborationNative(binding, cwd); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, ".claude", "projects", regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(cwd, "-"))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte("{}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	starter := newRecordingResumeStarter()
	sm.setResumeStarter(starter.call)
	defer starter.finishAll()
	if err := sm.DispatchCollaborationMessage(context.Background(), auth, nil, id, "resume exact owned Claude", "restart-configured", "restart-configured"); err != nil {
		t.Fatal(err)
	}
	specs, _ := starter.snapshot()
	if len(specs) != 1 || !strings.Contains(strings.Join(specs[0].Args, " "), "--resume "+id) {
		t.Fatal("must resume the existing native identity exactly once")
	}
	if receipt := sm.TeamConfigReceipt(context.Background(), auth, id); receipt == nil || receipt.ConfigHash != auth.ConfigHash {
		t.Fatal("restored runtime config differs from frozen binding")
	}
}

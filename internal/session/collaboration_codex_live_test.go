//go:build !windows

package session

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Runs a stock CLI against a local Responses fixture. The CLI must execute the
// actual delivery patch, finish, and then rotate the same binding to read-only.
func TestInstalledCodexFreshTeamDeliveryAndReadOnlyQuestion(t *testing.T) {
	binary := os.Getenv("POCKETCTL_CODEX_TEAM_SMOKE_BINARY")
	if binary == "" {
		t.Skip("set POCKETCTL_CODEX_TEAM_SMOKE_BINARY to a stock Codex CLI")
	}
	for _, pair := range os.Environ() {
		name, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(name, "CODEX_") || strings.HasPrefix(name, "OPENAI_") || strings.HasPrefix(name, "POCKETCTL_") {
			t.Setenv(name, "")
		}
	}
	home, work := t.TempDir(), t.TempDir()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", home)
	t.Setenv("POCKETCTL_CODEX_RUNTIME_DIR", shortCodexRuntimeDir(t))
	t.Setenv("POCKETCTL_TURN_ENRICHMENT", "enforce")
	directory := ".pocketctl-deliveries/" + strings.Repeat("a4", 32)
	spec := fmt.Sprintf(`{"code_workspace":{"base":"%s","paths":["src/service.go"]},"delivery_output":{"directory":"%s","manifest":"submission.json"}}`, strings.Repeat("5f", 20), directory)
	frozen := func(mode string) string {
		return "TEAM_FROZEN_" + strings.ToUpper(mode) + "\n" + strings.Repeat("群上下文甲乙。", 660) +
			"\n" + spec + "\n" + strings.Repeat("参考材料零一。", 660) + "\nEND_OF_FROZEN_TEAM_HISTORY"
	}
	seen := make(chan string, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || !strings.HasSuffix(r.URL.Path, "/responses") {
			http.NotFound(w, r)
			return
		}
		var req struct{ Input []json.RawMessage }
		if err = json.Unmarshal(body, &req); err != nil {
			t.Error(err)
			http.Error(w, "input", 400)
			return
		}
		mode := ""
		var modelContext strings.Builder
		var intactSpec bool
		for _, raw := range req.Input {
			var item struct {
				Role    string
				Content []struct{ Text string }
			}
			_ = json.Unmarshal(raw, &item)
			if item.Role == "developer" {
				for _, content := range item.Content {
					text := content.Text
					tag, payload, ok := strings.Cut(text, ">")
					if !ok || !strings.HasPrefix(tag, "<"+memorycontext.CodexDeveloperItemTag) {
						continue
					}
					suffix := "</" + tag[1:] + ">"
					value, ok := strings.CutSuffix(payload, suffix)
					if !ok {
						t.Errorf("invalid native Team Context delimiter")
						continue
					}
					modelContext.WriteString(value)
					intactSpec = intactSpec || strings.Contains(value, spec)
				}
			}
			if item.Role == "developer" && bytes.Contains(raw, []byte("TEAM_FROZEN_WRITE")) {
				mode = "write"
			}
			if item.Role == "developer" && bytes.Contains(raw, []byte("TEAM_FROZEN_REWRITE")) {
				mode = "rewrite"
			}
			if item.Role == "developer" && bytes.Contains(raw, []byte("TEAM_FROZEN_READ")) {
				mode = "read"
			}
		}
		if mode == "" {
			t.Errorf("missing frozen Team application Context in native input")
			http.Error(w, "missing Context", 400)
			return
		}
		want := memorycontext.RenderCodexEnvelope(&memorycontext.PreparedContext{StableText: frozen(mode)})
		if !intactSpec || modelContext.String() != want {
			t.Errorf("native %s model input lost frozen material: intact JSON=%t, got %d bytes, want %d", mode, intactSpec, modelContext.Len(), len(want))
		}
		seen <- mode
		var item map[string]any
		answer := "Team answer " + mode
		if mode != "read" && !bytes.Contains(body, []byte("custom_tool_call_output")) && !bytes.Contains(body, []byte("function_call_output")) {
			item = map[string]any{"type": "custom_tool_call", "id": "fc_proof", "call_id": "call_proof", "name": "apply_patch", "input": "*** Begin Patch\n*** Add File: proof.md\n+Stock Team delivery " + mode + "\n*** End Patch"}
		}
		if item == nil {
			item = map[string]any{"type": "message", "id": "msg_team", "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": answer, "annotations": []any{}}}}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, event := range []map[string]any{
			{"type": "response.created", "response": map[string]any{"id": "resp_team", "status": "in_progress"}},
			{"type": "response.output_item.done", "output_index": 0, "item": item},
			{"type": "response.completed", "response": map[string]any{"id": "resp_team", "status": "completed", "output": []any{item}}},
		} {
			data, _ := json.Marshal(event)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event["type"], data)
		}
	}))
	defer srv.Close()
	catalog, err := os.ReadFile("../../scripts/verification/codex-docker/models.json")
	if err != nil {
		t.Fatal(err)
	}
	// Team model/effort discovery validates the configured default against the catalog.
	catalog = bytes.Replace(catalog, []byte(`"default_reasoning_level": null`), []byte(`"default_reasoning_level": "medium"`), 1)
	catalog = bytes.Replace(catalog, []byte(`"supported_reasoning_levels": []`), []byte(`"supported_reasoning_levels": [{"effort":"medium","description":"fixture"}]`), 1)
	for _, file := range []string{"models_cache.json", "models.json"} {
		if err = os.WriteFile(filepath.Join(home, file), catalog, 0600); err != nil {
			t.Fatal(err)
		}
	}
	conf := fmt.Sprintf("model_provider = \"fixture\"\nmodel = \"fixture\"\nmodel_catalog_json = %q\n[model_providers.fixture]\nname = \"Loopback\"\nbase_url = %q\nwire_api = \"responses\"\nrequires_openai_auth = false\n[projects.%q]\ntrust_level = \"trusted\"\n", filepath.Join(home, "models.json"), srv.URL+"/v1", work)
	if err = os.WriteFile(filepath.Join(home, "config.toml"), []byte(conf), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	cfg.Codex.RealBinary = binary
	if err = agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	events := make(chan protocol.DaemonEvent, 2048)
	sm := NewSessionManager(events)
	policy, err := NewCwdPolicy([]string{work})
	if err != nil {
		t.Fatal(err)
	}
	sm.SetCwdPolicy(policy)
	defer sm.ShutdownCodex()
	cap := sm.TeamConfigCapabilities(ctx, adapter.AgentCodex)
	if cap == nil || cap.CodexContextCapability != protocol.CapabilityTeamCodexFresh {
		t.Fatalf("stock Team capability: %+v", cap)
	}
	var previous string
	var exports []protocol.TeamDeliveryJob
	for index, mode := range []string{"write", "rewrite", "read"} {
		auth := collaborationAuth("create", "team-"+mode)
		config := cap.DefaultConfig
		config.PermissionProfile = "request_approval"
		if mode == "read" {
			config.PermissionProfile = "read_only"
			auth.ExecutionMode = "discussion"
		} else {
			auth.ExecutionMode = "execute"
			auth.Delivery = &protocol.TeamDeliveryBinding{TaskID: "delivery-" + mode, SpecRevision: 1}
		}
		auth.CodexFreshThread = true
		auth.PreviousNativeSessionID = previous
		auth.RequestedConfig = &config
		auth.ConfigHash = config.Hash()
		auth.ConfigRevision = int64(index + 1)
		auth.CapabilityRevision = cap.Revision
		marker := frozen(mode)
		sum := sha256.Sum256([]byte(marker))
		pack := &protocol.CollaborationContext{SchemaVersion: 1, ContentHash: fmt.Sprintf("%x", sum), PayloadHash: fmt.Sprintf("%x", sum), StableText: marker}
		registered := ""
		id, e := sm.CreateCollaborationSessionRegistered(ctx, auth, pack, adapter.AgentCodex, "Perform the Team request", func(_ context.Context, id string) error { registered = id; return nil })
		if e != nil || id == "" || registered != id || id == previous {
			t.Fatalf("%s registration=%s result=%s error=%v", mode, registered, id, e)
		}
		if got := sm.TeamConfigReceipt(ctx, auth, id); got == nil || got.ConfigHash != config.Hash() {
			t.Fatalf("%s native permission receipt=%v", mode, got)
		}
		gotAnswer, completed := false, false
		for !gotAnswer || !completed {
			select {
			case ev := <-events:
				if ev.SessionID != id {
					continue
				}
				t.Logf("%s native event %s status=%s", mode, ev.Type, ev.TurnStatus)
				if ev.Type == "approval_request" {
					if mode == "read" || ev.ApprovalKind != codexApprovalFile {
						t.Fatalf("unexpected approval in %s: %s", mode, ev.ApprovalKind)
					}
					if err := sm.ResolveApprovalAction(id, ev.RequestID, "once"); err != nil {
						t.Fatal(err)
					}
				}
				gotAnswer = gotAnswer || ev.Type == "agent_text" && strings.Contains(ev.Text, "Team answer "+mode)
				completed = completed || ev.Type == "turn_status" && ev.TurnStatus == "completed"
				if ev.TurnStatus == "failed" {
					t.Fatalf("%s native turn failed: %+v", mode, ev)
				}
			case <-ctx.Done():
				t.Fatalf("%s timeout, answer=%t completed=%t", mode, gotAnswer, completed)
			}
		}
		if mode != "read" {
			exports = append(exports, protocol.TeamDeliveryJob{CallID: auth.CallID, TaskID: auth.Delivery.TaskID, SpecRevision: 1,
				NativeSessionID: id, Provider: adapter.AgentCodex, Authorization: *auth})
		}
		if _, e = sm.CreateCollaborationSessionRegistered(ctx, auth, pack, adapter.AgentCodex, "duplicate", nil); e == nil {
			t.Fatalf("repeated %s call accepted", mode)
		}
		previous = id
	}
	if len(seen) != 5 {
		t.Fatalf("native model requests: got %d, want two file turns (2 each) and one read-only reply", len(seen))
	}
	provider := sm.CodexRuntimeProvider()
	provider.projectsMu.Lock()
	projects := len(provider.projects)
	provider.projectsMu.Unlock()
	if projects != 1 {
		t.Fatalf("private Codex project runtimes after two rotations: got %d, want 1", projects)
	}
	for i, mode := range []string{"write", "rewrite"} {
		job := exports[i]
		cwd, err := sm.TeamDeliveryWorkspace(job)
		if err != nil {
			t.Fatal(err)
		}
		body, err := os.ReadFile(filepath.Join(cwd, "proof.md"))
		if err != nil || string(body) != "Stock Team delivery "+mode+"\n" {
			t.Fatalf("late delivery %s: native artifact %q: %v", mode, body, err)
		}
		job.NativeSessionID = exports[1-i].NativeSessionID
		if _, err = sm.TeamDeliveryWorkspace(job); err == nil {
			t.Fatal("another Call supplied the same-named artifact")
		}
	}
}

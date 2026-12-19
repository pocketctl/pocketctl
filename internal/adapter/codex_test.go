package adapter

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
)

func TestReadCodexRolloutMetadata_ClassifiesSubagentsStrictly(t *testing.T) {
	tests := []struct {
		name         string
		payload      string
		id           string
		cwd          string
		parent       string
		root         string
		nickname     string
		agentPath    string
		wantSubagent bool
	}{
		{
			name:    "ordinary main session",
			payload: `{"id":"main","session_id":"main","thread_source":"user","cwd":"/repo"}`,
			id:      "main", cwd: "/repo", root: "main",
		},
		{
			name:    "modern spawned subagent",
			payload: `{"id":"child","session_id":"root","parent_thread_id":"root","thread_source":"subagent","agent_nickname":"Newton","agent_path":"/root/task"}`,
			id:      "child", parent: "root", root: "root", nickname: "Newton", agentPath: "/root/task", wantSubagent: true,
		},
		{
			name:    "legacy review subagent",
			payload: `{"id":"review","session_id":"root","parent_thread_id":"root","thread_source":"subagent","source":{"subagent":"review"}}`,
			id:      "review", parent: "root", root: "root", wantSubagent: true,
		},
		{
			name:    "subagent without relation",
			payload: `{"id":"orphan","thread_source":"subagent"}`,
			id:      "orphan",
		},
		{
			name:         "parent only subagent uses parent as root",
			payload:      `{"id":"child","parent_thread_id":"parent","thread_source":"subagent"}`,
			id:           "child",
			parent:       "parent",
			root:         "parent",
			wantSubagent: true,
		},
		{
			name:    "self parent is not a subagent",
			payload: `{"id":"same","session_id":"same","parent_thread_id":"same","thread_source":"subagent"}`,
			id:      "same", parent: "same", root: "same",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "rollout.jsonl")
			line := fmt.Sprintf(`{"type":"session_meta","payload":%s}`+"\n", tt.payload)
			if err := os.WriteFile(path, []byte(line), 0o644); err != nil {
				t.Fatal(err)
			}

			got, ok := ReadCodexRolloutMetadata(path)
			if !ok {
				t.Fatal("metadata not parsed")
			}
			if got.ID != tt.id || got.Cwd != tt.cwd || got.ParentThreadID != tt.parent ||
				got.RootSessionID != tt.root || got.AgentNickname != tt.nickname ||
				got.AgentPath != tt.agentPath || got.IsSubagent != tt.wantSubagent {
				t.Fatalf("metadata = %+v", got)
			}

			legacyID, legacyCwd, legacyOK := CodexRolloutMeta(path)
			if !legacyOK || legacyID != tt.id || legacyCwd != tt.cwd {
				t.Fatalf("legacy tuple = (%q, %q, %v)", legacyID, legacyCwd, legacyOK)
			}
		})
	}
}

func TestReadCodexRolloutMetadata_PreservesOriginMetadata(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollout.jsonl")
	const payload = `{"id":"desktop-subagent","session_id":"root","parent_thread_id":"root","thread_source":"subagent","originator":"Codex Desktop","source":{"subagent":"review"}}`
	line := fmt.Sprintf(`{"type":"session_meta","payload":%s}`+"\n", payload)
	if err := os.WriteFile(path, []byte(line), 0o644); err != nil {
		t.Fatal(err)
	}

	got, ok := ReadCodexRolloutMetadata(path)
	if !ok {
		t.Fatal("metadata not parsed")
	}
	if got.Originator != "Codex Desktop" {
		t.Fatalf("Originator = %q, want %q", got.Originator, "Codex Desktop")
	}
	if got.NativeSource == nil || string(got.NativeSource) != `{"subagent":"review"}` {
		t.Fatalf("NativeSource = %s, want object source preserved", got.NativeSource)
	}
}

// helper: parse a codex line via the JSONL parser and return events.
func codexParse(t *testing.T, line string) []protocol.DaemonEvent {
	t.Helper()
	p := NewCodexJSONLParser()
	evts, err := p.Parse(line)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	return evts
}

func TestCodex_SessionMetaSetsSessionID(t *testing.T) {
	a := NewCodexAdapter()
	line := `{"type":"session_meta","payload":{"id":"019f0259-eea5-75c3-8dde-1f58748ec69e","cwd":"/tmp/x","cli_version":"0.140.0"}}`
	if _, err := a.ParseStreamLine(line); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if a.SessionID() != "019f0259-eea5-75c3-8dde-1f58748ec69e" {
		t.Errorf("expected session id set, got %q", a.SessionID())
	}
}

func TestCodex_ResponseItemAssistantMessage(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}],"phase":"final_answer"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "agent_text" {
		t.Fatalf("expected 1 agent_text, got %+v", evts)
	}
	if evts[0].Text != "Hello" {
		t.Errorf("expected text Hello, got %q", evts[0].Text)
	}
}

func TestCodex_EventMsgAgentMessage(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"agent_message","message":"Hello","phase":"final_answer"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "agent_text" {
		t.Fatalf("expected 1 agent_text, got %+v", evts)
	}
	if evts[0].Text != "Hello" {
		t.Errorf("expected text Hello, got %q", evts[0].Text)
	}
}

func TestCodexJSONLParserSuppressesResponseItemMirrorOfAgentMessage(t *testing.T) {
	p := NewCodexJSONLParser()
	message := "Only the adapter and clients changed."
	eventMsg := `{"type":"event_msg","payload":{"type":"agent_message","message":"` + message + `","phase":"final_answer"}}`
	responseItem := `{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"` + message + `\n\n<oai-mem-citation>internal metadata</oai-mem-citation>"}],"phase":"final_answer"}}`

	first, err := p.Parse(eventMsg)
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 1 || first[0].Text != message {
		t.Fatalf("event_msg = %+v, want one agent message", first)
	}
	second, err := p.Parse(responseItem)
	if err != nil {
		t.Fatal(err)
	}
	if len(second) != 0 {
		t.Fatalf("response_item mirror = %+v, want no events", second)
	}
}

func TestCodex_EventMsgUserMessage(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"user_message","message":"hello in one word"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "user_text" {
		t.Fatalf("expected 1 user_text, got %+v", evts)
	}
	if evts[0].Text != "hello in one word" {
		t.Errorf("got %q", evts[0].Text)
	}
}

func TestCodex_FunctionCall(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"function_call","call_id":"call_123","name":"shell","arguments":"{\"cmd\":\"ls\"}"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "tool_call" {
		t.Fatalf("expected 1 tool_call, got %+v", evts)
	}
	if evts[0].CallID != "call_123" || evts[0].Tool != "shell" {
		t.Errorf("got CallID=%q Tool=%q", evts[0].CallID, evts[0].Tool)
	}
}

func TestCodex_FunctionCallOutput(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"function_call_output","call_id":"call_123","output":"file.txt"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "tool_result" {
		t.Fatalf("expected 1 tool_result, got %+v", evts)
	}
	if evts[0].CallID != "call_123" || evts[0].Output != "file.txt" {
		t.Errorf("got CallID=%q Output=%q", evts[0].CallID, evts[0].Output)
	}
}

func TestCodex_FunctionCallOutputArray(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"function_call_output","call_id":"call_wait","output":[{"type":"input_text","text":"first result"},{"type":"input_text","text":"second result"}]}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "tool_result" {
		t.Fatalf("expected 1 tool_result, got %+v", evts)
	}
	if evts[0].CallID != "call_wait" || evts[0].Output != "first result\nsecond result" {
		t.Errorf("got CallID=%q Output=%q", evts[0].CallID, evts[0].Output)
	}
}

func TestCodex_CustomToolCall(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"custom_tool_call","call_id":"call_custom","name":"exec","input":"{\"cmd\":\"pwd\"}"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "tool_call" {
		t.Fatalf("expected 1 tool_call, got %+v", evts)
	}
	if evts[0].CallID != "call_custom" || evts[0].Tool != "exec" {
		t.Errorf("got CallID=%q Tool=%q", evts[0].CallID, evts[0].Tool)
	}
	var input string
	if err := json.Unmarshal(evts[0].Input, &input); err != nil || input != `{"cmd":"pwd"}` {
		t.Fatalf("input=%q err=%v", evts[0].Input, err)
	}
}

func TestCodexCustomToolCallDoesNotInferFileChangesFromExecInput(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"custom_tool_call","call_id":"call_patch_like","name":"exec","input":"{\"cmd\":\"printf '--- a/a.go\\n+++ b/a.go\\n@@\\n-old\\n+new\\n'\"}"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 {
		t.Fatalf("events=%+v, want exactly the legacy tool call", evts)
	}
	if got := evts[0]; got.Type != "tool_call" || got.CallID != "call_patch_like" || got.Tool != "exec" {
		t.Fatalf("tool call=%+v", got)
	}
	for _, event := range evts {
		if event.Type == "agent_file_change" {
			t.Fatalf("exec input was incorrectly projected as a file change: %+v", event)
		}
	}
}

func TestCodex_CustomToolCallOutputArray(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_custom","output":[{"type":"input_text","text":"done"}]}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "tool_result" {
		t.Fatalf("expected 1 tool_result, got %+v", evts)
	}
	if evts[0].CallID != "call_custom" || evts[0].Output != "done" {
		t.Errorf("got CallID=%q Output=%q", evts[0].CallID, evts[0].Output)
	}
}

func TestCodex_TokenCount(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"token_count","last_token_usage":{"input_tokens":31119,"cached_input_tokens":24448,"output_tokens":5}}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Usage == nil {
		t.Fatalf("expected usage event, got %+v", evts)
	}
	if evts[0].Usage.InputTokens != 31119 || evts[0].Usage.CacheRead != 24448 {
		t.Errorf("got %+v", evts[0].Usage)
	}
}

func TestCodex_TokenCountInfoFormat(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":12535,"cached_input_tokens":4736,"output_tokens":56,"reasoning_output_tokens":47,"total_tokens":12591}}}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Usage == nil {
		t.Fatalf("expected usage event, got %+v", evts)
	}
	if evts[0].Usage.InputTokens != 12535 || evts[0].Usage.OutputTokens != 56 || evts[0].Usage.CacheRead != 4736 || evts[0].Usage.ReasoningTokens != 47 || evts[0].Usage.TotalTokens != 12591 {
		t.Errorf("got %+v", evts[0].Usage)
	}
}

func TestCodex_TaskCompleteKeepsTerminalSessionIdle(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"Hello"}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "session_status" {
		t.Fatalf("expected session_status, got %+v", evts)
	}
	if evts[0].Status != protocol.StatusIdle {
		t.Errorf("got status %q", evts[0].Status)
	}
}

func TestCodex_TaskStartedMarksTerminalSessionRunning(t *testing.T) {
	line := `{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-2","started_at":1785742847}}`
	evts := codexParse(t, line)
	if len(evts) != 1 || evts[0].Type != "session_status" {
		t.Fatalf("expected session_status, got %+v", evts)
	}
	if evts[0].Status != protocol.StatusRunning {
		t.Errorf("got status %q", evts[0].Status)
	}
}

// task_started/task_complete carry Codex's native opaque turn_id. The JSONL
// parser must preserve that anchor as a turn lifecycle and attribute the
// intervening persisted content to exactly that turn; otherwise Memory cannot
// materialize a work episode from native Codex history.
func TestCodexJSONLParser_StampsNativeTurnLifecycleAndContent(t *testing.T) {
	p := NewCodexJSONLParser()
	parse := func(line string) []protocol.DaemonEvent {
		t.Helper()
		events, err := p.Parse(line)
		if err != nil {
			t.Fatal(err)
		}
		return events
	}

	const sessionID = "codex-persisted-session"
	const sourceTurnID = "codex-native-turn-42"
	wantTurnID := turn.LogicalTurnID(AgentCodex, sessionID, "", "native", sourceTurnID)

	parse(`{"type":"session_meta","payload":{"id":"` + sessionID + `"}}`)
	modelChange := parse(`{"type":"turn_context","payload":{"model":"gpt-5.6"}}`)
	if len(modelChange) != 1 || modelChange[0].Type != "session_model_changed" ||
		modelChange[0].SessionID != sessionID || modelChange[0].Model != "gpt-5.6" {
		t.Fatalf("pre-turn model change = %+v, want session-stamped model event", modelChange)
	}
	started := parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"` + sourceTurnID + `"}}`)
	if len(started) != 2 || started[0].Type != protocol.EventTypeTurnStatus ||
		started[0].TurnStatus != protocol.TurnStateRunning || started[0].TurnID != wantTurnID ||
		started[0].SourceTurnID != sourceTurnID || started[0].TurnOrigin != protocol.TurnOriginNative ||
		started[0].TurnConfidence != protocol.TurnConfidenceNative ||
		started[1].Type != "session_status" || started[1].Status != protocol.StatusRunning {
		t.Fatalf("task_started events = %+v", started)
	}

	content := append(
		parse(`{"type":"event_msg","payload":{"type":"agent_message","message":"fixture output"}}`),
		parse(`{"type":"response_item","payload":{"type":"function_call","call_id":"call-42","name":"exec","arguments":"{}"}}`)...,
	)
	if len(content) != 2 || content[0].Type != "agent_text" || content[1].Type != "tool_call" {
		t.Fatalf("content events = %+v", content)
	}
	for _, event := range content {
		if event.SessionID != sessionID || event.TurnID != wantTurnID ||
			event.SourceTurnID != sourceTurnID || event.TurnOrigin != protocol.TurnOriginNative ||
			event.TurnConfidence != protocol.TurnConfidenceNative {
			t.Fatalf("content was not stamped with the native turn: %+v", event)
		}
	}

	completed := parse(`{"type":"event_msg","payload":{"type":"task_complete","turn_id":"` + sourceTurnID + `"}}`)
	if len(completed) != 2 || completed[0].Type != protocol.EventTypeTurnStatus ||
		completed[0].TurnStatus != protocol.TurnStateCompleted || completed[0].TurnID != wantTurnID ||
		completed[0].SourceTurnID != sourceTurnID || completed[1].Type != "session_status" ||
		completed[1].Status != protocol.StatusIdle {
		t.Fatalf("task_complete events = %+v", completed)
	}
}

func TestCodexJSONLParser_ProjectsUsageLimitFailure(t *testing.T) {
	parseRun := func() []protocol.DaemonEvent {
		p := NewCodexJSONLParser()
		parse := func(line string) []protocol.DaemonEvent {
			t.Helper()
			events, err := p.Parse(line)
			if err != nil {
				t.Fatal(err)
			}
			return events
		}
		parse(`{"type":"session_meta","payload":{"id":"codex-limit-session"}}`)
		parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"codex-limit-turn"}}`)
		return parse(`{"type":"event_msg","payload":{"type":"task_complete","turn_id":"codex-limit-turn","error":{"message":"You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.","codex_error_info":"usage_limit_exceeded","additionalDetails":"private diagnostic"}}}`)
	}

	first := parseRun()
	if len(first) != 3 || first[0].Type != protocol.EventTypeTurnStatus || first[0].TurnStatus != protocol.TurnStateFailed ||
		first[0].TurnReason != "task_complete_error" || first[1].Type != "error" || first[2].Status != protocol.StatusIdle {
		t.Fatalf("usage-limit completion = %+v", first)
	}
	wantTurnID := turn.LogicalTurnID(AgentCodex, "codex-limit-session", "", "native", "codex-limit-turn")
	errorEvent := first[1]
	if errorEvent.Code != CodexUsageLimitExceededCode || !strings.Contains(errorEvent.Error, "You've hit your usage limit") ||
		strings.Contains(errorEvent.Error, "private diagnostic") || errorEvent.Retryable == nil || *errorEvent.Retryable ||
		errorEvent.SessionID != "codex-limit-session" || errorEvent.TurnID != wantTurnID || errorEvent.SourceTurnID != "codex-limit-turn" ||
		errorEvent.TurnOrigin != protocol.TurnOriginNative || errorEvent.TurnConfidence != protocol.TurnConfidenceNative || errorEvent.EventID == "" {
		t.Fatalf("usage-limit error = %+v", errorEvent)
	}
	second := parseRun()
	if second[1].EventID != errorEvent.EventID {
		t.Fatalf("event id is not stable: %q != %q", second[1].EventID, errorEvent.EventID)
	}
}

func TestCodexJSONLParser_UnknownFailureStaysGeneric(t *testing.T) {
	p := NewCodexJSONLParser()
	parse := func(line string) []protocol.DaemonEvent {
		t.Helper()
		events, err := p.Parse(line)
		if err != nil {
			t.Fatal(err)
		}
		return events
	}
	parse(`{"type":"session_meta","payload":{"id":"codex-generic-session"}}`)
	parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"codex-generic-turn"}}`)
	events := parse(`{"type":"event_msg","payload":{"type":"task_complete","turn_id":"codex-generic-turn","error":{"message":"provider body must not cross boundary","codex_error_info":"other"}}}`)
	if len(events) != 3 || events[0].TurnStatus != protocol.TurnStateFailed || events[1].Code != CodexTurnFailedCode ||
		events[1].Error != CodexTurnFailedMessage || events[2].Status != protocol.StatusIdle {
		t.Fatalf("generic failure = %+v", events)
	}
}

func TestCodexJSONLParser_IdlessCompletionDoesNotPoisonFollowingTurn(t *testing.T) {
	p := NewCodexJSONLParser()
	parse := func(line string) []protocol.DaemonEvent {
		t.Helper()
		events, err := p.Parse(line)
		if err != nil {
			t.Fatal(err)
		}
		return events
	}

	const sessionID = "codex-idless-completion"
	parse(`{"type":"session_meta","payload":{"id":"` + sessionID + `"}}`)
	parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}`)
	completed := parse(`{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"done"}}`)
	firstTurnID := turn.LogicalTurnID(AgentCodex, sessionID, "", "native", "turn-1")
	if len(completed) != 2 || completed[0].Type != protocol.EventTypeTurnStatus ||
		completed[0].TurnStatus != protocol.TurnStateCompleted || completed[0].TurnID != firstTurnID {
		t.Fatalf("id-less completion did not close the active turn: %+v", completed)
	}

	started := parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-2"}}`)
	secondTurnID := turn.LogicalTurnID(AgentCodex, sessionID, "", "native", "turn-2")
	if len(started) != 2 || started[0].Type != protocol.EventTypeTurnStatus || started[0].TurnID != secondTurnID {
		t.Fatalf("following turn did not start independently: %+v", started)
	}
	content := parse(`{"type":"event_msg","payload":{"type":"agent_message","message":"second turn"}}`)
	if len(content) != 1 || content[0].TurnID != secondTurnID || content[0].SourceTurnID != "turn-2" {
		t.Fatalf("following content remained attached to the old turn: %+v", content)
	}
}

func TestCodex_UserMessageWithEnvironmentContextFiltered(t *testing.T) {
	// The <environment_context> wrapper codex injects is not real user input.
	line := `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"}]}}`
	evts := codexParse(t, line)
	if len(evts) != 0 {
		t.Fatalf("expected 0 events (filtered), got %+v", evts)
	}
}

func TestCodex_EmptyLine(t *testing.T) {
	evts, err := NewCodexJSONLParser().Parse("   ")
	if err != nil || len(evts) != 0 {
		t.Fatalf("expected no error / no events, got %v / %v", err, evts)
	}
}

func TestCodexLauncher_InteractiveArgs(t *testing.T) {
	args := CodexLauncher{}.BuildInteractiveArgs(protocol.SessionConfig{Cwd: "/tmp/x", Model: "o3"})
	// Expect --ask-for-approval never -C /tmp/x -m o3
	joined := joinArgs(args)
	for _, want := range []string{"--ask-for-approval", "never", "-C", "/tmp/x", "-m", "o3"} {
		if !contains(joined, want) {
			t.Errorf("expected %q in args %v", want, args)
		}
	}
}

func TestCodexLauncher_ResumeArgs(t *testing.T) {
	args := CodexLauncher{}.BuildResumeArgs("hello", "sid-123", protocol.SessionConfig{Permission: &protocol.PermissionConfig{Agent: AgentCodex, Preset: "custom", ApprovalPolicy: "never", SandboxMode: "workspace-write"}})
	joined := joinArgs(args)
	for _, want := range []string{"exec", "resume", "sid-123", "--json", "--skip-git-repo-check", "hello"} {
		if !contains(joined, want) {
			t.Errorf("expected %q in args %v", want, args)
		}
	}
	for _, want := range []string{`approval_policy="never"`, `sandbox_mode="workspace-write"`} {
		if !contains(joined, want) {
			t.Errorf("expected %q in args %v", want, args)
		}
	}
}

func TestCodex_ExtractTitle(t *testing.T) {
	s := CodexSessionStorage{}
	lines := []string{
		`{"type":"session_meta","payload":{"id":"x"}}`,
		`{"type":"event_msg","payload":{"type":"user_message","message":"fix the bug in main.go"}}`,
	}
	if got := s.ExtractTitle(lines); got != "fix the bug in main.go" {
		t.Errorf("got %q", got)
	}
}

func TestCodex_ExtractModel(t *testing.T) {
	s := CodexSessionStorage{}
	lines := []string{
		`{"type":"response_item","payload":{"type":"message","role":"assistant","model":"gpt-5.5","content":[{"type":"output_text","text":"Hi"}]}}`,
	}
	if got := s.ExtractModel(lines); got != "gpt-5.5" {
		t.Errorf("got %q", got)
	}
}

func TestCodexTurnContextEmitsEffort(t *testing.T) {
	events, err := NewCodexAdapter().ParseStreamLine(`{"type":"turn_context","payload":{"model":"gpt-5.4","effort":"high"}}`)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[0].Type != "session_model_changed" || events[0].Model != "gpt-5.4" || events[1].Type != "session_meta" || events[1].Effort != "high" {
		t.Fatalf("events = %+v, want model change followed by session_meta effort=high", events)
	}
}

func TestCodexExtractEffortUsesLatestNonEmptyTurnContext(t *testing.T) {
	lines := []string{
		`{"type":"turn_context","payload":{"effort":"low"}}`,
		`{"type":"turn_context","payload":{"effort":""}}`,
		`{"type":"turn_context","payload":{"effort":"xhigh"}}`,
	}
	if got := (CodexSessionStorage{}).ExtractEffort(lines); got != "xhigh" {
		t.Fatalf("ExtractEffort() = %q, want xhigh", got)
	}
}

func TestResolveJSONLPathForPTY_CodexFindsRealSessionIDByCwdAndStartTime(t *testing.T) {
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	cwd := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}

	startedAt := time.Now().Add(-2 * time.Second)
	realID := "019f455f-17b1-7372-814c-8011accab8f4"
	path := writeCodexRollout(t, codexHome, realID, cwd, "fix this", time.Now())

	gotPath, gotID, err := ResolveJSONLPathForPTY(AgentCodex, "pocketctl-temp-id", cwd, PTYResolveHints{
		StartedAt:     startedAt,
		InitialPrompt: "fix this",
	})
	if err != nil {
		t.Fatalf("ResolveJSONLPathForPTY returned error: %v", err)
	}
	if gotPath != path {
		t.Fatalf("path = %q, want %q", gotPath, path)
	}
	if gotID != realID {
		t.Fatalf("real session id = %q, want %q", gotID, realID)
	}
}

func TestResolveJSONLPathForPTY_CodexExcludesPreexistingRollouts(t *testing.T) {
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	cwd := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}

	startedAt := time.Now().Add(-2 * time.Second)
	oldID := "019f-old-terminal-session"
	newID := "019f-new-daemon-session"
	writeCodexRollout(t, codexHome, newID, cwd, "same prompt", time.Now())
	writeCodexRollout(t, codexHome, oldID, cwd, "same prompt", time.Now().Add(time.Second))

	_, gotID, err := ResolveJSONLPathForPTY(AgentCodex, "pocketctl-temp-id", cwd, PTYResolveHints{
		StartedAt:         startedAt,
		InitialPrompt:     "same prompt",
		ExcludeSessionIDs: map[string]struct{}{oldID: {}},
	})
	if err != nil {
		t.Fatalf("ResolveJSONLPathForPTY returned error: %v", err)
	}
	if gotID != newID {
		t.Fatalf("real session id = %q, want %q", gotID, newID)
	}
}

func TestResolveJSONLPathForPTY_CodexRequiresInitialPromptMatch(t *testing.T) {
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	cwd := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}

	startedAt := time.Now().Add(-2 * time.Second)
	targetID := "019f-target-session"
	distractorID := "019f-distractor-session"
	writeCodexRollout(t, codexHome, targetID, cwd, "fix target bug", time.Now())
	writeCodexRollout(t, codexHome, distractorID, cwd, "unrelated terminal message", time.Now().Add(time.Second))

	_, gotID, err := ResolveJSONLPathForPTY(AgentCodex, "pocketctl-temp-id", cwd, PTYResolveHints{
		StartedAt:     startedAt,
		InitialPrompt: "fix target bug",
	})
	if err != nil {
		t.Fatalf("ResolveJSONLPathForPTY returned error: %v", err)
	}
	if gotID != targetID {
		t.Fatalf("real session id = %q, want %q", gotID, targetID)
	}
}

func TestCodex_SetPendingCmdNoOp(t *testing.T) {
	// Should not panic / change behavior.
	p := NewCodexJSONLParser()
	p.SetPendingCmd("/anything")
	// Still parses fine.
	if evts, _ := p.Parse(`{"type":"event_msg","payload":{"type":"agent_message","message":"x"}}`); len(evts) != 1 {
		t.Errorf("expected parse to still work, got %d events", len(evts))
	}
}

func TestCodex_CapabilitiesAllFalse(t *testing.T) {
	c := Capabilities("codex")
	if c.SupportsPermissionCycle || c.SupportsEffort || c.SupportsApprovalHook || c.SlashCommandsFromInit {
		t.Errorf("codex should have no claude-specific capabilities, got %+v", c)
	}
}

// --- helpers ---

func joinArgs(args []string) string { return " " + joinStr(args, " ") + " " }

func joinStr(parts []string, sep string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += sep
		}
		out += p
	}
	return out
}

func contains(s, sub string) bool {
	return indexOf(s, sub) >= 0
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

// Ensure unused imports don't cause failures if helpers evolve.
var _ = json.Unmarshal

func writeCodexRollout(t *testing.T, codexHome, sessionID, cwd, userMessage string, mtime time.Time) string {
	t.Helper()
	path := filepath.Join(codexHome, "sessions", "2026", "07", "09", "rollout-2026-07-09T13-34-47-"+sessionID+".jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	lines := `{"type":"session_meta","payload":{"id":"` + sessionID + `","cwd":"` + cwd + `","cli_version":"0.143.0"}}` + "\n" +
		`{"type":"event_msg","payload":{"type":"user_message","message":"` + userMessage + `"}}` + "\n"
	if err := os.WriteFile(path, []byte(lines), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAdditionalCodexHomesParsesEnv(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, "primary"))
	t.Setenv("POCKETCTL_CODEX_HOMES",
		filepath.Join(home, "primary")+":"+
			filepath.Join(home, "b")+"::"+
			filepath.Join(home, "a"))

	homes := AdditionalCodexHomes()
	want := []string{filepath.Join(home, "b"), filepath.Join(home, "a")}
	if !reflect.DeepEqual(homes, want) {
		t.Fatalf("AdditionalCodexHomes() = %v, want %v", homes, want)
	}
}

func TestAdditionalCodexHomesExpandsTilde(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, "primary"))
	t.Setenv("POCKETCTL_CODEX_HOMES", "~/codex-a")

	homes := AdditionalCodexHomes()
	want := []string{filepath.Join(home, "codex-a")}
	if !reflect.DeepEqual(homes, want) {
		t.Fatalf("AdditionalCodexHomes() = %v, want %v", homes, want)
	}
}

func TestCodexSessionsDirsMergesPrimaryAndAdditional(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, "primary"))
	t.Setenv("POCKETCTL_CODEX_HOMES", filepath.Join(home, "b"))

	dirs := CodexSessionsDirs()
	want := []string{
		filepath.Join(home, "primary", "sessions"),
		filepath.Join(home, "b", "sessions"),
	}
	if !reflect.DeepEqual(dirs, want) {
		t.Fatalf("CodexSessionsDirs() = %v, want %v", dirs, want)
	}
}

func TestCodexSessionsDirsPrimaryOnlyWithoutEnv(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, "only"))

	dirs := CodexSessionsDirs()
	want := []string{filepath.Join(home, "only", "sessions")}
	if !reflect.DeepEqual(dirs, want) {
		t.Fatalf("CodexSessionsDirs() = %v, want %v", dirs, want)
	}
}

func TestCodexSessionStorageResolvesAcrossAdditionalHomes(t *testing.T) {
	primaryHome := t.TempDir()
	extraHome := t.TempDir()
	t.Setenv("HOME", primaryHome)
	t.Setenv("CODEX_HOME", filepath.Join(primaryHome, "codex"))
	t.Setenv("POCKETCTL_CODEX_HOMES", extraHome)

	dayDir := filepath.Join(extraHome, "sessions", "2026", "09", "14")
	if err := os.MkdirAll(dayDir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dayDir, "rollout-2026-09-14T10-00-00-e0f1a2b3c4d5.jsonl")
	if err := os.WriteFile(path, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	storage := CodexSessionStorage{}
	got, err := storage.ResolveJSONLPath("e0f1a2b3c4d5", "/repo")
	if err != nil {
		t.Fatalf("ResolveJSONLPath across additional homes: %v", err)
	}
	if got != path {
		t.Fatalf("ResolveJSONLPath() = %q, want %q", got, path)
	}
}

func TestCodexRolloutSessionIDsForCwdSpansAdditionalHomes(t *testing.T) {
	primaryHome := t.TempDir()
	extraHome := t.TempDir()
	primaryCodex := filepath.Join(primaryHome, "codex")
	t.Setenv("HOME", primaryHome)
	t.Setenv("CODEX_HOME", primaryCodex)
	t.Setenv("POCKETCTL_CODEX_HOMES", extraHome)

	write := func(root, id string) {
		dayDir := filepath.Join(root, "sessions", "2026", "09", "14")
		if err := os.MkdirAll(dayDir, 0o755); err != nil {
			t.Fatal(err)
		}
		content := fmt.Sprintf(`{"type":"session_meta","payload":{"id":%q,"cwd":"/repo","thread_source":"user"}}`+"\n", id)
		if err := os.WriteFile(filepath.Join(dayDir, "rollout-2026-09-14T10-00-00-"+id+".jsonl"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(primaryCodex, "aaaa1111")
	write(extraHome, "bbbb2222")

	ids := CodexRolloutSessionIDsForCwd("/repo")
	if _, ok := ids["aaaa1111"]; !ok {
		t.Fatalf("primary home session missing from ids: %v", ids)
	}
	if _, ok := ids["bbbb2222"]; !ok {
		t.Fatalf("additional home session missing from ids: %v", ids)
	}
}

func TestCodexSessionsDirsWorksWithoutPrimaryHome(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("relies on unix HOME semantics")
	}
	extra := t.TempDir()
	t.Setenv("HOME", "")
	t.Setenv("CODEX_HOME", "")
	t.Setenv("POCKETCTL_CODEX_HOMES", extra)

	dirs := CodexSessionsDirs()
	want := []string{filepath.Join(extra, "sessions")}
	if !reflect.DeepEqual(dirs, want) {
		t.Fatalf("CodexSessionsDirs() without primary = %v, want %v", dirs, want)
	}
}

func TestAdditionalCodexHomesTildeBoundaries(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("POCKETCTL_CODEX_HOMES", "~:~/a:~literal")

	homes := AdditionalCodexHomes()
	want := []string{home, filepath.Join(home, "a"), "~literal"}
	if !reflect.DeepEqual(homes, want) {
		t.Fatalf("AdditionalCodexHomes() = %v, want %v", homes, want)
	}
}

func TestResolveJSONLPathReportsMissingSessionsRoots(t *testing.T) {
	t.Setenv("CODEX_HOME", filepath.Join(t.TempDir(), "none"))
	t.Setenv("POCKETCTL_CODEX_HOMES", "")

	_, err := CodexSessionStorage{}.ResolveJSONLPath("sess", "/repo")
	if err == nil || !strings.Contains(err.Error(), "codex sessions dirs") {
		t.Fatalf("want missing-roots diagnostic, got %v", err)
	}
}

func TestResolveJSONLPathPrefersPrimaryHomeOverNewerCopy(t *testing.T) {
	primaryHome := t.TempDir()
	extraHome := t.TempDir()
	primaryCodex := filepath.Join(primaryHome, "codex")
	t.Setenv("HOME", primaryHome)
	t.Setenv("CODEX_HOME", primaryCodex)
	t.Setenv("POCKETCTL_CODEX_HOMES", extraHome)

	now := time.Now()
	write := func(root string, mtime time.Time) string {
		dayDir := filepath.Join(root, "sessions", now.Format("2006"), now.Format("01"), now.Format("02"))
		if err := os.MkdirAll(dayDir, 0o755); err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dayDir, "rollout-2026-09-14T10-00-00-e0f1a2b3c4d5.jsonl")
		if err := os.WriteFile(p, []byte("{}\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mtime, mtime); err != nil {
			t.Fatal(err)
		}
		return p
	}
	primaryPath := write(primaryCodex, now.Add(-time.Hour))
	write(extraHome, now) // newer copy of the same session id in an additional home

	got, err := CodexSessionStorage{}.ResolveJSONLPath("e0f1a2b3c4d5", "/repo")
	if err != nil {
		t.Fatal(err)
	}
	if got != primaryPath {
		t.Fatalf("ResolveJSONLPath() = %q, want primary-home path %q", got, primaryPath)
	}
}

func TestCodexTerminalTurnAbortedKeepsCLIIdle(t *testing.T) {
	parser := NewCodexJSONLParser()
	parser.SetSessionID("session")
	parse := func(line string) []protocol.DaemonEvent {
		events, err := parser.Parse(line)
		if err != nil {
			t.Fatal(err)
		}
		return events
	}
	parse(`{"type":"event_msg","payload":{"type":"task_started","turn_id":"active"}}`)
	if got := parse(`{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"earlier"}}`); len(got) != 0 {
		t.Fatalf("stale abort: %+v", got)
	}
	got := parse(`{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"active"}}`)
	if len(got) != 2 || got[0].TurnStatus != protocol.TurnStateInterrupted || got[1].Status != protocol.StatusIdle {
		t.Fatalf("abort: %+v", got)
	}
}

func TestCodexForkMetadataIsIndependent(t *testing.T) {
	for _, tc := range []struct{ id, source, want string }{{"original", "cli", "original"}, {"child", "cli", ""}, {"original", "subagent", ""}} {
		line := fmt.Sprintf(`{"type":"session_meta","payload":{"id":"child","thread_source":%q,"forked_from_id":%q}}`, tc.source, tc.id)
		m, ok := readCodexMetadata(strings.NewReader(line))
		if !ok || m.ForkedFromID != tc.want || m.ParentThreadID != "" || m.RootSessionID != "" || m.IsSubagent {
			t.Fatalf("fork incorrectly classified: %+v", m)
		}
	}
}

package session

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func codexNotification(method, params string) codexapp.Inbound {
	return codexapp.Inbound{Method: method, Params: json.RawMessage(params)}
}

func TestCodexProjectionNativeName(t *testing.T) {
	p := newCodexProjection(7)
	events := p.Project(codexNotification("thread/name/updated", `{"threadId":"sid","threadName":" native title "}`))
	if len(events) != 1 || events[0].Title != "native title" || events[0].TitleSource != "codex" || events[0].SessionID != "sid" || events[0].TitleUpdatedAt == "" {
		t.Fatalf("native name: %+v", events)
	}
	if events := p.Project(codexNotification("thread/name/updated", `{"threadId":"sid","threadName":null}`)); len(events) != 0 {
		t.Fatal("cleared native name must not erase a saved title")
	}
}

func TestCodexProjectionThreadAndTurnLifecycle(t *testing.T) {
	p := newCodexProjection(7)

	events := p.Project(codexNotification("thread/started", `{
		"thread":{"id":"thr_1","cwd":"/repo","name":"Managed task","status":{"type":"idle"}}
	}`))
	if len(events) != 1 {
		t.Fatalf("thread events=%+v", events)
	}
	if got := events[0]; got.Type != "session_discovered" || got.SessionID != "thr_1" || got.Cwd != "/repo" || got.Title != "Managed task" || got.Agent != "codex" || got.ControlMode != protocol.ControlManaged || got.Status != protocol.StatusIdle {
		t.Fatalf("thread event=%+v", got)
	}
	if !sameStrings(events[0].Capabilities, []string{"message_acceptance_receipt"}) {
		t.Fatalf("managed Codex capabilities=%v", events[0].Capabilities)
	}

	events = p.Project(codexNotification("turn/started", `{
		"threadId":"thr_1","turn":{"id":"turn_1","status":"inProgress","items":[]}
	}`))
	if len(events) != 2 || events[0].Type != protocol.EventTypeTurnStatus || events[0].TurnStatus != protocol.TurnStateRunning ||
		events[0].SourceTurnID != "turn_1" || events[0].TurnID != logicalCodexTurnID("thr_1", "turn_1") ||
		events[1].Type != "session_status" || events[1].SessionID != "thr_1" || events[1].Status != protocol.StatusRunning {
		t.Fatalf("turn started=%+v", events)
	}

	events = p.Project(codexNotification("turn/completed", `{
		"threadId":"thr_1","turn":{"id":"turn_1","status":"completed","items":[]}
	}`))
	if len(events) != 2 || events[0].Type != protocol.EventTypeTurnStatus || events[0].TurnStatus != protocol.TurnStateCompleted ||
		events[1].Type != "session_status" || events[1].SessionID != "thr_1" || events[1].Status != protocol.StatusIdle {
		t.Fatalf("turn completed=%+v", events)
	}
	if duplicate := p.Project(codexNotification("turn/completed", `{
		"threadId":"thr_1","turn":{"id":"turn_1","status":"completed","items":[]}
	}`)); len(duplicate) != 0 {
		t.Fatalf("duplicate completion=%+v", duplicate)
	}
	late := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":124,
		"item":{"id":"late_1","type":"agentMessage","text":"late"}
	}`))
	if len(late) != 1 || late[0].Type != "agent_text" {
		t.Fatalf("late completed item re-opened turn=%+v", late)
	}
}

func TestCodexProjectionTurnCompletionKeepsThreadWritable(t *testing.T) {
	turnStatus := func(threadID, native, state string) protocol.DaemonEvent {
		return protocol.DaemonEvent{Type: protocol.EventTypeTurnStatus, SessionID: threadID, TurnStatus: state}
	}
	tests := []struct {
		native string
		want   []protocol.DaemonEvent
	}{
		{native: "completed", want: []protocol.DaemonEvent{
			turnStatus("thr_completed", "turn_completed", protocol.TurnStateCompleted),
			{Type: "session_status", SessionID: "thr_completed", Status: protocol.StatusIdle}}},
		{native: "interrupted", want: []protocol.DaemonEvent{
			turnStatus("thr_interrupted", "turn_interrupted", protocol.TurnStateInterrupted),
			{Type: "session_status", SessionID: "thr_interrupted", Status: protocol.StatusIdle}}},
		{native: "failed", want: []protocol.DaemonEvent{
			turnStatus("thr_failed", "turn_failed", protocol.TurnStateFailed),
			{Type: "error", SessionID: "thr_failed", Error: "Codex turn failed"},
			{Type: "session_status", SessionID: "thr_failed", Status: protocol.StatusIdle}}},
		{native: "inProgress", want: []protocol.DaemonEvent{
			turnStatus("thr_inProgress", "turn_inProgress", protocol.TurnStateRunning),
			{Type: "session_status", SessionID: "thr_inProgress", Status: protocol.StatusRunning}}},
	}

	for i, tt := range tests {
		t.Run(tt.native, func(t *testing.T) {
			p := newCodexProjection(uint64(i + 1))
			threadID := "thr_" + tt.native
			turnID := "turn_" + tt.native
			events := p.Project(codexNotification("turn/completed", `{"threadId":"`+threadID+`","turn":{"id":"`+turnID+`","status":"`+tt.native+`","items":[]}}`))

			if len(events) != len(tt.want) {
				t.Fatalf("events=%+v, want exactly %d events", events, len(tt.want))
			}
			for j, event := range events {
				want := tt.want[j]
				if event.Type != want.Type || event.SessionID != want.SessionID || event.Status != want.Status || event.Error != want.Error {
					t.Fatalf("event %d=%+v, want type=%q session=%q status=%q error=%q", j, event, want.Type, want.SessionID, want.Status, want.Error)
				}
			}

			if tt.native == "failed" {
				duplicate := p.Project(codexNotification("turn/completed", `{"threadId":"thr_failed","turn":{"id":"turn_failed","status":"failed","items":[]}}`))
				if len(duplicate) != 0 {
					t.Fatalf("duplicate failed completion=%+v", duplicate)
				}
			}
		})
	}
}

func TestCodexProjectionFailedTurnUsesNativeUsageLimitError(t *testing.T) {
	const completion = `{
		"threadId":"thr_limit",
		"turn":{"id":"turn_limit","status":"failed","items":[],"error":{
			"message":"You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage or try again later.",
			"codexErrorInfo":"usageLimitExceeded",
			"additionalDetails":"private provider diagnostic"
		}}
	}`
	var firstID string
	for generation := uint64(1); generation <= 2; generation++ {
		p := newCodexProjection(generation)
		events := p.Project(codexNotification("turn/completed", completion))
		if len(events) != 3 || events[0].TurnStatus != protocol.TurnStateFailed || events[1].Type != "error" || events[2].Status != protocol.StatusIdle {
			t.Fatalf("generation %d events=%+v", generation, events)
		}
		errorEvent := events[1]
		if errorEvent.Code != adapter.CodexUsageLimitExceededCode || !strings.Contains(errorEvent.Error, "You've hit your usage limit") ||
			strings.Contains(errorEvent.Error, "private provider diagnostic") {
			t.Fatalf("generation %d error=%+v", generation, errorEvent)
		}
		if errorEvent.Retryable == nil || *errorEvent.Retryable || errorEvent.EventID == "" ||
			errorEvent.TurnID != logicalCodexTurnID("thr_limit", "turn_limit") || errorEvent.SourceTurnID != "turn_limit" ||
			errorEvent.TurnOrigin != protocol.TurnOriginNative || errorEvent.TurnConfidence != protocol.TurnConfidenceNative {
			t.Fatalf("generation %d identity=%+v", generation, errorEvent)
		}
		if firstID == "" {
			firstID = errorEvent.EventID
		} else if errorEvent.EventID != firstID {
			t.Fatalf("event id changed across generations: %q != %q", errorEvent.EventID, firstID)
		}
	}
}

func TestCodexProjectionCachesOnlyTerminalNativeErrors(t *testing.T) {
	start := codexNotification("turn/started", `{"threadId":"thr_1","turn":{"id":"turn_1","status":"inProgress","items":[]}}`)
	completion := codexNotification("turn/completed", `{"threadId":"thr_1","turn":{"id":"turn_1","status":"failed","items":[]}}`)
	usageError := `{"threadId":"thr_1","turnId":"turn_1","willRetry":%s,"error":{"message":"You've hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}`

	t.Run("non-retry error is used when completion omits details", func(t *testing.T) {
		p := newCodexProjection(1)
		p.Project(start)
		if events := p.Project(codexNotification("error", fmt.Sprintf(usageError, "false"))); len(events) != 0 {
			t.Fatalf("error notification emitted early: %+v", events)
		}
		events := p.Project(completion)
		if len(events) != 3 || events[1].Code != adapter.CodexUsageLimitExceededCode || events[1].Error != "You've hit your usage limit." {
			t.Fatalf("completion did not use cached error: %+v", events)
		}
	})

	t.Run("retrying error never becomes terminal detail", func(t *testing.T) {
		p := newCodexProjection(2)
		p.Project(start)
		p.Project(codexNotification("error", fmt.Sprintf(usageError, "true")))
		events := p.Project(completion)
		if len(events) != 3 || events[1].Code != adapter.CodexTurnFailedCode || events[1].Error != adapter.CodexTurnFailedMessage {
			t.Fatalf("retrying error leaked into terminal event: %+v", events)
		}
	})

	t.Run("stale error is ignored", func(t *testing.T) {
		p := newCodexProjection(3)
		p.Project(start)
		p.Project(codexNotification("error", `{"threadId":"thr_1","turnId":"old_turn","willRetry":false,"error":{"message":"You've hit your usage limit.","codexErrorInfo":"usageLimitExceeded"}}`))
		events := p.Project(completion)
		if len(events) != 3 || events[1].Code != adapter.CodexTurnFailedCode {
			t.Fatalf("stale error bound to active turn: %+v", events)
		}
	})
}

func TestCodexManagedPlanTextIsNotProjectedAsStructuredAgentPlan(t *testing.T) {
	p := newCodexProjection(11)

	events := p.Project(codexNotification("item/plan/delta", `{
		"threadId":"thr_1","turnId":"turn_1","itemId":"plan_1","delta":"1. Inspect\n2. Implement"
	}`))
	events = append(events, p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1",
		"item":{"id":"plan_1","type":"plan","text":"1. Inspect\n2. Implement"}
	}`))...)

	if len(events) == 0 {
		t.Fatal("managed plan text was unexpectedly discarded")
	}
	for _, event := range events {
		if event.Type == "agent_plan" {
			t.Fatalf("managed plan text must not be inferred as agent_plan: %+v", event)
		}
	}
}

func TestCodexProjectionHistoricalAndLiveFailedTurnProvenance(t *testing.T) {
	n := codexNotification("turn/completed", `{"threadId":"thr_1","turn":{"id":"turn_failed","status":"failed","items":[]}}`)
	tests := []struct {
		name            string
		historicalFirst bool
	}{
		{name: "historical_then_live", historicalFirst: true},
		{name: "live_then_historical", historicalFirst: false},
	}
	for generation, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := newCodexProjection(uint64(generation + 1))
			var historical, live []protocol.DaemonEvent
			if tt.historicalFirst {
				historical = p.ProjectHistorical(n)
				live = p.Project(n)
			} else {
				live = p.Project(n)
				historical = p.ProjectHistorical(n)
			}
			if len(historical) != 0 {
				t.Fatalf("historical failure emitted lifecycle=%+v", historical)
			}
			if len(live) != 3 || live[0].Type != protocol.EventTypeTurnStatus || live[0].TurnStatus != protocol.TurnStateFailed ||
				live[1].Type != "error" || live[2].Status != protocol.StatusIdle {
				t.Fatalf("live failure=%+v, want turn_status then error then idle", live)
			}
			if duplicate := p.Project(n); len(duplicate) != 0 {
				t.Fatalf("duplicate live failure=%+v", duplicate)
			}
		})
	}
}

func TestCodexProjectionMarksHistoricalAndResumedEventsAsResync(t *testing.T) {
	p := newCodexProjection(7)
	historical := p.ProjectHistorical(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1",
		"item":{"id":"item_1","type":"agentMessage","text":"old answer"}
	}`))
	if len(historical) != 1 || historical[0].Type != "agent_text" || !historical[0].Resync {
		t.Fatalf("historical=%+v, want one resync agent_text", historical)
	}

	resumed, _ := p.ProjectResumedThread(json.RawMessage(`{
		"id":"thr_2","cwd":"/repo","status":{"type":"idle"}
	}`), "thr_2", 0, "")
	if len(resumed) != 1 || resumed[0].Type != "session_discovered" || !resumed[0].Resync {
		t.Fatalf("resumed=%+v, want resync session_discovered", resumed)
	}
}

func TestCodexProjectionIdleAndTurnCompletionOrderAlwaysSettlesIdle(t *testing.T) {
	orders := [][]codexapp.Inbound{
		{
			codexNotification("thread/status/changed", `{"threadId":"thr_1","status":{"type":"idle"}}`),
			codexNotification("turn/completed", `{"threadId":"thr_1","turn":{"id":"turn_1","status":"completed"}}`),
		},
		{
			codexNotification("turn/completed", `{"threadId":"thr_1","turn":{"id":"turn_1","status":"completed"}}`),
			codexNotification("thread/status/changed", `{"threadId":"thr_1","status":{"type":"idle"}}`),
		},
	}

	for i, order := range orders {
		t.Run(fmt.Sprintf("order_%d", i+1), func(t *testing.T) {
			p := newCodexProjection(uint64(i + 1))
			var projected []protocol.DaemonEvent
			for _, notification := range order {
				projected = append(projected, p.Project(notification)...)
			}

			var lastStatus protocol.DaemonEvent
			for _, event := range projected {
				if event.Type == "session_status" {
					lastStatus = event
				}
			}
			if lastStatus.Type != "session_status" || lastStatus.SessionID != "thr_1" || lastStatus.Status != protocol.StatusIdle {
				t.Fatalf("projected=%+v, last status=%+v, want idle", projected, lastStatus)
			}
		})
	}
}

func TestCodexProjectionAgentDeltaAndAuthoritativeCompletion(t *testing.T) {
	p := newCodexProjection(3)

	first := p.Project(codexNotification("item/agentMessage/delta", `{
		"threadId":"thr_1","turnId":"turn_1","itemId":"item_1","delta":"Hel"
	}`))
	if len(first) != 3 || first[0].Type != protocol.EventTypeTurnStatus || first[0].TurnStatus != protocol.TurnStateRunning || first[1].Status != protocol.StatusRunning {
		t.Fatalf("late subscription synthesis=%+v", first)
	}
	assertCodexTextEvent(t, first[2], "Hel", "Hel", 1, false)
	streamID := first[2].StreamID
	if streamID == "" {
		t.Fatal("agent delta did not declare a stable stream")
	}

	second := p.Project(codexNotification("item/agentMessage/delta", `{
		"threadId":"thr_1","turnId":"turn_1","itemId":"item_1","delta":"lo"
	}`))
	if len(second) != 1 {
		t.Fatalf("second delta=%+v", second)
	}
	assertCodexTextEvent(t, second[0], "lo", "Hello", 2, false)
	if second[0].StreamID != streamID {
		t.Fatalf("second delta stream=%q want %q", second[0].StreamID, streamID)
	}

	completed := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":123,
		"item":{"id":"item_1","type":"agentMessage","text":"Hello","phase":"final_answer"}
	}`))
	if len(completed) != 1 {
		t.Fatalf("completed=%+v", completed)
	}
	assertCodexTextEvent(t, completed[0], "Hello", "Hello", 3, true)
	if completed[0].MessagePhase != "final_answer" || completed[0].StreamID != streamID || completed[0].TotalBytes != len("Hello") ||
		completed[0].ContentHash == "" {
		t.Fatalf("agent completion did not converge the stream: %+v", completed[0])
	}
	if duplicate := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":123,
		"item":{"id":"item_1","type":"agentMessage","text":"Hello","phase":"final_answer"}
	}`)); len(duplicate) != 0 {
		t.Fatalf("duplicate item completion=%+v", duplicate)
	}
}

func TestCodexProjectionUserCommandFileAndUsage(t *testing.T) {
	t.Setenv("POCKETCTL_CODEX_EDITED_FILES", "1")
	p := newCodexProjection(1)

	user := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":1,
		"item":{"id":"user_1","type":"userMessage","content":[{"type":"text","text":"fix it"},{"type":"localImage","path":"/tmp/a.png"}]}
	}`))
	if len(user) != 3 || user[0].Type != protocol.EventTypeTurnStatus || user[2].Type != "user_text" || user[2].Text != "fix it" || user[2].PartID != "user_1" {
		t.Fatalf("user=%+v", user)
	}

	started := p.Project(codexNotification("item/started", `{
		"threadId":"thr_1","turnId":"turn_1","startedAtMs":2,
		"item":{"id":"cmd_1","type":"commandExecution","command":"go test ./...","cwd":"/repo","status":"inProgress","commandActions":[]}
	}`))
	if len(started) != 1 || started[0].Type != "tool_call" || started[0].CallID != "cmd_1" || started[0].Tool != "commandExecution" || started[0].Status != "inProgress" {
		t.Fatalf("command start=%+v", started)
	}
	var input map[string]any
	if err := json.Unmarshal(started[0].Input, &input); err != nil || input["command"] != "go test ./..." || input["cwd"] != "/repo" {
		t.Fatalf("command input=%s err=%v", started[0].Input, err)
	}

	output := p.Project(codexNotification("item/commandExecution/outputDelta", `{
		"threadId":"thr_1","turnId":"turn_1","itemId":"cmd_1","delta":"ok\n"
	}`))
	if len(output) != 1 || output[0].Type != "tool_result" || output[0].CallID != "cmd_1" ||
		output[0].Output != "ok\n" || !output[0].Streaming || output[0].StreamID == "" {
		t.Fatalf("command output=%+v", output)
	}
	commandStreamID := output[0].StreamID

	commandDone := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":3,
		"item":{"id":"cmd_1","type":"commandExecution","command":"go test ./...","cwd":"/repo","status":"completed","commandActions":[],"aggregatedOutput":"ok\n","exitCode":0}
	}`))
	if len(commandDone) != 1 || commandDone[0].Type != "tool_result" ||
		commandDone[0].Output != "ok\n" || commandDone[0].Status != "completed" ||
		!commandDone[0].Streaming || !commandDone[0].Final ||
		commandDone[0].StreamID != commandStreamID || output[0].PartID != "cmd_1" || commandDone[0].PartID != output[0].PartID ||
		commandDone[0].TotalBytes != len("ok\n") || commandDone[0].ContentHash == "" {
		t.Fatalf("command completed=%+v", commandDone)
	}

	file := p.Project(codexNotification("item/completed", `{
		"threadId":"thr_1","turnId":"turn_1","completedAtMs":4,
		"item":{"id":"patch_1","type":"fileChange","status":"completed","changes":[{"path":"a.go","kind":"update","diff":"@@"}]}
	}`))
	if len(file) != 2 {
		t.Fatalf("file=%+v", file)
	}
	legacy := file[0]
	if legacy.Type != "tool_result" || legacy.Tool != "fileChange" ||
		legacy.CallID != "patch_1" || legacy.PartID != "patch_1" ||
		legacy.Output != "@@" || legacy.Status != "completed" ||
		!reflect.DeepEqual(legacy.Files, []string{"a.go"}) {
		t.Fatalf("legacy fileChange changed: %+v", legacy)
	}
	wantLegacyID := p.key("file", "thr_1", "turn_1", "patch_1", "completed", digest([]byte("@@")))
	if legacy.EventID != wantLegacyID {
		t.Fatalf("legacy event id=%q, want %q", legacy.EventID, wantLegacyID)
	}

	usage := p.Project(codexNotification("thread/tokenUsage/updated", `{
		"threadId":"thr_1","turnId":"turn_1","tokenUsage":{"last":{"inputTokens":10,"cachedInputTokens":4,"outputTokens":3,"reasoningOutputTokens":2,"totalTokens":13},"total":{"inputTokens":10,"cachedInputTokens":4,"outputTokens":3,"reasoningOutputTokens":2,"totalTokens":13}}
	}`))
	if len(usage) != 1 || usage[0].Type != "agent_text" || usage[0].Usage == nil || usage[0].Usage.InputTokens != 10 || usage[0].Usage.OutputTokens != 3 || usage[0].Usage.CacheRead != 4 || usage[0].Usage.ReasoningTokens != 2 || usage[0].Usage.TotalTokens != 13 {
		t.Fatalf("usage=%+v", usage)
	}
	if meta := usage[0].UsageMeta; meta == nil || meta.InputSemantics != "includes_cache" || meta.SourceUsageID != "" || meta.RequestID != "" {
		t.Fatalf("unexpected managed source metadata: %+v", meta)
	}
}

func TestCodexProjectionThreadStatusAndGenerationIsolation(t *testing.T) {
	p1 := newCodexProjection(1)
	p2 := newCodexProjection(2)
	n := codexNotification("thread/status/changed", `{"threadId":"thr_1","status":{"type":"active","activeFlags":[]}}`)
	for name, events := range map[string][]protocol.DaemonEvent{"generation one": p1.Project(n), "generation two": p2.Project(n)} {
		if len(events) != 1 || events[0].Status != protocol.StatusRunning {
			t.Fatalf("%s=%+v", name, events)
		}
	}
	if duplicate := p1.Project(n); len(duplicate) != 0 {
		t.Fatalf("same-generation duplicate=%+v", duplicate)
	}
	idle := codexNotification("thread/status/changed", `{"threadId":"thr_1","status":{"type":"idle"}}`)
	if events := p1.Project(idle); len(events) != 1 || events[0].Status != protocol.StatusIdle {
		t.Fatalf("idle transition=%+v", events)
	}
	if events := p1.Project(n); len(events) != 1 || events[0].Status != protocol.StatusRunning {
		t.Fatalf("second active transition=%+v", events)
	}
}

func assertCodexTextEvent(
	t *testing.T,
	got protocol.DaemonEvent,
	text, snapshot string,
	revision int,
	final bool,
) {
	t.Helper()
	if got.Type != "agent_text" || got.SessionID != "thr_1" || got.PartID != "item_1" ||
		got.Text != text || got.Snapshot != snapshot || got.Revision != revision ||
		!got.Streaming || got.Final != final || got.EventID == "" || got.StreamID == "" {
		t.Fatalf("text event=%+v", got)
	}
}

func TestPersonalUsageCodexNativeMCPIdentity(t *testing.T) {
	p := newCodexProjection(1)
	var found bool
	for _, method := range []string{"item/started", "item/completed"} {
		events := p.Project(codexNotification(method, `{"threadId":"fixture-thread","turnId":"fixture-turn","item":{"id":"native-mcp-call","type":"mcpToolCall","server":"server-a","tool":"read","status":"completed","result":{}}}`))
		for _, event := range events {
			if event.CallMeta != nil {
				found = true
				if event.CallMeta.InvocationID != "native-mcp-call" || event.CallMeta.ToolKind != "mcp" || event.CallMeta.MCPServer != "server-a" || event.CallMeta.ToolName != "read" {
					t.Fatalf("%+v", event.CallMeta)
				}
			}
		}
	}
	if !found {
		t.Fatal("native MCP metadata missing")
	}
}

func TestCodexForkDiscoverySurvivesResync(t *testing.T) {
	out := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(out)
	c := newVerifiedTestCodexCoordinator(sm)
	c.codexHomeID = "home"
	c.publishProjected(newCodexProjection(2).Project(codexNotification("thread/started", `{"thread":{"id":"child","forkedFromId":"original","cwd":"/repo","status":{"type":"idle"}}}`)))
	check := func() {
		t.Helper()
		e := nextCodexEvent(t, out, "session_discovered")
		if e.SessionID != "child" || e.ForkedFromID != "original" || e.ParentSessionID != "" || e.RootSessionID != "" {
			t.Fatalf("bad discovery: %+v", e)
		}
	}
	check()
	sm.ResyncSessions()
	check()
	if rows := sm.ListSessions(); len(rows) != 1 || rows[0].ForkedFromID != "original" || sm.CodexForkOrigin("codex", "other", "child") != "" {
		t.Fatalf("fork scope: %+v", rows)
	}
}

func TestPilotManagedLastUsage(t *testing.T) {
	t.Setenv("POCKETCTL_PILOT_RUNTIME", "isolated")
	sample := func(gen uint64, raw string) *protocol.UsageMetadata {
		return newCodexProjection(gen).Project(codexNotification("thread/tokenUsage/updated", raw))[0].UsageMeta
	}
	const raw = `{"threadId":"s","turnId":"t","tokenUsage":{"last":{"inputTokens":20,"cachedInputTokens":3,"outputTokens":4,"totalTokens":24},"total":{"totalTokens":70}}}`
	for _, missing := range []string{
		strings.Replace(raw, `"cachedInputTokens":3,`, "", 1),
		strings.Replace(raw, `"cachedInputTokens":3`, `"cachedInputTokens":null`, 1),
		`{"threadId":"s","turnId":"t","tokenUsage":{"last":{"outputTokens":20,"cachedInputTokens":0,"totalTokens":20},"total":{"totalTokens":20}}}`,
		`{"threadId":"s","turnId":"t","tokenUsage":{"last":{"inputTokens":20,"cachedInputTokens":0,"totalTokens":20},"total":{"totalTokens":20}}}`,
	} {
		if sample(1, missing).SourceUsageID != "" {
			t.Fatal("absent counter attributed as zero")
		}
	}
	first := sample(1, raw)
	if first.Mode != "delta" || first.SourceUsageID == "" || first.RequestID != "" || sample(2, raw).SourceUsageID != first.SourceUsageID {
		t.Fatal(first)
	}
	if sample(1, strings.Replace(raw, "70", "94", 1)).SourceUsageID == first.SourceUsageID {
		t.Fatal("distinct last samples collapsed")
	}
	for _, bad := range []string{strings.Replace(raw, "70", "0", 1), strings.Replace(raw, "24", "25", 1), strings.Replace(raw, ":3,", ":21,", 1)} {
		if sample(1, bad).SourceUsageID != "" {
			t.Fatal("unproven counter")
		}
	}
}

func TestCodexProjectionLiveFinalThenSnapshotDoesNotSelfReference(t *testing.T) {
	p := newCodexProjection(1)
	live := codexNotification("item/completed", `{"threadId":"s","turnId":"n","completedAtMs":123,"item":{"id":"p","type":"agentMessage","text":"answer"}}`)
	events := p.Project(live)
	original := events[len(events)-1]
	if !original.Final || original.Revision != 1 {
		t.Fatal("missing final")
	}
	history := func(text string) []protocol.DaemonEvent {
		return p.ProjectHistorical(codexNotification("item/completed", fmt.Sprintf(`{"threadId":"s","turnId":"n","item":{"type":"agentMessage","text":%q,"id":"p"}}`, text)))
	}
	if got := history("answer"); len(got) != 0 {
		t.Fatalf("duplicate generated %d event(s)", len(got))
	}
	update := history("corrected")
	if len(update) != 1 || update[0].Revision != 2 || update[0].PreviousEventID != original.EventID || update[0].EventID == original.EventID {
		t.Fatal("correction lost")
	}
}

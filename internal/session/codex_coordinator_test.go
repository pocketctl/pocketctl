package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestCodexCoordinatorProjectsRuntimeEventsIntoSessionManager(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	events := make(chan codexapp.Inbound, 4)
	done := make(chan struct{})
	go func() {
		coord.consumeEvents(context.Background(), events, newCodexProjection(9))
		close(done)
	}()
	events <- codexapp.Inbound{Method: "thread/started", Params: json.RawMessage(`{"thread":{"id":"thr_terminal","cwd":"/repo","name":"Terminal","status":{"type":"idle"}}}`)}
	events <- codexapp.Inbound{Method: "turn/started", Params: json.RawMessage(`{"threadId":"thr_terminal","turn":{"id":"turn_1","status":"inProgress","items":[]}}`)}
	close(events)
	<-done

	sm.mu.RLock()
	ps, ok := sm.sessions["thr_terminal"]
	sm.mu.RUnlock()
	if !ok {
		t.Fatal("terminal thread was not registered")
	}
	if ps.Agent != "codex" || ps.Source != "terminal" || ps.ControlMode != protocol.ControlManaged || ps.Status != protocol.StatusRunning || ps.Cwd != "/repo" {
		t.Fatalf("session=%+v", ps)
	}
	first, second, third := <-output, <-output, <-output
	if !testContainsCapability(first.Capabilities, "message_queue_v1") {
		t.Fatalf("native thread discovery revoked queue capability: %+v", first)
	}
	if first.Type != "session_discovered" || second.Type != protocol.EventTypeTurnStatus ||
		second.SourceTurnID != "turn_1" || third.Type != "session_status" {
		t.Fatalf("events=%+v %+v %+v", first, second, third)
	}
}

func TestCodexCoordinatorHistoricalProjectionDoesNotAdvanceActivity(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 4)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	oldActivity := time.Date(2026, time.August, 1, 12, 0, 0, 0, time.UTC)
	sm.sessions["thr_1"] = &ProcessState{
		SessionID: "thr_1", Agent: "codex", LastActivityAt: oldActivity,
	}

	coord.applyProjectedEvent(protocol.DaemonEvent{
		Type: "agent_text", SessionID: "thr_1", Text: "historical", Resync: true,
	})
	if got := sm.sessions["thr_1"].LastActivityAt; !got.Equal(oldActivity) {
		t.Fatalf("historical projection activity=%s, want %s", got, oldActivity)
	}

	coord.applyProjectedEvent(protocol.DaemonEvent{
		Type: "agent_text", SessionID: "thr_1", Text: "live",
	})
	if got := sm.sessions["thr_1"].LastActivityAt; !got.After(oldActivity) {
		t.Fatalf("live projection activity=%s, want after %s", got, oldActivity)
	}
}

func TestCodexCoordinatorDoesNotTimestampReplayedStatusAsLive(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 4)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	oldActivity := time.Date(2026, time.August, 1, 12, 0, 0, 0, time.UTC)
	sm.sessions["thr_1"] = &ProcessState{
		SessionID: "thr_1", Agent: "codex", LastActivityAt: oldActivity,
	}

	coord.publishProjected([]protocol.DaemonEvent{{
		Type: "session_status", SessionID: "thr_1", Status: protocol.StatusIdle, Resync: true,
	}})

	event := <-output
	if event.LastActivityAt != "" {
		t.Fatalf("replayed status activity=%q, want empty", event.LastActivityAt)
	}
	if got := sm.sessions["thr_1"].LastActivityAt; !got.Equal(oldActivity) {
		t.Fatalf("replayed status advanced activity=%s, want %s", got, oldActivity)
	}
}

func TestCodexCoordinatorDisconnectedStatusDoesNotAdvanceActivity(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 4)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	oldActivity := time.Date(2026, time.August, 1, 12, 0, 0, 0, time.UTC)
	sm.sessions["thr_1"] = &ProcessState{
		SessionID: "thr_1", Agent: "codex", LastActivityAt: oldActivity,
	}

	coord.projectLive(
		newCodexProjection(1),
		codexNotification("thread/status/changed", `{"threadId":"thr_1","status":{"type":"notLoaded"}}`),
	)

	event := <-output
	if event.Type != "session_status" || event.Status != protocol.StatusDisconnected {
		t.Fatalf("event=%+v, want disconnected session_status", event)
	}
	if event.LastActivityAt != "" {
		t.Fatalf("disconnected status activity=%q, want empty", event.LastActivityAt)
	}
	if got := sm.sessions["thr_1"].LastActivityAt; !got.Equal(oldActivity) {
		t.Fatalf("disconnected status advanced activity=%s, want %s", got, oldActivity)
	}
}

func TestCodexCoordinatorDisconnectedUnknownThreadHasNoSyntheticActivity(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 4)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)

	coord.projectLive(
		newCodexProjection(1),
		codexNotification("thread/status/changed", `{"threadId":"thr_unknown","status":{"type":"notLoaded"}}`),
	)

	discovered, status := <-output, <-output
	if discovered.Type != "session_discovered" || status.Type != "session_status" {
		t.Fatalf("events=%+v %+v, want discovery then status", discovered, status)
	}
	if discovered.LastActivityAt != "" || status.LastActivityAt != "" {
		t.Fatalf("synthetic disconnected activity discovery=%q status=%q, want empty", discovered.LastActivityAt, status.LastActivityAt)
	}
	if got := sm.sessions["thr_unknown"].LastActivityAt; !got.IsZero() {
		t.Fatalf("synthetic disconnected activity=%s, want zero", got)
	}
}

func TestCodexCoordinatorIdleAndTurnCompletionOrderAlwaysSettlesIdle(t *testing.T) {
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
			output := make(chan protocol.DaemonEvent, 8)
			sm := NewSessionManager(output)
			coord := newVerifiedTestCodexCoordinator(sm)
			projector := newCodexProjection(uint64(i + 1))
			for _, notification := range order {
				coord.publishProjected(projector.Project(notification))
			}

			sm.mu.RLock()
			got := sm.sessions["thr_1"].Status
			sm.mu.RUnlock()
			if got != protocol.StatusIdle {
				t.Fatalf("status=%q, want idle managed thread", got)
			}
		})
	}
}

func TestCodexCoordinatorProjectsTerminalStatusWithEndTime(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.projectLive(newCodexProjection(1), codexNotification("turn/completed", `{"threadId":"thr_completed","turn":{"id":"turn_1","status":"completed"}}`))

	deadline := time.After(time.Second)
	for {
		select {
		case event := <-output:
			if event.Type == "session_status" && event.Status == protocol.StatusIdle {
				if event.LastActivityAt == "" {
					t.Fatalf("terminal status missing last_activity_at: %+v", event)
				}
				return
			}
		case <-deadline:
			t.Fatal("did not project a terminal session_status event")
		}
	}
}

func TestCodexCoordinatorReportsManagedModelChangeAtNextTurnStart(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","thread":{"id":"thr_model"}}`)
	coord.runtime = &codexAppServerRuntime{Client: rpc}
	coord.generation = 6
	sm.sessions["thr_model"] = &ProcessState{
		SessionID: "thr_model", Agent: "codex", Source: "terminal",
		ControlMode: protocol.ControlManaged, Model: "gpt-5.5",
	}

	coord.projectLive(newCodexProjection(6), codexNotification("turn/started", `{"threadId":"thr_model","turn":{"id":"turn_1","status":"inProgress"}}`))

	deadline := time.After(time.Second)
	for {
		select {
		case event := <-output:
			if event.Type == "session_model_changed" {
				if event.SessionID != "thr_model" || event.Model != "gpt-5.6" {
					t.Fatalf("model change = %+v", event)
				}
				return
			}
		case <-deadline:
			t.Fatal("did not report the app-server model change at turn start")
		}
	}
}

func TestCodexCoordinatorResumesAndHydratesTerminalThread(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","cwd":"/repo","thread":{"id":"thr_terminal","cwd":"/repo","name":"Terminal","status":{"type":"active"},"turns":[]}}`)
	rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_1","status":"inProgress","items":[{"id":"user_1","type":"userMessage","content":[{"type":"text","text":"hello"}]}]}]}`)
	coord.runtime = &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: rpc}
	coord.generation = 5
	coord.startEventPumpLocked()
	rpc.events <- codexapp.Inbound{Method: "thread/status/changed", Params: json.RawMessage(`{"threadId":"thr_terminal","status":{"type":"active","activeFlags":[]}}`)}

	deadline := time.Now().Add(2 * time.Second)
	for {
		rpc.mu.Lock()
		callCount := len(rpc.calls)
		rpc.mu.Unlock()
		sm.mu.RLock()
		ps := sm.sessions["thr_terminal"]
		ready := ps != nil && ps.Backend != nil && ps.Model == "gpt-5.6"
		sm.mu.RUnlock()
		if callCount >= 2 && ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal subscription did not complete: calls=%d ready=%t", callCount, ready)
		}
		time.Sleep(10 * time.Millisecond)
	}
	resume := rpc.lastCall(t, "thread/resume")
	if string(resume.params) != `{"excludeTurns":true,"threadId":"thr_terminal"}` {
		t.Fatalf("resume=%s", resume.params)
	}
	turns := rpc.lastCall(t, "thread/turns/list")
	var turnsParams map[string]any
	_ = json.Unmarshal(turns.params, &turnsParams)
	if turnsParams["threadId"] != "thr_terminal" || turnsParams["itemsView"] != "full" {
		t.Fatalf("turns params=%v", turnsParams)
	}
	if turnsParams["sortDirection"] != "asc" {
		t.Fatalf("sort direction=%v, want Codex app-server enum asc", turnsParams["sortDirection"])
	}
	if coord.currentTurn("thr_terminal") != "turn_1" {
		t.Fatalf("active turn=%q", coord.currentTurn("thr_terminal"))
	}
	if sm.CwdSessionCount("/repo") != 1 {
		t.Fatalf("cwd sessions=%d", sm.CwdSessionCount("/repo"))
	}
	coord.mu.Lock()
	coord.stopEventPumpLocked()
	coord.mu.Unlock()
}

func TestCodexCoordinatorResumedThreadStatusWinsHistoricalHydration(t *testing.T) {
	tests := []struct {
		native string
		want   string
	}{
		{native: "active", want: protocol.StatusRunning},
		{native: "systemError", want: protocol.StatusError},
		{native: "notLoaded", want: protocol.StatusDisconnected},
		{native: "idle", want: protocol.StatusIdle},
	}

	for generation, tt := range tests {
		t.Run(tt.native, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			output := make(chan protocol.DaemonEvent, 32)
			sm := NewSessionManager(output)
			restoredActivity := time.Date(2026, time.August, 1, 2, 3, 4, 0, time.UTC)
			sm.sessions["thr_terminal"] = &ProcessState{
				SessionID:      "thr_terminal",
				Agent:          "codex",
				Source:         "terminal",
				Status:         protocol.StatusExited,
				LastActivityAt: restoredActivity,
			}
			coord := newVerifiedTestCodexCoordinator(sm)
			rpc := newFakeCodexRuntimeClient()
			rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","cwd":"/repo","thread":{"id":"thr_terminal","cwd":"/repo","status":{"type":"` + tt.native + `"},"turns":[]}}`)
			rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_active","status":"inProgress","items":[{"id":"agent_1","type":"agentMessage","text":"historical"}]}]}`)
			coord.runtime = &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: rpc}
			coord.generation = uint64(generation + 1)

			coord.subscribeTerminalThread(context.Background(), rpc, coord.generation, "thr_terminal", newCodexProjection(coord.generation))

			sm.mu.RLock()
			ps := sm.sessions["thr_terminal"]
			sm.mu.RUnlock()
			if ps == nil || ps.Status != tt.want {
				t.Fatalf("session=%+v, want resumed status %q", ps, tt.want)
			}
			wantTurn := ""
			if tt.native == "active" {
				wantTurn = "turn_active"
			}
			if got := coord.currentTurn("thr_terminal"); got != wantTurn {
				t.Fatalf("active turn=%q, want %q for resumed %s", got, wantTurn, tt.native)
			}
			seenMeta := false
			seenDiscovery := false
			for len(output) > 0 {
				event := <-output
				if event.Type == "error" {
					t.Fatalf("historical failed turn emitted live error: %+v", event)
				}
				if event.Type == "session_meta" {
					seenMeta = true
					if event.ControlMode != protocol.ControlManaged || !sameStrings(event.Capabilities, []string{CodexCapabilityMessageAcceptance, CodexTerminalSubmitCapability, "message_queue_v1", "message_steer_v1", "input_receipt_v2", "targeted_interrupt_v1"}) {
						t.Fatalf("restored metadata revoked managed composer: %+v", event)
					}
				}
				if event.Type == "session_discovered" {
					seenDiscovery = true
					if event.LastActivityAt != restoredActivity.Format(time.RFC3339Nano) {
						t.Fatalf("discovery activity=%q, want %q", event.LastActivityAt, restoredActivity.Format(time.RFC3339Nano))
					}
				}
				if (event.Type == "session_discovered" || event.Type == "session_meta" || event.Type == "agent_text") && !event.Resync {
					t.Fatalf("restored event=%+v, want resync=true", event)
				}
			}
			if !seenMeta {
				t.Fatal("restored thread did not emit session_meta")
			}
			if !seenDiscovery {
				t.Fatal("restored thread did not emit session_discovered")
			}
		})
	}
}

func TestCodexNativeThreadSettingsProjectEffortOnlyAndDeduplicate(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	sm.sessions["root"] = &ProcessState{Model: "astra", Effort: "xhigh"}
	projection := newCodexProjection(1)
	for _, change := range []struct {
		model, effort string
		wantEvents    int
	}{{"sol", "xhigh", 1}, {"sol", "high", 1}, {"sol", "high", 0}} {
		frame := codexNotification("thread/settings/updated", fmt.Sprintf(`{"threadId":"root","threadSettings":{"model":%q,"effort":%q}}`, change.model, change.effort))
		events := projection.Project(frame)
		if len(events) != 1 {
			t.Fatalf("settings projection: %+v", events)
		}
		got := sm.ProjectSessionModel(events[0], slog.Default())
		if len(got) != change.wantEvents || sm.GetSessionEffort("root") != change.effort || sm.sessions["root"].Model != change.model {
			t.Fatalf("settings change %+v: events=%+v state=%+v", change, got, sm.sessions["root"])
		}
	}
}

func TestCodexInitialModelRefreshPreservesManagedComposer(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6"}`)
	coord.runtime = &codexAppServerRuntime{Client: rpc}
	coord.generation = 6
	sm.sessions["thr_initial_model"] = &ProcessState{
		SessionID: "thr_initial_model", Agent: "codex", Source: "daemon",
		ControlMode: protocol.ControlManaged,
	}
	coord.refreshManagedThreadModelAsync("thr_initial_model")
	select {
	case event := <-output:
		if event.Type != "session_meta" || event.Model != "gpt-5.6" || event.ControlMode != protocol.ControlManaged ||
			!sameStrings(event.Capabilities, []string{CodexCapabilityMessageAcceptance, "message_queue_v1"}) {
			t.Fatalf("initial model metadata revoked managed composer: %+v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("no initial model metadata")
	}
}

type blockingTurnsListClient struct {
	*fakeCodexRuntimeClient
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (f *blockingTurnsListClient) Call(ctx context.Context, method string, params any, result any) error {
	if method == "thread/turns/list" {
		f.once.Do(func() { close(f.entered) })
		select {
		case <-f.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return f.fakeCodexRuntimeClient.Call(ctx, method, params, result)
}

func TestCodexCoordinatorLiveStatusWinsBlockedHistoricalHydration(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	base := newFakeCodexRuntimeClient()
	base.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_race","cwd":"/repo","status":{"type":"idle"}}}`)
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_stale","status":"inProgress","items":[]}]}`)
	client := &blockingTurnsListClient{fakeCodexRuntimeClient: base, entered: make(chan struct{}), release: make(chan struct{})}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 9
	projector := newCodexProjection(9)
	done := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 9, "thr_race", projector)
		close(done)
	}()
	<-client.entered
	coord.projectLive(projector, codexNotification("thread/status/changed", `{"threadId":"thr_race","status":{"type":"systemError"}}`))
	close(client.release)
	<-done

	if got := sessionStatus(sm, "thr_race"); got != protocol.StatusError {
		t.Fatalf("status=%q, want live systemError to win stale resume idle", got)
	}
	if got := coord.currentTurn("thr_race"); got != "" {
		t.Fatalf("active turn=%q, stale historical turn must be cleared", got)
	}
}

func TestCodexCoordinatorLiveTurnWinsBlockedHistoricalHydration(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	base := newFakeCodexRuntimeClient()
	base.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_live_turn","cwd":"/repo","status":{"type":"idle"}}}`)
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_stale","status":"inProgress","items":[]}]}`)
	client := &blockingTurnsListClient{fakeCodexRuntimeClient: base, entered: make(chan struct{}), release: make(chan struct{})}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 15
	projector := newCodexProjection(15)
	done := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 15, "thr_live_turn", projector)
		close(done)
	}()
	<-client.entered
	coord.projectLive(projector, codexNotification("turn/started", `{"threadId":"thr_live_turn","turn":{"id":"turn_live","status":"inProgress"}}`))
	close(client.release)
	<-done
	if got := coord.currentTurn("thr_live_turn"); got != "turn_live" {
		t.Fatalf("active turn=%q, want live turn to win resumed idle", got)
	}
}

type blockingResumeClient struct {
	*fakeCodexRuntimeClient
	blockedThread string
	entered       chan struct{}
	release       chan struct{}
	responses     map[string]json.RawMessage
	once          sync.Once
}

func (f *blockingResumeClient) Call(ctx context.Context, method string, params any, result any) error {
	if method != "thread/resume" {
		return f.fakeCodexRuntimeClient.Call(ctx, method, params, result)
	}
	raw, _ := json.Marshal(params)
	var request map[string]any
	_ = json.Unmarshal(raw, &request)
	threadID, _ := request["threadId"].(string)
	f.mu.Lock()
	f.calls = append(f.calls, fakeCodexCall{method: method, params: raw})
	response := append(json.RawMessage(nil), f.responses[threadID]...)
	f.mu.Unlock()
	if threadID == f.blockedThread {
		f.once.Do(func() { close(f.entered) })
		select {
		case <-f.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return json.Unmarshal(response, result)
}

func TestCodexCoordinatorBlockedResumeDoesNotBlockOtherThreadProjectionOrSubscription(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 64))
	base := newFakeCodexRuntimeClient()
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	client := &blockingResumeClient{
		fakeCodexRuntimeClient: base, blockedThread: "thr_slow", entered: make(chan struct{}), release: make(chan struct{}),
		responses: map[string]json.RawMessage{
			"thr_slow": json.RawMessage(`{"thread":{"id":"thr_slow","status":{"type":"idle"}}}`),
			"thr_fast": json.RawMessage(`{"thread":{"id":"thr_fast","status":{"type":"active"}}}`),
		},
	}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 16
	projector := newCodexProjection(16)
	slowDone := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 16, "thr_slow", projector)
		close(slowDone)
	}()
	<-client.entered
	liveDone := make(chan struct{})
	go func() {
		coord.projectLive(projector, codexNotification("thread/status/changed", `{"threadId":"thr_fast","status":{"type":"idle"}}`))
		close(liveDone)
	}()
	fastDone := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 16, "thr_fast", projector)
		close(fastDone)
	}()
	select {
	case <-liveDone:
	case <-time.After(time.Second):
		t.Fatal("slow resume blocked another thread's live projection")
	}
	select {
	case <-fastDone:
	case <-time.After(time.Second):
		t.Fatal("slow resume blocked another thread subscription")
	}
	close(client.release)
	<-slowDone
}

func TestCodexCoordinatorLiveTurnDuringBlockedResumeWinsResumedIdle(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	base := newFakeCodexRuntimeClient()
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	client := &blockingResumeClient{
		fakeCodexRuntimeClient: base, blockedThread: "thr_resume_turn", entered: make(chan struct{}), release: make(chan struct{}),
		responses: map[string]json.RawMessage{
			"thr_resume_turn": json.RawMessage(`{"thread":{"id":"thr_resume_turn","status":{"type":"idle"}}}`),
		},
	}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 20
	projector := newCodexProjection(20)
	done := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 20, "thr_resume_turn", projector)
		close(done)
	}()
	<-client.entered
	coord.projectLive(projector, codexNotification("turn/started", `{"threadId":"thr_resume_turn","turn":{"id":"turn_live_resume","status":"inProgress"}}`))
	close(client.release)
	<-done
	if got := coord.currentTurn("thr_resume_turn"); got != "turn_live_resume" {
		t.Fatalf("active turn=%q, want live turn started during resume", got)
	}
	if got := sessionStatus(sm, "thr_resume_turn"); got != protocol.StatusRunning {
		t.Fatalf("status=%q, want live turn running to override resumed idle", got)
	}
}

func TestCodexCoordinatorDuplicateActiveStatusWithoutTurnConvergesToIdle(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	base := newFakeCodexRuntimeClient()
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	client := &blockingResumeClient{
		fakeCodexRuntimeClient: base, blockedThread: "thr_duplicate", entered: make(chan struct{}), release: make(chan struct{}),
		responses: map[string]json.RawMessage{
			"thr_duplicate": json.RawMessage(`{"thread":{"id":"thr_duplicate","status":{"type":"idle"}}}`),
		},
	}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 21
	projector := newCodexProjection(21)
	coord.projectLive(projector, codexNotification("thread/status/changed", `{"threadId":"thr_duplicate","status":{"type":"active"}}`))
	done := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), client, 21, "thr_duplicate", projector)
		close(done)
	}()
	<-client.entered
	coord.projectLive(projector, codexNotification("thread/status/changed", `{"threadId":"thr_duplicate","status":{"type":"active"}}`))
	close(client.release)
	<-done
	if got := sessionStatus(sm, "thr_duplicate"); got != protocol.StatusIdle {
		t.Fatalf("status=%q, want completed hydration to override active without a turn", got)
	}
	statusEvents := 0
	for len(output) > 0 {
		if event := <-output; event.Type == "session_status" {
			statusEvents++
		}
	}
	if statusEvents != 2 {
		t.Fatalf("session_status events=%d, want one active event and one idle convergence", statusEvents)
	}
}

type pagedTurnsListClient struct {
	*fakeCodexRuntimeClient
	pages map[string]json.RawMessage
}

func (f *pagedTurnsListClient) Call(ctx context.Context, method string, params any, result any) error {
	if method != "thread/turns/list" {
		return f.fakeCodexRuntimeClient.Call(ctx, method, params, result)
	}
	raw, _ := json.Marshal(params)
	var request map[string]any
	_ = json.Unmarshal(raw, &request)
	cursor, _ := request["cursor"].(string)
	f.mu.Lock()
	f.calls = append(f.calls, fakeCodexCall{method: method, params: raw})
	response := append(json.RawMessage(nil), f.pages[cursor]...)
	f.mu.Unlock()
	return json.Unmarshal(response, result)
}

func TestCodexCoordinatorHydratesAllTurnPagesAndLatestActiveTurn(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	base := newFakeCodexRuntimeClient()
	base.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_pages","cwd":"/repo","status":{"type":"active"}}}`)
	client := &pagedTurnsListClient{fakeCodexRuntimeClient: base, pages: map[string]json.RawMessage{
		"":       json.RawMessage(`{"data":[{"id":"turn_1","status":"completed","items":[{"id":"agent_1","type":"agentMessage","text":"first page"}]}],"nextCursor":"page-2"}`),
		"page-2": json.RawMessage(`{"data":[{"id":"turn_2","status":"inProgress","items":[{"id":"agent_2","type":"agentMessage","text":"second page"}]}],"nextCursor":null}`),
	}}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 10
	coord.subscribeTerminalThread(context.Background(), client, 10, "thr_pages", newCodexProjection(10))

	if got := coord.currentTurn("thr_pages"); got != "turn_2" {
		t.Fatalf("active turn=%q, want latest paginated turn", got)
	}
	client.mu.Lock()
	var listCalls []fakeCodexCall
	for _, call := range client.calls {
		if call.method == "thread/turns/list" {
			listCalls = append(listCalls, call)
		}
	}
	client.mu.Unlock()
	if len(listCalls) != 2 || !strings.Contains(string(listCalls[1].params), `"cursor":"page-2"`) {
		t.Fatalf("turn list calls=%+v", listCalls)
	}
	texts := map[string]bool{}
	for len(output) > 0 {
		event := <-output
		if event.Type == "agent_text" {
			texts[event.Text] = true
		}
	}
	if !texts["first page"] || !texts["second page"] {
		t.Fatalf("hydrated texts=%v, want both pages", texts)
	}
}

func TestCodexCoordinatorTurnPaginationStopsOnCursorCycle(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	base := newFakeCodexRuntimeClient()
	base.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_cycle","status":{"type":"idle"}}}`)
	client := &pagedTurnsListClient{fakeCodexRuntimeClient: base, pages: map[string]json.RawMessage{
		"":  json.RawMessage(`{"data":[],"nextCursor":"A"}`),
		"A": json.RawMessage(`{"data":[],"nextCursor":"B"}`),
		"B": json.RawMessage(`{"data":[],"nextCursor":"A"}`),
	}}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{PID: 123, Client: client}
	coord.generation = 17
	coord.subscribeTerminalThread(context.Background(), client, 17, "thr_cycle", newCodexProjection(17))
	client.mu.Lock()
	listCalls := 0
	for _, call := range client.calls {
		if call.method == "thread/turns/list" {
			listCalls++
		}
	}
	client.mu.Unlock()
	if listCalls != 3 {
		t.Fatalf("turn list calls=%d, want safe termination after A->B->A", listCalls)
	}
}

func TestCodexCoordinatorEventPumpRoutesServerRequests(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 8)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newInteractionCodexClient()
	coord.runtime = &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: rpc}
	coord.generation = 6
	coord.startEventPumpLocked()
	rpc.events <- codexServerRequest(t, `1`, "item/fileChange/requestApproval", `{
		"threadId":"thr_1","turnId":"turn_1","itemId":"patch_1","startedAtMs":1
	}`)
	event := nextCodexEvent(t, output, "approval_request")
	if event.SessionID != "thr_1" || event.ApprovalKind != "fileChange" {
		t.Fatalf("event=%+v", event)
	}
	coord.publishProjected([]protocol.DaemonEvent{{Type: "session_status", SessionID: "thr_1", Status: protocol.StatusRunning}})
	sm.mu.RLock()
	status := sm.sessions["thr_1"].Status
	sm.mu.RUnlock()
	if status != protocol.StatusWaitingApproval {
		t.Fatalf("active thread status overrode pending approval: %q", status)
	}
	coord.mu.Lock()
	coord.stopEventPumpLocked()
	coord.mu.Unlock()
}

func TestCodexCoordinatorReconnectsDaemonClientAfterSocketDisconnect(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	coord := newVerifiedTestCodexCoordinator(sm)
	oldClient := newFakeCodexRuntimeClient()
	newClient := newFakeCodexRuntimeClient()
	newClient.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_reconnect","cwd":"/repo","status":{"type":"idle"},"turns":[]}}`)
	newClient.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	coord.runtime = &codexAppServerRuntime{PID: os.Getpid(), Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: oldClient}
	coord.binary, coord.version, coord.schemaHash, coord.generation = "/opt/codex", "0.144.1", "abc", 4
	coord.managedThreads["thr_reconnect"] = struct{}{}
	coord.subscribed["thr_reconnect"] = struct{}{}
	if err := coord.persist(); err != nil {
		t.Fatal(err)
	}
	var adopts atomic.Int32
	coord.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		adopts.Add(1)
		return &codexAppServerRuntime{PID: os.Getpid(), Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: newClient}, nil
	}
	coord.mu.Lock()
	coord.startEventPumpLocked()
	coord.mu.Unlock()
	close(oldClient.events)
	deadline := time.Now().Add(3 * time.Second)
	for {
		client, generation, ok := coord.backendClient()
		newClient.mu.Lock()
		calls := len(newClient.calls)
		newClient.mu.Unlock()
		if ok && generation == 4 && client == newClient && adopts.Load() == 1 && calls >= 2 {
			break
		}
		if time.Now().After(deadline) {
			coord.subscribeMu.Lock()
			t.Logf("subscription state: subscribed=%v subscribing=%v managed=%v", coord.subscribed, coord.subscribing, coord.managedThreads)
			coord.subscribeMu.Unlock()
			oldClient.mu.Lock()
			t.Logf("old client calls=%v", oldClient.calls)
			oldClient.mu.Unlock()
			t.Fatalf("client was not reconnected and resumed: ok=%t generation=%d adopts=%d calls=%d", ok, generation, adopts.Load(), calls)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := coord.shutdown(); err != nil {
		t.Fatalf("shutdown reconnected coordinator: %v", err)
	}
}

func TestCodexCoordinatorRetiredSubscriptionCannotCompleteNewClientWork(t *testing.T) {
	for _, success := range []bool{false, true} {
		t.Run(fmt.Sprintf("success=%t", success), func(t *testing.T) {
			coord := newVerifiedTestCodexCoordinator(nil)
			oldClient, newClient := newFakeCodexRuntimeClient(), newFakeCodexRuntimeClient()
			coord.runtime = &codexAppServerRuntime{Client: oldClient}
			coord.generation = 4
			if !coord.beginSubscription("thread") {
				t.Fatal("old subscription not admitted")
			}
			// Reconnect replaces the client, but preserves the runtime generation.
			coord.runtime = &codexAppServerRuntime{Client: newClient}
			coord.resetSubscriptionsForNewClient()
			if !coord.beginSubscription("thread") {
				t.Fatal("replacement subscription not admitted")
			}
			coord.finishSubscription("thread", success, oldClient, 4)
			if coord.beginSubscription("thread") {
				t.Fatal("retired completion removed the replacement's in-flight subscription")
			}
			coord.subscribeMu.Lock()
			_, inFlight := coord.subscribing["thread"]
			_, complete := coord.subscribed["thread"]
			coord.subscribeMu.Unlock()
			if !inFlight || complete {
				t.Fatalf("retired completion changed replacement state: inFlight=%t complete=%t", inFlight, complete)
			}
		})
	}
}

func TestCodexCoordinatorStartsOneRuntimeForConcurrentAcquire(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	var starts atomic.Int32
	coord := newVerifiedTestCodexCoordinator(nil)
	coord.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		starts.Add(1)
		return &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock"}, nil
	}
	const callers = 20
	var wg sync.WaitGroup
	results := make(chan codexRuntimeSnapshot, callers)
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
			if err != nil {
				t.Errorf("ensureStarted: %v", err)
				return
			}
			results <- snapshot
		}()
	}
	wg.Wait()
	close(results)
	if starts.Load() != 1 {
		t.Fatalf("starts=%d want 1", starts.Load())
	}
	for result := range results {
		if result.Generation != 1 || result.RemoteURI != "unix:///tmp/codex.sock" || result.Binary != "/opt/codex" {
			t.Fatalf("snapshot=%+v", result)
		}
	}
}

func TestCodexCoordinatorReplacesRuntimeWhenEndpointIsMissing(t *testing.T) {
	coord := newVerifiedTestCodexCoordinator(nil)
	stopped := false
	coord.runtime = &codexAppServerRuntime{
		PID:       123,
		Endpoint:  t.TempDir() + "/missing.sock",
		RemoteURI: "unix:///missing.sock",
		Stop:      func() error { stopped = true; return nil },
	}
	coord.binary, coord.version, coord.schemaHash, coord.generation = "/opt/codex", "0.144.1", "abc", 4
	var startedGeneration uint64
	coord.start = func(_ context.Context, _, _ string, generation uint64) (*codexAppServerRuntime, error) {
		startedGeneration = generation
		return &codexAppServerRuntime{PID: 456, Endpoint: "/tmp/new-codex.sock", RemoteURI: "unix:///tmp/new-codex.sock"}, nil
	}

	snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if !stopped {
		t.Fatal("missing endpoint did not stop the old runtime")
	}
	if startedGeneration != 5 || snapshot.Generation != 5 || snapshot.PID != 456 {
		t.Fatalf("started=%d snapshot=%+v", startedGeneration, snapshot)
	}
}

func TestCodexCoordinatorReplacesHealthyIncompatibleRuntimeWhenIdle(t *testing.T) {
	tests := []struct {
		name       string
		binary     string
		version    string
		schemaHash string
	}{
		{"binary changed", "/opt/codex-new", "0.146.1", "old-schema"},
		{"version changed", "/opt/codex", "0.147.0", "old-schema"},
		{"schema changed", "/opt/codex", "0.146.1", "new-schema"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			stopped := false
			coord := newVerifiedTestCodexCoordinator(nil)
			coord.runtime = &codexAppServerRuntime{
				PID:       123,
				Endpoint:  "/tmp/codex-old.sock",
				RemoteURI: "unix:///tmp/codex-old.sock",
				Stop:      func() error { stopped = true; return nil },
			}
			coord.binary, coord.version, coord.schemaHash, coord.generation = "/opt/codex", "0.146.1", "old-schema", 4
			coord.restoreManagedThreads([]string{"thr_keep"})
			coord.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
			var startedGeneration uint64
			coord.start = func(_ context.Context, binary, version string, generation uint64) (*codexAppServerRuntime, error) {
				if binary != tt.binary || version != tt.version {
					t.Fatalf("start identity=(%q, %q), want (%q, %q)", binary, version, tt.binary, tt.version)
				}
				startedGeneration = generation
				return &codexAppServerRuntime{PID: 456, Endpoint: "/tmp/codex-new.sock", RemoteURI: "unix:///tmp/codex-new.sock"}, nil
			}

			snapshot, err := coord.ensureStarted(context.Background(), tt.binary, tt.version, agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: tt.schemaHash})
			if err != nil {
				t.Fatal(err)
			}
			if !stopped {
				t.Fatal("idle incompatible runtime was not stopped")
			}
			if startedGeneration != 5 || snapshot.Generation != 5 || snapshot.PID != 456 || snapshot.Binary != tt.binary || snapshot.Version != tt.version || snapshot.SchemaHash != tt.schemaHash {
				t.Fatalf("started=%d snapshot=%+v", startedGeneration, snapshot)
			}
			if threads := coord.managedThreadSnapshot(); len(threads) != 1 || threads[0] != "thr_keep" {
				t.Fatalf("threads=%v want preserved managed thread", threads)
			}
		})
	}
}

func TestCodexCoordinatorDefersHealthyIncompatibleRuntimeWithActiveLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	stopped := false
	coord.runtime = &codexAppServerRuntime{
		PID:       123,
		Endpoint:  "/tmp/codex-old.sock",
		RemoteURI: "unix:///tmp/codex-old.sock",
		Stop:      func() error { stopped = true; return nil },
	}
	coord.binary, coord.version, coord.schemaHash, coord.generation = "/opt/codex", "0.146.1", "old-schema", 4
	coord.restoreManagedThreads([]string{"thr_keep"})
	coord.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	if err := sm.leases.Register(agentcontrol.Lease{ID: "active-terminal", Agent: agentcontrol.AgentCodex, PID: os.Getpid(), Generation: 4}); err != nil {
		t.Fatal(err)
	}
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("active terminal allowed an incompatible runtime to restart")
		return nil, nil
	}

	snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.147.0", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "old-schema"})
	if !errors.Is(err, errCodexRuntimeUpgradeDeferred) {
		t.Fatalf("err=%v want deferred runtime upgrade", err)
	}
	if stopped {
		t.Fatal("active terminal did not preserve the old runtime")
	}
	if snapshot.Generation != 4 || snapshot.Version != "0.146.1" || snapshot.PID != 123 {
		t.Fatalf("snapshot=%+v want current active generation", snapshot)
	}
	if !hasActiveCodexLease(sm.leases.Snapshot(), 4) {
		t.Fatal("active Codex lease was not preserved")
	}
	if threads := coord.managedThreadSnapshot(); len(threads) != 1 || threads[0] != "thr_keep" {
		t.Fatalf("threads=%v want preserved managed thread", threads)
	}
}

func TestCodexCoordinatorKeepsRuntimeWhenEndpointIsMissingAndTerminalIsActive(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	stopped := false
	coord.runtime = &codexAppServerRuntime{
		PID:       123,
		Endpoint:  t.TempDir() + "/missing.sock",
		RemoteURI: "unix:///missing.sock",
		Stop:      func() error { stopped = true; return nil },
	}
	coord.binary, coord.version, coord.schemaHash, coord.generation = "/opt/codex", "0.144.1", "abc", 4
	if err := sm.leases.Register(agentcontrol.Lease{ID: "active-terminal", Agent: agentcontrol.AgentCodex, PID: os.Getpid(), Generation: 4}); err != nil {
		t.Fatal(err)
	}
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("active terminal allowed an unavailable runtime to restart")
		return nil, nil
	}

	_, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
	if err == nil || !strings.Contains(err.Error(), "managed terminal is active") {
		t.Fatalf("err=%v want active-terminal endpoint error", err)
	}
	if stopped {
		t.Fatal("active terminal did not preserve the old runtime")
	}
}

func TestCodexCoordinatorReplacesUnadoptableHandoffWithoutActiveTerminal(t *testing.T) {
	oldRuntime := exec.Command("sleep", "30")
	if err := oldRuntime.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = oldRuntime.Process.Kill()
		_, _ = oldRuntime.Process.Wait()
	})
	state := &daemon.CodexAppServerState{
		PID: oldRuntime.Process.Pid, OwnerPID: 0,
		Endpoint: t.TempDir() + "/missing.sock", RemoteURI: "unix:///missing.sock",
		Binary: "/opt/codex", Version: "0.144.1", SchemaHash: "abc", Generation: 7,
		Threads: []string{"thr_recover"},
	}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}
	coord := newVerifiedTestCodexCoordinator(nil)
	coord.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		return nil, errors.New("missing app-server socket")
	}
	var startedGeneration uint64
	coord.start = func(_ context.Context, _, _ string, generation uint64) (*codexAppServerRuntime, error) {
		startedGeneration = generation
		return &codexAppServerRuntime{PID: 456, Endpoint: "/tmp/new-codex.sock", RemoteURI: "unix:///tmp/new-codex.sock"}, nil
	}

	snapshot, err := coord.ensureStarted(context.Background(), state.Binary, state.Version, agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: state.SchemaHash})
	if err != nil {
		t.Fatal(err)
	}
	if startedGeneration != 8 || snapshot.Generation != 8 {
		t.Fatalf("started=%d snapshot=%+v", startedGeneration, snapshot)
	}
	threads := coord.managedThreadSnapshot()
	if len(threads) != 1 || threads[0] != "thr_recover" {
		t.Fatalf("threads=%v want persisted managed thread", threads)
	}
}

func TestCodexCoordinatorAdoptsHealthyHandoffWithoutCompetingStart(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	state := &daemon.CodexAppServerState{
		PID: os.Getpid(), OwnerPID: os.Getpid(), Endpoint: "/tmp/existing.sock",
		RemoteURI: "unix:///tmp/existing.sock", Binary: "/opt/codex", Version: "0.144.1",
		SchemaHash: "abc", Generation: 7,
	}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}
	coord := newVerifiedTestCodexCoordinator(nil)
	coord.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: os.Getpid(), Endpoint: state.Endpoint, RemoteURI: state.RemoteURI}, nil
	}
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		t.Fatal("healthy handoff started a competing app-server")
		return nil, nil
	}
	snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Generation != 7 || snapshot.RemoteURI != state.RemoteURI {
		t.Fatalf("snapshot=%+v", snapshot)
	}
}

func TestCodexCoordinatorAdoptionResumesPersistedManagedThreads(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","cwd":"/repo","thread":{"id":"thr_recover","cwd":"/repo","status":{"type":"idle"},"turns":[]}}`)
	rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_historical","status":"completed","items":[]}]}`)
	state := &daemon.CodexAppServerState{
		PID: os.Getpid(), OwnerPID: 0, Endpoint: "/tmp/existing.sock", RemoteURI: "unix:///tmp/existing.sock",
		Binary: "/opt/codex", Version: "0.144.1", SchemaHash: "abc", Generation: 7, Threads: []string{"thr_recover"},
	}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: os.Getpid(), Endpoint: state.Endpoint, RemoteURI: state.RemoteURI, Client: rpc}, nil
	}
	if _, err := coord.ensureStarted(context.Background(), state.Binary, state.Version, agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: state.SchemaHash}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		rpc.mu.Lock()
		resumed := false
		turnsListed := false
		for _, call := range rpc.calls {
			switch call.method {
			case "thread/resume":
				resumed = true
			case "thread/turns/list":
				turnsListed = true
			}
		}
		rpc.mu.Unlock()
		sm.mu.RLock()
		ps := sm.sessions["thr_recover"]
		ready := ps != nil && ps.Backend != nil && ps.ControlMode == protocol.ControlManaged
		sm.mu.RUnlock()
		coord.subscribeMu.Lock()
		_, subscribed := coord.subscribed["thr_recover"]
		_, subscribing := coord.subscribing["thr_recover"]
		coord.subscribeMu.Unlock()
		hydrated := ready && subscribed && !subscribing
		if resumed && turnsListed && hydrated {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("persisted thread did not finish hydration: resumed=%t turns_listed=%t hydrated=%t", resumed, turnsListed, hydrated)
		}
		time.Sleep(10 * time.Millisecond)
	}
	resume := rpc.lastCall(t, "thread/resume")
	if string(resume.params) != `{"excludeTurns":true,"threadId":"thr_recover"}` {
		t.Fatalf("resume params=%s", resume.params)
	}
	turns := rpc.lastCall(t, "thread/turns/list")
	var turnsParams map[string]any
	if err := json.Unmarshal(turns.params, &turnsParams); err != nil {
		t.Fatal(err)
	}
	if turnsParams["threadId"] != "thr_recover" || turnsParams["itemsView"] != "full" {
		t.Fatalf("turns params=%v", turnsParams)
	}
	if got := sessionStatus(sm, "thr_recover"); got != protocol.StatusIdle {
		t.Fatalf("recovered status=%q, want idle", got)
	}
	for {
		select {
		case event := <-output:
			if event.Type == "session_status" && event.SessionID == "thr_recover" && event.Status == protocol.StatusCompleted {
				t.Fatalf("historical turn emitted completed session status: %+v", event)
			}
		default:
			goto drained
		}
	}
drained:
	coord.mu.Lock()
	coord.stopEventPumpLocked()
	coord.mu.Unlock()
}

func TestCodexCoordinatorHydrationConvergesStaleActiveStatusToIdle(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(output)
	const threadID = "thr_stale_active"
	sm.sessions[threadID] = &ProcessState{
		SessionID: threadID, Agent: adapter.AgentCodex, Source: "terminal",
		ControlMode: protocol.ControlManaged, Status: protocol.StatusBusy, Cwd: "/repo",
	}
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","cwd":"/repo","thread":{"id":"thr_stale_active","cwd":"/repo","status":{"type":"active"},"turns":[]}}`)
	rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[{"id":"turn_done","status":"completed","items":[]}]}`)
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{Client: rpc}
	coord.generation = 9
	projector := newCodexProjection(coord.generation)
	projector.Project(codexNotification("thread/status/changed", `{"threadId":"thr_stale_active","status":{"type":"active"}}`))

	coord.subscribeTerminalThread(context.Background(), rpc, coord.generation, threadID, projector)

	if got := sessionStatus(sm, threadID); got != protocol.StatusIdle {
		t.Fatalf("recovered status=%q, want idle after completed history", got)
	}
	foundIdle := false
	for len(output) > 0 {
		event := <-output
		if event.Type == "session_status" && event.SessionID == threadID && event.Status == protocol.StatusIdle && event.Resync {
			foundIdle = true
		}
	}
	if !foundIdle {
		t.Fatal("recovery did not publish an idle convergence event")
	}
}

func TestCodexCoordinatorHydrationDoesNotIdleConcurrentNewTurn(t *testing.T) {
	coord := newVerifiedTestCodexCoordinator(NewSessionManager(make(chan protocol.DaemonEvent, 1)))
	const threadID = "thr_concurrent_turn"
	baseline := uint64(0)
	coord.observeTurnNotification(codexNotification("turn/started", `{"threadId":"thr_concurrent_turn","turn":{"id":"turn_live"}}`))

	if coord.reconcileHydratedActiveTurn(threadID, "active", "", baseline, true) {
		t.Fatal("stale hydration attempted to idle a concurrent live turn")
	}
	if got := coord.currentTurn(threadID); got != "turn_live" {
		t.Fatalf("active turn=%q, want turn_live", got)
	}
}

func TestCodexCoordinatorDesktopObserverWinsLateAppServerSubscription(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	const threadID = "desktop-observer-late-app-server"
	writeCodexCoordinatorRollout(t, codexHome, threadID, "Codex Desktop")

	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	if result := sm.RegisterObservedSession(
		threadID, "/work/desktop", protocol.StatusBusy, adapter.AgentCodexDesktop,
	); result != ObservedSessionNew {
		t.Fatalf("observer registration=%v, want new", result)
	}
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/resume"] = json.RawMessage(`{"model":"gpt-5.6","cwd":"/work/desktop","thread":{"id":"` + threadID + `","cwd":"/work/desktop","status":{"type":"active"},"turns":[]}}`)
	rpc.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{
		PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: rpc,
	}
	coord.generation = 7

	coord.subscribeTerminalThread(context.Background(), rpc, coord.generation, threadID, newCodexProjection(coord.generation))

	sm.mu.RLock()
	state := sm.sessions[threadID]
	sm.mu.RUnlock()
	if state == nil || state.Agent != adapter.AgentCodexDesktop || state.Source != "observer" ||
		state.ControlMode != protocol.ControlLegacyReadOnly || state.Backend != nil {
		t.Fatalf("late app-server subscription overrode observer authority: %+v", state)
	}
	rpc.mu.Lock()
	calls := append([]fakeCodexCall(nil), rpc.calls...)
	rpc.mu.Unlock()
	if len(calls) != 0 {
		t.Fatalf("Desktop observer was resumed through managed app-server: %+v", calls)
	}
	if threads := coord.managedThreadSnapshot(); len(threads) != 0 {
		t.Fatalf("Desktop observer entered managed registry: %v", threads)
	}
}

func TestCodexCoordinatorDesktopObserverWinsInFlightAppServerSubscription(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	const threadID = "desktop-observer-in-flight"

	output := make(chan protocol.DaemonEvent, 32)
	sm := NewSessionManager(output)
	sm.mu.Lock()
	sm.sessions[threadID] = &ProcessState{
		SessionID: threadID, Agent: adapter.AgentCodex, Source: "terminal",
		ControlMode: protocol.ControlManaged, Status: protocol.StatusBusy, Cwd: "/work/desktop",
	}
	sm.mu.Unlock()
	base := newFakeCodexRuntimeClient()
	base.results["thread/turns/list"] = json.RawMessage(`{"data":[]}`)
	rpc := &blockingResumeClient{
		fakeCodexRuntimeClient: base,
		blockedThread:          threadID,
		entered:                make(chan struct{}),
		release:                make(chan struct{}),
		responses: map[string]json.RawMessage{
			threadID: json.RawMessage(`{"model":"gpt-5.6","cwd":"/work/desktop","thread":{"id":"` + threadID + `","cwd":"/work/desktop","status":{"type":"active"},"turns":[]}}`),
		},
	}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{
		PID: 123, Endpoint: "/tmp/codex.sock", RemoteURI: "unix:///tmp/codex.sock", Client: rpc,
	}
	coord.generation = 8
	done := make(chan struct{})
	go func() {
		coord.subscribeTerminalThread(context.Background(), rpc, coord.generation, threadID, newCodexProjection(coord.generation))
		close(done)
	}()
	select {
	case <-rpc.entered:
	case <-time.After(time.Second):
		t.Fatal("app-server resume did not enter")
	}
	writeCodexCoordinatorRollout(t, codexHome, threadID, "Codex Desktop")
	if result := sm.RegisterObservedSession(
		threadID, "/work/desktop", protocol.StatusBusy, adapter.AgentCodexDesktop,
	); result != ObservedSessionReclassified {
		t.Fatalf("observer registration=%v, want in-place reclassification", result)
	}
	close(rpc.release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("app-server subscription did not return")
	}

	sm.mu.RLock()
	state := sm.sessions[threadID]
	sm.mu.RUnlock()
	if state == nil || state.Agent != adapter.AgentCodexDesktop || state.Source != "observer" ||
		state.ControlMode != protocol.ControlLegacyReadOnly || state.Backend != nil {
		t.Fatalf("in-flight app-server subscription overrode observer authority: %+v", state)
	}
	base.mu.Lock()
	calls := append([]fakeCodexCall(nil), base.calls...)
	base.mu.Unlock()
	if len(calls) != 1 || calls[0].method != "thread/resume" {
		t.Fatalf("Desktop observer continued managed hydration after origin became authoritative: %+v", calls)
	}
	if threads := coord.managedThreadSnapshot(); len(threads) != 0 {
		t.Fatalf("Desktop observer entered managed registry: %v", threads)
	}
	select {
	case event := <-output:
		t.Fatalf("late managed subscription published over observer identity: %+v", event)
	default:
	}
}

func TestCodexCoordinatorPersistedRegistryDropsDesktopOriginBeforeRecovery(t *testing.T) {
	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	writeCodexCoordinatorRollout(t, codexHome, "desktop-persisted", "Codex Desktop")
	writeCodexCoordinatorRollout(t, codexHome, "cli-persisted", "pocketctl")

	coord := newVerifiedTestCodexCoordinator(NewSessionManager(make(chan protocol.DaemonEvent, 8)))
	coord.restoreManagedThreads([]string{"desktop-persisted", "cli-persisted"})

	threads := coord.managedThreadSnapshot()
	if len(threads) != 1 || threads[0] != "cli-persisted" {
		t.Fatalf("restored managed threads=%v, want only authoritative PocketCtl thread", threads)
	}
}

func writeCodexCoordinatorRollout(t *testing.T, codexHome, threadID, originator string) {
	t.Helper()
	dir := filepath.Join(codexHome, "sessions", "2026", "09", "05")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-09-05T00-00-00-"+threadID+".jsonl")
	line := fmt.Sprintf(
		`{"type":"session_meta","payload":{"id":%q,"cwd":"/work/desktop","originator":%q,"source":"vscode"}}`+"\n",
		threadID, originator,
	)
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
}

func sessionStatus(sm *SessionManager, sessionID string) string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	if ps := sm.sessions[sessionID]; ps != nil {
		return ps.Status
	}
	return ""
}

func TestCodexCoordinatorStaleHandoffAdvancesGeneration(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	state := &daemon.CodexAppServerState{PID: 99999999, OwnerPID: 99999999, Endpoint: "/tmp/stale.sock", RemoteURI: "unix:///tmp/stale.sock", Binary: "/opt/codex", Version: "0.144.1", SchemaHash: "abc", Generation: 7}
	if err := daemon.WriteCodexAppServerState(state); err != nil {
		t.Fatal(err)
	}
	coord := newVerifiedTestCodexCoordinator(nil)
	var startedGeneration uint64
	coord.start = func(_ context.Context, _, _ string, generation uint64) (*codexAppServerRuntime, error) {
		startedGeneration = generation
		return &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/new.sock", RemoteURI: "unix:///tmp/new.sock"}, nil
	}
	if _, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"}); err != nil {
		t.Fatal(err)
	}
	if startedGeneration != 8 {
		t.Fatalf("generation=%d want 8", startedGeneration)
	}
}

type codexHandoffTestClient struct {
	*fakeCodexRuntimeClient
	closed bool
}

func (c *codexHandoffTestClient) Close() error { c.closed = true; return nil }

func TestCodexCoordinatorShutdownRelinquishesRuntimeWithActiveLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	stopped := false
	client := &codexHandoffTestClient{fakeCodexRuntimeClient: newFakeCodexRuntimeClient()}
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: os.Getpid(), Client: client, Endpoint: "/tmp/live.sock", RemoteURI: "unix:///tmp/live.sock", Stop: func() error { stopped = true; return nil }}, nil
	}
	snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if err := sm.leases.Register(agentcontrol.Lease{ID: "lease", Agent: agentcontrol.AgentCodex, PID: os.Getpid(), Generation: snapshot.Generation}); err != nil {
		t.Fatal(err)
	}
	if err := coord.persist(); err != nil {
		t.Fatal(err)
	}
	if err := coord.shutdown(); err != nil {
		t.Fatal(err)
	}
	if stopped || !client.closed {
		t.Fatalf("invalid handoff: server stopped=%v, daemon connection closed=%v", stopped, client.closed)
	}
	state, err := daemon.ReadCodexAppServerState()
	if err != nil {
		t.Fatal(err)
	}
	if state.OwnerPID != 0 {
		t.Fatalf("owner_pid=%d want 0", state.OwnerPID)
	}
}

func TestCodexCoordinatorShutdownIgnoresActiveOpenCodeLease(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	stopped := false
	coord.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{
			PID: os.Getpid(), Endpoint: "/tmp/live.sock", RemoteURI: "unix:///tmp/live.sock",
			Stop: func() error { stopped = true; return nil },
		}, nil
	}
	snapshot, err := coord.ensureStarted(context.Background(), "/opt/codex", "0.144.1", agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if err := sm.leases.Register(agentcontrol.Lease{ID: "opencode-lease", Agent: agentcontrol.AgentOpenCode, PID: os.Getpid(), Generation: snapshot.Generation}); err != nil {
		t.Fatal(err)
	}
	if err := coord.shutdown(); err != nil {
		t.Fatal(err)
	}
	if !stopped {
		t.Fatal("OpenCode lease kept Codex app-server alive")
	}
	if _, err := daemon.ReadCodexAppServerState(); !os.IsNotExist(err) {
		t.Fatalf("Codex handoff survived shutdown with only an OpenCode lease: %v", err)
	}
}

func TestCodexCoordinatorCanceledHealthProbePreservesRuntime(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	coord := newCodexCoordinator(nil)
	existing := &codexAppServerRuntime{PID: 123, Endpoint: "/tmp/existing.sock", RemoteURI: "unix:///tmp/existing.sock", Stop: func() error { t.Fatal("canceled health check stopped existing runtime"); return nil }}
	coord.runtime = existing
	coord.probe = func(context.Context, *codexAppServerRuntime) error { cancel(); return context.Canceled }
	_, err := coord.ensureStarted(ctx, "/opt/codex", "0.162.1", agentcontrol.CodexCapabilities{SchemaHash: "schema"})
	if !errors.Is(err, context.Canceled) || coord.runtime != existing {
		t.Fatalf("runtime changed after cancellation: %v", err)
	}
}

func TestCodexAppServerOwnsInputAfterWatcherDiscovery(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
	const id = "terminal-first"
	if !sm.RegisterTerminalSession(id, "/work", 0, "", protocol.StatusIdle, adapter.AgentCodex) {
		t.Fatal("expected terminal history watcher to start")
	}
	ps := sm.sessions[id]
	ps.ControlMode = protocol.ControlManaged
	if sm.CodexAppServerOwnsInput(id) {
		t.Fatal("managed metadata alone must not discard the only prompt")
	}
	c := newVerifiedTestCodexCoordinator(sm)
	client := newFakeCodexRuntimeClient()
	c.runtime = &codexAppServerRuntime{Client: client}
	c.subscribed[id] = struct{}{}
	ps.Backend = newCodexAppServerBackend(sm, c, client, c.generation)
	if !sm.CodexAppServerOwnsInput(id) {
		t.Fatal("subscribed app-server and watcher would both publish the prompt")
	}
	live := []protocol.DaemonEvent{
		{SessionID: id, Type: "agent_text", MessagePhase: "final_answer"},
		{SessionID: id, Type: protocol.EventTypeTurnStatus, TurnStatus: protocol.TurnStateCompleted},
		{SessionID: id, Type: "session_status", Status: protocol.StatusRunning},
		{SessionID: id, Type: "session_status", Status: protocol.StatusIdle},
	}
	for _, ev := range live {
		if !sm.CodexAppServerOwnsRolloutEvent(ev) {
			t.Errorf("watcher can preempt a subscribed %s", ev.Type)
		}
		ev.Resync = true
		if sm.CodexAppServerOwnsRolloutEvent(ev) {
			t.Errorf("unassociated historical %s discarded", ev.Type)
		}
	}
	c.detachedThreads = map[string]bool{id: true}
	for _, ev := range live {
		if sm.CodexAppServerOwnsRolloutEvent(ev) {
			t.Errorf("lost detached fallback for %s", ev.Type)
		}
	}
	if sm.CodexAppServerOwnsInput(id) {
		t.Fatal("detached backend must allow watcher input")
	}
	delete(c.detachedThreads, id)
	c.generation++
	if sm.CodexAppServerOwnsInput(id) {
		t.Fatal("stale backend must allow watcher input")
	}
}

func TestCodexRecoveryReservesNativeHistoryBeforeAsyncSubscription(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 16))
	sm.sessions["recovering"] = &ProcessState{SessionID: "recovering", Agent: adapter.AgentCodex, Source: "terminal", Status: protocol.StatusIdle}
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.runtime = &codexAppServerRuntime{Client: newFakeCodexRuntimeClient()}
	coord.restoreManagedThreads([]string{"recovering"})
	coord.mu.Lock()
	coord.startEventPumpLocked()
	coord.mu.Unlock()
	defer coord.shutdown()
	if sm.RegisterTerminalSession("recovering", "/work", 0, "", protocol.StatusBusy, adapter.AgentCodex) {
		t.Fatal("recovery allowed a parallel JSONL producer")
	}
	if sm.SessionControlMode("recovering") != protocol.ControlManaged {
		t.Fatal("native ownership not reserved")
	}
	if sm.sessions["recovering"].Status != protocol.StatusIdle {
		t.Fatal("watcher changed recovered lifecycle")
	}
}

func TestCodexRefreshIdleProjectsDefersBusyGenerations(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	cfg := agentcontrol.DefaultConfig()
	cfg.Codex.State = agentcontrol.StateEnabled
	if err := agentcontrol.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	caps := agentcontrol.CodexCapabilities{Core: true, TerminalRemote: true, SchemaHash: "new"}
	p := &CodexRuntimeProvider{projects: map[string]*codexCoordinator{}, resolve: func() (string, string, error) { return "/opt/codex", "0.172.0", nil }, probe: func(context.Context, string, string) (agentcontrol.CodexCapabilities, error) { return caps, nil }}
	for _, name := range []string{"local-active", "native-active", "starting", "idle"} {
		c := newVerifiedTestCodexCoordinator(nil)
		c.statePath = filepath.Join(t.TempDir(), "state")
		c.projectCwd = t.TempDir()
		rpc := newFakeCodexRuntimeClient()
		rpc.results["thread/loaded/list"] = json.RawMessage(`{"data":[]}`)
		c.runtime = &codexAppServerRuntime{PID: 1, Client: rpc, Stop: func() error { return nil }}
		c.binary, c.version, c.schemaHash, c.generation = "/opt/codex", "0.171.0", "old", 1
		c.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
		c.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
			return &codexAppServerRuntime{PID: 2, Endpoint: "/tmp/new", RemoteURI: "unix:///tmp/new", Client: newFakeCodexRuntimeClient()}, nil
		}
		switch name {
		case "local-active":
			c.setActiveTurn("thread", "turn")
		case "starting":
			c.pendingStarts = 1
		case "native-active":
			rpc.results["thread/loaded/list"] = json.RawMessage(`{"data":["thread"]}`)
			rpc.results["thread/read"] = json.RawMessage(`{"thread":{"status":{"type":"active"}}}`)
		}
		p.projects[name] = c
	}
	p.projects["unused"] = newVerifiedTestCodexCoordinator(nil)
	if pending, err := p.RefreshIdleProjects(context.Background()); err != nil || !pending {
		t.Fatalf("busy pass pending=%v error=%v", pending, err)
	}
	for name, c := range p.projects {
		if name == "unused" {
			if c.runtime != nil {
				t.Fatal("started unused runtime")
			}
			continue
		}
		want := uint64(1)
		if name == "idle" {
			want = 2
		}
		if c.generation != want {
			t.Fatalf("%s generation=%d", name, c.generation)
		}
		c.setActiveTurn("thread", "")
		c.pendingStarts = 0
		c.runtime.Client.(*fakeCodexRuntimeClient).results["thread/loaded/list"] = json.RawMessage(`{"data":[]}`)
	}
	if pending, err := p.RefreshIdleProjects(context.Background()); err != nil || pending {
		t.Fatalf("idle pass pending=%v error=%v", pending, err)
	}
	for name, c := range p.projects {
		if name != "unused" && c.generation != 2 {
			t.Fatalf("%s failed to rotate after completion", name)
		}
	}
}

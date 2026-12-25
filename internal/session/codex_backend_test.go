package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

type fakeCodexRuntimeClient struct {
	mu      sync.Mutex
	calls   []fakeCodexCall
	results map[string]json.RawMessage
	errs    map[string]error
	events  chan codexapp.Inbound
}

type fakeCodexCall struct {
	method string
	params json.RawMessage
}

func newFakeCodexRuntimeClient() *fakeCodexRuntimeClient {
	return &fakeCodexRuntimeClient{results: map[string]json.RawMessage{"thread/unsubscribe": json.RawMessage(`{"status":"unsubscribed"}`)}, errs: make(map[string]error), events: make(chan codexapp.Inbound)}
}

func (f *fakeCodexRuntimeClient) Call(_ context.Context, method string, params any, result any) error {
	raw, _ := json.Marshal(params)
	f.mu.Lock()
	f.calls = append(f.calls, fakeCodexCall{method: method, params: raw})
	err := f.errs[method]
	response := append(json.RawMessage(nil), f.results[method]...)
	f.mu.Unlock()
	if err != nil {
		return err
	}
	if result != nil && len(response) > 0 {
		return json.Unmarshal(response, result)
	}
	return nil
}

func (f *fakeCodexRuntimeClient) Events() <-chan codexapp.Inbound { return f.events }
func (f *fakeCodexRuntimeClient) Close() error                    { return nil }
func (f *fakeCodexRuntimeClient) Respond(codexapp.RequestID, any, *codexapp.RPCError) error {
	return nil
}

func TestCodexMemoryContextStaysShadowOnlyWithoutExactInjectionProbe(t *testing.T) {
	backend := newCodexAppServerBackend(nil, nil, newFakeCodexRuntimeClient(), 1)
	if backend.memoryContextNativeSupported(context.Background()) {
		t.Fatal("managed Codex must stay shadow-only until the exact hidden-item schema is probed")
	}
}

// These hand-checked shapes mirror the generated native ClientRequest schema.
const codexHiddenSchemaFixture = `{"title":"ClientRequest","description":"initialize thread/start thread/resume thread/turns/list turn/interrupt serverRequest/resolved","definitions":{"ThreadInjectItemsParams":{"type":"object","required":["threadId","items"],"properties":{"threadId":{"type":"string"},"items":{"type":"array","items":true}}},"TurnStartParams":{"type":"object","required":["threadId","input"],"properties":{"threadId":{"type":"string"},"input":{"type":"array","items":{"$ref":"#/definitions/UserInput"}}}},"UserInput":{"oneOf":[{"type":"object","required":["type","text"],"properties":{"type":{"type":"string","enum":["text"]},"text":{"type":"string"}}}]}},"oneOf":[{"type":"object","required":["id","method","params"],"properties":{"id":{"type":"string"},"method":{"type":"string","enum":["thread/inject_items"]},"params":{"$ref":"#/definitions/ThreadInjectItemsParams"}}},{"type":"object","required":["id","method","params"],"properties":{"id":{"type":"string"},"method":{"type":"string","enum":["turn/start"]},"params":{"$ref":"#/definitions/TurnStartParams"}}}]}{"title":"ThreadInjectItemsResponse","type":"object"}`

func codexIdleContextSchemaFixture() string {
	const contextField = `"additionalContext":{"type":["object","null"],"additionalProperties":{"type":"object","required":["kind","value"],"properties":{"kind":{"type":"string","enum":["application"]},"value":{"type":"string"}}}},`
	const ordinaryTurn = `{"type":"object","required":["id","method","params"],"properties":{"id":{"type":"string"},"method":{"type":"string","enum":["turn/start"]},"params":{"$ref":"#/definitions/TurnStartParams"}}}`
	idleTurn := strings.Replace(ordinaryTurn, "turn/start", "turn/startIfIdle", 1)
	schema := strings.Replace(codexHiddenSchemaFixture, `"input":{"type":"array"`, contextField+`"input":{"type":"array"`, 1)
	return strings.Replace(schema, ordinaryTurn, ordinaryTurn+","+idleTurn, 1)
}

func nativeMemoryCodexBackend(t *testing.T) (*CodexAppServerBackend, *fakeCodexRuntimeClient) {
	t.Helper()
	probe := agentcontrol.CodexProbe{
		Run: func(context.Context, string, ...string) ([]byte, error) {
			return []byte("--remote --listen unix://"), nil
		},
		GenerateSchema: func(context.Context, string) ([]byte, error) { return []byte(codexIdleContextSchemaFixture()), nil },
	}
	caps, err := probe.Probe(context.Background(), "/test/codex", "0.154.0")
	if err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	coord := newVerifiedTestCodexCoordinator(sm)
	coord.projectCwd = t.TempDir()
	coord.statePath = t.TempDir() + "/state.json"
	rpc := newFakeCodexRuntimeClient()
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"native-turn"}}`)
	rpc.results["turn/startIfIdle"] = rpc.results["turn/start"]
	coord.startPrivateProject = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) {
		return &codexAppServerRuntime{PID: 123456789, ProcessStartIdentity: "fixture", PrivateStdio: true, Client: rpc}, nil
	}
	coord.probe = func(context.Context, *codexAppServerRuntime) error { return nil }
	snapshot, err := coord.ensureStarted(context.Background(), "/test/codex", "0.154.0", caps)
	if err != nil {
		t.Fatal(err)
	}
	rpc.calls = nil // Project startup sets skill roots before the user RPCs.
	t.Cleanup(func() { coord.mu.Lock(); coord.stopEventPumpLocked(); coord.mu.Unlock(); coord.pumpWG.Wait() })
	return newCodexAppServerBackend(sm, coord, rpc, snapshot.Generation), rpc
}

func TestCodexWithoutIdleAdmissionSendsOnlyTheOrdinaryUserTurn(t *testing.T) {
	for _, atomic := range []bool{false, true} {
		t.Run(fmt.Sprint(atomic), func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			b.coord.hiddenContextProof.IdleOnlyContext = false
			b.coord.runtimeCapabilities.AtomicContext = atomic
			pack := &memorycontext.PreparedContext{StableText: "private evidence"}

			delivered, err := b.sendWithContextResult(context.Background(), "thread", "ordinary user text", pack)
			if err != nil || delivered || len(rpc.calls) != 1 || rpc.calls[0].method != "turn/start" ||
				strings.Contains(string(rpc.calls[0].params), "private evidence") ||
				!strings.Contains(string(rpc.calls[0].params), "ordinary user text") {
				t.Fatalf("legacy runtime did not preserve ordinary input without evidence: delivered=%t, err=%v, calls=%+v", delivered, err, rpc.calls)
			}
			if b.memoryContextNativeSupported(context.Background()) {
				t.Fatal("legacy runtime advertised native Context")
			}
		})
	}
}

func TestCodexWithoutIdleAdmissionRejectsRequiredContextBeforeWriting(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	b.coord.hiddenContextProof.IdleOnlyContext = false
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequireContext: true})
	err := b.SendWithContext(ctx, "thread", "user", &memorycontext.PreparedContext{StableText: "private evidence"})
	if err == nil || len(rpc.calls) != 0 {
		t.Fatalf("required Context was not rejected before native dispatch: err=%v, calls=%+v", err, rpc.calls)
	}
}

func TestCodexHiddenContextUsesApplicationContextOnSupportedRuntime(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	if !b.memoryContextNativeSupported(context.Background()) {
		t.Fatal("the private runtime with an exact idle-only schema did not advertise native Context")
	}
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{MsgID: "user-atomic"})
	pack := &memorycontext.PreparedContext{PackID: "pack-atomic", StableText: "stored evidence"}
	if err := b.SendWithContext(ctx, "thread", "original user text", pack); err != nil {
		t.Fatal(err)
	}
	if len(rpc.calls) != 1 || rpc.calls[0].method != "turn/startIfIdle" {
		t.Fatalf("atomic context operations=%+v", rpc.calls)
	}
	var params struct {
		Input               []map[string]string
		AdditionalContext   map[string]map[string]string
		ClientUserMessageID string
	}
	if err := json.Unmarshal(rpc.calls[0].params, &params); err != nil {
		t.Fatal(err)
	}
	entry := params.AdditionalContext["pocketctl-memory-context"]
	if len(params.AdditionalContext) != 1 || len(entry) != 2 || entry["kind"] != "application" ||
		entry["value"] != memorycontext.RenderCodexEnvelope(pack) || len(params.Input) != 1 ||
		params.Input[0]["text"] != "original user text" || params.ClientUserMessageID != "user-atomic" {
		t.Fatalf("unexpected atomic context parameters: %+v", params)
	}
}

func TestCodexHiddenContextRejectsAtomicInjectionOnTerminalAccessibleRuntime(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	b.coord.mu.Lock()
	b.coord.runtime.PrivateStdio = false
	b.coord.runtime.Endpoint = "/test/socket"
	b.coord.runtime.RemoteURI = "unix:///test/socket"
	b.coord.mu.Unlock()
	if b.memoryContextNativeSupported(context.Background()) {
		t.Fatal("a terminal-accessible runtime advertised atomic hidden Context")
	}
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequireContext: true})
	if err := b.SendWithContext(ctx, "thread", "user", &memorycontext.PreparedContext{StableText: "hidden"}); err == nil {
		t.Fatal("required Context was accepted on a terminal-accessible runtime")
	}
	if len(rpc.calls) != 0 {
		t.Fatalf("terminal-accessible runtime received hidden dispatch: %+v", rpc.calls)
	}
}

func TestDetachedCodexResumesBeforeMemoryContext(t *testing.T) {
	for _, resumeFails := range []bool{false, true} {
		t.Run(fmt.Sprint(resumeFails), func(t *testing.T) {
			backend, rpc := nativeMemoryCodexBackend(t)
			backend.sm.sessions["thread"] = &ProcessState{SessionID: "thread", Source: "daemon", Agent: adapter.AgentCodex,
				ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle, Cwd: t.TempDir(), Backend: backend}
			backend.coord.markSubscribed("thread")
			backend.coord.restoreDetachedThreads([]string{"thread"})
			resumeError := errors.New("fixture resume failure")
			if resumeFails {
				rpc.errs["thread/resume"] = resumeError
			}
			memory := &deferredReceiptMemory{receipts: make(chan memorycontext.ReceiptRequest, 1)}
			grants := 0
			coordinator := &memorycontext.Coordinator{Memory: memory, Grants: grantTransportFunc(func(context.Context, string, string) (*protocol.MemoryContextGrantResult, error) {
				grants++
				if len(rpc.calls) != 1 || rpc.calls[0].method != "thread/resume" || backend.coord.threadDetached("thread") {
					t.Fatalf("Context requested before the thread was resumed: %+v", rpc.calls)
				}
				return &protocol.MemoryContextGrantResult{Type: "memory_context_grant_result", Grant: "grant", ExpiresIn: 300,
					InstallationID: "install", SessionID: "thread", ProviderPublicOrigin: "https://memory.example", Services: []string{"memory.context"}}, nil
			})}
			backend.sm.SetMemoryContext(coordinator, func() bool { return true }, backend.sm.MemoryContextCapability)
			err := backend.sm.SendMessageWithInput(context.Background(), UserMessageInput{SessionID: "thread", Content: "original user input", InputMode: protocol.InputModeNewTurn})
			if resumeFails {
				if !errors.Is(err, resumeError) || grants != 0 || len(rpc.calls) != 1 {
					t.Fatalf("resume failure retried or requested a grant: err=%v grants=%d calls=%+v", err, grants, rpc.calls)
				}
				return
			}
			if err != nil || grants != 1 || len(rpc.calls) != 2 || rpc.calls[1].method != "turn/startIfIdle" {
				t.Fatalf("unexpected dispatch: err=%v grants=%d calls=%+v", err, grants, rpc.calls)
			}
			select {
			case receipt := <-memory.receipts:
				if !receipt.Delivered || receipt.OutcomeCode != "accepted" {
					t.Fatalf("unexpected evidence receipt: %+v", receipt)
				}
			default:
				t.Fatal("missing delivery receipt")
			}
		})
	}
}

func TestCodexContextReceiptTracksNativeDeliveryWhenTurnBecomesActive(t *testing.T) {
	for _, active := range []bool{true, false} {
		t.Run(fmt.Sprint(active), func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			rpc.results["turn/startIfIdle"] = json.RawMessage(`{"turn":{"id":"new-turn"}}`)
			b.sm.sessions["thread"] = &ProcessState{SessionID: "thread", Source: "daemon", Agent: adapter.AgentCodex,
				ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle, Cwd: t.TempDir(), Backend: b}
			memory := &deferredReceiptMemory{receipts: make(chan memorycontext.ReceiptRequest, 1)}
			coordinator := &memorycontext.Coordinator{Memory: memory, Grants: grantTransportFunc(func(context.Context, string, string) (*protocol.MemoryContextGrantResult, error) {
				return &protocol.MemoryContextGrantResult{Type: "memory_context_grant_result", Grant: "grant", ExpiresIn: 300,
					InstallationID: "install", SessionID: "thread", ProviderPublicOrigin: "https://memory.example", Services: []string{"memory.context"}}, nil
			})}
			b.sm.SetMemoryContext(coordinator, func() bool { return true }, nil)
			ctx := context.Background()
			pack, outcome := coordinator.Prepare(ctx, memorycontext.TurnRequest{ClientRequestID: "req", SessionID: "thread",
				Agent: adapter.AgentCodex, UserContent: "user", IsNewTurn: true, Mode: memorycontext.ModeEnabled, Capability: memorycontext.CapabilityNativeHiddenV1})
			if pack == nil {
				t.Fatalf("prepare: %+v", outcome)
			}
			if active {
				rpc.results["turn/steer"] = json.RawMessage(`{"turnId":"earlier-turn"}`)
				b.coord.setActiveTurn("thread", "earlier-turn")
			}
			if err := b.sm.SendMessageWithInput(ctx, UserMessageInput{SessionID: "thread", Content: "user", HiddenContext: pack}); err != nil {
				t.Fatal(err)
			}
			select {
			case receipt := <-memory.receipts:
				if receipt.Delivered == active {
					t.Fatalf("receipt does not match native delivery: %+v", receipt)
				}
			default:
				t.Fatal("missing Context receipt")
			}
			if active && (len(rpc.calls) != 1 || rpc.calls[0].method != "turn/steer") {
				t.Fatalf("steering should send only user input: %+v", rpc.calls)
			}
		})
	}
}

func TestCodexDropsExpiredAutomaticContextAndPreservesOriginalInput(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	pack := &memorycontext.PreparedContext{StableText: "hidden", HandoffDeadline: time.Now().Add(-time.Second)}
	delivered, err := b.sendWithContextResult(context.Background(), "thread", "original", pack)
	if err != nil || delivered || len(rpc.calls) != 1 || rpc.calls[0].method != "turn/start" ||
		strings.Contains(string(rpc.calls[0].params), "hidden") || !strings.Contains(string(rpc.calls[0].params), "original") {
		t.Fatalf("expired Context changed the ordinary turn: delivered=%t, err=%v, calls=%+v", delivered, err, rpc.calls)
	}
}

func TestCodexContextMissingNativeTurnIDIsUncertain(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	rpc.results["turn/startIfIdle"] = json.RawMessage(`{"turn":{}}`)
	delivered, err := b.sendWithContextResult(context.Background(), "thread", "original", &memorycontext.PreparedContext{StableText: "hidden"})
	if delivered || !errors.Is(err, errNativeSessionCreateUncertain) || len(rpc.calls) != 1 {
		t.Fatalf("ambiguous Context acknowledgement: delivered=%t, err=%v, calls=%+v", delivered, err, rpc.calls)
	}
}

func TestCodexDropsContextBoundToAnEarlierRuntimeGeneration(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{contextRuntime: rpc, contextGeneration: b.generation - 1})
	delivered, err := b.sendWithContextResult(ctx, "thread", "original", &memorycontext.PreparedContext{StableText: "hidden"})
	if err != nil || delivered || len(rpc.calls) != 1 || rpc.calls[0].method != "turn/start" || strings.Contains(string(rpc.calls[0].params), "hidden") {
		t.Fatalf("stale generation received Context: delivered=%t, err=%v, calls=%+v", delivered, err, rpc.calls)
	}
}

func TestCodexIdleOnlyContextBusyDoesNotResendEvidence(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	rpc.errs["turn/startIfIdle"] = &codexapp.RPCError{Code: -32600, Data: json.RawMessage(`{"reason":"threadBusy"}`)}
	delivered, err := b.sendWithContextResult(context.Background(), "thread", "original", &memorycontext.PreparedContext{StableText: "hidden"})
	if err != nil || delivered || len(rpc.calls) != 2 || rpc.calls[0].method != "turn/startIfIdle" || rpc.calls[1].method != "turn/start" ||
		!strings.Contains(string(rpc.calls[0].params), "hidden") || strings.Contains(string(rpc.calls[1].params), "hidden") {
		t.Fatalf("busy native thread received evidence or lost the original input: %t, %v, %+v", delivered, err, rpc.calls)
	}
}

func TestCodexIdleOnlyContextDoesNotRetryNewTurnOrAmbiguousResponse(t *testing.T) {
	for _, tc := range []struct {
		name      string
		mode      string
		nativeErr error
		want      error
	}{
		{"new turn", protocol.InputModeNewTurn, &codexapp.RPCError{Code: -32600, Data: json.RawMessage(`{"reason":"threadBusy"}`)}, ErrQueuedSessionBusy},
		{"lost response", "", context.DeadlineExceeded, errNativeSessionCreateUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			rpc.errs["turn/startIfIdle"] = tc.nativeErr
			ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{InputMode: tc.mode})
			delivered, err := b.sendWithContextResult(ctx, "thread", "original", &memorycontext.PreparedContext{StableText: "hidden"})
			if delivered || !errors.Is(err, tc.want) || len(rpc.calls) != 1 || rpc.calls[0].method != "turn/startIfIdle" {
				t.Fatalf("idle-only rejection = %t, %v, %+v", delivered, err, rpc.calls)
			}
		})
	}
}

func TestCodexHiddenContextRejectsUnprobedRuntimeBeforeSending(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	rpc := newFakeCodexRuntimeClient()
	b := newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), rpc, 1)
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequireContext: true})
	if err := b.SendWithContext(ctx, "thread", "user", &memorycontext.PreparedContext{StableText: "hidden"}); err == nil {
		t.Fatal("unprobed runtime accepted hidden memory")
	}
	if len(rpc.calls) != 0 {
		t.Fatalf("unsupported runtime wrote native task: %+v", rpc.calls)
	}
}

func TestCodexHiddenContextNilEmptyAndSteerNeverInject(t *testing.T) {
	for _, hidden := range []*memorycontext.PreparedContext{nil, {PackID: "empty"}, {StableText: "hidden"}} {
		b, rpc := nativeMemoryCodexBackend(t)
		if hidden != nil && hidden.StableText != "" {
			rpc.results["turn/steer"] = json.RawMessage(`{"turnId":"active"}`)
			b.coord.setActiveTurn("thread", "active")
		}
		if err := b.SendWithContext(context.Background(), "thread", "user", hidden); err != nil {
			t.Fatal(err)
		}
		if len(rpc.calls) != 1 || (rpc.calls[0].method != "turn/start" && rpc.calls[0].method != "turn/steer") {
			t.Fatalf("unexpected hidden injection: %+v", rpc.calls)
		}
	}
}

func TestCodexHiddenContextCanceledBeforeInjectionDoesNotWrite(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := b.startTurnWithContext(ctx, "thread", "user", protocol.SessionConfig{}, &memorycontext.PreparedContext{StableText: "hidden"})
	if !errors.Is(err, context.Canceled) || errors.Is(err, errNativeSessionCreateUncertain) || len(rpc.calls) != 0 {
		t.Fatalf("canceled native injection=%v calls=%+v", err, rpc.calls)
	}
}

func TestCodexHiddenContextRuntimeIdentityChangeFailsClosed(t *testing.T) {
	for _, change := range []func(*CodexAppServerBackend){
		func(b *CodexAppServerBackend) { b.coord.schemaHash = "changed-schema" },
		func(b *CodexAppServerBackend) { b.coord.version = "0.155.0" },
		func(b *CodexAppServerBackend) { b.coord.binary = "/different/codex" },
		func(b *CodexAppServerBackend) { b.coord.generation++ },
		func(b *CodexAppServerBackend) { b.generation++ },
	} {
		b, rpc := nativeMemoryCodexBackend(t)
		b.coord.mu.Lock()
		change(b)
		b.coord.mu.Unlock()
		if b.memoryContextNativeSupported(context.Background()) {
			t.Fatal("stale runtime identity retained native hidden capability")
		}
		ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequireContext: true})
		if err := b.startTurnWithContext(ctx, "thread", "user", protocol.SessionConfig{}, &memorycontext.PreparedContext{StableText: "hidden"}); err == nil || len(rpc.calls) != 0 {
			t.Fatalf("stale proof submitted hidden task: %v %+v", err, rpc.calls)
		}
	}
}

func TestCodexHiddenContextLostFirstTurnResponseKeepsCollaborationQuarantine(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	sm, created := collaborationCreateManager(t, &collaborationCreateBackend{})
	b.sm = sm
	rpc.errs["turn/startIfIdle"] = context.DeadlineExceeded
	start := sm.createDeps.startCodexManaged
	sm.createDeps.startCodexManaged = func(sm *SessionManager, ctx context.Context, cfg protocol.SessionConfig, cli, cwd, model, worktree, branch string) (string, bool, error) {
		id, handled, err := start(sm, ctx, cfg, cli, cwd, model, worktree, branch)
		sm.mu.Lock()
		sm.sessions[id].Backend = b
		sm.sessions[id].ControlMode = protocol.ControlManaged
		sm.mu.Unlock()
		b.coord.markSubscribed(id)
		return id, handled, err
	}
	text := "shared reference"
	digest := sha256.Sum256([]byte(text))
	teamContext := &protocol.CollaborationContext{SchemaVersion: 1, ContentHash: strings.Repeat("a", 64), PayloadHash: hex.EncodeToString(digest[:]), StableText: text}
	auth := collaborationAuth("create", "uncertain-hidden-first-turn")
	registered := false
	_, err := sm.CreateCollaborationSessionRegistered(context.Background(), auth, teamContext, adapter.AgentCodex, "user", func(context.Context, string) error { registered = true; return nil })
	if !registered || !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, errNativeSessionCreateUncertain) {
		t.Fatalf("first hidden turn did not retain uncertainty: registered=%t err=%v", registered, err)
	}
	if sm.sessions["created-1"] == nil || sm.collaborationBindings[auth.BindingID].NativeSessionID != "created-1" || sm.collaborationCalls[auth.CallID] != "created-1" {
		t.Fatal("lost hidden response lost exact native ownership")
	}
	if len(rpc.calls) != 1 || rpc.calls[0].method != "turn/startIfIdle" {
		t.Fatalf("lost hidden response wrote task or cleanup: %+v", rpc.calls)
	}
	auth.CallID = "retry-call"
	if _, err := sm.CreateCollaborationSessionRegistered(context.Background(), auth, teamContext, adapter.AgentCodex, "user", func(context.Context, string) error { return nil }); !errors.Is(err, ErrCollaborationBinding) || *created != 1 || len(rpc.calls) != 1 {
		t.Fatalf("uncertain hidden turn was replayed: %v attempts=%d calls=%d", err, *created, len(rpc.calls))
	}
}

func (f *fakeCodexRuntimeClient) lastCall(t *testing.T, method string) fakeCodexCall {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := len(f.calls) - 1; i >= 0; i-- {
		if f.calls[i].method == method {
			return f.calls[i]
		}
	}
	t.Fatalf("missing %s call: %+v", method, f.calls)
	return fakeCodexCall{}
}

func TestCodexAppServerBackendStartSendSteerInterruptAndResume(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 16)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"thr_1","cwd":"/repo","status":{"type":"idle"},"turns":[]}}`)
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn_1","status":"inProgress","items":[]}}`)
	rpc.results["thread/resume"] = json.RawMessage(`{"thread":{"id":"thr_2","cwd":"/other","status":{"type":"idle"},"turns":[]}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 4)

	sessionID, err := backend.Start(context.Background(), protocol.SessionConfig{
		Agent: "codex", Cwd: "/repo", Prompt: "hello", Model: "gpt-5",
		Permission: &protocol.PermissionConfig{Agent: "codex", ApprovalPolicy: "never", SandboxMode: "workspace-write"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if sessionID != "thr_1" {
		t.Fatalf("session=%q", sessionID)
	}
	var startParams map[string]any
	if err := json.Unmarshal(rpc.lastCall(t, "thread/start").params, &startParams); err != nil {
		t.Fatal(err)
	}
	if startParams["cwd"] != "/repo" || startParams["model"] != "gpt-5" || startParams["approvalPolicy"] != "never" || startParams["sandbox"] != "workspace-write" {
		t.Fatalf("thread/start params=%v", startParams)
	}
	var injected map[string]any
	if err := json.Unmarshal(rpc.lastCall(t, "thread/inject_items").params, &injected); err != nil {
		t.Fatal(err)
	}
	items := injected["items"].([]any)
	message := items[0].(map[string]any)
	content := message["content"].([]any)[0].(map[string]any)
	if injected["threadId"] != "thr_1" || message["role"] != "developer" || content["text"] != codexEmptySessionInitializer {
		t.Fatalf("empty session initializer=%v", injected)
	}
	var startIndex, injectIndex, turnIndex = -1, -1, -1
	for index, call := range rpc.calls {
		switch call.method {
		case "thread/start":
			startIndex = index
		case "thread/inject_items":
			injectIndex = index
		case "turn/start":
			turnIndex = index
		}
	}
	if !(startIndex >= 0 && startIndex < injectIndex && injectIndex < turnIndex) {
		t.Fatalf("initializer ordering start=%d inject=%d turn=%d", startIndex, injectIndex, turnIndex)
	}
	var initialTurn map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "turn/start").params, &initialTurn)
	if initialTurn["threadId"] != "thr_1" || initialTurn["input"].([]any)[0].(map[string]any)["text"] != "hello" {
		t.Fatalf("initial turn=%v", initialTurn)
	}

	rpc.results["turn/steer"] = json.RawMessage(`{"turnId":"turn_1"}`)
	coord.setActiveTurn("thr_1", "turn_1")
	if err := backend.Send(context.Background(), "thr_1", "more"); err != nil {
		t.Fatal(err)
	}
	var steer map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "turn/steer").params, &steer)
	if steer["expectedTurnId"] != "turn_1" {
		t.Fatalf("steer=%v", steer)
	}
	if err := backend.Interrupt("thr_1"); err != nil {
		t.Fatal(err)
	}
	var interrupt map[string]any
	_ = json.Unmarshal(rpc.lastCall(t, "turn/interrupt").params, &interrupt)
	if interrupt["turnId"] != "turn_1" {
		t.Fatalf("interrupt=%v", interrupt)
	}

	if err := backend.Resume(context.Background(), "thr_2"); err != nil {
		t.Fatal(err)
	}
	if call := rpc.lastCall(t, "thread/resume"); string(call.params) != `{"threadId":"thr_2"}` {
		t.Fatalf("resume params=%s", call.params)
	}
}

func TestCodexAppServerBackendDoesNotAnnounceUnpersistedEmptyThread(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"thr_empty"}}`)
	rpc.errs["thread/inject_items"] = &codexapp.RPCError{Code: -32601, Message: "unsupported"}
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	if _, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo"}); err == nil || !strings.Contains(err.Error(), "persist empty Codex thread") {
		t.Fatalf("error=%v", err)
	}
	if coord.ownsInvocationThread("thr_empty") {
		t.Fatal("unpersisted empty thread was registered")
	}
	if call := rpc.lastCall(t, "thread/unsubscribe"); string(call.params) != `{"threadId":"thr_empty"}` {
		t.Fatalf("failed initializer did not release its exact native thread: %s", call.params)
	}
}

func TestCodexFailedInitializerDoesNotReleaseExistingForeignThread(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"foreign"}}`)
	rpc.errs["thread/inject_items"] = errors.New("unsupported")
	foreign := &ProcessState{SessionID: "foreign", Agent: adapter.AgentCodex, Source: "terminal"}
	sm.sessions["foreign"] = foreign
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	if _, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo"}); err == nil {
		t.Fatal("expected initializer failure")
	}
	for _, call := range rpc.calls {
		if call.method == "thread/unsubscribe" {
			t.Fatal("initializer failure released an existing foreign thread")
		}
	}
	if sm.sessions["foreign"] != foreign {
		t.Fatal("initializer failure changed foreign session")
	}
}

func TestCodexFailedInitializerSurfacesNativeCleanupFailure(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"unclosed"}}`)
	rpc.errs["thread/inject_items"] = &codexapp.RPCError{Code: -32602, Message: "initializer rejected"}
	rpc.errs["thread/unsubscribe"] = errors.New("unsubscribe unavailable")
	backend := newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), rpc, 1)
	id, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo"})
	if id != "unclosed" || err == nil || !strings.Contains(err.Error(), "unsubscribe unavailable") {
		t.Fatalf("native cleanup uncertainty was hidden: id=%q err=%v", id, err)
	}
}

func TestCreateCollaborationQuarantinesAmbiguousNativeCreation(t *testing.T) {
	sm, created := collaborationCreateManager(t, &collaborationCreateBackend{})
	sm.createDeps.startCodexManaged = func(_ *SessionManager, ctx context.Context, config protocol.SessionConfig, _, _, _, _, _ string) (string, bool, error) {
		*created++
		rpc := newFakeCodexRuntimeClient()
		rpc.errs["thread/start"] = context.DeadlineExceeded
		backend := newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), rpc, 1)
		id, err := backend.Start(ctx, config)
		return id, true, err
	}
	auth := collaborationAuth("create", "ambiguous-call")
	if _, err := sm.CreateCollaborationSession(context.Background(), auth, nil, adapter.AgentCodex, "review"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("missing native timeout: %v", err)
	}
	auth.CallID = "retry-call"
	if _, err := sm.CreateCollaborationSession(context.Background(), auth, nil, adapter.AgentCodex, "review"); !errors.Is(err, ErrCollaborationBinding) || *created != 1 {
		t.Fatalf("ambiguous native create was duplicated: %v, attempts=%d", err, *created)
	}
}

func TestCodexStartCanceledBeforeSendDoesNotCreateOrQuarantine(t *testing.T) {
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"should-not-create"}}`)
	backend := newCodexAppServerBackend(nil, newVerifiedTestCodexCoordinator(nil), rpc, 1)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	id, err := backend.Start(ctx, protocol.SessionConfig{Agent: adapter.AgentCodex, Cwd: "/repo"})
	if id != "" || !errors.Is(err, context.Canceled) || errors.Is(err, errNativeSessionCreateUncertain) || len(rpc.calls) != 0 {
		t.Fatalf("pre-send cancellation = %q, %v; native calls=%d", id, err, len(rpc.calls))
	}
}

func TestCodexInitialTurnFailureDistinguishesRejectionFromUncertainty(t *testing.T) {
	for _, uncertain := range []bool{false, true} {
		t.Run(fmt.Sprint(uncertain), func(t *testing.T) {
			sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
			coord := newVerifiedTestCodexCoordinator(sm)
			rpc := newFakeCodexRuntimeClient()
			rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"first-turn"}}`)
			rpc.errs["turn/start"] = &codexapp.RPCError{Code: -32602, Message: "invalid input"}
			if uncertain {
				rpc.errs["turn/start"] = context.DeadlineExceeded
			}
			backend := newCodexAppServerBackend(sm, coord, rpc, 1)
			id, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: adapter.AgentCodex, Cwd: "/repo", Prompt: "review"})
			if err == nil || errors.Is(err, errNativeSessionCreateUncertain) != uncertain {
				t.Fatalf("initial turn error = %v, uncertain=%t", err, uncertain)
			}
			if uncertain {
				if id != "first-turn" {
					t.Fatalf("uncertain turn lost native ID: %q", id)
				}
				for _, call := range rpc.calls {
					if call.method == "thread/unsubscribe" {
						t.Fatal("ambiguous accepted turn was closed as a clean rollback")
					}
				}
			} else {
				if id != "" || len(coord.managedThreadSnapshot()) != 0 {
					t.Fatalf("rejected turn retained failed managed thread: %q %+v", id, coord.managedThreadSnapshot())
				}
				rpc.lastCall(t, "thread/unsubscribe")
			}
		})
	}
}

func TestCreateCollaborationQuarantinesLostInitializerResponse(t *testing.T) {
	sm, created := collaborationCreateManager(t, &collaborationCreateBackend{})
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"unconfirmed-initializer"}}`)
	rpc.errs["thread/inject_items"] = context.DeadlineExceeded
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	sm.createDeps.startCodexManaged = func(_ *SessionManager, ctx context.Context, config protocol.SessionConfig, _, _, _, _, _ string) (string, bool, error) {
		*created++
		id, err := backend.Start(ctx, config)
		return id, true, err
	}
	auth := collaborationAuth("create", "uncertain-initializer")
	if _, err := sm.CreateCollaborationSession(context.Background(), auth, nil, adapter.AgentCodex, "review"); !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, errNativeSessionCreateUncertain) {
		t.Fatalf("lost initializer response was treated as clean failure: %v", err)
	}
	if sm.collaborationBindings[auth.BindingID].NativeSessionID != "unconfirmed-initializer" {
		t.Fatal("lost initializer response lost known native identity")
	}
	for _, call := range rpc.calls {
		if call.method == "thread/unsubscribe" {
			t.Fatal("unknown initializer persistence was detached as clean rollback")
		}
	}
	auth.CallID = "retry-call"
	if _, err := sm.CreateCollaborationSession(context.Background(), auth, nil, adapter.AgentCodex, "review"); !errors.Is(err, ErrCollaborationBinding) || *created != 1 {
		t.Fatalf("unknown initializer persistence was replayed: %v attempts=%d", err, *created)
	}
}

func TestCreateCollaborationRegisteredFirstTurnLostResponseKeepsQuarantine(t *testing.T) {
	sm, created := collaborationCreateManager(t, &collaborationCreateBackend{})
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.errs["turn/start"] = context.DeadlineExceeded
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	start := sm.createDeps.startCodexManaged
	sm.createDeps.startCodexManaged = func(sm *SessionManager, ctx context.Context, cfg protocol.SessionConfig, cli, cwd, model, worktree, branch string) (string, bool, error) {
		id, handled, err := start(sm, ctx, cfg, cli, cwd, model, worktree, branch)
		sm.mu.Lock()
		sm.sessions[id].Backend = backend
		sm.sessions[id].ControlMode = protocol.ControlManaged
		sm.mu.Unlock()
		coord.markSubscribed(id)
		return id, handled, err
	}
	auth := collaborationAuth("create", "uncertain-first-turn")
	_, err := sm.CreateCollaborationSessionRegistered(context.Background(), auth, nil, adapter.AgentCodex, "review", func(context.Context, string) error { return nil })
	if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, errNativeSessionCreateUncertain) {
		t.Fatalf("registered first-turn timeout treated as clean failure: %v", err)
	}
	if sm.sessions["created-1"] == nil || sm.collaborationBindings[auth.BindingID].NativeSessionID != "created-1" || sm.collaborationCalls[auth.CallID] != "created-1" {
		t.Fatal("uncertain registered first turn lost owned native identity or call quarantine")
	}
	for _, call := range rpc.calls {
		if call.method == "thread/unsubscribe" {
			t.Fatal("uncertain registered first turn was closed as clean rollback")
		}
	}
	auth.CallID = "retry-call"
	if _, err := sm.CreateCollaborationSessionRegistered(context.Background(), auth, nil, adapter.AgentCodex, "review", func(context.Context, string) error { return nil }); !errors.Is(err, ErrCollaborationBinding) || *created != 1 {
		t.Fatalf("uncertain first turn was replayed: %v attempts=%d", err, *created)
	}
}

func TestCodexAppServerBackendAdvertisesSessionHistoryDynamicTool(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	sm.SetSessionHistoryReader(func(context.Context, string, string, string) (protocol.SessionHistoryReadResult, error) {
		return protocol.SessionHistoryReadResult{}, nil
	})
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"thr_tool"}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	if _, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo"}); err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	if err := json.Unmarshal(rpc.lastCall(t, "thread/start").params, &params); err != nil {
		t.Fatal(err)
	}
	tools, ok := params["dynamicTools"].([]any)
	if !ok || len(tools) != 1 || tools[0].(map[string]any)["name"] != protocol.SessionHistoryToolName {
		t.Fatalf("dynamicTools=%#v", params["dynamicTools"])
	}
}

func TestCodexAppServerBackendForkDoesNotInjectInitializer(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/fork"] = json.RawMessage(`{"thread":{"id":"thr_fork"}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	sm.sessions["thr_source"] = &ProcessState{SessionID: "thr_source", Agent: adapter.AgentCodex, Backend: backend, ControlMode: protocol.ControlManaged}
	if _, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo", ForkFrom: "thr_source"}); err != nil {
		t.Fatal(err)
	}
	for _, call := range rpc.calls {
		if call.method == "thread/inject_items" {
			t.Fatal("fork received an empty-session initializer")
		}
	}
}

func TestCodexAppServerBackendStartsNewTurnWhenIdle(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn_new","status":"inProgress","items":[]}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	if err := backend.Send(context.Background(), "thr_idle", "next"); err != nil {
		t.Fatal(err)
	}
	rpc.lastCall(t, "turn/start")
}

func TestCodexNextTurnKeepsRootModelAfterChildOutput(t *testing.T) {
	const root, child, model = "thr_idle", "sdk-child", "gpt-6.2-astra"
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn_new","status":"inProgress"}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	sm.sessions[root] = &ProcessState{SessionID: root, Agent: "codex", Model: model}

	text := protocol.DaemonEvent{Type: "agent_text", SessionID: root, AgentID: child, Text: "child reply", Model: "GLM-5.2"}
	got := sm.ProjectSessionModel(text, slog.Default())
	if !reflect.DeepEqual(got, []protocol.DaemonEvent{text}) {
		t.Fatal("child output must keep its model attribution without a root model update")
	}
	for _, evt := range []protocol.DaemonEvent{
		{Type: "session_model_changed", SessionID: root, IsSubagent: true, Model: "GLM-5.2"},
		{Type: "session_meta", SessionID: root, AgentID: child, Effort: "low"},
	} {
		if got := sm.ProjectSessionModel(evt, slog.Default()); len(got) != 0 {
			t.Fatalf("child configuration forwarded to root: %+v", got)
		}
	}
	if current, _ := sm.GetSessionModel(root); current != model {
		t.Fatalf("session metadata model = %q", current)
	}
	if err := backend.Send(context.Background(), root, "next"); err != nil {
		t.Fatal(err)
	}
	var params struct{ Model string }
	if err := json.Unmarshal(rpc.lastCall(t, "turn/start").params, &params); err != nil || params.Model != model {
		t.Fatalf("turn/start model = %q, err = %v", params.Model, err)
	}

	change := protocol.DaemonEvent{Type: "session_model_changed", SessionID: root, Model: "gpt-6.2-sol", Reason: protocol.TurnReasonUserRequested}
	got = sm.ProjectSessionModel(change, slog.Default())
	if current, _ := sm.GetSessionModel(root); current != change.Model || len(got) != 1 || got[0].PreviousModel != model {
		t.Fatalf("root switch: model = %q, events = %+v", current, got)
	}
}

func TestCodexFollowupInheritsNativeModelWithStaleDaemonCache(t *testing.T) {
	for _, viaContext := range []bool{false, true} {
		t.Run(fmt.Sprintf("context=%t", viaContext), func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			b.coord.runtimeCapabilities.ThreadSettings = true
			b.sm.sessions["thread"] = &ProcessState{
				SessionID: "thread", Cwd: "/repo", Model: "old-model", Effort: "xhigh",
				Permission: &protocol.PermissionConfig{ApprovalPolicy: "on-request", SandboxMode: "read-only"},
			}
			var err error
			if viaContext {
				err = b.SendWithContext(context.Background(), "thread", "next", nil)
			} else {
				err = b.Send(context.Background(), "thread", "next")
			}
			if err != nil {
				t.Fatal(err)
			}
			var params map[string]any
			if err := json.Unmarshal(rpc.lastCall(t, "turn/start").params, &params); err != nil {
				t.Fatal(err)
			}
			_, model := params["model"]
			_, effort := params["effort"]
			if model || effort || params["cwd"] != "/repo" || params["approvalPolicy"] != "on-request" {
				t.Fatalf("follow-up overrides: %v", params)
			}
		})
	}
}

func TestCodexAppServerBackendAppliesCurrentPermissionToNextTurn(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn_new","status":"inProgress","items":[]}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	sm.sessions["thr_idle"] = &ProcessState{
		SessionID: "thr_idle", Agent: "codex", Cwd: "/repo", Model: "gpt-5",
		Permission: &protocol.PermissionConfig{Agent: "codex", ApprovalPolicy: "on-request", SandboxMode: "workspace-write"},
	}

	if err := backend.Send(context.Background(), "thr_idle", "next"); err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	if err := json.Unmarshal(rpc.lastCall(t, "turn/start").params, &params); err != nil {
		t.Fatal(err)
	}
	if params["cwd"] != "/repo" || params["model"] != "gpt-5" || params["approvalPolicy"] != "on-request" || params["sandbox"] != "workspace-write" {
		t.Fatalf("turn/start params=%v", params)
	}
}

func TestSendMessageManagedCodexWaitsForNativeUserItem(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 2)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	rpc := newFakeCodexRuntimeClient()
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn_new","status":"inProgress","items":[]}}`)
	backend := newCodexAppServerBackend(sm, coord, rpc, 1)
	sm.sessions["thr_1"] = &ProcessState{SessionID: "thr_1", Agent: "codex", Source: "daemon", Status: protocol.StatusIdle, Backend: backend}
	if err := sm.SendMessage(context.Background(), "thr_1", "hello"); err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-output:
		// The turn lifecycle may reserve the turn before the native user item
		// arrives (stage-2 contract: turn_status precedes attributable
		// content); a user_text echo before the native item stays forbidden.
		if event.Type != protocol.EventTypeTurnStatus {
			t.Fatalf("premature echo=%+v", event)
		}
	default:
	}
}

func TestKillSessionClosesManagedCodexWithoutWaitingForProcess(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 2)
	sm := NewSessionManager(output)
	coord := newVerifiedTestCodexCoordinator(sm)
	backend := newCodexAppServerBackend(sm, coord, newFakeCodexRuntimeClient(), 1)
	cwd := t.TempDir()
	sm.sessions["thr_1"] = &ProcessState{SessionID: "thr_1", Agent: "codex", Source: "daemon", Cwd: cwd, Status: protocol.StatusIdle, Backend: backend}
	sm.registerCwd("thr_1", cwd)
	started := time.Now()
	if err := sm.KillSession("thr_1"); err != nil {
		t.Fatal(err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("managed backend kill waited for a nonexistent process")
	}
	sm.mu.RLock()
	status := sm.sessions["thr_1"].Status
	sm.mu.RUnlock()
	if status != protocol.StatusKilled || sm.CwdSessionCount(cwd) != 0 {
		t.Fatalf("status=%q cwd sessions=%d", status, sm.CwdSessionCount(cwd))
	}
	if event := <-output; event.Type != "session_status" || event.Status != protocol.StatusKilled {
		t.Fatalf("event=%+v", event)
	}
}

func TestCodexAppServerBackendReturnsDisconnect(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	rpc := newFakeCodexRuntimeClient()
	rpc.errs["thread/start"] = errors.New("closed")
	backend := newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), rpc, 1)
	if _, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: "/repo"}); err == nil {
		t.Fatal("expected app-server disconnect")
	}
}

func TestCreateSessionSelectsManagedCodexBackendWhenAvailable(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 2))
	allowCwdForTest(t, sm)
	sm.createDeps.resolveAgentCLI = func(protocol.SessionConfig) (string, error) { return "/opt/codex", nil }
	called := false
	sm.createDeps.startCodexManaged = func(_ *SessionManager, _ context.Context, config protocol.SessionConfig, cliPath, cwd, model, worktreePath, worktreeBranch string) (string, bool, error) {
		called = true
		if config.Agent != "codex" || cliPath != "/opt/codex" || cwd == "" || model != "gpt-5" || worktreePath != "" || worktreeBranch != "" {
			t.Fatalf("managed args config=%+v cli=%q cwd=%q model=%q worktree=%q branch=%q", config, cliPath, cwd, model, worktreePath, worktreeBranch)
		}
		return "thr_managed", true, nil
	}
	sessionID, err := sm.CreateSession(context.Background(), protocol.SessionConfig{
		Agent: "codex", Cwd: t.TempDir(), Model: "gpt-5",
		Permission: &protocol.PermissionConfig{Agent: "codex", Preset: "custom", ApprovalPolicy: "on-request", SandboxMode: "workspace-write"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !called || sessionID != "thr_managed" {
		t.Fatalf("called=%t session=%q", called, sessionID)
	}
}

func TestCreateSessionDoesNotFallbackApprovalPromptToExecJSON(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	allowCwdForTest(t, sm)
	sm.createDeps.resolveAgentCLI = func(protocol.SessionConfig) (string, error) { return "/opt/codex", nil }
	sm.createDeps.startCodexManaged = func(*SessionManager, context.Context, protocol.SessionConfig, string, string, string, string, string) (string, bool, error) {
		return "", false, nil
	}
	_, err := sm.CreateSession(context.Background(), protocol.SessionConfig{
		Agent: "codex", Cwd: t.TempDir(),
		Permission: &protocol.PermissionConfig{Agent: "codex", Preset: "custom", ApprovalPolicy: "on-request", SandboxMode: "workspace-write"},
	})
	if err == nil || !strings.Contains(err.Error(), "managed app-server") {
		t.Fatalf("error=%v", err)
	}
}

func TestCodexCreationAppliesEffortAndPermissionAtThreadStart(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 8))
	rpc := newFakeCodexRuntimeClient()
	rpc.results["thread/start"] = json.RawMessage(`{"thread":{"id":"effort-create"}}`)
	backend := newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), rpc, 1)
	_, err := backend.Start(context.Background(), protocol.SessionConfig{Agent: "codex", Cwd: t.TempDir(), Model: "fixture", Effort: "high", Permission: &protocol.PermissionConfig{Agent: "codex", Preset: "custom", ApprovalPolicy: "on-request", SandboxMode: "workspace-write"}})
	if err != nil {
		t.Fatal(err)
	}
	var params map[string]any
	if err := json.Unmarshal(rpc.calls[0].params, &params); err != nil {
		t.Fatal(err)
	}
	if params["model"] != "fixture" || params["config"].(map[string]any)["model_reasoning_effort"] != "high" || params["approvalPolicy"] != "on-request" || params["sandbox"] != "workspace-write" {
		t.Fatalf("native creation settings: %+v", params)
	}
}

func TestCodexQueuedNewTurnRejectsNativeBusyWithoutSteering(t *testing.T) {
	for _, withContext := range []bool{false, true} {
		b, rpc := nativeMemoryCodexBackend(t)
		b.coord.setActiveTurn("thread", "active-native-turn")
		ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{InputMode: protocol.InputModeNewTurn})
		var err error
		if withContext {
			err = b.SendWithContext(ctx, "thread", "queued", nil)
		} else {
			err = b.Send(ctx, "thread", "queued")
		}
		if !errors.Is(err, ErrQueuedSessionBusy) {
			t.Fatalf("busy error=%v", err)
		}
		if len(rpc.calls) != 0 {
			t.Fatalf("queued message made native calls: %+v", rpc.calls)
		}
	}
}

func TestStockCodexFreshTeamContextRequiresPristineOwnedThread(t *testing.T) {
	for _, tc := range []struct {
		name, status, nativeID, turns string
		accept                        bool
	}{
		{"idle-new", "idle", "thread", "[]", true},
		{"active", "active", "thread", "[]", false},
		{"unknown", "notLoaded", "thread", "[]", false},
		{"wrong-thread", "idle", "foreign", "[]", false},
		{"previous-turn", "idle", "thread", `[{"id":"old"}]`, false},
		{"missing-turns", "idle", "thread", `null`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			b.coord.hiddenContextProof = codexRuntimeSnapshot{}
			b.coord.teamProject = true
			b.coord.runtimeCapabilities.IdleOnlyContext = false
			b.coord.runtimeCapabilities.AtomicContext = true
			ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequireContext: true, InputMode: protocol.InputModeNewTurn, MsgID: "team-call"})
			ticket := &codexTeamFirstTurn{threadID: "thread", client: rpc, generation: b.generation, cwd: b.coord.projectCwd}
			ctx = context.WithValue(ctx, codexTeamFirstTurnKey{}, ticket)
			rpc.results["thread/read"] = json.RawMessage(fmt.Sprintf(`{"thread":{"id":%q,"cwd":%q,"status":{"type":%q},"turns":%s}}`, tc.nativeID, b.coord.projectCwd, tc.status, tc.turns))
			pack := &memorycontext.PreparedContext{StableText: "frozen Team instructions"}
			cfg := protocol.SessionConfig{Cwd: b.coord.projectCwd, Permission: &protocol.PermissionConfig{SandboxMode: "read-only", ApprovalPolicy: "on-request"}}
			delivered, err := b.startTurnWithContextResult(ctx, "thread", "question", cfg, pack)
			if tc.accept {
				if err != nil || !delivered || len(rpc.calls) != 2 || rpc.calls[0].method != "thread/read" || rpc.calls[1].method != "turn/start" {
					t.Fatalf("delivery=%v, err=%v, calls=%+v", delivered, err, rpc.calls)
				}
				s := string(rpc.calls[1].params)
				if !strings.Contains(s, `"additionalContext"`) || !strings.Contains(s, `frozen Team instructions`) || !strings.Contains(s, `"type":"readOnly"`) {
					t.Fatal(s)
				}
				b.coord.setActiveTurn("thread", "")
				if _, err = b.startTurnWithContextResult(ctx, "thread", "replay", cfg, pack); err == nil || len(rpc.calls) != 2 {
					t.Fatalf("ticket reused: %v %+v", err, rpc.calls)
				}
			} else if err == nil || delivered || len(rpc.calls) != 1 || rpc.calls[0].method != "thread/read" {
				t.Fatalf("unproven admission: %v %v %+v", delivered, err, rpc.calls)
			}
		})
	}
}

func TestStockCodexTeamContextKeepsProtocolFieldsAndUTF8Bytes(t *testing.T) {
	directory := ".pocketctl-deliveries/" + strings.Repeat("9d", 32)
	wantedField := `"directory":"` + directory + `"`
	text := `{"padding":"` + strings.Repeat("甲", 1320) + `",` + wantedField + `,"body":"` + strings.Repeat("乙", 9000) + `"}`
	entries := codexAdditionalContext(text, true)
	var keys []string
	for key := range entries {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var joined strings.Builder
	foundField := false
	for i, key := range keys {
		entry := entries[key]
		value := entry["value"]
		if key != fmt.Sprintf("pocketctl-memory-context-part-%06d", i+1) || entry["kind"] != "application" || len(value) == 0 || len(value) > codexAdditionalContextValueBytes || !utf8.ValidString(value) {
			t.Fatalf("invalid application fragment %s (%d bytes)", key, len(value))
		}
		joined.WriteString(value)
		foundField = foundField || strings.Contains(value, wantedField)
	}
	if joined.String() != text || !foundField {
		t.Fatalf("Team field intact: %t, concatenated %d of %d bytes", foundField, joined.Len(), len(text))
	}
	if single := codexAdditionalContext(strings.Repeat("a", 4000), true); len(single) != 1 || len(single[memorycontext.CodexDeveloperItemTag]["value"]) != 4000 {
		t.Fatal("stock native boundary should fit exactly")
	}
	if personal := codexAdditionalContext(text, false); len(personal) != 1 || personal[memorycontext.CodexDeveloperItemTag]["value"] != text {
		t.Fatal("non-Team Memory handoff changed")
	}
}

func TestExplicitSteerNeverStartsNewTurn(t *testing.T) {
	for _, withContext := range []bool{false, true} {
		b, rpc := nativeMemoryCodexBackend(t)
		ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{InputMode: protocol.InputModeSteer})
		var err error
		if withContext {
			err = b.SendWithContext(ctx, "thread", "late steer", nil)
		} else {
			err = b.Send(ctx, "thread", "late steer")
		}
		if !errors.Is(err, ErrQueuedSessionBusy) || len(rpc.calls) != 0 {
			t.Fatalf("explicit steer fell through to start: %v calls=%v", err, rpc.calls)
		}
	}
}

func TestBatchInputLostReply(t *testing.T) {
	for _, tc := range []struct {
		method, response string
		rpcErr           error
	}{
		{"turn/start", "", context.DeadlineExceeded}, {"turn/start", "{}", nil},
		{"turn/steer", "", context.DeadlineExceeded}, {"turn/steer", "{}", nil}, {"turn/steer", `{"turnId":"other"}`, nil},
	} {
		t.Run(tc.method+tc.response, func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			if tc.method == "turn/steer" {
				b.coord.setActiveTurn("thread", "original")
			}
			rpc.errs[tc.method] = tc.rpcErr
			rpc.results[tc.method] = json.RawMessage(tc.response)
			ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "b02", MsgID: "m02"})
			err := b.Send(ctx, "thread", "safe test marker")
			t.Logf("native calls=%d method=%s uncertain=%t err=%v", len(rpc.calls), tc.method, IsNativeSessionCreateUncertain(err), err)
			if len(rpc.calls) != 1 || rpc.calls[0].method != tc.method || !IsNativeSessionCreateUncertain(err) {
				t.Fatal("missing uncertain result or repeated input")
			}
		})
	}
}

func TestBatchInputOutcome(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		queue, terminal, steer bool
		rpcErr                 error
		reply                  string
		evidence               string
	}{
		{"lost ordinary", false, false, false, context.DeadlineExceeded, "", "write_unconfirmed"},
		{"lost queue", true, false, false, context.DeadlineExceeded, "", "write_unconfirmed"},
		{"lost terminal", false, true, false, context.DeadlineExceeded, "", "write_unconfirmed"},
		{"no write", true, false, false, codexapp.ErrRequestNotWritten, "", "not_written"},
		{"native refusal", true, false, false, &codexapp.RPCError{Code: -32602}, "", "native_rejected"},
		{"server failure", true, false, false, &codexapp.RPCError{Code: -32603}, "", "write_unconfirmed"},
		{"wrong steer", true, false, true, nil, `{"turnId":"other"}`, "write_unconfirmed"},
		{"matching steer", true, false, true, nil, `{"turnId":"first"}`, "native_ack"},
		{"matching start", true, false, false, nil, `{"turn":{"id":"first"}}`, "native_ack"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			b, rpc := nativeMemoryCodexBackend(t)
			src := "daemon"
			if tc.terminal {
				src = "terminal"
			}
			b.sm.sessions["thread"] = &ProcessState{SessionID: "thread", Agent: adapter.AgentCodex, Source: src, Backend: b, ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle}
			in := UserMessageInput{SessionID: "thread", QueueDispatch: tc.queue, TerminalSubmit: tc.terminal, RequestID: "r1", MsgID: "m1", Content: "test marker"}
			target := logicalCodexTurnID("thread", "first")
			if tc.steer {
				b.coord.setActiveTurn("thread", "first")
				b.reserveNativeTurn("thread", "first")
				in.InputMode = protocol.InputModeSteer
				in.QueueTurnID = target
			}
			for _, method := range []string{"turn/start", "turn/startIfIdle", "turn/steer"} {
				rpc.results[method] = json.RawMessage(tc.reply)
				rpc.errs[method] = tc.rpcErr
			}
			out, err := b.sm.SendMessageWithOutcome(context.Background(), in)
			b.coord.setActiveTurn("thread", "second")
			t.Logf("request=r1 msg=m1 evidence=%s turn=%s native_calls=%d err=%v", out.Evidence, out.TurnID, len(rpc.calls), err)
			if out.Evidence != tc.evidence || len(rpc.calls) != 1 || (err == nil) != (tc.evidence == "native_ack") || (out.TurnID == target) != (tc.evidence == "native_ack") {
				t.Fatalf("out=%+v, err=%v, calls=%v", out, err, rpc.calls)
			}
			for _, e := range drainEvents(b.sm.outputCh) {
				if e.Type == "error" || e.Type == "user_message_receipt" || e.Type == "user_text" && tc.evidence != "native_ack" {
					t.Fatalf("unexpected extra %s", e.Type)
				}
			}
		})
	}
}

type batchRPC struct {
	*fakeCodexRuntimeClient
	after func()
}

func (r *batchRPC) Call(ctx context.Context, method string, params, result any) error {
	err := r.fakeCodexRuntimeClient.Call(ctx, method, params, result)
	if method == "turn/start" || method == "review/start" || method == "turn/steer" {
		r.after()
	}
	return err
}

func TestBatchLateInputReply(t *testing.T) {
	for _, tc := range []string{"completed", "next", "replaced", "steer_replaced", "review_completed", "review_next"} {
		t.Run(tc, func(t *testing.T) {
			sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
			coord := newVerifiedTestCodexCoordinator(sm)
			rpc := &batchRPC{fakeCodexRuntimeClient: newFakeCodexRuntimeClient()}
			b := newCodexAppServerBackend(sm, coord, rpc, 1)
			coord.runtime, coord.generation = &codexAppServerRuntime{Client: rpc}, 1
			sm.sessions["thread"] = &ProcessState{SessionID: "thread", Source: "daemon", Agent: adapter.AgentCodex, Backend: b, ControlMode: protocol.ControlManaged, Status: protocol.StatusIdle}
			rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"one"}}`)
			rpc.results["review/start"] = rpc.results["turn/start"]
			rpc.results["turn/steer"] = json.RawMessage(`{"turnId":"one"}`)
			if tc == "steer_replaced" {
				coord.setActiveTurn("thread", "one")
			}
			rpc.after = func() {
				switch tc {
				case "replaced", "steer_replaced":
					coord.mu.Lock()
					coord.generation++
					coord.mu.Unlock()
				case "completed", "next", "review_completed", "review_next":
					coord.observeTurnNotification(codexNotification("turn/completed", `{"threadId":"thread","turn":{"id":"one","status":"completed"}}`))
					if strings.HasSuffix(tc, "next") {
						coord.observeTurnNotification(codexNotification("turn/started", `{"threadId":"thread","turn":{"id":"two"}}`))
					}
				}
			}
			in := UserMessageInput{SessionID: "thread", RequestID: "r", MsgID: "m", Content: "test marker"}
			if strings.HasPrefix(tc, "review_") {
				coord.projectCwd = t.TempDir()
				rpc.results["skills/list"] = json.RawMessage(`{"data":[{"skills":[]}]}`)
				in.InvocationID, in.Content = "command:review", "/review uncommitted"
			}
			out, err := sm.SendMessageWithOutcome(context.Background(), in)
			submitted := 0
			for _, call := range rpc.calls {
				if call.method == "turn/start" || call.method == "review/start" || call.method == "turn/steer" {
					submitted++
				}
			}
			if submitted != 1 {
				t.Fatalf("submission count=%d calls=%v err=%v", submitted, rpc.calls, err)
			}
			if strings.HasSuffix(tc, "replaced") {
				if !IsNativeSessionCreateUncertain(err) || out.Evidence != "write_unconfirmed" {
					t.Fatalf("out=%v err=%v", out, err)
				}
			} else if err != nil || out.TurnID != logicalCodexTurnID("thread", "one") || coord.currentTurn("thread") == "one" {
				t.Fatalf("late ACK reopened completed turn: out=%v err=%v", out, err)
			} else if strings.HasSuffix(tc, "next") && coord.currentTurn("thread") != "two" {
				t.Fatal("next native turn must retain control")
			}
		})
	}
}

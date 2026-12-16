package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

const handoffThread = "01a0837d-91a7-7b63-b2f0-b939415cf4b3"
const handoffPrompt = "PRIVATE prompt not in state"
const handoffAnswer = "PRIVATE answer not in state"

func handoffTurn(native, clientID string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"id":%q,"status":"completed","itemsView":"full","items":[{"type":"userMessage","id":"u","clientId":%q,"content":[{"type":"text","text":%q}]},{"type":"agentMessage","id":"a","phase":"final_answer","text":%q}]}`, native, clientID, handoffPrompt, handoffAnswer))
}

// Exercise the normal listener's dispatch, atomic disk handoff, verified-adopt
// entry point, automatic subscription, native history read and outgoing filter.
// The RPC peer supplies deterministic inventories; no model or relay is needed.
func TestCodexDispatchHandoffAcrossRestart(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", t.TempDir())
	writeAdmissionRollout(t, handoffThread, "codex_cli_rs")
	caps := agentcontrol.CodexCapabilities{SchemaHash: "schema"}
	pid := os.Getpid()
	birth, err := platform.ProcessStartIdentity(pid)
	if err != nil {
		t.Skipf("kernel identity unavailable: %v", err)
	}
	statePath := filepath.Join(t.TempDir(), "listener.state")
	manager := func(account string) *SessionManager {
		sm := NewSessionManager(make(chan protocol.DaemonEvent, 256))
		sm.SetMemoryDispatchOwner("wss://relay.test/ws", account, "daemon")
		sm.sessions[handoffThread] = &ProcessState{SessionID: handoffThread, Agent: adapter.AgentCodex, Source: "terminal", ControlMode: protocol.ControlManaged}
		return sm
	}
	stop := func(c *codexCoordinator) {
		c.mu.Lock()
		c.stopEventPumpLocked()
		c.mu.Unlock()
		c.pumpWG.Wait()
		c.subscriptionWG.Wait()
	}
	sm := manager("owner")
	c := newCodexCoordinator(sm)
	c.statePath = statePath
	rpc := newFakeCodexRuntimeClient()
	socket := filepath.Join(t.TempDir(), "fixture.sock")
	runtime := codexAppServerRuntime{PID: pid, ProcessStartIdentity: birth, ProcessExecutable: "/fixture/codex", Endpoint: socket, RemoteURI: "unix://" + socket, Client: rpc}
	c.start = func(context.Context, string, string, uint64) (*codexAppServerRuntime, error) { return &runtime, nil }
	snap, err := c.ensureStarted(context.Background(), "/fixture/codex", "1", caps)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stop(c) })
	c.markSubscribed(handoffThread)
	b := newCodexAppServerBackend(sm, c, rpc, snap.Generation)
	submit := func(native, msg string) {
		t.Helper()
		rpc.results["turn/start"] = json.RawMessage(fmt.Sprintf(`{"turn":{"id":%q}}`, native))
		ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "request-" + msg, MsgID: msg})
		if err := b.startTurn(ctx, handoffThread, handoffPrompt, protocol.SessionConfig{}); err != nil {
			t.Fatal(err)
		}
	}
	submit("first", "msg1")
	// One native completion crossed the outgoing boundary before the crash.
	// Its restart replay must preserve the canonical wire fields (including
	// the original observed timestamp), just as the Relay replay checker does.
	rawTerminal, _ := json.Marshal(map[string]any{"threadId": handoffThread, "turn": handoffTurn("first", "msg1")})
	c.projectLive(newCodexProjection(snap.Generation), codexNotification("turn/completed", string(rawTerminal)))
	var original protocol.DaemonEvent
	for _, e := range drainEvents(sm.outputCh) {
		if e.Type == protocol.EventTypeTurnStatus && e.TurnStatus == protocol.TurnStateCompleted && sm.ObserveTurnStatusEvent(e) {
			sm.EnrichOutgoingEvent(&e)
			original = e
		}
	}
	if original.MemorySource == nil || !original.MemorySource.LineageComplete || original.LastActivityAt == "" {
		t.Fatal("missing live certificate")
	}

	submit("later", "msg2")
	submit("uncertain", "msg3")
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "r-steer", MsgID: "steer"})
	rpc.errs["turn/steer"] = errors.New("lost native response")
	if err = b.Send(ctx, handoffThread, "steer"); err == nil {
		t.Fatal("expected uncertain steer")
	}
	submit("ambiguous", "msg4")
	delete(rpc.errs, "turn/steer")
	rpc.results["turn/steer"] = json.RawMessage(`{"turnId":"ambiguous"}`)
	if err = b.Send(ctx, handoffThread, "steer"); err != nil {
		t.Fatal(err)
	}
	submit("failed", "failed")
	rpc.errs["turn/start"] = errors.New("lost acknowledgement")
	if err = b.startTurn(withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "missing", MsgID: "not-accepted"}), handoffThread, handoffPrompt, protocol.SessionConfig{}); err == nil {
		t.Fatal("expected missing ACK")
	}
	state, err := c.readState()
	if err != nil {
		t.Fatal(err)
	}
	if state.Dispatch == nil || len(state.Dispatch.Inputs) != 5 {
		t.Fatalf("handoff omitted accepted inputs: %+v", state.Dispatch)
	}
	raw, err := os.ReadFile(statePath)
	if err != nil || strings.Contains(string(raw), "PRIVATE") || strings.Contains(string(raw), "not-accepted") {
		t.Fatal("sensitive or unconfirmed data entered handoff")
	}
	stop(c) // no graceful state save
	fresh := func(t *testing.T, state *daemon.CodexAppServerState, account, endpoint string, history []json.RawMessage, observer bool) []protocol.DaemonEvent {
		t.Helper()
		next := manager(account)
		if observer {
			next.sessions[handoffThread].Source = "observer"
			next.sessions[handoffThread].Agent = adapter.AgentCodexDesktop
			next.sessions[handoffThread].ControlMode = protocol.ControlLegacyReadOnly
		}
		c2 := newCodexCoordinator(next)
		c2.statePath = filepath.Join(t.TempDir(), "listener.state")
		if err := daemon.WriteCodexAppServerStateAt(c2.statePath, state); err != nil {
			t.Fatal(err)
		}
		native := newFakeCodexRuntimeClient()
		native.results["thread/resume"] = json.RawMessage(fmt.Sprintf(`{"thread":{"id":%q,"cwd":"/fixture","status":{"type":"idle"}}}`, handoffThread))
		page, err := json.Marshal(map[string]any{"data": history})
		if err != nil {
			t.Fatal(err)
		}
		native.results["thread/turns/list"] = page
		c2.adopt = func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error) {
			// A new daemon inherits the listener identity, not the previous
			// client's synchronization state or owned descriptors.
			return &codexAppServerRuntime{
				PID: pid, ProcessStartIdentity: birth, ProcessExecutable: runtime.ProcessExecutable,
				Endpoint: endpoint, RemoteURI: runtime.RemoteURI, Client: native,
			}, nil
		}
		if _, err := c2.ensureStarted(context.Background(), "/fixture/codex", "1", caps); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { stop(c2) })
		c2.subscriptionWG.Wait()
		events := drainEvents(next.outputCh)
		for i := range events {
			if events[i].Type == protocol.EventTypeTurnStatus && !next.ObserveTurnStatusEvent(events[i]) {
				t.Fatal("recovered terminal dropped by outgoing filter")
			}
			next.EnrichOutgoingEvent(&events[i])
		}
		return events
	}
	history := []json.RawMessage{handoffTurn("first", "msg1"), handoffTurn("unmanaged", "msg1"), handoffTurn("uncertain", "msg3"), handoffTurn("ambiguous", "msg4"), handoffTurn("later", "msg2"), handoffTurn("failed", "different-client")}
	events := fresh(t, state, "owner", runtime.Endpoint, history, false)
	count := map[string]int{}
	for _, ev := range events {
		p := ev.MemorySource
		if ev.Type != protocol.EventTypeTurnStatus {
			if p != nil && (p.LineageComplete || p.AcceptedInputEventID != "") {
				t.Fatal("historical item inherited ACK authority", ev.Type, p)
			}
			continue
		}
		count[ev.SourceTurnID]++
		if p == nil || !ev.Resync {
			t.Fatalf("missing recovered receipt: %+v", ev)
		}
		switch ev.SourceTurnID {
		case "first", "later":
			if ev.SourceTurnID == "first" {
				replay := ev
				replay.Resync = false
				a, _ := json.Marshal(original)
				b, _ := json.Marshal(replay)
				if string(a) != string(b) {
					t.Fatalf("replay changed original transport event: %s vs %s", a, b)
				}
			}
			msg := "msg1"
			if ev.SourceTurnID == "later" {
				msg = "msg2"
			}
			if !p.LineageComplete || !strings.HasPrefix(p.EventID, "codex-dialogue-v1:") || p.AcceptedInputEventID != protocol.MemoryInputEventID(handoffThread, "request-"+msg, msg) {
				t.Fatal("not the exact accepted input", p)
			}
		case "ambiguous", "uncertain", "failed":
			reasons := map[string]string{"ambiguous": "codex_input_unconfirmed", "uncertain": "dispatch_unconfirmed", "failed": "codex_input_unconfirmed"}
			if p.LineageComplete || p.SkillState != "unknown" || p.SourceGapReason != reasons[ev.SourceTurnID] || ev.SourceTurnID != "failed" && p.AcceptedInputEventID != "" {
				t.Fatal("invalid certificate for ambiguous/uncertain native input", p)
			}
		default:
			t.Fatal("created receipt for unmanaged turn", ev)
		}
	}
	if len(count) != 5 {
		t.Fatalf("wrong terminal inventory: %v", count)
	}
	for _, tc := range []string{"foreign_account", "runtime_replaced", "expired", "revoked", "observer", "invalid_root", "duplicate", "missing_handoff", "wrong_native_client"} {
		t.Run(tc, func(t *testing.T) {
			var s daemon.CodexAppServerState
			if err := json.Unmarshal(raw, &s); err != nil {
				t.Fatal(err)
			}
			ep, account := runtime.Endpoint, "owner"
			switch tc {
			case "foreign_account":
				account = "other"
			case "runtime_replaced":
				ep = "/replacement.sock"
			case "expired":
				for i := range s.Dispatch.Inputs {
					s.Dispatch.Inputs[i].AcceptedAt = time.Now().Add(-2 * codexDispatchHandoffTTL)
				}
			case "revoked":
				s.Threads = nil
			case "invalid_root":
				s.Dispatch.Inputs[0].RootID = protocol.MemoryInputEventID("wrong", "r", "m")
			case "duplicate":
				s.Dispatch.Inputs = append(s.Dispatch.Inputs, s.Dispatch.Inputs[0])
			case "missing_handoff":
				s.Dispatch = nil
			}
			frames := fresh(t, &s, account, ep, []json.RawMessage{handoffTurn("first", "wrong")}, tc == "observer")
			for _, e := range frames {
				if e.MemorySource != nil && e.MemorySource.LineageComplete {
					t.Fatal("invalid replay upgraded", tc, e.MemorySource)
				}
				if tc != "wrong_native_client" && e.Type == protocol.EventTypeTurnStatus {
					t.Fatal("unexpected terminal without exact binding", tc)
				}
			}
		})
	}
}

func TestCodexDispatchHandoffWithholdsUnpersistedCertificate(t *testing.T) {
	b, rpc := nativeMemoryCodexBackend(t)
	c := b.coord
	// Same-process shared listener, with the regular native ACK path.
	b.sm.SetMemoryDispatchOwner("relay", "account", "host")
	c.mu.Lock()
	c.runtime.PrivateStdio = false
	c.runtime.Endpoint = filepath.Join(t.TempDir(), "fixture.sock")
	c.runtime.RemoteURI = "unix://" + c.runtime.Endpoint
	c.mu.Unlock()
	c.markSubscribed("session")
	rpc.results["turn/start"] = json.RawMessage(`{"turn":{"id":"turn"}}`)
	ctx := withUserMessageCorrelation(context.Background(), userMessageCorrelation{RequestID: "r", MsgID: "msg"})
	if err := b.startTurn(ctx, "session", handoffPrompt, protocol.SessionConfig{}); err != nil {
		t.Fatal(err)
	}
	drainEvents(b.sm.outputCh)
	originalPath := c.statePath
	initial, err := daemon.ReadCodexAppServerStateAt(originalPath)
	if err != nil || initial.Dispatch == nil || len(initial.Dispatch.Inputs) != 1 || initial.Dispatch.Inputs[0].CertificateID != "" {
		t.Fatal("initial durable ACK missing", err)
	}
	blocker := filepath.Join(t.TempDir(), "regular-file")
	if err = os.WriteFile(blocker, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	c.statePath = filepath.Join(blocker, "listener.state")
	c.mu.Unlock()
	raw, _ := json.Marshal(map[string]any{"threadId": "session", "turn": handoffTurn("turn", "msg")})
	c.projectLive(newCodexProjection(b.generation), codexNotification("turn/completed", string(raw)))
	var lifecycle bool
	for _, event := range drainEvents(b.sm.outputCh) {
		if event.Type == protocol.EventTypeTurnStatus && event.TurnStatus == protocol.TurnStateCompleted {
			if !b.sm.ObserveTurnStatusEvent(event) {
				t.Fatal("ordinary terminal was dropped")
			}
			b.sm.EnrichOutgoingEvent(&event)
			if event.MemorySource == nil || event.MemorySource.LineageComplete || event.MemorySource.SkillState != "unknown" {
				t.Fatal("uncertain terminal acquired a certificate", event.MemorySource)
			}
			lifecycle = true
		}
	}
	if !lifecycle {
		t.Fatal("failed fingerprint write suppressed native completion")
	}
	c.mu.Lock()
	c.statePath = originalPath
	c.mu.Unlock()
	different := json.RawMessage(strings.Replace(string(raw), handoffAnswer, "mutated answer", 1))
	if p := c.completedDialogueReceipt(b.generation, "session", different); p != nil {
		t.Fatal("replaced first pending fingerprint", p)
	}
	proof := c.completedDialogueReceipt(b.generation, "session", raw)
	if proof == nil || !proof.LineageComplete {
		t.Fatal("exact retry lost original certificate")
	}
	state, err := c.readState()
	if err != nil || state.Dispatch == nil || len(state.Dispatch.Inputs) != 1 || state.Dispatch.Inputs[0].CertificateID != proof.EventID {
		t.Fatal("fingerprint was not durable before publication", err)
	}
	c.mu.Lock()
	c.restoreDialogueInputsLocked(state)
	c.mu.Unlock()
	if p := c.completedDialogueReceipt(b.generation, "session", different); p != nil {
		t.Fatal("restart certified changed inventory", p)
	}
}

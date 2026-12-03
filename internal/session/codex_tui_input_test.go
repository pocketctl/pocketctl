//go:build darwin || linux

package session

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

const tuiRequestFixture = `{"threadId":"session","clientUserMessageId":"client-1","input":[{"type":"text","text":"hello","text_elements":[]}]}`
const tuiAckFixture = `{"turn":{"id":"turn-1"}}`
const tuiItemFixture = `{"threadId":"session","turnId":"turn-1","item":{"type":"userMessage","id":"u","clientId":"client-1","content":[{"type":"text","text":"hello","text_elements":[]}]}}`
const tuiTerminalFixture = `{"threadId":"session","turn":{"id":"turn-1","status":"completed","itemsView":"full","items":[{"type":"userMessage","id":"u","clientId":"client-1","content":[{"type":"text","text":"hello"}]},{"type":"agentMessage","id":"a","phase":"final_answer","text":"answer"}]}}`

func newTUIReceiptFixture(t *testing.T) *codexCoordinator {
	c := newCodexCoordinator(NewSessionManager(make(chan protocol.DaemonEvent, 128)))
	c.generation = 3
	socket := t.TempDir() + "/fixture.sock"
	c.runtime = &codexAppServerRuntime{Client: newFakeCodexRuntimeClient(), Endpoint: socket, RemoteURI: "unix://" + socket}
	c.admissionProbe = func(id string) bool { return id == "session" }
	return c
}

func TestTUIReceiptOnNativeItemBeforeAndAfterACK(t *testing.T) {
	for _, before := range []bool{true, false} {
		c := newTUIReceiptFixture(t)
		p := newCodexProjection(3)
		done := c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")
		if done == nil {
			t.Fatal("first turn on new thread was ignored")
		}
		itemDone := make(chan struct{})
		item := func() { c.projectLive(p, codexNotification("item/completed", tuiItemFixture)); close(itemDone) }
		if before {
			go item()
		}
		done(json.RawMessage(tuiAckFixture))
		done(json.RawMessage(tuiAckFixture))
		if !before {
			item()
		}
		<-itemDone
		root := findEvents(drainEvents(c.sm.outputCh), "user_text")
		if len(root) != 1 || root[0].MemorySource == nil || root[0].MemorySource.EventID != protocol.MemoryInputEventID("session", root[0].RequestID, "client-1") || root[0].PartID != "u" || root[0].MsgID != "client-1" || root[0].RequestID != "codex-tui:"+dialogueSHA("session\x00turn-1\x00client-1") || strings.HasPrefix(root[0].EventID, "native-input:") {
			t.Fatalf("expected one native event bearing the accepted input: %+v", root)
		}
		receipt := c.completedDialogueReceipt(3, "session", json.RawMessage(tuiTerminalFixture))
		if receipt == nil || receipt.ParentInvocationID != root[0].MemorySource.EventID || !receipt.LineageComplete {
			t.Fatalf("invalid final receipt: %+v", receipt)
		}
	}
}

func TestTUIRequestRejectsUnboundOrNonOrdinaryInputs(t *testing.T) {
	for _, request := range []string{
		strings.Replace(tuiRequestFixture, "client-1", "", 1),
		strings.Replace(tuiRequestFixture, "hello", "/skill", 1),
		strings.Replace(tuiRequestFixture, "hello", "$skill", 1),
		strings.Replace(tuiRequestFixture, `"text_elements":[]`, `"role":"developer"`, 1),
		strings.Replace(tuiRequestFixture, `"text_elements":[]`, `"text_elements":[{}]`, 1),
		strings.Replace(tuiRequestFixture, `}]}`, `},{"type":"skill","name":"s"}]}`, 1),
		strings.Replace(tuiRequestFixture, `}]}`, `},{"type":"localImage","path":"/tmp/x"}]}`, 1),
		strings.Replace(tuiRequestFixture, `"input":`, `"additionalContext":[{}],"input":`, 1),
		strings.Replace(tuiRequestFixture, `"input":`, `"toolOutput":"result","input":`, 1),
		strings.Replace(tuiRequestFixture, `"input":`, `"cwd":"/other","input":`, 1),
		strings.Replace(tuiRequestFixture, `"input":`, `"parentTurnId":"parent","input":`, 1),
	} {
		c := newTUIReceiptFixture(t)
		done := c.beginTUIRequest(3, "turn/start", json.RawMessage(request), "/tmp")
		if done != nil {
			done(json.RawMessage(tuiAckFixture))
		}
		if len(c.dialogueInputs) != 0 {
			t.Fatalf("promoted request %s", request)
		}
	}
	for _, ack := range []string{"", "{}", `{"turn":{}}`, `{"turnId":"turn-1"}`} {
		c := newTUIReceiptFixture(t)
		c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(ack))
		if len(c.dialogueInputs) != 0 {
			t.Fatalf("promoted incomplete ack %s", ack)
		}
	}
}

func TestTUIMixedInputsAndExpiredGeneration(t *testing.T) {
	c := newTUIReceiptFixture(t)
	start := c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")
	steer := c.beginTUIRequest(3, "turn/steer", json.RawMessage(`{"threadId":"session","expectedTurnId":"turn-1","input":[{"type":"skill","name":"s"}]}`), "/tmp")
	start(json.RawMessage(tuiAckFixture))
	steer(nil)
	if len(c.dialogueInputs) != 0 {
		t.Fatal("concurrent nonordinary steer admitted a root")
	}

	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	c.fenceUntrustedTUIRequest(3, "turn/steer", json.RawMessage(`{"threadId":"session","expectedTurnId":"turn-1"}`))(nil)
	if p := c.completedDialogueReceipt(3, "session", json.RawMessage(tuiTerminalFixture)); p != nil && p.LineageComplete {
		t.Fatal("unattributed steer retained final certificate")
	}

	c = newTUIReceiptFixture(t)
	start = c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")
	c.generation++
	start(json.RawMessage(tuiAckFixture))
	if len(c.dialogueInputs) != 0 {
		t.Fatal("old generation attached receipt")
	}
}

func TestTUIRejectsReusedMessageIdentityAcrossNativeTurns(t *testing.T) {
	c := newTUIReceiptFixture(t)
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(strings.Replace(tuiAckFixture, "turn-1", "turn-2", 1)))
	p := newCodexProjection(3)
	for _, id := range []string{"turn-1", "turn-2"} {
		c.projectLive(p, codexNotification("item/completed", strings.Replace(tuiItemFixture, "turn-1", id, 1)))
		for _, ev := range findEvents(drainEvents(c.sm.outputCh), "user_text") {
			if ev.MsgID != "" || ev.MemorySource != nil && ev.MemorySource.LineageComplete {
				t.Fatalf("trusted ambiguous client identity: %+v", ev)
			}
		}
	}
}

func TestTUIRejectsStartOverlappingUnattributedMutation(t *testing.T) {
	c := newTUIReceiptFixture(t)
	first := c.fenceUntrustedTUIRequest(3, "thread/inject_items", json.RawMessage(`{"threadId":"session","items":[]}`))
	second := c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")
	first(nil)
	second(json.RawMessage(tuiAckFixture))
	if len(c.dialogueInputs) != 0 {
		t.Fatal("overlapping untrusted writer accepted as independent")
	}
}

func TestTUIOrdinaryStockTurnStart(t *testing.T) {
	params := `{"threadId":"session","clientUserMessageId":"client-1","input":[{"type":"text","text":"hello","text_elements":[]}],"turnTrigger":"user","cwd":"/tmp","approvalPolicy":"on-request","model":"fixture","serviceTier":"default","collaborationMode":{"mode":"default","settings":{"model":"fixture","reasoning_effort":null,"developer_instructions":null}},"additionalContext":null}`
	for _, tc := range []struct {
		params   string
		accepted bool
	}{
		{params, true},
		{strings.Replace(params, `"developer_instructions":null`, `"developer_instructions":"extra"`, 1), false},
		{strings.Replace(params, `"settings":{`, `"settings":{"unknown":{},`, 1), false},
		{strings.Replace(params, `"turnTrigger":"user"`, `"turnTrigger":"agent"`, 1), false},
		{strings.Replace(params, `"mode":"default"`, `"mode":"plan"`, 1), false},
	} {
		c := newTUIReceiptFixture(t)
		c.beginTUIRequest(3, "turn/start", json.RawMessage(tc.params), "/tmp")(json.RawMessage(tuiAckFixture))
		if (len(c.dialogueInputs) > 0) != tc.accepted {
			t.Fatalf("unexpected admission: %s", tc.params)
		}
	}
}

func TestTUIConsumedClientIDCannotProduceSecondRoot(t *testing.T) {
	c := newTUIReceiptFixture(t)
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	if p := c.completedDialogueReceipt(3, "session", json.RawMessage(tuiTerminalFixture)); p == nil || !p.LineageComplete {
		t.Fatal("missing fixture certificate")
	}
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(strings.Replace(tuiAckFixture, "turn-1", "turn-2", 1)))
	if _, ok := c.dialogueInputs[codexDialogueKey{"session", "turn-2"}]; ok {
		t.Fatal("client ID reused after terminal consumption")
	}
}

func TestTUIFirstSubscriptionHydratesOnlyAckedNativeTurn(t *testing.T) {
	c := newTUIReceiptFixture(t)
	done := c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")
	done(json.RawMessage(tuiAckFixture))
	var raw struct {
		Turn json.RawMessage `json:"turn"`
	}
	if err := json.Unmarshal([]byte(tuiTerminalFixture), &raw); err != nil {
		t.Fatal(err)
	}
	old := json.RawMessage(strings.NewReplacer("turn-1", "old", "client-1", "old-client").Replace(string(raw.Turn)))
	p := newCodexProjection(3)
	c.hydrateTurns("session", []json.RawMessage{old, raw.Turn}, "", p)
	events := drainEvents(c.sm.outputCh)
	users := findEvents(events, "user_text")
	if len(users) != 2 || users[0].MemorySource != nil || users[1].MemorySource == nil || users[1].MsgID != "client-1" || !users[1].Resync {
		t.Fatalf("unexpected hydrated inputs: %+v", users)
	}
	var matched bool
	for _, e := range events {
		if e.Type == protocol.EventTypeTurnStatus && e.MemorySource != nil && e.MemorySource.ParentInvocationID == users[1].MemorySource.EventID && e.MemorySource.LineageComplete {
			matched = true
		}
	}
	if !matched {
		t.Fatal("first completed native turn lost its certificate during subscription")
	}
}

func TestTUINoReceiptForAdmissionRollbackUnknown(t *testing.T) {
	c := newTUIReceiptFixture(t)
	c.admissionProbe = func(string) bool { return false }
	c.admissionDisabled = true
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	p := newCodexProjection(3)
	c.projectLive(p, codexNotification("item/completed", tuiItemFixture))
	for _, u := range findEvents(drainEvents(c.sm.outputCh), "user_text") {
		if u.MemorySource != nil {
			t.Fatal("admission rollback authenticated unknown thread")
		}
	}
	if receipt := c.completedDialogueReceipt(3, "session", json.RawMessage(tuiTerminalFixture)); receipt != nil {
		t.Fatal("admission rollback certified unknown thread output")
	}
}

func TestTUIAcceptedBeforeSubscriptionRestoresOnlyInOriginalScope(t *testing.T) {
	socket := t.TempDir() + "/shared.sock"
	setup := func(owner string) *codexCoordinator {
		c := newTUIReceiptFixture(t)
		c.runtime.Endpoint, c.runtime.RemoteURI = socket, "unix://"+socket
		c.runtime.PID, c.runtime.ProcessStartIdentity = 123, "fixture"
		c.statePath = t.TempDir() + "/state.json"
		c.sm.SetMemoryDispatchOwner("fixture", owner, "host")
		return c
	}
	c := setup("owner")
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	if h := c.dialogueHandoffLocked(nil); h != nil && len(h.Inputs) > 0 {
		t.Fatal("unregistered thread in durable handoff")
	}
	c.markSubscribed("session")
	h := c.dialogueHandoffLocked([]string{"session"})
	if h == nil || len(h.Inputs) != 1 || !h.Inputs[0].TUI {
		t.Fatalf("registered first input missing: %+v", h)
	}
	for _, owner := range []string{"owner", "unrelated"} {
		resumed := setup(owner)
		resumed.markSubscribed("session")
		resumed.restoreDialogueInputsLocked(&daemon.CodexAppServerState{Dispatch: h})
		resumed.projectHistorical(newCodexProjection(3), codexNotification("item/completed", tuiItemFixture))
		users := findEvents(drainEvents(resumed.sm.outputCh), "user_text")
		if len(users) != 1 || (users[0].MemorySource != nil) != (owner == "owner") {
			t.Fatalf("scope %s: %+v", owner, users)
		}
	}
}

func TestTUIOpaqueMutationFencesOnlyOverlappingWork(t *testing.T) {
	c := newTUIReceiptFixture(t)
	submit := func(thread, client, turn string) {
		t.Helper()
		body := strings.NewReplacer("session", thread, "client-1", client).Replace(tuiRequestFixture)
		c.beginTUIRequest(3, "turn/start", json.RawMessage(body), "/tmp")(json.RawMessage(strings.Replace(tuiAckFixture, "turn-1", turn, 1)))
	}
	submit("session", "first", "a")
	pinned := c.dialogueInputs[codexDialogueKey{"session", "a"}]
	pinned.certificateID = "pinned"
	pinned.durableCertificate = true
	c.dialogueInputs[codexDialogueKey{"session", "a"}] = pinned
	submit("second", "client-2", "b")
	pending := c.beginTUIRequest(3, "turn/start", json.RawMessage(strings.Replace(tuiRequestFixture, "session", "third", 1)), "/tmp")
	backend := newCodexAppServerBackend(c.sm, c, c.runtime.Client, 3)
	before, releaseBefore := backend.watchTUIOverlap("other")
	defer releaseBefore()
	done := c.invalidateTUIObservation(3)
	during, releaseDuring := backend.watchTUIOverlap("new")
	defer releaseDuring()
	submit("fourth", "client-4", "d")
	done(nil)
	pending(json.RawMessage(tuiAckFixture))
	submit("fifth", "client-5", "e")
	if !before.uncertain || !during.uncertain {
		t.Fatal("daemon write crossed unrecognized mutation without fence")
	}
	if p := c.dialogueInputs[codexDialogueKey{"session", "a"}]; p.uncertain || p.ambiguous || p.certificateID != "pinned" {
		t.Fatal("opaque mutation rewrote finished receipt")
	}
	if !c.dialogueInputs[codexDialogueKey{"second", "b"}].uncertain {
		t.Fatal("existing unfinished receipt unfenced")
	}
	if _, ok := c.dialogueInputs[codexDialogueKey{"third", "turn-1"}]; ok {
		t.Fatal("accepted in-flight submit after opaque mutation")
	}
	if _, ok := c.dialogueInputs[codexDialogueKey{"fourth", "d"}]; ok {
		t.Fatal("accepted concurrent submit during opaque forward")
	}
	if _, ok := c.dialogueInputs[codexDialogueKey{"fifth", "e"}]; !ok {
		t.Fatal("unrelated subsequent submit lost its proof")
	}
}

func TestTUIEpochLossAfterACKSurvivesRestart(t *testing.T) {
	c := newTUIReceiptFixture(t)
	c.runtime.PID, c.runtime.ProcessStartIdentity = 123, "fixture"
	c.sm.SetMemoryDispatchOwner("fixture", "owner", "host")
	c.statePath = t.TempDir() + "/state.json"
	c.markSubscribed("session")
	c.beginTUIRequest(3, "turn/start", json.RawMessage(tuiRequestFixture), "/tmp")(json.RawMessage(tuiAckFixture))
	h := c.dialogueHandoffLocked([]string{"session"})
	if h == nil || len(h.Inputs) != 1 {
		t.Fatal("missing initial receipt")
	}
	if err := os.WriteFile(c.runtime.Endpoint+".tui-epoch", []byte("lost-observation"), 0600); err != nil {
		t.Fatal(err)
	}
	c.restoreDialogueInputsLocked(&daemon.CodexAppServerState{Dispatch: h})
	c.projectHistorical(newCodexProjection(3), codexNotification("item/completed", tuiItemFixture))
	for _, u := range findEvents(drainEvents(c.sm.outputCh), "user_text") {
		if u.MemorySource != nil {
			t.Fatalf("restored input crossed lost observation: %+v", u)
		}
	}
	p, _ := c.completedDialogueReceiptAt(3, "session", json.RawMessage(tuiTerminalFixture), true, time.Now())
	if p != nil && (p.LineageComplete || p.AcceptedInputEventID != "") {
		t.Fatalf("restored terminal crossed lost observation: %+v", p)
	}
}

func TestTUIBoundedRecentIDsDoNotDisableLaterSubmissions(t *testing.T) {
	r := new(codexAppServerRuntime)
	for i := range 17000 {
		if !r.rememberTUIClientID("session", fmt.Sprint(i)) {
			t.Fatalf("stopped at %d", i)
		}
	}
	if r.rememberTUIClientID("session", "16999") || !r.rememberTUIClientID("session", "0") || len(r.tuiInputs) > 512 {
		t.Fatal("invalid bounded replay window")
	}
	if codexTUIRequestID("session", "first", "0") == codexTUIRequestID("session", "last", "0") {
		t.Fatal("two native turns shared root identity after eviction")
	}
}

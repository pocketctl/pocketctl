package session

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

// Model the same completed turn first seen in the rollout and then hydrated by
// a new managed runtime. Transport sequence and generation are fixture inputs,
// not an ordering inferred from the event IDs.
func TestCodexGenerationOverlap(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("CODEX_HOME", dir)
	t.Setenv("POCKETCTL_PILOT_RUNTIME", filepath.Join(dir, "fixture"))
	path := filepath.Join("testdata", "generation.jsonl")
	read := func() []protocol.DaemonEvent {
		r, err := watcher.NewCodexObserverJSONLTailerFromStart(path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		events, _, err := r.TailNewLines()
		if err != nil {
			t.Fatal(err)
		}
		var out []protocol.DaemonEvent
		for _, e := range events {
			if e.Type == "turn_status" || e.Type == "agent_text" {
				out = append(out, e)
			}
		}
		return out
	}
	first := read()
	again := read()
	if len(first) != 4 || len(again) != 4 {
		t.Fatalf("rollout count %d/%d", len(first), len(again))
	}
	for i, e := range first {
		if e.EventID == "" || e.EventID != again[i].EventID {
			t.Fatalf("unstable %d %s", i, e.EventID)
		}
	}
	const item = `{"id":"answer-a","type":"agentMessage","text":"fixture answer","phase":"final_answer"}`
	usage := codexNotification("thread/tokenUsage/updated", `{"threadId":"thread-a","turnId":"native-a","tokenUsage":{"last":{"inputTokens":7,"cachedInputTokens":2,"outputTokens":3,"totalTokens":10},"total":{"totalTokens":10}}}`)
	final := codexNotification("item/completed", `{"threadId":"thread-a","turnId":"native-a","item":`+item+`}`)
	p := newCodexProjection(2)
	u, f := p.ProjectHistorical(usage), p.ProjectHistorical(final)
	if len(u) != 1 || len(f) != 1 || len(p.ProjectHistorical(usage)) != 0 || len(p.ProjectHistorical(final)) != 0 {
		t.Fatal("native duplicate")
	}
	bindHistoryCompletion(&f[0], completedHistoryPart("completed", nil, []json.RawMessage{json.RawMessage(item)}))
	if len(f[0].CodexHistoryCompletion) != 64 || f[0].Text != first[1].Text || first[0].TurnStatus != "running" || first[3].TurnStatus != "completed" {
		t.Fatal("answer or lifecycle mismatch")
	}
	if first[2].UsageMeta == nil || first[2].UsageMeta.Mode != "cumulative" || first[2].UsageMeta.SourceUsageID != "" ||
		u[0].UsageMeta == nil || u[0].UsageMeta.Mode != "delta" || u[0].UsageMeta.SourceUsageID == "" || !u[0].Resync || !f[0].Resync {
		t.Fatal("mirror must remain distinct from native usage")
	}
	restarted := newCodexProjection(3)
	replay := restarted.ProjectHistorical(usage)
	if len(replay) != 1 || replay[0].UsageMeta == nil || replay[0].UsageMeta.SourceUsageID != u[0].UsageMeta.SourceUsageID {
		t.Fatal("new projection changed usage attribution")
	}
	// A changed native snapshot must remain distinguishable for the reader.
	changed := strings.Replace(item, "fixture answer", "different answer", 1)
	conflict := restarted.ProjectHistorical(codexNotification("item/completed", `{"threadId":"thread-a","turnId":"native-a","item":`+changed+`}`))
	if len(conflict) != 1 || strings.TrimPrefix(conflict[0].EventID, "codex:3:") == strings.TrimPrefix(f[0].EventID, "codex:2:") {
		t.Fatal("conflicting native snapshot hidden")
	}
	events := append(first, u[0], f[0])
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 32))
	for i, e := range events {
		if e.Type == "turn_status" && !sm.ObserveTurnStatusEvent(e) {
			t.Fatal("first lifecycle rejected")
		}
		sm.EnrichOutgoingEvent(&e)
		if e.TurnID != logicalCodexTurnID("thread-a", "native-a") || e.SourceTurnID != "native-a" || e.SessionID != "thread-a" {
			t.Fatalf("identity %d %s", i, e.EventID)
		}
		e.Seq = []int64{3, 5, 6, 7, 3, 5}[i]
		raw, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("fixture-row %s", raw)
	}
}

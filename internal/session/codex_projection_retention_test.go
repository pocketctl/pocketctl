package session

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestCodexCommandPrefixAfterCompletion(t *testing.T) {
	p := newCodexProjection(1)
	delta := func(s string) (string, string, string) {
		t.Helper()
		input, _ := json.Marshal(map[string]string{"threadId": "s", "turnId": "t", "itemId": "i", "delta": s})
		events := p.projectDelta(nil, "tool_result", input)
		e := events[len(events)-1]
		if e.Output != s || e.Final {
			t.Fatal("delta changed")
		}
		return e.StreamID, e.EventID, e.PreviousEventID
	}
	stream, first, _ := delta("abc")
	_, prev, parent := delta("猫")
	if parent != first {
		t.Fatal("broken delta chain")
	}
	item := codexThreadItem{ID: "i", Status: "completed"}
	finish := func(value string) (string, string) {
		t.Helper()
		e := p.finalToolResult("s", "t", item, "command", "commandExecution", value, nil)
		if e.PreviousEventID != prev || e.Output != value || e.ContentHash != digest([]byte(value)) || !e.Final {
			t.Fatal("invalid final output")
		}
		state := p.parts[p.partKey("s", "t", "i", "tool_result")]
		if state.text != "" {
			t.Error("completed tool retained its output")
		}
		return e.StreamID, e.EventID
	}
	id, final := finish("abc猫!")
	if id != stream {
		t.Fatal("suffix started a new stream")
	}
	id, prev, parent = delta("x")
	if id != stream || parent != final {
		t.Fatal("late delta lost predecessor")
	}
	id, prev = finish("abc猫!xy")
	if id != stream {
		t.Fatal("late suffix changed stream")
	}
	id, prev = finish("ABC猫!xy")
	if id == stream {
		t.Fatal("missed correction to compacted prefix")
	}
	corrected := id
	id, prev, parent = delta("z")
	if id != corrected || parent == "" {
		t.Fatal("lost correction")
	}
	id, prev = finish("ABC猫!xyZ")
	if id == corrected {
		t.Fatal("missed correction to delta after final")
	}
	id, _ = finish("")
	if id == "" {
		t.Fatal("empty correction lost identity")
	}
}

func TestCodexHistoryRetainsBoundedFinalBodies(t *testing.T) {
	for _, typ := range []string{"agentMessage", "commandExecution"} {
		t.Run(typ, func(t *testing.T) {
			p := newCodexProjection(1)
			field := "text"
			if typ == "commandExecution" {
				field = "aggregatedOutput"
			}
			body := strings.Repeat("x", 32<<10)
			for i := 0; i < 256; i++ {
				raw := fmt.Sprintf(`{"threadId":"s","turnId":"t%d","item":{"type":"%s","id":"i","%s":"%s","status":"completed"}}`, i, typ, field, body)
				p.ProjectHistorical(codexNotification("item/completed", raw))
				p.ProjectHistorical(codexNotification("turn/completed", fmt.Sprintf(`{"threadId":"s","turn":{"id":"t%d","status":"completed"}}`, i)))
			}
			total := 0
			for _, part := range p.parts {
				total += len(part.text)
			}
			if total > 4<<20 || (typ == "commandExecution" && total != 0) {
				t.Fatalf("retained %d bytes of finalized bodies", total)
			}
		})
	}
}

func BenchmarkCodexCommandOutputDeltas(b *testing.B) {
	raw := json.RawMessage(`{"threadId":"s","turnId":"t","itemId":"i","delta":"` + strings.Repeat("x", 128) + `"}`)
	output := strings.Repeat("x", 256<<10)
	item := codexThreadItem{ID: "i", Status: "completed"}
	b.ReportAllocs()
	b.SetBytes(int64(len(output)))
	for b.Loop() {
		p := newCodexProjection(1)
		for range 2048 {
			p.projectDelta(nil, "tool_result", raw)
		}
		p.finalToolResult("s", "t", item, "command", "commandExecution", output, nil)
	}
}

func TestCodexEvictedTextPreservesLateDeltaAndCorrection(t *testing.T) {
	p := newCodexProjection(7)
	original := p.finalText("s", "t", "i", "agent_text", "初始")
	for i := 0; i < codexRecentTextCount; i++ {
		p.finalText("other", "t", fmt.Sprint(i), "agent_text", "a")
	}
	if p.recentText.Len() != codexRecentTextCount || p.recentTextBytes != codexRecentTextCount {
		t.Fatal("recent text cache unbounded")
	}
	delta := func() (string, string, string) {
		t.Helper()
		events := p.projectDelta(nil, "agent_text", json.RawMessage(`{"threadId":"s","turnId":"t","itemId":"i","delta":"猫"}`))
		e := events[len(events)-1]
		if e.Text != "猫" {
			t.Fatal("late delta was lost")
		}
		return e.EventID, e.PreviousEventID, e.Snapshot
	}
	id, parent, snapshot := delta()
	key := p.partKey("s", "t", "i", "agent_text")
	if snapshot != "" || id != p.key("part", digest([]byte(key)), "2", digest([]byte("初始猫"))) || parent != original.EventID {
		t.Fatal("evicted prefix lost identity or exposed a partial snapshot")
	}
	final := p.finalText("s", "t", "i", "agent_text", "初始猫！")
	if final.StreamID != original.StreamID || final.SupersededStreamID != "" || final.PreviousEventID != id || final.Snapshot != "初始猫！" || !final.Replace {
		t.Fatal("matching completion failed to converge")
	}
	id, parent, snapshot = delta()
	if parent != final.EventID || snapshot != "初始猫！猫" {
		t.Fatal("fresh snapshot not restored")
	}
	corrected := p.finalText("s", "t", "i", "agent_text", "重写")
	if corrected.SupersededStreamID != final.StreamID || corrected.PreviousEventID != id || corrected.StreamID == final.StreamID || original.Snapshot != "初始" {
		t.Fatal("broken correction or mutated published snapshot")
	}
}

func TestCodexTextCacheReplacementAndOversize(t *testing.T) {
	p := newCodexProjection(1)
	for i := 1; i <= 40; i++ {
		p.finalText("s", "t", "i", "agent_reasoning", strings.Repeat("x", i))
		if p.recentTextBytes != i || p.recentText.Len() != 1 {
			t.Fatal("replacing the same item grew the cache")
		}
	}
	body := strings.Repeat("a", codexRecentTextBytes+1)
	final := p.finalText("s", "t", "i", "agent_reasoning", body)
	if final.Snapshot != body || p.recentTextBytes != 0 || p.recentText.Len() != 0 {
		t.Fatal("oversized body retained or truncated")
	}
	corrected := p.finalText("s", "t", "i", "agent_reasoning", "b"+body[1:])
	if corrected.StreamID == final.StreamID || corrected.SupersededStreamID != final.StreamID {
		t.Fatal("same-size correction lost after eviction")
	}
}

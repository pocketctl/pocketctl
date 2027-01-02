package session

import (
	"encoding/json"
	"testing"
)

func TestCodexHistoryCompletionBinding(t *testing.T) {
	raw := json.RawMessage(`{"id":"p","type":"agentMessage","text":"完成","phase":"final_answer"}`)
	items := []json.RawMessage{raw}
	for _, status := range []string{"", "failed", "interrupted", "inProgress", "other"} {
		if completedHistoryPart(status, nil, items) != "" {
			t.Fatal(status)
		}
	}
	if completedHistoryPart("completed", json.RawMessage("{}"), items) != "" || completedHistoryPart("completed", nil, append(items, raw)) != "" {
		t.Fatal("ambiguous history")
	}
	p := newCodexProjection(4)
	n := codexNotification("item/completed", `{"threadId":"s","turnId":"n","item":`+string(raw)+"}")
	got := p.ProjectHistorical(n)
	if len(got) != 1 {
		t.Fatal(got)
	}
	bindHistoryCompletion(&got[0], completedHistoryPart("completed", nil, items))
	if len(got[0].CodexHistoryCompletion) != 64 || got[0].TurnStatus != "" || got[0].Type != "agent_text" {
		t.Fatal(got)
	}
	t.Log(got[0].CodexHistoryCompletion)
	if len(p.ProjectHistorical(n)) != 0 {
		t.Fatal("replayed item")
	}
	p.Project(codexNotification("turn/started", `{"threadId":"s","turn":{"id":"new"}}`))
	for _, method := range []string{"turn/started", "turn/completed"} {
		if len(p.ProjectHistorical(codexNotification(method, `{"threadId":"s","turn":{"id":"n","status":"completed"}}`))) != 0 || p.activeTurn["s"] != "new" {
			t.Fatal("history disturbed new turn")
		}
	}
}

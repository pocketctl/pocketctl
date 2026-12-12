package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestComputerUseSessionGrant(t *testing.T) {
	for _, tc := range []struct {
		name, server, choices, fields string
		allow                         bool
	}{
		{"session", "cua_repl", `["session","always"]`, "{}", true},
		{"absent", "cua_repl", "null", "{}", false},
		{"always", "cua_repl", `["always"]`, "{}", false},
		{"malformed", "cua_repl", `"session"`, "{}", false},
		{"unrelated", "other", `["session"]`, "{}", false},
		{"form", "cua_repl", `["session"]`, `{"name":{"type":"string"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output := make(chan protocol.DaemonEvent, 16)
			client := newInteractionCodexClient()
			broker := newCodexInteractions(NewSessionManager(output), 1, client)
			params := fmt.Sprintf(`{"threadId":"th","turnId":"turn","serverName":%q,"mode":"form","_meta":{"persist":%s,"private":"secret"},"requestedSchema":{"type":"object","properties":%s}}`, tc.server, tc.choices, tc.fields)
			broker.Handle(codexServerRequest(t, "0", "mcpServer/elicitation/request", params))
			req := nextCodexEvent(t, output, "mcp_elicitation_request")
			body, _ := json.Marshal(req)
			if req.ElicitationSession != tc.allow || strings.Contains(string(body), "secret") {
				t.Fatalf("request %s", body)
			}
			resolve := func(action string) error {
				return broker.resolveMcpElicitation(context.Background(), "th", req.RequestID, action, json.RawMessage("{}"), "attempt1")
			}
			if resolve("always") == nil || resolve("accept_session") != nil && tc.allow {
				t.Fatal("wrong grant decision")
			}
			if !tc.allow {
				if !broker.HasPending("th") || len(client.responses) != 0 {
					t.Fatal("unsupported grant was consumed")
				}
				if err := resolve("accept"); err != nil {
					t.Fatal(err)
				}
			}
			if len(client.responses) != 1 {
				t.Fatal("expected one response")
			}
			expected := `{"action":"accept","content":{}}`
			if tc.allow {
				expected = `{"_meta":{"persist":"session"},"action":"accept","content":{}}`
			}
			if string(client.responses[0].result) != expected {
				t.Fatalf("result %s", client.responses[0].result)
			}
			resolved := nextCodexEvent(t, output, "mcp_elicitation_resolved")
			if resolved.InteractionAttemptID != "attempt1" || !resolved.Redacted || resolved.ElicitationSession != tc.allow || len(resolved.ElicitationContent) != 0 {
				t.Fatal("bad receipt")
			}
			if err := resolve("accept"); err == nil || len(client.responses) != 1 {
				t.Fatal("duplicate grant")
			}
		})
	}
}

func TestComputerUseToolProjection(t *testing.T) {
	for _, tc := range []struct{ server, code, err, want string }{
		{"cua_repl", `let app = await cua.getApp('Google Chrome');`, "", "desktop_ok"},
		{"cua_repl", `await cua.getBrowser({id:"chrome"})`, "", "chrome_ok"},
		{"cua_repl", `if(false) await cua.getBrowser({id:"chrome"})`, "", "tool_ok"},
		{"cua_repl", "", "The browser access host is unavailable", "browser_host_unavailable"},
		{"cua_repl", "", "Sky Computer Use native pipe startup failed", "desktop_pipe_failed"},
		{"cua_repl", "", "not approved", "denied"},
		{"cua_repl", "", "Local browser use is disabled in Work settings", "blocked"},
		{"cua_repl", "", "MCP server not ready", "plugin_unavailable"},
		{"cua_repl", "", "other error", "tool_failed"},
		{"other", "", "The browser access host is unavailable", ""},
	} {
		body, _ := json.Marshal(map[string]any{"threadId": "th", "turnId": "turn", "item": map[string]any{"id": "call", "type": "mcpToolCall", "server": tc.server, "tool": "js", "status": "completed", "arguments": map[string]string{"code": tc.code}, "result": map[string]any{"isError": tc.err != "", "content": []map[string]string{{"text": tc.err}, {"text": "The browser access host is unavailable"}}}}})
		events := newCodexProjection(1).Project(codexNotification("item/completed", string(body)))
		got := events[len(events)-1]
		if got.Type != "tool_result" || got.ComputerUse != tc.want || tc.server == "cua_repl" && ((got.CallMeta.Outcome == "failure") != (tc.err != "") || (got.Status == "failed") != (tc.err != "")) {
			t.Fatalf("want %s got %s %s %#v", tc.want, got.ComputerUse, got.Status, got.CallMeta)
		}
	}
}

func TestComputerUseConcurrentDecisions(t *testing.T) {
	output := make(chan protocol.DaemonEvent, 16)
	client := newInteractionCodexClient()
	broker := newCodexInteractions(NewSessionManager(output), 1, client)
	params := `{"threadId":"th","turnId":"turn","serverName":"cua_repl","mode":"form","_meta":{"persist":["session"]},"requestedSchema":{"type":"object","properties":{}}}`
	broker.Handle(codexServerRequest(t, "0", "mcpServer/elicitation/request", params))
	req := nextCodexEvent(t, output, "mcp_elicitation_request")
	gate := make(chan struct{})
	type outcome struct {
		attempt string
		err     error
	}
	attempts := make(chan outcome, 2)
	for _, action := range []string{"accept_session", "decline"} {
		go func(action string) {
			var content json.RawMessage
			if action == "accept_session" {
				content = json.RawMessage("{}")
			}
			<-gate
			attempts <- outcome{action, broker.resolveMcpElicitation(context.Background(), "th", req.RequestID, action, content, action)}
		}(action)
	}
	close(gate)
	first, second := <-attempts, <-attempts
	if first.err != nil {
		first, second = second, first
	}
	var elsewhere *ResolvedElsewhereError
	if first.err != nil || !errors.As(second.err, &elsewhere) || len(client.responses) != 1 {
		t.Fatalf("want one winner and one resolved elsewhere: %v, %v, replies=%d", first, second, len(client.responses))
	}
	evt := nextCodexEvent(t, output, "mcp_elicitation_resolved")
	if evt.InteractionAttemptID != first.attempt || evt.ElicitationSession != (first.attempt == "accept_session") {
		t.Fatalf("incorrect winning receipt: %v", evt)
	}
}

package session

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestComputerUseResultRevisionUsesOneSemanticIdentity(t *testing.T) {
	p := newCodexProjection(8)
	raw := func(ts int, result, failure string) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"ts":%d,"threadId":"s","turnId":"t","item":{"type":"mcpToolCall","server":"cua_repl","tool":"js","id":"call","status":"completed","arguments":{"code":"await cua.getBrowser({id:'chrome'})"},"result":%s,"error":%s}}`, ts, result, failure))
	}
	data := strings.Repeat("A", 1<<18)
	ok := `{"content":[{"type":"image","data":"` + data + `"}],"isError":false}`
	check := func(input json.RawMessage, output, kind, previous string) protocol.DaemonEvent {
		t.Helper()
		evs := p.projectItem("item/completed", input, false)
		if len(evs) == 0 {
			t.Fatal("missing result")
		}
		ev := evs[len(evs)-1]
		hash := digest([]byte(output))
		if ev.Type != "tool_result" || ev.Output != output || ev.ContentHash != hash || ev.TotalBytes != len(output) || ev.EventID != p.key("tool", "s", "t", "call", "completed", hash) || ev.PreviousEventID != previous || ev.ComputerUse != kind || !ev.ComputerUseStartMissing {
			t.Fatalf("wrong output identity or classification, kind=%q", ev.ComputerUse)
		}
		if ev.CallMeta == nil || (ev.CallMeta.Outcome == "failure") != (kind != "chrome_ok") || (ev.Status == "failed") != (kind != "chrome_ok") {
			t.Fatalf("incorrect outcome, kind=%s", kind)
		}
		// The result identity already includes status, result and error. Keeping
		// a second per-envelope digest wastes a full image scan and a seen key.
		if _, exists := p.seen[p.key("item/completed", "s", "t", "call", digest(input))]; exists {
			t.Error("kept redundant envelope identity")
		}
		return ev
	}
	first := check(raw(1, ok, "null"), ok, "chrome_ok", "")
	if got := p.projectItem("item/completed", raw(2, ok, "null"), true); len(got) != 0 {
		t.Fatal("timestamp-only replay")
	}
	bad := `{"content":[{"text":"user denied"},{"type":"image","data":"` + data + `"}],"isError":true}`
	second := check(raw(3, bad, "null"), bad, "denied", first.EventID)
	if second.StreamID == first.StreamID {
		t.Fatal("correction did not change stream identity")
	}
	failure := `{"message":"MCP server failed to start"}`
	third := check(raw(4, bad, failure), failure, "plugin_unavailable", second.EventID)
	if third.StreamID == second.StreamID {
		t.Fatal("error correction on previous stream")
	}
}

func TestComputerUseMetadataIgnoresOnlyOpaqueData(t *testing.T) {
	data := strings.Repeat("X", 64<<10)
	for _, tc := range []struct {
		name, result, want string
		shortened          bool
	}{
		{"images followed by error flag", `{"content":[{"text":"permission denied"},{"type":"image","data":"` + data + `"},{"data":"` + data + `","type":"image"}],"isError":true}`, "denied", true},
		{"text after data", `{"content":[{"data":"` + data + `","text":"MCP server not ready"}],"isError":true}`, "plugin_unavailable", true},
		{"escaped value", `{"content":[{"data":"` + data + `\"suffix","text":"disabled"}],"isError":true}`, "blocked", false},
		{"escaped data inside text", `{"content":[{"text":"not approved, \"data\":\"` + data + `\""}],"isError":true}`, "denied", false},
		{"ordinary text", `{"content":[{"text":"` + data + `The browser access host is unavailable"}],"isError":true}`, "browser_host_unavailable", false},
		{"spaced syntax", `{"content":[{"data": "` + data + `","text":"user declined"}],"isError":true}`, "denied", false},
		{"escaped field names", `{"content":[{"data":"` + data + `","te\u0078t":"user declined"}],"is\u0045rror":true}`, "denied", true},
		{"unknown error", `{"content":[{"data":"` + data + `"},{"text":"user denied"}],"isError":true}`, "tool_failed", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := json.RawMessage(tc.result)
			if !json.Valid(raw) {
				t.Fatal("invalid fixture")
			}
			projected := computerUseMetadata(raw)
			if !json.Valid(projected) || (len(projected) < len(raw)) != tc.shortened || string(raw) != tc.result {
				t.Fatal("corrupted result or diagnostic field")
			}
			got, failed := computerUseObservation(codexThreadItem{Result: raw, Status: "completed"})
			if !failed || got != tc.want {
				t.Fatalf("classification=%q failed=%v", got, failed)
			}
		})
	}
}

func TestComputerUseHistoryDoesNotAuthorizeRecovery(t *testing.T) {
	p := newCodexProjection(1)
	raw := `{"threadId":"s","turnId":"t","item":{"type":"mcpToolCall","server":"cua_repl","tool":"js","id":"call","status":"completed","result":{"content":[{"text":"Sky Computer Use native pipe startup failed"},{"type":"image","data":"` + strings.Repeat("A", 1<<18) + `"}],"isError":true}}}`
	historical := p.ProjectHistorical(codexNotification("item/completed", raw))
	if len(historical) != 1 || !historical[0].Resync || historical[0].ComputerUse != "desktop_pipe_failed" {
		t.Fatal("missing historical diagnostic")
	}
	var monitor computerUseMonitor
	monitor.observe(1, historical, time.Now())
	replay := p.Project(codexNotification("item/completed", strings.Replace(raw, "{", `{"ts":1,`, 1)))
	monitor.observe(1, replay, time.Now())
	if len(replay) != 0 || monitor.snapshot("s", 1) != (computerUseEvidence{}) {
		t.Fatal("history or replay produced live recovery evidence")
	}
	live := p.Project(codexNotification("item/completed", strings.Replace(raw, `"call"`, `"call2"`, 1)))
	monitor.observe(1, live, time.Now())
	if got := monitor.snapshot("s", 1); got.desktop != "unavailable" || got.unpaired != 1 {
		t.Fatal("lost live observation")
	}
}

func TestComputerUseOutputPreservesRawValue(t *testing.T) {
	for _, server := range []string{"cua_repl", "ordinary"} {
		for _, tc := range []struct{ name, fields, output string }{
			{"absent", "", ""},
			{"null", `,"result":null,"error":null`, "null"},
			{"escaped text", `,"result":  "a\\b\u003c\"c"  ,"error":null`, `"a\\b\u003c\"c"`},
			{"spaced object", `,"result":  { "isError": false, "content": [] }  `, `{ "isError": false, "content": [] }`},
			{"error takes precedence", `,"result":null,"error":  {"message":"user\u0020denied"} `, `{"message":"user\u0020denied"}`},
		} {
			t.Run(server+"/"+tc.name, func(t *testing.T) {
				p := newCodexProjection(3)
				raw := fmt.Sprintf(`{"threadId":"s","turnId":"t","item":{"id":"c","type":"mcpToolCall","status":"completed","tool":"js","server":%q%s}}`, server, tc.fields)
				events := p.Project(codexNotification("item/completed", raw))
				if len(events) == 0 {
					t.Fatal("missing projection")
				}
				ev := events[len(events)-1]
				hash := digest([]byte(tc.output))
				if ev.Output != tc.output || ev.TotalBytes != len(tc.output) || ev.ContentHash != hash || ev.EventID != p.key("tool", "s", "t", "c", "completed", hash) || (server == "ordinary" && (ev.ComputerUse != "" || ev.ComputerUseStartMissing)) {
					t.Fatal("raw output, digest or tool identity changed")
				}
			})
		}
	}
}

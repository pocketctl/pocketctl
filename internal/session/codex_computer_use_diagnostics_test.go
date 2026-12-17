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
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestComputerUseLaunchAndVersion(t *testing.T) {
	login := t.TempDir()
	home := filepath.Join(login, ".codex")
	root := filepath.Join(home, "plugins/cache/openai-bundled/unified-computer-use")
	manifest := filepath.Join(root, "26.1.3", ".codex-plugin")
	if err := os.MkdirAll(manifest, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(manifest, "plugin.json"), []byte(`{"version":"26.1.3"}`), 0600); err != nil {
		t.Fatal(err)
	}
	sm := &SessionManager{}
	const id = "unified-computer-use@openai-bundled"
	if sm.cachedCUVersion(home, id) != "26.1.3" || sm.cachedCUVersion(home, "../../evil") != "unknown" {
		t.Fatal("invalid manifest handling")
	}
	if _, ok := sm.cuManifests.Load(home); !ok || sm.cachedCUVersion(home, id) != "26.1.3" || sm.cachedCUVersion(t.TempDir(), id) != "unknown" {
		t.Fatal("expected profile-local positive manifest cache")
	}
	if err := os.WriteFile(filepath.Join(manifest, "plugin.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if sm.cachedCUVersion(home, id) != "unknown" {
		t.Fatal("changed manifest served a cached version")
	}
	if err := os.WriteFile(filepath.Join(manifest, "plugin.json"), []byte(`{"version":"26.1.3"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if sm.cachedCUVersion(home, id) != "26.1.3" {
		t.Fatal("corrected manifest ignored")
	}
	if err := os.Mkdir(filepath.Join(root, "26.2.8"), 0700); err != nil {
		t.Fatal(err)
	}
	if sm.cachedCUVersion(home, id) != "unknown" {
		t.Fatal("ambiguous cache")
	}
	for _, v := range []string{"api.key", "/Users/private", "1.2.3-credential", "codex-cli 5.1.2 token"} {
		if diagnosticVersion(v) != "unknown" {
			t.Fatal("leaked version")
		}
	}
	if got := classifyComputerUseLaunch([]string{"HOME=/bad", "HOME=" + login, "CODEX_HOME=" + home}, login); got.home != "match" || got.codexHome != "default" {
		t.Fatal(got)
	}
	if got := classifyComputerUseLaunch([]string{"HOME=" + t.TempDir(), "CODEX_HOME=" + t.TempDir()}, login); got.home != "different" || got.codexHome != "custom" {
		t.Fatal(got)
	}
	if got := classifyComputerUseLaunch(nil, login); got.home != "" || got.codexHome != "inherited" {
		t.Fatal(got)
	}
}

func TestComputerUseTerminalHydration(t *testing.T) {
	p := newCodexProjection(7)
	item := func(id, status string) string {
		return fmt.Sprintf(`{"threadId":"s","turnId":"t","item":{"type":"mcpToolCall","server":"cua_repl","tool":"js","id":%q,"status":%q,"arguments":{"code":"await cua.getApp('Google Chrome')"}}}`, id, status)
	}
	filter := func(events []protocol.DaemonEvent) []protocol.DaemonEvent {
		var tools []protocol.DaemonEvent
		for _, e := range events {
			if e.Type == "tool_call" || e.Type == "tool_result" {
				tools = append(tools, e)
			}
		}
		return tools
	}
	// The listener joins after the first start. Both history and live traffic
	// may subsequently contain the same completion with different timestamps.
	for i := 0; i < 8; i++ {
		id := fmt.Sprintf("call-%d", i)
		if i != 0 {
			p.Project(codexNotification("item/started", item(id, "inProgress")))
		}
		completed := item(id, "completed")
		calls := filter(p.Project(codexNotification("item/completed", completed)))
		if len(calls) != 1 || calls[0].CallID != id || calls[0].ComputerUseStartMissing != (i == 0) || calls[0].ComputerUse != "desktop_ok" {
			t.Fatalf("call %d: %+v", i, calls)
		}
		if got := filter(p.ProjectHistorical(codexNotification("item/completed", strings.Replace(completed, "{", `{"completedAtMs":0,`, 1)))); len(got) != 0 {
			t.Fatal("replayed terminal result")
		}
		if got := filter(p.Project(codexNotification("item/started", item(id, "inProgress")))); len(got) != 0 {
			t.Fatal("late start reopened call")
		}
	}
	running := item("hydrated", "inProgress")
	calls := filter(p.ProjectHistorical(codexNotification("item/completed", running)))
	if len(calls) != 1 || calls[0].Type != "tool_call" {
		t.Fatalf("in-progress snapshot completed: %+v", calls)
	}
	if got := filter(p.Project(codexNotification("item/started", running))); len(got) != 0 {
		t.Fatal("second start")
	}
	if got := filter(p.Project(codexNotification("item/completed", item("hydrated", "completed")))); len(got) != 1 || got[0].ComputerUseStartMissing {
		t.Fatalf("unpaired %+v", got)
	}
}

type cuStartingClient struct {
	*fakeCodexRuntimeClient
	count int
}

func (c *cuStartingClient) Call(ctx context.Context, m string, p, v any) error {
	c.count++
	if m != "mcpServerStatus/list" || p.(map[string]any)["threadId"] != "s" {
		return errors.New("unexpected request")
	}
	if c.count == 1 {
		return json.Unmarshal([]byte(`{"data":[{"name":"cua_repl","runtimeStatus":"starting"}]}`), v)
	}
	return c.fakeCodexRuntimeClient.Call(ctx, m, p, v)
}

const cuReady = `{"data":[{"name":"cua_repl","runtimeStatus":"connected","httpUrl":"private","tools":{"js":{"body":"private"}}}]}`

func TestComputerUsePluginWaitAndCancel(t *testing.T) {
	c := &cuStartingClient{newFakeCodexRuntimeClient(), 0}
	c.results["mcpServerStatus/list"] = json.RawMessage(cuReady)
	if s, _ := (cuPluginProbe{client: c}).wait(context.Background(), "s"); s != "ready" || c.count != 2 {
		t.Fatal(s, c.count)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond*10)
	defer cancel()
	c.count = 0
	if s, _ := (cuPluginProbe{client: c}).wait(ctx, "s"); s != "unknown" || c.count != 1 {
		t.Fatal(s, c.count)
	}
	c.errs["mcpServerStatus/list"] = errors.New("private endpoint")
	if s, _ := (cuPluginProbe{client: c}).inspect(context.Background(), "s"); s != "unknown" {
		t.Fatal(s)
	}
}

func TestComputerUseRecoveryScope(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0700); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 10))
	allowCwdForTest(t, sm)
	p := sm.CodexRuntimeProvider()
	c := p.coordinator
	rpc := newFakeCodexRuntimeClient()
	rpc.results["mcpServerStatus/list"] = json.RawMessage(cuReady)
	c.version = "0.177.3"
	c.generation = 11
	c.runtime = &codexAppServerRuntime{Client: rpc, launch: computerUseLaunch{"match", "default"}, Stop: func() error { t.Fatal("stopped source"); return nil }}
	cwd, _ := filepath.EvalSymlinks(t.TempDir())
	b := newCodexAppServerBackend(sm, c, rpc, 11)
	ps := &ProcessState{SessionID: "s", Backend: b, Source: "terminal", Agent: adapter.AgentCodex, Cwd: cwd, Status: "idle", ControlMode: protocol.ControlManaged}
	sm.sessions["s"] = ps
	record := func(status string, at time.Time) {
		c.computerUse.observe(11, []protocol.DaemonEvent{{Type: "tool_result", Tool: "cua_repl/js", SessionID: "s", ComputerUse: status, ComputerUseStartMissing: true}}, at)
	}
	check := func(want bool) {
		t.Helper()
		r := sm.ComputerUseReport(context.Background(), "s")
		if r == nil || r.CanRetry != want {
			t.Fatalf("report %+v", r)
		}
		encoded, _ := json.Marshal(r)
		for _, secret := range []string{home, cwd, "private", "httpUrl", c.codexHomeID} {
			if secret != "" && strings.Contains(string(encoded), secret) {
				t.Fatal("sensitive diagnostic")
			}
		}
	}
	check(false)
	record("browser_host_unavailable", time.Now())
	check(false)
	record("desktop_pipe_failed", time.Now().Add(-time.Hour))
	check(false)
	record("desktop_pipe_failed", time.Now())
	check(true)
	ps.Status = "waiting_question"
	check(false)
	ps.Status = "idle"
	c.runtime.launch.home = "different"
	check(false)
	c.runtime.launch.home = "match"
	req := &protocol.ComputerUseRetry{SourceID: "s", Generation: "10"}
	if _, err := sm.CreateComputerUseRecovery(context.Background(), req); err == nil {
		t.Fatal("stale generation accepted")
	}
	req.Generation = "11"
	sm.createDeps.resolveAgentCLI = func(protocol.SessionConfig) (string, error) { return "codex", nil }
	sm.createDeps.startCodexManaged = func(_ *SessionManager, ctx context.Context, config protocol.SessionConfig, _, dir, _, _, _ string) (string, bool, error) {
		if config.Prompt != "" || config.CodexHomeID != c.codexHomeID || dir != cwd || config.Permission.ApprovalPolicy != "on-request" {
			t.Fatal("unsafe session")
		}
		fresh, err := p.recoveryCoordinator(ctx, dir, config.CodexHomeID)
		if err != nil || fresh == c || !fresh.recoveryProject || fresh.codexHome != c.codexHome || fresh.generation == 11 {
			t.Fatal("recovery not isolated", err)
		}
		if _, err := p.recoveryCoordinator(ctx, dir, config.CodexHomeID); err == nil {
			t.Fatal("duplicate retry")
		}
		return "new", true, nil
	}
	if id, err := sm.CreateComputerUseRecovery(context.Background(), req); err != nil || id != "new" {
		t.Fatal(id, err)
	}
	check(false)
	if sm.sessions["s"] != ps || c.generation != 11 || c.runtime.Client != rpc {
		t.Fatal("mutated source")
	}
	ps.ControlMode = "legacy_read_only"
	if sm.ComputerUseReport(context.Background(), "s") != nil {
		t.Fatal("read-only report")
	}
}

func TestComputerUseRecoveryRespectsInteractionDecision(t *testing.T) {
	for _, tc := range []struct {
		server, action string
		allow          bool
	}{
		{"cua_repl", "decline", false}, {"cua_repl", "cancel", false}, {"cua_repl", "accept", true}, {"other", "decline", true},
	} {
		output := make(chan protocol.DaemonEvent, 16)
		broker := newCodexInteractions(NewSessionManager(output), 1, newInteractionCodexClient())
		params := fmt.Sprintf(`{"threadId":"th","turnId":"turn","serverName":%q,"mode":"form","requestedSchema":{"type":"object","properties":{}}}`, tc.server)
		broker.Handle(codexServerRequest(t, "0", "mcpServer/elicitation/request", params))
		req := nextCodexEvent(t, output, "mcp_elicitation_request")
		if broker.canRecoverComputerUse("th") {
			t.Fatal("pending interaction")
		}
		var content json.RawMessage
		if tc.action == "accept" {
			content = json.RawMessage("{}")
		}
		if err := broker.ResolveMcpElicitation(context.Background(), "th", req.RequestID, tc.action, content); err != nil {
			t.Fatal(err)
		}
		if broker.canRecoverComputerUse("th") != tc.allow || !broker.canRecoverComputerUse("other") {
			t.Fatal(tc)
		}
	}
}

func TestComputerUseUnattachedDoesNotStartRuntime(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 4))
	defer sm.ShutdownCodex()
	for _, tc := range []struct{ id, reason string }{
		{"absent", "runtime_not_attached"},
		{"idle", "runtime_not_attached"},
		{"observer", "unavailable"},
	} {
		if tc.id != "absent" {
			sm.sessions[tc.id] = &ProcessState{SessionID: tc.id, Source: "daemon", Status: "idle", Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged}
			if tc.id == "observer" {
				sm.sessions[tc.id].ControlMode = protocol.ControlLegacyReadOnly
			}
		}
		report, reason := sm.CheckComputerUse(context.Background(), tc.id)
		if report != nil || reason != tc.reason {
			t.Fatalf("%s: %v %s", tc.id, report, reason)
		}
	}
	if len(sm.sessions) != 2 || sm.sessions["idle"].Backend != nil {
		t.Fatal("read-only check changed runtime")
	}
}

// Each thread must be queried even if another thread uses the same server.
// A shared tool validation must never carry over GUI, grant or retry evidence.
func TestComputerUseSharedReadinessIsThreadChecked(t *testing.T) {
	const ready = `{"data":[{"name":"cua_repl","pluginId":"unified-computer-use@openai-bundled","environmentId":"local","runtimeStatus":"connected","tools":{"js":{"name":"js","inputSchema":{"properties":{"code":{"type":"string"}}}}}}]}`
	sm, _ := newQueuedCUFixture(t)
	rpc := newFakeCodexRuntimeClient()
	for _, id := range []string{"source", "sibling", "independent"} {
		b, _, _ := sm.computerUseBackend(id)
		b.client = rpc
		b.coord.runtime.Client = rpc
	}
	b, _, _ := sm.computerUseBackend("source")
	c := b.coord
	c.computerUse.observe(11, []protocol.DaemonEvent{{Type: "tool_result", Tool: "cua_repl/js", SessionID: "source", ComputerUse: "desktop_pipe_failed"}}, time.Now())
	check := func(id, catalog, want string) {
		t.Helper()
		rpc.results["mcpServerStatus/list"] = json.RawMessage(catalog)
		r, reason := sm.CheckComputerUse(context.Background(), id)
		if reason != "" || r == nil || r.Plugin != want {
			t.Fatalf("%s: got %+v (%s), want %s", id, r, reason, want)
		}
		if id != "source" && (r.Desktop != "unknown" || r.Chrome != "unknown" || r.Last != "unknown" || r.CanRetry || r.Unpaired != 0) {
			t.Fatalf("inherited session state %+v", r)
		}
	}
	check("source", ready, "ready")
	proof := c.runtime.cuReadyTool.Load()
	if proof == nil {
		t.Fatal("missing validated tool")
	}
	check("sibling", ready, "ready")
	if c.runtime.cuReadyTool.Load() != proof {
		t.Fatal("did not reuse identical validated tool")
	}
	check("independent", ready, "ready")
	separate, _, _ := sm.computerUseBackend("independent")
	if other := separate.coord.runtime.cuReadyTool.Load(); other == nil || other == proof {
		t.Fatal("same generation number on a different runtime shared a proof")
	}
	for _, tc := range []struct{ from, to, want string }{
		{`"connected"`, `"disabled"`, "disabled"},
		{`"connected"`, `null`, "unknown"},
		{`"connected"`, `"connected","toolsError":"private"`, "unknown"},
		{`"js":`, `"other":`, "unknown"},
		{`"code"`, `"other"`, "unknown"},
		{`"name":"js"`, `"name":"other"`, "unknown"},
		{`"data":`, `"nextCursor":"more","data":`, "unknown"},
	} {
		check("sibling", strings.Replace(ready, tc.from, tc.to, 1), tc.want)
	}
	check("sibling", strings.Replace(ready, `"local"`, `"other"`, 1), "ready")
	if c.runtime.cuReadyTool.Load() == proof {
		t.Fatal("different registration reused validation")
	}
	check("sibling", ready, "ready")
	proof = c.runtime.cuReadyTool.Load()
	sibling, _, _ := sm.computerUseBackend("sibling")
	c.generation++
	sibling.generation = c.generation
	check("sibling", ready, "ready")
	if c.runtime.cuReadyTool.Load() == proof {
		t.Fatal("generation reused validation")
	}
	proof = c.runtime.cuReadyTool.Load()
	rpc = newFakeCodexRuntimeClient()
	c.runtime.Client = rpc
	sibling.client = rpc
	check("sibling", ready, "ready")
	if c.runtime.cuReadyTool.Load() == proof {
		t.Fatal("new connection reused validation")
	}
}

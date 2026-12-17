package session

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Capture only classifications of the launch environment. An adopted process
// has no launch snapshot. The current daemon's environment cannot prove it.
type computerUseLaunch struct{ home, codexHome string }

func computerUseLaunchFromEnv(env []string) computerUseLaunch {
	account, err := user.Current()
	if err != nil {
		return computerUseLaunch{}
	}
	return classifyComputerUseLaunch(env, account.HomeDir)
}

func classifyComputerUseLaunch(env []string, login string) computerUseLaunch {
	var home, profile string
	for _, entry := range env {
		k, v, _ := strings.Cut(entry, "=")
		switch k {
		case "HOME":
			home = v
		case "CODEX_HOME":
			profile = v
		}
	}
	same := func(a, b string) string {
		if !filepath.IsAbs(a) || !filepath.IsAbs(b) {
			return ""
		}
		x, e1 := os.Stat(a)
		y, e2 := os.Stat(b)
		if e1 != nil || e2 != nil || !x.IsDir() || !y.IsDir() {
			return ""
		}
		if os.SameFile(x, y) {
			return "match"
		}
		return "different"
	}
	launch := computerUseLaunch{home: same(home, login)}
	if profile == "" {
		launch.codexHome = "inherited"
	} else if filepath.IsAbs(login) && filepath.IsAbs(profile) {
		switch same(profile, filepath.Join(login, ".codex")) {
		case "match":
			launch.codexHome = "default"
		case "different":
			launch.codexHome = "custom"
		default:
			// An additional account can exist without a default .codex directory.
			if st, err := os.Stat(profile); err == nil && st.IsDir() && filepath.Clean(profile) != filepath.Join(login, ".codex") {
				launch.codexHome = "custom"
			}
		}
	}
	return launch
}

var cuVersion = regexp.MustCompile("^v?[0-9]{1,8}([.][0-9]{1,10}){1,3}$")

func diagnosticVersion(v string) string {
	v = strings.TrimPrefix(v, "codex-cli ")
	if cuVersion.MatchString(v) {
		return v
	}
	return "unknown"
}

const bundledCUPlugin = "unified-computer-use@openai-bundled"

type cuManifest struct {
	version string
	info    os.FileInfo
}

// Never infer which cached version was loaded if the installation is
// ambiguous. The MCP server's own version is not the plugin package version.
func (sm *SessionManager) cachedCUVersion(home, id string) string {
	if home == "" || id != bundledCUPlugin {
		return "unknown"
	}
	root := filepath.Join(home, "plugins", "cache", "openai-bundled", "unified-computer-use")
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || !entries[0].IsDir() {
		return "unknown"
	}
	version := diagnosticVersion(entries[0].Name())
	if version == "unknown" {
		return version
	}
	f := filepath.Join(root, version, ".codex-plugin", "plugin.json")
	st, err := os.Lstat(f)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 128*1024 {
		return "unknown"
	}
	// Check directory ambiguity and file identity on every read, even when
	// independent runtimes use the same profile. Never cache a failed lookup.
	if entry, ok := sm.cuManifests.Load(home); ok {
		cached := entry.(cuManifest)
		if cached.version == version && os.SameFile(st, cached.info) &&
			st.ModTime().Equal(cached.info.ModTime()) && st.Size() == cached.info.Size() {
			return version
		}
	}
	data, err := os.ReadFile(f)
	var meta struct{ Version string }
	if err != nil || json.Unmarshal(data, &meta) != nil || meta.Version != version {
		return "unknown"
	}
	sm.cuManifests.Store(home, cuManifest{version, st})
	return version
}

// A positive tool validation can be shared only after the destination thread
// confirms its own connected server and supplies the identical tool definition.
// The runtime owns a single entry. No tool description or RPC payload is retained.
type cuToolProof struct {
	client      codexRuntimeClient
	generation  uint64
	environment string
	descriptor  [32]byte
}

type cuPluginProbe struct {
	client     codexRuntimeClient
	generation uint64
	shared     *atomic.Pointer[cuToolProof]
}

func (p cuPluginProbe) readyTool(plugin, environment string, tool json.RawMessage) bool {
	if len(tool) == 0 || tool[0] != '{' {
		return false
	}
	share := p.shared != nil && plugin == bundledCUPlugin && p.generation != 0
	var proof cuToolProof
	if share {
		proof = cuToolProof{p.client, p.generation, environment, sha256.Sum256(tool)}
		if cached := p.shared.Load(); cached != nil && *cached == proof {
			return true
		}
	}
	var spec struct {
		Name        string
		InputSchema *struct {
			Properties map[string]json.RawMessage
		}
	}
	if json.Unmarshal(tool, &spec) != nil || (spec.Name != "" && spec.Name != "js") {
		return false
	}
	// Older servers may supply only the tool key. Never share partial catalogs.
	if spec.InputSchema == nil || spec.InputSchema.Properties == nil {
		return true
	}
	if _, ok := spec.InputSchema.Properties["code"]; !ok {
		return false
	}
	if share && spec.Name == "js" {
		p.shared.Store(&proof)
	}
	return true
}

// The live connection is the authority for plugin readiness. An inventory
// response never proves either Chrome route and does not request GUI access.
func (p cuPluginProbe) inspect(ctx context.Context, thread string) (string, string) {
	var page struct {
		Data []struct {
			Name, PluginID, EnvironmentID, RuntimeStatus, ToolsError string
			Tools                                                    map[string]json.RawMessage
		}
		NextCursor string
	}
	if err := p.client.Call(ctx, "mcpServerStatus/list", map[string]any{"threadId": thread, "serverName": "cua_repl", "detail": "toolsAndAuthOnly"}, &page); err != nil || page.Data == nil || page.NextCursor != "" {
		return "unknown", ""
	}
	status, id := "missing", ""
	for _, server := range page.Data {
		if server.Name != "cua_repl" {
			continue
		}
		if status != "missing" {
			return "unknown", ""
		} // more than one environment
		id = server.PluginID
		switch server.RuntimeStatus {
		case "notStarted", "starting":
			status = "starting"
		case "failed":
			status = "failed"
		case "authenticationRequired", "disabled", "cancelled":
			status = "disabled"
		case "connected":
			status = "unknown"
			if server.ToolsError == "" && p.readyTool(id, server.EnvironmentID, server.Tools["js"]) {
				status = "ready"
			}
		default:
			status = "unknown"
		}
	}
	return status, id
}

func (p cuPluginProbe) wait(ctx context.Context, thread string) (string, string) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	for attempt := 0; ; attempt++ {
		status, id := p.inspect(ctx, thread)
		if attempt >= 3 || (status != "starting" && status != "missing") {
			return status, id
		}
		select {
		case <-ctx.Done():
			return "unknown", ""
		case <-time.After(time.Duration(1<<attempt) * 250 * time.Millisecond):
		}
	}
}

type computerUseEvidence struct {
	desktop, chrome, last string
	at                    time.Time
	unpaired              int
	restricted            bool
}

type computerUseMonitor struct {
	mu         sync.Mutex
	generation uint64
	threads    map[string]computerUseEvidence
}

// Only live completions can make a recovery eligible. Replayed historical
// failures remain visible in the transcript, but never authorize a new process.
func (m *computerUseMonitor) observe(generation uint64, events []protocol.DaemonEvent, at time.Time) {
	for _, e := range events {
		if e.Resync || e.Type != "tool_result" || e.Tool != "cua_repl/js" || e.ComputerUse == "" || e.SessionID == "" {
			continue
		}
		m.mu.Lock()
		if generation < m.generation {
			m.mu.Unlock()
			return
		}
		if m.generation != generation || m.threads == nil {
			m.generation = generation
			m.threads = make(map[string]computerUseEvidence)
		}
		if _, ok := m.threads[e.SessionID]; !ok && len(m.threads) >= 256 {
			var oldest string
			for k, v := range m.threads {
				if oldest == "" || v.at.Before(m.threads[oldest].at) {
					oldest = k
				}
			}
			delete(m.threads, oldest)
		}
		ev := m.threads[e.SessionID]
		ev.last, ev.at = e.ComputerUse, at
		switch ev.last {
		case "desktop_ok":
			ev.desktop = "ok"
		case "chrome_ok":
			ev.chrome = "ok"
		case "desktop_pipe_failed":
			ev.desktop = "unavailable"
		case "browser_host_unavailable":
			ev.chrome = "unavailable"
		case "blocked", "denied":
			ev.restricted = true
		}
		if e.ComputerUseStartMissing {
			ev.unpaired++
		}
		m.threads[e.SessionID] = ev
		m.mu.Unlock()
	}
}

func (m *computerUseMonitor) snapshot(id string, gen uint64) computerUseEvidence {
	m.mu.Lock()
	defer m.mu.Unlock()
	if gen != m.generation {
		return computerUseEvidence{}
	}
	return m.threads[id]
}

// Called under the session lock. Both diagnostic entry points and recovery
// use the same eligibility rules. Only the diagnostic exposes the reason.
func computerUseTarget(ps *ProcessState) (*CodexAppServerBackend, string) {
	if ps == nil {
		return nil, "runtime_not_attached"
	}
	if ps.Agent != adapter.AgentCodex || ps.ControlMode != protocol.ControlManaged || (ps.Source != "terminal" && ps.Source != "daemon") {
		return nil, "unavailable"
	}
	b, _ := ps.Backend.(*CodexAppServerBackend)
	if b != nil && b.coord != nil && b.coord.teamProject {
		return nil, "unavailable"
	}
	if b == nil || b.coord == nil || b.client == nil {
		return nil, "runtime_not_attached"
	}
	return b, ""
}

func (sm *SessionManager) computerUseBackend(id string) (*CodexAppServerBackend, string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps := sm.sessions[id]
	b, _ := computerUseTarget(ps)
	if b == nil {
		return nil, "", false
	}
	return b, ps.Cwd, ps.Status == protocol.StatusIdle && ps.PendingRequestID == ""
}

func (b *CodexAppServerBackend) cuCurrent() bool {
	c := b.coord
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.runtime != nil && c.runtime.Client == b.client && c.generation == b.generation && !c.shuttingDown && !c.reconnecting
}

// CheckComputerUse is a read-only diagnostic for an owner-authorized personal
// session. A durable session may outlive the process that originally served it.
// Do not start a runtime or infer plugin state from the on-disk history.
func (sm *SessionManager) CheckComputerUse(ctx context.Context, id string) (*protocol.ComputerUseReport, string) {
	if ctx.Err() != nil || id == "" {
		return nil, "unavailable"
	}
	sm.mu.RLock()
	b, reason := computerUseTarget(sm.sessions[id])
	sm.mu.RUnlock()
	if b == nil {
		return nil, reason
	}
	if !b.cuCurrent() || b.coord.threadDetached(id) {
		return nil, "runtime_not_attached"
	}
	report := sm.ComputerUseReport(ctx, id)
	if report == nil {
		return nil, "unavailable"
	}
	return report, ""
}

func (sm *SessionManager) ComputerUseReport(ctx context.Context, id string) *protocol.ComputerUseReport {
	b, cwd, _ := sm.computerUseBackend(id)
	if b == nil || !b.cuCurrent() {
		return nil
	}
	c := b.coord
	c.mu.Lock()
	if c.runtime == nil || c.runtime.Client != b.client || c.generation != b.generation {
		c.mu.Unlock()
		return nil
	}
	launch, version := c.runtime.launch, c.version
	probe := cuPluginProbe{client: b.client, generation: b.generation, shared: &c.runtime.cuReadyTool}
	c.mu.Unlock()
	plugin, pluginID := "unknown", ""
	if !c.threadDetached(id) {
		plugin, pluginID = probe.wait(ctx, id)
	}
	if ctx.Err() != nil || !b.cuCurrent() {
		return nil
	}
	current, path, idle := sm.computerUseBackend(id)
	if current != b || path != cwd {
		return nil
	}
	ev := c.computerUse.snapshot(id, b.generation)
	known := func(s string) string {
		if s == "" {
			return "unknown"
		}
		return s
	}
	r := &protocol.ComputerUseReport{
		Origin: "terminal", Generation: strconv.FormatUint(b.generation, 10), CodexVersion: diagnosticVersion(version),
		Home: known(launch.home), CodexHome: known(launch.codexHome), Profile: "additional", Plugin: plugin,
		PluginVersion: sm.cachedCUVersion(c.codexHome, pluginID), Desktop: known(ev.desktop), Chrome: known(ev.chrome), Last: known(ev.last), Unpaired: ev.unpaired,
	}
	if c.codexHomePrimary {
		r.Profile = "primary"
	}
	if c.projectCwd != "" {
		r.Origin = "project"
	}
	if c.recoveryProject {
		r.Origin = "recovery"
	}
	age := time.Since(ev.at)
	evidence := plugin == "failed" || (plugin == "ready" && ev.last == "desktop_pipe_failed" && age >= 0 && age < 15*time.Minute)
	if evidence && !ev.restricted && idle && !c.recoveryProject && launch.home != "different" && !c.threadDetached(id) && c.currentTurn(id) == "" {
		broker := c.interactionBroker()
		if broker == nil || broker.canRecoverComputerUse(id) {
			r.CanRetry = sm.CodexRuntimeProvider().canRecoverComputerUse(c, cwd)
		}
	}
	return r
}

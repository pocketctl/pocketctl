package session

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

const ptyOutputTailMax = 32 * 1024

// CodexAppServerOwnsInput checks the current backend at forwarding time. The
// JSONL watcher may already be running when a terminal thread is attached.
func (sm *SessionManager) CodexAppServerOwnsInput(sessionID string) bool {
	sm.mu.RLock()
	ps := sm.sessions[sessionID]
	if ps == nil || ps.Agent != adapter.AgentCodex || ps.ControlMode != protocol.ControlManaged {
		sm.mu.RUnlock()
		return false
	}
	backend, _ := ps.Backend.(*CodexAppServerBackend)
	sm.mu.RUnlock()
	if backend == nil || backend.coord == nil {
		return false
	}
	// A backend handle survives idle unsubscribe and can outlive its connection.
	// Never suppress the watcher on the strength of that handle alone.
	c := backend.coord
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil || c.runtime.Client != backend.client || c.generation != backend.generation {
		return false
	}
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	_, subscribed := c.subscribed[sessionID]
	return subscribed && !c.detachedThreads[sessionID]
}

// The rollout and subscribed app-server can publish the same final answer
// and completion. A rollout completion claiming the shared lifecycle ID first
// would discard the app-server's terminal certificate in the outgoing deduper.
func (sm *SessionManager) CodexAppServerOwnsRolloutEvent(ev protocol.DaemonEvent) bool {
	switch ev.Type {
	case "user_text":
		return sm.CodexAppServerOwnsInput(ev.SessionID)
	case "agent_text":
		if ev.MessagePhase != "final_answer" {
			return false
		}
	case protocol.EventTypeTurnStatus:
		if ev.TurnStatus != protocol.TurnStateCompleted {
			return false
		}
	case "session_status":
		// A delayed JSONL turn start can arrive after the server already
		// published idle and leave remote input queued indefinitely.
		if ev.Resync || (ev.Status != protocol.StatusIdle && ev.Status != protocol.StatusRunning) {
			return false
		}
	default:
		return false
	}
	if ev.Resync {
		// Historical completion is otherwise available only from the rollout.
		// Retain it except for the exact acknowledged, live turn.
		l := sm.memoryLedger()
		l.mu.Lock()
		b := l.bindings[ev.SessionID]
		accepted := b != nil && !b.awaitingDispatch && b.root.Producer == "codex" && ev.SourceTurnID != "" &&
			ev.TurnID == b.root.TurnID && ev.TurnID == logicalCodexTurnID(ev.SessionID, ev.SourceTurnID)
		l.mu.Unlock()
		if !accepted {
			return false
		}
	}
	return sm.CodexAppServerOwnsInput(ev.SessionID)
}

// SetTailer associates a JSONL tailer with a session (so sendToIdleTerminal can pause/resume it).
func (sm *SessionManager) SetTailer(sessionID string, t *watcher.JSONLTailer) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if ps, ok := sm.sessions[sessionID]; ok {
		ps.Tailer = t
	}
}

// drainPTY reads the PTY master until EOF, feeding every chunk to the session's
// menu scanner. This keeps the PTY buffer drained (so the agent's TUI doesn't
// block) AND lets the scanner surface inline selection prompts as
// interactive_prompt events. Runs once per daemon session; exits when the PTY
// master is closed (session exit / kill).
func (sm *SessionManager) drainPTY(ctx context.Context, ps *ProcessState) {
	defer func() {
		if ps.PTYScanner != nil {
			for _, event := range ps.PTYScanner.Close() {
				sm.outputCh <- event
			}
		}
	}()
	buf := make([]byte, 4096)
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		n, err := ps.PTY.Read(buf)
		if n > 0 {
			chunk := append([]byte(nil), buf[:n]...)
			for _, response := range terminalProbeResponses(chunk) {
				_, _ = ps.PTY.Write(response)
			}
			sm.rememberPTYOutput(ps, chunk)
			if ps.PTYScanner != nil {
				// Forward a copy so the scanner can retain bytes across reads.
				for _, ev := range ps.PTYScanner.Feed(chunk) {
					slog.Default().Info("pty interactive prompt detected", "session", ev.SessionID, "req", ev.RequestID)
					select {
					case sm.outputCh <- ev:
					case <-ctx.Done():
						return
					}
				}
			}
		}
		if err != nil {
			// EOF / closed master: session is exiting; handlePTYExit closes the fd.
			return
		}
	}
}

func terminalProbeResponses(chunk []byte) [][]byte {
	var responses [][]byte
	// Cursor position report request: CSI 6 n.
	if bytes.Contains(chunk, []byte("\x1b[6n")) {
		responses = append(responses, []byte("\x1b[1;1R"))
	}
	// Primary device attributes request: CSI c.
	if bytes.Contains(chunk, []byte("\x1b[c")) {
		responses = append(responses, []byte("\x1b[?1;2c"))
	}
	// Kitty keyboard protocol flags query. Advertising no enhanced flags is
	// enough for TUIs that wait for a terminal response before finishing render.
	if bytes.Contains(chunk, []byte("\x1b[?u")) {
		responses = append(responses, []byte("\x1b[?0u"))
	}
	// Foreground/background color queries: OSC 10/11 ; ? ST.
	if bytes.Contains(chunk, []byte("\x1b]10;?\x1b\\")) {
		responses = append(responses, []byte("\x1b]10;rgb:ffff/ffff/ffff\x1b\\"))
	}
	if bytes.Contains(chunk, []byte("\x1b]11;?\x1b\\")) {
		responses = append(responses, []byte("\x1b]11;rgb:0000/0000/0000\x1b\\"))
	}
	return responses
}

func (sm *SessionManager) rememberPTYOutput(ps *ProcessState, chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps.PTYOutputTail = append(ps.PTYOutputTail, chunk...)
	if len(ps.PTYOutputTail) > ptyOutputTailMax {
		ps.PTYOutputTail = ps.PTYOutputTail[len(ps.PTYOutputTail)-ptyOutputTailMax:]
	}
}

// RegisterTerminalSession registers a session discovered from the terminal.
// Returns true if a tailer should be started (new session or daemon→terminal upgrade).
// Returns false for: daemon-spawned processes (skip entirely) or existing terminal
// sessions (--continue — PID/status updated in-place, but no new tailer needed since
// the old one still tails the same JSONL file).
func (sm *SessionManager) RegisterTerminalSession(sessionID, cwd string, pid int, ttyPath string, status string, agent string) bool {
	if sm.isRetiredCollaborationSession(sessionID, agent, cwd) {
		return false
	}
	processIdentity := ""
	if agent == adapter.AgentClaude && pid > 0 {
		processIdentity, _ = platform.ProcessStartIdentity(pid)
	}
	sm.mu.Lock()
	defer func() {
		sm.mu.Unlock()
		sm.bindClaudeChannelForSession(sessionID)
	}()
	if sm.retiredCollaborationSessionLocked(sessionID, agent, cwd) {
		return false
	}

	// Don't register if this is a daemon-spawned process
	if sm.childPids[pid] {
		return false
	}

	// Check if session already exists
	if ps, ok := sm.sessions[sessionID]; ok {
		// Rollout observation, including a different watcher PID, cannot replace
		// our original exec, its one-shot resume, or a bound native writer.
		if ps.Agent == adapter.AgentCodex && (ps.ControlMode == protocol.ControlManaged ||
			(agent == adapter.AgentCodex && sm.codexExecWriterActiveLocked(sessionID))) {
			return false
		}
		// Codex rollout discovery has no PID, so the childPids guard above cannot
		// identify a rollout created by our own `codex exec --json` child. The
		// managed session has already been remapped to the real rollout ID. Keep
		// its daemon ownership only while that original child is still managed,
		// executing, and alive. Once it exits, a later terminal resume must be
		// allowed to take over and start a JSONL tailer.
		managedCodexChildAlive := ps.Pid > 0 &&
			sm.childPids[ps.Pid] &&
			(ps.Status == protocol.StatusRunning || ps.Status == "busy") &&
			sm.proc != nil && sm.proc.IsAlive(ps.Pid)
		if pid == 0 && agent == adapter.AgentCodex && ps.Source == "daemon" && managedCodexChildAlive {
			return false
		}
		if ps.Source == "terminal" {
			// Re-discovered (e.g. --continue): update PID, status, cwd.
			// Old tailer still works on same JSONL — no new tailer needed.
			ps.Pid = pid
			ps.ProcessStartIdentity = processIdentity
			ps.Status = status
			ps.ExitReason = ""
			// Re-discover 时用 watcher 的 agentType 校正 Agent(防历史污染:
			// 旧版 RegisterTerminalSession 硬编码 claude-code,completed session
			// 的 sm.sessions.Agent 可能是错的,OnReconnected 会发错值覆盖 relay)
			if agent != "" {
				ps.Agent = agent
			}
			if cwd != "" {
				ps.Cwd = cwd
			}
			if ttyPath != "" {
				ps.TTY = ttyPath
			}
			return false
		}
		// Daemon-created session appeared in watcher — user resumed it in terminal.
		// Upgrade source and start tailer.
		ps.Source = "terminal"
		ps.Pid = pid
		ps.ProcessStartIdentity = processIdentity
		if cwd != "" {
			ps.Cwd = cwd
		}
		ps.Status = status
		if ttyPath != "" {
			ps.TTY = ttyPath
		}
		return true
	}

	// New session — register it
	now := time.Now()
	sm.sessions[sessionID] = &ProcessState{
		SessionID:            sessionID,
		Status:               status,
		StartedAt:            now,
		LastActivityAt:       now,
		Cwd:                  cwd,
		Agent:                agent,
		Source:               "terminal",
		Pid:                  pid,
		ProcessStartIdentity: processIdentity,
		TTY:                  ttyPath,
	}

	// session_discovered is emitted later, after the JSONL tailer confirms the file exists.
	// See handleWatcherEvents in cmd/pocketctl/main.go.

	return true
}

// SyncLiveTerminalSession applies a Claude watcher update only when it is tied
// to a live process with a verifiable birth identity. An exited session may be
// reactivated only by a different process binding, as created by a real
// `claude --continue`; late metadata from the exiting process is ignored.
func (sm *SessionManager) SyncLiveTerminalSession(sessionID, cwd string, pid int, ttyPath, status, agent string) bool {
	if sessionID == "" || agent != adapter.AgentClaude || pid <= 0 || status == "" ||
		status == protocol.StatusExited || status == protocol.StatusCompleted ||
		status == protocol.StatusError || status == protocol.StatusKilled {
		return false
	}
	if sm.proc == nil || !sm.proc.IsAlive(pid) {
		return false
	}
	processIdentity, err := platform.ProcessStartIdentity(pid)
	if err != nil || processIdentity == "" {
		return false
	}

	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	// A historical terminal session can currently be driven by our one-shot
	// resume. Its startup metadata may say idle before stdout emits a result;
	// only the resume owner can update lifecycle during that interval.
	if !ok || ps.Source != "terminal" || ps.Agent != adapter.AgentClaude || sm.resumeProcesses[sessionID] != nil {
		sm.mu.Unlock()
		return false
	}
	dormant := ps.Status == protocol.StatusExited || ps.Status == protocol.StatusCompleted ||
		ps.Status == protocol.StatusError || ps.Status == protocol.StatusKilled
	if dormant {
		bindingChanged := ps.Pid != pid ||
			(ps.ProcessStartIdentity != "" && ps.ProcessStartIdentity != processIdentity)
		if !bindingChanged {
			sm.mu.Unlock()
			return false
		}
	}

	now := time.Now()
	ps.Pid = pid
	ps.ProcessStartIdentity = processIdentity
	ps.Status = status
	ps.ExitReason = ""
	ps.LastActivityAt = now
	if cwd != "" {
		ps.Cwd = cwd
	}
	if ttyPath != "" {
		ps.TTY = ttyPath
	}
	sm.mu.Unlock()

	sm.bindClaudeChannelForSession(sessionID)
	sm.observeAgentStatusForTurn(sessionID, status)
	sm.outputCh <- protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      sessionID,
		Status:         status,
		LastActivityAt: now.UTC().Format(time.RFC3339),
	}
	return true
}

type ObservedSessionRegistration uint8

const (
	ObservedSessionAlreadyKnown ObservedSessionRegistration = iota
	ObservedSessionNew
	ObservedSessionReclassified
)

// RegisterObservedSession registers a read-only session discovered from an
// external application's persisted history. Reclassification preserves the
// existing parser tailer and LastActivityAt.
func (sm *SessionManager) RegisterObservedSession(sessionID, cwd, status, agent string) ObservedSessionRegistration {
	registration, _ := sm.registerObservedSession(sessionID, cwd, status, agent)
	return registration
}

// RegisterObservedSessionForHistory registers an observed session and reports
// whether this call owns starting its first history tailer. A reclassification
// only needs a new tailer when the previous state did not already have one.
func (sm *SessionManager) RegisterObservedSessionForHistory(sessionID, cwd, status, agent string) (ObservedSessionRegistration, bool) {
	return sm.registerObservedSession(sessionID, cwd, status, agent)
}

func (sm *SessionManager) registerObservedSession(sessionID, cwd, status, agent string) (ObservedSessionRegistration, bool) {
	gate := sm.observerDriveGateFor(sessionID)
	gate.mu.Lock()
	gate.classificationPending = true
	gate.changed.Broadcast()
	for gate.activeDrives > 0 {
		gate.changed.Wait()
	}
	defer func() {
		gate.classificationPending = false
		gate.changed.Broadcast()
		gate.mu.Unlock()
	}()

	sm.mu.Lock()
	defer sm.mu.Unlock()

	if ps, ok := sm.sessions[sessionID]; ok {
		// A Desktop rollout observation cannot revoke ownership of a live
		// PocketCtl-managed Codex thread or orphan its app-server backend.
		if ps.Agent == adapter.AgentCodex && ps.Source == "daemon" && ps.ControlMode == protocol.ControlManaged {
			return ObservedSessionAlreadyKnown, false
		}
		if ps.Agent == agent && ps.Source == "observer" &&
			ps.ControlMode == protocol.ControlLegacyReadOnly && ps.Backend == nil {
			if agent == adapter.AgentCodexDesktop && ps.Tailer == nil && ps.Status == protocol.StatusExited {
				// A prior metadata request classified the observer but never
				// started a tailer. Claim it once for the first real discovery.
				ps.desktopLookupOnly = false
				ps.Status = status
				ps.ExitReason = ""
				return ObservedSessionNew, true
			}
			return ObservedSessionAlreadyKnown, false
		}
		startHistoryTailer := ps.Tailer == nil
		ps.Agent = agent
		ps.Source = "observer"
		ps.ControlMode = protocol.ControlLegacyReadOnly
		ps.Backend = nil
		ps.Pid = 0
		ps.ProcessStartIdentity = ""
		ps.TTY = ""
		ps.Status = status
		ps.ExitReason = ""
		if cwd != "" {
			ps.Cwd = cwd
		}
		return ObservedSessionReclassified, startHistoryTailer
	}

	now := time.Now()
	sm.sessions[sessionID] = &ProcessState{
		SessionID:      sessionID,
		Status:         status,
		StartedAt:      now,
		LastActivityAt: now,
		Cwd:            cwd,
		Agent:          agent,
		Source:         "observer",
		ControlMode:    protocol.ControlLegacyReadOnly,
	}
	return ObservedSessionNew, true
}

// InferSDKHostSession returns the id of the session that most plausibly
// spawned a headless SDK session in cwd: the non-exited registered session
// with the latest LastActivityAt. SDK sessions are never registered in the
// manager, so candidates are inherently interactive/managed sessions.
func (sm *SessionManager) InferSDKHostSession(cwd string) (string, bool) {
	if cwd == "" {
		return "", false
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	best, bestAt := "", time.Time{}
	for id, ps := range sm.sessions {
		if ps.Cwd != cwd || ps.Status == "exited" {
			continue
		}
		if ps.LastActivityAt.After(bestAt) {
			best, bestAt = id, ps.LastActivityAt
		}
	}
	return best, best != ""
}

// extractCwdFromJSONL reads the first records of a session's JSONL and returns
// the cwd field. Each line is a JSON object; cwd is present on most records.
func extractCwdFromJSONL(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)
	for i := 0; i < 200 && scanner.Scan(); i++ {
		var rec struct {
			Cwd string `json:"cwd"`
		}
		if json.Unmarshal(scanner.Bytes(), &rec) == nil && rec.Cwd != "" {
			return rec.Cwd
		}
	}
	return ""
}

// cwdFromProjectsDir decodes a cwd from a JSONL path's projects dir name
// (~/.claude/projects/-Users-foo-bar/x.jsonl → /Users/foo/bar).
func cwdFromProjectsDir(jsonlPath string) string {
	dir := filepath.Base(filepath.Dir(jsonlPath))
	if !strings.HasPrefix(dir, "-") {
		return ""
	}
	return "/" + strings.ReplaceAll(dir[1:], "-", "/")
}

package session

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// UpdateSessionTitle updates the title for a session and emits an event.
func (sm *SessionManager) UpdateSessionTitle(sessionID, title string) {
	sm.mu.RLock()
	_, ok := sm.sessions[sessionID]
	if !ok {
		sm.mu.RUnlock()
		return
	}
	sm.mu.RUnlock()

	sm.outputCh <- protocol.DaemonEvent{
		Type:      "session_title_update",
		SessionID: sessionID,
		Title:     title,
	}
}

// MaxTitleAttempts caps how many times a session will ask the relay to generate
// an AI title. Maintenance retries the first usable pair without requiring
// another message; the relay skips generation once a title has been saved.
const MaxTitleAttempts = 5

// NeedsTitleMessages lets external tailers skip extraction once the first
// pair or a native name is known. GenerateTitle repeats this check under the
// write lock, since a rename can arrive while a tailer is reading.
func (sm *SessionManager) NeedsTitleMessages(sessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps := sm.sessions[sessionID]
	return ps != nil && ps.NativeTitle == nil && ps.TitleUser == ""
}

// GenerateTitle queues a bounded retry task. A task label does not imply that
// the conversation completed successfully. Native titles get a grace period.
func (sm *SessionManager) GenerateTitle(sessionID, userMessage, assistantMessage string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps, ok := sm.sessions[sessionID]
	if !ok || ps.NativeTitle != nil || ps.TitleUser != "" || userMessage == "" || assistantMessage == "" {
		return
	}
	ps.TitleUser, ps.TitleAssistant = userMessage, assistantMessage
	ps.TitleNextAttempt = time.Now().Add(10 * time.Second)
}

func (sm *SessionManager) SetSessionExited(sessionID string, exitReason string) {
	// A restored turn journal can precede the session table.
	sm.terminalizeTurnOnExit(sessionID, exitReason)
	sm.setSessionExited(sessionID, exitReason, nil)
}

// A process observation may already be stale when its result is delivered.
// Validate ownership and the observed binding under the same lock as the transition.
func (sm *SessionManager) setSessionExited(sessionID, exitReason string, matches func(*ProcessState) bool) {
	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	if !ok || (matches != nil && !matches(ps)) {
		sm.mu.Unlock()
		return
	}
	now := time.Now()
	ps.Status = protocol.StatusExited
	ps.ExitReason = exitReason
	ps.LastActivityAt = now
	cwd := ps.Cwd
	sm.mu.Unlock()
	if matches != nil {
		sm.terminalizeTurnOnExit(sessionID, exitReason)
	}
	sm.HandleClaudeChannelSessionEnd(sessionID, "session_ended")

	// Scheme A/C: release cwd registry slot and file locks.
	sm.unregisterCwd(sessionID, cwd)
	if sm.fileLocks != nil {
		sm.fileLocks.ReleaseAll(sessionID)
	}

	event := protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      sessionID,
		Status:         protocol.StatusExited,
		ExitReason:     exitReason,
		LastActivityAt: now.UTC().Format(time.RFC3339),
	}
	if matches != nil {
		sm.publishWatcherSnapshot(context.Background(), event, false)
	} else {
		sm.outputCh <- event
	}
	if sm.OnStateChanged != nil {
		sm.OnStateChanged()
	}
}

// DetachUnresolvedTerminalSession removes the provisional SessionManager entry
// for a terminal session whose JSONL did not appear during the eager lookup
// window. This does not classify the session as a ghost: its resolver remains
// active and may re-register it if the JSONL appears later. Detaching prevents
// process/status signals from creating a phantom relay session before a tailer
// exists. Returns true if the unresolved terminal entry was detached.
func (sm *SessionManager) DetachUnresolvedTerminalSession(sessionID string) bool {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return false
	}
	// Guard: never drop a session that has a live tailer or a spawned process —
	// those are real sessions, not ghosts.
	if ps.Tailer != nil || ps.Source != "terminal" || ps.Cmd != nil {
		return false
	}
	delete(sm.sessions, sessionID)
	return true
}

// SetSessionStatus updates a terminal session's status from watcher events.
func (sm *SessionManager) SetSessionStatus(sessionID, status string) {
	// An agent-sourced return to idle/completed closes the active turn first
	// so the turn terminal precedes the session status on the wire.
	if status == protocol.StatusExited || status == protocol.StatusError || status == protocol.StatusKilled {
		exitReason := ""
		switch status {
		case protocol.StatusError:
			exitReason = protocol.ExitReasonProcessCrash
		case protocol.StatusKilled:
			exitReason = protocol.ExitReasonSignalKill
		case protocol.StatusExited:
			exitReason = protocol.ExitReasonNormalExit
		}
		sm.terminalizeTurnOnExit(sessionID, exitReason)
	} else {
		sm.observeAgentStatusForTurn(sessionID, status)
	}
	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		sm.mu.Unlock()
		return
	}
	now := time.Now()
	ps.Status = status
	ps.LastActivityAt = now
	sm.mu.Unlock()
	if status == protocol.StatusExited || status == protocol.StatusCompleted ||
		status == protocol.StatusError || status == protocol.StatusKilled {
		sm.HandleClaudeChannelSessionEnd(sessionID, "session_ended")
	}

	sm.outputCh <- protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      sessionID,
		Status:         status,
		LastActivityAt: now.UTC().Format(time.RFC3339),
	}
}

// PublishJSONLHydrationStatus sends the final status snapshot after historical
// content only if live session state still agrees with it.
func (sm *SessionManager) PublishJSONLHydrationStatus(ctx context.Context, event protocol.DaemonEvent) {
	sm.publishWatcherSnapshot(ctx, event, false)
}

// PublishTerminalDiscovery takes the current status at enqueue time. A CLI can
// exit while its tailer is still resolving the rollout and title.
func (sm *SessionManager) PublishTerminalDiscovery(ctx context.Context, event protocol.DaemonEvent) {
	sm.publishWatcherSnapshot(ctx, event, true)
}

func (sm *SessionManager) publishWatcherSnapshot(ctx context.Context, event protocol.DaemonEvent, discovery bool) {
	for ctx.Err() == nil {
		sm.mu.RLock()
		ps := sm.sessions[event.SessionID]
		if ps == nil || (ps.Source != "terminal" && ps.Source != "observer") ||
			(ps.Agent == adapter.AgentCodex && ps.ControlMode == protocol.ControlManaged) {
			sm.mu.RUnlock()
			return
		}
		if discovery {
			if ps.Source != event.Source || ps.Agent != event.Agent {
				sm.mu.RUnlock()
				return
			}
			event.Status, event.ExitReason = ps.Status, ps.ExitReason
		} else if ps.Status != event.Status {
			sm.mu.RUnlock()
			return
		}
		// Serialize the comparison and enqueue with process death and rebind.
		select {
		case sm.outputCh <- event:
			sm.mu.RUnlock()
			return
		default:
			sm.mu.RUnlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// ObserveTerminalSessionStatus records a lifecycle event that is already being
// forwarded to the relay. It intentionally does not publish another event.
func (sm *SessionManager) ObserveTerminalSessionStatus(sessionID, status string) bool {
	return sm.observeJSONLSessionStatus(sessionID, status, false)
}

// ObserveJSONLSessionStatus records lifecycle emitted by a read-only JSONL
// tailer. Observer sessions share persisted lifecycle with terminal sessions,
// but this method changes only status/activity/turn timestamps and never grants
// a backend, PID, TTY, or managed control mode.
func (sm *SessionManager) ObserveJSONLSessionStatus(sessionID, status string) bool {
	return sm.observeJSONLSessionStatus(sessionID, status, true)
}

func (sm *SessionManager) observeJSONLSessionStatus(sessionID, status string, allowObserver bool) bool {
	if sessionID == "" || status == "" {
		return false
	}

	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	if !ok || (ps.Source != "terminal" && (!allowObserver || ps.Source != "observer")) {
		sm.mu.Unlock()
		return false
	}
	terminalEnded := ps.Source == "terminal" && (ps.Status == protocol.StatusExited ||
		ps.Status == protocol.StatusCompleted || ps.Status == protocol.StatusError ||
		ps.Status == protocol.StatusKilled)
	if terminalEnded {
		// JSONL can lag behind process removal. Keep lifecycle terminal until the
		// process watcher verifies and binds a newly started continuation process.
		sm.mu.Unlock()
		return false
	}

	now := time.Now()
	ps.Status = status
	ps.LastActivityAt = now
	active := status == protocol.StatusRunning || status == protocol.StatusBusy || status == protocol.StatusRetry ||
		status == protocol.StatusWaitingApproval || status == protocol.StatusWaitingQuestion
	if active {
		if ps.TurnStartedAt.IsZero() {
			ps.TurnStartedAt = now
		}
	} else {
		ps.TurnStartedAt = time.Time{}
	}
	sm.mu.Unlock()
	if status == protocol.StatusExited || status == protocol.StatusCompleted ||
		status == protocol.StatusError || status == protocol.StatusKilled {
		sm.HandleClaudeChannelSessionEnd(sessionID, "session_ended")
	} else {
		// The forwarded event closes the turn; recording happens after the
		// status fields so the observed order matches the wire order.
		sm.observeAgentStatusForTurn(sessionID, status)
	}
	return true
}

// SyncRediscoveredTerminalStatus publishes watcher status only for sessions
// owned by the terminal watcher. Managed app-server sessions can share the same
// Codex rollout ID, but their status remains authoritative from the backend.
func (sm *SessionManager) SyncRediscoveredTerminalStatus(sessionID, status string) bool {
	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	if !ok || ps.Source != "terminal" {
		sm.mu.Unlock()
		return false
	}
	if ps.Agent == adapter.AgentCodex && ps.ControlMode == protocol.ControlManaged {
		sm.mu.Unlock()
		return false
	}
	now := time.Now()
	ps.Status = status
	ps.LastActivityAt = now
	sm.mu.Unlock()
	if status == protocol.StatusExited || status == protocol.StatusCompleted ||
		status == protocol.StatusError || status == protocol.StatusKilled {
		sm.HandleClaudeChannelSessionEnd(sessionID, "session_ended")
	}

	sm.outputCh <- protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      sessionID,
		Status:         status,
		LastActivityAt: now.UTC().Format(time.RFC3339),
	}
	return true
}

func (sm *SessionManager) ListSessions() []SessionInfo {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	var active, exited []SessionInfo
	for id, ps := range sm.sessions {
		if ps.desktopLookupOnly {
			continue
		}
		info := SessionInfo{
			SessionID:      id,
			Status:         ps.Status,
			StartedAt:      ps.StartedAt,
			LastActivityAt: ps.LastActivityAt,
			Agent:          ps.Agent,
			Source:         ps.Source,
			Cwd:            ps.Cwd,
			Model:          ps.Model,
			ControlMode:    sessionControlMode(ps),
			ForkedFromID:   sm.CodexForkOrigin(ps.Agent, ps.CodexHomeID, id),
			CodexHomeID:    ps.CodexHomeID,
			CodexHomeLabel: ps.CodexHomeLabel,
		}
		info.Capabilities = sm.sessionCapabilitiesLocked(ps)
		if ps.Status == protocol.StatusExited || ps.Status == protocol.StatusCompleted ||
			ps.Status == protocol.StatusError || ps.Status == protocol.StatusKilled {
			exited = append(exited, info)
		} else {
			active = append(active, info)
		}
	}

	// Active sessions first (most recently active first), then exited (most recently exited first)
	sort.Slice(active, func(i, j int) bool {
		return active[i].LastActivityAt.After(active[j].LastActivityAt)
	})
	sort.Slice(exited, func(i, j int) bool {
		return exited[i].LastActivityAt.After(exited[j].LastActivityAt)
	})

	return append(active, exited...)
}

// ActiveRootSessionIDs returns every root Agent process that consumes a
// concurrent-session slot. Idle and approval-blocked processes remain active;
// only terminal lifecycle states release the slot. Sub-agents are tracked in
// their own relation store rather than sm.sessions and therefore never appear.
func (sm *SessionManager) ActiveRootSessionIDs() []string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ids := make([]string, 0, len(sm.sessions))
	for id, ps := range sm.sessions {
		if !ps.desktopLookupOnly && !terminalForUpdate(ps.Status) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

func terminalForUpdate(status string) bool {
	switch status {
	case protocol.StatusExited, protocol.StatusCompleted, protocol.StatusError, protocol.StatusKilled, protocol.StatusDisconnected:
		return true
	}
	return false
}

// UpdateLastActivity updates the LastActivityAt timestamp for a session.
// Used by terminal session JSONL tailer to track when events are received.
func (sm *SessionManager) UpdateLastActivity(sessionID string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if ps, ok := sm.sessions[sessionID]; ok {
		ps.LastActivityAt = time.Now()
	}
}

// RestoreCodexObserverStatus restores a Desktop observer's latest persisted
// lifecycle without treating history as new activity or completing a live turn.
// Managed sessions retain their backend's authority if ownership has changed.
func (sm *SessionManager) RestoreCodexObserverStatus(sessionID, status string) bool {
	if status != protocol.StatusIdle && status != protocol.StatusRunning {
		return false
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps, ok := sm.sessions[sessionID]
	if !ok || ps.Agent != adapter.AgentCodexDesktop || ps.Source != "observer" ||
		ps.ControlMode != protocol.ControlLegacyReadOnly || ps.Backend != nil {
		return false
	}
	ps.Status = status
	if status == protocol.StatusIdle {
		ps.TurnStartedAt = time.Time{}
	}
	return true
}

// RestoreSessionActivity replaces the registration-time placeholder with a
// source-backed timestamp while a JSONL history is being attached. It may move
// activity backwards, which is intentional for sessions discovered on restart.
func (sm *SessionManager) RestoreSessionActivity(sessionID string, observedAt time.Time) (time.Time, bool) {
	if observedAt.IsZero() {
		return time.Time{}, false
	}
	if now := time.Now(); observedAt.After(now) {
		observedAt = now
	}
	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return time.Time{}, false
	}
	ps.LastActivityAt = observedAt
	return observedAt, true
}

// SessionActivityAt returns the current source-backed or live activity time.
func (sm *SessionManager) SessionActivityAt(sessionID string) (time.Time, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return time.Time{}, false
	}
	return ps.LastActivityAt, true
}

func (sm *SessionManager) remapSessionID(oldID, newID string) (cwd, agent string, changed bool) {
	if oldID == "" || newID == "" || oldID == newID {
		sm.mu.RLock()
		ps, ok := sm.sessions[oldID]
		sm.mu.RUnlock()
		if !ok {
			return "", "", false
		}
		return ps.Cwd, ps.Agent, false
	}

	sm.mu.Lock()
	defer sm.mu.Unlock()
	ps, ok := sm.sessions[oldID]
	if !ok {
		return "", "", false
	}
	delete(sm.sessions, oldID)
	ps.SessionID = newID
	if ps.NativeTitle != nil {
		ps.NativeTitle.SessionID = newID
		ps.nativeTitleAttempt, ps.nativeTitleDenials = "", 0
		ps.nativeTitleQueued = false
		ps.nativeTitleNextAttempt, ps.nativeTitleBackoff = time.Time{}, 0
	}
	sm.sessions[newID] = ps

	if ps.Cwd != "" {
		key := normalizeCwd(ps.Cwd)
		if set, ok := sm.cwdSessions[key]; ok {
			delete(set, oldID)
			set[newID] = struct{}{}
		}
	}
	return ps.Cwd, ps.Agent, true
}

// GetSessionCwd returns the working directory for a session and whether the
// session exists. Used to resolve which command sources to scan for a session.
func (sm *SessionManager) GetSessionCwd(sessionID string) (string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return "", false
	}
	return ps.Cwd, true
}

func (sm *SessionManager) GetSessionCodexHome(sessionID string) (string, string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	state, ok := sm.sessions[sessionID]
	if !ok || state.CodexHomeID == "" {
		return "", "", false
	}
	return state.CodexHomeID, state.CodexHomeLabel, true
}

func (sm *SessionManager) SetSessionCodexHome(sessionID, homeID, label string) bool {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	state, ok := sm.sessions[sessionID]
	if !ok {
		return false
	}
	state.CodexHomeID = homeID
	state.CodexHomeLabel = label
	return true
}

// GetWorktreeInfo returns the (path, branch) of a session's worktree (Scheme D).
// The bool is false for non-worktree sessions or unknown session ids.
func (sm *SessionManager) GetWorktreeInfo(sessionID string) (string, string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok || ps.WorktreePath == "" {
		return "", "", false
	}
	return ps.WorktreePath, ps.WorktreeBranch, true
}

// GetRequestedDocumentCaptureRoot restores local history metadata without
// resuming an agent turn, then applies the same workspace authorization.
func (sm *SessionManager) GetRequestedDocumentCaptureRoot(sessionID string) (string, bool) {
	if !sm.EnsureSessionLoaded(sessionID) {
		return "", false
	}
	return sm.GetDocumentCaptureRoot(sessionID)
}

// GetDocumentCaptureRoot returns the canonical, locally authorized workspace
// root for generation-time document capture. Isolated sessions always bind to
// their worktree rather than the same-named file in the original cwd.
func (sm *SessionManager) GetDocumentCaptureRoot(sessionID string) (string, bool) {
	return sm.authorizedDocumentRoot(sessionID, false)
}

func (sm *SessionManager) authorizedDocumentRoot(sessionID string, codex bool) (string, bool) {
	sm.mu.RLock()
	ps, ok := sm.sessions[sessionID]
	policy := sm.cwdPolicy
	if !ok || codex != (ps.Agent == adapter.AgentCodex || ps.Agent == adapter.AgentCodexDesktop) {
		sm.mu.RUnlock()
		return "", false
	}
	root := ps.Cwd
	if ps.WorktreePath != "" {
		root = ps.WorktreePath
	}
	sm.mu.RUnlock()
	if root == "" || policy == nil {
		return "", false
	}
	canonical, err := filepath.EvalSymlinks(root)
	if err != nil || !policy.contains(canonical) {
		return "", false
	}
	info, err := os.Stat(canonical)
	if err != nil || !info.IsDir() {
		return "", false
	}
	return canonical, true
}

// GetSessionAgent returns the agent type for a session (e.g. "claude-code",
// "codex") and whether the session exists. Used by command handlers to pick the
// right adapter / capability set. Returns ("claude-code", false) for unknown ids
// so callers default to Claude behavior.
func (sm *SessionManager) GetSessionAgent(sessionID string) (string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return adapter.AgentClaude, false
	}
	if ps.Agent == "" {
		return adapter.AgentClaude, true
	}
	return ps.Agent, true
}

// GetSessionModel returns the resolved model name for a session (the same value
// passed to claude via --model at launch). Surfaced to the web client via the
// session_created event so /model can show the active model. The bool indicates
// whether the session exists.
func (sm *SessionManager) GetSessionModel(sessionID string) (string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return "", false
	}
	return ps.Model, true
}

// ProjectSessionModel updates the model used for subsequent sends and publishes
// changes to the root configuration. Child output shares the root SessionID.
func (sm *SessionManager) ProjectSessionModel(evt protocol.DaemonEvent, logger *slog.Logger) []protocol.DaemonEvent {
	if evt.AgentID != "" || evt.IsSubagent || evt.ActorScope == protocol.ActorScopeSubagent {
		// session_meta and session_model_changed configure the root on existing
		// clients. Keep model attribution on the child's text and usage events.
		if evt.Type == "session_model_changed" || evt.Type == "session_meta" {
			return nil
		}
		return []protocol.DaemonEvent{evt}
	}
	if (evt.Type != "session_model_changed" && evt.Type != "agent_text") || evt.Model == "" || evt.SessionID == "" {
		return []protocol.DaemonEvent{evt}
	}

	sm.mu.Lock()
	previous := ""
	effortChanged := false
	if ps := sm.sessions[evt.SessionID]; ps != nil {
		if evt.Type == "session_model_changed" && evt.Effort != "" && ps.Effort != evt.Effort {
			effortChanged = true
			if evt.PreviousEffort == "" {
				evt.PreviousEffort = ps.Effort
			}
			ps.Effort = evt.Effort
		}
		previous = ps.Model
		ps.Model = evt.Model
	}
	sm.mu.Unlock()

	if evt.Type == "session_model_changed" {
		if previous == evt.Model && !effortChanged {
			// Explicit switches cache the selection before publishing confirmation.
			if evt.Reason == protocol.TurnReasonUserRequested {
				return []protocol.DaemonEvent{evt}
			}
			return nil
		}
		if evt.PreviousModel == "" {
			evt.PreviousModel = previous
		}
		if previous == "" {
			evt.Reason = "initial_model"
		} else {
			logger.Info("session model changed", "session", evt.SessionID, "model", evt.Model, "prev", previous)
		}
		return []protocol.DaemonEvent{evt}
	}
	if previous == evt.Model {
		return []protocol.DaemonEvent{evt}
	}
	logger.Info("session model changed", "session", evt.SessionID, "model", evt.Model, "prev", previous)
	return []protocol.DaemonEvent{evt, {
		Type: "session_model_changed", SessionID: evt.SessionID, Model: evt.Model, PreviousModel: previous,
	}}
}

// SetSessionModel caches the resolved model for a session — e.g. a model extracted
// from a terminal session's JSONL on first get_session_meta, so subsequent reads are free.
func (sm *SessionManager) SetSessionModel(sessionID, model string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if ps, ok := sm.sessions[sessionID]; ok {
		ps.Model = model
	}
}

// GetSessionSlashCommands returns the slash commands the agent reported as
// available in its init event for this session. Empty for terminal sessions
// or sessions whose agent hasn't emitted init yet. The bool indicates whether
// the session exists.
func (sm *SessionManager) GetSessionSlashCommands(sessionID string) ([]string, bool) {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		return nil, false
	}
	return ps.SlashCommands, true
}

type SessionInfo struct {
	ForkedFromID   string    `json:"forked_from_id,omitempty"`
	SessionID      string    `json:"session_id"`
	Status         string    `json:"status"`
	StartedAt      time.Time `json:"started_at"`
	LastActivityAt time.Time `json:"last_activity_at"`
	Agent          string    `json:"agent"`
	Source         string    `json:"source,omitempty"`
	Cwd            string    `json:"cwd"`
	Model          string    `json:"model,omitempty"`
	ControlMode    string    `json:"control_mode,omitempty"`
	Capabilities   []string  `json:"capabilities,omitempty"`
	CodexHomeID    string    `json:"codex_home_id,omitempty"`
	CodexHomeLabel string    `json:"codex_home_label,omitempty"`
}

func (sm *SessionManager) SessionControlMode(sessionID string) string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	if state := sm.sessions[sessionID]; state != nil {
		return sessionControlMode(state)
	}
	return ""
}

func sessionControlMode(state *ProcessState) string {
	if state.Agent == adapter.AgentCodex && state.ControlMode == "" {
		return protocol.ControlLegacyReadOnly
	}
	return state.ControlMode
}

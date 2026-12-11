package session

import (
	"log/slog"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

func isNativeCodexTerminal(ps *ProcessState) bool {
	return ps.Agent == adapter.AgentCodex && ps.Source == "terminal" &&
		sessionControlMode(ps) == protocol.ControlLegacyReadOnly && ps.Backend == nil && ps.Cmd == nil
}

func (sm *SessionManager) EndMonitoredProcess(sessionID string, pid int) {
	sm.setSessionExited(sessionID, protocol.ExitReasonUnknown, func(ps *ProcessState) bool {
		return ps.Source == "terminal" && ps.Pid == pid && ps.ControlMode != protocol.ControlManaged && ps.Status != protocol.StatusExited
	})
}

func (sm *SessionManager) HasExitedCodexTerminal(sessionID string) bool {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	ps := sm.sessions[sessionID]
	return ps != nil && isNativeCodexTerminal(ps) && ps.Status == protocol.StatusExited
}

// ReconcileNativeCodexTerminals checks every upgrade admission, including the
// cutover barrier. Background checks only scan if an unbound observation needs
// repair. An empty successful census can retire unbound sessions; a cwd miss
// alone cannot (the CLI may have switched directories).
func (sm *SessionManager) ReconcileNativeCodexTerminals(list func() ([]platform.ProcessSnapshot, error), upgrade bool, logger *slog.Logger) bool {
	type observation struct {
		id       string
		pid      int
		activity time.Time
		status   string
	}
	var observed []observation
	sm.mu.RLock()
	for id, ps := range sm.sessions {
		if isNativeCodexTerminal(ps) && !terminalForUpdate(ps.Status) && (upgrade || ps.Pid == 0 || !watcher.IsProcessAlive(ps.Pid)) {
			observed = append(observed, observation{id, ps.Pid, ps.LastActivityAt, ps.Status})
		}
	}
	sm.mu.RUnlock()
	if !upgrade && len(observed) == 0 {
		return false
	}
	processes, err := list()
	if err != nil {
		if upgrade {
			logger.Warn("daemon update blocked", "reason", "codex_process_scan_failed", "error", err)
			for _, item := range observed {
				logger.Info("unverified Codex session", "session", item.id, "status", item.status, "pid", item.pid)
			}
		}
		return true
	}
	if len(processes) == 0 {
		for _, item := range observed {
			if item.pid > 0 && watcher.IsProcessAlive(item.pid) {
				continue
			}
			sm.setSessionExited(item.id, protocol.ExitReasonUnknown, func(ps *ProcessState) bool {
				return isNativeCodexTerminal(ps) && !terminalForUpdate(ps.Status) && ps.Pid == item.pid && ps.LastActivityAt == item.activity
			})
		}
	}
	if !upgrade {
		return false
	}
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	busy := sm.updateAdmissions.Load() != 0
	if busy {
		logger.Info("daemon update blocked", "reason", "operation_in_progress")
	}
	for id, ps := range sm.sessions {
		if terminalForUpdate(ps.Status) {
			continue
		}
		reason := "active_session"
		if isNativeCodexTerminal(ps) && ps.Pid == 0 {
			reason = "unresolved_terminal_binding"
			if watcher.NativeCodexTerminalPID(processes, ps.Cwd) > 0 {
				reason = "live_terminal_in_directory"
			}
		}
		logger.Info("daemon update blocked", "session", id, "status", ps.Status, "pid", ps.Pid, "reason", reason)
		busy = true
	}
	for _, proc := range processes {
		logger.Info("daemon update blocked", "reason", "live_native_codex_process", "pid", proc.PID)
	}
	return busy || len(processes) != 0
}

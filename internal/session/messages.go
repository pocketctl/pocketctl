package session

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"io"
	"log/slog"
	"path/filepath"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/approval"
	appconfig "github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/ptyscan"
)

// ResolveInteractivePrompt writes the user's menu choice back to the PTY so the
// agent's blocking selection prompt proceeds. The choice is the on-screen option
// index (e.g. "1"); we append a CR the same way SendMessage submits chat input.
// requestID must match the scanner's currently-active prompt or the response is
// rejected (stale/late answer for an already-resolved or superseded prompt).
func (sm *SessionManager) ResolveInteractivePrompt(sessionID, requestID, choice string) error {
	_, release, err := sm.acquireObserverDrive(context.Background(), sessionID)
	if err != nil {
		return err
	}
	defer release()
	if choice == "" {
		return fmt.Errorf("empty choice")
	}

	// opencode sessions answer questions via the serve API. choice is the
	// selected option label; opencode expects answers as [[label]].
	if b := sm.opencodeBackendFor(sessionID); b != nil {
		return b.coord.server.ReplyQuestion(context.Background(), sessionID, requestID, [][]string{{choice}})
	}

	sm.mu.Lock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		sm.mu.Unlock()
		return fmt.Errorf("session not found: %s", sessionID)
	}
	scanner := ps.PTYScanner
	ptyFile := ps.PTY
	if scanner == nil || ptyFile == nil {
		sm.mu.Unlock()
		return fmt.Errorf("session %s has no pending PTY prompt", sessionID)
	}
	keys, err := scanner.ClaimChoice(requestID, choice)
	if err != nil {
		sm.mu.Unlock()
		return err
	}
	// Keep the session lock until the choice is written, before the startup
	// goroutine can submit its task into this same PTY.
	_, writeErr := ptyFile.Write([]byte(keys))
	sm.mu.Unlock()
	if err := writeErr; err != nil {
		return fmt.Errorf("write choice to PTY: %w", err)
	}
	sm.outputCh <- protocol.DaemonEvent{Type: "interaction_result", SessionID: sessionID, RequestID: requestID,
		Operation: "interactive_response", Status: "submitted", Choice: choice}
	// Persist a neutral closure for refresh/replay and other owner devices.
	sm.outputCh <- protocol.DaemonEvent{Type: "interactive_resolved", SessionID: sessionID, RequestID: requestID,
		Status: "submitted", Choice: choice}
	return nil
}

func (sm *SessionManager) PendingInteractivePrompt(sessionID string) (protocol.DaemonEvent, bool) {
	sm.mu.RLock()
	ps, ok := sm.sessions[sessionID]
	var prompt *ptyscan.PendingPrompt
	if ok && ps.PTYScanner != nil {
		prompt = ps.PTYScanner.ActivePrompt()
	}
	sm.mu.RUnlock()
	if !ok || prompt == nil {
		return protocol.DaemonEvent{}, false
	}

	input, _ := json.Marshal(map[string]any{
		"prompt":  prompt.PromptText,
		"options": prompt.Options,
	})
	return protocol.DaemonEvent{
		Type:      "interactive_prompt",
		SessionID: sessionID,
		RequestID: prompt.RequestID,
		Input:     input,
	}, true
}

func (sm *SessionManager) readOutput(ctx context.Context, proc interface{ Wait() error }, stdout io.Reader, adp adapter.AgentAdapter, ps *ProcessState) {
	sm.drainStreamOutput(stdout, adp, ps)
	sm.finalizeProcessExit(ctx, proc.Wait(), ps)
}

// drainStreamOutput parses the one-shot process stdout into events. It never
// Waits; the caller owns the single Wait call for the process.
func (sm *SessionManager) drainStreamOutput(stdout io.Reader, adp adapter.AgentAdapter, ps *ProcessState) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)

	initSeen := false
	for scanner.Scan() {
		line := scanner.Text()
		events, err := adp.ParseStreamLine(line)
		if err != nil {
			sm.outputCh <- protocol.DaemonEvent{
				Type: "error", SessionID: ps.SessionID, Error: fmt.Sprintf("parse error: %v", err),
			}
			continue
		}
		if sid := adp.SessionID(); sid != "" {
			sm.mu.RLock()
			oldID := ps.SessionID
			sm.mu.RUnlock()
			if cwd, agent, changed := sm.remapSessionID(oldID, sid); changed {
				sm.outputCh <- protocol.DaemonEvent{
					Type: "session_id_changed", SessionID: sid, OldSessionID: oldID,
				}
				// Trigger title extraction from JSONL for daemon-created sessions
				if sm.OnSessionIDResolved != nil {
					sm.OnSessionIDResolved(sid, cwd, agent)
				}
			}
		}
		// Cache slash commands reported by the agent's init event (emitted once,
		// alongside sessionID) — the authoritative list of commands available in
		// the current (-p) environment.
		if !initSeen && len(adp.SlashCommands()) > 0 {
			initSeen = true
			sm.mu.Lock()
			ps.SlashCommands = adp.SlashCommands()
			sm.mu.Unlock()
		}
		// Update last activity on each received event
		if len(events) > 0 {
			sm.mu.Lock()
			ps.LastActivityAt = time.Now()
			sm.mu.Unlock()
		}
		for _, evt := range events {
			if evt.SessionID == "" {
				evt.SessionID = ps.SessionID
			}
			protocol.FinalizeAgentPlanEvent(&evt)
			if evt.Effort != "" {
				sm.SetSessionEffort(ps.SessionID, evt.Effort)
			}
			sm.ObservePermissionEvent(evt)
			if evt.Type == "session_status" {
				// Turn terminal must precede the session status on the wire.
				sm.observeAgentStatusForTurn(ps.SessionID, evt.Status)
			}
			sm.outputCh <- evt
		}
	}
}

// finalizeProcessExit applies the terminal status semantics after the
// process's single Wait returned.
func (sm *SessionManager) finalizeProcessExit(ctx context.Context, exitErr error, ps *ProcessState) {
	now := time.Now()
	status := protocol.StatusCompleted
	exitReason := protocol.ExitReasonNormalExit
	if exitErr != nil {
		if ctx.Err() == context.Canceled {
			status = protocol.StatusKilled
			exitReason = protocol.ExitReasonSignalKill
		} else {
			status = protocol.StatusError
			exitReason = protocol.ExitReasonProcessCrash
		}
	}
	// The turn terminalizes before the session status is published; a
	// normally-completed turn was already closed by the agent's own
	// session_status event, so this only fires for missing-evidence exits.
	sm.terminalizeTurnOnExit(ps.SessionID, exitReason)
	sm.mu.Lock()
	ps.Status = status
	ps.LastActivityAt = now
	sm.mu.Unlock()
	sm.outputCh <- protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      ps.SessionID,
		Status:         status,
		LastActivityAt: now.UTC().Format(time.RFC3339),
	}
}

// dispatchUserMessage is the legacy send path (backend / PTY / resume) — the
// turn reservation and addendum logic in SendMessageWithInput wraps it.
func (sm *SessionManager) dispatchUserMessage(ctx context.Context, sessionID string, content string) error {
	return sm.dispatchUserMessageWithContext(ctx, sessionID, content, nil)
}

func (sm *SessionManager) dispatchUserMessageWithContext(ctx context.Context, sessionID string, content string, hidden *memorycontext.PreparedContext) error {
	return sm.dispatchUserMessageWithContextReceipt(ctx, sessionID, content, hidden, nil)
}

func (sm *SessionManager) dispatchUserMessageWithContextReceipt(ctx context.Context, sessionID string, content string, hidden *memorycontext.PreparedContext, delivered *bool) error {
	releaseAdmission, gateErr := sm.admitUpdateSensitiveOperation()
	if gateErr != nil {
		return gateErr
	}
	defer releaseAdmission()
	correlation := userMessageCorrelationFrom(ctx)
	ctx, release, err := sm.acquireObserverDrive(ctx, sessionID)
	if err != nil {
		return err
	}
	defer release()
	sm.mu.RLock()
	ps, ok := sm.sessions[sessionID]
	sm.mu.RUnlock()
	if !ok {
		// acquireObserverDrive performs the single history hydration before it
		// grants a stable lease. Never discover new authority after that point.
		return fmt.Errorf("session not found: %s", sessionID)
	}
	// Server-kind sessions (opencode) are driven via their SessionBackend over
	// HTTP; the reply is forwarded by the SSE demux (owned) or DirWatch (terminal).
	if ps.Backend != nil {
		sm.mu.Lock()
		ps.LastActivityAt = time.Now()
		src := ps.Source
		agent := ps.Agent
		sm.mu.Unlock()
		var sendErr error
		if codex, ok := ps.Backend.(*CodexAppServerBackend); hidden != nil && ok && delivered != nil {
			*delivered, sendErr = codex.sendWithContextResult(ctx, sessionID, content, hidden)
		} else if aware, ok := ps.Backend.(interface {
			SendWithContext(context.Context, string, string, *memorycontext.PreparedContext) error
		}); hidden != nil && ok {
			sendErr = aware.SendWithContext(ctx, sessionID, content, hidden)
		} else {
			sendErr = ps.Backend.Send(ctx, sessionID, content)
		}
		if sendErr != nil {
			return sendErr
		}
		sm.acceptMemoryInput(correlation.MemorySource)
		// Terminal sessions receive the native user event through DirWatch.
		if src != "terminal" && agent != adapter.AgentCodex && agent != adapter.AgentDSH {
			sm.outputCh <- protocol.DaemonEvent{Type: "user_text", SessionID: sessionID, Text: content,
				MemorySource: correlation.MemorySource, RequestID: correlation.RequestID, MsgID: correlation.MsgID, TurnID: correlation.TurnID, RetryOfTurnID: correlation.RetryOfTurnID}
		}
		return nil
	}

	// ps is non-nil here — safe to read fields.
	sm.mu.RLock()
	cwd := ps.Cwd
	agentType := ps.Agent
	isRunning := ps.Status == protocol.StatusRunning || ps.Status == "busy"
	isExited := ps.Status == protocol.StatusExited || ps.Status == protocol.StatusCompleted
	source := ps.Source
	pid := ps.Pid
	sm.mu.RUnlock()
	// Update last activity — user sent a message
	sm.mu.Lock()
	ps.LastActivityAt = time.Now()
	sm.mu.Unlock()

	// Terminal session: check if process is still alive
	if source == "terminal" && pid > 0 {
		if isProcessAlive(pid) {
			if isRunning {
				// Terminal Claude is actively working — cannot send
				return fmt.Errorf("session busy in terminal")
			}
			// Terminal Claude is idle (waiting for input) — send via --resume
			return sm.sendToIdleTerminal(ctx, ps, content)
		}
		// Process is dead — resume from exited state or fall through
		if !isExited {
			// Mark as exited first if not already
			sm.SetSessionExited(sessionID, protocol.ExitReasonNormalExit)
		}
		// Fall through to spawn new --resume with stdout capture
	}

	// Terminal session in exited state (process already dead) — resume via new process
	if source == "terminal" && isExited {
		// Will spawn claude --resume below
	}

	// interactive-web-session D1/D4: daemon (web-created) session writes the
	// message to the persistent PTY claude's stdin (CR-terminated). No respawn —
	// the same interactive process handles all messages, preserving context.
	if source == "daemon" {
		sm.mu.RLock()
		ptyFile := ps.PTY
		claudePrint := ps.ClaudePrintSession
		sm.mu.RUnlock()
		if ptyFile == nil {
			if agentType != adapter.AgentCodex && !claudePrint {
				return fmt.Errorf("daemon session interactive pty unavailable (process exited)")
			}
		} else if !isProcessAlive(pid) {
			return fmt.Errorf("daemon session interactive pty unavailable (process exited)")
		} else {
			sm.mu.Lock()
			ps.Status = protocol.StatusRunning
			ps.LastActivityAt = time.Now()
			sm.mu.Unlock()
			// B (web-post-send-feedback): notify web the turn is running. PTY interactive
			// mode previously omitted this, so the UI had no "working" feedback until
			// the adapter emitted Completed at turn end.
			sm.outputCh <- protocol.DaemonEvent{
				Type:           "session_status",
				SessionID:      ps.SessionID,
				Status:         protocol.StatusRunning,
				LastActivityAt: time.Now().UTC().Format(time.RFC3339),
			}
			if _, err := writePTYPrompt(ctx, ptyFile, content); err != nil {
				// B: stdin write failed — roll back so web doesn't sit on "running" forever.
				sm.mu.Lock()
				ps.Status = protocol.StatusError
				sm.mu.Unlock()
				sm.outputCh <- protocol.DaemonEvent{
					Type:      "session_status",
					SessionID: ps.SessionID,
					Status:    protocol.StatusError,
				}
				return fmt.Errorf("pty stdin write: %w", err)
			}
			sm.acceptMemoryInput(correlation.MemorySource)
			sm.outputCh <- protocol.DaemonEvent{
				Type:          "user_text",
				SessionID:     ps.SessionID,
				Text:          content,
				MemorySource:  correlation.MemorySource,
				RequestID:     correlation.RequestID,
				MsgID:         correlation.MsgID,
				RetryOfTurnID: correlation.RetryOfTurnID,
				TurnID:        correlation.TurnID,
			}
			// Record the slash command (if any) so the tailer's JSONLStreamParser
			// can attach it to the next command_receipt (e.g. /compact, /clear).
			if ps.Tailer != nil {
				ps.Tailer.SetPendingCmd(content)
			}
			return nil
		}
	}

	// Below: terminal or daemon-exec session in a dormant state — resume via a
	// new one-shot process (claude -p --resume / codex exec resume).
	if agentType == "" {
		agentType = adapter.AgentClaude
	}
	cliPath, err := findAgentCLI(agentType)
	if err != nil {
		return err
	}
	sm.mu.RLock()
	resumeConfig := protocol.SessionConfig{Permission: clonePermission(ps.Permission), Model: ps.Model}
	claudePrint, firstPrint := ps.ClaudePrintSession, ps.ClaudePrintSession && !ps.ClaudePrintStarted
	printEnv := append([]string(nil), ps.ClaudePrintEnv...)
	sm.mu.RUnlock()
	var args []string
	if agentType == adapter.AgentClaude && (hidden != nil || claudePrint) {
		resumeID := sessionID
		if firstPrint {
			resumeID = ""
		}
		args = adapter.BuildClaudeArgsWithContext(content, resumeID, resumeConfig, hidden)
		refreshArgs, err := memorycontext.ClaudeContextRefreshArgs(ctx, cliPath)
		if err != nil {
			return err
		}
		args = append(args, refreshArgs...)
		if firstPrint {
			for i := 0; i+1 < len(args); i++ {
				if args[i] == "--session-id" {
					args[i+1] = sessionID
					break
				}
			}
		}
	} else {
		launcher := adapter.NewLauncher(agentType)
		args = launcher.BuildResumeArgs(content, sessionID, resumeConfig)
	}
	ctx, cancel := context.WithCancel(ctx)
	entry, err := sm.reserveOwnedResume(sessionID, cancel)
	if err != nil {
		cancel()
		return err
	}
	spec := resumeLaunchSpec{Path: cliPath, Args: args, Dir: cwd}
	if claudePrint {
		spec.Env = printEnv
	}
	if agentType == adapter.AgentClaude {
		spec.Env, err = sm.claudeResumeEnv(sessionID, cwd, resumeConfig.Permission, spec.Env, !claudePrint)
		if err != nil {
			cancel()
			sm.finishOwnedResume(entry, err)
			return err
		}
	}
	spec.Args, spec.Env, err = appconfig.ApplyTaskTools(agentType, spec.Args, spec.Env)
	if err == nil && claudePrint && sm.approvalEnabled && sm.approvals != nil {
		spec.Args, err = approval.WithProcessHook(spec.Args, sm.pocketctlPath)
	}
	if err != nil {
		cancel()
		sm.finishOwnedResume(entry, err)
		return err
	}
	proc, err := sm.startResumeProcess(ctx, spec)
	if err != nil {
		cancel()
		sm.finishOwnedResume(entry, err)
		return err
	}
	if !sm.attachOwnedResume(entry, proc) {
		cancel()
		_ = proc.Kill()
		waitErr := proc.Wait()
		sm.finishOwnedResume(entry, waitErr)
		return errResumeShuttingDown
	}

	sm.acceptMemoryInput(correlation.MemorySource)
	adp := sm.newStreamAdapter(ps, agentType, content)
	sm.mu.Lock()
	ps.Cmd = resumeProcessCmd(proc)
	if claudePrint {
		ps.ClaudePrintStarted = true
		ps.Pid = proc.PID()
		if ps.Pid > 0 {
			sm.childPids[ps.Pid] = true
		}
	}
	ps.Cancel = cancel
	ps.Status = protocol.StatusRunning
	ps.Source = source // Keep original source
	sm.mu.Unlock()

	// claude -p (stream-json) does not echo the user's message, so emit it ourselves.
	sm.outputCh <- protocol.DaemonEvent{
		Type:          "user_text",
		SessionID:     ps.SessionID,
		Text:          content,
		MemorySource:  correlation.MemorySource,
		RequestID:     correlation.RequestID,
		MsgID:         correlation.MsgID,
		RetryOfTurnID: correlation.RetryOfTurnID,
		TurnID:        correlation.TurnID,
	}
	go func() {
		sm.drainStreamOutput(proc.Stdout(), adp, ps)
		waitErr := proc.Wait()
		sm.finalizeProcessExit(ctx, waitErr, ps)
		sm.finishOwnedResume(entry, waitErr)
		sm.publishResumeFailure(ctx, proc, waitErr, sessionID, cwd, correlation, agentType, cliPath)
	}()
	return nil
}

// RequiresResume reports whether SendMessage would have to recreate a dormant
// root-session process. Relay attaches a resume quota grant only for this path;
// messages written to an already-live PTY/backend stay within the existing slot.
func (sm *SessionManager) RequiresResume(sessionID string) bool {
	sm.mu.RLock()
	ps, ok := sm.sessions[sessionID]
	if !ok {
		sm.mu.RUnlock()
		// Relay may retain an OpenCode session longer than discovery's live
		// polling window. Load that exact session from the shared serve before
		// classifying the request as a process resume; otherwise the daemon both
		// requests the wrong quota grant and reserves a default Claude turn.
		if !sm.EnsureOpencodeSessionLoaded(sessionID) {
			return true
		}
		sm.mu.RLock()
		ps, ok = sm.sessions[sessionID]
		if !ok {
			sm.mu.RUnlock()
			return true
		}
	}
	backend := ps.Backend
	status := ps.Status
	pid := ps.Pid
	pty := ps.PTY
	source := ps.Source
	sm.mu.RUnlock()
	if backend != nil {
		return false
	}
	if status == protocol.StatusExited || status == protocol.StatusCompleted || status == protocol.StatusError || status == protocol.StatusKilled {
		return true
	}
	if source == "daemon" {
		return pty == nil || pid <= 0 || !isProcessAlive(pid)
	}
	if source == "terminal" {
		return pid <= 0 || !isProcessAlive(pid)
	}
	return false
}

// sendToIdleTerminal sends a message to a terminal session that's idle (alive but waiting for input).
// Uses a one-shot resume (claude --resume / codex exec resume) without stdout capture — the JSONL
// tailer handles event forwarding.
func (sm *SessionManager) sendToIdleTerminal(ctx context.Context, ps *ProcessState, content string) error {
	agentType := ps.Agent
	if agentType == "" {
		agentType = adapter.AgentClaude
	}
	correlation := userMessageCorrelationFrom(ctx)
	launchSessionID, launchCwd := ps.SessionID, ps.Cwd
	cliPath, err := findAgentCLI(agentType)
	if err != nil {
		return err
	}

	launcher := adapter.NewLauncher(agentType)
	args := launcher.BuildResumeArgs(content, ps.SessionID, protocol.SessionConfig{Permission: clonePermission(ps.Permission)})
	ctx, cancel := context.WithCancel(ctx)
	entry, err := sm.reserveOwnedResume(ps.SessionID, cancel)
	if err != nil {
		cancel()
		return err
	}
	// D1: capture stdout stream-json + adapter (unified command feedback path, like daemon sessions).
	spec := resumeLaunchSpec{Path: cliPath, Args: args, Dir: ps.Cwd}
	if agentType == adapter.AgentClaude {
		spec.Env, err = sm.claudeResumeEnv(ps.SessionID, ps.Cwd, ps.Permission, nil, true)
		if err != nil {
			cancel()
			sm.finishOwnedResume(entry, err)
			return err
		}
	}
	spec.Args, spec.Env, err = appconfig.ApplyTaskTools(agentType, spec.Args, spec.Env)
	if err != nil {
		cancel()
		sm.finishOwnedResume(entry, err)
		return err
	}
	proc, err := sm.startResumeProcess(ctx, spec)
	if err != nil {
		cancel()
		sm.finishOwnedResume(entry, err)
		return err
	}
	if !sm.attachOwnedResume(entry, proc) {
		cancel()
		_ = proc.Kill()
		waitErr := proc.Wait()
		sm.finishOwnedResume(entry, waitErr)
		return errResumeShuttingDown
	}

	sm.acceptMemoryInput(correlation.MemorySource)
	adp := sm.newStreamAdapter(ps, agentType, content)
	now := time.Now()
	sm.mu.Lock()
	ps.Cmd = resumeProcessCmd(proc)
	ps.Cancel = cancel
	ps.Status = protocol.StatusRunning
	ps.LastActivityAt = now
	sm.mu.Unlock()

	// Notify web that session is now running
	sm.outputCh <- protocol.DaemonEvent{
		Type:           "session_status",
		SessionID:      ps.SessionID,
		Status:         protocol.StatusRunning,
		LastActivityAt: time.Now().UTC().Format(time.RFC3339),
	}

	// Legacy tailers pause while stdout is projected. Claude JSONL V2 owns event
	// identity, so it remains active and stdout is only drained; otherwise a
	// later daemon restart would hydrate the same turn under a new identity.
	tailerOwnsEvents := ps.Tailer != nil && ps.Tailer.StableEventIDs()
	if ps.Tailer != nil && !tailerOwnsEvents {
		ps.Tailer.Pause()
	}

	// Wait for --resume to finish in background; forward stdout events via adapter.
	go func() {
		defer func() {
			if ps.Tailer != nil && !tailerOwnsEvents {
				ps.Tailer.Resume()
			}
		}()
		scanner := bufio.NewScanner(proc.Stdout())
		scanner.Buffer(make([]byte, 1024*1024), 1024*1024)
		for scanner.Scan() {
			if tailerOwnsEvents {
				continue
			}
			events, perr := adp.ParseStreamLine(scanner.Text())
			if perr != nil {
				continue
			}
			for _, evt := range events {
				if evt.SessionID == "" {
					evt.SessionID = ps.SessionID
				}
				protocol.FinalizeAgentPlanEvent(&evt)
				sm.ObservePermissionEvent(evt)
				sm.outputCh <- evt
			}
		}
		waitErr := proc.Wait()
		resumeNow := time.Now()
		status := protocol.StatusIdle
		exitReason := ""
		if waitErr != nil {
			status = protocol.StatusError
			exitReason = protocol.ExitReasonProcessCrash
			if ctx.Err() == context.Canceled {
				status = protocol.StatusKilled
				exitReason = protocol.ExitReasonSignalKill
			}
		}
		if waitErr != nil {
			sm.terminalizeTurnOnExit(ps.SessionID, exitReason)
		} else {
			// Successful one-shot resume = a completed turn (the stream events
			// may already have closed it; terminalization is idempotent).
			sm.observeAgentStatusForTurn(ps.SessionID, protocol.StatusIdle)
		}
		sm.mu.Lock()
		// Only a successful one-shot returns the still-live terminal session to
		// idle. Preserve failures so callers do not mistake a rejected resume for
		// a completed turn.
		ps.Status = status
		ps.LastActivityAt = resumeNow
		sm.mu.Unlock()
		sm.finishOwnedResume(entry, waitErr)
		sm.publishResumeFailure(ctx, proc, waitErr, launchSessionID, launchCwd, correlation, agentType, cliPath)

		sm.outputCh <- protocol.DaemonEvent{
			Type:           "session_status",
			SessionID:      ps.SessionID,
			Status:         status,
			LastActivityAt: resumeNow.UTC().Format(time.RFC3339),
		}

		if waitErr != nil {
			return
		}
		// Trigger notification callback only after a successful resume whose
		// turn actually completed — never for interrupted/failed/abandoned.
		if sm.OnNotifyTerminal != nil && sm.turnAllowsCompletionSideEffects(ps.SessionID) {
			sm.OnNotifyTerminal(ps.SessionID, ps.TTY)
		}
	}()

	return nil
}

func (sm *SessionManager) publishResumeFailure(ctx context.Context, proc resumeProcess, waitErr error, launchSessionID, launchCwd string, correlation userMessageCorrelation, agentType, cliPath string) {
	if waitErr == nil || ctx.Err() == context.Canceled {
		return
	}
	diagnostic := ResumeProcessDiagnostic{ExitCode: -1}
	if source, ok := proc.(interface {
		ResumeDiagnostic() ResumeProcessDiagnostic
	}); ok {
		diagnostic = source.ResumeDiagnostic()
	}
	// Raw stderr can contain prompt fragments or credentials. Keep it only in
	// the bounded process-local buffer and record a content-free classification.
	slog.Warn("agent resume process failed",
		"session_id", launchSessionID, "request_id", correlation.RequestID, "msg_id", correlation.MsgID, "turn_id", correlation.TurnID,
		"agent", agentType, "executable", filepath.Base(cliPath), "cwd", launchCwd,
		"exit_code", diagnostic.ExitCode, "context_canceled", false,
		"stderr_present", diagnostic.Stderr != "", "stderr_bytes", len(diagnostic.Stderr))
	errorText := "Agent process exited unexpectedly"
	if diagnostic.ExitCode >= 0 {
		errorText = fmt.Sprintf("Agent process exited with code %d", diagnostic.ExitCode)
	}
	sm.outputCh <- protocol.DaemonEvent{
		Type: "error", SessionID: launchSessionID, RequestID: correlation.RequestID, MsgID: correlation.MsgID,
		TurnID: correlation.TurnID, Operation: "user_message", Reason: "execution_failed", Error: errorText,
	}
}

func (sm *SessionManager) newStreamAdapter(ps *ProcessState, agentType, prompt string) adapter.AgentAdapter {
	if agentType == adapter.AgentClaude {
		adp := adapter.NewClaudeAdapter(prompt)
		sm.mu.RLock()
		sessionID, cwd := ps.SessionID, ps.Cwd
		sm.mu.RUnlock()
		if root := sm.ownedMemoryStreamRoot(sessionID); root != "" {
			adp.SetMemoryNativeRoot(root)
		}
		if path, err := adapter.ResolveJSONLPathFor(agentType, sessionID, cwd); err == nil {
			if err := adp.RestoreTaskState(path); err != nil {
				slog.Warn("restore Claude task state", "session", sessionID, "error", err)
			}
		}
		return adp
	}
	if agentType != adapter.AgentCodex {
		return adapter.NewAdapter(agentType, prompt)
	}

	sm.mu.Lock()
	state := ps.CodexPlanState
	sessionID := ps.SessionID
	cwd := ps.Cwd
	sm.mu.Unlock()
	if state == nil {
		state = adapter.NewCodexPlanState()
		if rollout, err := adapter.ResolveJSONLPathFor(adapter.AgentCodex, sessionID, cwd); err == nil {
			if restored, restoreErr := adapter.LoadCodexPlanState(rollout); restoreErr == nil {
				state = restored
			}
		}
		sm.mu.Lock()
		if ps.CodexPlanState == nil {
			ps.CodexPlanState = state
		} else {
			state = ps.CodexPlanState
		}
		sm.mu.Unlock()
	}
	return adapter.NewCodexAdapterWithPlanState(state)
}

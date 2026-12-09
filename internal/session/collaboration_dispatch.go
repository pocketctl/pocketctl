package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/teamcode"
)

var (
	ErrCollaborationAuthorization = errors.New("collaboration_authorization_invalid")
	ErrCollaborationBinding       = errors.New("collaboration_binding_mismatch")
	ErrCollaborationDuplicateCall = errors.New("collaboration_call_already_processed")
	ErrCollaborationSessionBusy   = errors.New("collaboration_session_busy")
)

func attemptKey(binding, attempt string) string {
	if attempt != "" {
		return binding + "/attempt/" + attempt
	}
	return binding
}
func codeAttempt(a *protocol.CollaborationAuthorization) string {
	if a.Delivery != nil && a.Delivery.Code != nil {
		return a.Delivery.AttemptID
	}
	return ""
}
func workspaceKey(a *protocol.CollaborationAuthorization) string {
	return attemptKey(a.BindingID, codeAttempt(a))
}

type collaborationNativeBinding struct {
	FreshCallID       string `json:",omitempty"`
	CodeAttempt       string
	PreparedCodeHead  string
	CodeLease         int64
	RuntimeModel      string
	RuntimeEffort     string
	RuntimePermission string
	ConfigRevision    int64
	ConfigHash        string
	NativeSessionID   string
	TeamSessionID     string
	BindingID         string
	BindingRevision   int64
	OfferID           string
	OfferRevision     int64
	OwnerUserID       int
	DaemonID          string
	Agent             string
}

// The logical binding is shared across calls. Its stock Codex writers and export
// sources have separate directories, including while an older export is pending.
func (b collaborationNativeBinding) directoryKey() string {
	if b.FreshCallID != "" && b.CodeAttempt == "" {
		return b.BindingID + "\x00codex-call\x00" + b.FreshCallID
	}
	return attemptKey(b.BindingID, b.CodeAttempt)
}

func ValidateCollaborationAuthorization(auth *protocol.CollaborationAuthorization, operation string) error {
	if auth == nil || auth.ProtocolVersion != protocol.TeamCollaborationProtocolV1 || auth.Operation != operation ||
		(auth.Delivery != nil && auth.Delivery.Code != nil && (operation != "create" || codeAttempt(auth) == "" || !protocol.ValidTeamDeliveryAttemptID(codeAttempt(auth)))) || auth.CallID == "" || auth.TeamSessionID == "" || auth.BindingID == "" || auth.BindingRevision <= 0 ||
		auth.OfferID == "" || auth.OfferRevision <= 0 || auth.OwnerUserID <= 0 || auth.DaemonID == "" {
		return ErrCollaborationAuthorization
	}
	return nil
}

func collaborationWorkspace(root, bindingID string) string {
	digest := sha256.Sum256([]byte(bindingID))
	return filepath.Join(root, ".pocketctl", "team", fmt.Sprintf("%x", digest[:12]))
}

func prepareCollaborationContext(value *protocol.CollaborationContext) (*memorycontext.PreparedContext, error) {
	if value == nil {
		return nil, nil
	}
	payload := value.StableText
	if value.MemoryContext != nil {
		payload += "\n" + collaborationMemorySelectionText(value.MemoryContext)
	}
	if value.StepInputHash != "" {
		payload += "\nstep-inputs:" + value.StepInputHash
	}
	digest := sha256.Sum256([]byte(payload))
	if value.SchemaVersion != 1 || value.ContextVersion < 0 || value.HistoryThroughEventSeq < 0 ||
		len(value.ContentHash) != 64 || len(value.PayloadHash) != 64 || hex.EncodeToString(digest[:]) != value.PayloadHash {
		return nil, ErrCollaborationAuthorization
	}
	return &memorycontext.PreparedContext{StableText: value.StableText, StableDigest: value.PayloadHash}, nil
}

func collaborationMemorySelectionText(value *protocol.CollaborationMemoryContext) string {
	lines := []string{fmt.Sprintf("%d|%s|%s", value.SchemaVersion, value.InstallationID, value.OwnerScopeID)}
	for _, reference := range value.References {
		lines = append(lines, fmt.Sprintf("%s|%s|%s|%s|%s",
			reference.SourceKind, reference.SourceID, reference.SourceVersion,
			reference.OwnerScopeID, reference.InstallationID))
	}
	return strings.Join(lines, "\n")
}

func (sm *SessionManager) prepareCollaborationMemoryContext(ctx context.Context, value *protocol.CollaborationContext, nativeSessionID, agent, content, requestID string) (*memorycontext.PreparedContext, memorycontext.Outcome) {
	if value == nil || value.MemoryContext == nil || len(value.MemoryContext.References) == 0 {
		return nil, memorycontext.Outcome{Kind: "skipped", Reason: "not_selected"}
	}
	memorySelection := value.MemoryContext
	if memorySelection.SchemaVersion != 1 || memorySelection.InstallationID == "" || memorySelection.OwnerScopeID == "" {
		return nil, memorycontext.Outcome{Kind: "skipped", Reason: "unreadable"}
	}
	sm.mu.RLock()
	coordinator := sm.memoryContext
	ready := sm.memoryContextReady
	sm.mu.RUnlock()
	if coordinator == nil || ready == nil || !ready() {
		return nil, memorycontext.Outcome{Kind: "skipped", Reason: "memory_unavailable"}
	}
	references := make([]memorycontext.SelectedReference, 0, len(memorySelection.References))
	for _, reference := range memorySelection.References {
		if reference.InstallationID != memorySelection.InstallationID || reference.OwnerScopeID != memorySelection.OwnerScopeID {
			return nil, memorycontext.Outcome{Kind: "skipped", Reason: "unreadable"}
		}
		references = append(references, memorycontext.SelectedReference{
			SourceKind: reference.SourceKind, SourceID: reference.SourceID,
			SourceVersion: reference.SourceVersion, OwnerScopeID: reference.OwnerScopeID,
			InstallationID: reference.InstallationID,
		})
	}
	return coordinator.Prepare(ctx, memorycontext.TurnRequest{
		ClientRequestID: requestID, SessionID: nativeSessionID, Agent: agent,
		Cwd: sm.cwdFor(nativeSessionID), UserContent: content, IsNewTurn: true,
		Mode:                 memorycontext.ModeEnabled,
		Capability:           sm.MemoryContextCapability(ctx, nativeSessionID, agent),
		ScopeInstallationIDs: []string{memorySelection.InstallationID},
		SelectedReferences:   references,
	})
}

func mergeCollaborationContext(base, selected *memorycontext.PreparedContext) *memorycontext.PreparedContext {
	if selected == nil {
		return base
	}
	if base != nil && base.StableText != "" {
		if selected.StableText != "" {
			selected.StableText = base.StableText + "\n\n" + selected.StableText
		} else {
			selected.StableText = base.StableText
		}
	}
	return selected
}

func collaborationInitialPrompt(content string, value *protocol.CollaborationContext) (string, error) {
	prepared, err := prepareCollaborationContext(value)
	if err != nil || prepared == nil {
		return content, err
	}
	return prepared.StableText + "\n\n[Current Team request]\n" + content, nil
}

func collaborationHasSelectedMemory(value *protocol.CollaborationContext) bool {
	return value != nil && value.MemoryContext != nil && len(value.MemoryContext.References) > 0
}

// rollbackCollaborationCreate only releases the reservation and native runtime
// owned by this create attempt. A failed native close keeps the binding as a
// quarantine, so retry cannot spawn a second thread beside the unclosed one.
func (sm *SessionManager) rollbackCollaborationCreate(binding collaborationNativeBinding, callID, workspace string, created *ProcessState) error {
	sm.collaborationMu.Lock()
	defer sm.collaborationMu.Unlock()
	if sm.collaborationBindings[attemptKey(binding.BindingID, binding.CodeAttempt)] != binding {
		return nil
	}
	if sm.collaborationCalls[callID] == binding.NativeSessionID {
		delete(sm.collaborationCalls, callID)
	}
	if err := sm.disposeFailedCollaborationSession(binding, workspace, created); err != nil {
		return fmt.Errorf("collaboration_create_cleanup_failed: %w", err)
	}
	delete(sm.collaborationBindings, attemptKey(binding.BindingID, binding.CodeAttempt))
	return nil
}

func (sm *SessionManager) disposeFailedCollaborationSession(binding collaborationNativeBinding, workspace string, created *ProcessState) error {
	if created == nil {
		return nil
	}
	sm.mu.RLock()
	owned := sm.sessions[binding.NativeSessionID] == created && created.SessionID == binding.NativeSessionID &&
		created.Source == "daemon" && created.Agent == binding.Agent && created.Cwd == workspace
	sm.mu.RUnlock()
	if !owned {
		return nil
	}
	_, release, err := sm.acquireObserverDrive(context.Background(), binding.NativeSessionID)
	if err != nil {
		return err
	}
	defer release()
	sm.mu.RLock()
	if sm.sessions[binding.NativeSessionID] != created || created.Source != "daemon" || created.Agent != binding.Agent || created.Cwd != workspace {
		sm.mu.RUnlock()
		return nil
	}
	backend, cancel, cmd, pty := created.Backend, created.Cancel, created.Cmd, created.PTY
	sm.mu.RUnlock()
	if backend != nil {
		// Codex Close detaches this thread through its native lifecycle; never
		// terminate the shared app-server or another terminal's runtime.
		if err := backend.Close(binding.NativeSessionID); err != nil {
			return err
		}
	} else {
		if cancel != nil {
			cancel()
		}
		if sm.approvals != nil {
			sm.approvals.DrainSession(binding.NativeSessionID)
		}
		if pty != nil {
			if err := pty.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
				return err
			}
		}
		if cmd != nil && cmd.Process != nil {
			// The existing lifecycle goroutine remains the single Wait owner.
			if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
				return err
			}
		}
	}
	sm.mu.Lock()
	if sm.sessions[binding.NativeSessionID] != created {
		sm.mu.Unlock()
		return nil
	}
	retirement, err := persistCollaborationRetirement(binding, workspace)
	if err != nil {
		sm.mu.Unlock()
		return err
	}
	if sm.collaborationRetirements == nil {
		sm.collaborationRetirements = make(map[string]*collaborationRetirement)
	}
	sm.collaborationRetirements[binding.NativeSessionID] = retirement
	delete(sm.sessions, binding.NativeSessionID)
	if cmd != nil && cmd.Process != nil {
		delete(sm.childPids, cmd.Process.Pid)
	}
	sm.mu.Unlock()
	sm.unregisterCwd(binding.NativeSessionID, workspace)
	if sm.fileLocks != nil {
		sm.fileLocks.ReleaseAll(binding.NativeSessionID)
	}
	return nil
}

// TeamCodeWorkspaceReceipt attests successful preparation only for the native
// process and locally prepared Git workspace bound to this exact lease.
func (sm *SessionManager) TeamCodeWorkspaceReceipt(auth *protocol.CollaborationAuthorization, native string, result error) *protocol.TeamCodeWorkspaceReceipt {
	if result == nil {
		if auth == nil || codeAttempt(auth) == "" || native == "" {
			return nil
		}
		sm.collaborationMu.Lock()
		binding, ok := sm.collaborationBindings[workspaceKey(auth)]
		sm.collaborationMu.Unlock()
		if !ok || binding.NativeSessionID != native || binding.PreparedCodeHead == "" ||
			binding.CodeLease != auth.Delivery.Code.LeaseGeneration {
			return nil
		}
	}
	return teamcode.WorkspaceReceipt(auth, result)
}

// CreateCollaborationSession creates a daemon-local session in an isolated,
// operator-authorized directory. No remote cwd or private session ID is accepted.
func (sm *SessionManager) CreateCollaborationSession(ctx context.Context, auth *protocol.CollaborationAuthorization, teamContext *protocol.CollaborationContext, agent, content string) (string, error) {
	return sm.createCollaborationSession(ctx, auth, teamContext, agent, content, nil)
}

// CreateCollaborationSessionRegistered waits for canonical native-session
// registration before sending the first turn or preparing its Memory grant.
func (sm *SessionManager) CreateCollaborationSessionRegistered(ctx context.Context, auth *protocol.CollaborationAuthorization, teamContext *protocol.CollaborationContext, agent, content string, register func(context.Context, string) error) (string, error) {
	return sm.createCollaborationSession(ctx, auth, teamContext, agent, content, register)
}

func (sm *SessionManager) createCollaborationSession(ctx context.Context, auth *protocol.CollaborationAuthorization, teamContext *protocol.CollaborationContext, agent, content string, register func(context.Context, string) error) (_ string, createErr error) {
	releaseAdmission, gateErr := sm.admitUpdateSensitiveOperation()
	if gateErr != nil {
		return "", gateErr
	}
	defer releaseAdmission()
	if agent == "agentteams" {
		return sm.prepareAgentTeamsCall(ctx, auth, teamContext, "", content, register)
	}
	controlSnapshot := sm.teamCommandControlSequence(ctx)
	if err := ValidateCollaborationAuthorization(auth, "create"); err != nil {
		return "", err
	}
	if _, err := teamStepInputBinding(auth, teamContext); err != nil {
		return "", err
	}
	permission, err := sm.validateTeamConfig(ctx, auth, agent)
	if err != nil {
		return "", err
	}
	if codeAttempt(auth) != "" {
		if permission == nil {
			local := sm.TeamConfigCapabilities(ctx, agent)
			if local == nil {
				return "", ErrCollaborationAuthorization
			}
			permission, err = teamPermission(agent, local.DefaultConfig.PermissionProfile)
			if err != nil {
				return "", err
			}
		}
		if (agent == adapter.AgentCodex && (permission.SandboxMode != "workspace-write" || permission.ApprovalPolicy != "on-request")) ||
			(agent == adapter.AgentClaude && permission.Mode != "manual" && permission.Mode != "acceptEdits") ||
			(agent != adapter.AgentCodex && agent != adapter.AgentClaude) {
			return "", fmt.Errorf("code workspace requires an authorized writable provider profile")
		}
	}
	if agent != adapter.AgentCodex && agent != adapter.AgentClaude && agent != adapter.AgentDSH {
		return "", fmt.Errorf("%w: unsupported provider", ErrCollaborationAuthorization)
	}
	sm.mu.RLock()
	policy := sm.cwdPolicy
	sm.mu.RUnlock()
	roots := policy.Roots()
	if len(roots) == 0 {
		return "", fmt.Errorf("%w: no daemon-local workspace root", ErrCwdNotAuthorized)
	}

	var previous *collaborationNativeBinding
	var releaseClaim func() error
	if auth.CodexFreshThread {
		if agent != adapter.AgentCodex || !sm.turnEnabled() || teamContext == nil || teamContext.StableText == "" || collaborationHasSelectedMemory(teamContext) {
			return "", fmt.Errorf("fresh Codex Team thread requires frozen Team Context without selected Memory")
		}
		if permission == nil {
			cap := sm.TeamConfigCapabilities(ctx, agent)
			if cap == nil || cap.CodexContextCapability != protocol.CapabilityTeamCodexFresh {
				return "", ErrCollaborationAuthorization
			}
			permission, err = teamPermission(agent, cap.DefaultConfig.PermissionProfile)
			if err != nil {
				return "", err
			}
		}
		releaseClaim, err = reserveCodexTeamCall(auth.CallID)
		if err != nil {
			return "", err
		}
		defer func() {
			if releaseClaim != nil && createErr != nil && !errors.Is(createErr, errNativeSessionCreateUncertain) {
				createErr = errors.Join(createErr, releaseClaim())
			}
		}()
		if auth.PreviousNativeSessionID != "" {
			prior, err := sm.previousCodexTeamThread(ctx, auth, roots[0])
			if err != nil {
				return "", err
			}
			previous = &prior
		}
	} else if auth.PreviousNativeSessionID != "" {
		return "", ErrCollaborationAuthorization
	}
	sm.collaborationMu.Lock()
	if sm.collaborationBindings == nil {
		sm.collaborationBindings = make(map[string]collaborationNativeBinding)
	}
	if sm.collaborationCalls == nil {
		sm.collaborationCalls = make(map[string]string)
	}
	if _, exists := sm.collaborationCalls[auth.CallID]; exists {
		sm.collaborationMu.Unlock()
		return "", ErrCollaborationDuplicateCall
	}
	if old, exists := sm.collaborationBindings[workspaceKey(auth)]; exists && (previous == nil || old != *previous) {
		if auth.CodexFreshThread {
			sm.collaborationMu.Unlock()
			return "", ErrCollaborationBinding
		}
		if auth.RequestedConfig == nil || (old.ConfigRevision > auth.ConfigRevision || (old.ConfigRevision == auth.ConfigRevision && old.ConfigHash == auth.ConfigHash)) || old.TeamSessionID != auth.TeamSessionID || old.OwnerUserID != auth.OwnerUserID || old.OfferID != auth.OfferID || old.DaemonID != auth.DaemonID {
			sm.collaborationMu.Unlock()
			return "", ErrCollaborationBinding
		}
		sm.mu.RLock()
		ps := sm.sessions[old.NativeSessionID]
		busy := ps != nil && (ps.Status == protocol.StatusRunning || ps.Status == protocol.StatusBusy || ps.Status == protocol.StatusRetry || ps.Status == protocol.StatusWaitingApproval || ps.Status == protocol.StatusWaitingQuestion)
		sm.mu.RUnlock()
		if busy {
			sm.collaborationMu.Unlock()
			return "", ErrCollaborationSessionBusy
		}
		if err := sm.disposeFailedCollaborationSession(old, collaborationWorkspace(roots[0], old.directoryKey()), ps); err != nil {
			sm.collaborationMu.Unlock()
			return "", err
		}
		delete(sm.collaborationBindings, workspaceKey(auth))
	}
	binding := collaborationNativeBinding{
		ConfigRevision: auth.ConfigRevision, ConfigHash: auth.ConfigHash,
		CodeAttempt: codeAttempt(auth), NativeSessionID: "creating", TeamSessionID: auth.TeamSessionID, BindingID: auth.BindingID,
		BindingRevision: auth.BindingRevision, OfferID: auth.OfferID, OfferRevision: auth.OfferRevision,
		OwnerUserID: auth.OwnerUserID, DaemonID: auth.DaemonID, Agent: agent,
	}
	if auth.CodexFreshThread {
		binding.FreshCallID = auth.CallID
	}
	if auth.RequestedConfig != nil {
		binding.RuntimeModel = auth.RequestedConfig.Model
		binding.RuntimePermission = auth.RequestedConfig.PermissionProfile
		if auth.RequestedConfig.ReasoningEffort != nil {
			binding.RuntimeEffort = *auth.RequestedConfig.ReasoningEffort
		}
	}
	sm.collaborationBindings[workspaceKey(auth)] = binding
	sm.collaborationMu.Unlock()
	workspace := collaborationWorkspace(roots[0], binding.directoryKey())
	if auth.CodexFreshThread {
		ctx = context.WithValue(ctx, codexTeamFirstTurnKey{}, &codexTeamFirstTurn{cwd: workspace})
	}
	var created *ProcessState
	defer func() {
		if createErr != nil && !errors.Is(createErr, errNativeSessionCreateUncertain) {
			cleanupErr := sm.rollbackCollaborationCreate(binding, auth.CallID, workspace, created)
			if cleanupErr != nil {
				releaseClaim = nil // An unclosed native session must retain its durable claim.
			}
			createErr = errors.Join(createErr, cleanupErr)
			if previous != nil {
				sm.collaborationMu.Lock()
				if _, exists := sm.collaborationBindings[workspaceKey(auth)]; !exists {
					sm.collaborationBindings[workspaceKey(auth)] = *previous
				}
				sm.collaborationMu.Unlock()
			}
		}
	}()

	prompt, err := collaborationInitialPrompt(content, teamContext)
	if err != nil {
		return "", err
	}
	selectedMemory := collaborationHasSelectedMemory(teamContext)
	stepInputs := auth.Delivery != nil && auth.Delivery.AttemptID != ""
	initialPrompt := prompt
	if auth.CodexFreshThread || stepInputs || selectedMemory || register != nil || agent == adapter.AgentClaude || agent == adapter.AgentDSH {
		initialPrompt = ""
	}
	cfg := protocol.SessionConfig{Agent: agent, Cwd: workspace, Prompt: initialPrompt, AutoCreateDir: true, ClaudePrintSession: agent == adapter.AgentClaude, Permission: permission}
	if auth.RequestedConfig != nil {
		cfg.Model = auth.RequestedConfig.Model
		if auth.RequestedConfig.ReasoningEffort != nil {
			cfg.Effort = *auth.RequestedConfig.ReasoningEffort
		}
	}
	nativeSessionID, err := sm.CreateSession(ctx, cfg)
	if nativeSessionID == "" && err == nil {
		err = ErrCollaborationBinding
	}
	if nativeSessionID != "" {
		sm.mu.RLock()
		created = sm.sessions[nativeSessionID]
		sm.mu.RUnlock()
		sm.collaborationMu.Lock()
		if sm.collaborationBindings[workspaceKey(auth)] != binding {
			sm.collaborationMu.Unlock()
			return "", ErrCollaborationBinding
		}
		binding.NativeSessionID = nativeSessionID
		sm.collaborationBindings[workspaceKey(auth)] = binding
		if err == nil {
			sm.collaborationCalls[auth.CallID] = nativeSessionID
		}
		sm.collaborationMu.Unlock()
	}
	if err != nil {
		return "", err
	}
	if ticket, ok := ctx.Value(codexTeamFirstTurnKey{}).(*codexTeamFirstTurn); ok {
		if ticket.threadID != nativeSessionID || ticket.client == nil || created == nil {
			return "", ErrCollaborationBinding
		}
		sm.mu.RLock()
		backend, managed := created.Backend.(*CodexAppServerBackend)
		sm.mu.RUnlock()
		if !managed {
			return "", ErrCollaborationBinding
		}
		if err := backend.verifyTeamWriter(ctx, nativeSessionID); err != nil {
			return "", err
		}
	}
	prepareCtx, preparation, finishPreparation := sm.startTeamStepPreparation(ctx, auth, nativeSessionID, controlSnapshot)
	defer finishPreparation()
	if err := prepareCtx.Err(); err != nil {
		return "", err
	}
	if auth.RequestedConfig != nil {
		receipt := sm.TeamConfigReceipt(ctx, auth, nativeSessionID)
		if receipt == nil || receipt.ConfigHash != auth.ConfigHash {
			return "", fmt.Errorf("team_actual_configuration_mismatch")
		}
	}
	if codeAttempt(auth) == "" && (agent == adapter.AgentClaude || agent == adapter.AgentDSH || agent == adapter.AgentCodex) {
		if err := persistCollaborationNative(binding, workspace); err != nil {
			return "", err
		}
	}
	if register != nil && selectedMemory && sm.MemoryContextCapability(ctx, nativeSessionID, agent) != memorycontext.CapabilityNativeHiddenV1 {
		return "", fmt.Errorf("team_memory_context_unsupported_adapter")
	}
	if register != nil {
		if err := register(prepareCtx, nativeSessionID); err != nil {
			return "", err
		}
	}
	if err := sm.prepareTeamStepInputs(prepareCtx, auth, teamContext, workspace); err != nil {
		return "", err
	}
	if auth.Delivery != nil && auth.Delivery.Code != nil {
		if policy.Allows(workspace) != nil {
			return "", ErrCwdNotAuthorized
		}
		repo, e := teamcode.Resolve(prepareCtx, agent, auth, policy.Allows)
		if e != nil {
			return "", e
		}
		if e = teamcode.Prepare(prepareCtx, workspace, repo, auth); e != nil {
			return "", fmt.Errorf("%w: %w", teamcode.ErrPreparation, e)
		}
		head, e := teamcode.Head(prepareCtx, workspace)
		if e != nil {
			return "", e
		}
		sm.collaborationMu.Lock()
		binding.PreparedCodeHead = head
		binding.CodeLease = auth.Delivery.Code.LeaseGeneration
		sm.collaborationBindings[workspaceKey(auth)] = binding
		sm.collaborationMu.Unlock()
		if e = persistCollaborationNative(binding, workspace); e != nil {
			return "", e
		}
	}
	if auth.CodexFreshThread || stepInputs || selectedMemory || register != nil || agent == adapter.AgentClaude || agent == adapter.AgentDSH {
		base, baseErr := prepareCollaborationContext(teamContext)
		if baseErr != nil {
			return "", baseErr
		}
		var selected *memorycontext.PreparedContext
		if selectedMemory {
			var outcome memorycontext.Outcome
			selected, outcome = sm.prepareCollaborationMemoryContext(prepareCtx, teamContext, nativeSessionID, agent, content, auth.CallID)
			if selected == nil {
				return "", fmt.Errorf("team_memory_context_%s", outcome.Reason)
			}
		}
		prompt, hidden := collaborationDelivery(agent, content, mergeCollaborationContext(base, selected))
		if err := sm.admitTeamStep(ctx, prepareCtx, preparation, UserMessageInput{
			SessionID: nativeSessionID, Content: prompt, RequestID: auth.CallID, MsgID: auth.CallID,
			InputMode: protocol.InputModeNewTurn, HiddenContext: hidden,
			SkipMemoryContext: true,
		}); err != nil {
			sm.recordMemoryContextReceipt(ctx, selected, false, "dispatch_failed")
			if auth.CodexFreshThread && errors.Is(err, errNativeSessionCreateUncertain) {
				return nativeSessionID, err
			}
			return "", err
		}
	}
	if previous != nil {
		sm.releaseRotatedCodexTeamRuntime(ctx, *previous, roots[0])
	}
	return nativeSessionID, nil
}

// DispatchCollaborationMessage drives only the session recorded for the exact
// binding tuple. Duplicate call IDs are never executed again.
func (sm *SessionManager) DispatchCollaborationMessage(ctx context.Context, auth *protocol.CollaborationAuthorization, teamContext *protocol.CollaborationContext, nativeSessionID, content, requestID, msgID string) error {
	releaseAdmission, gateErr := sm.admitUpdateSensitiveOperation()
	if gateErr != nil {
		return gateErr
	}
	defer releaseAdmission()
	if auth != nil && (auth.CodexFreshThread || auth.PreviousNativeSessionID != "") {
		return ErrCollaborationAuthorization
	}
	if strings.HasPrefix(nativeSessionID, "agentteams-") {
		if auth == nil || requestID != "team-"+auth.CallID {
			return ErrCollaborationAuthorization
		}
		_, err := sm.prepareAgentTeamsCall(ctx, auth, teamContext, nativeSessionID, content, nil)
		return err
	}
	controlSnapshot := sm.teamCommandControlSequence(ctx)
	if auth == nil || (auth.Operation != "create" && auth.Operation != "message") {
		return ErrCollaborationAuthorization
	}
	if err := ValidateCollaborationAuthorization(auth, auth.Operation); err != nil {
		return err
	}
	if _, err := teamStepInputBinding(auth, teamContext); err != nil {
		return err
	}
	sm.mu.RLock()
	process := sm.sessions[nativeSessionID]
	policy := sm.cwdPolicy
	sm.mu.RUnlock()
	// Discovery may not have recreated ProcessState after a daemon restart.
	// Establish exact durable Claude ownership before the configured Codex
	// fallback; a missing in-memory process does not identify the provider.
	if restored := sm.restoreCollaborationClaude(auth, nativeSessionID, process, policy); restored != nil {
		process = restored
	}
	if auth.RequestedConfig != nil && (process == nil || process.Agent == adapter.AgentCodex) {
		receipt := sm.TeamConfigReceipt(ctx, auth, nativeSessionID)
		if receipt == nil || receipt.ConfigHash != auth.ConfigHash {
			if process != nil && (process.Status == protocol.StatusRunning || process.Status == protocol.StatusBusy || process.Status == protocol.StatusWaitingApproval || process.Status == protocol.StatusWaitingQuestion) {
				return ErrCollaborationSessionBusy
			}
			if err := sm.restoreConfiguredCollaborationCodex(ctx, auth, nativeSessionID, policy); err != nil {
				return err
			}
			sm.mu.RLock()
			process = sm.sessions[nativeSessionID]
			sm.mu.RUnlock()
		}
	}
	if _, err := sm.validateTeamConfig(ctx, auth, func() string {
		if process != nil {
			return process.Agent
		}
		return ""
	}()); err != nil {
		return err
	}
	if auth.RequestedConfig != nil {
		receipt := sm.TeamConfigReceipt(ctx, auth, nativeSessionID)
		if receipt == nil || receipt.ConfigHash != auth.ConfigHash {
			return ErrCollaborationBinding
		}
	}
	sm.mu.RLock()
	busy := process == nil || process.Status == protocol.StatusRunning || process.Status == protocol.StatusBusy ||
		process.Status == protocol.StatusRetry || process.Status == protocol.StatusWaitingApproval || process.Status == protocol.StatusWaitingQuestion
	sm.mu.RUnlock()
	if process == nil {
		return ErrCollaborationBinding
	}
	if process.Agent == adapter.AgentDSH && !sm.restoreCollaborationDSH(auth, nativeSessionID, process, policy) {
		return ErrCollaborationBinding
	}

	sm.collaborationMu.Lock()
	if sm.collaborationBindings == nil {
		sm.collaborationBindings = make(map[string]collaborationNativeBinding)
		sm.collaborationCalls = make(map[string]string)
	}
	binding, exists := sm.collaborationBindings[workspaceKey(auth)]
	if !exists {
		roots := policy.Roots()
		canonicalCwd, cwdErr := policy.AuthorizeProposed(process.Cwd)
		if len(roots) == 0 || cwdErr != nil || process.Source != "daemon" || canonicalCwd != collaborationWorkspace(roots[0], workspaceKey(auth)) ||
			(process.Agent != adapter.AgentCodex && process.Agent != adapter.AgentClaude && process.Agent != adapter.AgentDSH) {
			sm.collaborationMu.Unlock()
			return ErrCollaborationBinding
		}
		binding = collaborationNativeBinding{
			ConfigRevision: auth.ConfigRevision, ConfigHash: auth.ConfigHash,
			NativeSessionID: nativeSessionID, TeamSessionID: auth.TeamSessionID,
			BindingID: auth.BindingID, BindingRevision: auth.BindingRevision,
			OfferID: auth.OfferID, OfferRevision: auth.OfferRevision,
			OwnerUserID: auth.OwnerUserID, DaemonID: auth.DaemonID, Agent: process.Agent,
		}
		if auth.RequestedConfig != nil {
			binding.RuntimeModel = auth.RequestedConfig.Model
			binding.RuntimePermission = auth.RequestedConfig.PermissionProfile
			if auth.RequestedConfig.ReasoningEffort != nil {
				binding.RuntimeEffort = *auth.RequestedConfig.ReasoningEffort
			}
		}
		sm.collaborationBindings[workspaceKey(auth)] = binding
	}
	if (auth.RequestedConfig != nil && (binding.ConfigRevision != auth.ConfigRevision || binding.ConfigHash != auth.ConfigHash)) || binding.NativeSessionID != nativeSessionID || binding.TeamSessionID != auth.TeamSessionID ||
		binding.BindingRevision != auth.BindingRevision || binding.OfferID != auth.OfferID ||
		binding.OfferRevision != auth.OfferRevision || binding.OwnerUserID != auth.OwnerUserID || binding.DaemonID != auth.DaemonID {
		sm.collaborationMu.Unlock()
		return ErrCollaborationBinding
	}
	if _, duplicate := sm.collaborationCalls[auth.CallID]; duplicate {
		sm.collaborationMu.Unlock()
		return ErrCollaborationDuplicateCall
	}
	if busy {
		sm.collaborationMu.Unlock()
		return ErrCollaborationSessionBusy
	}
	if sm.collaborationPreparing[auth.BindingID] != "" {
		sm.collaborationMu.Unlock()
		return ErrCollaborationSessionBusy
	}
	if auth.Delivery != nil && auth.Delivery.AttemptID != "" {
		if sm.collaborationPreparing == nil {
			sm.collaborationPreparing = make(map[string]string)
		}
		sm.collaborationPreparing[auth.BindingID] = auth.CallID
		defer func() {
			sm.collaborationMu.Lock()
			defer sm.collaborationMu.Unlock()
			if sm.collaborationPreparing[auth.BindingID] == auth.CallID {
				delete(sm.collaborationPreparing, auth.BindingID)
			}
		}()
	}
	sm.collaborationCalls[auth.CallID] = nativeSessionID
	sm.collaborationMu.Unlock()

	preparedContext, err := prepareCollaborationContext(teamContext)
	if err != nil {
		sm.collaborationMu.Lock()
		delete(sm.collaborationCalls, auth.CallID)
		sm.collaborationMu.Unlock()
		return err
	}
	prepareCtx, preparation, finishPreparation := sm.startTeamStepPreparation(ctx, auth, nativeSessionID, controlSnapshot)
	defer finishPreparation()
	if err := sm.prepareTeamStepInputs(prepareCtx, auth, teamContext, process.Cwd); err != nil {
		sm.collaborationMu.Lock()
		delete(sm.collaborationCalls, auth.CallID)
		sm.collaborationMu.Unlock()
		return err
	}
	selectedContext, outcome := sm.prepareCollaborationMemoryContext(prepareCtx, teamContext, nativeSessionID, process.Agent, content, requestID)
	if collaborationHasSelectedMemory(teamContext) && selectedContext == nil {
		sm.collaborationMu.Lock()
		delete(sm.collaborationCalls, auth.CallID)
		sm.collaborationMu.Unlock()
		return fmt.Errorf("team_memory_context_%s", outcome.Reason)
	}
	prompt, hidden := collaborationDelivery(process.Agent, content, mergeCollaborationContext(preparedContext, selectedContext))
	err = sm.admitTeamStep(ctx, prepareCtx, preparation, UserMessageInput{
		SessionID: nativeSessionID, Content: prompt, RequestID: requestID, MsgID: msgID,
		InputMode: protocol.InputModeNewTurn, HiddenContext: hidden,
		SkipMemoryContext: true,
	})
	if err != nil {
		sm.collaborationMu.Lock()
		delete(sm.collaborationCalls, auth.CallID)
		sm.collaborationMu.Unlock()
	}
	return err
}

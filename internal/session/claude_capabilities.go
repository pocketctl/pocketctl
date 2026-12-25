package session

import (
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

const (
	ClaudeCapabilityHistorySync        = "history_sync"
	ClaudeCapabilityResumeAfterExit    = "resume_after_exit"
	ClaudeCapabilityRemoteApproval     = "remote_approval"
	ClaudeCapabilityChannelApproval    = "claude_channel_approval"
	ClaudeCapabilityTerminalParallel   = "terminal_approval_parallel"
	MessageAcceptanceReceiptCapability = "message_acceptance_receipt"
	// Kept as an alias for older Codex-specific call sites and tests.
	CodexCapabilityMessageAcceptance = MessageAcceptanceReceiptCapability
	TrustedActionPolicyCapability    = "trusted_action_policy_v1"
)

func (sm *SessionManager) claudeCapabilitiesLocked(state *ProcessState) []string {
	if state == nil || state.Agent != adapter.AgentClaude {
		return nil
	}
	capabilities := []string{ClaudeCapabilityHistorySync}
	if state.Source == "terminal" {
		capabilities = append(capabilities, ClaudeCapabilityResumeAfterExit)
		if state.ClaudeChannelInstanceID != "" {
			capabilities = append(capabilities, ClaudeCapabilityChannelApproval, ClaudeCapabilityTerminalParallel)
		}
	}
	if state.Source == "daemon" && sm.approvalEnabled {
		capabilities = append(capabilities, ClaudeCapabilityRemoteApproval)
	}
	return capabilities
}

const InputReceiptCapability = protocol.InputReceiptCapability
const TargetedInterruptCapability = protocol.TargetedInterruptCapability
const CodexTerminalSubmitCapability = "codex_terminal_submit_v1"

func supportsCodexTerminalSubmit(state *ProcessState) bool {
	if state == nil || state.Agent != adapter.AgentCodex || state.Source != "terminal" || state.ControlMode != protocol.ControlManaged {
		return false
	}
	backend, ok := state.Backend.(*CodexAppServerBackend)
	return ok && backend != nil
}

func (sm *SessionManager) sessionCapabilitiesLocked(state *ProcessState) []string {
	caps := sm.baseSessionCapabilitiesLocked(state)
	if supportsCodexTerminalSubmit(state) {
		caps = append(caps, CodexTerminalSubmitCapability)
	}
	if state != nil && sm.turnEnabled() && (state.Agent == adapter.AgentClaude && state.Source == "daemon" || state.Agent == adapter.AgentDSH || (state.Agent == adapter.AgentCodex || state.Agent == adapter.AgentOpencode) && state.ControlMode == protocol.ControlManaged) {
		caps = append(caps, "message_queue_v1")
		if backend, ok := state.Backend.(*CodexAppServerBackend); state.Agent == adapter.AgentCodex && ok && backend != nil {
			caps = append(caps, "message_steer_v1", InputReceiptCapability, TargetedInterruptCapability)
		}
	}
	return caps
}
func (sm *SessionManager) baseSessionCapabilitiesLocked(state *ProcessState) []string {
	if state == nil {
		return nil
	}
	switch state.Agent {
	case adapter.AgentDSH:
		return []string{ClaudeCapabilityHistorySync, ClaudeCapabilityRemoteApproval, ClaudeCapabilityTerminalParallel, MessageAcceptanceReceiptCapability, "shared_runtime", "terminal_coapproval", "questions", "permission_actions"}
	case adapter.AgentCodexDesktop:
		if state.Source == "observer" && state.ControlMode == protocol.ControlLegacyReadOnly {
			return []string{ClaudeCapabilityHistorySync}
		}
		return nil
	case adapter.AgentClaude:
		return sm.claudeCapabilitiesLocked(state)
	case adapter.AgentOpencode:
		return sm.openCodeCapabilitiesLocked(state)
	case adapter.AgentCodex:
		if state.ControlMode == protocol.ControlManaged {
			capabilities := []string{CodexCapabilityMessageAcceptance}
			if sm.trustedActionPolicy == trustedActionPolicyOn {
				capabilities = append(capabilities, TrustedActionPolicyCapability)
			}
			return capabilities
		}
		return []string{ClaudeCapabilityHistorySync}
	case adapter.AgentZcodeManaged:
		if state.ControlMode == protocol.ControlManaged {
			return []string{MessageAcceptanceReceiptCapability}
		}
		return nil
	default:
		return nil
	}
}

func (sm *SessionManager) SessionCapabilities(sessionID string) []string {
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return append([]string(nil), sm.sessionCapabilitiesLocked(sm.sessions[sessionID])...)
}

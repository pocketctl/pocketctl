package session

import (
	"testing"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func TestClaudeCapabilitiesAreAgentAndSourceScoped(t *testing.T) {
	sm := NewSessionManager(nil)
	sm.approvalEnabled = true

	terminal := sm.claudeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentClaude, Source: "terminal"})
	if !sameStrings(terminal, []string{ClaudeCapabilityHistorySync, ClaudeCapabilityResumeAfterExit}) {
		t.Fatalf("terminal Claude capabilities=%v", terminal)
	}
	daemon := sm.claudeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentClaude, Source: "daemon"})
	if !sameStrings(daemon, []string{ClaudeCapabilityHistorySync, ClaudeCapabilityRemoteApproval}) {
		t.Fatalf("daemon Claude capabilities=%v", daemon)
	}
	if got := sm.claudeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentCodex, Source: "terminal"}); len(got) != 0 {
		t.Fatalf("Claude capabilities leaked to Codex: %v", got)
	}
	if got := sm.claudeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentOpencode, Source: "terminal"}); len(got) != 0 {
		t.Fatalf("Claude capabilities leaked to OpenCode: %v", got)
	}
}

func TestManagedCodexAdvertisesMessageAcceptanceAndQueue(t *testing.T) {
	t.Setenv("POCKETCTL_TRUSTED_ACTION_POLICY_V1", "off")
	sm := NewSessionManager(nil)

	managed := sm.sessionCapabilitiesLocked(&ProcessState{
		Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged,
	})
	if !sameStrings(managed, []string{"message_acceptance_receipt", "message_queue_v1"}) {
		t.Fatalf("managed Codex capabilities=%v", managed)
	}
	if got := sm.sessionCapabilitiesLocked(&ProcessState{
		Agent: adapter.AgentCodex, ControlMode: protocol.ControlUnmanagedActive,
	}); !sameStrings(got, []string{"history_sync"}) {
		t.Fatalf("unmanaged Codex must advertise history only: %v", got)
	}
}

func TestCodexDesktopObserverAdvertisesHistorySyncOnly(t *testing.T) {
	sm := NewSessionManager(nil)

	got := sm.sessionCapabilitiesLocked(&ProcessState{
		Agent:       adapter.AgentCodexDesktop,
		Source:      "observer",
		ControlMode: protocol.ControlLegacyReadOnly,
	})
	if !sameStrings(got, []string{ClaudeCapabilityHistorySync}) {
		t.Fatalf("Codex Desktop observer capabilities=%v, want history_sync only", got)
	}
}

func TestSessionCapabilitiesAdvertiseTrustedActionPolicyOnlyForManagedCodexAndOpenCode(t *testing.T) {
	t.Setenv("POCKETCTL_TRUSTED_ACTION_POLICY_V1", "on")
	sm := NewSessionManager(nil)

	codex := sm.sessionCapabilitiesLocked(&ProcessState{Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged})
	if !sameStrings(codex, []string{CodexCapabilityMessageAcceptance, TrustedActionPolicyCapability, "message_queue_v1"}) {
		t.Fatalf("managed Codex capabilities=%v", codex)
	}
	opencode := sm.openCodeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentOpencode, ControlMode: protocol.ControlManaged})
	if !testContainsCapability(opencode, TrustedActionPolicyCapability) {
		t.Fatalf("managed OpenCode capabilities=%v", opencode)
	}
	claude := sm.claudeCapabilitiesLocked(&ProcessState{Agent: adapter.AgentClaude, Source: "daemon"})
	if testContainsCapability(claude, TrustedActionPolicyCapability) {
		t.Fatalf("trusted action policy leaked to Claude: %v", claude)
	}
}

func TestManagedZcodeAdvertisesOnlyImplementedControlCapabilities(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	caps := sm.sessionCapabilitiesLocked(&ProcessState{
		Agent: adapter.AgentZcodeManaged, ControlMode: protocol.ControlManaged,
	})
	if len(caps) != 1 || caps[0] != MessageAcceptanceReceiptCapability {
		t.Fatalf("managed ZCode capabilities = %v", caps)
	}
	if caps := sm.sessionCapabilitiesLocked(&ProcessState{
		Agent: adapter.AgentZcode, ControlMode: protocol.ControlLegacyReadOnly,
	}); len(caps) != 0 {
		t.Fatalf("observer ZCode capabilities = %v, want none", caps)
	}
}

func testContainsCapability(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestListSessionsIncludesManagedCodexAcceptanceCapability(t *testing.T) {
	t.Setenv("POCKETCTL_TRUSTED_ACTION_POLICY_V1", "off")
	sm := NewSessionManager(nil)
	sm.sessions["thread-1"] = &ProcessState{
		SessionID:   "thread-1",
		Agent:       adapter.AgentCodex,
		ControlMode: protocol.ControlManaged,
		Status:      protocol.StatusRunning,
	}

	sessions := sm.ListSessions()
	if len(sessions) != 1 {
		t.Fatalf("sessions=%d, want 1", len(sessions))
	}
	if !sameStrings(sessions[0].Capabilities, []string{CodexCapabilityMessageAcceptance, "message_queue_v1"}) {
		t.Fatalf("managed Codex list capabilities=%v", sessions[0].Capabilities)
	}
}

func sameStrings(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

func TestQueueCapabilityIsLimitedToOwnedSupportedRuntimes(t *testing.T) {
	sm := NewSessionManager(nil)
	for _, state := range []*ProcessState{
		{Agent: adapter.AgentClaude, Source: "daemon"},
		{Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged},
		{Agent: adapter.AgentOpencode, ControlMode: protocol.ControlManaged},
		{Agent: adapter.AgentDSH, ControlMode: protocol.ControlManaged},
	} {
		if !testContainsCapability(sm.sessionCapabilitiesLocked(state), "message_queue_v1") {
			t.Fatalf("missing capability for %+v", state)
		}
	}
	for _, state := range []*ProcessState{
		{Agent: adapter.AgentClaude, Source: "terminal"},
		{Agent: adapter.AgentCodex, ControlMode: protocol.ControlLegacyReadOnly},
		{Agent: adapter.AgentOpencode, ControlMode: protocol.ControlUnmanagedActive},
		{Agent: adapter.AgentZcodeManaged, ControlMode: protocol.ControlManaged},
		{Agent: adapter.AgentCodexDesktop, Source: "observer"},
	} {
		if testContainsCapability(sm.sessionCapabilitiesLocked(state), "message_queue_v1") {
			t.Fatalf("unexpected capability for %+v", state)
		}
	}
	sm.turnMode = turnEnrichmentOff
	if testContainsCapability(sm.sessionCapabilitiesLocked(&ProcessState{Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged}), "message_queue_v1") {
		t.Fatal("queue needs authoritative turns")
	}
}

func TestBatchResyncCapabilities(t *testing.T) {
	sm := NewSessionManager(nil)
	state := &ProcessState{SessionID: "thread", Agent: adapter.AgentCodex, Source: "daemon", ControlMode: protocol.ControlManaged, Status: protocol.StatusRunning, Backend: newCodexAppServerBackend(sm, newVerifiedTestCodexCoordinator(sm), newFakeCodexRuntimeClient(), 1)}
	sm.sessions[state.SessionID] = state
	for _, tc := range []struct {
		agent, mode string
		want        bool
	}{
		{adapter.AgentCodex, protocol.ControlManaged, true},
		{adapter.AgentCodex, protocol.ControlLegacyReadOnly, false},
		{adapter.AgentOpencode, protocol.ControlManaged, false},
		{adapter.AgentClaude, protocol.ControlManaged, false},
		{adapter.AgentCodexDesktop, protocol.ControlLegacyReadOnly, false},
	} {
		state.Agent, state.ControlMode = tc.agent, tc.mode
		rows := sm.ListSessions()
		if len(rows) != 1 {
			t.Fatalf("expected one session, got %d", len(rows))
		}
		for _, cap := range []string{InputReceiptCapability, TargetedInterruptCapability} {
			if testContainsCapability(rows[0].Capabilities, cap) != tc.want {
				t.Fatalf("unexpected capabilities for %s: %v", tc.agent, rows[0].Capabilities)
			}
		}
	}
}

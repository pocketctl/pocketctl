package session

import (
	"errors"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
)

// Set before starting the daemon's runtime service.
func (p *CodexRuntimeProvider) SetLaunchMetricVersion(version string) {
	p.lifecycleMu.Lock()
	defer p.lifecycleMu.Unlock()
	p.launchMetricVersion = version
}

type codexClientUnavailableError struct {
	version string
	err     error
}

func (e *codexClientUnavailableError) Error() string { return e.err.Error() }
func (e *codexClientUnavailableError) Unwrap() error { return e.err }

func finishCodexLaunchObservation(id string, o agentcontrol.CodexLaunchObservation, result agentcontrol.AcquireResult, err error) {
	var clientErr *codexClientUnavailableError
	switch {
	case errors.As(err, &clientErr) && o.Target != "" && clientErr.version != o.Target:
		o.Outcome = agentcontrol.CodexClientUnavailable
	case err != nil:
		o.Outcome = agentcontrol.CodexAcquireFailed
	case result.Mode != string(agentcontrol.LaunchManaged):
		o.Outcome = agentcontrol.CodexNativeFallback
	default:
		o.Selected = result.SelectedVersion
		switch {
		case o.Target == "" || o.Selected == "":
			o.Outcome = agentcontrol.CodexUnknownSelected
		case o.Selected == o.Target:
			o.Outcome = agentcontrol.CodexTargetSelected
		default:
			o.Outcome = agentcontrol.CodexOtherSelected
		}
	}
	_ = agentcontrol.RecordCodexLaunch(id, o)
}

func (p *CodexRuntimeProvider) observeActiveCodexVersions(homeID string, o *agentcontrol.CodexLaunchObservation) {
	versions := make(map[string]bool)
	counts := p.codexLeaseCounts()
	for _, c := range p.terminalCoordinators() {
		if c.codexHomeID != homeID {
			continue
		}
		// Measurements must not wait behind another generation's native RPC.
		if !c.mu.TryLock() {
			o.OccupancyUnknown = true
			continue
		}
		if c.runtime != nil && !c.shuttingDown && len(c.localRetirementBlockersLocked(counts[c.generation])) > 0 {
			versions[c.version] = true
			o.ActiveGenerations++
		}
		c.mu.Unlock()
	}
	delete(versions, "")
	o.ActiveVersions = len(versions)
	o.Exposed = !o.OccupancyUnknown && o.ActiveVersions >= 2 && o.Target != "" && !versions[o.Target]
}

func (p *CodexRuntimeProvider) codexLeaseCounts() map[uint64]int {
	counts := make(map[uint64]int)
	for _, lease := range p.sm.leases.Active(0) {
		if lease.Agent == agentcontrol.AgentCodex {
			counts[lease.Generation]++
		}
	}
	return counts
}

// Fast, locally known reasons. Native loaded work discovered by the reaper
// is reported separately from this immediate snapshot.
func (c *codexCoordinator) localRetirementBlockersLocked(leases int) []string {
	var reasons []string
	if leases > 0 {
		reasons = append(reasons, "terminal_lease")
	}
	if c.pendingStarts > 0 {
		reasons = append(reasons, "pending_start")
	}
	if c.hasActiveNativeTurn() {
		reasons = append(reasons, "active_turn")
	}
	if c.pendingInteractionLocked() {
		reasons = append(reasons, "pending_interaction")
	}
	c.subscribeMu.Lock()
	if len(c.subscribing) > 0 || len(c.subscribed) > 0 {
		reasons = append(reasons, "subscription")
	}
	c.subscribeMu.Unlock()
	return reasons
}

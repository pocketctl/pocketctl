package session

import (
	"encoding/hex"
	"errors"
	"os"
	"sort"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Begin the admission before checking the on-disk barrier: once the update
// worker observes a quiet host, every subsequent admission sees its barrier.
func (sm *SessionManager) admitUpdateSensitiveOperation() (func(), error) {
	sm.updateAdmissions.Add(1)
	if sm.UpdateBarrier != nil && sm.UpdateBarrier() {
		sm.updateAdmissions.Add(-1)
		return nil, errors.New("daemon update in progress")
	}
	return func() { sm.updateAdmissions.Add(-1) }, nil
}

func (sm *SessionManager) BusyForDaemonUpdate() bool {
	// This hint is also requested for repeated status polls. Expensive CLI
	// probes and durable checkpoints belong to the service admission loop.
	sm.mu.RLock()
	defer sm.mu.RUnlock()
	return sm.classifyUpdateLocked(&UpdatePlan{Required: make(map[string]UpdateOwner)}) != ""
}

// UpdatePlan contains only identifiers and runtime identities. It never
// changes session status, quota accounting or the set published to Relay.
type UpdatePlan struct {
	Wait     string
	Required map[string]UpdateOwner
	Servers  map[int]string
	Retiring map[int]string // idle private stdio children receive EOF at exec
}

type UpdateOwner struct {
	Agent string
	Kind  string
	PID   int
	Busy  bool
}

func (plan UpdatePlan) Live() bool { return len(plan.Required) > 0 || len(plan.Servers) > 0 }

func (p *CodexRuntimeProvider) allCoordinators() []*codexCoordinator {
	coords := p.terminalCoordinators()
	p.projectsMu.Lock()
	defer p.projectsMu.Unlock()
	for _, c := range p.projects {
		coords = append(coords, c)
	}
	return coords
}

func (sm *SessionManager) UpdatePlan(checkpoint bool) UpdatePlan {
	plan := UpdatePlan{Required: make(map[string]UpdateOwner), Servers: make(map[int]string)}
	sm.mu.RLock()
	opencode, codex, zcode := sm.opencode, sm.codexProvider, sm.zcodeManaged
	plan.Wait = sm.classifyUpdateLocked(&plan)
	sm.mu.RUnlock()
	if plan.Wait != "" {
		return plan
	}

	// Do not hold sm.mu while entering a coordinator. Its event loop may
	// be publishing a status into the session map.
	if codex != nil {
		if codex.recovering.Load() != 0 {
			return UpdatePlan{Wait: "waiting_for_sessions"}
		}
		for _, c := range codex.allCoordinators() {
			if wait := c.prepareUpdate(&plan, checkpoint); wait != "" {
				return UpdatePlan{Wait: wait}
			}
		}
	}
	// Warm, unused listeners do not require the candidate to speak the
	// live protocol. Normal service shutdown already retires those.
	if len(plan.Required) == 0 && (sm.leases == nil || len(sm.leases.Active(0)) == 0) {
		return UpdatePlan{}
	}
	if opencode != nil {
		if srv := opencode.srv(); srv != nil {
			if _, version, err := resolveOpenCodeCLI(); err != nil || version != srv.Version() {
				return UpdatePlan{Wait: "waiting_for_sessions"}
			}
			plan.bind("open", srv.PID())
			if !plan.track(srv.PID()) || (checkpoint && opencode.persistLeaseHandoff() != nil) {
				return UpdatePlan{Wait: "waiting_for_sessions"}
			}
		}
	}
	if zcode != nil {
		zcode.mu.Lock()
		client := zcode.client
		zcode.mu.Unlock()
		if client != nil {
			proc, ok := client.(*zcodeProcessClient)
			if !ok || !plan.track(proc.cmd.Process.Pid) {
				return UpdatePlan{Wait: "waiting_for_sessions"}
			}
			plan.bind("zcode", proc.cmd.Process.Pid)
		}
	}
	for _, owner := range plan.Required {
		switch owner.Kind {
		case "pty":
			if !plan.track(owner.PID) {
				return UpdatePlan{Wait: "waiting_for_sessions"}
			}
		case "codex", "open", "zcode":
			if owner.PID <= 0 {
				return UpdatePlan{Wait: "waiting_for_sessions"}
			}
		}
	}
	return plan
}

func (p *UpdatePlan) bind(kind string, pid int) {
	for id, owner := range p.Required {
		if owner.Kind == kind {
			owner.PID = pid
			p.Required[id] = owner
		}
	}
}

func (p *UpdatePlan) track(pid int) bool {
	identity, err := platform.ProcessStartIdentity(pid)
	if err != nil || identity == "" {
		return false
	}
	p.Servers[pid] = identity
	return true
}

func (sm *SessionManager) classifyUpdateLocked(plan *UpdatePlan) string {
	if len(sm.claudeApprovalReferencesLocked()) > 0 {
		return "waiting_for_interaction"
	}
	for id, ps := range sm.sessions {
		if terminalForUpdate(ps.Status) && ps.PTY == nil && ps.CodexExecDone == nil {
			continue
		}
		if ps.Status == protocol.StatusWaitingApproval || ps.Status == protocol.StatusWaitingQuestion ||
			ps.PendingRequestID != "" || len(ps.PendingPermissions) > 0 || len(ps.PendingQuestions) > 0 ||
			ps.PTYScanner != nil && ps.PTYScanner.ActivePrompt() != nil {
			return "waiting_for_interaction"
		}
		if ps.DeferredInitialPrompt != "" || ps.ptyStarting {
			return "waiting_for_sessions"
		}
		if ps.CodexExecDone != nil {
			select {
			case <-ps.CodexExecDone:
			default:
				return "waiting_for_sessions"
			}
		}
		if terminalForUpdate(ps.Status) && ps.PTY == nil {
			continue
		}
		owner := UpdateOwner{Agent: ps.Agent, Busy: ps.Status != protocol.StatusIdle}
		switch backend := ps.Backend.(type) {
		case *CodexAppServerBackend:
			if backend.coord == nil || backend.coord.teamProject && owner.Busy {
				return "waiting_for_sessions"
			}
			owner.Kind = "codex"
		case *serverBackend:
			owner.Kind = "open"
		case *zcodeBackend:
			owner.Kind = "zcode"
		case *dshBackend:
			owner.Kind = "dsh"
		case nil:
			switch {
			case ps.PTY != nil && ps.Agent == adapter.AgentClaude && ps.Cmd != nil && ps.Cmd.Process != nil:
				if _, ok := ps.PTY.(interface{ PTYFile() *os.File }); !ok {
					return "waiting_for_sessions"
				}
				owner.Kind, owner.PID = "pty", ps.Cmd.Process.Pid
			case ps.Source == "observer" || ps.Source == "terminal" && ps.Cmd == nil && ps.PTY == nil && ps.ControlMode != protocol.ControlManaged:
				// Independent CLI/desktop processes do not depend on this service.
				continue
			case ps.Status == protocol.StatusIdle && ps.ClaudePrintSession:
				owner.Kind = "print"
			case ps.Status == protocol.StatusIdle && ps.CodexExecDone != nil:
				owner.Kind = "resume"
			default:
				return "waiting_for_sessions"
			}
		default:
			return "waiting_for_sessions"
		}
		plan.Required[id] = owner
	}
	if sm.updateAdmissions.Load() != 0 || len(sm.resumeProcesses) > 0 || len(sm.cuRecoveries) > 0 {
		return "waiting_for_sessions"
	}
	return ""
}

func (c *codexCoordinator) prepareUpdate(plan *UpdatePlan, checkpoint bool) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pendingInteractionLocked() {
		return "waiting_for_interaction"
	}
	if c.pendingStarts != 0 || c.shuttingDown {
		return "waiting_for_sessions"
	}
	rt := c.runtime
	if rt == nil {
		return ""
	}
	if rt.PrivateStdio {
		// Private project threads have a persistent roster, but in-flight
		// RPCs cannot be replayed on a fresh stdio connection.
		if c.hasActiveNativeTurn() || rt.ProcessStartIdentity == "" || !codexProcessBirthMatches(rt.PID, rt.ProcessStartIdentity) {
			return "waiting_for_sessions"
		}
		if plan.Retiring == nil {
			plan.Retiring = make(map[int]string)
		}
		plan.Retiring[rt.PID] = rt.ProcessStartIdentity
	} else if rt.Endpoint == "" || !plan.track(rt.PID) || plan.Servers[rt.PID] != rt.ProcessStartIdentity {
		return "waiting_for_sessions"
	}
	for _, id := range c.managedThreadSnapshot() {
		if o, ok := plan.Required[id]; ok && o.Kind == "codex" {
			o.PID = rt.PID
			if rt.PrivateStdio {
				if o.Busy {
					return "waiting_for_sessions"
				}
				o.Kind = "codex-idle"
			}
			plan.Required[id] = o
		}
	}
	if checkpoint && c.persistLocked() != nil {
		return "waiting_for_sessions"
	}
	return ""
}

// A Relay reconnect alone is not proof that the new process can control
// the original threads. Require matching owners, including native PIDs for
// the persistent runtimes. Private idle Codex projects may change PID.
func (sm *SessionManager) RecoveredUpdate(expected UpdatePlan) bool {
	return sm.UpdateRecovery(expected).Complete()
}

type RecoveryBlocker struct {
	ID     string `json:"id"`
	Reason string `json:"reason"`
}
type RecoveryReport struct {
	Total         int               `json:"total"`
	Restored      int               `json:"restored"`
	Pending       []RecoveryBlocker `json:"pending"`
	ServerChanged bool              `json:"server_changed"`
}

func (r RecoveryReport) Complete() bool { return r.Total == r.Restored && !r.ServerChanged }

// Use the very same checks for the proof and the progress display. Never
// publish a path, process identity, raw RPC error or full session identifier.
func (sm *SessionManager) UpdateRecovery(expected UpdatePlan) RecoveryReport {
	report := RecoveryReport{Total: len(expected.Required), Pending: []RecoveryBlocker{}}
	ids := make([]string, 0, report.Total)
	for id := range expected.Required {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	// Freeze all bindings under one read lock, but never hold it while
	// entering a coordinator (its event pump can write to the session map).
	bindings := make([]recoveryBinding, len(ids))
	sm.mu.RLock()
	provider := sm.codexProvider
	for i, id := range ids {
		bindings[i] = snapshotRecovery(sm.sessions[id], expected.Required[id])
	}
	sm.mu.RUnlock()
	for i, id := range ids {
		reason := bindings[i].blocker(expected.Required[id])
		if (reason == "missing" || reason == "backend") && provider != nil {
			if _, ok := provider.projectTimeouts.Load(id); ok {
				reason = "timeout"
			}
		}
		if reason == "" {
			report.Restored++
			continue
		}
		if len(report.Pending) < 3 {
			short := ""
			if len(id) >= 8 {
				if _, err := hex.DecodeString(id[:8]); err == nil {
					short = id[:8]
				}
			}
			report.Pending = append(report.Pending, RecoveryBlocker{short, reason})
		}
	}
	for pid, identity := range expected.Servers {
		if actual, err := platform.ProcessStartIdentity(pid); err != nil || actual != identity {
			report.ServerChanged = true
			break
		}
	}
	return report
}

type recoveryBinding struct {
	backend                      SessionBackend
	missing, disconnected, ready bool
}

func snapshotRecovery(ps *ProcessState, owner UpdateOwner) recoveryBinding {
	if ps == nil || ps.Agent != owner.Agent {
		return recoveryBinding{missing: true}
	}
	b := recoveryBinding{backend: ps.Backend, disconnected: ps.Status == protocol.StatusDisconnected}
	switch owner.Kind {
	case "pty":
		b.ready = ps.Pid == owner.PID && ps.PTY != nil && !ps.ptyStarting
	case "print":
		b.ready = ps.ClaudePrintSession
	case "resume":
		b.ready = ps.CodexExecDone != nil
	case "dsh":
		_, ok := ps.Backend.(*dshBackend)
		b.ready = ok && !b.disconnected
	}
	return b
}

func (binding recoveryBinding) blocker(owner UpdateOwner) string {
	if binding.missing {
		return "missing"
	}
	ready, backend, disconnected := binding.ready, binding.backend, binding.disconnected
	switch owner.Kind {
	case "codex", "codex-idle":
		b, ok := backend.(*CodexAppServerBackend)
		if !ok || b == nil || b.coord == nil || b.client == nil || disconnected {
			return "backend"
		}
		c := b.coord
		c.mu.Lock()
		ready = c.runtime != nil && c.runtime.Client == b.client && c.generation == b.generation &&
			(owner.Kind == "codex-idle" || c.runtime.PID == owner.PID)
		c.mu.Unlock()
	case "open":
		b, ok := backend.(*serverBackend)
		if !ok || b == nil || b.coord == nil || disconnected {
			return "backend"
		}
		srv := b.coord.srv()
		ready = srv != nil && srv.PID() == owner.PID
	case "zcode":
		b, ok := backend.(*zcodeBackend)
		if !ok || b == nil || b.coord == nil || disconnected {
			return "backend"
		}
		c := b.coord
		c.mu.Lock()
		client, ok := c.client.(*zcodeProcessClient)
		ready = ok && client.cmd.Process.Pid == owner.PID && client.Err() == nil
		c.mu.Unlock()
	}
	if !ready {
		return "runtime"
	}
	return ""
}

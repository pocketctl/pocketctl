package session

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"

	"github.com/pocketctl/pocketctl/internal/agentcontrol"
)

// Caller holds the Home admission lock. A lease is evidence of occupancy,
// never evidence that a server owns the writer (older daemons could misroute it).
func (p *CodexRuntimeProvider) resumeOwner(ctx context.Context, req agentcontrol.AcquireRequest, home string, bound *codexCoordinator) (*codexCoordinator, error) {
	id := req.Payload.SessionID
	if !filepath.IsLocal(id) || filepath.Base(id) != id || id == "." {
		return nil, errors.New("invalid Codex thread ID")
	}
	if p.recovering.Load() != 0 {
		return nil, errors.New("Codex runtime recovery in progress; retry resume")
	}
	leases := p.sm.leases.Active(0)
	leaseID := fmt.Sprintf("codex-%d-%s", req.ClientPID, req.Payload.OperationID)
	var owner, pending *codexCoordinator
	var target uint64
	for _, c := range p.allCoordinators() {
		if c.codexHomeID != home {
			if c.ownsTerminalThread(id) || c.pendingTransferSnapshot()[id].Path != "" {
				return nil, errors.New("Codex thread belongs to a different CODEX_HOME")
			}
			continue
		}
		snap, live := c.status()
		if live {
			for _, lease := range leases {
				if lease.Generation == snap.Generation && lease.Agent == agentcontrol.AgentCodex && lease.SessionID == id && lease.ID != leaseID {
					return nil, fmt.Errorf("Codex thread already has a terminal on generation %d; detach that terminal and retry resume", snap.Generation)
				}
			}
		}
		if transfer := c.pendingTransferSnapshot()[id]; transfer.Path != "" {
			if pending != nil && pending != c {
				return nil, errors.New("ambiguous pending Codex thread transfers")
			}
			pending, target = c, transfer.Generation
			continue
		}
		if c.threadReleased(id) {
			continue
		}
		owns := c == bound || c.ownsTerminalThread(id)
		// Newly launched terminal threads may not yet be in the daemon roster.
		if !owns && live && c.projectCwd == "" {
			var err error
			owns, err = c.shouldRouteTerminal(ctx, req.Payload, snap.Generation)
			if err != nil {
				return nil, err
			}
		}
		if !owns {
			continue
		}
		if owner != nil && owner != c {
			return nil, errors.New("ambiguous Codex thread ownership during resume")
		}
		if !live {
			return nil, errors.New("Codex thread owner is unavailable; retry after runtime recovery")
		}
		_, adopting := c.adopting.Load(id)
		_, adopted := c.adoptedThreads.Load(id)
		if c.teamProject || c.recoveryProject || adopting || adopted || c.isCodexObserverOrSubagent(id) {
			return nil, errors.New("Codex thread has a separate workspace or account owner")
		}
		owner = c
	}
	if owner == nil {
		if bound != nil && !bound.threadReleased(id) {
			return nil, errors.New("Codex backend owner is not registered; retry after runtime recovery")
		}
		return pending, nil
	}
	if pending != nil {
		snap, _ := owner.status()
		if snap.Generation != target || !owner.ownsTerminalThread(id) {
			return nil, errors.New("Codex thread owner differs from confirmed transfer target; retry after runtime recovery")
		}
	}
	return owner, nil
}

// Do not create, truncate or remove a Codex lock. A held lock is only
// consistent with an attach if the selected server has the thread loaded.
func verifyResumeWriter(ctx context.Context, home, id string, owner *codexCoordinator) error {
	held, err := codexWriterHeld(filepath.Join(home, "thread-writer-locks", id+".lock"))
	if err != nil {
		return fmt.Errorf("verify Codex thread writer: %w", err)
	}
	if !held {
		return nil
	}
	if owner != nil && !owner.threadReleased(id) {
		if client, _, ok := owner.backendClient(); ok {
			loaded, err := anyLoadedCodexThread(ctx, client, func(other string) (bool, error) { return id == other, nil })
			if err != nil {
				return err
			}
			if loaded {
				return nil
			}
		}
	}
	return errors.New("Codex thread writer is held outside the selected runtime; detach the original client and retry resume")
}

func (p *CodexRuntimeProvider) acquireProjectOwner(ctx context.Context, req agentcontrol.AcquireRequest, c *codexCoordinator, snap codexRuntimeSnapshot) (agentcontrol.AcquireResult, error) {
	c.mu.Lock()
	server := c.runtime
	c.mu.Unlock()
	if server == nil || server.PrivateStdio || snap.RemoteURI == "" {
		return agentcontrol.AcquireResult{}, upgradeError(errors.New("private Codex project runtime cannot accept a TUI; finish the active task and close the session before retrying"))
	}
	if err := c.probe(ctx, server); err != nil {
		return agentcontrol.AcquireResult{}, upgradeError(err)
	}
	if !releaseProcessMatches(ctx, server.ProcessExecutable) {
		return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex project runtime executable changed; retry after runtime recovery"))
	}
	if r, ok := preparedTerminalRelease(ctx); ok {
		if !p.sameInstalledRelease(snap.Binary, snap.Version, r) {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex installation changed; retry resume"))
		}
		if err := p.releases.attach(c.codexHomeID, snap.Generation, r); err != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	slog.Info("Codex resume selected project owner", "thread", req.Payload.SessionID, "generation", snap.Generation, "operation", req.Payload.OperationID)
	result, err := p.registerTerminalLease(ctx, req, c, snap)
	if err != nil {
		return result, upgradeError(err)
	}
	return result, nil
}

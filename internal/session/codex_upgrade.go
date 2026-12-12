package session

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
)

func upgradeError(err error) error {
	return &agentcontrol.ProtocolError{Code: agentcontrol.ErrCodexUpgrade, Message: err.Error()}
}

func (p *CodexRuntimeProvider) homeLock(id string) *sync.Mutex {
	v, _ := p.acquireLocks.LoadOrStore(id, &sync.Mutex{})
	return v.(*sync.Mutex)
}

func (p *CodexRuntimeProvider) lockHome(id string) func() {
	lock := p.homeLock(id)
	lock.Lock()
	return lock.Unlock
}

func (p *CodexRuntimeProvider) drainingForHome(id string) []*codexCoordinator {
	p.homesMu.Lock()
	defer p.homesMu.Unlock()
	return slices.Collect(maps.Values(p.draining[id]))
}

func (p *CodexRuntimeProvider) terminalCoordinators() []*codexCoordinator {
	p.homesMu.Lock()
	defer p.homesMu.Unlock()
	out := []*codexCoordinator{}
	if _, replaced := p.homeCoordinators[p.coordinator.codexHomeID]; !replaced {
		out = append(out, p.coordinator)
	}
	for _, c := range p.homeCoordinators {
		out = append(out, c)
	}
	for _, group := range p.draining {
		for _, c := range group {
			out = append(out, c)
		}
	}
	return out
}

func (c *codexCoordinator) ownsTerminalThread(id string) bool {
	if id == "" {
		return false
	}
	c.subscribeMu.Lock()
	_, known := c.managedThreads[id]
	released := c.releasedThreads[id]
	c.subscribeMu.Unlock()
	return !released && (known || c.ownsInvocationThread(id))
}

func (c *codexCoordinator) peerOwnsTerminalThread(id string) bool {
	p := c.terminalRegistry.Load()
	if p == nil {
		return false
	}
	for _, peer := range p.terminalCoordinators() {
		if peer != c && peer.codexHomeID == c.codexHomeID && peer.ownsTerminalThread(id) {
			return true
		}
	}
	return false
}

func (c *codexCoordinator) shouldRouteTerminal(ctx context.Context, req agentcontrol.AcquirePayload, generation uint64) (bool, error) {
	if req.SessionID == "" {
		return req.Intent == agentcontrol.IntentContinue && req.GenerationHint == generation, nil
	}
	if c.threadReleased(req.SessionID) {
		return false, nil
	}
	owns := c.ownsTerminalThread(req.SessionID)
	if c.peerOwnsTerminalThread(req.SessionID) {
		if owns {
			return false, errors.New("ambiguous Codex thread ownership during upgrade")
		}
		return false, nil
	}
	if owns {
		return true, nil
	}
	// A new TUI can finish its first turn before the daemon has hydrated the roster.
	// Only the process-local inventory identifies which server has the thread loaded.
	client, _, ok := c.backendClient()
	if !ok {
		return false, nil
	}
	return anyLoadedCodexThread(ctx, client, func(id string) (bool, error) { return id == req.SessionID, nil })
}

func (p *CodexRuntimeProvider) setTerminalPair(id string, current, old *codexCoordinator) {
	p.homesMu.Lock()
	defer p.homesMu.Unlock()
	if p.draining == nil {
		p.draining = make(map[string]map[string]*codexCoordinator)
	}
	if p.homeCoordinators == nil {
		p.homeCoordinators = make(map[string]*codexCoordinator)
	}
	current.terminalRegistry.Store(p)
	old.terminalRegistry.Store(p)
	if p.draining[id] == nil {
		p.draining[id] = make(map[string]*codexCoordinator)
	}
	p.draining[id][old.statePath] = old
	p.homeCoordinators[id] = current
}

// Renaming the previous handoff is the commit point. A crash before creation
// of its successor leaves a recoverable draining file and an empty default slot.
func (p *CodexRuntimeProvider) rollTerminalGeneration(profile adapter.CodexHomeProfile, old *codexCoordinator, snapshot codexRuntimeSnapshot) (*codexCoordinator, error) {
	old.mu.Lock()
	defer old.mu.Unlock()
	if old.runtime == nil || old.shuttingDown || old.generation != snapshot.Generation {
		return nil, errors.New("Codex runtime changed during upgrade")
	}
	path := old.runtimeStatePath()
	drain := path + ".draining"
	if _, err := os.Lstat(drain); err == nil {
		drain += "." + strconv.FormatUint(snapshot.Generation, 10)
	}
	if _, err := os.Lstat(drain); !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("unresolved Codex upgrade handoff at %s", drain)
	}
	if err := old.persistLocked(); err != nil {
		return nil, err
	}
	if err := os.Rename(path, drain); err != nil {
		return nil, err
	}
	old.statePath = drain
	old.draining = true
	next := p.coordinatorFactory(profile)
	next.configureCodexHome(profile)
	next.terminalProvider = p
	next.statePath = path
	next.generation = max(old.generation, old.generationFloor)
	next.terminalRegistry.Store(p)
	slog.Info("preserving active Codex runtime during upgrade", "home", profile.ID, "previous_generation", old.generation, "previous_version", old.version)
	return next, nil
}

// The caller serializes Home changes. Re-publish the last healthy default
// when its replacement failed before producing a durable handoff.
func (p *CodexRuntimeProvider) restoreDefaultGeneration(homeID string, live, empty *codexCoordinator) error {
	empty.mu.Lock()
	defer empty.mu.Unlock()
	if empty.runtime != nil {
		return errors.New("replacement runtime is already live")
	}
	path := empty.runtimeStatePath()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("default handoff is no longer empty at %s", path)
	}
	live.mu.Lock()
	defer live.mu.Unlock()
	if live.runtime == nil || live.shuttingDown {
		return errors.New("previous Codex runtime is no longer available")
	}
	live.generationFloor = max(live.generationFloor, empty.generationFloor, empty.generation)
	if err := live.persistLocked(); err != nil {
		return err
	}
	if err := os.Rename(live.statePath, path); err != nil {
		return err
	}
	p.homesMu.Lock()
	defer p.homesMu.Unlock()
	delete(p.draining[homeID], live.statePath)
	live.statePath, live.draining = path, false
	live.terminalProvider = p
	p.homeCoordinators[homeID] = live
	return nil
}

// Attach to the old server by its saved process identity, independent of the
// executable now installed. A dead predecessor contributes only its roster.
func (p *CodexRuntimeProvider) recoverDraining(ctx context.Context) error {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil || cfg.Codex.State != agentcontrol.StateEnabled {
		return err
	}
	var errs []error
	for _, profile := range adapter.CodexHomeProfiles() {
		unlock := p.lockHome(profile.ID)
		err := p.recoverDrainingHome(ctx, profile)
		unlock()
		if err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (p *CodexRuntimeProvider) recoverDrainingHome(ctx context.Context, profile adapter.CodexHomeProfile) error {
	current, _, err := p.coordinatorForHomeID(profile.ID)
	if err != nil {
		return err
	}
	base := current.runtimeStatePath() + ".draining"
	paths, err := agentcontrol.CodexDrainingHandoffs(base)
	if err != nil {
		return err
	}
	var errs []error
	for _, path := range paths {
		p.homesMu.Lock()
		known := p.draining[profile.ID][path] != nil
		p.homesMu.Unlock()
		if !known {
			errs = append(errs, p.recoverDrainingFile(ctx, profile, current, base, path))
		}
	}
	// A daemon can exit between renaming the predecessor and publishing the
	// next handoff. Recover the most recent live predecessor in that window.
	if err := errors.Join(errs...); err != nil {
		return err
	}
	if _, err := os.Lstat(current.runtimeStatePath()); errors.Is(err, os.ErrNotExist) {
		var newest *codexCoordinator
		var highest uint64
		for _, c := range p.drainingForHome(profile.ID) {
			if snap, live := c.status(); live && snap.Generation > highest {
				newest, highest = c, snap.Generation
			}
		}
		if newest != nil {
			return p.restoreDefaultGeneration(profile.ID, newest, current)
		}
	}
	// A crash after publishing a client ref but before writing the runtime
	// handoff can leave an unreachable package. All Home launches share this lock.
	if err := p.reconcileReleaseRefs(profile.ID, current.runtimeStatePath(), paths); err != nil {
		slog.Warn("could not reclaim unreferenced Codex release", "home", profile.ID, "error", err)
	}

	return nil
}

func (p *CodexRuntimeProvider) recoverDrainingFile(ctx context.Context, profile adapter.CodexHomeProfile, current *codexCoordinator, base, path string) error {
	state, err := daemon.ReadCodexAppServerStateAt(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if (path != base && path != base+"."+strconv.FormatUint(state.Generation, 10)) || state.CodexHomeID != profile.ID || state.CodexHome != profile.Home || state.PrivateStdio || state.Generation == 0 {
		return fmt.Errorf("invalid draining Codex runtime for %s", profile.ID)
	}
	for _, known := range p.drainingForHome(profile.ID) {
		known.mu.Lock()
		duplicate := known.generation == state.Generation
		known.mu.Unlock()
		if duplicate {
			return fmt.Errorf("duplicate Codex generation %d for %s", state.Generation, profile.ID)
		}
	}
	old := p.coordinatorFactory(profile)
	old.configureCodexHome(profile)
	old.mu.Lock()
	defer old.mu.Unlock()
	old.generation, old.binary, old.version, old.schemaHash = state.Generation, state.Binary, state.Version, state.SchemaHash
	old.statePath, old.draining = path, true
	current.mu.Lock()
	current.terminalProvider = p
	current.generationFloor = max(current.generationFloor, state.Generation, state.GenerationFloor)
	old.generationFloor = state.GenerationFloor
	current.mu.Unlock()
	if platform.NewProcessController().IsAlive(state.PID) && (state.ProcessStartIdentity == "" || codexProcessBirthMatches(state.PID, state.ProcessStartIdentity)) {
		if state.OwnerPID > 0 && state.OwnerPID != os.Getpid() && platform.NewProcessController().IsAlive(state.OwnerPID) {
			return errors.New("draining Codex runtime still owned by another daemon")
		}
		old.runtime, err = old.adopt(ctx, state)
		if err != nil {
			return fmt.Errorf("recover draining Codex generation %d: %w", state.Generation, err)
		}
	}
	old.restoreReleasedThreads(state.ReleasedThreads, state.PendingTransfers)
	old.restoreManagedThreads(state.Threads)
	old.restoreDetachedThreads(state.DetachedThreads)
	p.setTerminalPair(profile.ID, current, old)
	if old.runtime != nil {
		p.sm.leases.Restore(state.Leases)
		old.restoreDialogueInputsLocked(state)
		old.startEventPumpLocked()
		return old.persistLocked()
	}
	return nil
}

func (p *CodexRuntimeProvider) acquireExisting(ctx context.Context, req agentcontrol.AcquireRequest, coord *codexCoordinator, snapshot codexRuntimeSnapshot) (agentcontrol.AcquireResult, error) {
	binary, err := p.matchingTerminalBinary(ctx, coord, snapshot)
	if err != nil {
		var missing *codexClientUnavailableError
		if ctx.Err() == nil && errors.As(err, &missing) {
			return agentcontrol.AcquireResult{}, &codexClientUnavailableError{version: missing.version, err: upgradeError(err)}
		}
		return agentcontrol.AcquireResult{}, upgradeError(err)
	}
	coord.mu.Lock()
	server := coord.runtime
	coord.mu.Unlock()
	if err := coord.probe(ctx, server); err != nil {
		return agentcontrol.AcquireResult{}, upgradeError(err)
	}
	snapshot.Binary = binary
	result, err := p.registerTerminalLease(ctx, req, coord, snapshot)
	if err != nil {
		return agentcontrol.AcquireResult{}, upgradeError(err)
	}
	return result, nil
}

// Never use an overwritten npm launcher to attach a newer TUI to an old server.
func (p *CodexRuntimeProvider) matchingTerminalBinary(ctx context.Context, coord *codexCoordinator, snapshot codexRuntimeSnapshot) (string, error) {
	return p.repairGenerationClient(ctx, coord, snapshot, false)

}

// Called by the default generation's reaper. The previous coordinator keeps
// serving until all native terminals, RPCs and thread subscriptions drain.
func (p *CodexRuntimeProvider) retireDraining(ctx context.Context, current *codexCoordinator) error {
	lock := p.homeLock(current.codexHomeID)
	if !lock.TryLock() {
		return nil
	}
	defer lock.Unlock()
	p.homesMu.Lock()
	isDefault := p.homeCoordinators[current.codexHomeID] == current
	p.homesMu.Unlock()
	if !isDefault {
		return nil
	}
	var errs []error
	for _, old := range p.drainingForHome(current.codexHomeID) {
		errs = append(errs, p.retireGeneration(ctx, current, old))
	}
	return errors.Join(errs...)
}

func (p *CodexRuntimeProvider) retireGeneration(ctx context.Context, current, old *codexCoordinator) error {
	if len(old.pendingTransferSnapshot()) != 0 {
		if old.mu.TryLock() {
			old.lastRetirementCheck = "thread_handoff_pending"
			old.mu.Unlock()
		}
		// Preserve the receipt for Recover or an explicit resume. Reaping the
		// source first would discard the only verified rollout identity.
		return nil
	}
	ids := old.managedThreadSnapshot()
	for _, id := range ids {
		operation := old.threadOperationLock(id)
		if !operation.TryLock() {
			if old.mu.TryLock() {
				old.lastRetirementCheck = "thread_operation"
				old.mu.Unlock()
			}
			return nil
		}
		defer operation.Unlock()
	}
	old.mu.Lock()
	old.lastRetirementCheck = ""
	if old.runtime != nil {
		if old.pendingStarts != 0 || old.hasActiveNativeTurn() || old.pendingInteractionLocked() || hasActiveCodexLease(p.sm.leases.Snapshot(), old.generation) {
			old.mu.Unlock()
			return nil
		}
		old.subscribeMu.Lock()
		busy := len(old.subscribing) > 0 || len(old.subscribed) > 0 || len(ids) != len(old.managedThreads)
		old.subscribeMu.Unlock()
		if busy {
			old.lastRetirementCheck = "thread_inventory_changed_or_subscribed"
			old.mu.Unlock()
			return nil
		}
		if old.runtime.Client != nil {
			active, err := codexRuntimeHasLoadedWork(ctx, old.runtime.Client)
			if err != nil || active {
				old.lastRetirementCheck = "loaded_work"
				if err != nil {
					old.lastRetirementCheck = "native_status_unknown"
				}
				old.mu.Unlock()
				return err
			}
		}
		if err := old.persistLocked(); err != nil {
			old.lastRetirementCheck = "persistence_failed"
			old.mu.Unlock()
			return err
		}
		old.shuttingDown = true
		old.lastRetirementCheck = "process_exit_pending"
		old.stopEventPumpLocked()
		if old.reconnectCancel != nil {
			old.reconnectCancel()
		}
		proc := old.runtime
		if proc.Stop != nil {
			stopErr := proc.Stop()
			if proc.ProcessStartIdentity != "" && codexProcessBirthMatches(proc.PID, proc.ProcessStartIdentity) {
				if err := waitForCodexProcessExit(ctx, proc.PID, proc.ProcessStartIdentity); err != nil {
					old.mu.Unlock()
					return errors.Join(stopErr, err)
				}
			} else if stopErr != nil && proc.ProcessStartIdentity == "" {
				old.mu.Unlock()
				return stopErr
			}
		}
		old.runtime = nil
	}
	old.shuttingDown = true
	old.mu.Unlock()

	// Do not wait for subscription goroutines while holding thread operation
	// locks. Their client/generation fences reject the closed predecessor.
	current.mu.Lock()
	defer current.mu.Unlock()
	if current.runtime == nil || current.shuttingDown {
		return nil
	}
	current.subscribeMu.Lock()
	if current.detachedThreads == nil {
		current.detachedThreads = make(map[string]bool)
	}
	for _, id := range ids {
		if _, adopted := old.adoptedThreads.Load(id); adopted {
			continue
		}
		if _, exists := current.managedThreads[id]; !exists {
			current.managedThreads[id] = struct{}{}
			current.detachedThreads[id] = true
			current.threadStateVersion++
		}
	}
	current.subscribeMu.Unlock()
	if err := current.persistLocked(); err != nil {
		return err
	}
	backend := newCodexAppServerBackend(p.sm, current, current.runtime.Client, current.generation)
	for _, id := range ids {
		if _, adopted := old.adoptedThreads.Load(id); adopted {
			continue
		}
		if !p.sm.EnsureSessionLoaded(id) {
			continue
		}
		p.sm.mu.Lock()
		if ps := p.sm.sessions[id]; ps != nil && ps.Agent == adapter.AgentCodex && ps.Source != "observer" {
			previous, _ := ps.Backend.(*CodexAppServerBackend)
			if ps.Backend == nil || previous != nil && previous.coord == old {
				ps.Backend = backend
			}
		}
		p.sm.mu.Unlock()
	}
	if err := old.removeState(); err != nil {
		return err
	}
	if err := p.releases.detach(old.codexHomeID, old.generation); err != nil {
		return err
	}
	p.homesMu.Lock()
	delete(p.draining[current.codexHomeID], old.statePath)
	p.homesMu.Unlock()
	slog.Info("retired previous Codex runtime", "home", current.codexHomeID, "generation", old.generation, "detached_threads", len(ids))
	return nil
}

func (c *codexCoordinator) pendingInteractionLocked() bool {
	b := c.interactions
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.pendingByPublic) > 0 || len(b.resolvingByThread) > 0
}

func pinnedTerminalDir(homeID string, generation uint64) string {
	return filepath.Join(filepath.Dir(daemon.CodexAppServerStatePath()), "codex-terminal-clients", homeID, strconv.FormatUint(generation, 10))
}

func pinnedReleaseDir(home string, snapshot codexRuntimeSnapshot) string {
	identity := sha256.Sum256([]byte(snapshot.Version + "\x00" + snapshot.SchemaHash))
	return filepath.Join(pinnedTerminalDir(home, snapshot.Generation), fmt.Sprintf("%x", identity[:12]))
}

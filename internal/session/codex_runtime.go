package session

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
)

type CodexRuntimeProvider struct {
	// Finish publishing or reverting an in-flight terminal handoff before
	// shutdown snapshots the set of processes it must preserve.
	lifecycleMu         sync.RWMutex
	stopped             bool
	launchMetricVersion string // guarded by lifecycleMu

	releases terminalReleaseStore

	quotaMu    sync.Mutex
	quotaCache map[string]codexHostQuotaCache

	recovering         atomic.Int32
	projectTimeouts    sync.Map // required thread IDs whose project startup timed out
	sharedTeamWriters  sync.Map // binary/version/schema tuples proven to allow a second native writer
	projectsMu         sync.Mutex
	projects           map[string]*codexCoordinator
	acquireLocks       sync.Map                                // full Codex Home ID -> *sync.Mutex
	draining           map[string]map[string]*codexCoordinator // guarded by homesMu
	homesMu            sync.Mutex
	homeCoordinators   map[string]*codexCoordinator
	sm                 *SessionManager
	coordinator        *codexCoordinator
	coordinatorFactory func(adapter.CodexHomeProfile) *codexCoordinator
	resolve            func() (string, string, error)
	probe              func(context.Context, string, string) (agentcontrol.CodexCapabilities, error)
	adoptionProbe      func(context.Context, string, string) (agentcontrol.CodexCapabilities, error)
}

func codexHomeRuntimeStateDir() string {
	return filepath.Join(filepath.Dir(daemon.CodexAppServerStatePath()), "codex-home-runtimes")
}

// Recover adopts a persisted live app-server generation after daemon restart.
// It is deliberately lazy when no handoff file exists, so normal daemon start
// does not spawn Codex until a terminal or managed Web session needs it.
func (p *CodexRuntimeProvider) Recover(ctx context.Context) error {
	return p.RecoverForUpdate(ctx, UpdatePlan{})
}

func (p *CodexRuntimeProvider) RecoverForUpdate(ctx context.Context, plan UpdatePlan) error {
	p.lifecycleMu.RLock()
	defer p.lifecycleMu.RUnlock()
	if p.stopped {
		return errors.New("Codex runtime provider has stopped")
	}
	p.recovering.Add(1)
	defer p.recovering.Add(-1)
	// Do not let installation discovery or an old terminal generation consume
	// the entire handoff budget before the required projects have started.
	terminals, cancel := context.WithTimeout(ctx, 20*time.Second)
	drainingErr := p.recoverDraining(terminals)
	homeErr := p.recoverTerminals(terminals)
	cancel()
	projectErr := p.recoverProjects(ctx, plan)
	p.recoverThreadTransfers(ctx)
	return errors.Join(drainingErr, homeErr, projectErr, p.sm.adoptionService().recover())
}

// Adopt leased processes before optional installation discovery. All Homes
// share a single installation probe during a daemon recovery.
func (p *CodexRuntimeProvider) recoverTerminals(ctx context.Context) error {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil || cfg.Codex.State != agentcontrol.StateEnabled {
		return err
	}
	var idle []adapter.CodexHomeProfile
	var errs []error
	hasLive := false
	for _, profile := range adapter.CodexHomeProfiles() {
		unlock := p.lockHome(profile.ID)
		coord, _, err := p.coordinatorForHomeID(profile.ID)
		if err == nil {
			var state *daemon.CodexAppServerState
			state, err = coord.readState()
			switch {
			case errors.Is(err, os.ErrNotExist):
				err = nil
			case err != nil:
			case !state.PrivateStdio && hasActiveCodexLease(state.Leases, state.Generation) && platform.NewProcessController().IsAlive(state.PID) && (state.ProcessStartIdentity == "" || codexProcessBirthMatches(state.PID, state.ProcessStartIdentity)):
				err = p.adoptTerminalState(ctx, coord, state)
				if err == nil {
					hasLive = true
				}
			default:
				idle = append(idle, profile)
			}
		}
		unlock()
		errs = append(errs, err)
	}
	if !hasLive && len(idle) == 0 {
		return errors.Join(errs...)
	}
	binary, version, err := p.resolve()
	var caps agentcontrol.CodexCapabilities
	if err == nil {
		var release terminalRelease
		var done func()
		release, done, err = p.prepareInstalled(ctx, binary, version)
		if err == nil {
			if done != nil {
				defer done()
				ctx = context.WithValue(ctx, preparedReleaseKey{}, release)
				caps = release.Capabilities
			} else {
				caps, err = p.probe(ctx, binary, version)
			}
		}
	}
	if err == nil && !caps.Managed() {
		err = errors.New("Codex managed capabilities are incomplete")
	}
	if err != nil {
		if len(idle) > 0 {
			errs = append(errs, err)
		}
		return errors.Join(errs...)
	}
	for _, c := range p.terminalCoordinators() {
		c.mu.Lock()
		if c.runtime != nil && releaseProcessMatches(ctx, c.runtime.ProcessExecutable) && codexRuntimeCompatible(c.binary, c.version, c.schemaHash, binary, version, caps.SchemaHash) {
			c.setHiddenContextProofLocked(binary, version, caps)
		}
		c.mu.Unlock()
	}
	for _, home := range idle {
		unlock := p.lockHome(home.ID)
		c, _, err := p.coordinatorForHomeID(home.ID)
		if err == nil {
			if _, live := c.status(); !live {
				_, err = c.ensureStarted(ctx, binary, version, caps)
			}
		}
		unlock()
		if !errors.Is(err, errCodexRuntimeUpgradeDeferred) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (p *CodexRuntimeProvider) adoptTerminalState(ctx context.Context, c *codexCoordinator, state *daemon.CodexAppServerState) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime != nil {
		return nil
	}
	if (state.CodexHomeID != "" || !c.codexHomePrimary) && state.CodexHomeID != c.codexHomeID || state.CodexHome != "" && state.CodexHome != c.codexHome {
		return errors.New("Codex terminal handoff belongs to another home")
	}
	if state.OwnerPID > 0 && state.OwnerPID != os.Getpid() && platform.NewProcessController().IsAlive(state.OwnerPID) {
		return errors.New("Codex terminal handoff still owned by another daemon")
	}
	proc, err := c.adopt(ctx, state)
	if err != nil {
		return err
	}
	c.runtime, c.generation, c.binary, c.version, c.schemaHash = proc, state.Generation, state.Binary, state.Version, state.SchemaHash
	c.generationFloor = max(c.generationFloor, state.GenerationFloor)
	c.restoreReleasedThreads(state.ReleasedThreads, state.PendingTransfers)
	c.restoreManagedThreads(state.Threads)
	c.restoreDetachedThreads(state.DetachedThreads)
	p.sm.leases.Restore(state.Leases)
	c.restoreDialogueInputsLocked(state)
	c.startEventPumpLocked()
	return c.persistLocked()
}

func newCodexRuntimeProvider(sm *SessionManager) *CodexRuntimeProvider {
	p := &CodexRuntimeProvider{
		sm:            sm,
		resolve:       agentcontrol.ResolveConfiguredCodex,
		adoptionProbe: (agentcontrol.CodexProbe{Timeout: 20 * time.Second}).Probe,
		probe:         (agentcontrol.CodexProbe{}).Probe,
	}
	p.coordinatorFactory = func(profile adapter.CodexHomeProfile) *codexCoordinator {
		coord := newCodexCoordinator(sm)
		coord.start = func(ctx context.Context, binary, version string, generation uint64) (*codexAppServerRuntime, error) {
			if release, ok := preparedTerminalRelease(ctx); ok {
				if err := p.releases.attach(profile.ID, generation, release); err != nil {
					return nil, err
				}
				proc, err := startCodexAppServerForHome(ctx, release.binary(), version, generation, profile.ID, profile.Home)
				if err != nil {
					return nil, errors.Join(err, p.releases.detach(profile.ID, generation))
				}
				return proc, nil
			}
			return startCodexAppServerForHome(ctx, binary, version, generation, profile.ID, profile.Home)
		}
		coord.startPrivateProject = codexPrivateProjectStarter(profile.Home)
		return coord
	}
	profiles := adapter.CodexHomeProfiles()
	primary := adapter.CodexHomeProfile{Primary: true}
	if len(profiles) > 0 {
		primary = profiles[0]
	}
	p.coordinator = p.coordinatorFactory(primary)
	p.coordinator.configureCodexHome(primary)
	return p
}

func (p *CodexRuntimeProvider) coordinatorForHomeID(homeID string) (*codexCoordinator, adapter.CodexHomeProfile, error) {
	selected, err := p.profileForHomeID(homeID)
	if err != nil {
		return nil, adapter.CodexHomeProfile{}, err
	}
	p.homesMu.Lock()
	defer p.homesMu.Unlock()
	if coord := p.homeCoordinators[selected.ID]; coord != nil {
		return coord, selected, nil
	}
	if selected.Primary {
		return p.coordinator, selected, nil
	}
	if p.homeCoordinators == nil {
		p.homeCoordinators = make(map[string]*codexCoordinator)
	}
	coord := p.coordinatorFactory(selected)
	coord.configureCodexHome(selected)
	coord.statePath = filepath.Join(codexHomeRuntimeStateDir(), selected.ID+".state")
	coord.generation = nextScopedCodexGeneration(0)
	p.homeCoordinators[selected.ID] = coord
	return coord, selected, nil
}

func (p *CodexRuntimeProvider) profileForHomeID(homeID string) (adapter.CodexHomeProfile, error) {
	profiles := adapter.CodexHomeProfiles()
	if len(profiles) == 0 {
		return adapter.CodexHomeProfile{}, fmt.Errorf("Codex home is not configured")
	}
	if homeID == "" {
		homeID = profiles[0].ID
	}
	var selected adapter.CodexHomeProfile
	found := false
	for _, profile := range profiles {
		if profile.ID == homeID {
			selected, found = profile, true
			break
		}
	}
	if !found {
		return adapter.CodexHomeProfile{}, fmt.Errorf("Codex home %q is not configured in the daemon", homeID)
	}
	return selected, nil
}

func (p *CodexRuntimeProvider) coordinatorForGeneration(generation uint64) *codexCoordinator {
	for _, coord := range p.allCoordinators() {
		coord.mu.Lock()
		matches := coord.generation == generation && coord.runtime != nil
		coord.mu.Unlock()
		if matches {
			return coord
		}
	}
	return nil
}

func (p *CodexRuntimeProvider) coordinatorForLease(leaseID string) *codexCoordinator {
	lease, ok := p.sm.leases.Snapshot()[leaseID]
	if !ok {
		return nil
	}
	return p.coordinatorForGeneration(lease.Generation)
}

func (sm *SessionManager) CodexRuntimeProvider() *CodexRuntimeProvider {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	if sm.codexProvider == nil {
		sm.codexProvider = newCodexRuntimeProvider(sm)
	}
	return sm.codexProvider
}

func (p *CodexRuntimeProvider) Acquire(ctx context.Context, req agentcontrol.AcquireRequest) (out agentcontrol.AcquireResult, acquireErr error) {
	releaseAdmission, gateErr := p.sm.admitUpdateSensitiveOperation()
	if gateErr != nil {
		return agentcontrol.AcquireResult{}, gateErr
	}
	defer releaseAdmission()

	p.lifecycleMu.RLock()
	observed := agentcontrol.CodexLaunchObservation{Intent: req.Payload.Intent, Stage: agentcontrol.CodexStageAdmission, DaemonVersion: p.launchMetricVersion}
	defer func() { finishCodexLaunchObservation(req.Payload.OperationID, observed, out, acquireErr) }()
	defer p.lifecycleMu.RUnlock()
	if p.stopped {
		return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex runtime provider has stopped"))
	}
	cfg, err := agentcontrol.LoadConfig()
	if err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	if cfg.Codex.State != agentcontrol.StateEnabled {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackDisabled)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: cfg.Codex.RealBinary, Reason: "Codex agent integration is not enabled"}, nil
	}
	releaseUpdate, err := daemon.LockCodexTerminalUpdate(filepath.Dir(daemon.CodexAppServerStatePath()), false)
	if err != nil {
		return agentcontrol.AcquireResult{}, upgradeError(err)
	}
	defer releaseUpdate()
	profile, err := p.profileForHomeID(req.Payload.CodexHomeID)
	if err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	unlock := p.lockHome(profile.ID)
	defer unlock()
	if err := ctx.Err(); err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	drainingErr := p.recoverDrainingHome(ctx, profile)
	if drainingErr != nil && (req.Payload.Intent != agentcontrol.IntentNew || req.Payload.SessionID != "") {
		return agentcontrol.AcquireResult{}, upgradeError(drainingErr)
	}
	var bound *codexCoordinator
	if id := req.Payload.SessionID; id != "" {
		p.sm.mu.RLock()
		var recordedHome string
		busy := p.sm.codexExecWriterActiveLocked(id)
		if session := p.sm.sessions[id]; session != nil {
			recordedHome = session.CodexHomeID
			if backend, _ := session.Backend.(*CodexAppServerBackend); backend != nil {
				bound = backend.coord
			}
		}
		p.sm.mu.RUnlock()
		if busy {
			slog.Warn("Codex resume blocked by active writer", "thread", id, "operation", req.Payload.OperationID, "metric", "codex_resume_owner_conflict_total", "reason", "active_exec")
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex thread is in use by an active exec writer"))
		}
		if recordedHome != "" && recordedHome != profile.ID || bound != nil && bound.codexHomeID != "" && bound.codexHomeID != profile.ID {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex thread belongs to a different CODEX_HOME"))
		}
	}
	var source *codexCoordinator
	if id := req.Payload.SessionID; req.Payload.Intent == agentcontrol.IntentResume && id != "" {
		source, err = p.resumeOwner(ctx, req, profile.ID, bound)
		if err == nil && (source == nil || source.projectCwd == "" || source.threadReleased(id)) {
			err = verifyResumeWriter(ctx, profile.Home, id, source)
		}
		if err != nil {
			slog.Warn("Codex resume ownership check failed", "thread", id, "home", profile.ID, "operation", req.Payload.OperationID, "metric", "codex_resume_owner_conflict_total", "reason", "ownership_unconfirmed")
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	// Endpoint reconnects follow the original generation. An explicit resume
	// is a new TUI launch and must first resolve the installed release.
	if req.Payload.Intent == agentcontrol.IntentContinue {
		for _, old := range p.drainingForHome(profile.ID) {
			snap, live := old.status()
			if live && req.Payload.GenerationHint == snap.Generation {
				return p.acquireExisting(ctx, req, old, snap)
			}
		}
	}
	coord, _, err := p.coordinatorForHomeID(profile.ID)
	if err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	previous, running := coord.status()
	if drainingErr != nil {
		// New terminal creation has no existing thread owner. Do not bind it
		// to an old client just because a separate handoff is unavailable.
		slog.Warn("Codex predecessor recovery pending", "home", profile.ID, "error", drainingErr)
	}
	observed.Stage = agentcontrol.CodexStageResolve
	binary, version, err := p.resolve()
	observed.Target = version
	observed.OccupancyUnknown = drainingErr != nil
	p.observeActiveCodexVersions(profile.ID, &observed)
	if err != nil {
		if source != nil || drainingErr != nil || running || len(p.drainingForHome(profile.ID)) != 0 {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackMissing)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: cfg.Codex.RealBinary, Reason: err.Error()}, nil
	}
	upgrading := source != nil && source.projectCwd != "" || drainingErr != nil || len(p.drainingForHome(profile.ID)) != 0 || running && (previous.Version != version || previous.Binary != binary)
	if !agentcontrol.SupportsManagedCodexVersion(version) {
		if upgrading {
			return agentcontrol.AcquireResult{}, upgradeError(fmt.Errorf("Codex %s does not support managed terminals", version))
		}
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackOldVersion)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: binary, Reason: fmt.Sprintf("Codex %s is older than 0.144.1", version)}, nil
	}
	observed.Stage = agentcontrol.CodexStagePrepare
	release, unpin, prepareErr := p.prepareInstalled(ctx, binary, version)
	if prepareErr != nil {
		return agentcontrol.AcquireResult{}, upgradeError(prepareErr)
	}
	observed.Stage = agentcontrol.CodexStageProbe
	var capabilities agentcontrol.CodexCapabilities
	if unpin != nil {
		defer unpin()
		ctx = context.WithValue(ctx, preparedReleaseKey{}, release)
		capabilities = release.Capabilities
	} else {
		capabilities, err = p.probe(ctx, binary, version)
	}
	if err != nil || !capabilities.Managed() {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackCapabilities)
		if err == nil {
			err = fmt.Errorf("Codex managed capabilities are incomplete")
		}
		if upgrading {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: binary, Reason: err.Error()}, nil
	}
	observed.Stage = agentcontrol.CodexStageAcquire
	if source != nil && source.projectCwd != "" && !source.threadReleased(req.Payload.SessionID) {
		snap, live := source.status()
		if !live {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex project owner disconnected; retry resume"))
		}
		if snap.RemoteURI != "" && codexRuntimeCompatible(snap.Binary, snap.Version, snap.SchemaHash, binary, version, capabilities.SchemaHash) && p.generationMatchesRelease(ctx, profile.ID, snap.Generation) {
			return p.acquireProjectOwner(ctx, req, source, snap)
		}
		if source.threadInUse(req.Payload.SessionID, snap.Generation) {
			return agentcontrol.AcquireResult{}, upgradeError(fmt.Errorf("Codex project generation %d cannot share this TUI and has an active turn, interaction or terminal; finish or interrupt the task and detach the terminal before retrying", snap.Generation))
		}
	}
	if (req.Payload.Intent == agentcontrol.IntentNew || req.Payload.Intent == agentcontrol.IntentResume) && (!running || !codexRuntimeCompatible(previous.Binary, previous.Version, previous.SchemaHash, binary, version, capabilities.SchemaHash)) {
		for _, old := range p.drainingForHome(profile.ID) {
			snap, live := old.status()
			if live && p.generationMatchesRelease(ctx, profile.ID, snap.Generation) && codexRuntimeCompatible(snap.Binary, snap.Version, snap.SchemaHash, binary, version, capabilities.SchemaHash) {
				// The installed CLI was rolled back to a still-live release.
				if running {
					empty, err := p.rollTerminalGeneration(profile, coord, previous)
					if err != nil {
						return agentcontrol.AcquireResult{}, upgradeError(err)
					}
					if err := p.restoreDefaultGeneration(profile.ID, old, empty); err != nil {
						return agentcontrol.AcquireResult{}, upgradeError(errors.Join(err, p.restoreDefaultGeneration(profile.ID, coord, empty)))
					}
					p.setTerminalPair(profile.ID, old, coord)
				}
				if source != nil && (source != old || source.threadReleased(req.Payload.SessionID)) {
					if err := p.transferTerminalThread(ctx, source, old, req.Payload.SessionID); err != nil {
						return agentcontrol.AcquireResult{}, upgradeError(err)
					}
				}
				return p.acquireExisting(ctx, req, old, snap)
			}
		}
	}
	upgrading = upgrading || running && previous.SchemaHash != capabilities.SchemaHash
	snapshot, err := coord.ensureStarted(ctx, binary, version, capabilities)
	if errors.Is(err, errCodexRuntimeUpgradeDeferred) {
		owns, routeErr := coord.shouldRouteTerminal(ctx, req.Payload, snapshot.Generation)
		if routeErr != nil {
			return agentcontrol.AcquireResult{}, upgradeError(routeErr)
		}
		if owns && req.Payload.Intent != agentcontrol.IntentResume {
			return p.acquireExisting(ctx, req, coord, snapshot)
		}
		previousCoord := coord
		coord, err = p.rollTerminalGeneration(profile, coord, snapshot)
		if err == nil {
			snapshot, err = coord.ensureStarted(ctx, binary, version, capabilities)
			if err != nil {
				err = errors.Join(err, p.restoreDefaultGeneration(profile.ID, previousCoord, coord))
			} else {
				p.setTerminalPair(profile.ID, coord, previousCoord)
			}
		}
		if err != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	if err != nil {
		if upgrading || p.drainingForHome(profile.ID) != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackRuntime)
		return agentcontrol.AcquireResult{}, runtimeProtocolError(err)
	}
	if unpin != nil {
		if err := p.releases.attach(profile.ID, snapshot.Generation, release); err != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	if running && previous.Generation != snapshot.Generation && p.coordinatorForGeneration(previous.Generation) == nil {
		if err := p.releases.detach(profile.ID, previous.Generation); err != nil {
			slog.Warn("could not reclaim Codex release", "error", err)
		}
	}
	if upgrading || unpin != nil {
		selectedBinary, selectedVersion, err := p.resolve()
		if err != nil || binary != selectedBinary || version != selectedVersion || unpin != nil && !p.sameInstalledRelease(binary, version, release) {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex installation changed during startup, retry the managed launch"))
		}
	}
	if source != nil && (source != coord || source.threadReleased(req.Payload.SessionID)) {
		if err := p.transferTerminalThread(ctx, source, coord, req.Payload.SessionID); err != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	result, err := p.registerTerminalLease(ctx, req, coord, snapshot)
	if err != nil && upgrading {
		return result, upgradeError(err)
	}
	return result, err
}

func (p *CodexRuntimeProvider) registerTerminalLease(ctx context.Context, req agentcontrol.AcquireRequest, coord *codexCoordinator, snapshot codexRuntimeSnapshot) (agentcontrol.AcquireResult, error) {
	var permissionsClient codexRuntimeClient
	if req.Payload.ResumeFullAccess || coord.projectCwd != "" {
		if req.Payload.Intent != agentcontrol.IntentResume || req.Payload.SessionID == "" {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex resume requires a thread ID"))
		}
		lock := coord.threadOperationLock(req.Payload.SessionID)
		lock.Lock()
		defer lock.Unlock()
		if coord.transferBlocked(req.Payload.SessionID) {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex owner changed before lease registration"))
		}
		if coord.projectCwd != "" {
			if err := verifyResumeWriter(ctx, coord.codexHome, req.Payload.SessionID, coord); err != nil {
				return agentcontrol.AcquireResult{}, upgradeError(err)
			}
		}
	}
	if req.Payload.ResumeFullAccess {
		var err error
		permissionsClient, err = coord.confirmTerminalResumeFullAccess(ctx, req.Payload.SessionID, snapshot.Generation)
		if err != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
	}
	coord.mu.Lock()
	defer coord.mu.Unlock()
	if coord.shuttingDown || coord.runtime == nil || coord.generation != snapshot.Generation || (permissionsClient != nil && coord.runtime.Client != permissionsClient) {
		return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex runtime changed before lease registration"))
	}
	if err := ctx.Err(); err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	var npmRoot string
	if req.Payload.PackageSource {
		npmRoot = codexNPMUpdaterRoot(coord.binary)
		if npmRoot != "" {
			id, err := readReleaseRef(pinnedTerminalDir(coord.codexHomeID, snapshot.Generation))
			if err != nil {
				return agentcontrol.AcquireResult{}, upgradeError(fmt.Errorf("missing verified npm release reference: %w", err))
			}
			snapshot.Binary = (terminalRelease{Digest: id}).binary()
		}
	}
	leaseID := fmt.Sprintf("codex-%d-%s", req.ClientPID, req.Payload.OperationID)
	bridge := req.Payload.TUIBridge && (runtime.GOOS == "darwin" || runtime.GOOS == "linux")
	lease := agentcontrol.Lease{
		ID: leaseID, Agent: agentcontrol.AgentCodex, SessionID: req.Payload.SessionID,
		PID: req.ClientPID, Generation: snapshot.Generation, TUIBridge: bridge,
	}
	if bridge {
		lease.TUIBinary = snapshot.Binary
	}
	if err := p.sm.leases.Register(lease); err != nil {
		return agentcontrol.AcquireResult{}, runtimeProtocolError(err)
	}
	if err := coord.persistLocked(); err != nil {
		p.sm.leases.Release(leaseID)
		return agentcontrol.AcquireResult{}, runtimeProtocolError(err)
	}
	slog.Info("managed Codex terminal acquired", "home", coord.codexHomeID, "generation", snapshot.Generation, "version", snapshot.Version, "intent", req.Payload.Intent, "operation", req.Payload.OperationID, "thread", lease.SessionID, "lease", leaseID, "project", coord.projectCwd != "")
	return agentcontrol.AcquireResult{
		Mode: string(agentcontrol.LaunchManaged), RemoteURI: snapshot.RemoteURI,
		CodexNPMRoot: npmRoot, TUIBridge: bridge, RealBinary: snapshot.Binary, SelectedVersion: snapshot.Version, LeaseID: leaseID, Generation: snapshot.Generation,
		ResolvedSessionID: req.Payload.SessionID, ResumeFullAccessConfirmed: permissionsClient != nil,
	}, nil
}

func (p *CodexRuntimeProvider) BindLease(_ context.Context, req agentcontrol.LeaseBindRequest) error {
	if err := p.sm.leases.Bind(req.Payload.LeaseID, req.Payload.PID); err != nil {
		return err
	}
	if coord := p.coordinatorForLease(req.Payload.LeaseID); coord != nil {
		return coord.persist()
	}
	return fmt.Errorf("Codex runtime lease coordinator not found")
}

func (p *CodexRuntimeProvider) Release(_ context.Context, req agentcontrol.ReleaseRequest) error {
	lease, ok := p.sm.leases.Snapshot()[req.Payload.LeaseID]
	if !ok {
		return nil
	}
	if lease.TUIBridge && lease.PID != req.ClientPID {
		return fmt.Errorf("Codex TUI lease belongs to another launcher")
	}
	coord := p.coordinatorForGeneration(lease.Generation)
	p.sm.leases.Release(req.Payload.LeaseID)
	if coord != nil {
		return coord.persist()
	}
	return nil
}

func (p *CodexRuntimeProvider) Status(ctx context.Context, _ agentcontrol.RuntimeStatusRequest) (agentcontrol.RuntimeStatusResult, error) {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil {
		return agentcontrol.RuntimeStatusResult{}, err
	}
	if cfg.Codex.State != agentcontrol.StateEnabled {
		return agentcontrol.RuntimeStatusResult{Mode: string(agentcontrol.LaunchNative), Reason: "Codex agent integration is not enabled"}, nil
	}
	c, _, err := p.coordinatorForHomeID("")
	if err != nil {
		return agentcontrol.RuntimeStatusResult{}, err
	}
	generations := p.generationStatus(ctx)
	storage := codexStorageStatus(ctx)
	c.mu.Lock()
	runtime := c.runtime
	if runtime == nil || c.shuttingDown {
		c.mu.Unlock()
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, CodexStorage: storage, Mode: string(agentcontrol.LaunchNative), Reason: "runtime has not started"}, nil
	}
	snapshot, probe := c.snapshotLocked(), c.probe
	c.mu.Unlock()
	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	probeErr := probe(probeCtx, runtime)
	if err := ctx.Err(); err != nil {
		return agentcontrol.RuntimeStatusResult{}, err
	}
	if probeErr != nil {
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, CodexStorage: storage, Mode: string(agentcontrol.LaunchNative), Reason: probeErr.Error()}, nil
	}
	c.mu.Lock()
	current := c.runtime == runtime && c.generation == snapshot.Generation && !c.shuttingDown
	c.mu.Unlock()
	if !current {
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, CodexStorage: storage, Mode: string(agentcontrol.LaunchNative), Reason: "runtime changed during status probe"}, nil
	}
	result := agentcontrol.RuntimeStatusResult{CodexGenerations: generations, CodexStorage: storage, Mode: string(agentcontrol.LaunchManaged), BaseURL: snapshot.RemoteURI, Generation: snapshot.Generation}
	return result, nil
}

func (p *CodexRuntimeProvider) generationStatus(ctx context.Context) []agentcontrol.CodexGenerationStatus {
	var generations []agentcontrol.CodexGenerationStatus
	counts := p.codexLeaseCounts()
	for _, coord := range p.allCoordinators() {
		coord.mu.Lock()
		if coord.runtime == nil || (coord.projectCwd != "" && counts[coord.generation] == 0) {
			coord.mu.Unlock()
			continue
		}
		snap := coord.snapshotLocked()
		identity := coord.runtime.ProcessStartIdentity
		home := coord.codexHome
		g := agentcontrol.CodexGenerationStatus{HomeID: coord.codexHomeID, Version: snap.Version, Generation: snap.Generation, Draining: coord.draining, Leases: counts[snap.Generation]}
		if g.Draining {
			g.RetirementBlockers = coord.localRetirementBlockersLocked(g.Leases)
			g.LastRetirementCheck = coord.lastRetirementCheck
		}
		coord.mu.Unlock()
		g.ResidentBytes = codexResidentBytes(ctx, snap.PID, identity)
		g.ClientRelease = codexGenerationClientStatus(g.HomeID, home, snap)
		generations = append(generations, g)
	}
	slices.SortFunc(generations, func(a, b agentcontrol.CodexGenerationStatus) int {
		if d := strings.Compare(a.HomeID, b.HomeID); d != 0 {
			return d
		}
		return cmp.Compare(a.Generation, b.Generation)
	})
	return generations
}

func (sm *SessionManager) ShutdownCodex() error {
	sm.mu.Lock()
	provider := sm.codexProvider
	adoptions := sm.adoptions
	sm.mu.Unlock()
	if adoptions != nil {
		adoptions.stop()
	}
	if provider == nil {
		return nil
	}
	return provider.shutdownAll()
}

// BeginTUIObservation resolves the coordinator from the persisted launcher
// lease. The bridge lives in the launcher, so a daemon restart never interrupts
// its native websocket or transfers outstanding requests to the new daemon.
func (p *CodexRuntimeProvider) BeginTUIObservation(sender int, request agentcontrol.TUIObservation) (func(json.RawMessage), error) {
	lease, ok := p.sm.leases.VerifiedTUILauncherLease(request.LeaseID, sender, request.Generation)
	if !ok {
		return nil, fmt.Errorf("unverified Codex TUI lease")
	}
	c := p.coordinatorForGeneration(lease.Generation)
	if c == nil {
		return nil, fmt.Errorf("missing Codex TUI runtime")
	}
	c.mu.Lock()
	if c.shuttingDown || c.runtime == nil || c.generation != lease.Generation {
		c.mu.Unlock()
		return nil, fmt.Errorf("inactive Codex TUI runtime")
	}
	remote := c.runtime.RemoteURI
	c.mu.Unlock()
	if request.URI == "" || agentcontrol.TUIBridgeURI(remote, lease.ID) != request.URI {
		return nil, fmt.Errorf("unverified Codex TUI endpoint")
	}
	if err := agentcontrol.ValidateTUISender(sender, request, lease.TUIBinary); err != nil {
		return nil, err
	}
	if _, ok := p.sm.leases.VerifiedTUILauncherLease(request.LeaseID, sender, request.Generation); !ok {
		return nil, fmt.Errorf("Codex TUI launcher lease changed")
	}
	if request.Method == codexapp.TUIObservationLost {
		return c.invalidateTUIObservation(lease.Generation), nil
	}
	var target struct {
		ThreadID string `json:"threadId"`
	}
	if json.Unmarshal(request.Params, &target) != nil || target.ThreadID == "" {
		return nil, fmt.Errorf("missing Codex TUI thread")
	}
	if !filepath.IsAbs(request.ThreadCWD) || (lease.SessionID != "" && lease.SessionID != target.ThreadID) || c.isCodexObserverOrSubagent(target.ThreadID) {
		return c.fenceUntrustedTUIRequest(lease.Generation, request.Method, request.Params), nil
	}
	return c.beginTUIRequest(lease.Generation, request.Method, request.Params, request.ThreadCWD), nil
}

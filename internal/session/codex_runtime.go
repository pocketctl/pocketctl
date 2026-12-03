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
)

type CodexRuntimeProvider struct {
	quotaMu    sync.Mutex
	quotaCache map[string]codexHostQuotaCache

	recovering         atomic.Int32
	sharedTeamWriters  sync.Map // binary/version/schema tuples proven to allow a second native writer
	projectsMu         sync.Mutex
	projects           map[string]*codexCoordinator
	acquireLocks       sync.Map                     // full Codex Home ID -> *sync.Mutex
	draining           map[string]*codexCoordinator // guarded by homesMu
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
	p.recovering.Add(1)
	defer p.recovering.Add(-1)
	projectErr := p.recoverProjects(ctx)
	drainingErr := p.recoverDraining(ctx)
	homeErr := p.recoverHomes(ctx)
	legacyErr := p.recoverLegacy(ctx)
	return errors.Join(projectErr, drainingErr, homeErr, legacyErr, p.sm.adoptionService().recover())
}

func (p *CodexRuntimeProvider) recoverHomes(ctx context.Context) error {
	files, err := filepath.Glob(filepath.Join(codexHomeRuntimeStateDir(), "*.state"))
	if err != nil || len(files) == 0 {
		return err
	}
	cfg, err := agentcontrol.LoadConfig()
	if err != nil || cfg.Codex.State != agentcontrol.StateEnabled {
		return err
	}
	binary, version, err := p.resolve()
	if err != nil {
		return err
	}
	capabilities, err := p.probe(ctx, binary, version)
	if err != nil {
		return err
	}
	if !capabilities.Managed() {
		return errors.New("Codex managed capabilities are incomplete")
	}
	var recoveryErrors []error
	for _, file := range files {
		state, readErr := daemon.ReadCodexAppServerStateAt(file)
		if readErr != nil || state.CodexHomeID == "" || filepath.Base(file) != state.CodexHomeID+".state" {
			recoveryErrors = append(recoveryErrors, fmt.Errorf("%s: invalid Codex home runtime identity", filepath.Base(file)))
			continue
		}
		coord, _, coordErr := p.coordinatorForHomeID(state.CodexHomeID)
		if coordErr == nil {
			_, coordErr = coord.ensureStarted(ctx, binary, version, capabilities)
		}
		if coordErr != nil && !errors.Is(coordErr, errCodexRuntimeUpgradeDeferred) {
			recoveryErrors = append(recoveryErrors, fmt.Errorf("%s: %w", filepath.Base(file), coordErr))
		}
	}
	return errors.Join(recoveryErrors...)
}
func (p *CodexRuntimeProvider) recoverLegacy(ctx context.Context) error {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil {
		return err
	}
	if cfg.Codex.State != agentcontrol.StateEnabled {
		return nil
	}
	if _, err := daemon.ReadCodexAppServerState(); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	binary, version, err := p.resolve()
	if err != nil {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackMissing)
		return err
	}
	if !agentcontrol.SupportsManagedCodexVersion(version) {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackOldVersion)
		return fmt.Errorf("Codex %s is older than 0.144.1", version)
	}
	capabilities, err := p.probe(ctx, binary, version)
	if err != nil {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackCapabilities)
		return err
	}
	if !capabilities.Managed() {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackCapabilities)
		return fmt.Errorf("Codex managed capabilities are incomplete")
	}
	c, _, err := p.coordinatorForHomeID("")
	if err != nil {
		return err
	}
	_, err = c.ensureStarted(ctx, binary, version, capabilities)
	if errors.Is(err, errCodexRuntimeUpgradeDeferred) {
		return nil
	}
	if err != nil {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackRuntime)
	}
	return err
}

func newCodexRuntimeProvider(sm *SessionManager) *CodexRuntimeProvider {
	p := &CodexRuntimeProvider{
		sm:            sm,
		resolve:       agentcontrol.ResolveConfiguredCodex,
		adoptionProbe: (agentcontrol.CodexProbe{Timeout: 20 * time.Second}).Probe,
		probe: func(ctx context.Context, binary, version string) (agentcontrol.CodexCapabilities, error) {
			return (agentcontrol.CodexProbe{}).Probe(ctx, binary, version)
		},
	}
	p.coordinatorFactory = func(profile adapter.CodexHomeProfile) *codexCoordinator {
		coord := newCodexCoordinator(sm)
		coord.start = func(ctx context.Context, binary, version string, generation uint64) (*codexAppServerRuntime, error) {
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
	for _, coord := range p.terminalCoordinators() {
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

func (p *CodexRuntimeProvider) Acquire(ctx context.Context, req agentcontrol.AcquireRequest) (agentcontrol.AcquireResult, error) {
	cfg, err := agentcontrol.LoadConfig()
	if err != nil {
		return agentcontrol.AcquireResult{}, err
	}
	if cfg.Codex.State != agentcontrol.StateEnabled {
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackDisabled)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: cfg.Codex.RealBinary, Reason: "Codex agent integration is not enabled"}, nil
	}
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
	if id := req.Payload.SessionID; id != "" {
		p.sm.mu.RLock()
		var owner *CodexAppServerBackend
		if session := p.sm.sessions[id]; session != nil {
			owner, _ = session.Backend.(*CodexAppServerBackend)
		}
		p.sm.mu.RUnlock()
		if owner != nil && owner.coord != nil && owner.coord.codexHomeID != "" && owner.coord.codexHomeID != profile.ID {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex thread belongs to a different CODEX_HOME"))
		}
	}
	if old := p.drainingForHome(profile.ID); old != nil {
		snap, live := old.status()
		if live {
			owns, err := old.shouldRouteTerminal(ctx, req.Payload, snap.Generation)
			if err != nil {
				return agentcontrol.AcquireResult{}, upgradeError(err)
			}
			if owns {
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
		// Recovery verifies the two handoffs independently. A broken old
		// endpoint must not take a verified current generation offline.
		if !running {
			return agentcontrol.AcquireResult{}, upgradeError(drainingErr)
		}
		result, err := p.acquireExisting(ctx, req, coord, previous)
		if err == nil {
			result.Reason = fmt.Sprintf("Using managed Codex %s while previous generation recovery is pending", previous.Version)
		}
		return result, err
	}
	binary, version, err := p.resolve()
	if err != nil {
		if running || p.drainingForHome(profile.ID) != nil {
			return agentcontrol.AcquireResult{}, upgradeError(err)
		}
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackMissing)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: cfg.Codex.RealBinary, Reason: err.Error()}, nil
	}
	upgrading := p.drainingForHome(profile.ID) != nil || running && (previous.Version != version || previous.Binary != binary)
	if !agentcontrol.SupportsManagedCodexVersion(version) {
		if upgrading {
			return agentcontrol.AcquireResult{}, upgradeError(fmt.Errorf("Codex %s does not support managed terminals", version))
		}
		_ = agentcontrol.RecordCodexFallback(agentcontrol.CodexFallbackOldVersion)
		return agentcontrol.AcquireResult{Mode: string(agentcontrol.LaunchNative), RealBinary: binary, Reason: fmt.Sprintf("Codex %s is older than 0.144.1", version)}, nil
	}
	capabilities, err := p.probe(ctx, binary, version)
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
	upgrading = upgrading || running && previous.SchemaHash != capabilities.SchemaHash
	snapshot, err := coord.ensureStarted(ctx, binary, version, capabilities)
	if errors.Is(err, errCodexRuntimeUpgradeDeferred) {
		owns, routeErr := coord.shouldRouteTerminal(ctx, req.Payload, snapshot.Generation)
		if routeErr != nil {
			return agentcontrol.AcquireResult{}, upgradeError(routeErr)
		}
		if owns {
			return p.acquireExisting(ctx, req, coord, snapshot)
		}
		if p.drainingForHome(profile.ID) != nil {
			result, err := p.acquireExisting(ctx, req, coord, snapshot)
			if err == nil {
				result.Reason = fmt.Sprintf("Codex %s is installed; both managed generations are still in use, using Codex %s", version, snapshot.Version)
			}
			return result, err
		}
		coord, err = p.rollTerminalGeneration(profile, coord, snapshot)
		if err == nil {
			snapshot, err = coord.ensureStarted(ctx, binary, version, capabilities)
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
	if err := pinTerminalRelease(snapshot, profile.ID); err != nil {
		slog.Warn("Codex previous-version TUI may require a versioned installation", "home", profile.ID, "generation", snapshot.Generation, "error", err)
	}
	if old := p.drainingForHome(profile.ID); running && old == nil && previous.Generation != snapshot.Generation {
		_ = os.RemoveAll(pinnedTerminalDir(profile.ID, previous.Generation))
	}
	if upgrading {
		selectedBinary, selectedVersion, err := p.resolve()
		if err != nil || binary != selectedBinary || version != selectedVersion {
			return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex installation changed during startup, retry the managed launch"))
		}
	}
	result, err := p.registerTerminalLease(ctx, req, coord, snapshot)
	if err != nil && upgrading {
		return result, upgradeError(err)
	}
	return result, err
}

func (p *CodexRuntimeProvider) registerTerminalLease(ctx context.Context, req agentcontrol.AcquireRequest, coord *codexCoordinator, snapshot codexRuntimeSnapshot) (agentcontrol.AcquireResult, error) {
	coord.mu.Lock()
	defer coord.mu.Unlock()
	if coord.shuttingDown || coord.runtime == nil || coord.generation != snapshot.Generation {
		return agentcontrol.AcquireResult{}, upgradeError(errors.New("Codex runtime changed before lease registration"))
	}
	if err := ctx.Err(); err != nil {
		return agentcontrol.AcquireResult{}, err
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
	slog.Info("managed Codex terminal acquired", "home", coord.codexHomeID, "generation", snapshot.Generation, "version", snapshot.Version, "intent", req.Payload.Intent, "operation", req.Payload.OperationID)
	return agentcontrol.AcquireResult{
		Mode: string(agentcontrol.LaunchManaged), RemoteURI: snapshot.RemoteURI,
		TUIBridge: bridge, RealBinary: snapshot.Binary, LeaseID: leaseID, Generation: snapshot.Generation,
		ResolvedSessionID: req.Payload.SessionID,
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
	generations := p.generationStatus()
	c.mu.Lock()
	runtime := c.runtime
	if runtime == nil || c.shuttingDown {
		c.mu.Unlock()
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, Mode: string(agentcontrol.LaunchNative), Reason: "runtime has not started"}, nil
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
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, Mode: string(agentcontrol.LaunchNative), Reason: probeErr.Error()}, nil
	}
	c.mu.Lock()
	current := c.runtime == runtime && c.generation == snapshot.Generation && !c.shuttingDown
	c.mu.Unlock()
	if !current {
		return agentcontrol.RuntimeStatusResult{CodexGenerations: generations, Mode: string(agentcontrol.LaunchNative), Reason: "runtime changed during status probe"}, nil
	}
	result := agentcontrol.RuntimeStatusResult{CodexGenerations: generations, Mode: string(agentcontrol.LaunchManaged), BaseURL: snapshot.RemoteURI, Generation: snapshot.Generation}
	return result, nil
}

func (p *CodexRuntimeProvider) generationStatus() []agentcontrol.CodexGenerationStatus {
	var generations []agentcontrol.CodexGenerationStatus
	counts := make(map[uint64]int)
	for _, lease := range p.sm.leases.Active(0) {
		if lease.Agent == agentcontrol.AgentCodex {
			counts[lease.Generation]++
		}
	}
	for _, coord := range p.terminalCoordinators() {
		coord.mu.Lock()
		if coord.runtime != nil {
			generations = append(generations, agentcontrol.CodexGenerationStatus{
				HomeID: coord.codexHomeID, Version: coord.version, Generation: coord.generation, Draining: coord.draining, Leases: counts[coord.generation],
			})
		}
		coord.mu.Unlock()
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

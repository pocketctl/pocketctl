package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/agentcontrol"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
)

type codexAppServerRuntime struct {
	pilot                *PilotRoot
	cuReadyTool          atomic.Pointer[cuToolProof]
	launch               computerUseLaunch
	tuiRecent            [][32]byte
	tuiNext              int
	tuiOpaqueWrites      int                               // opaque native messages currently crossing a verified bridge
	tuiDaemonWrites      map[*codexTUIDaemonWrite]struct{} // correlated daemon starts awaiting native ACK
	tuiInputs            map[[32]byte]struct{}             // client identities acknowledged during this runtime, guarded by coordinator.mu
	PID                  int
	ProcessStartIdentity string
	ProcessExecutable    string
	Endpoint             string
	RemoteURI            string
	PrivateStdio         bool
	stderrPipe           *os.File
	Client               codexRuntimeClient
	Stop                 func() error
}

type codexRuntimeClient interface {
	Call(context.Context, string, any, any) error
	Respond(codexapp.RequestID, any, *codexapp.RPCError) error
	Events() <-chan codexapp.Inbound
	Close() error
}

type codexRuntimeSnapshot struct {
	PID             int
	Endpoint        string
	RemoteURI       string
	Binary          string
	Version         string
	SchemaHash      string
	Generation      uint64
	HiddenContext   bool
	IdleOnlyContext bool
}

type codexRuntimeStarter func(context.Context, string, string, uint64) (*codexAppServerRuntime, error)
type codexRuntimeProbe func(context.Context, *codexAppServerRuntime) error

type codexCoordinator struct {
	computerUse      computerUseMonitor
	recoveryProject  bool
	quotaRevision    atomic.Uint64
	projectCwd       string
	statePath        string
	codexHomeID      string
	codexHome        string
	codexHomeLabel   string
	codexHomePrimary bool
	skillsMu         sync.Mutex
	titleMu          sync.Mutex
	titleTurns       map[string]codexTitleTurn
	dialogueInputs   map[codexDialogueKey]codexDialogueInput // protected by mu
	tuiRequests      map[string]*codexTUIFlight              // protected by mu
	sm               *SessionManager

	teamProject         bool
	startPrivateProject codexRuntimeStarter
	runtimeCapabilities agentcontrol.CodexCapabilities
	adoptionBinary      adoptionBinaryIdentity

	mu                  sync.Mutex
	runtime             *codexAppServerRuntime
	binary              string
	version             string
	schemaHash          string
	hiddenContextProof  codexRuntimeSnapshot // ephemeral; never trusted from persisted handoff
	generation          uint64
	start               codexRuntimeStarter
	adopt               func(context.Context, *daemon.CodexAppServerState) (*codexAppServerRuntime, error)
	probe               codexRuntimeProbe
	pumpCancel          context.CancelFunc
	projectionMu        sync.Mutex
	turnMu              sync.RWMutex
	pendingStarts       int // guarded by mu; thread creation and turn submission in flight
	activeTurn          map[string]string
	turnRevision        map[string]uint64
	subscribeMu         sync.Mutex
	subscribed          map[string]struct{}
	subscribing         map[string]struct{}
	managedThreads      map[string]struct{}
	detachedThreads     map[string]bool
	releasedThreads     map[string]bool                       // persistent fence after a per-thread generation handoff
	pendingTransfers    map[string]daemon.CodexThreadTransfer // released thread -> intended successor until acknowledged
	transferFences      sync.Map
	idleThreads         map[string]time.Time
	adopting            sync.Map
	adoptedThreads      sync.Map
	threadOperations    sync.Map
	threadStateVersion  uint64
	threadStateSaved    uint64
	interactions        *codexInteractions
	reconnecting        bool
	reconnectCancel     context.CancelFunc
	reconnectDone       chan struct{}
	generationFloor     uint64 // highest terminal generation already allocated in this Home
	terminalRegistry    atomic.Pointer[CodexRuntimeProvider]
	terminalProvider    *CodexRuntimeProvider
	scopedGeneration    bool
	lastRetirementCheck string // most recent reaper result; protected by mu
	draining            bool
	shuttingDown        bool
	pumpWG              sync.WaitGroup
	subscriptionWG      sync.WaitGroup

	admissionMu         sync.Mutex
	admissionGeneration uint64
	admissionPending    map[string]*codexAdmissionPending
	admissionIgnored    map[string]time.Time
	admissionBytes      int
	admissionByID       map[string]codexAdmissionClass
	admissionDisabled   bool
	admissionProbe      func(string) bool // deterministic persistence seam for tests
}

var errCodexRuntimeUpgradeDeferred = errors.New("Codex managed runtime upgrade is deferred while the current generation is in use")

type codexTitleTurn struct {
	user      string
	assistant string
}

func newCodexCoordinator(sm *SessionManager) *codexCoordinator {
	return &codexCoordinator{
		sm: sm, start: startCodexAppServer, adopt: adoptCodexAppServer, probe: probeCodexAppServer,
		activeTurn: make(map[string]string), turnRevision: make(map[string]uint64), subscribed: make(map[string]struct{}), subscribing: make(map[string]struct{}), managedThreads: make(map[string]struct{}),
		admissionDisabled: config.DaemonSwitch("POCKETCTL_CODEX_ADMISSION") == "off",
	}
}

func (c *codexCoordinator) configureCodexHome(profile adapter.CodexHomeProfile) {
	c.codexHomeID = profile.ID
	c.codexHome = profile.Home
	c.codexHomeLabel = profile.Label
	c.codexHomePrimary = profile.Primary
	c.scopedGeneration = profile.ID != "" && !profile.Primary
}

func (c *codexCoordinator) ensureStarted(ctx context.Context, binary, version string, capabilities agentcontrol.CodexCapabilities) (codexRuntimeSnapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ensureStartedLocked(ctx, binary, version, capabilities, false)
}

func (c *codexCoordinator) ensureStartedLocked(ctx context.Context, binary, version string, capabilities agentcontrol.CodexCapabilities, disconnected bool) (codexRuntimeSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return codexRuntimeSnapshot{}, err
	}
	if c.shuttingDown {
		return codexRuntimeSnapshot{}, errors.New("Codex coordinator is shutting down")
	}
	if c.draining && !codexRuntimeCompatible(c.binary, c.version, c.schemaHash, binary, version, capabilities.SchemaHash) {
		return c.snapshotLocked(), errCodexRuntimeUpgradeDeferred
	}
	var restoredThreads []string
	restoredDetached := c.detachedThreadSnapshot()
	privateProject := c.privateProjectSupported(capabilities)
	if c.runtime != nil {
		private := c.runtime.PrivateStdio
		probeErr := errors.New("Codex app-server disconnected")
		if !disconnected {
			probeErr = c.probe(ctx, c.runtime)
		}
		if err := ctx.Err(); err != nil {
			return codexRuntimeSnapshot{}, err
		}
		activeLease := !private && c.sm != nil && hasActiveCodexLease(c.sm.leases.Snapshot(), c.generation)
		compatible := releaseProcessMatches(ctx, c.runtime.ProcessExecutable) && codexRuntimeCompatible(c.binary, c.version, c.schemaHash, binary, version, capabilities.SchemaHash)
		if probeErr == nil && compatible && (!privateProject || private) {
			c.setHiddenContextProofLocked(binary, version, capabilities)
			return c.snapshotLocked(), nil
		}
		turnInUse := c.pendingStarts > 0 || c.hasActiveNativeTurn() || c.pendingInteractionLocked()
		if !compatible && probeErr != nil && c.runtime.Client != nil && !disconnected {
			return c.snapshotLocked(), fmt.Errorf("cannot verify idle Codex runtime before upgrade: %w", probeErr)
		}
		if !compatible && !activeLease && !turnInUse && probeErr == nil && c.runtime.Client != nil {
			var err error
			turnInUse, err = codexRuntimeHasLoadedWork(ctx, c.runtime.Client)
			if err != nil {
				return c.snapshotLocked(), err
			}
		}
		if (!compatible && turnInUse) || (probeErr == nil && activeLease) {
			c.hiddenContextProof = codexRuntimeSnapshot{}
			return c.snapshotLocked(), errCodexRuntimeUpgradeDeferred
		}
		if probeErr == nil && compatible && privateProject && !private && turnInUse {
			c.setHiddenContextProofLocked(binary, version, capabilities)
			return c.snapshotLocked(), nil
		}
		if probeErr != nil && activeLease {
			c.hiddenContextProof = codexRuntimeSnapshot{}
			return codexRuntimeSnapshot{}, fmt.Errorf("Codex app-server endpoint is unavailable while a managed terminal is active: %w", probeErr)
		}
		restoredThreads = c.managedThreadSnapshot()
		c.stopEventPumpLocked()
		if c.runtime.Stop != nil {
			if stopErr := c.runtime.Stop(); stopErr != nil {
				return codexRuntimeSnapshot{}, fmt.Errorf("stop unavailable Codex app-server: %w", stopErr)
			}
		}
		c.runtime = nil
		if private {
			// Preserve the in-memory roster even if the first replacement fails.
			c.turnMu.Lock()
			clear(c.activeTurn)
			c.turnMu.Unlock()
		} else if !privateProject {
			if err := c.removeState(); err != nil {
				return codexRuntimeSnapshot{}, err
			}
		}
	}
	state, stateErr := c.readState()
	if stateErr == nil {
		if (state.CodexHomeID != "" && state.CodexHomeID != c.codexHomeID) ||
			(!c.codexHomePrimary && state.CodexHomeID != c.codexHomeID) ||
			(state.CodexHome != "" && state.CodexHome != c.codexHome) {
			return codexRuntimeSnapshot{}, errors.New("Codex app-server handoff belongs to a different Codex home")
		}
		c.generation = state.Generation
		c.generationFloor = max(c.generationFloor, state.GenerationFloor)
		restoredThreads = append(restoredThreads, state.Threads...)
		restoredDetached = append(restoredDetached, state.DetachedThreads...)
		alive := platform.NewProcessController().IsAlive(state.PID)
		if alive && state.ProcessStartIdentity != "" {
			alive = codexProcessBirthMatches(state.PID, state.ProcessStartIdentity)
		}
		ownerAvailable := state.OwnerPID <= 0 || state.OwnerPID == os.Getpid() || !platform.NewProcessController().IsAlive(state.OwnerPID)
		compatible := releaseProcessMatches(ctx, state.ProcessExecutable) && codexRuntimeCompatible(state.Binary, state.Version, state.SchemaHash, binary, version, capabilities.SchemaHash)
		if alive {
			if !ownerAvailable {
				return codexRuntimeSnapshot{}, fmt.Errorf("Codex app-server handoff is still owned by live daemon pid %d", state.OwnerPID)
			}
			if state.PrivateStdio {
				return codexRuntimeSnapshot{}, errors.New("previous Codex stdio app-server is still exiting")
			}
			activeLease := hasActiveCodexLease(state.Leases, state.Generation)
			if err := ctx.Err(); err != nil {
				return codexRuntimeSnapshot{}, err
			}
			activeHandoff := activeLease
			if !activeHandoff && (!compatible || privateProject) {
				// A restarted daemon has no native turn map. Ask the previous
				// listener before retiring its verified process.
				if _, verified := codexHandoffProcessIdentity(state); verified {
					previous, err := c.adopt(ctx, state)
					if err != nil {
						return codexRuntimeSnapshot{}, fmt.Errorf("inspect previous Codex runtime: %w", err)
					}
					activeHandoff, err = codexRuntimeHasLoadedWork(ctx, previous.Client)
					_ = previous.Client.Close()
					if err != nil {
						return codexRuntimeSnapshot{}, err
					}
				}
			}
			if !activeHandoff && (!compatible || privateProject) {
				identity := ""
				if privateProject {
					// Refuse to resume the same rollouts until the old listener has
					// exited. Preserve the state file if replacement startup fails.
					var verified bool
					identity, verified = codexHandoffProcessIdentity(state)
					if !verified {
						return codexRuntimeSnapshot{}, errors.New("cannot verify previous Codex project listener")
					}
				}
				if err := stopPersistedCodexAppServer(state); err != nil {
					return codexRuntimeSnapshot{}, fmt.Errorf("stop previous Codex app-server handoff: %w", err)
				}
				if privateProject {
					if err := waitForCodexProcessExit(ctx, state.PID, identity); err != nil {
						return codexRuntimeSnapshot{}, err
					}
				}
			} else {
				runtime, err := c.adopt(ctx, state)
				if err != nil {
					if ctx.Err() != nil {
						return codexRuntimeSnapshot{}, ctx.Err()
					}
					if activeHandoff {
						return codexRuntimeSnapshot{}, fmt.Errorf("Codex app-server endpoint is unavailable while in use: %w", err)
					}
					if stopErr := stopPersistedCodexAppServer(state); stopErr != nil {
						return codexRuntimeSnapshot{}, fmt.Errorf("stop unavailable persisted Codex app-server: %w", stopErr)
					}
					if removeErr := c.removeState(); removeErr != nil {
						return codexRuntimeSnapshot{}, removeErr
					}
				} else {
					c.runtime, c.binary, c.version, c.schemaHash = runtime, state.Binary, state.Version, state.SchemaHash
					c.setHiddenContextProofLocked(binary, version, capabilities)
					if c.projectCwd != "" {
						if err := c.configureProjectSkills(ctx, runtime.Client); err != nil {
							_ = runtime.Client.Close()
							c.runtime = nil
							return codexRuntimeSnapshot{}, err
						}
					}
					c.restoreReleasedThreads(state.ReleasedThreads, state.PendingTransfers)
					c.restoreManagedThreads(state.Threads)
					c.restoreDetachedThreads(state.DetachedThreads)
					c.restoreDialogueInputsLocked(state)
					c.startEventPumpLocked()
					if c.sm != nil {
						c.sm.leases.Restore(state.Leases)
						if err := c.persistLocked(); err != nil {
							return codexRuntimeSnapshot{}, err
						}
					}
					snapshot := c.snapshotLocked()
					if !compatible || privateProject {
						return snapshot, errCodexRuntimeUpgradeDeferred
					}
					return snapshot, nil
				}
			}
		}
	} else if !os.IsNotExist(stateErr) {
		return codexRuntimeSnapshot{}, fmt.Errorf("read Codex app-server handoff: %w", stateErr)
	} else if disconnected || c.privateProjectSupported(c.runtimeCapabilities) {
		restoredThreads = append(restoredThreads, c.managedThreadSnapshot()...)
	}
	if err := ctx.Err(); err != nil {
		return codexRuntimeSnapshot{}, err
	}
	generation := max(c.generation, c.generationFloor) + 1
	if c.scopedGeneration {
		generation = nextScopedCodexGeneration(max(c.generation, c.generationFloor))
	}
	start := c.start
	if privateProject {
		start = c.startPrivateProject
	}
	runtime, err := start(ctx, binary, version, generation)
	if err != nil {
		return codexRuntimeSnapshot{}, err
	}
	if runtime == nil || runtime.PID <= 0 || runtime.PrivateStdio != privateProject ||
		(privateProject && (runtime.Endpoint != "" || runtime.RemoteURI != "" || runtime.ProcessStartIdentity == "" || runtime.Client == nil)) ||
		(!privateProject && (runtime.Endpoint == "" || runtime.RemoteURI == "")) {
		if runtime != nil && runtime.Stop != nil {
			_ = runtime.Stop()
		}
		return codexRuntimeSnapshot{}, errors.New("Codex app-server starter returned incomplete runtime")
	}
	if c.projectCwd != "" {
		if err := c.configureProjectSkills(ctx, runtime.Client); err != nil {
			if runtime.Stop != nil {
				_ = runtime.Stop()
			}
			return codexRuntimeSnapshot{}, err
		}
	}
	c.runtime = runtime
	c.binary = binary
	c.version = version
	c.schemaHash = capabilities.SchemaHash
	c.generation = generation
	c.dialogueInputs = nil // a replacement process owns none of its predecessor's ACKs
	c.setHiddenContextProofLocked(binary, version, capabilities)
	if stateErr == nil && c.projectCwd != "" {
		c.restoreReleasedThreads(state.ReleasedThreads, state.PendingTransfers)
	} else {
		c.restoreReleasedThreads(nil, nil)
	}
	c.restoreManagedThreads(restoredThreads)
	c.restoreDetachedThreads(restoredDetached)
	c.startEventPumpLocked()
	if c.sm != nil {
		if err := c.persistLocked(); err != nil {
			c.stopEventPumpLocked()
			if runtime.Stop != nil {
				_ = runtime.Stop()
			}
			c.runtime = nil
			return codexRuntimeSnapshot{}, err
		}
	}
	return c.snapshotLocked(), nil
}

func probeCodexAppServer(ctx context.Context, runtime *codexAppServerRuntime) error {
	if runtime != nil && runtime.PrivateStdio && runtime.Client != nil {
		return runtime.Client.Call(ctx, "thread/list", map[string]int{"limit": 1}, nil)
	}
	if runtime == nil || runtime.Endpoint == "" {
		return errors.New("Codex app-server endpoint is empty")
	}
	return probeCodexTerminalEndpoint(ctx, runtime)
}

// Only runs during replacement. Include every loaded thread because a live
// server can be ahead of the local notification stream or a daemon handoff.
func codexRuntimeHasLoadedWork(parent context.Context, client codexRuntimeClient) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	return anyLoadedCodexThread(ctx, client, func(id string) (bool, error) {
		var result struct {
			Thread struct{ Status struct{ Type string } }
		}
		if err := client.Call(ctx, "thread/read", map[string]any{"threadId": id, "includeTurns": false}, &result); err != nil {
			return false, fmt.Errorf("check loaded Codex thread %s: %w", id, err)
		}
		switch result.Thread.Status.Type {
		case "idle", "notLoaded", "systemError":
			return false, nil
		case "active":
			return true, nil
		default:
			return false, fmt.Errorf("unknown Codex thread status %q", result.Thread.Status.Type)
		}
	})
}

func anyLoadedCodexThread(ctx context.Context, client codexRuntimeClient, match func(string) (bool, error)) (bool, error) {
	cursor := ""
	seen := map[string]bool{}
	for {
		var page struct {
			Data       []string
			NextCursor string
		}
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		if err := client.Call(ctx, "thread/loaded/list", params, &page); err != nil {
			return false, fmt.Errorf("check loaded Codex threads: %w", err)
		}
		if page.Data == nil {
			return false, errors.New("Codex returned no loaded thread inventory")
		}
		for _, id := range page.Data {
			matched, err := match(id)
			if err != nil || matched {
				return matched, err
			}
		}
		cursor = page.NextCursor
		if cursor == "" {
			return false, nil
		}
		if seen[cursor] {
			return false, errors.New("cyclic Codex loaded thread inventory")
		}
		seen[cursor] = true
	}
}

func hasActiveCodexLease(snapshot map[string]agentcontrol.Lease, generation uint64) bool {
	registry := agentcontrol.NewLeaseRegistry()
	registry.Restore(snapshot)
	for _, lease := range registry.Active(generation) {
		if lease.Agent == agentcontrol.AgentCodex {
			return true
		}
	}
	return false
}

func codexRuntimeCompatible(binary, version, schemaHash, wantBinary, wantVersion, wantSchemaHash string) bool {
	return binary == wantBinary && version == wantVersion && schemaHash == wantSchemaHash
}

func (c *codexCoordinator) snapshotLocked() codexRuntimeSnapshot {
	return codexRuntimeSnapshot{
		PID: c.runtime.PID, Endpoint: c.runtime.Endpoint, RemoteURI: c.runtime.RemoteURI,
		Binary: c.binary, Version: c.version, SchemaHash: c.schemaHash, Generation: c.generation,
		HiddenContext: c.hiddenContextSupportedLocked(),
	}
}

func (c *codexCoordinator) setHiddenContextProofLocked(binary, version string, capabilities agentcontrol.CodexCapabilities) {
	c.hiddenContextProof = codexRuntimeSnapshot{}
	c.runtimeCapabilities = capabilities
	if c.runtime != nil {
		c.adoptionBinary = captureAdoptionBinary(binary, c.runtime.ProcessExecutable)
	}
	if c.runtime == nil || !capabilities.Managed() || !capabilities.HiddenContext || !capabilities.IdleOnlyContext || capabilities.SchemaHash == "" || capabilities.Version != version ||
		!codexRuntimeCompatible(c.binary, c.version, c.schemaHash, binary, version, capabilities.SchemaHash) {
		return
	}
	c.hiddenContextProof = codexRuntimeSnapshot{PID: c.runtime.PID, Binary: binary, Version: version, SchemaHash: capabilities.SchemaHash, Generation: c.generation, HiddenContext: true, IdleOnlyContext: capabilities.IdleOnlyContext}
}

func (c *codexCoordinator) hiddenContextSupportedLocked() bool {
	proof := c.hiddenContextProof
	return c.runtime != nil && proof.HiddenContext && proof.IdleOnlyContext && proof.PID == c.runtime.PID && proof.Generation == c.generation &&
		codexRuntimeCompatible(proof.Binary, proof.Version, proof.SchemaHash, c.binary, c.version, c.schemaHash)
}

func (c *codexCoordinator) persist() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.persistLocked()
}

func (c *codexCoordinator) persistLocked() error {
	return c.persistOwnerLocked(os.Getpid())
}

func (c *codexCoordinator) persistOwnerLocked(ownerPID int) error {
	if c.runtime == nil || c.sm == nil {
		return nil
	}
	leases := c.sm.leases.Snapshot()
	for id, lease := range leases {
		if lease.Agent != agentcontrol.AgentCodex || lease.Generation != c.generation {
			delete(leases, id)
		}
	}
	threads, detached, released, pending, revision := c.threadStateSnapshot()
	// Account-scoped adoptions must recover through their scoped operation, where
	// source, config and writer proof are verified again. The ordinary terminal
	// handoff has no PocketCtl account identity.
	omitAdopted := func(id string) bool { _, ok := c.adoptedThreads.Load(id); return ok }
	threads = slices.DeleteFunc(threads, omitAdopted)
	detached = slices.DeleteFunc(detached, omitAdopted)
	err := daemon.WriteCodexAppServerStateAt(c.runtimeStatePath(), &daemon.CodexAppServerState{
		GenerationFloor: c.generationFloor, Cwd: c.projectCwd, CodexHomeID: c.codexHomeID, CodexHome: c.codexHome,
		PID: c.runtime.PID, OwnerPID: ownerPID, Endpoint: c.runtime.Endpoint,
		ProcessStartIdentity: c.runtime.ProcessStartIdentity,
		ProcessExecutable:    c.runtime.ProcessExecutable,
		RemoteURI:            c.runtime.RemoteURI, PrivateStdio: c.runtime.PrivateStdio, Binary: c.binary, Version: c.version,
		SchemaHash: c.schemaHash, Generation: c.generation, Leases: leases,
		Dispatch:         c.dialogueHandoffLocked(threads),
		Threads:          threads,
		DetachedThreads:  detached,
		ReleasedThreads:  released,
		PendingTransfers: pending,
		UpdatedAt:        time.Now().UTC(),
	})
	if err == nil {
		c.subscribeMu.Lock()
		c.threadStateSaved = revision
		c.subscribeMu.Unlock()
	}
	return err
}

func (c *codexCoordinator) status() (codexRuntimeSnapshot, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil {
		return codexRuntimeSnapshot{}, false
	}
	return c.snapshotLocked(), true
}

func (c *codexCoordinator) usesNativeThreadSettings() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Team turns use the configuration bound to their collaboration receipt.
	return !c.teamProject && c.runtimeCapabilities.ThreadSettings
}

func (c *codexCoordinator) backendClient() (codexRuntimeClient, uint64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil || c.runtime.Client == nil {
		return nil, 0, false
	}
	return c.runtime.Client, c.generation, true
}

func (c *codexCoordinator) shutdown() error {
	c.mu.Lock()
	handoffWork := c.hasActiveNativeTurn() || c.pendingStarts > 0 || c.pendingInteractionLocked()
	c.shuttingDown = true
	c.stopEventPumpLocked()
	if c.reconnectCancel != nil {
		c.reconnectCancel()
	}
	reconnectDone := c.reconnectDone
	if c.runtime == nil {
		c.mu.Unlock()
		c.waitForBackgroundWork(reconnectDone)
		return nil
	}
	if c.sm != nil && !c.runtime.PrivateStdio {
		if handoffWork || hasActiveCodexLease(c.sm.leases.Snapshot(), c.generation) {
			err := c.persistOwnerLocked(0)
			client := c.runtime.Client
			c.runtime = nil
			c.mu.Unlock()
			c.waitForBackgroundWork(reconnectDone)
			// Release this daemon's native subscriptions while the app-server
			// and the independently connected terminal clients stay alive.
			if client != nil {
				err = errors.Join(err, client.Close())
			}
			return err
		}
	}
	// Keep ownership even when the idle native process is stopped. Recovery
	// must rebuild detached backends so remote clients can resume these threads.
	keepState := c.projectCwd != "" || len(c.managedThreadSnapshot()) > 0
	var err error
	if keepState {
		err = c.persistOwnerLocked(0)
	}
	if c.runtime.Stop != nil {
		err = errors.Join(err, c.runtime.Stop())
	}
	c.runtime = nil
	if !keepState {
		if removeErr := c.removeState(); err == nil {
			err = removeErr
		}
	}
	c.mu.Unlock()
	c.waitForBackgroundWork(reconnectDone)
	return err
}

func (c *codexCoordinator) waitForBackgroundWork(done <-chan struct{}) {
	if done != nil {
		<-done
	}
	c.pumpWG.Wait()
	c.subscriptionWG.Wait()
}

func (c *codexCoordinator) startEventPumpLocked() {
	c.stopEventPumpLocked()
	if c.runtime == nil || c.runtime.Client == nil || c.sm == nil {
		return
	}
	// Subscription state belongs to an app-server connection. A replacement
	// daemon client must resume every managed thread so the server can replay
	// pending server requests and rebuild the projection on that connection.
	c.resetSubscriptionsForNewClient()
	ctx, cancel := context.WithCancel(context.Background())
	c.pumpCancel = cancel
	projector := newCodexProjection(c.generation)
	projector.usageHome = c.codexHome
	c.replaceInteractionsLocked(newCodexInteractions(c.sm, c.generation, c.runtime.Client))
	interactions := c.interactions
	client, generation := c.runtime.Client, c.generation
	c.pumpWG.Add(1)
	go func() {
		defer c.pumpWG.Done()
		c.consumeEventsWithInteractions(ctx, client.Events(), projector, interactions)
	}()
	c.pumpWG.Add(1)
	go func() { defer c.pumpWG.Done(); c.reapThreads(ctx) }()
	// Several large histories can overwhelm the shared app-server at startup.
	recoverySlots := make(chan struct{}, 2)
	for _, threadID := range c.managedThreadSnapshot() {
		if _, strict := c.adoptedThreads.Load(threadID); strict {
			c.adopting.Store(threadID, true)
			c.subscriptionWG.Add(1)
			go func(id string) { defer c.subscriptionWG.Done(); c.sm.recheckCodexAdoption(ctx, id) }(threadID)
			continue
		}
		c.reserveRecoveredThread(threadID)
		if c.beginSubscription(threadID) {
			c.startTerminalThreadSubscription(ctx, client, generation, threadID, projector, recoverySlots)
		}
	}
}

// Persisted threads with current origin proof retain native history ownership
// while their backend and paginated history are being restored asynchronously.
func (c *codexCoordinator) reserveRecoveredThread(threadID string) {
	if c.sm == nil || !c.admissionAllowed(threadID) || c.isCodexObserverOrSubagent(threadID) {
		return
	}
	if !c.sm.EnsureSessionLoaded(threadID) {
		return
	}
	c.sm.mu.Lock()
	defer c.sm.mu.Unlock()
	if ps := c.sm.sessions[threadID]; ps != nil && ps.Agent == adapter.AgentCodex && ps.Source != "observer" {
		ps.ControlMode = protocol.ControlManaged
	}
}

func (c *codexCoordinator) startTerminalThreadSubscription(parent context.Context, client codexRuntimeClient, generation uint64, threadID string, projector *codexProjection, recoverySlots chan struct{}) {
	c.subscriptionWG.Add(1)
	go func() {
		defer c.subscriptionWG.Done()
		select {
		case recoverySlots <- struct{}{}:
			defer func() { <-recoverySlots }()
		case <-parent.Done():
			return
		}
		c.subscribeThread(parent, client, generation, threadID, projector, true)
	}()
}

func (c *codexCoordinator) resetSubscriptionsForNewClient() {
	c.subscribeMu.Lock()
	c.subscribed = make(map[string]struct{})
	c.subscribing = make(map[string]struct{})
	c.subscribeMu.Unlock()
}

func (c *codexCoordinator) stopEventPumpLocked() {
	if c.pumpCancel != nil {
		c.pumpCancel()
		c.pumpCancel = nil
	}
	c.replaceInteractionsLocked(nil)
}

func (c *codexCoordinator) replaceInteractionsLocked(next *codexInteractions) {
	if c.interactions != nil {
		c.interactions.Close()
	}
	c.interactions = next
}

func (c *codexCoordinator) consumeEvents(ctx context.Context, inbound <-chan codexapp.Inbound, projector *codexProjection) {
	c.consumeEventsWithInteractions(ctx, inbound, projector, nil)
}

func (c *codexCoordinator) consumeEventsWithInteractions(ctx context.Context, inbound <-chan codexapp.Inbound, projector *codexProjection, interactions *codexInteractions) {
	// Native ephemeral threads are UI helpers (titles, recaps, etc.), not
	// resumable user sessions. Filter before subscription and interactions too.
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			c.flushPendingUsage(projector, time.Now(), true)
			return
		case now := <-ticker.C:
			c.retryAdmissions(ctx, projector, interactions, now)
			c.flushPendingUsage(projector, now, false)
		case message, ok := <-inbound:
			if !ok {
				c.flushPendingUsage(projector, time.Now(), true)
				if ctx.Err() == nil {
					go c.reconnectClient(projector.generation)
				}
				return
			}
			c.handleAdmissionMessage(ctx, message, projector, interactions, time.Now())
		}
	}
}

func (c *codexCoordinator) reconnectClient(generation uint64) {
	c.mu.Lock()
	if c.runtime == nil || c.generation != generation || c.reconnecting || c.shuttingDown {
		c.mu.Unlock()
		return
	}
	private := c.runtime.PrivateStdio
	reconnectCtx, cancelReconnect := context.WithCancel(context.Background())
	done := make(chan struct{})
	c.reconnecting = true
	c.reconnectCancel = cancelReconnect
	c.reconnectDone = done
	c.mu.Unlock()
	c.adoptedThreads.Range(func(key, _ any) bool {
		id := key.(string)
		c.adopting.Store(id, true)
		c.sm.revokeCodexAdoption(reconnectCtx, c, id, generation)
		return true
	})
	defer func() {
		cancelReconnect()
		c.mu.Lock()
		c.reconnecting = false
		c.reconnectCancel = nil
		c.reconnectDone = nil
		c.mu.Unlock()
		close(done)
	}()
	if private {
		c.reconnectPrivateProject(reconnectCtx, generation)
		return
	}

	delay := 100 * time.Millisecond
	for attempt := 1; attempt <= 5; attempt++ {
		ctx, cancel := context.WithTimeout(reconnectCtx, 5*time.Second)
		state, stateErr := c.readState()
		var runtime *codexAppServerRuntime
		var err error
		if stateErr != nil {
			err = stateErr
		} else if state.Generation != generation {
			err = fmt.Errorf("Codex app-server generation changed from %d to %d", generation, state.Generation)
		} else {
			runtime, err = c.adopt(ctx, state)
		}
		cancel()
		if reconnectCtx.Err() != nil {
			if runtime != nil && runtime.Client != nil {
				_ = runtime.Client.Close()
			}
			return
		}
		if err == nil && runtime != nil && runtime.Client != nil {
			c.mu.Lock()
			if c.runtime == nil || c.generation != generation || c.shuttingDown {
				c.mu.Unlock()
				_ = runtime.Client.Close()
				return
			}
			c.runtime = runtime
			c.restoreDialogueInputsLocked(state)
			c.startEventPumpLocked()
			persistErr := c.persistLocked()
			c.mu.Unlock()
			if persistErr != nil {
				slog.Default().Warn("persist reconnected Codex app-server", "generation", generation, "error", persistErr)
			}
			slog.Default().Info("Codex app-server client reconnected", "generation", generation, "attempt", attempt)
			_ = agentcontrol.RecordCodexReconnect(generation)
			return
		}
		slog.Default().Warn("Codex app-server client reconnect failed", "generation", generation, "attempt", attempt, "error", err)
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-reconnectCtx.Done():
			timer.Stop()
			return
		}
		if delay < 2*time.Second {
			delay *= 2
		}
	}
	c.mu.Lock()
	if c.runtime != nil && c.generation == generation {
		c.runtime.Client = nil
		c.replaceInteractionsLocked(nil)
	}
	c.mu.Unlock()
}

func (c *codexCoordinator) reconnectPrivateProject(parent context.Context, generation uint64) {
	ctx, cancel := context.WithTimeout(parent, 25*time.Second)
	defer cancel()
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		c.mu.Lock()
		if c.generation != generation || c.shuttingDown || ctx.Err() != nil {
			c.mu.Unlock()
			return
		}
		_, err = c.ensureStartedLocked(ctx, c.binary, c.version, c.runtimeCapabilities, true)
		// A failed persist may have consumed a local generation. Track that
		// failed attempt, while a successful concurrent start exits above.
		generation = c.generation
		c.mu.Unlock()
		if err == nil {
			return
		}
		if attempt == 2 {
			break
		}
		timer := time.NewTimer(time.Duration(attempt+1) * 100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	slog.Warn("replace disconnected Codex stdio app-server", "generation", generation, "error", err)
}

func (c *codexCoordinator) interactionBroker() *codexInteractions {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.interactions
}

func (c *codexCoordinator) publishProjected(events []protocol.DaemonEvent) {
	c.publishProjectedAt(events, time.Now())
}

func (c *codexCoordinator) publishProjectedAt(events []protocol.DaemonEvent, received time.Time) {
	for _, event := range events {
		if !c.admissionAllowed(event.SessionID) || (event.Source != "daemon" && event.RootSessionID == "" && event.ParentSessionID == "" && !c.sm.canSyncLocal(event.SessionID, event.Status)) {
			continue
		}
		// Native thread/started labels every thread as a terminal. Only
		// session_created can announce a daemon-owned thread and its grant.
		if event.Type == "session_discovered" && event.Source == "terminal" && c.sm.IsDaemonChild(event.SessionID, 0) {
			continue
		}
		if event.Type == "session_discovered" {
			c.sm.RememberCodexFork(c.codexHomeID, event.SessionID, event.ForkedFromID)
			event.ForkedFromID = c.sm.CodexForkOrigin(adapter.AgentCodex, c.codexHomeID, event.SessionID)
		}
		event.CodexHomeID = c.codexHomeID
		event.CodexHomeLabel = c.codexHomeLabel
		// Codex app-server lifecycle notifications have no timestamp field. Stamp
		// the daemon's receipt time before fan-out so clients can present the
		// actual response end time instead of their local WebSocket arrival time.
		if (event.Type == "session_status" || event.Type == protocol.EventTypeTurnStatus) && event.LastActivityAt == "" && !event.Resync && event.Status != protocol.StatusDisconnected {
			event.LastActivityAt = received.UTC().Format(time.RFC3339Nano)
		}
		if event.Type == protocol.EventTypeTurnStatus || event.Type == "approval_revalidated" || event.Type == "question_revalidated" {
			if broker := c.interactionBroker(); broker != nil {
				broker.observeDecisionTurn(event)
			}
		}
		if event.Type == protocol.EventTypeTurnStatus {
			// Registry sync happens here; emission dedup and forwarding are
			// owned by the daemon's outgoing chokepoint (ObserveTurnStatusEvent).
			c.syncProjectedTurnStatus(event)
		}
		c.decorateTurnLifecycle(&event)
		if event.Type == "session_status" && event.Status != protocol.StatusWaitingApproval && event.Status != protocol.StatusWaitingQuestion {
			if broker := c.interactionBroker(); broker != nil {
				broker.PublishProjectedStatus(event, func() []protocol.DaemonEvent {
					published := make([]protocol.DaemonEvent, 0, 2)
					if discovered, ok := c.applyProjectedEvent(event); ok {
						published = append(published, discovered)
					}
					c.observeTitleEvent(event)
					return append(published, event)
				})
				continue
			}
		}
		if discovered, ok := c.applyProjectedEvent(event); ok {
			c.sm.outputCh <- discovered
		}
		if event.Type == "session_discovered" {
			// The native projection knows only protocol capabilities. Resolve
			// the full daemon policy after registering the discovered session,
			// otherwise a late thread/started revokes queue support on clients.
			event = c.sm.codexSessionMetadata(event)
		}
		if !c.sm.bufferMemoryCodexEvent(event) {
			c.sm.outputCh <- event
		}
		c.observeTitleEvent(event)
	}
}

// syncProjectedTurnStatus mirrors a projected turn_status event into the
// registry. It never drops or rewrites the event — forwarding decisions
// belong to the outgoing chokepoint. A completed turn flushes the pending
// codex title pair (review P1-5).
func (c *codexCoordinator) syncProjectedTurnStatus(event protocol.DaemonEvent) {
	if c.sm == nil || !c.sm.turnEnabled() || event.TurnID == "" {
		return
	}
	key := turn.ActorKey{SessionID: event.SessionID}
	if turn.IsActive(event.TurnStatus) {
		if active, ok := c.sm.turns.Active(key); ok && active.TurnID != event.TurnID {
			return // a different turn owns this actor — stale fact
		}
		if _, ok := c.sm.turns.Active(key); !ok {
			startedAt, err := time.Parse(time.RFC3339Nano, event.LastActivityAt)
			if err != nil {
				startedAt = time.Now()
			}
			c.sm.turns.Reconcile(turn.TurnRecord{
				Actor:        key,
				Agent:        adapter.AgentCodex,
				TurnID:       event.TurnID,
				SourceTurnID: event.SourceTurnID,
				State:        event.TurnStatus,
				Origin:       event.TurnOrigin,
				Confidence:   event.TurnConfidence,
				StartedAt:    startedAt,
			})
		}
	} else if active, ok := c.sm.turns.Active(key); ok && active.TurnID == event.TurnID {
		// Native UI/CLI interruption can bypass PocketCtl's interrupt request.
		// Correlate the confirmed native terminal to this exact turn, then
		// traverse the registry's required intermediate state locally.
		if event.TurnStatus == protocol.TurnStateInterrupted && active.State == protocol.TurnStateRunning {
			if _, err := c.sm.turns.RequestInterrupt(key, "native_interrupt_confirmed"); err != nil {
				return
			}
		}
		if _, err := c.sm.turns.Terminalize(key, event.TurnID, event.TurnStatus, event.TurnReason, event.TurnConfidence); err == nil {
			if event.TurnStatus == protocol.TurnStateCompleted {
				c.flushTitleOnTurnEnd(event.SessionID)
			} else {
				// A dead turn's pending title pair never leaks into a later
				// completed turn.
				c.titleMu.Lock()
				delete(c.titleTurns, event.SessionID)
				c.titleMu.Unlock()
			}
		}
	}
}

func (c *codexCoordinator) decorateTurnLifecycle(event *protocol.DaemonEvent) {
	if c.sm == nil || event.Type != "session_status" || event.SessionID == "" {
		return
	}
	active := event.Status == protocol.StatusRunning || event.Status == protocol.StatusBusy || event.Status == protocol.StatusRetry ||
		event.Status == protocol.StatusWaitingApproval || event.Status == protocol.StatusWaitingQuestion
	c.sm.mu.Lock()
	defer c.sm.mu.Unlock()
	ps := c.sm.sessions[event.SessionID]
	if ps == nil {
		return
	}
	if active {
		if ps.TurnStartedAt.IsZero() {
			ps.TurnStartedAt, _ = time.Parse(time.RFC3339Nano, event.LastActivityAt)
			if ps.TurnStartedAt.IsZero() {
				ps.TurnStartedAt = time.Now()
			}
		}
		event.TurnStartedAt = ps.TurnStartedAt.UTC().Format(time.RFC3339Nano)
	} else {
		ps.TurnStartedAt = time.Time{}
	}
}

func (c *codexCoordinator) observeTitleEvent(event protocol.DaemonEvent) {
	if c.sm == nil || event.SessionID == "" || (event.Type != "user_text" && event.Type != "agent_text") {
		return
	}
	c.titleMu.Lock()
	if c.titleTurns == nil {
		c.titleTurns = make(map[string]codexTitleTurn)
	}
	titleTurn := c.titleTurns[event.SessionID]
	if event.Type == "user_text" {
		titleTurn = codexTitleTurn{user: strings.TrimSpace(event.Snapshot)}
		if titleTurn.user == "" {
			titleTurn.user = strings.TrimSpace(event.Text)
		}
		c.titleTurns[event.SessionID] = titleTurn
		c.titleMu.Unlock()
		return
	}
	titleTurn.assistant = strings.TrimSpace(event.Snapshot)
	if titleTurn.assistant == "" {
		titleTurn.assistant = strings.TrimSpace(event.Text)
	}
	// A final text is sufficient to label the task, independently of whether
	// its turn subsequently completes or is interrupted. Generation is queued.
	c.titleTurns[event.SessionID] = titleTurn
	c.titleMu.Unlock()
	if (event.Final || !event.Streaming) && titleTurn.user != "" && titleTurn.assistant != "" {
		c.sm.GenerateTitle(event.SessionID, titleTurn.user, titleTurn.assistant)
	}
}

// flushTitleOnTurnEnd generates the pending title after a turn reached a
// terminal state. Only completed turns flush — interrupted/failed/abandoned
// turns never count as success (plan stage 2).
func (c *codexCoordinator) flushTitleOnTurnEnd(sessionID string) {
	if c.sm == nil {
		return
	}
	c.titleMu.Lock()
	titleTurn, ok := c.titleTurns[sessionID]
	if !ok || titleTurn.user == "" || titleTurn.assistant == "" {
		c.titleMu.Unlock()
		return
	}
	delete(c.titleTurns, sessionID)
	c.titleMu.Unlock()
	c.sm.GenerateTitle(sessionID, titleTurn.user, titleTurn.assistant)
}

func (c *codexCoordinator) projectLive(projector *codexProjection, message codexapp.Inbound) {
	c.projectLiveAt(projector, message, time.Now())
}

func (c *codexCoordinator) projectLiveAt(projector *codexProjection, message codexapp.Inbound, received time.Time) {
	id, _ := codexAdmissionIdentity(message)
	if !c.admissionGenerationCurrent(projector.generation) || !c.admissionAllowed(id) {
		return
	}
	if message.Method == "thread/settings/updated" && !c.usesNativeThreadSettings() {
		return
	}
	if message.Method == "account/rateLimits/updated" || message.Method == "account/updated" {
		c.invalidateQuota(message.Method == "account/updated")
		return
	}
	// Read the terminal inventory before taking the projection lock.
	var dialogueProof *protocol.MemorySourceProvenance
	var dialogueAt time.Time
	if message.Method == "turn/completed" {
		dialogueProof, dialogueAt = c.completedDialogueReceiptAt(projector.generation, id, message.Params, false, received)
		if !c.admissionGenerationCurrent(projector.generation) || !c.admissionAllowed(id) {
			return
		}
	}
	// Wait for the submit ACK before serializing projection for other threads.
	if message.Method == "item/completed" {
		c.waitTUIRequest(projector.generation, id)
	}
	// A cold rollout can be large. Resolve usage before serializing the live
	// and historical publishers so another thread can keep hydrating.
	isUsage := message.Method == "thread/tokenUsage/updated"
	var events []protocol.DaemonEvent
	if isUsage {
		events = projector.Project(message)
		if !c.admissionGenerationCurrent(projector.generation) {
			return
		}
	}
	c.projectionMu.Lock()
	defer c.projectionMu.Unlock()
	c.observeTurnNotification(message)
	if id != "" {
		c.subscribeMu.Lock()
		delete(c.idleThreads, id)
		c.subscribeMu.Unlock()
	}
	if threadID, status, ok := codexThreadStatusNotification(message); ok {
		c.reconcileActiveTurnStatus(threadID, status)
	}
	if !isUsage {
		// A live delta usually emits one event. The synchronous publisher
		// forwards values, so this call can supply its own backing array.
		var delta [1]protocol.DaemonEvent
		events = projector.project(message, false, delta[:0])
	} else if len(events) == 1 && c.queueUsage(projector, events[0], received) {
		return
	}
	for i := range events {
		e := &events[i]
		if e.Type == "user_text" && message.Method == "item/completed" {
			e.LocalSubmitID = adapter.CodexTUISubmitID(c.codexHome, e.SessionID, e.Text, received)
			c.attachTUIInput(projector.generation, message.Params, e)
		}
	}
	if dialogueProof != nil {
		events = attachCodexDialogueTerminal(events, projector, message.Params, dialogueProof, dialogueAt)
	}

	if threadID, status, ok := codexThreadStatusNotification(message); ok && status == "notLoaded" && c.threadDetached(threadID) {
		for i := range events {
			if events[i].Type == "session_status" {
				events[i].Status = c.detachedSessionStatus(threadID)
				events[i].Resync = true
			}
		}
	}
	c.computerUse.observe(projector.generation, events, received)
	c.publishProjectedAt(events, received)
	if message.Method == "item/completed" && message.ID == nil && c.sm != nil && c.sm.CodexFiles.Enabled() {
		projector.observeFileItem(message.Params, received, c.sm.CodexFiles.Submit)
	}
	if threadID := codexTurnStartedThreadID(message); threadID != "" && !c.usesNativeThreadSettings() {
		c.refreshManagedThreadModelAsync(threadID)
	}
}

// codexTurnStartedThreadID identifies the lifecycle point at which the Codex
// app-server has committed the GUI's currently selected model to a new turn.
func codexTurnStartedThreadID(message codexapp.Inbound) string {
	if message.Method != "turn/started" {
		return ""
	}
	var params struct {
		ThreadID string `json:"threadId"`
	}
	if json.Unmarshal(message.Params, &params) != nil {
		return ""
	}
	return strings.TrimSpace(params.ThreadID)
}

// refreshManagedThreadModelAsync reads the current model from the same
// thread/resume result already used for managed-session hydration. App-server
// versions without thread/settings/updated use turn start as
// the first authoritative point after a GUI selection takes effect.
func (c *codexCoordinator) refreshManagedThreadModelAsync(threadID string) {
	client, generation, ok := c.backendClient()
	if !ok || threadID == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var resumed struct{ codexNativeConfigFields }
		lock := c.threadOperationLock(threadID)
		lock.Lock()
		defer lock.Unlock()
		if c.threadDetached(threadID) {
			return
		}
		if err := client.Call(ctx, "thread/resume", map[string]any{"threadId": threadID, "excludeTurns": true}, &resumed); err != nil {
			slog.Default().Debug("Codex model refresh failed", "thread", threadID, "generation", generation, "error", err)
			return
		}
		c.sm.rememberNativeCodexConfig(threadID, resumed.codexNativeConfigFields)
		model := strings.TrimSpace(resumed.Model)
		current, exists := c.sm.GetSessionModel(threadID)
		if !exists || model == "" || model == current {
			return
		}
		if current == "" {
			// Initial discovery is metadata, not a user-visible model switch.
			c.sm.SetSessionModel(threadID, model)
			c.sm.outputCh <- c.sm.codexSessionMetadata(protocol.DaemonEvent{Type: "session_meta", SessionID: threadID, Model: model})
			return
		}
		// The daemon's central outgoing classifier commits this new model and
		// keeps it durable before Relay fans it out to Web/iOS.
		c.sm.outputCh <- protocol.DaemonEvent{Type: "session_model_changed", SessionID: threadID, Model: model}
	}()
}

// Model refreshes use the same session_meta contract as explicit metadata reads.
// Web/iOS replace their capability snapshot on this event, so a model-only
// update would revoke the managed composer until the next metadata read.
func (sm *SessionManager) codexSessionMetadata(event protocol.DaemonEvent) protocol.DaemonEvent {
	event.ControlMode = sm.SessionControlMode(event.SessionID)
	sm.AttachExecutionSnapshot(&event)
	event.Capabilities = sm.SessionCapabilities(event.SessionID)
	if permission, mutable, modes, ok := sm.GetPermissionMeta(event.SessionID); ok {
		event.Permission, event.PermissionMutable, event.PermissionMutableModes = permission, mutable, modes
	}
	if homeID, homeLabel, ok := sm.GetSessionCodexHome(event.SessionID); ok {
		event.CodexHomeID, event.CodexHomeLabel = homeID, homeLabel
	}
	return event
}

func (c *codexCoordinator) projectHistorical(projector *codexProjection, message codexapp.Inbound) {
	c.projectHistoryRecord(projector, message, "")
}

func (c *codexCoordinator) projectHistoryRecord(projector *codexProjection, message codexapp.Inbound, completedPart string) {
	id, _ := codexAdmissionIdentity(message)
	if !c.admissionGenerationCurrent(projector.generation) || !c.admissionAllowed(id) {
		return
	}
	if message.Method == "item/completed" || message.Method == "turn/completed" {
		c.waitTUIRequest(projector.generation, id)
	}
	var proof *protocol.MemorySourceProvenance
	var at time.Time
	if message.Method == "turn/completed" {
		proof, at = c.completedDialogueReceiptAt(projector.generation, id, message.Params, true, time.Now())
		if !c.admissionGenerationCurrent(projector.generation) || !c.admissionAllowed(id) {
			return
		}
	}
	c.projectionMu.Lock()
	events := projector.ProjectHistorical(message)
	for i := range events {
		bindHistoryCompletion(&events[i], completedPart)
	}
	if message.Method == "item/completed" {
		for i := range events {
			if events[i].Type == "user_text" {
				c.attachTUIInput(projector.generation, message.Params, &events[i])
			}
		}
	}
	if proof != nil {
		events = attachCodexDialogueTerminal(events, projector, message.Params, proof, at)
	}
	c.publishProjected(events)
	c.projectionMu.Unlock()
}

func (c *codexCoordinator) maybeSubscribeTerminalThread(parent context.Context, message codexapp.Inbound, projector *codexProjection) {
	if message.Method != "thread/status/changed" {
		return
	}
	client, generation, ok := c.backendClient()
	if !ok {
		return
	}
	var params struct {
		ThreadID string `json:"threadId"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" {
		return
	}
	if _, strict := c.adoptedThreads.Load(params.ThreadID); strict {
		return
	}
	if !c.admissionAllowed(params.ThreadID) {
		return
	}
	if c.rejectCodexObserverOrSubagent(params.ThreadID) {
		return
	}
	c.sm.mu.RLock()
	ps := c.sm.sessions[params.ThreadID]
	alreadyOwned := ps != nil && ps.Source == "daemon" && ps.Backend != nil
	c.sm.mu.RUnlock()
	detached := c.threadDetached(params.ThreadID)
	if detached {
		_, status, valid := codexThreadStatusNotification(message)
		if !valid || status != "active" {
			return
		}
	}
	if (alreadyOwned && !detached) || !c.beginSubscription(params.ThreadID) {
		return
	}
	c.subscriptionWG.Add(1)
	go func() {
		defer c.subscriptionWG.Done()
		c.subscribeTerminalThread(parent, client, generation, params.ThreadID, projector)
	}()
}

func (c *codexCoordinator) beginSubscription(threadID string) bool {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	if _, fenced := c.transferFences.Load(threadID); fenced || c.releasedThreads[threadID] {
		return false
	}
	if _, ok := c.subscribed[threadID]; ok {
		return false
	}
	if _, ok := c.subscribing[threadID]; ok {
		return false
	}
	c.subscribing[threadID] = struct{}{}
	return true
}

func (c *codexCoordinator) finishSubscription(threadID string, success bool, client codexRuntimeClient, generation uint64) {
	// A reconnect keeps the runtime generation but replaces the connection.
	// Validate both while holding the same lock as startEventPumpLocked, so a
	// retired task cannot mark new work complete or erase its in-flight marker.
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil || c.runtime.Client != client || c.generation != generation {
		return
	}
	c.subscribeMu.Lock()
	delete(c.subscribing, threadID)
	if success {
		c.subscribed[threadID] = struct{}{}
		c.managedThreads[threadID] = struct{}{}
		delete(c.detachedThreads, threadID)
		c.threadStateVersion++
	}
	c.subscribeMu.Unlock()
	if success && c.sm != nil {
		if err := c.persistLocked(); err != nil {
			slog.Default().Warn("persist Codex managed thread registry", "thread", threadID, "error", err)
		}
	}
}

func (c *codexCoordinator) markSubscribed(threadID string) {
	if threadID == "" {
		return
	}
	c.subscribeMu.Lock()
	delete(c.subscribing, threadID)
	c.subscribed[threadID] = struct{}{}
	c.managedThreads[threadID] = struct{}{}
	delete(c.detachedThreads, threadID)
	c.threadStateVersion++
	c.subscribeMu.Unlock()
	if c.sm != nil {
		if err := c.persist(); err != nil {
			slog.Default().Warn("persist Codex managed thread registry", "thread", threadID, "error", err)
		}
	}
}

func (c *codexCoordinator) restoreManagedThreads(threadIDs []string) {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	c.subscribed = make(map[string]struct{})
	c.subscribing = make(map[string]struct{})
	c.managedThreads = make(map[string]struct{}, len(threadIDs))
	for _, threadID := range threadIDs {
		if threadID != "" && !c.isCodexObserverOrSubagent(threadID) {
			c.managedThreads[threadID] = struct{}{}
		}
	}
}

// Native subscriptions and registry recovery must respect the rollout's
// original owner. Desktop threads are observed and subagents use their parent.
func (c *codexCoordinator) isCodexObserverOrSubagent(threadID string) bool {
	if threadID == "" {
		return false
	}
	if c.sm != nil {
		c.sm.mu.RLock()
		state := c.sm.sessions[threadID]
		observer := state != nil && state.Agent == adapter.AgentCodexDesktop && state.Source == "observer"
		c.sm.mu.RUnlock()
		if observer {
			return true
		}
	}
	meta, ok := codexThreadMetadata(threadID)
	return ok && (meta.ThreadSource == "subagent" || adapter.ClassifyCodexOrigin(meta).AgentType == adapter.AgentCodexDesktop)
}

func (c *codexCoordinator) rejectCodexObserverOrSubagent(threadID string) bool {
	if !c.isCodexObserverOrSubagent(threadID) {
		return false
	}
	c.subscribeMu.Lock()
	_, persisted := c.managedThreads[threadID]
	delete(c.managedThreads, threadID)
	delete(c.subscribed, threadID)
	delete(c.subscribing, threadID)
	delete(c.detachedThreads, threadID)
	delete(c.idleThreads, threadID)
	if persisted {
		c.threadStateVersion++
	}
	c.subscribeMu.Unlock()
	if persisted && c.sm != nil {
		if err := c.persist(); err != nil {
			slog.Default().Warn("remove non-user Codex thread from managed registry", "thread", threadID, "error", err)
		}
	}
	return true
}

func (c *codexCoordinator) managedThreadSnapshot() []string {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	threadIDs := make([]string, 0, len(c.managedThreads))
	for threadID := range c.managedThreads {
		threadIDs = append(threadIDs, threadID)
	}
	sort.Strings(threadIDs)
	return threadIDs
}

func (c *codexCoordinator) subscribeTerminalThread(parent context.Context, client codexRuntimeClient, generation uint64, threadID string, projector *codexProjection) {
	c.subscribeThread(parent, client, generation, threadID, projector, false)
}

func (c *codexCoordinator) subscribeThread(parent context.Context, client codexRuntimeClient, generation uint64, threadID string, projector *codexProjection, readOnly bool) {
	lock := c.threadOperationLock(threadID)
	lock.Lock()
	defer lock.Unlock()
	readOnly = readOnly && c.threadDetached(threadID)
	current := func() bool {
		if parent.Err() != nil || !c.admissionGenerationCurrent(generation) {
			return false
		}
		active, gen, ok := c.backendClient()
		return ok && gen == generation && active == client
	}
	if !current() {
		return
	}
	if !c.admissionAllowed(threadID) {
		c.finishSubscription(threadID, false, client, generation)
		return
	}
	if c.rejectCodexObserverOrSubagent(threadID) {
		return
	}
	c.sm.EnsureSessionLoaded(threadID)
	restoredActivityAt, hasRestoredActivity := c.sm.SessionActivityAt(threadID)
	ctx, cancel := context.WithTimeout(parent, 45*time.Second)
	defer cancel()
	var resumed struct {
		Thread json.RawMessage `json:"thread"`
		codexNativeConfigFields
		Cwd string `json:"cwd"`
	}
	statusRevision := projector.ThreadStatusRevision(threadID)
	_, turnRevision := c.turnSnapshot(threadID)
	method := "thread/resume"
	params, restoredPermission := c.teamResumeParams(threadID)
	params["excludeTurns"] = true
	if readOnly {
		method = "thread/read"
		params = map[string]any{"threadId": threadID}
	}
	err := client.Call(ctx, method, params, &resumed)
	if err == nil && readOnly {
		var thread struct {
			Status codexThreadStatus `json:"status"`
		}
		if json.Unmarshal(resumed.Thread, &thread) == nil && thread.Status.Type == "active" {
			readOnly = false
			err = client.Call(ctx, "thread/resume", map[string]any{"threadId": threadID, "excludeTurns": true}, &resumed)
		}
	}
	if err == nil && !readOnly {
		c.sm.rememberTeamCodexResume(threadID, resumed.codexNativeConfigFields, restoredPermission)
	}
	if !current() {
		return
	}
	if c.rejectCodexObserverOrSubagent(threadID) {
		return
	}
	c.projectionMu.Lock()
	if err == nil && len(resumed.Thread) > 0 {
		overrideStatus := ""
		if readOnly {
			overrideStatus = "idle"
		}
		liveTurn, currentTurnRevision := c.turnSnapshot(threadID)
		if currentTurnRevision != turnRevision {
			overrideStatus = "idle"
			if liveTurn != "" {
				overrideStatus = "active"
			}
		}
		events, _ := projector.ProjectResumedThread(resumed.Thread, threadID, statusRevision, overrideStatus)
		if readOnly {
			for i := range events {
				if events[i].Status != "" {
					events[i].Status = c.detachedSessionStatus(threadID)
				}
			}
		}
		if hasRestoredActivity && !restoredActivityAt.IsZero() {
			for i := range events {
				if events[i].Type == "session_discovered" && events[i].LastActivityAt == "" {
					events[i].LastActivityAt = restoredActivityAt.UTC().Format(time.RFC3339Nano)
				}
			}
		}
		c.publishProjected(events)
	}
	c.projectionMu.Unlock()
	if err != nil {
		c.finishSubscription(threadID, false, client, generation)
		slog.Default().Warn("Codex terminal thread subscription failed", "thread", threadID, "generation", generation, "error", err)
		return
	}
	historicalActiveTurn := ""
	cursor := ""
	visitedCursors := map[string]struct{}{"": {}}
	hydrationComplete := false
	for {
		if c.rejectCodexObserverOrSubagent(threadID) {
			return
		}
		var page struct {
			Data       []json.RawMessage `json:"data"`
			NextCursor string            `json:"nextCursor"`
		}
		params := map[string]any{
			"threadId": threadID, "itemsView": "full", "sortDirection": "asc", "limit": 8,
		}
		if cursor != "" {
			params["cursor"] = cursor
		}
		// Each page gets its own deadline. Time spent replaying earlier pages
		// to Relay must not use up the deadline for reading the next one.
		pageCtx, cancelPage := context.WithTimeout(parent, 45*time.Second)
		err := client.Call(pageCtx, "thread/turns/list", params, &page)
		cancelPage()
		if err != nil {
			slog.Default().Warn("Codex terminal thread hydration failed", "thread", threadID, "generation", generation, "error", err)
			break
		}
		if !current() {
			return
		}
		historicalActiveTurn = c.hydrateTurns(threadID, page.Data, historicalActiveTurn, projector)
		if page.NextCursor == "" {
			hydrationComplete = true
			break
		}
		if _, visited := visitedCursors[page.NextCursor]; visited {
			slog.Default().Warn("Codex terminal thread hydration returned cursor cycle", "thread", threadID, "generation", generation)
			break
		}
		visitedCursors[page.NextCursor] = struct{}{}
		cursor = page.NextCursor
	}
	if !current() {
		return
	}
	c.projectionMu.Lock()
	if c.reconcileHydratedActiveTurn(threadID, projector.CurrentThreadStatus(threadID), historicalActiveTurn, turnRevision, hydrationComplete) {
		c.publishProjected([]protocol.DaemonEvent{{
			Type: "session_status", SessionID: threadID, Status: protocol.StatusIdle, Resync: true,
		}})
	}
	c.projectionMu.Unlock()
	// A reconnect can replace the daemon client while an old resume/hydration
	// call is still completing. Never attach a backend that writes through the
	// stale connection or mutate the new connection's subscription bookkeeping.
	if c.rejectCodexObserverOrSubagent(threadID) {
		return
	}
	daemonOwned := c.durableDaemonProjectThread(threadID)
	c.mu.Lock()
	if c.runtime == nil || c.generation != generation || c.runtime.Client != client {
		c.mu.Unlock()
		return
	}
	backend := newCodexAppServerBackend(c.sm, c, client, generation)
	c.sm.mu.Lock()
	if c.sm.retiredCollaborationSessionLocked(threadID, adapter.AgentCodex, "") {
		c.sm.mu.Unlock()
		c.mu.Unlock()
		c.finishSubscription(threadID, false, client, generation)
		return
	}
	if ps := c.sm.sessions[threadID]; ps != nil {
		ps.Backend = backend
		if PilotEnabled() && !readOnly && ps.Source == "terminal" {
			ps.CodexNativePermission = adoptedNativePermission(resumed.codexNativeConfigFields)
		}
		ps.Agent = adapter.AgentCodex
		if ps.Source != "daemon" {
			ps.Source = "terminal"
			if daemonOwned && normalizeCwd(ps.Cwd) == normalizeCwd(c.projectCwd) {
				ps.Source = "daemon"
			}
		}
		ps.ControlMode = protocol.ControlManaged
		if resumed.Model != "" {
			ps.Model = resumed.Model
			if resumed.ReasoningEffort != nil {
				ps.Effort = *resumed.ReasoningEffort
			}
		}
		if ps.Cwd == "" && resumed.Cwd != "" {
			ps.Cwd = resumed.Cwd
			c.registerProjectedCwdLocked(threadID, "", resumed.Cwd)
		}
	}
	c.sm.mu.Unlock()
	c.mu.Unlock()
	if resumed.Model != "" {
		meta := protocol.DaemonEvent{Type: "session_meta", SessionID: threadID, Model: resumed.Model, Resync: true}
		if resumed.ReasoningEffort != nil {
			meta.Effort = *resumed.ReasoningEffort
		}
		c.sm.outputCh <- c.sm.codexSessionMetadata(meta)
	}
	if readOnly {
		c.finishSubscription(threadID, false, client, generation)
	} else {
		c.finishSubscription(threadID, true, client, generation)
	}
}

// A persisted managed registry also includes terminal-created threads. Recover
// daemon ownership only when immutable rollout creation metadata independently
// proves the exact PocketCtl thread, HOME, and project. A successful resume or
// a matching workspace alone never transfers ownership of foreign history.
func (c *codexCoordinator) durableDaemonProjectThread(threadID string) bool {
	if threadID == "" || c.projectCwd == "" {
		return false
	}
	c.subscribeMu.Lock()
	_, registered := c.managedThreads[threadID]
	c.subscribeMu.Unlock()
	if !registered {
		return false
	}
	path, err := adapter.ResolveJSONLPathFor(adapter.AgentCodex, threadID, "")
	if err != nil {
		return false
	}
	profile, ok := adapter.CodexHomeProfileForPath(path)
	home := c.codexHome
	if home == "" {
		home = adapter.CodexHome()
	}
	if !ok || home == "" || normalizeCwd(profile.Home) != normalizeCwd(home) {
		return false
	}
	meta, ok := adapter.ReadCodexRolloutMetadata(path)
	return ok && meta.ID == threadID && meta.Originator == "pocketctl" && !meta.IsSubagent && meta.ThreadSource != "subagent" &&
		normalizeCwd(meta.Cwd) == normalizeCwd(c.projectCwd)
}

func (c *codexCoordinator) hydrateTurns(threadID string, turns []json.RawMessage, activeTurn string, projector *codexProjection) string {
	for _, rawTurn := range turns {
		var turn struct {
			Error  json.RawMessage   `json:"error"`
			ID     string            `json:"id"`
			Status string            `json:"status"`
			Items  []json.RawMessage `json:"items"`
		}
		if json.Unmarshal(rawTurn, &turn) != nil || turn.ID == "" {
			continue
		}
		if turn.Status == "inProgress" {
			activeTurn = turn.ID
			params, _ := json.Marshal(map[string]any{"threadId": threadID, "turn": json.RawMessage(rawTurn)})
			n := codexapp.Inbound{Method: "turn/started", Params: params}
			c.projectHistorical(projector, n)
		}
		completedPart := completedHistoryPart(turn.Status, turn.Error, turn.Items)
		for _, item := range turn.Items {
			params, _ := json.Marshal(map[string]any{"threadId": threadID, "turnId": turn.ID, "completedAtMs": 0, "item": json.RawMessage(item)})
			c.projectHistoryRecord(projector, codexapp.Inbound{Method: "item/completed", Params: params}, completedPart)
		}
		if turn.Status != "inProgress" {
			activeTurn = ""
			params, _ := json.Marshal(map[string]any{"threadId": threadID, "turn": json.RawMessage(rawTurn)})
			n := codexapp.Inbound{Method: "turn/completed", Params: params}
			c.projectHistorical(projector, n)
		}
	}
	return activeTurn
}

func (c *codexCoordinator) observeTurnNotification(message codexapp.Inbound) {
	if message.Method != "turn/started" && message.Method != "turn/completed" {
		return
	}
	var params struct {
		ThreadID string `json:"threadId"`
		Turn     struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" || params.Turn.ID == "" {
		return
	}
	if message.Method == "turn/started" {
		c.turnMu.Lock()
		c.activeTurn[params.ThreadID] = params.Turn.ID
		c.turnRevision[params.ThreadID]++
		c.turnMu.Unlock()
		return
	}
	c.turnMu.Lock()
	if c.activeTurn[params.ThreadID] == params.Turn.ID {
		delete(c.activeTurn, params.ThreadID)
	}
	c.turnRevision[params.ThreadID]++
	c.turnMu.Unlock()
}

func codexThreadStatusNotification(message codexapp.Inbound) (string, string, bool) {
	if message.Method != "thread/status/changed" {
		return "", "", false
	}
	var params struct {
		ThreadID string            `json:"threadId"`
		Status   codexThreadStatus `json:"status"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" || params.Status.Type == "" {
		return "", "", false
	}
	return params.ThreadID, params.Status.Type, true
}

func (c *codexCoordinator) reconcileActiveTurnStatus(threadID, status string) {
	if status != "active" {
		c.setActiveTurn(threadID, "")
	}
}

func (c *codexCoordinator) reconcileHydratedActiveTurn(threadID, status, historicalTurn string, baseline uint64, hydrationComplete bool) bool {
	_, revision := c.turnSnapshot(threadID)
	if revision != baseline {
		return false
	}
	if status != "active" {
		c.setActiveTurn(threadID, "")
		return false
	}
	if hydrationComplete {
		c.setActiveTurn(threadID, historicalTurn)
		// A native active status can arrive during thread/resume even though the
		// authoritative paginated history contains no in-progress turn. Publish
		// the missing terminal convergence so Relay and clients do not retain a
		// stale busy state after daemon restart.
		return historicalTurn == ""
	}
	return false
}

func (c *codexCoordinator) turnSnapshot(threadID string) (string, uint64) {
	c.turnMu.RLock()
	defer c.turnMu.RUnlock()
	return c.activeTurn[threadID], c.turnRevision[threadID]
}

func (c *codexCoordinator) setActiveTurn(threadID, turnID string) {
	c.turnMu.Lock()
	if turnID == "" {
		delete(c.activeTurn, threadID)
	} else {
		c.activeTurn[threadID] = turnID
	}
	c.turnMu.Unlock()
}

func (c *codexCoordinator) currentTurn(threadID string) string {
	c.turnMu.RLock()
	defer c.turnMu.RUnlock()
	return c.activeTurn[threadID]
}

func (c *codexCoordinator) hasActiveNativeTurn() bool {
	c.turnMu.RLock()
	defer c.turnMu.RUnlock()
	return len(c.activeTurn) != 0
}

func waitForCodexProcessExit(parent context.Context, pid int, identity string) error {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for codexProcessBirthMatches(pid, identity) {
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for previous Codex project listener: %w", ctx.Err())
		case <-ticker.C:
		}
	}
	return nil
}

// applyProjectedEvent mirrors native Codex state into the SessionManager. It
// returns a synthetic discovery when a late item/status notification arrives
// before thread/started, which is normal when a daemon joins an active TUI.
func (c *codexCoordinator) applyProjectedEvent(event protocol.DaemonEvent) (protocol.DaemonEvent, bool) {
	if c.sm == nil || event.SessionID == "" {
		return protocol.DaemonEvent{}, false
	}
	if !c.admissionAllowed(event.SessionID) {
		return protocol.DaemonEvent{}, false
	}
	now := time.Now()
	activityAt := now
	if event.LastActivityAt != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, event.LastActivityAt); err == nil {
			activityAt = parsed
		}
	} else if event.Resync || event.Status == protocol.StatusDisconnected {
		activityAt = time.Time{}
	}
	c.sm.mu.Lock()
	defer c.sm.mu.Unlock()
	if c.sm.retiredCollaborationSessionLocked(event.SessionID, adapter.AgentCodex, "") {
		return protocol.DaemonEvent{}, false
	}
	ps, exists := c.sm.sessions[event.SessionID]
	if event.Type == "session_discovered" {
		if !exists {
			ps = &ProcessState{
				SessionID: event.SessionID, Status: event.Status, StartedAt: now, LastActivityAt: activityAt,
				Cwd: event.Cwd, Agent: adapter.AgentCodex, Source: event.Source,
				ControlMode: protocol.ControlManaged,
				CodexHomeID: c.codexHomeID, CodexHomeLabel: c.codexHomeLabel,
			}
			c.sm.sessions[event.SessionID] = ps
			c.registerProjectedCwdLocked(event.SessionID, "", event.Cwd)
		} else {
			ps.CodexHomeID = c.codexHomeID
			ps.CodexHomeLabel = c.codexHomeLabel
			if event.Cwd != "" {
				oldCwd := ps.Cwd
				ps.Cwd = event.Cwd
				c.registerProjectedCwdLocked(event.SessionID, oldCwd, event.Cwd)
			}
			if event.Status != "" {
				ps.Status = event.Status
			}
			if !activityAt.IsZero() && activityAt.After(ps.LastActivityAt) {
				ps.LastActivityAt = activityAt
			}
		}
		return protocol.DaemonEvent{}, false
	}
	if !exists {
		ps = &ProcessState{
			SessionID: event.SessionID, Status: protocol.StatusIdle, StartedAt: now, LastActivityAt: activityAt,
			Agent: adapter.AgentCodex, Source: "terminal", ControlMode: protocol.ControlManaged,
			CodexHomeID: c.codexHomeID, CodexHomeLabel: c.codexHomeLabel,
		}
		c.sm.sessions[event.SessionID] = ps
		discovered := protocol.DaemonEvent{
			Type: "session_discovered", SessionID: event.SessionID, Status: ps.Status, ForkedFromID: c.sm.CodexForkOrigin(ps.Agent, c.codexHomeID, event.SessionID),
			Agent: adapter.AgentCodex, Source: ps.Source, ControlMode: ps.ControlMode,
			Capabilities: c.sm.sessionCapabilitiesLocked(ps),
			CodexHomeID:  c.codexHomeID, CodexHomeLabel: c.codexHomeLabel,
		}
		if event.Type == "session_status" && event.Status != "" {
			ps.Status = event.Status
		}
		return discovered, true
	}
	if event.Type == "session_status" && event.Status != "" {
		ps.Status = event.Status
	}
	if !activityAt.IsZero() && activityAt.After(ps.LastActivityAt) {
		ps.LastActivityAt = activityAt
	}
	return protocol.DaemonEvent{}, false
}

func (c *codexCoordinator) registerProjectedCwdLocked(sessionID, oldCwd, newCwd string) {
	if oldCwd != "" && normalizeCwd(oldCwd) != normalizeCwd(newCwd) {
		oldKey := normalizeCwd(oldCwd)
		if set := c.sm.cwdSessions[oldKey]; set != nil {
			delete(set, sessionID)
			if len(set) == 0 {
				delete(c.sm.cwdSessions, oldKey)
			}
		}
	}
	if newCwd == "" {
		return
	}
	key := normalizeCwd(newCwd)
	set := c.sm.cwdSessions[key]
	if set == nil {
		set = make(map[string]struct{})
		c.sm.cwdSessions[key] = set
	}
	set[sessionID] = struct{}{}
}

func runtimeProtocolError(err error) error {
	return &agentcontrol.ProtocolError{Code: agentcontrol.ErrRuntimeUnavailable, Message: fmt.Sprintf("%v", err)}
}

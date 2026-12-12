package session

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// A single additional project slot per canonical workspace and account bounds
// the cost of recovery, including concurrent requests from different devices.
// It is registered in the normal project pool for shutdown, upgrades and
// handoff, but never selected by ordinary new threads.
const cuRecoverySuffix = ".cu"

var errCURecovery = errors.New("computer use recovery unavailable. Recheck the original managed session")

type cuRecoveryKey struct{}
type cuRecovery struct {
	sourceID string
	backend  *CodexAppServerBackend
	cwd      string
	expires  time.Time
}

func (p *CodexRuntimeProvider) canRecoverComputerUse(c *codexCoordinator, cwd string) bool {
	if cwd == "" || !filepath.IsAbs(cwd) || c.codexHomeID == "" || c.teamProject || c.recoveryProject {
		return false
	}
	profile, err := p.profileForHomeID(c.codexHomeID)
	if err != nil || profile.Home != c.codexHome {
		return false
	}
	path, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return false
	}
	key := projectRuntimeKeyForHome(path, profile.ID, profile.Primary) + cuRecoverySuffix
	p.projectsMu.Lock()
	available := len(p.projects) < 32 && p.projects[key] == nil
	p.projectsMu.Unlock()
	_, err = os.Lstat(filepath.Join(projectStateDir(), key+".state"))
	return available && os.IsNotExist(err)
}

// Bound all outstanding requests, including those waiting on the same runtime.
// Keep this separate from read-only diagnostic slots and never block command
// dispatch on a filesystem lookup, a plugin probe or an earlier recovery.
const maxCURecoveries = 4

type queuedCURecovery struct {
	retry     protocol.ComputerUseRetry
	backend   *CodexAppServerBackend
	canonical func() string
	done      chan struct{}
}

func (q *queuedCURecovery) conflictsWith(other *queuedCURecovery) bool {
	if q.retry.SourceID == other.retry.SourceID || q.backend.coord == other.backend.coord {
		return true
	}
	return q.backend.coord.codexHomeID == other.backend.coord.codexHomeID && q.canonical() == other.canonical()
}

// QueueComputerUseRecovery follows the durable personal-create claim. A request
// owns exactly one completion, including on saturation. Snapshot preceding jobs
// in arrival order under the short session lock. Canonicalization happens in
// workers and is shared by waiters, including aliases of the same workspace.
func (sm *SessionManager) QueueComputerUseRecovery(ctx context.Context, retry *protocol.ComputerUseRetry, expiresAt int64, finish func(string, error)) {
	if retry == nil {
		finish("", errCURecovery)
		return
	}
	b, cwd, idle := sm.computerUseBackend(retry.SourceID)
	if !idle || b == nil || strconv.FormatUint(b.generation, 10) != retry.Generation {
		finish("", errCURecovery)
		return
	}
	job := &queuedCURecovery{
		retry: *retry, backend: b, done: make(chan struct{}),
		canonical: sync.OnceValue(func() string {
			path, err := filepath.EvalSymlinks(cwd)
			if err != nil {
				return ""
			}
			return path
		}),
	}
	sm.mu.Lock()
	if len(sm.cuRecoveries) >= maxCURecoveries {
		sm.mu.Unlock()
		finish("", errCURecovery)
		return
	}
	previous := slices.Clone(sm.cuRecoveries)
	sm.cuRecoveries = append(sm.cuRecoveries, job)
	sm.mu.Unlock()

	daemon.Go("computer-use-recovery", nil, func() {
		defer func() {
			sm.mu.Lock()
			i := slices.Index(sm.cuRecoveries, job)
			sm.cuRecoveries = slices.Delete(sm.cuRecoveries, i, i+1)
			close(job.done)
			sm.mu.Unlock()
		}()
		// If creation panics we cannot safely release the quota. Run this fallback
		// before the supervisor logs the panic, but never retry the receipt itself.
		id, err := "", errNativeSessionCreateUncertain
		defer func() { finish(id, err) }()
		for _, prior := range previous {
			if !job.conflictsWith(prior) {
				continue
			}
			select {
			case <-prior.done:
			case <-ctx.Done():
				err = errCURecovery
				return
			}
		}
		id, err = sm.createComputerUseRecovery(ctx, &job.retry, job, time.UnixMilli(expiresAt))
	})
}

// Called only after the normal quota grant. Never replay an input or restart
// a shared coordinator. Re-check the actual failure, not a client diagnosis.
func (sm *SessionManager) CreateComputerUseRecovery(ctx context.Context, retry *protocol.ComputerUseRetry) (string, error) {
	return sm.createComputerUseRecovery(ctx, retry, nil, time.Time{})
}

func (sm *SessionManager) createComputerUseRecovery(ctx context.Context, retry *protocol.ComputerUseRetry, job *queuedCURecovery, expires time.Time) (string, error) {
	valid := func() bool { return ctx.Err() == nil && (expires.IsZero() || time.Now().Before(expires)) }
	if !valid() || retry == nil || retry.SourceID == "" || retry.Generation == "" {
		return "", errCURecovery
	}
	b, cwd, idle := sm.computerUseBackend(retry.SourceID)
	if !idle || b == nil || strconv.FormatUint(b.generation, 10) != retry.Generation {
		return "", errCURecovery
	}
	canonical, err := filepath.EvalSymlinks(cwd)
	if err != nil || job != nil && (b != job.backend || canonical != job.canonical()) {
		return "", errCURecovery
	}
	report := sm.ComputerUseReport(ctx, retry.SourceID)
	if !valid() || report == nil || !report.CanRetry || report.Generation != retry.Generation {
		return "", errCURecovery
	}
	ctx = context.WithValue(ctx, cuRecoveryKey{}, cuRecovery{sourceID: retry.SourceID, backend: b, cwd: canonical, expires: expires})
	return sm.CreateSession(ctx, protocol.SessionConfig{Agent: adapter.AgentCodex, Cwd: canonical, CodexHomeID: b.coord.codexHomeID, Force: true})
}

func (p *CodexRuntimeProvider) recoveryCoordinator(ctx context.Context, cwd, homeID string) (*codexCoordinator, error) {
	ticket, ok := ctx.Value(cuRecoveryKey{}).(cuRecovery)
	if !ok {
		return p.projectCoordinatorForHome(cwd, homeID)
	}
	if ctx.Err() != nil || (!ticket.expires.IsZero() && !time.Now().Before(ticket.expires)) {
		return nil, errCURecovery
	}
	source, original, idle := p.sm.computerUseBackend(ticket.sourceID)
	canonical, err := filepath.EvalSymlinks(original)
	if err != nil || canonical != ticket.cwd || cwd != ticket.cwd || !idle || source == nil || source != ticket.backend || source.coord.codexHomeID != homeID || !source.cuCurrent() || source.coord.currentTurn(ticket.sourceID) != "" {
		return nil, errCURecovery
	}
	if broker := source.coord.interactionBroker(); broker != nil && !broker.canRecoverComputerUse(ticket.sourceID) {
		return nil, errCURecovery
	}
	if !p.canRecoverComputerUse(source.coord, cwd) {
		return nil, errCURecovery
	}
	return p.projectForScope(cwd, homeID, true, true)
}

// Release the reservation only when a failed start has neither a live client
// nor durable state. A failed thread/start can have an unknown outcome.
func (p *CodexRuntimeProvider) discardUnstartedRecovery(c *codexCoordinator) {
	if !c.recoveryProject {
		return
	}
	c.mu.Lock()
	if _, err := os.Lstat(c.runtimeStatePath()); c.runtime != nil || !os.IsNotExist(err) {
		c.mu.Unlock()
		return
	}
	c.shuttingDown = true
	c.mu.Unlock()

	key := projectRuntimeKeyForHome(c.projectCwd, c.codexHomeID, c.codexHomePrimary) + cuRecoverySuffix
	p.projectsMu.Lock()
	if p.projects[key] == c {
		delete(p.projects, key)
	}
	p.projectsMu.Unlock()
}

// A decline, cancellation or unknown external decision must also veto CLI
// recovery, even if no matching tool result ever arrived. Keep no grant data.
func (c *codexInteractions) blockComputerUseRecovery(pending *codexPendingInteraction) {
	if !pending.computerUse {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cuRecoveryBlocked == nil {
		c.cuRecoveryBlocked = make(map[string]bool)
	}
	c.cuRecoveryBlocked[pending.threadID] = true
}

func (c *codexInteractions) canRecoverComputerUse(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed.Load() && !c.cuRecoveryBlocked[id] && !c.hasPendingOrResolvingLocked(id)
}

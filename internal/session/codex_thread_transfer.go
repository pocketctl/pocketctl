package session

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

func (c *codexCoordinator) restoreReleasedThreads(ids []string, pending map[string]daemon.CodexThreadTransfer) {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	c.pendingTransfers = maps.Clone(pending)
	c.releasedThreads = make(map[string]bool, len(ids))
	for _, id := range ids {
		c.releasedThreads[id] = true
	}
}

func (c *codexCoordinator) pendingTransferSnapshot() map[string]daemon.CodexThreadTransfer {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	return maps.Clone(c.pendingTransfers)
}

func (c *codexCoordinator) acknowledgeTransfer(id string) error {
	c.subscribeMu.Lock()
	delete(c.pendingTransfers, id)
	c.threadStateVersion++
	c.subscribeMu.Unlock()
	return c.persistTransferState()
}

func (c *codexCoordinator) exitedTransferSource() (*daemon.CodexAppServerState, error) {
	state, err := c.readState()
	if err != nil {
		return nil, err
	}
	if !c.draining || state.Generation != c.generation || state.CodexHomeID != c.codexHomeID || state.CodexHome != c.codexHome ||
		platform.NewProcessController().IsAlive(state.PID) && (state.ProcessStartIdentity == "" || codexProcessBirthMatches(state.PID, state.ProcessStartIdentity)) {
		return nil, errors.New("cannot verify exit of the original Codex writer")
	}
	return state, nil
}

func (c *codexCoordinator) persistTransferState() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime != nil {
		return c.persistLocked()
	}
	state, err := c.exitedTransferSource()
	if err != nil {
		return err
	}
	state.Threads, state.DetachedThreads, state.ReleasedThreads, state.PendingTransfers, _ = c.threadStateSnapshot()
	return daemon.WriteCodexAppServerStateAt(c.runtimeStatePath(), state)
}

// A crash after recording release but before publishing the new backend leaves
// an exact successor in the old handoff. Replay only within the same Home.
func (p *CodexRuntimeProvider) recoverThreadTransfers(ctx context.Context) {
	for _, old := range p.allCoordinators() {
		unlock := p.lockHome(old.codexHomeID)
		for id, target := range old.pendingTransferSnapshot() {
			next := p.coordinatorForGeneration(target.Generation)
			if next == nil || old.codexHomeID != next.codexHomeID {
				continue
			}
			var err error
			if next.ownsTerminalThread(id) {
				if err = next.persist(); err == nil {
					err = old.acknowledgeTransfer(id)
				}
			} else if next.threadReleased(id) && next.peerOwnsTerminalThread(id) {
				// The recorded successor already handed the thread onward.
				err = old.acknowledgeTransfer(id)
			} else {
				err = p.transferTerminalThread(ctx, old, next, id)
			}
			if err != nil {
				slog.Warn("Codex thread handoff awaits retry", "generation", target.Generation, "error", err)
			}
		}
		unlock()
	}
}

func (c *codexCoordinator) transferAdmissionBlocked(id string) bool {
	target, fenced := c.transferFences.Load(id)
	return fenced && target == true || c.threadReleased(id)
}

func (c *codexCoordinator) threadReleased(id string) bool {
	c.subscribeMu.Lock()
	defer c.subscribeMu.Unlock()
	return c.releasedThreads[id]
}

func (c *codexCoordinator) transferBlocked(id string) bool {
	if id == "" {
		return false
	}
	_, fenced := c.transferFences.Load(id)
	return fenced || c.threadReleased(id)
}

type codexTransferThread struct {
	Thread struct {
		ID, Path, Cwd string
		Status        codexThreadStatus `json:"status"`
	}
}

func (r codexTransferThread) history(home, id string) (os.FileInfo, error) {
	root, err := filepath.EvalSymlinks(filepath.Join(home, "sessions"))
	if err != nil {
		return nil, err
	}
	path, err := filepath.EvalSymlinks(r.Thread.Path)
	if err != nil {
		return nil, err
	}
	rel, err := filepath.Rel(root, path)
	if r.Thread.ID != id || err != nil || !filepath.IsLocal(rel) || !strings.HasSuffix(rel, ".jsonl") {
		return nil, errors.New("Codex returned a different thread or rollout outside the selected Home")
	}
	f, err := os.Stat(path)
	if err == nil && (!f.Mode().IsRegular() || f.Size() == 0) {
		return nil, errors.New("Codex history is empty or unavailable")
	}
	return f, err
}

// A released entry and removal from the source roster are one durable write.
// Until the target is recorded, a retry reopens the same rollout from this
// receipt. An old event, cached backend or daemon restart cannot reclaim it.
func (p *CodexRuntimeProvider) transferTerminalThread(ctx context.Context, old, next *codexCoordinator, id string) error {
	if id == "" || old == next && !old.threadReleased(id) || old.codexHomeID == "" || old.codexHomeID != next.codexHomeID || old.codexHome != next.codexHome || old.teamProject || old.recoveryProject || next.projectCwd != "" {
		return errors.New("invalid Codex thread transfer scope")
	}
	sourceLock, targetLock := old.threadOperationLock(id), next.threadOperationLock(id)
	sourceLock.Lock()
	defer sourceLock.Unlock()
	if old != next {
		targetLock.Lock()
		defer targetLock.Unlock()
	}
	for _, c := range []*codexCoordinator{old, next} {
		_, adopting := c.adopting.Load(id)
		_, adopted := c.adoptedThreads.Load(id)
		if adopted || adopting {
			return errors.New("Codex thread is bound to a separate adoption")
		}
	}
	for _, c := range p.allCoordinators() {
		if c != old && c != next && c.codexHomeID == old.codexHomeID && c.ownsTerminalThread(id) {
			return errors.New("Codex thread already belongs to another generation")
		}
	}
	if old.isCodexObserverOrSubagent(id) {
		return errors.New("Codex thread has a separate adoption or observer owner")
	}
	src, generation, sourceLive := old.backendClient()
	pending := old.pendingTransferSnapshot()[id]
	if !sourceLive {
		old.mu.Lock()
		_, err := old.exitedTransferSource()
		generation = old.generation
		old.mu.Unlock()
		if err != nil || pending.Path == "" {
			return errors.New("previous Codex runtime disconnected before confirming release")
		}
	}
	dst, targetGeneration, ok := next.backendClient()
	if !ok {
		return errors.New("target Codex runtime disconnected; retry resume")
	}
	p.sm.mu.RLock()
	ps := p.sm.sessions[id]
	foreign := false
	if ps != nil {
		b, _ := ps.Backend.(*CodexAppServerBackend)
		foreign = ps.Agent != adapter.AgentCodex || ps.Source == "observer" || ps.CodexHomeID != "" && ps.CodexHomeID != old.codexHomeID || ps.Backend != nil && (b == nil || b.coord != old && b.coord != next) || p.sm.codexExecWriterActiveLocked(id)
	}
	p.sm.mu.RUnlock()
	if foreign {
		return errors.New("Codex thread is controlled by another owner")
	}
	if old.threadBusy(id, generation, old.projectCwd != "") {
		return fmt.Errorf("Codex thread still has an active turn, interaction or terminal on generation %d", generation)
	}
	old.transferFences.Store(id, false)
	defer old.transferFences.Delete(id)
	next.transferFences.Store(id, true)
	defer next.transferFences.Delete(id)
	old.subscribeMu.Lock()
	_, subscribing := old.subscribing[id]
	old.subscribeMu.Unlock()
	if subscribing {
		return errors.New("previous Codex runtime is attaching this thread; retry resume")
	}
	var original codexTransferThread
	if pending.Path != "" {
		original.Thread.ID, original.Thread.Path, original.Thread.Cwd = id, pending.Path, pending.Cwd
	} else if err := src.Call(ctx, "thread/read", map[string]any{"threadId": id, "includeTurns": false}, &original); err != nil {
		return fmt.Errorf("read original Codex thread: %w", err)
	}
	if old.projectCwd != "" && pending.Path == "" && (original.Thread.Status.Type != "idle" && original.Thread.Status.Type != "notLoaded" || normalizeCwd(original.Thread.Cwd) != normalizeCwd(old.projectCwd)) {
		return errors.New("cannot verify idle Codex project thread and workspace; retry after the active task finishes")
	}
	history, err := original.history(old.codexHome, id)
	if err != nil {
		return err
	}
	if sourceLive {
		if err := old.waitForThreadRelease(ctx, src, generation, id); err != nil {
			return err
		}
	}
	old.subscribeMu.Lock()
	if old.releasedThreads == nil {
		old.releasedThreads = make(map[string]bool)
	}
	if old.pendingTransfers == nil {
		old.pendingTransfers = make(map[string]daemon.CodexThreadTransfer)
	}
	old.pendingTransfers[id] = daemon.CodexThreadTransfer{Generation: targetGeneration, Path: original.Thread.Path, Cwd: original.Thread.Cwd}
	old.releasedThreads[id] = true
	delete(old.managedThreads, id)
	delete(old.subscribed, id)
	delete(old.detachedThreads, id)
	delete(old.idleThreads, id)
	old.threadStateVersion++
	old.subscribeMu.Unlock()
	if err := old.persistTransferState(); err != nil {
		return fmt.Errorf("record previous Codex writer release: %w", err)
	}
	if err := verifyResumeWriter(ctx, old.codexHome, id, nil); err != nil {
		return err
	}
	var resumed codexTransferThread
	if err := dst.Call(ctx, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, &resumed); err != nil {
		if old.projectCwd != "" && sourceLive && pending.Path == "" {
			// A failed RPC may still have acquired the writer. Roll back only
			// after the destination inventory and lock both rule that out.
			rollback, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			loaded, check := anyLoadedCodexThread(rollback, dst, func(other string) (bool, error) { return id == other, nil })
			if check == nil && !loaded && verifyResumeWriter(rollback, old.codexHome, id, nil) == nil {
				if restoreErr := old.restoreProjectWriter(rollback, src, generation, id, history, original.Thread.Cwd); restoreErr != nil {
					return errors.Join(err, restoreErr)
				}
			}
		}
		return fmt.Errorf("resume original Codex thread on generation %d: %w", targetGeneration, err)
	}
	reopened, err := resumed.history(next.codexHome, id)
	if err != nil || !os.SameFile(history, reopened) || resumed.Thread.Cwd != original.Thread.Cwd {
		// Never publish a mismatched writer. Only undo our own subscription.
		timeout, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		_ = dst.Call(timeout, "thread/unsubscribe", map[string]string{"threadId": id}, nil)
		return errors.New("latest Codex did not reopen the original thread history and working directory")
	}
	next.mu.Lock()
	if next.runtime == nil || next.runtime.Client != dst || next.generation != targetGeneration || next.shuttingDown {
		next.mu.Unlock()
		return errors.New("target Codex runtime changed during resume; retry")
	}
	next.subscribeMu.Lock()
	delete(next.releasedThreads, id)
	next.managedThreads[id] = struct{}{}
	next.subscribed[id] = struct{}{}
	delete(next.detachedThreads, id)
	next.threadStateVersion++
	next.subscribeMu.Unlock()
	err = next.persistLocked()
	next.mu.Unlock()
	if err != nil {
		next.subscribeMu.Lock()
		delete(next.managedThreads, id)
		delete(next.subscribed, id)
		next.threadStateVersion++
		next.subscribeMu.Unlock()
		return err
	}
	p.sm.EnsureSessionLoaded(id)
	p.sm.mu.Lock()
	if ps := p.sm.sessions[id]; ps != nil {
		current, _ := ps.Backend.(*CodexAppServerBackend)
		if ps.Agent != adapter.AgentCodex || ps.Source == "observer" || ps.Backend != nil && (current == nil || current.coord != old && current.coord != next) {
			p.sm.mu.Unlock()
			return errors.New("Codex session owner changed during transfer")
		}
		ps.Backend = newCodexAppServerBackend(p.sm, next, dst, targetGeneration)
		ps.ControlMode = protocol.ControlManaged
	}
	p.sm.mu.Unlock()
	return old.acknowledgeTransfer(id)
}

func (old *codexCoordinator) waitForThreadRelease(ctx context.Context, src codexRuntimeClient, generation uint64, id string) error {
	if !old.threadReleased(id) {
		if err := old.detachThread(ctx, id, src, generation, false); err != nil {
			return err
		}
	}
	// An anonymous lease can belong to a sibling. Native inventory after
	// unsubscribing our own connection distinguishes its writer from this one.
	deadline := time.NewTimer(1500 * time.Millisecond)
	defer deadline.Stop()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		loaded, err := anyLoadedCodexThread(ctx, src, func(other string) (bool, error) { return id == other, nil })
		if err != nil {
			return err
		}
		if !loaded {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			// The original TUI kept its writer. Restore the daemon's own
			// subscription so remote turns and approvals keep working.
			if !old.threadReleased(id) {
				var reattached codexTransferThread
				if err := src.Call(ctx, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, &reattached); err != nil {
					return fmt.Errorf("reattach previous Codex terminal: %w", err)
				}
				if reattached.Thread.ID != id {
					return errors.New("previous Codex returned a different thread")
				}
				old.markSubscribed(id)
			}
			return fmt.Errorf("Codex generation %d still has the original thread loaded; close its terminal and retry resume", generation)
		case <-tick.C:
		}
	}
	return nil
}

func (c *codexCoordinator) restoreProjectWriter(ctx context.Context, client codexRuntimeClient, generation uint64, id string, history os.FileInfo, cwd string) error {
	var restored codexTransferThread
	if err := client.Call(ctx, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, &restored); err != nil {
		return fmt.Errorf("restore project writer: %w", err)
	}
	info, err := restored.history(c.codexHome, id)
	if err != nil || !os.SameFile(history, info) || restored.Thread.Cwd != cwd {
		_ = client.Call(ctx, "thread/unsubscribe", map[string]string{"threadId": id}, nil)
		return errors.New("cannot verify restored project history")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runtime == nil || c.runtime.Client != client || generation != c.generation || c.shuttingDown {
		return errors.New("project runtime changed during writer restoration")
	}
	c.subscribeMu.Lock()
	delete(c.releasedThreads, id)
	delete(c.pendingTransfers, id)
	c.managedThreads[id] = struct{}{}
	c.subscribed[id] = struct{}{}
	c.threadStateVersion++
	c.subscribeMu.Unlock()
	return c.persistLocked()
}

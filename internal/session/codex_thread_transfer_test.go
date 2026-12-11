package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/pocketctl/pocketctl/internal/daemon"
)

func TestCodexThreadTransferRetryAfterTargetFailure(t *testing.T) {
	for _, scenario := range []string{"live_source", "exited_source"} {
		t.Run(scenario, func(t *testing.T) { testCodexTransferRetry(t, scenario == "exited_source") })
	}
}
func testCodexTransferRetry(t *testing.T, exited bool) {
	b, src := lifecycleBackend(t)
	old := b.coord
	old.draining = true
	if exited {
		old.runtime.PID = 99999999
	}
	next := newVerifiedTestCodexCoordinator(b.sm)
	dst := newFakeCodexRuntimeClient()
	next.runtime = &codexAppServerRuntime{PID: os.Getpid(), Client: dst}
	next.generation, next.statePath = 2, filepath.Join(t.TempDir(), "next.state")
	home := t.TempDir()
	old.codexHome, next.codexHome = home, home
	old.codexHomeID, next.codexHomeID = "test-home", "test-home"
	p := &CodexRuntimeProvider{sm: b.sm, coordinator: next}
	p.setTerminalPair(old.codexHomeID, next, old)
	if err := os.Mkdir(filepath.Join(home, "sessions"), 0700); err != nil {
		t.Fatal(err)
	}
	rollout := filepath.Join(home, "sessions", "original.jsonl")
	if err := os.WriteFile(rollout, []byte("original history\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var thread codexTransferThread
	thread.Thread.ID, thread.Thread.Cwd, thread.Thread.Path = "a", home, rollout
	src.results["thread/read"], _ = json.Marshal(thread)
	src.results["thread/loaded/list"] = json.RawMessage(`{"data":["b"]}`)
	old.markSubscribed("b")
	dst.errs["thread/resume"] = errors.New("target unavailable")
	ctx := context.Background()
	if err := p.transferTerminalThread(ctx, old, next, "a"); err == nil {
		t.Fatal("failed target received ownership")
	}
	disk, err := daemon.ReadCodexAppServerStateAt(old.statePath)
	if err != nil || disk.PendingTransfers["a"].Generation != 2 || !slices.Contains(disk.ReleasedThreads, "a") || !slices.Equal(disk.Threads, []string{"b"}) {
		t.Fatalf("incomplete handoff after failure: %+v %v", disk, err)
	}
	if _, unlock, err := b.beginThreadOperation(ctx, "a", true); err == nil {
		unlock()
		t.Fatal("stale backend reacquired writer")
	}
	// Reconstruct the exact registry a restarted daemon will see and run
	// the same replay hook used by Recover. An unrelated thread stays live.
	old.restoreReleasedThreads(disk.ReleasedThreads, disk.PendingTransfers)
	old.restoreManagedThreads(disk.Threads)
	if exited {
		old.runtime = nil
	}
	delete(dst.errs, "thread/resume")
	dst.results["thread/resume"], _ = json.Marshal(thread)
	p.recoverThreadTransfers(ctx)
	p.recoverThreadTransfers(ctx)
	owner := b.sm.sessions["a"].Backend.(*CodexAppServerBackend)
	if owner.coord != next || old.ownsTerminalThread("a") || !next.ownsTerminalThread("a") || !old.ownsTerminalThread("b") {
		t.Fatal("replay did not establish a unique owner")
	}
	if disk, err = daemon.ReadCodexAppServerStateAt(old.statePath); err != nil || len(disk.PendingTransfers) != 0 {
		t.Fatalf("release not acknowledged: %+v %v", disk, err)
	}
	if disk, err = daemon.ReadCodexAppServerStateAt(next.statePath); err != nil || !slices.Contains(disk.Threads, "a") {
		t.Fatalf("target not durable: %+v %v", disk, err)
	}
}

func TestCodexTransferRejectsSwappedHistory(t *testing.T) {
	home := t.TempDir()
	other := t.TempDir()
	if err := os.Mkdir(filepath.Join(home, "sessions"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(other, "foreign.jsonl")
	if err := os.WriteFile(path, []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(home, "sessions", "history.jsonl")
	if err := os.Symlink(path, link); err != nil {
		t.Skip(err)
	}
	var thread codexTransferThread
	thread.Thread.ID, thread.Thread.Path = "a", link
	if _, err := thread.history(home, "a"); err == nil {
		t.Fatal("accepted rollout symlink from another home")
	}
}

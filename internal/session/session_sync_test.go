package session

import (
	"context"
	"io"
	"os/exec"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/watcher"
)

func TestLocalSyncDetachPausesTailerAndKeepsNativeProcess(t *testing.T) {
	binary, err := exec.LookPath("cat")
	if err != nil {
		t.Skip("test requires a local echo process")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); cmd.Wait() }()
	tailer := &watcher.JSONLTailer{}
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 1))
	sm.sessions["independent"] = &ProcessState{SessionID: "independent", Source: "terminal", Status: "running", Pid: cmd.Process.Pid, Tailer: tailer}
	if !sm.DetachLocalSync("independent") || !tailer.IsPaused() {
		t.Fatal("tailer is still active")
	}
	if _, err := io.WriteString(stdin, "still running"); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, len("still running"))
	if _, err := io.ReadFull(stdout, buf); err != nil || string(buf) != "still running" {
		t.Fatalf("local task was interrupted: %v", err)
	}
}

func TestLocalSyncDetachLeavesRemoteOwnedAndUnregistersLocal(t *testing.T) {
	sm := NewSessionManager(make(chan protocol.DaemonEvent, 10))
	sm.sessions["remote"] = &ProcessState{SessionID: "remote", Source: "daemon", Status: "running"}
	sm.sessions["local"] = &ProcessState{SessionID: "local", Source: "terminal", Status: "idle", Cwd: "/tmp"}
	if sm.DetachLocalSync("remote") || !sm.DetachLocalSync("local") {
		t.Fatal("detach scope")
	}
	if ids := sm.ActiveRootSessionIDs(); len(ids) != 1 || ids[0] != "remote" {
		t.Fatalf("remaining: %v", ids)
	}
	sm.AdmitLocalSync = func(context.Context, string, string) bool { return false }
	if sm.RegisterOpencodeTerminalSession("local", "/tmp") || sm.IsLocalSyncSession("local") {
		t.Fatal("overflow must not register a terminal")
	}
	if !sm.canSyncLocal("remote", "running") {
		t.Fatal("remote grant cannot be consumed again")
	}
}

func TestLocalSyncWaitsForRemoteCodexOwnership(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		output := make(chan protocol.DaemonEvent, 4)
		sm := NewSessionManager(output)
		coord := newVerifiedTestCodexCoordinator(sm)
		sm.AdmitLocalSync = func(_ context.Context, id, _ string) bool {
			if id == "remote" {
				t.Error("remote create attempted to reserve a second slot")
			}
			return false
		}
		finish := sm.beginRemoteStart()
		owned := make(chan bool, 1)
		go func() { owned <- sm.IsDaemonChild("remote", 0) }()
		go coord.publishProjected([]protocol.DaemonEvent{{
			Type: "session_discovered", SessionID: "remote", Source: "terminal", Status: "idle",
		}})
		synctest.Wait()
		sm.mu.Lock()
		sm.sessions["remote"] = &ProcessState{SessionID: "remote", Source: "daemon", Agent: "codex", Status: "idle"}
		sm.mu.Unlock()
		finish()
		synctest.Wait()
		if !<-owned || len(output) != 0 || sm.IsLocalSyncSession("remote") {
			t.Fatal("native discovery reclassified a daemon-owned session")
		}
		if sm.canSyncLocal("unrelated", "idle") {
			t.Fatal("local thread bypassed admission")
		}
	})
}

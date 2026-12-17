package session

import (
	"context"
	"io"
	"os/exec"
	"testing"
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

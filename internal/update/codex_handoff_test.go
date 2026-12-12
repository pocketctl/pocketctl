package update

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/platform"
)

func TestCodexUpdateProtectsOnlyLiveIncompatibleTerminalHandoffs(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".pocketctl")
	stateDir := filepath.Join(dir, "codex-home-runtimes")
	id := "codex-home-0123456789abcdef01234567"
	path := filepath.Join(stateDir, id+".state.draining.8")
	identity, err := platform.ProcessStartIdentity(os.Getpid())
	if err != nil {
		t.Skipf("process identity unavailable: %v", err)
	}
	s := &daemon.CodexAppServerState{PID: os.Getpid(), ProcessStartIdentity: identity, Generation: 8, CodexHomeID: id}
	if err := daemon.WriteCodexAppServerStateAt(path, s); err != nil {
		t.Fatal(err)
	}
	candidate := filepath.Join(home, "candidate")
	image := func(data []byte) string {
		t.Helper()
		if err := os.WriteFile(candidate, data, 0700); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		return hex.EncodeToString(sum[:])
	}
	old := image([]byte("previous official reader"))
	if release, err := guardCodexUpdateHomes([]string{t.TempDir(), home}, candidate, old); err == nil {
		release()
		t.Fatal("custom HOME hid the supervised account's handoff")
	}
	if release, err := GuardCodexUpdate(home, candidate, old); err == nil {
		release()
		t.Fatal("unreadable numbered live generation accepted")
	}
	// Split the declaration across the scanner's first read boundary.
	data := append(bytes.Repeat([]byte{'a'}, (64<<10)-8), 0)
	data = append(data, daemon.CodexTerminalReader()...)
	modern := image(append(data, 0))
	if release, err := GuardCodexUpdate(home, candidate, old); err == nil {
		release()
		t.Fatal("recognized marker in wrong digest")
	}
	release, err := GuardCodexUpdate(home, candidate, modern)
	if err != nil {
		t.Fatal(err)
	}
	release()
	s.ProcessStartIdentity = identity + "-other"
	if err := daemon.WriteCodexAppServerStateAt(path, s); err != nil {
		t.Fatal(err)
	}
	old = image([]byte("previous official reader"))
	release, err = GuardCodexUpdate(home, candidate, old)
	if err != nil {
		t.Fatalf("stale PID blocked update: %v", err)
	}
	if done, err := daemon.LockCodexTerminalUpdate(dir, false); err == nil {
		done()
		t.Fatal("allowed a new terminal acquire during incompatible installation")
	}
	release()
	s.ProcessStartIdentity = identity
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := daemon.WriteCodexAppServerStateAt(filepath.Join(dir, "codex-app-server.state.draining"), s); err != nil {
		t.Fatal(err)
	}
	release, err = GuardCodexUpdate(home, candidate, old)
	if err != nil {
		t.Fatalf("legacy dual-era handoff incorrectly requires new reader: %v", err)
	}
	release()
	s.PendingTransfers = map[string]daemon.CodexThreadTransfer{"thread": {Generation: 9}}
	if err := daemon.WriteCodexAppServerStateAt(filepath.Join(dir, "codex-app-server.state.draining"), s); err != nil {
		t.Fatal(err)
	}
	if release, err = GuardCodexUpdate(home, candidate, old); err == nil {
		release()
		t.Fatal("pending thread transfer ignored")
	}
}

func TestCurrentImageDeclaresCodexHandoffReader(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	sum, err := fileSHA256(path)
	if err != nil {
		t.Fatal(err)
	}
	ok, err := verifiedCodexHandoffReader(path, sum)
	if err != nil || !ok {
		t.Fatalf("reader declaration in linked binary: %t %v", ok, err)
	}
}

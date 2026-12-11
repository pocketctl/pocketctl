//go:build darwin || linux

package watcher

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the OS inventory through a real process, including the no-CGO
// macOS cwd lookup used in release binaries. The child never contacts Codex.
func TestNativeCodexProcessInventory(t *testing.T) {
	if os.Getenv("POCKETCTL_TEST_CODEX_INVENTORY_CHILD") == "1" {
		time.Sleep(time.Minute)
		return
	}
	dir := t.TempDir()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	childPath := filepath.Join(dir, "codex")
	if err := os.WriteFile(childPath, data, 0700); err != nil {
		t.Fatal(err)
	}
	child := exec.Command(childPath, "-test.run=^TestNativeCodexProcessInventory$")
	child.Env = append(os.Environ(), "POCKETCTL_TEST_CODEX_INVENTORY_CHILD=1")
	child.Dir = dir
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if child.ProcessState == nil {
			_ = child.Process.Kill()
			_ = child.Wait()
		}
	})
	check := func(want int) {
		t.Helper()
		processes, err := ListNativeCodexTerminals()
		if err != nil {
			t.Fatal(err)
		}
		if pid := NativeCodexTerminalPID(processes, dir); pid != want {
			t.Fatalf("inventory matched PID %d, want %d", pid, want)
		}
	}
	check(child.Process.Pid)
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	check(0)
}

package watcher

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/pocketctl/pocketctl/internal/platform"
)

// Read procfs directly so admission works on hosts without procps.
func ListNativeCodexTerminals() ([]platform.ProcessSnapshot, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var terminals []platform.ProcessSnapshot
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || !entry.IsDir() {
			continue
		}
		dir := filepath.Join("/proc", entry.Name())
		stat, err := entry.Info()
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if stat.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
			continue
		}
		exe, err := os.Readlink(filepath.Join(dir, "exe"))
		if err != nil {
			// Kernel threads and zombies have no executable. An inaccessible
			// live Codex must still protect admission.
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			name, nameErr := os.ReadFile(filepath.Join(dir, "comm"))
			if errors.Is(nameErr, os.ErrNotExist) || (nameErr == nil && !strings.HasPrefix(strings.TrimSpace(string(name)), "codex")) {
				continue
			}
			return nil, fmt.Errorf("inspect PID %d: %w", pid, err)
		}
		if !isCodexExecutable(strings.TrimSuffix(exe, " (deleted)")) {
			continue
		}
		snapshot, err := platform.InspectProcess(context.Background(), pid)
		if err != nil {
			if !IsProcessAlive(pid) {
				continue
			}
			return nil, err
		}
		if !isNativeCodexTerminalInvocation(snapshot.Args) {
			continue
		}
		snapshot.CWD, _ = os.Readlink(filepath.Join(dir, "cwd"))
		terminals = append(terminals, snapshot)
	}
	return terminals, nil
}

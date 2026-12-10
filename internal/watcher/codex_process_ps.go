//go:build !windows && !linux

package watcher

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/platform"
)

// ListNativeCodexTerminals inventories the daemon user's CLI processes, including
// terminals that have not written a rollout yet. Inspect argv only for Codex.
func ListNativeCodexTerminals() ([]platform.ProcessSnapshot, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-U", strconv.Itoa(os.Getuid()), "-o", "pid=,comm=").Output()
	if err != nil {
		return nil, fmt.Errorf("list user processes: %w", err)
	}
	var terminals []platform.ProcessSnapshot
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		pidText, executable, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			return nil, fmt.Errorf("incomplete ps record")
		}
		if !isCodexExecutable(strings.TrimSpace(executable)) {
			continue
		}
		pid, err := strconv.Atoi(pidText)
		if err != nil {
			return nil, err
		}
		process, err := platform.InspectProcess(ctx, pid)
		if err != nil {
			if !IsProcessAlive(pid) {
				continue
			}
			return nil, fmt.Errorf("inspect Codex PID %d: %w", pid, err)
		}
		if !isCodexExecutable(process.Executable) || !isNativeCodexTerminalInvocation(process.Args) {
			continue
		}
		terminals = append(terminals, process)
	}
	if runtime.GOOS == "darwin" && len(terminals) > 0 {
		// The distributed CGO-disabled build cannot obtain cwd through gopsutil.
		pids := make([]string, len(terminals))
		byPID := make(map[string]*platform.ProcessSnapshot, len(terminals))
		for i := range terminals {
			pids[i] = strconv.Itoa(terminals[i].PID)
			byPID[pids[i]] = &terminals[i]
		}
		data, _ := exec.CommandContext(ctx, "/usr/sbin/lsof", "-a", "-p", strings.Join(pids, ","), "-d", "cwd", "-Fpn").Output()
		var current *platform.ProcessSnapshot
		for _, field := range strings.Split(string(data), "\n") {
			if pid, ok := strings.CutPrefix(field, "p"); ok {
				current = byPID[pid]
			}
			if path, ok := strings.CutPrefix(field, "n/"); ok && current != nil {
				current.CWD = "/" + path
			}
		}
	}
	return terminals, ctx.Err()
}

//go:build !darwin

package platform

import (
	"context"
	"fmt"
	"math"
	"strings"

	gopsprocess "github.com/shirou/gopsutil/v3/process"
)

// gopsutil uses signed 32-bit PIDs even when the native int is wider.
func snapshotPID(pid int) (int32, error) {
	if pid <= 0 || pid > math.MaxInt32 {
		return 0, fmt.Errorf("invalid process pid %d", pid)
	}
	return int32(pid), nil
}

// InspectProcess reads executable and exact argv for one PID. It deliberately
// avoids listing every process or querying unrelated metadata such as cwd.
func InspectProcess(ctx context.Context, pid int) (ProcessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return ProcessSnapshot{}, err
	}
	id, err := snapshotPID(pid)
	if err != nil {
		return ProcessSnapshot{}, err
	}
	process, err := gopsprocess.NewProcessWithContext(ctx, id)
	if err != nil {
		return ProcessSnapshot{}, err
	}
	executable, err := process.ExeWithContext(ctx)
	if err != nil {
		return ProcessSnapshot{}, err
	}
	args, err := process.CmdlineSliceWithContext(ctx)
	if err != nil {
		return ProcessSnapshot{}, err
	}
	return ProcessSnapshot{PID: pid, Executable: executable, Args: args}, nil
}

// ProcessRuntimePaths returns explicit paths only. Unknown paths cannot
// establish that a legacy command is operating on a different daemon.
func ProcessRuntimePaths(pid int) (home, runtimeDir string) {
	id, err := snapshotPID(pid)
	if err != nil {
		return "", ""
	}
	p := gopsprocess.Process{Pid: id}
	env, _ := p.Environ()
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, "HOME="); ok {
			home = value
		}
		if value, ok := strings.CutPrefix(entry, "POCKETCTL_RUNTIME_DIR="); ok {
			runtimeDir = value
		}
	}
	return home, runtimeDir
}

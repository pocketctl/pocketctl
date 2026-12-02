//go:build !darwin

package platform

import (
	"context"
	"strings"

	gopsprocess "github.com/shirou/gopsutil/v3/process"
)

// InspectProcess reads executable and exact argv for one PID. It deliberately
// avoids listing every process or querying unrelated metadata such as cwd.
func InspectProcess(ctx context.Context, pid int) (ProcessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return ProcessSnapshot{}, err
	}
	if err := validateProcessStartIdentityPID(pid); err != nil {
		return ProcessSnapshot{}, err
	}
	process, err := gopsprocess.NewProcessWithContext(ctx, int32(pid))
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
	p := gopsprocess.Process{Pid: int32(pid)}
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

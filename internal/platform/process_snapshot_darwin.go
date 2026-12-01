//go:build darwin

package platform

import (
	"bytes"
	"context"

	"golang.org/x/sys/unix"
)

// InspectProcess reads only the requested PID, without ps/lsof subprocesses.
// KERN_PROCARGS2 is available in both CGO and pure Go daemon builds.
func InspectProcess(ctx context.Context, pid int) (ProcessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return ProcessSnapshot{}, err
	}
	if err := validateProcessStartIdentityPID(pid); err != nil {
		return ProcessSnapshot{}, err
	}
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return ProcessSnapshot{}, err
	}
	if err := ctx.Err(); err != nil {
		return ProcessSnapshot{}, err
	}
	snapshot, _, err := parseDarwinProcessArgs(pid, raw)
	return snapshot, err
}

// ProcessRuntimePaths reads just the paths needed to distinguish independent
// legacy PocketCtl stop commands. Missing or unreadable paths stay unknown.
func ProcessRuntimePaths(pid int) (home, runtimeDir string) {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return "", ""
	}
	_, env, err := parseDarwinProcessArgs(pid, raw)
	if err != nil {
		return "", ""
	}
	for entry := range bytes.SplitSeq(env, []byte{0}) {
		if len(entry) == 0 {
			break
		}
		if value, ok := bytes.CutPrefix(entry, []byte("HOME=")); ok {
			home = string(value)
		}
		if value, ok := bytes.CutPrefix(entry, []byte("POCKETCTL_RUNTIME_DIR=")); ok {
			runtimeDir = string(value)
		}
	}
	return home, runtimeDir
}

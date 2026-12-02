package daemon

import (
	"context"
	"debug/buildinfo"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/platform"
	gopsprocess "github.com/shirou/gopsutil/v3/process"
)

// Pre-lock releases recorded neither the stop command's PID nor its lifetime.
// Only this migration path needs to check for a still-running legacy caller.
// A contender can prevent recovery here, but never authorizes a signal.
func checkLegacyStopCommand() error {
	pids, err := gopsprocess.Pids()
	if err != nil {
		return fmt.Errorf("checking for an older stop command: %w", err)
	}
	home, _ := config.HomeDir()
	for _, id := range pids {
		pid := int(id)
		if pid == os.Getpid() {
			continue
		}
		snapshot, err := platform.InspectProcess(context.Background(), pid)
		if err != nil {
			p := gopsprocess.Process{Pid: id}
			snapshot.Executable, _ = p.Name()
		}
		if !couldBeLegacyStop(snapshot) {
			continue
		}
		// Windows uses a per-user kernel mutex even for different directory
		// paths. Default Unix runtimes can share compatibility locks too.
		if run := os.Getenv("POCKETCTL_RUNTIME_DIR"); runtime.GOOS != "windows" && run != "" {
			otherHome, otherRun := platform.ProcessRuntimePaths(pid)
			if differentDirectories(filepath.Join(home, ".pocketctl"), filepath.Join(otherHome, ".pocketctl")) && differentDirectories(run, otherRun) {
				continue
			}
		}
		return fmt.Errorf("%w (possible older command PID %d)", ErrStopInProgress, pid)
	}
	return nil
}

func differentDirectories(a, b string) bool {
	if !filepath.IsAbs(a) || !filepath.IsAbs(b) || a == b {
		return false
	}
	x, errX := os.Stat(a)
	y, errY := os.Stat(b)
	return errX == nil && errY == nil && x.IsDir() && y.IsDir() && !os.SameFile(x, y)
}

func couldBeLegacyStop(p platform.ProcessSnapshot) bool {
	args := p.Args
	namedPocketCtl := strings.HasPrefix(strings.ToLower(filepath.Base(p.Executable)), "pocketctl")
	if len(args) == 0 {
		return namedPocketCtl
	}
	if len(args) < 2 {
		return false
	}
	isStop := args[1] == "uninstall"
	if len(args) >= 3 && args[1] == "daemon" {
		isStop = args[2] == "stop" || args[2] == "update" ||
			(args[2] == "service" && len(args) >= 4 && args[3] == "install")
	}
	if !isStop {
		return false
	}
	if namedPocketCtl || strings.HasPrefix(strings.ToLower(filepath.Base(args[0])), "pocketctl") {
		return true
	}
	// Custom-named PocketCtl binaries can also have written the old format.
	info, err := buildinfo.ReadFile(p.Executable)
	return err == nil && info.Path == "github.com/pocketctl/pocketctl/cmd/pocketctl"
}

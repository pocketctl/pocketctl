package daemon

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Include children inherited from a previous daemon. Use inode numbers so
// /var and /private/var aliases cannot hide a live writer.
func openLogFiles(ctx context.Context, dir string) (func(os.FileInfo) bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-Fi", "+d", dir).Output()
	if err != nil {
		// Apple's lsof also exits 1 when some entries in +d are closed.
		// The daemon's own open log must still produce a result.
		exit, ok := err.(*exec.ExitError)
		if !ok || exit.ExitCode() != 1 || len(exit.Stderr) != 0 || len(out) == 0 {
			return nil, err
		}
	}
	open := make(map[uint64]bool)
	for line := range strings.SplitSeq(string(out), "\n") {
		if strings.HasPrefix(line, "i") {
			ino, err := strconv.ParseUint(line[1:], 10, 64)
			if err != nil {
				return nil, err
			}
			open[ino] = true
		}
	}
	return func(fi os.FileInfo) bool { return open[fi.Sys().(*syscall.Stat_t).Ino] }, nil
}

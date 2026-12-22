package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
)

// A serve can outlive its launching daemon. Check visible process descriptors,
// including inherited handles, without requiring lsof in minimal containers.
func openLogFiles(ctx context.Context, dir string) (func(os.FileInfo) bool, error) {
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	processes, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	open := make(map[string]bool)
	for _, p := range processes {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if _, err := strconv.Atoi(p.Name()); err != nil {
			continue
		}
		path := "/proc/" + p.Name() + "/fd"
		files, err := os.ReadDir(path)
		if err != nil {
			if p.Name() == strconv.Itoa(os.Getpid()) {
				return nil, err
			}
			continue // exited or owned by another user
		}
		for _, fd := range files {
			target, err := os.Readlink(path + "/" + fd.Name())
			if err == nil && filepath.Dir(target) == dir {
				open[filepath.Base(target)] = true
			}
		}
	}
	return func(fi os.FileInfo) bool { return open[fi.Name()] }, nil
}

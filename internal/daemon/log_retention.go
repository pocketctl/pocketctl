package daemon

import (
	"context"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	bootLog   = "service-boot.log"
	bootLimit = 10 << 20
	logBudget = 200 << 20
)

var serveLogName = regexp.MustCompile(`^opencode-serve(-[0-9]+)?\.log$`)

// RunLogRetention runs on the daemon's background loop, never on the write path.
func (w *RotatingLogWriter) RunLogRetention(ctx context.Context, logger *slog.Logger) {
	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	runLogRetention(ctx, ticker.C, func(now time.Time) { w.cleanLogs(ctx, now, logger) })
}

func runLogRetention(ctx context.Context, ticks <-chan time.Time, clean func(time.Time)) {
	for now := time.Now(); ctx.Err() == nil; {
		clean(now)
		select {
		case <-ctx.Done():
			return
		case now = <-ticks:
		}
	}
}

// Use last modification rather than the date in the name: a panic trace may
// be appended to an old file long after the structured logger has rotated.
func logLifetime(name string) time.Duration {
	switch {
	case serveLogName.MatchString(name):
		return 7 * 24 * time.Hour
	case name == bootLog || name == bootLog+".1" || name == bootLog+".2":
		return 0
	case strings.HasPrefix(name, logPrefix+"-") && strings.HasSuffix(name, ".log"):
		date := strings.TrimSuffix(strings.TrimPrefix(name, logPrefix+"-"), ".log")
		if _, err := time.Parse(time.DateOnly, date); err == nil {
			return 30 * 24 * time.Hour
		}
	}
	return -1
}

type logCandidate struct {
	os.FileInfo
	expired bool
}

func (w *RotatingLogWriter) cleanLogs(ctx context.Context, now time.Time, logger *slog.Logger) {
	if err := w.pruneLogs(ctx, now, logger); err != nil && ctx.Err() == nil {
		logger.Warn("log cleanup skipped", "error", err)
	}
}

func (w *RotatingLogWriter) pruneLogs(ctx context.Context, now time.Time, logger *slog.Logger) error {
	info, err := os.Lstat(w.dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("log directory is not a plain directory")
	}
	root, err := os.OpenRoot(w.dir)
	if err != nil {
		return err
	}
	defer root.Close()
	candidates, total, needed, err := scanLogs(ctx, root, now)
	if err != nil || !needed {
		return err
	}
	inUse, err := openLogFiles(ctx, w.dir)
	if err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// The writer is a known open file. A missing descriptor means the process
	// snapshot cannot be trusted (for example, a restricted /proc mount).
	w.mu.Lock()
	current, err := root.Lstat(filepath.Base(w.pathFor(w.curDate)))
	w.mu.Unlock()
	if err != nil || !inUse(current) {
		return fmt.Errorf("cannot verify open daemon log")
	}

	if fi, err := root.Lstat(bootLog); err == nil && fi.Mode().IsRegular() && fi.Size() > bootLimit {
		if err := rotateBootLog(root, inUse); err != nil {
			logger.Warn("boot log rotation skipped", "error", err)
		}
		// Rotation changes archive names and may replace the second backup.
		// Recompute sizes and eviction order before enforcing the budget.
		candidates, total, _, err = scanLogs(ctx, root, now)
		if err != nil {
			return err
		}
	}
	// Expire first so the space released by short-lived serve logs counts
	// before we consider evicting any still-retained daemon history.
	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if a.expired != b.expired {
			return a.expired
		}
		return a.ModTime().Before(b.ModTime())
	})
	removed, failed := 0, 0
	for _, file := range candidates {
		if !file.expired && total <= logBudget {
			break
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		name := file.Name()
		if inUse(file.FileInfo) {
			continue
		}
		// Revalidate a stale scan, and serialize only the final operation on a
		// dated log with rotateLocked, never the directory or process scan.
		if strings.HasPrefix(name, logPrefix+"-") {
			w.mu.Lock()
			if name == filepath.Base(w.pathFor(w.startDate)) || name == filepath.Base(w.pathFor(w.curDate)) {
				w.mu.Unlock()
				continue
			}
			err = removeUnchangedLog(root, file.FileInfo)
			w.mu.Unlock()
		} else {
			err = removeUnchangedLog(root, file.FileInfo)
		}
		if err != nil {
			failed++
			if failed == 1 {
				logger.Warn("log removal failed", "error", err)
			}
			continue
		}
		total -= file.Size()
		removed++
	}
	if removed > 0 || failed > 0 || total > logBudget {
		logger.Info("log cleanup completed", "removed", removed, "failed", failed, "remaining_bytes", total, "over_budget", total > logBudget)
	}
	return nil
}

func scanLogs(ctx context.Context, root *os.Root, now time.Time) ([]logCandidate, int64, bool, error) {
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, 0, false, err
	}
	var candidates []logCandidate
	var total int64
	var needed bool
	for _, e := range entries {
		if ctx.Err() != nil {
			return nil, 0, false, ctx.Err()
		}
		age := logLifetime(e.Name())
		if age < 0 || !e.Type().IsRegular() {
			continue
		}
		fi, err := root.Lstat(e.Name())
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		total += fi.Size()
		if e.Name() == bootLog {
			needed = needed || fi.Size() > bootLimit
			continue
		}
		expired := age > 0 && fi.ModTime().Before(now.Add(-age))
		needed = needed || expired
		candidates = append(candidates, logCandidate{fi, expired})
	}
	return candidates, total, needed || total > logBudget, nil
}

func removeUnchangedLog(root *os.Root, old os.FileInfo) error {
	fi, err := root.Lstat(old.Name())
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() || !os.SameFile(fi, old) || fi.Size() != old.Size() || !fi.ModTime().Equal(old.ModTime()) {
		return fmt.Errorf("log changed during cleanup: %s", old.Name())
	}
	return root.Remove(old.Name())
}

func rotateBootLog(root *os.Root, inUse func(os.FileInfo) bool) error {
	var files [3]os.FileInfo
	names := [3]string{bootLog, bootLog + ".1", bootLog + ".2"}
	for i, name := range names {
		fi, err := root.Lstat(name)
		if os.IsNotExist(err) && i > 0 {
			continue
		}
		if err != nil {
			return err
		}
		if !fi.Mode().IsRegular() || inUse(fi) {
			return nil
		}
		files[i] = fi
	}
	if files[0].Size() <= bootLimit {
		return nil
	}

	if files[1] != nil {
		if err := root.Rename(names[1], names[2]); err != nil {
			return err
		}
	}
	if err := root.Rename(names[0], names[1]); err != nil {
		return err
	}
	f, err := root.OpenFile(bootLog, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return f.Close()
}

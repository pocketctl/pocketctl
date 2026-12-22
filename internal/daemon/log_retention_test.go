package daemon

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func retentionWriter(t *testing.T) *RotatingLogWriter {
	t.Helper()
	w, err := NewRotatingLogWriter(t.TempDir(), "daemon")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	return w
}

func putLog(t *testing.T, dir, name string, size int64, modified time.Time) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatal(err)
	}
	return path
}

func checkLog(t *testing.T, dir, name string, size int64) {
	t.Helper()
	info, err := os.Lstat(filepath.Join(dir, name))
	if size < 0 {
		if !os.IsNotExist(err) {
			t.Errorf("%s should be gone, stat error %v", name, err)
		}
	} else if err != nil || info.Size() != size {
		t.Errorf("%s: want %d bytes, got %v (%v)", name, size, info, err)
	}
}

func TestLogRetentionAgeAndScope(t *testing.T) {
	w := retentionWriter(t)
	now := time.Now().Truncate(time.Second)
	cases := []struct {
		name   string
		days   int
		remove bool
	}{
		{"daemon-2000-01-01.log", 31, true},
		{"daemon-2000-01-02.log", 30, false},
		{"opencode-serve-942.log", 8, true},
		{"opencode-serve-1.log", 7, false},
		{"opencode-serve.log", 8, true},
		{"daemon-2000-02-30.log", 99, false},
		{"daemon-personal.log", 99, false},
		{"opencode-serve-manual.log", 99, false},
		{"other.log", 99, false},
	}
	for _, c := range cases {
		putLog(t, w.dir, c.name, 10, now.Add(-time.Duration(c.days)*24*time.Hour))
	}
	if err := os.Mkdir(filepath.Join(w.dir, "opencode-serve-2.log"), 0700); err != nil {
		t.Fatal(err)
	}
	target := putLog(t, t.TempDir(), "outside", 45, now.Add(-99*24*time.Hour))
	link := filepath.Join(w.dir, "opencode-serve-3.log")
	linked := os.Symlink(target, link) == nil
	w.cleanLogs(t.Context(), now, slog.Default())
	for _, c := range cases {
		size := int64(10)
		if c.remove {
			size = -1
		}
		checkLog(t, w.dir, c.name, size)
	}
	if st, err := os.Stat(filepath.Join(w.dir, "opencode-serve-2.log")); err != nil || !st.IsDir() {
		t.Error("lost directory")
	}
	if linked {
		if _, err := os.Readlink(link); err != nil {
			t.Error(err)
		}
	}
	checkLog(t, filepath.Dir(target), "outside", 45)
}

func TestLogRetentionQuotaAndOpenFiles(t *testing.T) {
	w := retentionWriter(t)
	now := time.Now()
	open := putLog(t, w.dir, "opencode-serve-111.log", 100<<20, now.Add(-9*24*time.Hour))
	f, err := os.OpenFile(open, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	putLog(t, w.dir, "daemon-2000-01-01.log", 55<<20, now.Add(-72*time.Hour))
	putLog(t, w.dir, "opencode-serve-22.log", 50<<20, now.Add(-48*time.Hour))
	putLog(t, w.dir, "daemon-2000-01-02.log", 40<<20, now.Add(-24*time.Hour))
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "opencode-serve-111.log", 100<<20)
	checkLog(t, w.dir, "daemon-2000-01-01.log", -1)
	checkLog(t, w.dir, "opencode-serve-22.log", 50<<20)
	checkLog(t, w.dir, "daemon-2000-01-02.log", 40<<20)
	f.Close()
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "opencode-serve-111.log", -1)
}

func TestLogRetentionBootRotation(t *testing.T) {
	w := retentionWriter(t)
	now := time.Now()
	putLog(t, w.dir, "service-boot.log.2", 22, now)
	putLog(t, w.dir, "service-boot.log.1", 11, now)
	putLog(t, w.dir, "service-boot.log", 10<<20, now)
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "service-boot.log", 10<<20)
	putLog(t, w.dir, "service-boot.log", 10<<20+1, now)
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "service-boot.log", 0)
	checkLog(t, w.dir, "service-boot.log.1", 10<<20+1)
	checkLog(t, w.dir, "service-boot.log.2", 11)
	checkLog(t, w.dir, "service-boot.log.3", -1)
}

func TestLogRetentionProtectsStartAndCurrent(t *testing.T) {
	w := retentionWriter(t)
	first := w.CurrentPath()
	now := time.Now().Add(60 * 24 * time.Hour)
	if err := w.rotateLocked(now); err != nil {
		t.Fatal(err)
	}
	putLog(t, w.dir, "opencode-serve-44.log", 12, now.Add(-10*24*time.Hour))
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, filepath.Base(first), 0)
	checkLog(t, w.dir, filepath.Base(w.CurrentPath()), 0)
	checkLog(t, w.dir, "opencode-serve-44.log", -1)
}

func TestLogRetentionSchedule(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ticks := make(chan time.Time, 1)
	ticks <- time.Now().Add(24 * time.Hour)
	calls := 0
	runLogRetention(ctx, ticks, func(now time.Time) {
		calls++
		if calls == 2 {
			cancel()
		}
	})
	if calls != 2 {
		t.Errorf("want startup and daily cleanup, got %d runs", calls)
	}
}

func TestLogRetentionBudgetAfterRotation(t *testing.T) {
	w := retentionWriter(t)
	now := time.Now()
	putLog(t, w.dir, "service-boot.log", 201<<20, now.Add(-time.Hour))
	putLog(t, w.dir, "daemon-2000-01-01.log", 25, now)
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "service-boot.log", 0)
	checkLog(t, w.dir, "service-boot.log.1", -1)
	checkLog(t, w.dir, "daemon-2000-01-01.log", 25)
}

func TestLogRetentionOpenBootLog(t *testing.T) {
	w := retentionWriter(t)
	now := time.Now()
	path := putLog(t, w.dir, "service-boot.log", 11<<20, now)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	w.cleanLogs(t.Context(), now, slog.Default())
	checkLog(t, w.dir, "service-boot.log", 11<<20)
	checkLog(t, w.dir, "service-boot.log.1", -1)
}

func TestLogRetentionRejectsChangedFile(t *testing.T) {
	dir := t.TempDir()
	path := putLog(t, dir, "opencode-serve-123.log", 10, time.Now())
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	original, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 99); err != nil {
		t.Fatal(err)
	}
	if err := removeUnchangedLog(root, original); err == nil {
		t.Error("removed a log modified since scan")
	}
	checkLog(t, dir, original.Name(), 99)
}

package session

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/pocketctl/pocketctl/internal/platform"
)

func TestCodexResourceStatusCountsDistinctPrivateFiles(t *testing.T) {
	dir := t.TempDir()
	obj := filepath.Join(dir, "codex-terminal-releases", "objects", "release")
	legacy := filepath.Join(dir, "codex-terminal-clients", "home", "1")
	for _, d := range []string{obj, legacy} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	blob := filepath.Join(obj, "image")
	if err := os.WriteFile(blob, []byte("release"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(blob, filepath.Join(legacy, "same-image")); err != nil {
		t.Skipf("hard links unavailable: %v", err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(dir, filepath.Join(legacy, "external")); err != nil {
			t.Fatal(err)
		}
	}
	size, err := codexCacheBytes(context.Background(), dir)
	if err != nil || size != 7 {
		t.Fatalf("size %d, err %v", size, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := codexCacheBytes(ctx, dir); err == nil {
		t.Fatal("canceled measurement returned a complete count")
	}
}

func TestCodexResourceStatusMemoryChecksProcessBirth(t *testing.T) {
	id, err := platform.ProcessStartIdentity(os.Getpid())
	if err != nil {
		t.Skipf("process identity unavailable: %v", err)
	}
	if v := codexResidentBytes(context.Background(), os.Getpid(), id+"reused"); v != nil {
		t.Fatal("read RSS for a reused PID")
	}
	if v := codexResidentBytes(context.Background(), os.Getpid(), id); v == nil || *v == 0 {
		t.Fatalf("RSS unavailable for current process: %v", v)
	}
}

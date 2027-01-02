//go:build darwin || linux

package main

import (
	"fmt"
	"golang.org/x/sys/unix"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPilotFileBytes(t *testing.T) {
	root := t.TempDir()
	var st unix.Stat_t
	if err := unix.Stat(root, &st); err != nil {
		t.Fatal(err)
	}
	g := fileEnrollment{Host: "host", Workspace: fmt.Sprintf("host:%d:%d", st.Dev, st.Ino), Base: map[string]string{"old": fileDigest([]byte("before")), "new": "", "gone": fileDigest([]byte("gone"))}}
	write := func(name, s string) {
		if err := os.WriteFile(filepath.Join(root, name), []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	write(".git/HEAD", strings.Repeat("a", 40))
	write("old", "before")
	write("new", "猫")
	a, e := fileSnapshot(root, g)
	if e != nil || a.Manifest.Files[0].Op != "delete" || a.Manifest.Files[1].Op != "add" || a.Manifest.Files[1].Bytes != 3 || a.Manifest.Files[2].Op != "unchanged" {
		t.Fatal(a, e)
	}
	write("old", "after")
	b, e := fileSnapshot(root, g)
	if e != nil || a.Version == b.Version || b.Manifest.Files[2].Op != "modify" {
		t.Fatal(b, e)
	}
	if _, e := fileSnapshot(t.TempDir(), g); e == nil {
		t.Fatal("replaced")
	}
	if e := os.Symlink("old", filepath.Join(root, "sym")); e != nil {
		t.Fatal(e)
	}
	if e := os.Link(filepath.Join(root, "new"), filepath.Join(root, "hard")); e != nil {
		t.Fatal(e)
	}
	write("large", strings.Repeat("x", 20001))
	for _, name := range []string{"sym", "hard", "../old", ".git/HEAD", "./old", "large", "/old", "missing"} {
		g.Base = map[string]string{name: ""}
		if _, e := fileSnapshot(root, g); e == nil {
			t.Fatal(name)
		}
	}
}

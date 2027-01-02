//go:build darwin || linux

package workspacelite

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func localScope(t *testing.T, root string, base map[string]string) FileScope {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(root, &st); err != nil {
		t.Fatal(err)
	}
	return FileScope{Root: root, Host: "r5-c", Workspace: fmt.Sprintf("r5-c:%d:%d", st.Dev, st.Ino), Base: base}
}
func sampleWrite(t *testing.T, path, data string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}
func sampleAllowed() bool { return true }

func TestSampleFiles(t *testing.T) {
	g, _ := fixture(t)
	root := g.Repos[0].Path
	path := root + "/a"
	sampleWrite(t, path, "猫")
	sampleWrite(t, root+"/b", "")
	sampleWrite(t, root+"/c", "")
	empty := sampleSum(nil)
	s := localScope(t, root, map[string]string{"d": empty, "c": empty, "b": "", "a": empty})
	read := func() FilePacket {
		p, e := SampleFiles(t.Context(), s, sampleAllowed)
		if e != nil {
			t.Fatal(e)
		}
		return p
	}
	p := read()
	if p.Manifest.Head != run(t, root, "", "rev-parse", "HEAD") || p.Manifest.Files[0].Bytes != 3 {
		t.Fatal(p)
	}
	for i, op := range []string{"modify", "add", "unchanged", "delete"} {
		if p.Manifest.Files[i].Op != op {
			t.Fatal(p)
		}
	}
	data, _ := json.Marshal(p)
	if strings.Contains(string(data), "text") || strings.Contains(string(data), root) {
		t.Fatal("private data")
	}
	s.Preview = true
	if x := read(); x.Version != p.Version || len(x.Text) != 4 || x.Text[0] != "猫" {
		t.Fatal(x)
	}
	sampleWrite(t, path, "猫猫")
	if read().Version == p.Version {
		t.Fatal("dirty edit")
	}
	old := read()
	advance(t, root, "new")
	if read().Version == old.Version {
		t.Fatal("head")
	}
	for _, when := range []int{1, 2, 3} {
		n := 0
		got, e := SampleFiles(t.Context(), s, func() bool { n++; return n != when })
		if e != ErrDenied || got.Version != "" || got.Text != nil {
			t.Fatal("revoked")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, e := SampleFiles(ctx, s, sampleAllowed); e != ErrDenied {
		t.Fatal("offline")
	}
	n := 0
	if _, e := SampleFiles(t.Context(), s, func() bool {
		n++
		if n == 2 {
			sampleWrite(t, path, "changed")
		}
		return true
	}); e != ErrChanged {
		t.Fatal("race", e)
	}
	n = 0
	if _, e := SampleFiles(t.Context(), s, func() bool {
		n++
		if n == 2 {
			if err := os.Rename(root, root+"-old"); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
		}
		return true
	}); e != ErrDenied {
		t.Fatal("root replacement", e)
	}
}

func TestSampleReject(t *testing.T) {
	g, _ := fixture(t)
	root := g.Repos[0].Path
	sampleWrite(t, root+"/ok", "ok")
	sampleWrite(t, root+"/nul", "\x00")
	sampleWrite(t, root+"/large", strings.Repeat("x", 20001))
	for _, e := range []error{os.Symlink(root+"/ok", root+"/alias"), os.Symlink(root, root+"/link"), os.Link(root+"/nul", root+"/hard"), unix.Mkfifo(root+"/pipe", 0600)} {
		if e != nil {
			t.Fatal(e)
		}
	}
	for _, name := range []string{"../ok", "/ok", "a/../ok", "./ok", ".Git/HEAD", "alias", "link/ok", "hard", "pipe", "large", "missing", "a//b"} {
		s := localScope(t, root, map[string]string{name: ""})
		if _, e := SampleFiles(t.Context(), s, sampleAllowed); e != ErrDenied {
			t.Errorf("allowed %q", name)
		}
	}
	s := localScope(t, root, map[string]string{"ok": ""})
	s.Root = root + "/link"
	if _, e := SampleFiles(t.Context(), s, sampleAllowed); e != ErrDenied {
		t.Fatal("root symlink")
	}
	s.Root = root
	sampleWrite(t, root+"/.git/HEAD", "ref: refs/heads/../../../ok\n")
	if _, e := SampleFiles(t.Context(), s, sampleAllowed); e != ErrDenied {
		t.Fatal("ref traversal")
	}
}

// Opt-in, local-only verification of the two files in an isolated C checkout.
// The caller supplies a pinned commit. Output contains measurements only.
func TestPocketCtlSample(t *testing.T) {
	root := os.Getenv("PCTL_R5_C_COPY")
	if root == "" {
		t.Skip("requires private PocketCtl copy")
	}
	expected := os.Getenv("PCTL_R5_C_HEAD")
	if !fullSHA.MatchString(expected) || !canonical(root) || filepath.Dir(root) != os.Getenv("TMPDIR") {
		t.Fatal("invalid test copy")
	}
	base := map[string]string{"internal/workspacelite/sample_unix.go": "", "internal/workspacelite/sample_unix_test.go": ""}
	s := localScope(t, root, base)
	p, e := SampleFiles(t.Context(), s, sampleAllowed)
	if e != nil || p.Manifest.Head != expected || p.Manifest.Head != run(t, root, "", "rev-parse", "HEAD^{commit}") {
		t.Fatal(e)
	}
	for _, f := range p.Manifest.Files {
		if f.Op != "add" || f.SHA != sampleSum([]byte(run(t, root, "", "show", expected+":"+f.Path)+"\n")) {
			t.Fatal(f.Path)
		}
	}
	raw, e := json.Marshal(p)
	if e != nil || os.WriteFile(filepath.Join(os.Getenv("TMPDIR"), "pocketctl.json"), raw, 0600) != nil {
		t.Fatal("export")
	}
	t.Log(p.Manifest.Head, p.Version)
}

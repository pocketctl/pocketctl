package workspacelite

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pocketctl/pocketctl/internal/session"
)

func run(t *testing.T, dir, input string, args ...string) string {
	t.Helper()
	c := exec.Command("git", args...)
	c.Dir = dir
	c.Stdin = strings.NewReader(input)
	c.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"}
	out, e := c.CombinedOutput()
	if e != nil {
		t.Fatal(e, string(out))
	}
	return strings.TrimSpace(string(out))
}
func advance(t *testing.T, path, msg string) {
	tree := run(t, path, "", "mktree")
	who := "Fixture <fixture@example.invalid> 1700000000 +0000"
	sha := run(t, path, "tree "+tree+"\nauthor "+who+"\ncommitter "+who+"\n\n"+msg+"\n", "hash-object", "-t", "commit", "-w", "--stdin")
	run(t, path, "", "update-ref", "HEAD", sha)
}
func fixture(t *testing.T) (*Grant, Resolver) {
	root, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	p, e := session.NewCwdPolicy([]string{root})
	if e != nil {
		t.Fatal(e)
	}
	g := &Grant{Binding: Binding{ID: "ws1", Requirement: "REQ-42", Title: "Inventory sync", Daemon: "host-a", Session: "main-a", Root: root, Environment: "qa", Revision: "1"}, Host: "host-a", SessionID: "main-a", SessionCwd: root, User: "u", Policy: p, Read: true, ManagedWorkspaceWrite: true, DedicatedRoot: true, Invoke: true, TestEnvironment: true, Skills: map[string]string{"skill:ci": "query", "skill:qa": "test"}}
	for _, id := range []string{"api", "web"} {
		path := filepath.Join(root, id)
		origin := fmt.Sprintf("https://gitlab.invalid/demo/%s.git", id)
		run(t, root, "", "init", "-q", "-b", "main", path)
		run(t, path, "", "remote", "add", "origin", origin)
		advance(t, path, id)
		g.Repos = append(g.Repos, Repo{id, path, "main", origin})
	}
	return g, func(context.Context, string, string) (Grant, error) { return *g, nil }
}
func TestCheck(t *testing.T) {
	g, r := fixture(t)
	ctx := t.Context()
	read := func() Snapshot {
		s, e := r.Check(ctx, "u", "ws1")
		if e != nil {
			t.Fatal(e)
		}
		return s
	}
	s := read()
	if len(s.Versions) != 2 {
		t.Fatal(s)
	}
	for _, v := range s.Versions {
		if v.State != "ready" || len(v.Commit) != 40 || v.Tree != "clean" {
			t.Fatal(v)
		}
	}
	path := g.Repos[0].Path
	advance(t, path, "v2")
	if read().Token == s.Token {
		t.Fatal("unchanged token")
	}
	if e := os.WriteFile(filepath.Join(path, "dirty"), []byte("x"), 0600); e != nil {
		t.Fatal(e)
	}
	if read().Versions[0].Tree != "dirty" {
		t.Fatal("dirty")
	}
	run(t, path, "", "switch", "-qc", "other")
	if read().Versions[0].State != "branch_mismatch" {
		t.Fatal("branch")
	}
	run(t, path, "", "remote", "set-url", "origin", "https://gitlab.invalid/other")
	if read().Versions[0].State != "identity_mismatch" {
		t.Fatal("identity")
	}
	g.Repos[0].Path = filepath.Join(g.Root, "absent")
	if read().Versions[0].State != "missing" {
		t.Fatal("missing")
	}
	if e := os.Symlink(t.TempDir(), g.Repos[0].Path); e != nil {
		t.Fatal(e)
	}
	if read().Versions[0].State != "denied" {
		t.Fatal("symlink")
	}
}
func TestDenied(t *testing.T) {
	g, r := fixture(t)
	for i, change := range []func(){func() { g.Host = "b" }, func() { g.SessionID = "other" }, func() { g.Read = false }, func() { g.DedicatedRoot = false }, func() { g.ManagedWorkspaceWrite = false }, func() { g.Repos[0].Path = t.TempDir() }, func() { g.Repos[0] = g.Repos[1] }, func() { g.Policy = nil }} {
		old := *g
		old.Repos = append([]Repo{}, g.Repos...)
		change()
		if _, e := r.Check(t.Context(), "u", "ws1"); e != ErrDenied {
			t.Fatalf("case %d", i)
		}
		*g = old
	}
}

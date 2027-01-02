package workspacelite

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/pocketctl/pocketctl/internal/session"
)

// The child exits inside Dispatch, after the simulated side effect but before
// returning any acknowledgment. No deferred Close or recovery path is run.
func TestProcessRestart(t *testing.T) {
	const marker = "PCTL_TEST_CRASH_BOUNDARY"
	if os.Getenv(marker) == "child" {
		var c Call
		if err := json.NewDecoder(os.Stdin).Decode(&c); err != nil {
			t.Fatal(err)
		}
		dir, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		root := filepath.Join(filepath.Dir(dir), "demand")
		policy, err := session.NewCwdPolicy([]string{root})
		if err != nil {
			t.Fatal(err)
		}
		g := Grant{Binding: Binding{ID: "ws1", Requirement: "REQ-42", Title: "Inventory sync", Daemon: "host-a", Session: "main-a", Root: root, Environment: "qa", Revision: "1"}, Host: "host-a", SessionID: "main-a", SessionCwd: root, User: "u", Policy: policy, Read: true, ManagedWorkspaceWrite: true, DedicatedRoot: true, Invoke: true, TestEnvironment: true, Skills: map[string]string{"skill:qa": "test"}}
		for _, id := range []string{"api", "web"} {
			g.Repos = append(g.Repos, Repo{id, filepath.Join(root, id), "main", "https://gitlab.invalid/demo/" + id + ".git"})
		}
		s := Service{Resolve: func(context.Context, string, string) (Grant, error) { return g, nil }, Catalog: localCatalog{{Name: "qa", Kind: "skill", ID: "skill:qa"}}, Journal: dir}
		s.Dispatch = func(_ context.Context, call Call) error {
			f, e := os.OpenFile("executed", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if e != nil {
				t.Fatal(e)
			}
			if _, e = f.WriteString(call.Fingerprint()); e != nil {
				t.Fatal(e)
			}
			if e = f.Sync(); e != nil {
				t.Fatal(e)
			}
			os.Exit(73)
			return nil
		}
		_, err = s.Confirm(t.Context(), "u", c.Selection, c.Fingerprint())
		t.Fatal("did not reach dispatch", err)
	}
	g, s, _ := pilot(t)
	base, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	root := filepath.Join(base, "demand")
	s.Journal = filepath.Join(base, "journal")
	for _, dir := range []string{root, s.Journal} {
		if e = os.Mkdir(dir, 0700); e != nil {
			t.Fatal(e)
		}
	}
	for i, r := range g.Repos {
		dest := filepath.Join(root, r.ID)
		if e = os.CopyFS(dest, os.DirFS(r.Path)); e != nil {
			t.Fatal(e)
		}
		g.Repos[i].Path = dest
	}
	g.Root, g.SessionCwd = root, root
	g.Policy, e = session.NewCwdPolicy([]string{root})
	if e != nil {
		t.Fatal(e)
	}
	c := previewTest(t, s, "process-crash")
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestProcessRestart$")
	cmd.Dir = s.Journal
	cmd.Env = []string{marker + "=child", "PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.TempDir()}
	b, e := json.Marshal(c)
	if e != nil {
		t.Fatal(e)
	}
	cmd.Stdin = bytes.NewReader(b)
	output, e := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(e, &exit) || exit.ExitCode() != 73 {
		t.Fatalf("child %v: %s", e, output)
	}
	effect, e := os.ReadFile(filepath.Join(s.Journal, "executed"))
	if e != nil || string(effect) != c.Fingerprint() {
		t.Fatal("missing side effect", e)
	}
	s.Dispatch = func(context.Context, Call) error { t.Fatal("duplicate dispatch after restart"); return nil }
	if got := sendTest(t, s, c); got.Stage != "result_unknown" {
		t.Fatal(got)
	}
	next := c
	next.Request = "other"
	if _, e = s.Confirm(t.Context(), "u", next.Selection, next.Fingerprint()); e != duplicate {
		t.Fatal(e)
	}
	ids, e := s.History(t.Context(), "u", "ws1")
	if e != nil || len(ids) != 1 || ids[0] != c.Request {
		t.Fatal(ids, e)
	}
}

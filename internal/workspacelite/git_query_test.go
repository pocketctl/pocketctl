package workspacelite

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func fixedHost(t *testing.T) (Host, *Access, *managedFixture) {
	t.Helper()
	h, a, rt, _ := hostPilot(t)
	// Independent histories, paths and refs. No change to an existing checkout.
	run(t, a.Repos[1].Path, "", "switch", "-qc", "feature/inventory-ui")
	a.Repos[1].Branch = "feature/inventory-ui"
	q, e := NewGitQuery("skill:version", h.Policy, h.Journal)
	if e != nil {
		t.Fatal(e)
	}
	rt.localCatalog = localCatalog{{Name: "local-version", ID: "skill:version", Kind: "skill"}}
	a.Queries = map[string]bool{"skill:version": true}
	h.Runtime = immutableRuntime{rt}
	h.Query = q
	h.Events = q.Events()
	return h, a, rt
}

func versionPreview(t *testing.T, h Host) (*Client, Call) {
	t.Helper()
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	snap, e := b.Check(ctx, "ws1")
	if e != nil || len(snap.Versions) != 2 || snap.Versions[0].Commit == snap.Versions[1].Commit || snap.Versions[0].Actual == snap.Versions[1].Actual || snap.Versions[1].CheckedAt == "" {
		t.Fatal(snap, e)
	}
	c, e := b.Preview(ctx, Selection{"ws1", snap.Token, "web", "skill:version", "r4-c-request"})
	if e != nil {
		t.Fatal(e)
	}
	return b, c
}
func TestFixedQueryRestart(t *testing.T) {
	h, a, rt := fixedHost(t)
	b, c := versionPreview(t, h)
	ctx := t.Context()
	q := h.Query.(*GitQuery)
	if _, e := q.observe(ctx, c); e == nil {
		t.Fatal("preview executed")
	}
	if e := q.QueryReadOnly(ctx, BoundTurn{Call: c}); e != ErrDenied {
		t.Fatal("missing admission")
	}
	if _, e := b.Confirm(ctx, c.Selection, "old"); e != ErrChanged {
		t.Fatal(e)
	}
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, e := b.Confirm(ctx, c.Selection, c.Fingerprint())
			if e != nil {
				t.Error(e)
			}
		}()
	}
	wg.Wait()
	got, e := b.Read(ctx, c.Workspace, c.Request)
	if e != nil || got.Stage != "returned" || got.Source != "tool_event" || got.Proof == nil {
		t.Fatal(got, e)
	}
	p := got.Proof
	if p.Tool != "passed" || p.ObservedSHA != c.Target.Commit || p.Turn != "" || p.Event != "" || p.Pipeline != "" || p.Platform != "" || p.StartedAt == "" || p.FinishedAt == "" {
		t.Fatal(p)
	}
	next, e := NewGitQuery(q.entry, h.Policy, h.Journal)
	if e != nil {
		t.Fatal(e)
	}
	h.Query = next
	h.Events = next.Events()
	restarted, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	a.Invoke = false
	repeat, e := restarted.Confirm(ctx, c.Selection, c.Fingerprint())
	if e != nil || repeat.Proof == nil || repeat.Proof.CallID != p.CallID {
		t.Fatal(repeat, e)
	}
	ids, e := restarted.History(ctx, c.Workspace)
	if e != nil || len(ids) != 1 {
		t.Fatal(ids, e)
	}
	rt.info.Status = "exited"
	if _, e := restarted.Read(ctx, c.Workspace, c.Request); e != ErrDenied {
		t.Fatal(e)
	}
}
func TestVersionFences(t *testing.T) {
	h, a, _ := fixedHost(t)
	ctx := t.Context()
	b, c := versionPreview(t, h)
	deny := func() {
		t.Helper()
		if _, e := b.Confirm(ctx, c.Selection, c.Fingerprint()); e == nil {
			t.Fatal("stale request admitted")
		}
	}
	a.Revision = "2"
	deny()
	a.Revision = "1"
	a.Read = false
	deny()
	a.Read = true
	orig := a.Repos[1].Origin
	a.Repos[1].Origin = "git@gitlab.invalid:demo/api.git"
	if _, e := b.Check(ctx, a.ID); e != ErrDenied {
		t.Fatal("duplicate origin", e)
	}
	a.Repos[1].Origin = orig
	dir := a.Repos[1].Path
	if e := os.Rename(dir, dir+"-old"); e != nil {
		t.Fatal(e)
	}
	if e := os.CopyFS(dir, os.DirFS(dir+"-old")); e != nil {
		t.Fatal(e)
	}
	deny()
	snap, e := b.Check(ctx, a.ID)
	if e != nil || snap.Versions[1].DirectoryID == c.Target.DirectoryID || snap.Versions[1].Commit != c.Target.Commit {
		t.Fatal(e, snap)
	}
	if e = os.WriteFile(filepath.Join(dir, "local.txt"), []byte("local"), 0600); e != nil {
		t.Fatal(e)
	}
	snap, e = b.Check(ctx, a.ID)
	if e != nil || snap.Versions[1].Tree != "dirty" || snap.Versions[0].Tree != "clean" {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(dir, ".git", "commondir"), []byte("../other"), 0600); e != nil {
		t.Fatal(e)
	}
	snap, e = b.Check(ctx, a.ID)
	if e != nil || snap.Versions[1].State != "denied" || snap.Versions[0].State != "ready" {
		t.Fatal(e)
	}
}

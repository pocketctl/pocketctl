//go:build darwin || linux

package workspacelite

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRepositorySamples(t *testing.T) {
	ctx := t.Context()
	h, a, rt := fixedHost(t)
	h.Test = nil
	h.Daemon = "r5-c"
	a.Daemon = h.Daemon
	a.Revision = "r5-c-v1"
	defer func() { a.Read = false }()
	c, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	scopes := map[string]FileScope{}
	for _, r := range a.Repos {
		sampleWrite(t, r.Path+"/item", r.ID)
		scopes[r.ID] = localScope(t, r.Path, map[string]string{"item": ""})
	}
	read := func(repo string) RepositorySample {
		got, e := c.SampleRepository(ctx, a.ID, repo, scopes[repo], sampleAllowed)
		if e != nil {
			t.Fatal(e)
		}
		data, _ := json.Marshal(got)
		if strings.Contains(string(data), a.Root) || got.Files.Text != nil || got.Commit != got.Files.Manifest.Head {
			t.Fatal("unsafe sample")
		}
		return got
	}
	api, web := read("api"), read("web")
	if api.Commit == web.Commit || api.Branch == web.Branch || api.Snapshot != web.Snapshot || api.RepositoryStatus(nil) != "material_only" || api.RepositoryStatus(&api) != "current" {
		t.Fatal("bad pairing")
	}
	bad := api
	bad.Files.Manifest.Head = web.Commit
	if bad.RepositoryStatus(&api) != "material_only" {
		t.Fatal("mismatched manifest")
	}
	if os.Getenv("PCTL_R5_C_EXPORT") == "1" {
		for name, obj := range map[string]any{"api": api.Files, "web": web.Files, "pair": []RepositorySample{api, web}} {
			data, err := json.Marshal(obj)
			if err != nil || os.WriteFile(filepath.Join(os.Getenv("TMPDIR"), name+".json"), data, 0600) != nil {
				t.Fatal("export")
			}
		}
	}
	sampleWrite(t, scopes["api"].Root+"/item", "second edit")
	changed := read("api")
	if changed.Snapshot != api.Snapshot || changed.RepositoryStatus(&api) != "stale" || read("web").RepositoryStatus(&web) != "current" {
		t.Fatal("dirty-to-dirty change missed")
	}
	for _, tc := range []struct {
		scope FileScope
		live  func() bool
	}{
		{scopes["web"], sampleAllowed},
		{scopes["api"], func() bool { return false }},
		{scopes["api"], nil},
	} {
		if _, e := c.SampleRepository(ctx, a.ID, "api", tc.scope, tc.live); e != ErrDenied {
			t.Fatal("access", e)
		}
	}
	// Authorization closure pins the original connection at request creation.
	connection := 1
	old := func() bool { return connection == 1 }
	connection++
	if _, e := c.SampleRepository(ctx, a.ID, "api", scopes["api"], old); e != ErrDenied {
		t.Fatal("obsolete connection")
	}
	if _, e := c.SampleRepository(ctx, a.ID, "api", scopes["api"], func() bool { return connection == 2 }); e != nil {
		t.Fatal(e)
	}
	rt.info.Status = "exited"
	if _, e := c.SampleRepository(ctx, a.ID, "api", scopes["api"], sampleAllowed); e != ErrDenied {
		t.Fatal("offline")
	}
	rt.info.Status = "idle"
	a.Read = false
	if _, e := c.SampleRepository(ctx, a.ID, "api", scopes["api"], sampleAllowed); e != ErrDenied {
		t.Fatal("revoked")
	}
}

func TestQueryAfterDispatch(t *testing.T) {
	ctx := t.Context()
	h, a, _ := fixedHost(t)
	h.Test = nil
	c, preview := versionPreview(t, h)
	s := preview.Selection
	s.Request = "r5-c-git"
	call, e := c.Preview(ctx, s)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = c.Confirm(ctx, s, call.Fingerprint()); e != nil {
		t.Fatal(e)
	}
	r, e := c.Read(ctx, s.Workspace, s.Request)
	if e != nil || r.Stage != "returned" || r.Proof == nil || r.Proof.Tool != "passed" || r.Proof.ObservedSHA != call.Target.Commit || r.Proof.Platform != "" || r.Proof.Maven != "" {
		t.Fatal("missing actual tool receipt", e)
	}
	t.Log("fixed Git", r.Proof.ObservedSHA, r.Proof.Tool, r.Source, r.Verification)
	advance(t, call.Target.Path, "after dispatch")
	r, e = c.Read(ctx, s.Workspace, s.Request)
	if e != nil || r.Verification != "stale" || r.Proof != nil {
		t.Fatal("old proof", e)
	}
	a.Read = false
	if _, e = c.Read(ctx, s.Workspace, s.Request); e != ErrDenied {
		t.Fatal("revoked", e)
	}
}

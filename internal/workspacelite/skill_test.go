package workspacelite

import (
	"context"
	"errors"
	"github.com/pocketctl/pocketctl/internal/protocol"

	"path/filepath"

	"testing"
)

type localCatalog []protocol.CommandItem

func (l localCatalog) CodexInvocations(context.Context, string) ([]protocol.CommandItem, error) {
	return l, nil
}
func pilot(t *testing.T) (*Grant, Service, Selection) {
	g, r := fixture(t)
	dir, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	svc := Service{Resolve: r, Journal: dir, Catalog: localCatalog{{Name: "ci", Kind: "skill", ID: "skill:ci"}, {Name: "qa", Kind: "skill", ID: "skill:qa"}, {Name: "unlisted", Kind: "skill", ID: "skill:other"}}, Dispatch: func(context.Context, Call) error { return nil }}
	s, e := r.Check(t.Context(), "u", "ws1")
	if e != nil {
		t.Fatal(e)
	}
	return g, svc, Selection{"ws1", s.Token, "api", "skill:ci", "req1"}
}
func evidence(c Call) Proof {
	return Proof{Request: c.Request, Session: c.Session, Entry: c.Entry, Repo: c.Repository, Branch: c.Target.Actual, Commit: c.Target.Commit, Environment: c.Environment, Turn: "turn1", Event: "event1"}
}
func TestStages(t *testing.T) {
	ctx := t.Context()
	g, s, q := pilot(t)
	c, e := s.Preview(ctx, "u", q)
	if e != nil {
		t.Fatal(e)
	}
	if c.NativeInput().InvocationID != q.Entry || c.NativeInput().SessionID != g.Session {
		t.Fatal("native input")
	}
	if _, e = s.Confirm(ctx, "u", q, "other"); e != ErrChanged {
		t.Fatal(e)
	}
	res, e := s.Confirm(ctx, "u", q, c.Fingerprint())
	if e != nil || res.Stage != "requested" {
		t.Fatal(e, res)
	}
	if again, err := s.Confirm(ctx, "u", q, c.Fingerprint()); err != nil || again.Stage != "requested" || again.Call != res.Call {
		t.Fatal(e)
	}
	ids, err := s.History(ctx, "u", "ws1")
	if err != nil || len(ids) != 1 || ids[0] != "req1" {
		t.Fatal(ids, err)
	}
	if _, err = s.History(ctx, "other", "ws1"); err != ErrDenied {
		t.Fatal(err)
	}
	p := evidence(c)
	s.Observe = func(context.Context, Call) (Proof, error) { return p, nil }
	read := func(stage, verification string) {
		t.Helper()
		r, e := s.Read(ctx, "u", "ws1", "req1")
		if e != nil || r.Stage != stage || r.Verification != verification {
			t.Fatal(e, r)
		}
	}
	read("received", "unverified")
	p.CallID = "tool-1"
	read("started", "unverified")
	p.Tool = "passed"
	p.Platform = "passed"
	read("returned", "unverified")
	p.Pipeline = "ci-42"
	read("platform", "host_observed")
	p.Commit = "wrong"
	read("result_unknown", "unverified")
	p.Commit = c.Target.Commit
	g.Invoke = false
	read("platform", "host_observed")
	advance(t, g.Repos[0].Path, "new")
	read("result_unknown", "stale")
	g.Read = false
	if _, e = s.Read(ctx, "u", "ws1", "req1"); e != ErrDenied {
		t.Fatal(e)
	}
}
func TestUnknownTestAction(t *testing.T) {
	ctx := t.Context()
	g, s, q := pilot(t)
	q.Entry = "skill:qa"
	g.TestEnvironment = false
	if _, e := s.Preview(ctx, "u", q); e != unavailable {
		t.Fatal(e)
	}
	g.TestEnvironment = true
	count := 0
	s.Dispatch = func(context.Context, Call) error { count++; return errors.New("lost") }
	c, e := s.Preview(ctx, "u", q)
	if e != nil {
		t.Fatal(e)
	}
	res, e := s.Confirm(ctx, "u", q, c.Fingerprint())
	if e != nil || res.Stage != "result_unknown" {
		t.Fatal(e, res)
	}
	q.Request = "req2"
	c, e = s.Preview(ctx, "u", q)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Confirm(ctx, "u", q, c.Fingerprint()); e != duplicate || count != 1 {
		t.Fatal(e, count)
	}
}
func TestUnavailableAndChanged(t *testing.T) {
	ctx := t.Context()
	g, s, q := pilot(t)
	c, e := s.Preview(ctx, "u", q)
	if e != nil {
		t.Fatal(e)
	}
	s.Catalog.(localCatalog)[0].Unavailable = "disabled"
	if _, e = s.Confirm(ctx, "u", q, c.Fingerprint()); e != unavailable {
		t.Fatal(e)
	}
	s.Catalog.(localCatalog)[0].Unavailable = ""
	advance(t, g.Repos[1].Path, "v2")
	if _, e = s.Confirm(ctx, "u", q, c.Fingerprint()); e != ErrChanged {
		t.Fatal(e)
	}
	if entries, err := s.History(ctx, "u", "ws1"); err != nil || len(entries) != 0 {
		t.Fatal("reserved")
	}
}

func TestIndependentHosts(t *testing.T) {
	a, _ := fixture(t)
	b, _ := fixture(t)
	b.ID, b.Daemon, b.Host, b.Requirement, b.Session, b.SessionID = "ws2", "host-b", "host-b", "REQ-43", "main-b", "main-b"
	resolve := Resolver(func(_ context.Context, _, id string) (Grant, error) {
		if id == "ws1" {
			return *a, nil
		}
		return *b, nil
	})
	for _, g := range []*Grant{a, b} {
		t.Run(g.ID, func(t *testing.T) {
			t.Parallel()
			snap, e := resolve.Check(t.Context(), "u", g.ID)
			if e != nil || snap.Daemon != g.Host || snap.Requirement != g.Requirement || snap.Session != g.SessionID || snap.Versions[0].State != "ready" || snap.Versions[0].Path != g.Repos[0].Path {
				t.Fatal(e, snap)
			}
		})
	}
}

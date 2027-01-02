package workspacelite

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

type managedFixture struct {
	localCatalog
	info       session.SessionInfo
	permission protocol.PermissionConfig
}

func (f *managedFixture) ListSessions() []session.SessionInfo { return []session.SessionInfo{f.info} }
func (f *managedFixture) GetPermissionMeta(string) (*protocol.PermissionConfig, bool, []string, bool) {
	return &f.permission, true, nil, true
}
func (f *managedFixture) ValidateExecutionIdentity(id string) error {
	if f.info.SessionID != id {
		return ErrDenied
	}
	return nil
}

// Local skill executes only a fixed Git read. Its actual start and exit are
// recorded independently of the simulated platform file.
type localTools struct{ dir string }

func (l localTools) file(c Call, kind string) string {
	return filepath.Join(l.dir, c.Fingerprint()+"."+kind)
}
func (l localTools) write(c Call, kind string, p Proof) error {
	data, e := json.Marshal(p)
	if e != nil {
		return e
	}
	return os.WriteFile(l.file(c, kind), data, 0600)
}
func (l localTools) read(c Call, kind string) (Proof, error) {
	var p Proof
	data, e := os.ReadFile(l.file(c, kind))
	if e != nil {
		return p, e
	}
	e = json.Unmarshal(data, &p)
	return p, e
}
func (l localTools) QueryReadOnly(ctx context.Context, turn BoundTurn) error {
	if turn.Call.Skill.Mode != "query" || turn.Input.InvocationID != "skill:ci" {
		return ErrDenied
	}
	return l.run(ctx, turn, false)
}
func (l localTools) RunTest(ctx context.Context, turn BoundTurn) error {
	if turn.Call.Skill.Mode != "test" || turn.Call.Environment != "qa" || turn.Input.InvocationID != "skill:qa" {
		return ErrDenied
	}
	return l.run(ctx, turn, true)
}
func (l localTools) run(ctx context.Context, turn BoundTurn, test bool) error {
	c := turn.Call
	if turn.Cwd != filepath.Dir(c.Target.Path) || turn.Directory != c.Target.Path || turn.Action != c.Fingerprint() || turn.Input.SessionID != c.Session || turn.Input.RequestID != c.Request || turn.Input.InputMode != protocol.InputModeNewTurn {
		return ErrDenied
	}
	for _, part := range []string{c.Repository, c.Target.Actual, c.Target.Commit, turn.Directory, turn.Action, c.Skill.Mode} {
		if !strings.Contains(turn.Input.Content, part) {
			return ErrDenied
		}
	}
	p := evidence(c)
	p.Event = "native-" + c.Request
	p.Action = turn.Action
	p.Turn = "turn-" + c.Request
	if e := l.write(c, "received", p); e != nil {
		return e
	}
	p.CallID = "tool-" + c.Request
	if e := l.write(c, "started", p); e != nil {
		return e
	}
	actual, e := git(ctx, turn.Directory, "rev-parse", "HEAD")
	p.Tool = "failed"
	if e == nil && actual == c.Target.Commit {
		p.Tool = "passed"
	}
	p.Pipeline = "pipeline-42"
	p.Report = "report-42"
	if e := l.write(c, "returned", p); e != nil {
		return e
	}
	if p.Tool != "passed" {
		return ErrChanged
	}
	p.Platform = "failed"
	p.CheckID = "unit"
	p.CheckedAt = time.Now().UTC().Format(time.RFC3339Nano)
	p.Final = true
	p.Maven = "example.invalid:" + c.Repository + ":1.2.3"
	if test {
		p.Platform = "passed"
		p.Running = "qa-1.2.3"
		p.CheckID = "deployment"
	}
	return l.write(c, "platform", p)
}
func (l localTools) native(_ context.Context, c Call) (Proof, error) {
	for _, kind := range []string{"returned", "started", "received"} {
		p, e := l.read(c, kind)
		if !errors.Is(e, os.ErrNotExist) {
			return p, e
		}
	}
	return Proof{}, ErrDenied
}
func (l localTools) platform(_ context.Context, c Call, _ Proof) (Proof, error) {
	return l.read(c, "platform")
}

func hostPilot(t *testing.T) (Host, *Access, *managedFixture, localTools) {
	t.Helper()
	g, svc, _ := pilot(t)
	a := &Access{Binding: g.Binding, Owner: g.User, Read: true, Personal: true, CanControl: true, Dedicated: true, Invoke: true, ApprovedDirectories: map[string]string{}, Queries: map[string]bool{"skill:ci": true}, Tests: map[string]map[string]bool{"qa": {"skill:qa": true}}}
	a.Row = "41"
	for _, r := range a.Repos {
		a.ApprovedDirectories[r.ID] = r.Path
	}
	rt := &managedFixture{svc.Catalog.(localCatalog), session.SessionInfo{SessionID: g.Session, Cwd: g.Root, ControlMode: protocol.ControlManaged, Source: "daemon", Agent: "codex", Status: protocol.StatusIdle}, protocol.PermissionConfig{SandboxMode: "workspace-write", ApprovalPolicy: "on-request"}}
	tools := localTools{t.TempDir()}
	h := Host{Daemon: g.Host, Runtime: rt, Access: func(context.Context) (string, []Access, error) { return "u", []Access{*a}, nil }, Policy: func() *session.CwdPolicy { return g.Policy.(*session.CwdPolicy) }, Journal: svc.Journal, Query: tools, Test: tools, Events: EventReader{Native: tools.native, Platform: tools.platform}}
	return h, a, rt, tools
}

func TestHostPolicy(t *testing.T) {
	h, a, rt, _ := hostPilot(t)
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	items, e := b.List(ctx)
	if e != nil || len(items) != 1 {
		t.Fatal(items, e)
	}
	for _, change := range []func(){func() { a.Personal = false }, func() { rt.info.ForkedFromID = "parent" }, func() { rt.info.Source = "terminal" }, func() { rt.permission.ApprovalPolicy = "never" }, func() { rt.info.Status = protocol.StatusExited }, func() { a.Row = "" }, func() { rt.info.Cwd = a.Repos[0].Path }, func() { rt.info.Source = "desktop" }, func() { rt.permission.DangerousBypass = true }, func() { rt.permission.SandboxMode = "danger-full-access" }, func() { rt.info.ControlMode = "observer" }, func() { a.ApprovedDirectories = nil }} {
		old, prev := *a, *rt
		change()
		if _, e := b.Check(ctx, "ws1"); e != ErrDenied {
			t.Fatal(e)
		}
		*a, *rt = old, prev
	}
	a.Invoke = false
	if got, e := b.Skills(ctx, "ws1"); e != nil || len(got) != 0 {
		t.Fatal(got, e)
	}
	a.Invoke = true
	h.Query = nil
	b, _ = h.Register(ctx)
	if got, e := b.Skills(ctx, "ws1"); e != nil || len(got) != 0 {
		t.Fatal(got, e)
	}
	h.Test = nil
	b, _ = h.Register(ctx)
	if got, e := b.Skills(ctx, "ws1"); e != nil || len(got) != 0 {
		t.Fatal(got, e)
	}
}
func TestHostQueryAndPartialRepo(t *testing.T) {
	h, a, _, tools := hostPilot(t)
	ctx := t.Context()
	b, e := h.Register(ctx)
	if e != nil {
		t.Fatal(e)
	}
	snap, e := b.Check(ctx, "ws1")
	if e != nil {
		t.Fatal(e)
	}
	q := Selection{"ws1", snap.Token, "api", "skill:ci", "req-query"}
	c, e := b.Preview(ctx, q)
	if e != nil {
		t.Fatal(e)
	}
	req, e := b.Confirm(ctx, q, c.Fingerprint())
	if e != nil || req.Stage != "requested" {
		t.Fatal(req, e)
	}
	got, e := b.Read(ctx, "ws1", c.Request)
	if e != nil || got.Proof == nil || got.Proof.Platform != "failed" || got.Proof.Tool != "passed" || got.Source != "host_query" {
		t.Fatal(got, e)
	}
	for _, kind := range []string{"received", "started", "returned", "platform"} {
		if _, e := tools.read(c, kind); e != nil {
			t.Fatal(e)
		}
	}
	a.Repos[1].Path = filepath.Join(a.Root, "missing")
	a.ApprovedDirectories["web"] = a.Repos[1].Path
	partial, e := b.Check(ctx, "ws1")
	if e != nil || partial.Versions[0].State != "ready" || partial.Versions[1].State != "missing" {
		t.Fatal(partial, e)
	}
	q.Snapshot = partial.Token
	if _, e := b.Preview(ctx, q); e != ErrChanged {
		t.Fatal(e)
	}
}

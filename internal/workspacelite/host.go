package workspacelite

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

// Runtime deliberately excludes unrestricted SendMessageWithInput. Neither a
// writable Codex sandbox nor a skill mention enforces a read-only tool policy.
type Runtime interface {
	Catalog
	ListSessions() []session.SessionInfo
	ValidateExecutionIdentity(string) error
	GetPermissionMeta(string) (*protocol.PermissionConfig, bool, []string, bool)
}

var _ Runtime = (*session.SessionManager)(nil)

// Access is loaded by the authenticated server, never decoded from the web.
// Revision covers the original session row, account, grants and resource set.
type Access struct {
	Binding
	Owner                                                    string
	Read, Personal, CanControl, Dedicated, Invoke, Reconcile bool
	ApprovedDirectories                                      map[string]string          // repository ID -> exact canonical path
	Queries                                                  map[string]bool            // session-specific native IDs
	Tests                                                    map[string]map[string]bool // environment -> native IDs
}
type Authority func(context.Context) (user string, resources []Access, err error)

// BoundTurn is consumed by an isolated, fixed-function executor. The test
// executor must durably deduplicate Action and honor cancellation fences.
type BoundTurn struct {
	Call                   Call
	Input                  session.UserMessageInput
	Cwd, Directory, Action string
}
type QueryExecutor interface {
	QueryReadOnly(context.Context, BoundTurn) error
}
type TestExecutor interface {
	RunTest(context.Context, BoundTurn) error
}
type Host struct {
	Daemon, Journal string
	Access          Authority
	Runtime         Runtime
	Policy          func() *session.CwdPolicy
	Query           QueryExecutor
	Test            TestExecutor
	Events          EventReader
	Recheck         func(context.Context, Call) (Proof, error)
}
type Client struct {
	user    string
	host    Host
	service Service
}

func (h Host) resolve(ctx context.Context, user, id string) (Grant, error) {
	if h.Access == nil || h.Runtime == nil || h.Policy == nil || h.Daemon == "" {
		return Grant{}, ErrDenied
	}
	subject, resources, e := h.Access(ctx)
	if e != nil || subject == "" || subject != user {
		return Grant{}, ErrDenied
	}
	var a *Access
	for i := range resources {
		item := &resources[i]
		if item.Owner != subject || item.ID != id {
			continue
		}
		if a != nil {
			return Grant{}, ErrDenied
		}
		a = item
	}
	if a == nil || !a.Read || !a.Personal || !a.CanControl || !a.Dedicated || a.Row == "" || a.Daemon != h.Daemon || h.Runtime.ValidateExecutionIdentity(a.Session) != nil {
		return Grant{}, ErrDenied
	}
	for _, r := range a.Repos {
		if a.ApprovedDirectories[r.ID] != r.Path {
			return Grant{}, ErrDenied
		}
	}
	var active session.SessionInfo
	for _, info := range h.Runtime.ListSessions() {
		if info.SessionID != a.Session {
			continue
		}
		if active.SessionID != "" {
			return Grant{}, ErrDenied
		}
		active = info
	}
	if active.SessionID == "" || active.Agent != "codex" || active.Source != "daemon" || active.ControlMode != protocol.ControlManaged || active.Cwd != a.Root || active.ForkedFromID != "" {
		return Grant{}, ErrDenied
	}
	switch active.Status {
	case protocol.StatusIdle, protocol.StatusRunning, protocol.StatusWaitingApproval:
	default:
		return Grant{}, ErrDenied
	}
	// The second value describes configuration mutability. Only the live
	// session status establishes idleness, including on immutable pilot hosts.
	permission, _, _, ok := h.Runtime.GetPermissionMeta(a.Session)
	if !ok || permission == nil || permission.DangerousBypass || permission.SandboxMode != "workspace-write" || permission.ApprovalPolicy != "on-request" {
		return Grant{}, ErrDenied
	}
	g := Grant{Binding: a.Binding, User: user, Host: h.Daemon, SessionID: active.SessionID, SessionCwd: active.Cwd, Policy: h.Policy(), Read: true, ManagedWorkspaceWrite: true, DedicatedRoot: true, CanReconcile: false, Skills: map[string]string{}}
	g.Invoke = a.Invoke && active.Status == protocol.StatusIdle
	if g.Invoke {
		for id, allowed := range a.Queries {
			if q, ok := h.Query.(*GitQuery); ok && (q == nil || q.entry != id || q.journal != h.Journal) {
				continue
			}
			if allowed && h.Query != nil {
				g.Skills[id] = "query"
			}
		}

	}
	return g, g.validate(user, id)
}

// Register binds one authenticated principal. Every operation reloads that
// principal's permissions and native runtime identity through the resolver.
func (h Host) Register(ctx context.Context) (*Client, error) {
	if h.Access == nil {
		return nil, ErrDenied
	}
	user, _, e := h.Access(ctx)
	if e != nil || user == "" {
		return nil, ErrDenied
	}
	client := &Client{user: user, host: h}
	client.service = Service{Resolve: h.resolve, Catalog: h.Runtime, Journal: h.Journal, Dispatch: client.dispatch, Observe: h.Events.Observe, Recheck: nil}
	return client, nil
}

func (b *Client) dispatch(ctx context.Context, c Call) error {
	// Re-resolve the exact authorized target after the durable reservation.
	current, e := b.service.Preview(ctx, b.user, c.Selection)
	if e != nil || c.Created.IsZero() || current.Fingerprint() != c.Fingerprint() {
		return ErrChanged
	}
	g, e := b.host.resolve(ctx, b.user, c.Workspace)
	if e != nil || !g.Invoke || g.Root != filepath.Dir(c.Target.Path) || g.Revision != c.Revision || g.Skills[c.Entry] != c.Skill.Mode || g.Session != c.Session || g.Environment != c.Environment || g.Policy.Allows(c.Target.Path) != nil {
		return ErrDenied
	}
	turn := BoundTurn{c, c.NativeInput(), g.Root, c.Target.Path, c.Fingerprint()}
	switch c.Skill.Mode {
	case "query":
		if b.host.Query != nil {
			check := admission(func() (Grant, error) {
				live, err := b.host.resolve(ctx, b.user, c.Workspace)
				if err != nil || !live.Invoke || live.Skills[c.Entry] != "query" || digest(live.Binding) != digest(g.Binding) {
					return Grant{}, ErrDenied
				}
				return live, nil
			})
			return b.host.Query.QueryReadOnly(context.WithValue(ctx, admissionKey{}, check), turn)
		}

	}
	return ErrDenied
}

func (b *Client) List(ctx context.Context) ([]Binding, error) {
	user, items, e := b.host.Access(ctx)
	if e != nil || user != b.user {
		return nil, ErrDenied
	}
	out := []Binding{}
	for _, a := range items {
		if a.Owner != user {
			continue
		}
		if g, e := b.host.resolve(ctx, user, a.ID); e == nil {
			g.Repos = append([]Repo(nil), g.Repos...)
			out = append(out, g.Binding)
		}
	}
	return out, nil
}
func (b *Client) Check(ctx context.Context, id string) (Snapshot, error) {
	return b.service.Resolve.Check(ctx, b.user, id)
}
func (b *Client) Skills(ctx context.Context, id string) ([]Skill, error) {
	return b.service.Discover(ctx, b.user, id)
}
func (b *Client) Preview(ctx context.Context, q Selection) (Call, error) {
	return b.service.Preview(ctx, b.user, q)
}
func (b *Client) Confirm(ctx context.Context, q Selection, fp string) (Result, error) {
	return b.service.Confirm(ctx, b.user, q, fp)
}
func (b *Client) Read(ctx context.Context, id, req string) (Result, error) {
	return b.service.Read(ctx, b.user, id, req)
}
func (b *Client) Reconcile(ctx context.Context, id, req, reason string) (Result, error) {
	return b.service.Reconcile(ctx, b.user, id, req, reason)
}
func (b *Client) History(ctx context.Context, id string) ([]string, error) {
	return b.service.History(ctx, b.user, id)
}

// Sources must be authenticated, scoped by the immutable action and independent
// of assistant text. Do not splice a different run onto a completed tool.
type EventReader struct {
	local    *GitQuery
	Native   func(context.Context, Call) (Proof, error)
	Platform func(context.Context, Call, Proof) (Proof, error)
}

func (r EventReader) Observe(ctx context.Context, c Call) (Proof, error) {
	if r.local != nil {
		return r.local.observe(ctx, c)
	}
	if r.Native == nil {
		return Proof{}, ErrDenied
	}
	p, e := r.Native(ctx, c)
	if e != nil || p.Session != c.Session || p.Entry != c.Entry || p.Request != c.Request || p.Repo != c.Repository || p.Commit != c.Target.Commit || p.Environment != c.Environment || p.Branch != c.Target.Actual || p.Action != c.Fingerprint() || p.Event == "" || p.Turn == "" || p.Conflict {
		return p, ErrDenied
	}
	p.Final = false
	p.Fenced = false
	p.Platform = ""
	p.CheckedAt = ""
	p.CheckID = ""
	p.Maven = ""
	p.Running = ""
	if p.CallID == "" || p.Tool != "passed" && p.Tool != "failed" || r.Platform == nil {
		return p, nil
	}
	report, e := r.Platform(ctx, c, p)
	if e != nil {
		return p, nil
	}
	if report.Action != p.Action || report.Request != p.Request || report.Session != p.Session || report.Entry != p.Entry || report.Repo != p.Repo || report.Commit != p.Commit || report.Environment != p.Environment || report.Branch != p.Branch || report.CallID != p.CallID || report.Conflict ||
		p.Pipeline != "" && p.Pipeline != report.Pipeline || p.Report != "" && p.Report != report.Report {
		p.Conflict = true
		return p, nil
	}
	if _, err := time.Parse(time.RFC3339Nano, report.CheckedAt); err != nil || !report.Final || report.Pipeline == "" || report.Report == "" || strings.TrimSpace(report.CheckID) == "" {
		return p, nil
	}
	p.Pipeline, p.Report, p.Maven, p.Running = report.Pipeline, report.Report, report.Maven, report.Running
	p.Platform, p.CheckedAt, p.CheckID, p.Final = report.Platform, report.CheckedAt, report.CheckID, report.Final
	return p, nil
}

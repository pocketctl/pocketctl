//go:build darwin || linux

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/session"
	ws "github.com/pocketctl/pocketctl/internal/workspacelite"
)

// Only the authenticated local Relay creates these single-use requests.
// The socket carries an opaque handle, never a path, a command or a grant.
type workspaceRPC struct {
	Row, Generation                                  string
	User, Revision, Digest, Op, Request, Fingerprint string
	Selection                                        ws.Selection
	Expires                                          int64
}
type workspaceEnrollment struct {
	User, Generation, Workspace, Entry string
	Binding                            ws.Binding
}

func privateWorkspacePath(path string) bool {
	s, err := os.Lstat(path)
	real, e := filepath.EvalSymlinks(path)
	return err == nil && e == nil && real == path && filepath.IsAbs(path) && int(s.Sys().(*syscall.Stat_t).Uid) == os.Geteuid() &&
		((s.IsDir() && s.Mode().Perm() == 0700) || (s.Mode().IsRegular() && s.Mode().Perm() == 0600))
}
func consumeWorkspaceRPC(dir, key, op string) (r workspaceRPC, ok bool) {
	id, err := uuid.Parse(key)
	if err != nil || id.String() != key || !privateWorkspacePath(dir) {
		return
	}
	f := filepath.Join(dir, key+".workspace")
	if !privateWorkspacePath(f) || os.Rename(f, f+".used") != nil {
		return
	}
	raw, err := os.ReadFile(f + ".used")
	ok = err == nil && json.Unmarshal(raw, &r) == nil && r.Op == op && r.User != "" && r.Revision != "" && time.Now().UnixMilli() < r.Expires
	return r, ok
}
func (r workspaceRPC) enrollment(path string) (g workspaceEnrollment, ok bool) {
	if !privateWorkspacePath(filepath.Dir(path)) || !privateWorkspacePath(path) {
		return
	}
	raw, err := os.ReadFile(path)
	hash := sha256.Sum256(raw)
	if err != nil || hex.EncodeToString(hash[:]) != r.Digest || json.Unmarshal(raw, &g) != nil || g.User != r.User || g.Generation == "" || g.Workspace == "" || g.Binding.Revision == "" {
		return
	}
	return g, true
}
func (r workspaceRPC) authorized(path, host string, sm *session.SessionManager, policy *session.CwdPolicy) (ws.Access, error) {
	g, ok := r.enrollment(path)
	b := g.Binding
	m, err := session.ReadPilotManifest()
	if !ok || err != nil || m.Host != host || m.Account != r.User || b.Daemon != host || b.Row == "" || b.Session == "" {
		return ws.Access{}, ws.ErrDenied
	}
	t := pilotTicket{User: r.User, Host: host, Revision: r.Revision, Source: "daemon", Request: r.Op, Expires: r.Expires}
	can := func(action string) bool { t.Action = action; return t.live() }
	if !can("workspace.read") || ((r.Op == "history" || r.Op == "read" || r.Op == "observations") && !can("verify.read")) {
		return ws.Access{}, ws.ErrDenied
	}
	p := inspectManagedSession(sm, policy, host, b.Session)
	if p == nil || p.Source != "daemon" || p.Role != "execute" || p.Mutable || p.Generation != g.Generation || p.Workspace != g.Workspace || p.Cwd != b.Root || p.Approval != "on-request" || p.Sandbox != "workspace-write" {
		return ws.Access{}, ws.ErrDenied
	}
	invoke := b.Revision == r.Revision && p.Idle && can("workspace.query") && strings.HasPrefix(g.Entry, "skill:")
	if (r.Op == "preview" || r.Op == "confirm") && !invoke {
		return ws.Access{}, ws.ErrDenied
	}
	directories := map[string]string{}
	for _, v := range b.Repos {
		directories[v.ID] = v.Path
	}
	return ws.Access{Binding: b, Owner: r.User, Read: true, Personal: true, CanControl: true, Dedicated: true, Invoke: invoke, ApprovedDirectories: directories, Queries: map[string]bool{g.Entry: true}}, nil
}

func runWorkspace(ctx context.Context, r workspaceRPC, host string, sm *session.SessionManager, policy *session.CwdPolicy) (any, error) {
	path := os.Getenv("POCKETCTL_PILOT_WORKSPACE")
	g, ok := r.enrollment(path)
	if !ok {
		return nil, ws.ErrDenied
	}
	h := ws.Host{Daemon: host, Runtime: sm, Policy: func() *session.CwdPolicy { return policy }, Journal: filepath.Join(filepath.Dir(path), "journal")}
	h.Access = func(context.Context) (string, []ws.Access, error) {
		a, err := r.authorized(path, host, sm, policy)
		return r.User, []ws.Access{a}, err
	}
	if g.Entry != "" {
		q, err := ws.NewGitQuery(g.Entry, h.Policy, h.Journal)
		if err != nil {
			return nil, err
		}
		h.Query = q
		h.Events = q.Events()
	}
	c, err := h.Register(ctx)
	if err != nil {
		return nil, err
	}
	id := g.Binding.ID
	switch r.Op {
	case "list":
		return c.List(ctx)
	case "check":
		return c.Check(ctx, id)
	case "skills":
		return c.Skills(ctx, id)
	case "preview":
		call, err := c.Preview(ctx, r.Selection)
		if err != nil {
			return nil, err
		}
		return map[string]any{"call": call, "fingerprint": call.Fingerprint()}, nil
	case "confirm":
		return c.Confirm(ctx, r.Selection, r.Fingerprint)
	case "observations":
		return c.Observations(ctx, id)
	case "history":
		return c.History(ctx, id)
	case "read":
		return c.Read(ctx, id, r.Request)
	}
	return nil, ws.ErrDenied
}
func serveWorkspace(w http.ResponseWriter, r *http.Request, host string, sm inspectionRuntime, policy *session.CwdPolicy) {
	manager, ok := sm.(*session.SessionManager)
	if !ok || !session.PilotEnabled() || os.Getenv("POCKETCTL_PILOT_WORKSPACE") == "" {
		http.NotFound(w, r)
		return
	}
	ticket, ok := consumeWorkspaceRPC(os.Getenv("POCKETCTL_PILOT_TICKETS"), r.Header.Get("X-Workspace-Ticket"), strings.TrimPrefix(r.URL.Path, "/workspace/"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	ctx, cancel := context.WithDeadline(r.Context(), time.UnixMilli(ticket.Expires))
	defer cancel()
	result, err := runWorkspace(ctx, ticket, host, manager, policy)
	if err != nil {
		switch {
		case errors.Is(err, ws.ErrDenied):
			w.WriteHeader(403)
		case errors.Is(err, ws.ErrChanged):
			w.WriteHeader(409)
		default:
			w.WriteHeader(503)
		}
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}

// A snapshot authorized before Relay entered its dispatch transaction can
// already be stale when the daemon dequeues it. Re-measure before admission.
func checkReviewWorkspace(ctx context.Context, sm *session.SessionManager, t pilotTicket) bool {
	path := os.Getenv("POCKETCTL_PILOT_WORKSPACE")
	if path == "" || t.OriginSource != "daemon" {
		return t.Snapshot == "" && t.Enrollment == ""
	}
	raw, err := os.ReadFile(path)
	var cfg workspaceEnrollment
	if err != nil || json.Unmarshal(raw, &cfg) != nil {
		return false
	}
	if cfg.Binding.Session != t.Origin {
		return t.Snapshot == "" && t.Enrollment == ""
	}
	if cfg.User != t.User || cfg.Binding.Row != t.OriginRow || cfg.Generation != t.OriginGeneration ||
		cfg.Binding.Revision != t.Revision || t.Snapshot == "" || t.Enrollment == "" {
		return false
	}
	r := workspaceRPC{Op: "check", User: t.User, Revision: t.Revision, Digest: t.Enrollment, Expires: t.Expires}
	timed, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	result, err := runWorkspace(timed, r, t.Host, sm, sm.PilotCwdPolicy())
	snapshot, ok := result.(ws.Snapshot)
	t.Action = "verify.read"
	return err == nil && ok && snapshot.Token == t.Snapshot && t.live()
}

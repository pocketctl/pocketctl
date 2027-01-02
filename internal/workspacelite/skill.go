package workspacelite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"

	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/session"
)

type Catalog interface {
	CodexInvocations(context.Context, string) ([]protocol.CommandItem, error)
}
type Skill struct {
	ID   string `json:"invocation_id"`
	Name string `json:"name"`
	Mode string `json:"mode"`
}
type Selection struct {
	Workspace  string `json:"workspace_id"`
	Snapshot   string `json:"snapshot_id"`
	Repository string `json:"repository_id"`
	Entry      string `json:"invocation_id"`
	Request    string `json:"request_id"`
}
type Call struct {
	Selection
	Skill       Skill     `json:"skill"`
	Target      Version   `json:"target"`
	Requirement string    `json:"requirement_ref"`
	Daemon      string    `json:"daemon_id"`
	Session     string    `json:"session_id"`
	Revision    string    `json:"revision"`
	Environment string    `json:"environment"`
	Created     time.Time `json:"created_at"`
}
type Proof struct {
	StartedAt   string `json:"tool_started_at,omitempty"`
	FinishedAt  string `json:"tool_finished_at,omitempty"`
	ObservedSHA string `json:"observed_sha,omitempty"`
	SourceTurn  string `json:"source_turn_id,omitempty"`
	// Event is the native payload key. Never use it as Relay events.id.
	RelayEvent string `json:"relay_event_id,omitempty"`
	CheckID    string `json:"check_id,omitempty"`
	CheckedAt  string `json:"checked_at,omitempty"`
	// Final and Fenced are supplied only by the authoritative executor.
	Final       bool   `json:"final,omitempty"`
	Fenced      bool   `json:"fenced,omitempty"`
	Conflict    bool   `json:"conflict,omitempty"`
	Action      string `json:"action_id,omitempty"`
	Request     string `json:"request_id"`
	Session     string `json:"session_id"`
	Entry       string `json:"invocation_id"`
	Repo        string `json:"repository_id"`
	Branch      string `json:"branch"`
	Commit      string `json:"commit_sha"`
	Environment string `json:"environment"`
	Turn        string `json:"turn_id"`
	Event       string `json:"event_id"`
	CallID      string `json:"call_id"`
	Tool        string `json:"tool_result"`
	Pipeline    string `json:"pipeline_id"`
	Report      string `json:"report_id"`
	Platform    string `json:"platform_result"`
	Maven       string `json:"maven_gav"`
	Running     string `json:"running_version"`
}
type Result struct {
	Settlement   *Settlement `json:"settlement,omitempty"`
	Call         Call        `json:"call"`
	Stage        string      `json:"stage"`
	Source       string      `json:"source"`
	Verification string      `json:"verification"`
	Proof        *Proof      `json:"proof,omitempty"`
}
type Service struct {
	// Independent executor lookup. A client may supply a reason, never a verdict.
	Recheck func(context.Context, Call) (Proof, error)
	Resolve Resolver
	Catalog Catalog
	// Private, persistent, host-owned directory outside any Agent workspace.
	Journal string
	// Only a constrained adapter may perform test operations. Never execute a client command.
	Dispatch func(context.Context, Call) error
	// Reconstruct from authenticated host events and platform reads, never chat text.
	Observe func(context.Context, Call) (Proof, error)
}

var unavailable = errors.New("skill_unavailable")
var duplicate = errors.New("already_reserved")
var safeID = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,120}$`)

func (s Service) Discover(ctx context.Context, user, id string) ([]Skill, error) {
	g, e := s.Resolve(ctx, user, id)
	if e != nil || g.validate(user, id) != nil {
		return nil, ErrDenied
	}
	out := []Skill{}
	if !g.Invoke || s.Catalog == nil || s.Dispatch == nil {
		return out, nil
	}
	items, e := s.Catalog.CodexInvocations(ctx, g.Session)
	if e != nil {
		return nil, unavailable
	}
	for _, i := range items {
		mode := g.Skills[i.ID]
		if i.Kind == "skill" && strings.HasPrefix(i.ID, "skill:") && i.Unavailable == "" && safeID.MatchString(i.Name) && (mode == "query" || mode == "test" && g.TestEnvironment) {
			out = append(out, Skill{i.ID, i.Name, mode})
		}
	}
	return out, nil
}

// NativeInput is a request only. A successful SendMessageWithInput does not
// prove receipt, execution or an external result.
func (c Call) NativeInput() session.UserMessageInput {
	payload, _ := json.Marshal(struct{ Mode, Requirement, Repository, Branch, Commit, Environment, Request, Directory, Action string }{c.Skill.Mode, c.Requirement, c.Repository, c.Target.Actual, c.Target.Commit, c.Environment, c.Request, c.Target.Path, c.Fingerprint()})
	return session.UserMessageInput{SessionID: c.Session, RequestID: c.Request, MsgID: c.Request, InvocationID: c.Entry, Content: "$" + c.Skill.Name + " " + string(payload), InputMode: protocol.InputModeNewTurn}
}

func (s Service) Preview(ctx context.Context, user string, q Selection) (Call, error) {
	if !safeID.MatchString(q.Request) {
		return Call{}, ErrDenied
	}
	snap, e := s.Resolve.Check(ctx, user, q.Workspace)
	if e != nil {
		return Call{}, e
	}
	if snap.Token != q.Snapshot {
		return Call{}, ErrChanged
	}
	var target Version
	for _, v := range snap.Versions {
		if v.State != "ready" {
			return Call{}, ErrChanged
		}
		if v.ID == q.Repository {
			target = v
		}
	}
	if target.ID == "" {
		return Call{}, ErrDenied
	}
	skills, e := s.Discover(ctx, user, q.Workspace)
	if e != nil {
		return Call{}, e
	}
	for _, skill := range skills {
		if skill.ID == q.Entry {
			if skill.Mode == "test" && target.Tree != "clean" {
				return Call{}, ErrChanged
			}
			return Call{q, skill, target, snap.Requirement, snap.Daemon, snap.Session, snap.Revision, snap.Environment, time.Time{}}, nil
		}
	}
	return Call{}, unavailable
}

func (c Call) Fingerprint() string {
	c.Created = time.Time{}
	c.Target.CheckedAt = ""
	return digest(c)
}

func (s Service) Confirm(ctx context.Context, user string, q Selection, preview string) (Result, error) {
	g, e := s.Resolve(ctx, user, q.Workspace)
	if e != nil || g.validate(user, q.Workspace) != nil || !safeID.MatchString(q.Request) {
		return Result{}, ErrDenied
	}
	j, e := s.open(g.Root)
	if e != nil {
		return Result{}, e
	}
	defer j.Close()
	replay := func(rec record) (Result, error) {
		if rec.Call.Selection != q || rec.Call.Fingerprint() != preview {
			return Result{}, ErrChanged
		}
		return s.Read(ctx, user, q.Workspace, q.Request)
	}
	rec, e := s.load(ctx, j, user, q.Workspace, q.Request)
	if e == nil {
		return replay(rec)
	}
	if !errors.Is(e, sql.ErrNoRows) {
		return Result{}, e
	}
	c, e := s.Preview(ctx, user, q)
	if e != nil {
		return Result{}, e
	}
	if preview != c.Fingerprint() || filepath.Dir(c.Target.Path) != g.Root {
		return Result{}, ErrChanged
	}
	g, e = s.Resolve(ctx, user, q.Workspace)
	if e != nil || g.validate(user, q.Workspace) != nil || !g.Invoke || g.Revision != c.Revision || g.Session != c.Session || g.Daemon != c.Daemon || g.Skills[c.Entry] != c.Skill.Mode || c.Skill.Mode == "test" && !g.TestEnvironment {
		return Result{}, ErrDenied
	}
	c.Created = time.Now().UTC()
	if c.Skill.Mode == "test" {
		if e = s.legacyGuard(ctx, j, user, c); e != nil {
			return Result{}, e
		}
	}
	won, e := j.claim(ctx, user, c)
	if e != nil {
		return Result{}, e
	}
	if !won {
		existing, err := j.find(ctx, user, q.Workspace, q.Request)
		if errors.Is(err, sql.ErrNoRows) {
			return Result{}, duplicate
		}
		if err != nil {
			return Result{}, err
		}
		return replay(existing)
	}
	result := Result{Call: c, Stage: "result_unknown", Source: "request", Verification: "unverified"}
	if s.Dispatch(ctx, c) == nil {
		_, e = j.ExecContext(ctx, "UPDATE operations SET state='requested' WHERE owner=? AND request=? AND state='result_unknown' AND settlement IS NULL", user, c.Request)
		if e == nil {
			result.Stage = "requested"
		}
	}
	return result, nil
}

func (s Service) Read(ctx context.Context, user, id, request string) (Result, error) {
	return s.read(ctx, user, id, request, "")
}
func (s Service) Reconcile(ctx context.Context, user, id, request, reason string) (Result, error) {
	if strings.TrimSpace(reason) == "" || len(reason) > 512 || s.Recheck == nil {
		return Result{}, ErrDenied
	}
	return s.read(ctx, user, id, request, reason)
}
func (s Service) read(ctx context.Context, user, id, request, reason string) (Result, error) {
	snap, e := s.Resolve.Check(ctx, user, id)
	if e != nil {
		return Result{}, e
	}
	j, e := s.open(snap.Root)
	if e != nil {
		return Result{}, e
	}
	defer j.Close()
	rec, e := s.load(ctx, j, user, id, request)
	c := rec.Call
	if e != nil || c.Session != snap.Session || c.Daemon != snap.Daemon || c.Requirement != snap.Requirement || c.Environment != snap.Environment {
		return Result{}, ErrDenied
	}
	r := Result{Call: c, Stage: "result_unknown", Source: "request", Verification: "unverified"}
	var target Version
	for _, v := range snap.Versions {
		if v.ID == c.Repository {
			target = v
		}
	}
	if target.Repo != c.Target.Repo {
		return Result{}, ErrDenied
	}
	if snap.Token != c.Snapshot || target.State != "ready" || target.Commit != c.Target.Commit || target.Actual != c.Target.Actual || snap.Revision != c.Revision {
		r.Verification = "stale"
		return r, nil
	}
	if rec.Closed != nil {
		r.Settlement = rec.Closed
		r.Proof = &rec.Closed.Evidence
		r.Source = "host_query"
		r.Stage = "platform"
		r.Verification = "host_observed"
		if rec.Closed.Outcome == "not_executed" {
			r.Stage = "not_executed"
		}
		return r, nil
	}
	if rec.State == "conflict" && reason == "" {
		r.Verification = "conflict"
		return r, nil
	}
	observe := s.Observe
	if reason != "" {
		g, err := s.Resolve(ctx, user, id)
		if err != nil || g.validate(user, id) != nil || !g.CanReconcile || c.Skill.Mode != "test" {
			return Result{}, ErrDenied
		}
		observe = s.Recheck
	}
	if observe == nil {
		r.Stage = rec.State
		return r, nil
	}
	p, e := observe(ctx, c)
	latest, checkErr := s.Resolve.Check(ctx, user, id)
	if checkErr != nil || latest.Token != snap.Token {
		return Result{}, ErrChanged
	}
	if c.Skill.Mode == "test" && (p.Conflict || p.Tool == "failed" && p.Platform == "passed" || p.Final && p.Action != "" && p.Action != c.Fingerprint()) {
		if _, err := j.ExecContext(ctx, "UPDATE operations SET state='conflict' WHERE owner=? AND request=? AND slot IS NOT NULL", user, request); err != nil {
			return Result{}, err
		}
		r.Verification = "conflict"
		return r, nil
	}
	if e != nil || p.Request != request || p.Session != c.Session || p.Entry != c.Entry || p.Repo != c.Repository || p.Commit != target.Commit || p.Branch != target.Actual || p.Environment != c.Environment || p.Conflict {
		return r, nil
	}
	if c.Skill.Mode == "test" && p.Final && p.Action == c.Fingerprint() && target.Tree == "clean" && snap.Token == c.Snapshot {
		checked, dateErr := time.Parse(time.RFC3339Nano, p.CheckedAt)
		absent := p.Platform == "not_executed" && p.Fenced && p.Tool == "" && p.CallID == "" && p.Report != "" && p.Running == ""
		terminal := (p.Platform == "passed" || p.Platform == "failed") && (p.Tool == "passed" || p.Tool == "failed") && !(p.Tool == "failed" && p.Platform == "passed") && p.CallID != "" && p.Event != "" && p.Turn != "" && (p.Report != "" || p.Pipeline != "") && (p.Platform == "failed" || p.Running != "")
		if dateErr == nil && !checked.Before(c.Created) && !checked.After(time.Now()) && (absent || terminal) {
			g, err := s.Resolve(ctx, user, id)
			if err != nil || g.validate(user, id) != nil || digest(g.Binding) != digest(snap.Binding) || reason != "" && !g.CanReconcile {
				return Result{}, ErrDenied
			}
			actor := "system"
			if reason != "" {
				actor = user
			} else {
				reason = "executor_terminal"
			}
			a := Settlement{actor, reason, time.Now().UTC(), p, p.Platform}
			if e = j.settle(ctx, user, c, a); e != nil {
				return Result{}, e
			}
			r.Settlement = &a
			r.Source = "host_query"
			r.Proof = &p
			r.Stage = "platform"
			r.Verification = "host_observed"
			if absent {
				r.Stage = "not_executed"
			}
			return r, nil
		}
	}
	if c.Skill.Mode == "test" && p.Final {
		return r, nil
	}
	if c.Skill.Mode == "query" && p.Turn == "" && p.Event == "" && p.Action == c.Fingerprint() && p.CallID != "" && p.StartedAt != "" {
		r.Source = "tool_event"
		r.Stage = "started"
		r.Proof = &p
		if p.FinishedAt != "" && (p.Tool == "passed" || p.Tool == "failed") {
			r.Stage = "returned"
		}
		return r, nil
	}
	if reason != "" || p.Turn == "" || p.Event == "" {
		return r, nil
	}
	r.Stage, r.Source = "received", "agent_event"
	partial := p
	partial.Tool = ""
	partial.Pipeline = ""
	partial.Report = ""
	partial.Platform = ""
	partial.Maven = ""
	partial.Running = ""
	r.Proof = &partial
	if p.CallID == "" {
		return r, nil
	}
	r.Stage, r.Source = "started", "tool_event"
	if p.Tool != "passed" && p.Tool != "failed" {
		return r, nil
	}
	r.Stage = "returned"
	if p.Platform != "passed" && p.Platform != "failed" || p.Pipeline == "" && p.Report == "" || c.Skill.Mode == "test" && p.Running == "" {
		p.Platform = ""
		r.Proof = &p
		return r, nil
	}
	r.Stage, r.Source, r.Verification, r.Proof = "platform", "host_query", "host_observed", &p
	return r, nil
}

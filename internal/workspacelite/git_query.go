package workspacelite

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pocketctl/pocketctl/internal/session"
)

// GitQuery is a single fixed host operation. The approved catalog ID selects
// this implementation, never an executable, shell, prompt or argument string.
type GitQuery struct {
	entry, journal string
	policy         func() *session.CwdPolicy
}

func NewGitQuery(entryID string, policy func() *session.CwdPolicy, journal string) (*GitQuery, error) {
	dir, err := os.Stat(journal)
	if err != nil || !dir.IsDir() || !canonical(journal) || policy == nil || !strings.HasPrefix(entryID, "skill:") || !safeID.MatchString(strings.TrimPrefix(entryID, "skill:")) {
		return nil, ErrDenied
	}
	return &GitQuery{entryID, journal, policy}, nil
}
func (q *GitQuery) Events() EventReader { return EventReader{local: q} }

// Only Client.dispatch can supply a live admission. Recheck after Git inspection
// and journal I/O, immediately before starting the restricted subprocess.
type admissionKey struct{}
type admission func() (Grant, error)

func (q *GitQuery) QueryReadOnly(ctx context.Context, t BoundTurn) error {
	authorize, ok := ctx.Value(admissionKey{}).(admission)
	c := t.Call
	if !ok || c.Created.IsZero() || c.Entry != q.entry || c.Skill.ID != q.entry || c.Skill.Mode != "query" || c.Repository != c.Target.ID || t.Action != c.Fingerprint() || t.Directory != c.Target.Path || filepath.Dir(t.Directory) != t.Cwd {
		return ErrDenied
	}
	policy := q.policy()
	if policy == nil || policy.Allows(t.Cwd) != nil || policy.Allows(t.Directory) != nil {
		return ErrDenied
	}
	v := inspect(ctx, policy, c.Target.Repo)
	v.CheckedAt = c.Target.CheckedAt
	if v.State != "ready" || v != c.Target {
		return ErrChanged
	}
	j, e := (Service{Journal: q.journal}).open(t.Cwd)
	if e != nil {
		return e
	}
	defer j.Close()
	_, e = j.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS git_query_receipts(action TEXT PRIMARY KEY, proof BLOB NOT NULL)")
	if e != nil {
		return e
	}
	var nonce [16]byte
	if _, e = rand.Read(nonce[:]); e != nil {
		return e
	}
	p := Proof{Action: t.Action, Request: c.Request, Session: c.Session, Entry: c.Entry, Repo: c.Repository, Branch: v.Actual, Commit: v.Commit, Environment: c.Environment, CallID: "git-" + hex.EncodeToString(nonce[:])}
	save := func(first bool) error {
		data, err := json.Marshal(p)
		if err != nil {
			return err
		}
		if first {
			_, err = j.ExecContext(ctx, "INSERT INTO git_query_receipts(action,proof) VALUES (?,?)", t.Action, data)
		} else {
			_, err = j.ExecContext(ctx, "UPDATE git_query_receipts SET proof=? WHERE action=?", data, t.Action)
		}
		return err
	}
	if e = save(true); e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := gitCommand(ctx, t.Directory, "rev-parse", "--verify", "HEAD^{commit}")
	var output bytes.Buffer
	cmd.Stdout = &output
	g, e := authorize()
	if e != nil || g.Policy.Allows(t.Directory) != nil || directoryID(t.Directory) != v.DirectoryID {
		return ErrDenied
	}
	if e = cmd.Start(); e != nil {
		return e
	}
	p.StartedAt = time.Now().UTC().Format(time.RFC3339Nano)
	recorded := save(false)
	err := cmd.Wait()
	p.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
	p.Tool = "failed"
	if sha := strings.TrimSpace(output.String()); err == nil && sha == v.Commit && directoryID(t.Directory) == v.DirectoryID {
		p.Tool = "passed"
		p.ObservedSHA = sha
	}
	if e = save(false); e != nil {
		return e
	}
	return recorded
}

func (q *GitQuery) observe(ctx context.Context, c Call) (Proof, error) {
	if q == nil || c.Entry != q.entry || c.Skill.Mode != "query" {
		return Proof{}, ErrDenied
	}
	j, e := (Service{Journal: q.journal}).open(filepath.Dir(c.Target.Path))
	if e != nil {
		return Proof{}, e
	}
	defer j.Close()
	var raw []byte
	var p Proof
	e = j.QueryRowContext(ctx, "SELECT proof FROM git_query_receipts WHERE action=?", c.Fingerprint()).Scan(&raw)
	if e != nil || json.Unmarshal(raw, &p) != nil || p.Action != c.Fingerprint() || p.StartedAt == "" || p.Tool == "passed" && p.ObservedSHA != c.Target.Commit {
		return Proof{}, ErrDenied
	}
	return p, nil
}

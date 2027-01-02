package workspacelite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// One committed row is both the immutable request and the exclusive operation
// slot. No external send before COMMIT. A crash afterwards is always ambiguous.
type journal struct{ *sql.DB }

func (s Service) open(root string) (journal, error) {
	var j journal
	info, e := os.Stat(s.Journal)
	if e != nil || !info.IsDir() || !canonical(s.Journal) || strings.HasPrefix(s.Journal+string(os.PathSeparator), root+string(os.PathSeparator)) {
		return j, ErrDenied
	}
	path := filepath.Join(s.Journal, "workspace.sqlite")
	if f, e := os.Lstat(path); e == nil && !f.Mode().IsRegular() {
		return j, ErrDenied
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path), RawQuery: "_pragma=busy_timeout(10000)&_pragma=synchronous(FULL)&_txlock=immediate"}
	db, e := sql.Open("sqlite", u.String())
	if e != nil {
		return j, e
	}
	db.SetMaxOpenConns(1)
	_, e = db.Exec(`CREATE TABLE IF NOT EXISTS operations (
 owner TEXT NOT NULL, workspace TEXT NOT NULL, request TEXT NOT NULL,
 payload BLOB NOT NULL, slot TEXT UNIQUE, state TEXT NOT NULL, settlement BLOB,
 PRIMARY KEY(owner,request))`)
	if e != nil {
		db.Close()
		return j, e
	}
	return journal{db}, nil
}
func slot(c Call) string {
	// HTTPS and SSH references to the same GitLab clone share a guard.
	return digest([]string{canonicalOrigin(c.Target.Origin), c.Environment})
}
func canonicalOrigin(raw string) string {
	origin := strings.TrimPrefix(strings.TrimPrefix(raw, "https://"), "git@")
	origin = strings.TrimSuffix(strings.Replace(origin, ":", "/", 1), ".git")
	return strings.ToLower(origin)
}

type Settlement struct {
	Actor    string    `json:"actor"`
	Reason   string    `json:"reason"`
	At       time.Time `json:"at"`
	Evidence Proof     `json:"evidence"`
	Outcome  string    `json:"outcome"`
}
type record struct {
	Call   Call
	State  string
	Closed *Settlement
}

func (j journal) find(ctx context.Context, user, id, req string) (record, error) {
	var rec record
	var payload, audit []byte
	e := j.QueryRowContext(ctx, "SELECT payload,state,settlement FROM operations WHERE owner=? AND workspace=? AND request=?", user, id, req).Scan(&payload, &rec.State, &audit)
	if e != nil {
		return rec, e
	}
	if json.Unmarshal(payload, &rec.Call) != nil || rec.Call.Workspace != id || rec.Call.Request != req {
		return rec, ErrDenied
	}
	if audit != nil && json.Unmarshal(audit, &rec.Closed) != nil {
		return rec, ErrDenied
	}
	return rec, nil
}
func (j journal) claim(ctx context.Context, user string, c Call) (bool, error) {
	var key any
	if c.Skill.Mode == "test" {
		key = slot(c)
	}
	data, e := json.Marshal(c)
	if e != nil {
		return false, e
	}
	res, e := j.ExecContext(ctx, `INSERT INTO operations(owner,workspace,request,payload,slot,state)
 VALUES(?,?,?,?,?,'result_unknown') ON CONFLICT DO NOTHING`, user, c.Workspace, c.Request, data, key)
	if e != nil {
		return false, e
	}
	n, e := res.RowsAffected()
	return n == 1, e
}
func (j journal) settle(ctx context.Context, user string, c Call, a Settlement) error {
	data, e := json.Marshal(a)
	if e != nil {
		return e
	}
	payload, _ := json.Marshal(c)
	res, e := j.ExecContext(ctx, `UPDATE operations SET slot=NULL,settlement=?,state='settled'
 WHERE owner=? AND request=? AND payload=? AND slot=? AND settlement IS NULL AND (state<>'conflict' OR ?)`, data, user, c.Request, payload, slot(c), a.Actor != "system")
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return ErrChanged
	}
	return nil
}

// A D1 operation must not be silently bypassed after upgrade. Match its
// immutable per-owner file. An orphan guard has no owner and fails closed.
func (s Service) legacy(user, id, req string) (Call, error) {
	var c Call
	b, e := os.ReadFile(filepath.Join(s.Journal, digest([]string{user, id, req})+".json"))
	if e != nil {
		return c, e
	}
	if json.Unmarshal(b, &c) != nil || c.Workspace != id || c.Request != req {
		return c, ErrDenied
	}
	return c, nil
}
func (s Service) legacyGuard(ctx context.Context, j journal, user string, c Call) error {
	files, e := os.ReadDir(s.Journal)
	if e != nil {
		return e
	}
	for _, f := range files {
		if !strings.HasSuffix(f.Name(), ".guard") {
			continue
		}
		var old Call
		b, e := os.ReadFile(filepath.Join(s.Journal, f.Name()))
		if e != nil || json.Unmarshal(b, &old) != nil || old.Skill.Mode != "test" {
			return ErrDenied
		}
		if slot(old) != slot(c) {
			continue
		}
		rec, e := j.find(ctx, user, old.Workspace, old.Request)
		if e != nil || rec.Closed == nil || old != rec.Call {
			return duplicate
		}
	}
	return nil
}

func (s Service) load(ctx context.Context, j journal, user, id, req string) (record, error) {
	rec, e := j.find(ctx, user, id, req)
	if !errors.Is(e, sql.ErrNoRows) {
		return rec, e
	}
	old, err := s.legacy(user, id, req)
	if os.IsNotExist(err) {
		return rec, sql.ErrNoRows
	}
	if err != nil {
		return rec, err
	}
	if _, err = j.claim(ctx, user, old); err != nil {
		return rec, err
	}
	return j.find(ctx, user, id, req)
}

func (s Service) History(ctx context.Context, user, id string) ([]string, error) {
	g, e := s.Resolve(ctx, user, id)
	if e != nil || g.validate(user, id) != nil {
		return nil, ErrDenied
	}
	j, e := s.open(g.Root)
	if e != nil {
		return nil, e
	}
	defer j.Close()
	files, e := os.ReadDir(s.Journal)
	if e != nil {
		return nil, e
	}
	for _, f := range files {
		if !f.Type().IsRegular() || !strings.HasSuffix(f.Name(), ".json") {
			continue
		}
		b, e := os.ReadFile(filepath.Join(s.Journal, f.Name()))
		var c Call
		if e == nil && json.Unmarshal(b, &c) == nil && f.Name() == digest([]string{user, id, c.Request})+".json" && c.Workspace == id {
			if _, e = s.load(ctx, j, user, id, c.Request); e != nil {
				return nil, e
			}
		}
	}
	rows, e := j.QueryContext(ctx, "SELECT payload FROM operations WHERE owner=? AND workspace=? ORDER BY rowid DESC", user, id)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var data []byte
		var c Call
		if rows.Scan(&data) != nil || json.Unmarshal(data, &c) != nil {
			return nil, ErrDenied
		}
		if c.Session != g.Session || c.Daemon != g.Daemon || c.Requirement != g.Requirement || c.Environment != g.Environment {
			continue
		}
		for _, repo := range g.Repos {
			if repo == c.Target.Repo {
				ids = append(ids, c.Request)
				break
			}
		}
	}
	return ids, rows.Err()
}

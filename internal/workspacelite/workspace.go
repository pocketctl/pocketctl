// Package workspacelite binds existing, separately authorized resources.
// The host supplies fresh grants. No path, permission or command comes from the client.
package workspacelite

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var ErrDenied = errors.New("workspace_denied")
var ErrChanged = errors.New("revision_changed")

type Policy interface{ Allows(string) error }
type Repo struct {
	ID     string `json:"repository_id"`
	Path   string `json:"directory"`
	Branch string `json:"expected_branch"`
	// Credential-free, canonical origin from the resource registry.
	Origin string `json:"origin"`
}
type Binding struct {
	Row         string `json:"row,omitempty"`
	ID          string `json:"workspace_id"`
	Requirement string `json:"requirement_ref"`
	Title       string `json:"title"`
	Daemon      string `json:"daemon_id"`
	Session     string `json:"session_id"`
	Root        string `json:"cwd"`
	Environment string `json:"environment"`
	Revision    string `json:"revision"`
	Repos       []Repo `json:"repositories"`
}
type Grant struct {
	CanReconcile bool
	Binding
	User, Host, SessionID, SessionCwd                                   string
	Read, ManagedWorkspaceWrite, DedicatedRoot, Invoke, TestEnvironment bool
	Policy                                                              Policy
	Skills                                                              map[string]string // approved native entry ID -> query or test
}
type Version struct {
	CheckedAt   string `json:"checked_at,omitempty"`
	DirectoryID string `json:"directory_id,omitempty"`
	Repo
	Actual string `json:"branch"`
	Commit string `json:"commit_sha"`
	State  string `json:"state"`
	Tree   string `json:"worktree"`
	Source string `json:"source"`
}
type Snapshot struct {
	Binding
	Versions []Version `json:"versions"`
	Token    string    `json:"snapshot_id"`
	Checked  time.Time `json:"checked_at"`
}

func digest(value any) string {
	raw, _ := json.Marshal(value)
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}
func canonical(path string) bool {
	actual, err := filepath.EvalSymlinks(path)
	return err == nil && filepath.IsAbs(path) && actual == path
}

var originPattern = regexp.MustCompile(`^(https://|git@)[a-zA-Z0-9.-]+[:/][a-zA-Z0-9._/-]+$`)

func (g Grant) validate(user, id string) error {
	home, err := os.UserHomeDir()
	if user == "" || user != g.User || id == "" || id != g.ID || g.Host == "" || g.Host != g.Daemon || g.SessionID == "" || g.SessionID != g.Session || g.SessionCwd != g.Root || g.Requirement == "" || g.Revision == "" || g.Environment == "" || !g.Read || !g.ManagedWorkspaceWrite || !g.DedicatedRoot || g.Policy == nil || len(g.Repos) < 2 || err != nil || !canonical(g.Root) || filepath.Dir(g.Root) == g.Root || g.Policy.Allows(g.Root) != nil {
		return ErrDenied
	}
	if h, e := filepath.EvalSymlinks(home); e == nil && (h == g.Root || strings.HasPrefix(h, g.Root+string(os.PathSeparator))) {
		return ErrDenied
	}
	ids, paths, origins := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, r := range g.Repos {
		p := strings.ToLower(r.Path)
		origin := canonicalOrigin(r.Origin)
		if r.ID == "" || ids[r.ID] || paths[p] || origins[origin] || !originPattern.MatchString(r.Origin) || r.Branch == "" || filepath.Clean(r.Path) != r.Path || filepath.Dir(r.Path) != g.Root {
			return ErrDenied
		}
		ids[r.ID], paths[p], origins[origin] = true, true, true
	}
	return nil
}

// Pin the Git directory, ignore ambient Git variables and avoid optional index writes.
func gitCommand(ctx context.Context, path string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false"}, args...)...)
	cmd.Dir = path
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "GIT_DIR=.git", "GIT_WORK_TREE=.", "GIT_NO_LAZY_FETCH=1"}
	return cmd
}
func git(ctx context.Context, path string, args ...string) (string, error) {
	b, e := gitCommand(ctx, path, args...).Output()
	return strings.TrimSuffix(string(b), "\n"), e
}

var fullSHA = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

func directoryID(path string) string {
	var ids []string
	for _, dir := range []string{filepath.Dir(path), path, filepath.Join(path, ".git")} {
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() {
			return ""
		}
		id := dirIdentity(info)
		if id == "" {
			return ""
		}
		ids = append(ids, id)
	}
	return digest(ids)
}

func inspect(ctx context.Context, p Policy, r Repo) (v Version) {
	defer func() { v.CheckedAt = time.Now().UTC().Format(time.RFC3339Nano) }()
	v = Version{Repo: r, State: "denied", Tree: "unknown", Source: "host_git"}
	if _, err := os.Lstat(r.Path); os.IsNotExist(err) {
		v.State = "missing"
		return v
	}
	if !canonical(r.Path) || p.Allows(r.Path) != nil {
		return v
	}
	meta := filepath.Join(r.Path, ".git")
	info, err := os.Lstat(meta)
	if os.IsNotExist(err) {
		v.State = "missing"
		return v
	}
	if err != nil || !info.IsDir() || !canonical(meta) || p.Allows(meta) != nil {
		return v
	}
	v.DirectoryID = directoryID(r.Path)
	if v.DirectoryID == "" {
		return v
	}
	// Only standalone clones. Reject external object stores and executable local filters.
	for _, external := range []string{"commondir", "gitdir", "objects/info/alternates", "objects/info/http-alternates"} {
		if _, err = os.Lstat(filepath.Join(meta, external)); !os.IsNotExist(err) {
			return v
		}
	}
	for _, file := range []string{"index", "packed-refs", "objects/info", "objects/pack", "refs/heads", "info"} {
		if info, err := os.Lstat(filepath.Join(meta, file)); err == nil && info.Mode()&os.ModeSymlink != 0 {
			return v
		}
	}
	for _, name := range []string{"config", "HEAD", "objects", "refs"} {
		if !canonical(filepath.Join(meta, name)) {
			return v
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	keys, e := git(ctx, r.Path, "config", "--local", "--no-includes", "--name-only", "--list")
	if e != nil {
		return v
	}
	for _, key := range strings.Split(strings.ToLower(keys), "\n") {
		if strings.HasPrefix(key, "include") || strings.HasPrefix(key, "filter.") || strings.HasPrefix(key, "extensions.") && key != "extensions.objectformat" || key == "core.worktree" {
			return v
		}
	}
	v.State = "identity_mismatch"
	origin, e := git(ctx, r.Path, "config", "--local", "--get-all", "remote.origin.url")
	if e != nil || origin != r.Origin {
		return v
	}
	v.State = "unknown"
	status, e := git(ctx, r.Path, "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=normal", "--ignore-submodules=all")
	if e != nil || !canonical(r.Path) || p.Allows(r.Path) != nil || v.DirectoryID != directoryID(r.Path) {
		return v
	}
	var head, branch string
	dirty := false
	for _, line := range strings.Split(status, "\n") {
		switch {
		case strings.HasPrefix(line, "# branch.oid "):
			head = strings.TrimPrefix(line, "# branch.oid ")
		case strings.HasPrefix(line, "# branch.head "):
			branch = strings.TrimPrefix(line, "# branch.head ")
		case !strings.HasPrefix(line, "# "):
			dirty = true
		}
	}
	if !fullSHA.MatchString(head) {
		return v
	}
	if branch == "(detached)" {
		branch = ""
	}
	v.Actual, v.Commit, v.State, v.Tree = branch, head, "ready", "clean"
	if dirty {
		v.Tree = "dirty"
	}
	if branch == "" || branch != r.Branch {
		v.State = "branch_mismatch"
	}
	return v
}

type Resolver func(context.Context, string, string) (Grant, error)

func (resolve Resolver) Check(ctx context.Context, user, id string) (Snapshot, error) {
	g, e := resolve(ctx, user, id)
	if e != nil || g.validate(user, id) != nil {
		return Snapshot{}, ErrDenied
	}
	s := Snapshot{Binding: g.Binding}
	s.Repos = append([]Repo(nil), g.Repos...)
	for _, r := range g.Repos {
		s.Versions = append(s.Versions, inspect(ctx, g.Policy, r))
	}
	latest, e := resolve(ctx, user, id)
	if e != nil || latest.validate(user, id) != nil || digest(latest.Binding) != digest(g.Binding) {
		return Snapshot{}, ErrDenied
	}
	s.Token = s.fingerprint()
	s.Checked = time.Now().UTC()
	return s, nil
}

// Observation times must not invalidate an unchanged preview.
func (s Snapshot) fingerprint() string {
	s.Checked = time.Time{}
	s.Token = ""
	s.Versions = append([]Version(nil), s.Versions...)
	for i := range s.Versions {
		s.Versions[i].CheckedAt = ""
	}
	return digest(s)
}

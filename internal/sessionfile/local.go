package sessionfile

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pocketctl/pocketctl/internal/turn"
)

// LocalRequest is private IPC, not a Relay command. The daemon never consumes
// a filename from the network or interprets a conversation link as consent.
type LocalRequest struct {
	Action, Session, Turn, Worktree, Path, SnapshotFor string
}

type LocalReply struct {
	Confirmation string
	Accepted     bool
	Error        string
}

type rootGrant struct {
	workspace, root string
	since           time.Time
}

type localApproval struct {
	workspace, root, snapshotFor string
	connection                   *lease
}

func (m *Manager) worktree(workspace, candidate string) bool {
	if candidate == "" || !filepath.IsAbs(candidate) || !safePath(candidate) || m.options.Worktree == nil {
		return false
	}
	// Nested roots would make an existing session-relative link ambiguous.
	if _, ok := relative(workspace, candidate); ok {
		return false
	}
	if _, ok := relative(candidate, workspace); ok {
		return false
	}
	return m.options.Worktree(workspace, candidate)
}

func (m *Manager) validRoot(r record, root, external string) bool {
	if r.GeneratedImage {
		return external == r.Root
	}
	if r.Workspace != "" {
		return root == r.Workspace && m.worktree(root, r.Root)
	}
	return r.Root == root
}

func (m *Manager) bindFile(e Evidence, workspace, external string) (record, bool) {
	if a := e.approval; a != nil {
		if a.workspace != workspace || !digestRE.MatchString(e.Expected) || a.root != workspace && !m.worktree(workspace, a.root) {
			return record{}, false
		}
		r, ok := bind(e, a.root, "")
		if !ok {
			return record{}, false
		}
		if a.root != workspace {
			r.Workspace = workspace
		}
		if a.snapshotFor != "" {
			target, valid := relative(a.root, a.snapshotFor)
			if !valid || fileFormat(target) != "html" || !isImage(fileFormat(r.Relative)) ||
				filepath.Dir(target) != filepath.Dir(r.Relative) || len(filepath.Base(target)+filepath.Ext(r.Relative)) > 255 ||
				strings.ContainsAny(filepath.Base(target), "?#") || strings.HasPrefix(filepath.Base(target), ".") || Risky(filepath.Base(target)) {
				return record{}, false
			}
			r.SnapshotFor = target
		}
		return r, true
	}
	if r, ok := bind(e, workspace, external); ok {
		return r, true
	}
	// Additional roots are for absolute, fully proven document writes only.
	// Never redirect relative paths, moves, partial patches or native images.
	if e.GeneratedImage || e.Updated || !filepath.IsAbs(e.Path) || !digestRE.MatchString(e.Expected) ||
		(fileFormat(e.Path) != "markdown" && fileFormat(e.Path) != "html") {
		return record{}, false
	}
	m.mu.Lock()
	grant, ok := m.worktrees[e.Session]
	m.mu.Unlock()
	if !ok || grant.workspace != workspace || e.At.Before(grant.since) {
		return record{}, false
	}
	r, ok := bind(e, grant.root, "")
	if !ok || !m.worktree(workspace, grant.root) {
		return record{}, false
	}
	r.Workspace = workspace
	return r, true
}

// No unbounded queue, no TCP listener and no request body containing file
// data. The directory and the socket are both private to the daemon user.
func LocalSocket(dir string) string {
	return filepath.Join(dir, "codex-session-files-v1", "files.sock")
}

func (m *Manager) ListenLocal() (io.Closer, error) {
	path := LocalSocket(m.options.Directory)
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errPrivate
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	slots := make(chan struct{}, 4)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			select {
			case slots <- struct{}{}:
				go func() {
					defer func() { conn.Close(); <-slots }()
					stop := make(chan struct{})
					defer close(stop)
					go func() {
						select {
						case <-m.done:
							conn.Close()
						case <-stop:
						}
					}()
					m.handleLocal(conn)
				}()
			default:
				conn.Close()
			}
		}
	}()
	return ln, nil
}

func (m *Manager) handleLocal(c net.Conn) {
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	in := json.NewDecoder(io.LimitReader(c, 32768))
	in.DisallowUnknownFields()
	out := json.NewEncoder(c)
	reject := func(reason string) { _ = out.Encode(LocalReply{Error: reason}) }
	var q LocalRequest
	if in.Decode(&q) != nil || !identifier.MatchString(q.Session) || len(q.Session) > 64 {
		reject("invalid session")
		return
	}
	if q.Action == "revoke-worktree" {
		m.mu.Lock()
		delete(m.worktrees, q.Session)
		m.mu.Unlock()
		_ = out.Encode(LocalReply{Accepted: true})
		return
	}
	m.mu.Lock()
	active := m.active
	m.mu.Unlock()
	if active == nil || !m.allowed(q.Session, true) {
		reject("session or uploads unavailable")
		return
	}
	workspace, _, ok := m.options.Resolve(q.Session, true)
	if !ok {
		reject("session unavailable")
		return
	}
	root := workspace
	if q.Worktree != "" && q.Worktree != workspace {
		if !m.worktree(workspace, q.Worktree) {
			reject("worktree not authorized or not registered in the same repository")
			return
		}
		root = q.Worktree
	}
	var ev Evidence
	var summary string
	switch q.Action {
	case "allow-worktree":
		if root == workspace {
			reject("a separate registered worktree is required")
			return
		}
		summary = fmt.Sprintf("allow future verified document writes in %q until disconnect or revoke", root)
	case "attach":
		if !identifier.MatchString(q.Turn) || !filepath.IsAbs(q.Path) || (q.SnapshotFor != "" && !filepath.IsAbs(q.SnapshotFor)) {
			reject("invalid turn or file")
			return
		}
		ev = Evidence{Session: q.Session, Turn: turn.LogicalTurnID("codex", q.Session, "", "native", q.Turn),
			Call: "local-" + uuid.NewString(), Path: q.Path, At: time.Now(),
			approval: &localApproval{workspace: workspace, root: root, snapshotFor: q.SnapshotFor, connection: active}}
		// All reads use the same no-follow, single-link checks. Read once
		// to freeze the selection, then revalidate the digest in the worker.
		format := fileFormat(q.Path)
		if format == "" || isImage(format) && !m.options.Images || strings.ContainsAny(filepath.Base(q.Path), "?#") || strings.HasPrefix(filepath.Base(q.Path), ".") {
			reject("unsupported format or images disabled")
			return
		}
		r, ok := bind(ev, root, "")
		if !ok {
			reject("file outside the allowed root")
			return
		}
		limit := maxDocument
		if isImage(format) {
			limit = maxSource
		}
		data, reason := readSource(r, limit, m.started, true)
		if reason != "" {
			reject(reason)
			return
		}
		ev.Expected = SHA(data)
		if _, ok := m.bindFile(ev, workspace, ""); !ok {
			reject("invalid attachment or screenshot association")
			return
		}
		summary = fmt.Sprintf("attach %q (%d bytes, SHA256 %s) to turn %q", q.Path, len(data), ev.Expected, q.Turn)
		if !isImage(format) {
			preview, reason := staticDocument(data, format)
			if reason != "" {
				reject(reason)
				return
			}
			if format == "html" {
				summary += fmt.Sprintf("\nStatic preview only (%d bytes). Scripts, styles and frames removed. / 仅上传静态正文，脚本、样式和内嵌页面将移除。", len(preview))
			}
		}
		if q.SnapshotFor != "" {
			summary += fmt.Sprintf(" as a screenshot of %q", q.SnapshotFor)
		}
	default:
		reject("unknown action")
		return
	}
	if out.Encode(LocalReply{Confirmation: fmt.Sprintf("%s\nRelay %q · owner %q · session %q", summary, m.origin, m.options.Owner, q.Session)}) != nil {
		return
	}
	_ = c.SetDeadline(time.Now().Add(90 * time.Second))
	var answer string
	if in.Decode(&answer) != nil || answer != "CONFIRM" || active.Err() != nil || !m.allowed(q.Session, true) {
		reject("cancelled or no longer authorized")
		return
	}
	if q.Action == "allow-worktree" {
		m.mu.Lock()
		if m.active != active {
			m.mu.Unlock()
			reject("connection changed")
			return
		}
		if m.worktrees == nil {
			m.worktrees = make(map[string]rootGrant)
		}
		m.worktrees[q.Session] = rootGrant{workspace, root, time.Now()}
		m.mu.Unlock()
	} else {
		if !m.Submit(ev) {
			reject("upload not queued")
			return
		}
	}
	_ = out.Encode(LocalReply{Accepted: true})
}

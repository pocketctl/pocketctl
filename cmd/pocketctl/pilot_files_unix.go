//go:build darwin || linux

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/pocketctl/pocketctl/internal/session"
	"golang.org/x/sys/unix"
)

// Provisioned outside both sandboxes. Empty base digest means not tracked.
// Only this exact set of text files may be included in a local review.
type fileEnrollment struct {
	User, Host, Session, Row, Generation, Workspace, Revision string
	Base                                                      map[string]string
}
type fileFact struct {
	Path  string `json:"path"`
	Op    string `json:"op"`
	Bytes int    `json:"bytes"`
	SHA   string `json:"sha256"`
}
type fileManifest struct {
	Directory string     `json:"directory"`
	Head      string     `json:"head"`
	Files     []fileFact `json:"files"`
}
type filePacket struct {
	Manifest fileManifest `json:"manifest"`
	Version  string       `json:"version"`
	Text     []string     `json:"text"`
}

func fileDigest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }

var filePart = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
var fileHead = regexp.MustCompile(`^[a-f0-9]{40}([a-f0-9]{24})?$`)

// Walk only pinned directory descriptors. Never follow links or read a
// device, FIFO, hardlink or arbitrary repository metadata.
func readFileSample(root int, path string, git bool) ([]byte, error) {
	if len(path) > 512 {
		return nil, session.ErrPilotDenied
	}
	fd := root
	for i, part := range strings.Split(path, "/") {
		if !filePart.MatchString(part) || part == "." || part == ".." || strings.EqualFold(part, ".git") && (!git || i != 0) {
			return nil, session.ErrPilotDenied
		}
		last := i == strings.Count(path, "/")
		flags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK
		if !last {
			flags |= unix.O_DIRECTORY
		}
		next, err := unix.Openat(fd, part, flags, 0)
		if err != nil {
			if last && !git && errors.Is(err, unix.ENOENT) {
				return nil, os.ErrNotExist
			}
			return nil, session.ErrPilotDenied
		}
		f := os.NewFile(uintptr(next), part)
		defer f.Close()
		fd = next
		if !last {
			continue
		}
		st, err := f.Stat()
		var stat unix.Stat_t
		if err != nil || !st.Mode().IsRegular() || st.Size() > 20000 || unix.Fstat(fd, &stat) != nil || stat.Nlink != 1 || int(stat.Uid) != os.Geteuid() {
			return nil, session.ErrPilotDenied
		}
		b, err := io.ReadAll(io.LimitReader(f, 20001))
		end, e := f.Stat()
		if err != nil || e != nil || !end.ModTime().Equal(st.ModTime()) || int64(len(b)) != st.Size() || end.Size() != st.Size() || !utf8.Valid(b) || strings.IndexByte(string(b), 0) >= 0 {
			return nil, session.ErrPilotDenied
		}
		return b, nil
	}
	return nil, session.ErrPilotDenied
}
func fileSnapshot(cwd string, g fileEnrollment) (filePacket, error) {
	var packet filePacket
	fd, err := unix.Open(cwd, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return packet, session.ErrPilotDenied
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || fmt.Sprintf("%s:%d:%d", g.Host, st.Dev, st.Ino) != g.Workspace || len(g.Base) == 0 || len(g.Base) > 8 {
		return packet, session.ErrPilotDenied
	}
	head, e := readFileSample(fd, ".git/HEAD", true)
	if e != nil {
		return packet, e
	}
	ref := strings.TrimSpace(string(head))
	if strings.HasPrefix(ref, "ref: refs/heads/") {
		head, e = readFileSample(fd, ".git/"+strings.TrimPrefix(ref, "ref: "), true)
		if e != nil {
			return packet, e
		}
	}
	commit := strings.TrimSpace(string(head))
	if !fileHead.MatchString(commit) {
		return packet, session.ErrPilotDenied
	}
	m := fileManifest{Directory: fileDigest([]byte(g.Workspace)), Head: commit}
	var paths []string
	for path := range g.Base {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	total := 0
	for _, path := range paths {
		base := g.Base[path]
		if base != "" && (len(base) != 64 || !fileHead.MatchString(base)) {
			return packet, session.ErrPilotDenied
		}
		b, e := readFileSample(fd, path, false)
		op := "modify"
		switch {
		case errors.Is(e, os.ErrNotExist) && base != "":
			op = "delete"
		case e != nil:
			return packet, e
		case base == "":
			op = "add"
		case base == fileDigest(b):
			op = "unchanged"
		}
		total += len(b)
		if total > 24000 {
			return packet, session.ErrPilotDenied
		}
		m.Files = append(m.Files, fileFact{path, op, len(b), fileDigest(b)})
		packet.Text = append(packet.Text, string(b))
	}
	raw, _ := json.Marshal(m)
	packet.Manifest = m
	packet.Version = fileDigest(raw)
	return packet, nil
}

func readReviewEnrollment(t pilotTicket, digest string) (fileEnrollment, error) {
	path := os.Getenv("POCKETCTL_PILOT_REVIEW_FILES")
	var g fileEnrollment
	var none fileEnrollment
	if !privateWorkspacePath(path) || !privateWorkspacePath(filepath.Dir(path)) {
		return none, session.ErrPilotDenied
	}
	raw, err := os.ReadFile(path)
	if err != nil || fileDigest(raw) != digest || json.Unmarshal(raw, &g) != nil || g.Revision != t.Revision || g.User != t.User || g.Host != t.Host || g.Row != t.OriginRow || g.Session != t.Origin || g.Generation != t.OriginGeneration {
		return none, session.ErrPilotDenied
	}
	return g, nil
}
func sampleReviewFiles(sm inspectionRuntime, policy *session.CwdPolicy, t pilotTicket, digest string) (filePacket, error) {
	var none filePacket
	g, err := readReviewEnrollment(t, digest)
	if err != nil {
		return none, err
	}
	p := inspectManagedSession(sm, policy, t.Host, t.Origin)
	if p == nil || p.Role != "source" || p.Source != "terminal" || p.Generation != g.Generation || p.Workspace != g.Workspace {
		return none, session.ErrPilotDenied
	}
	t.Mode = ""
	t.Source = p.Source
	t.Action = "review"
	if !t.live() {
		return none, session.ErrPilotDenied
	}
	packet, err := fileSnapshot(p.Cwd, g)
	if err != nil || !t.live() {
		return none, session.ErrPilotDenied
	}
	return packet, nil
}
func serveFileSample(w http.ResponseWriter, r *http.Request, host string, sm inspectionRuntime, policy *session.CwdPolicy) {
	x, ok := consumeWorkspaceRPC(os.Getenv("POCKETCTL_PILOT_TICKETS"), r.Header.Get("X-Workspace-Ticket"), "files")
	if !ok || !session.PilotEnabled() {
		http.NotFound(w, r)
		return
	}
	t := pilotTicket{User: x.User, Host: host, Revision: x.Revision, Origin: x.Request, OriginRow: x.Row, OriginGeneration: x.Generation, Request: x.Request, Expires: x.Expires}
	packet, err := sampleReviewFiles(sm, policy, t, x.Digest)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(packet)
}
func checkReviewFiles(sm *session.SessionManager, t pilotTicket) bool {
	if t.FileVersion == "" {
		return t.FileGrant == ""
	}
	if t.Mode != "review" || t.Snapshot != "" || t.OriginSource != "terminal" {
		return false
	}
	// The consumer may already own the target session lock. Never enumerate sessions here.
	root, gen, ok := sm.PilotRuntime(t.Origin)
	g, err := readReviewEnrollment(t, t.FileGrant)
	if err != nil || !ok || gen != g.Generation || root.Role != "source" || root.Workspace != g.Workspace || !root.Current() {
		return false
	}
	p, err := fileSnapshot(root.Cwd, g)
	return err == nil && p.Version == t.FileVersion
}

//go:build darwin || linux

package workspacelite

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// FileScope comes exclusively from the host enrollment and the live runtime.
// Base maps exact relative names to their pinned SHA-256, or "" for additions.
// Workspace is the registered host:device:inode, never a fresh client assertion.
type FileScope struct {
	Root, Host, Workspace string
	Base                  map[string]string
	Preview               bool
}

type FileFact struct {
	Path  string `json:"path"`
	Op    string `json:"op"`
	Bytes int    `json:"bytes"`
	SHA   string `json:"sha256"`
}
type FileManifest struct {
	Directory string     `json:"directory"`
	Head      string     `json:"head"`
	Files     []FileFact `json:"files"`
}
type FilePacket struct {
	Manifest FileManifest `json:"manifest"`
	Version  string       `json:"version"`
	Text     []string     `json:"text,omitempty"`
}

var samplePart = regexp.MustCompile("^[A-Za-z0-9._-]{1,128}$")

func sampleSum(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func validSamplePath(path string) bool {
	if len(path) > 512 {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if !samplePart.MatchString(part) || part == "." || part == ".." || strings.EqualFold(part, ".git") {
			return false
		}
	}
	return true
}

const sampleFlags = unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK

// Walk every component without following links, including the absolute root.
func sampleDir(root int, path string) (int, error) {
	fd, err := unix.Openat(root, ".", sampleFlags|unix.O_DIRECTORY, 0)
	if err != nil {
		return -1, ErrDenied
	}
	if path == "." {
		return fd, nil
	}
	for _, part := range strings.Split(path, "/") {
		next, e := unix.Openat(fd, part, sampleFlags|unix.O_DIRECTORY, 0)
		unix.Close(fd)
		if e != nil {
			return -1, ErrDenied
		}
		fd = next
	}
	return fd, nil
}

func sampleRead(root int, path string) ([]byte, error) {
	parent, e := sampleDir(root, filepath.Dir(path))
	if e != nil {
		return nil, e
	}
	defer unix.Close(parent)
	name := filepath.Base(path)
	var st, opened, end unix.Stat_t
	e = unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(e, unix.ENOENT) {
		return nil, os.ErrNotExist
	}
	if e != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Nlink != 1 || int(st.Uid) != os.Geteuid() || st.Size > 20000 {
		return nil, ErrDenied
	}
	fd, e := unix.Openat(parent, name, sampleFlags, 0)
	if e != nil {
		return nil, ErrDenied
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if unix.Fstat(fd, &opened) != nil || opened.Dev != st.Dev || opened.Ino != st.Ino || opened.Nlink != 1 || opened.Uid != st.Uid {
		return nil, ErrDenied
	}
	b, e := io.ReadAll(io.LimitReader(f, 20001))
	if e != nil || int64(len(b)) != st.Size || unix.Fstat(fd, &end) != nil || end.Size != st.Size || end.Nlink != 1 || end.Mtim != st.Mtim || end.Ctim != st.Ctim || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return nil, ErrDenied
	}
	return b, nil
}

func sampleOnce(s FileScope, paths []string) (FilePacket, error) {
	var none FilePacket
	slash, e := unix.Open("/", sampleFlags|unix.O_DIRECTORY, 0)
	if e != nil {
		return none, ErrDenied
	}
	defer unix.Close(slash)
	root, e := sampleDir(slash, s.Root[1:])
	if e != nil {
		return none, e
	}
	defer unix.Close(root)
	var st unix.Stat_t
	if unix.Fstat(root, &st) != nil || fmt.Sprintf("%s:%d:%d", s.Host, st.Dev, st.Ino) != s.Workspace {
		return none, ErrDenied
	}
	raw, e := sampleRead(root, ".git/HEAD")
	if e != nil {
		return none, ErrDenied
	}
	head := strings.TrimSuffix(string(raw), "\n")
	if strings.HasPrefix(head, "ref: refs/heads/") {
		ref := strings.TrimPrefix(head, "ref: ")
		if !validSamplePath(ref) {
			return none, ErrDenied
		}
		raw, e = sampleRead(root, ".git/"+ref)
		if e != nil {
			return none, ErrDenied
		}
		head = strings.TrimSuffix(string(raw), "\n")
	}
	if !fullSHA.MatchString(head) {
		return none, ErrDenied
	}
	packet := FilePacket{Manifest: FileManifest{Directory: sampleSum([]byte(s.Workspace)), Head: head}}
	total := 0
	for _, path := range paths {
		b, err := sampleRead(root, path)
		base := s.Base[path]
		sum := sampleSum(b)
		op := "modify"
		switch {
		case errors.Is(err, os.ErrNotExist) && base != "":
			op = "delete"
		case err != nil:
			return none, ErrDenied
		case base == "":
			op = "add"
		case base == sum:
			op = "unchanged"
		}
		total += len(b)
		if total > 24000 {
			return none, ErrDenied
		}
		packet.Manifest.Files = append(packet.Manifest.Files, FileFact{path, op, len(b), sum})
		if s.Preview {
			packet.Text = append(packet.Text, string(b))
		}
	}
	// Field order and ASCII path alphabet match agent-integration/fileVersion.
	data, err := json.Marshal(packet.Manifest)
	if err != nil {
		return none, ErrDenied
	}
	packet.Version = sampleSum(data)
	return packet, nil
}

// SampleFiles reads one repository. live must revalidate the original principal,
// connection, generation, file grant, preview capability and deadline each time.
// Reopen from / to catch a substituted root, moved HEAD or dirty-to-dirty edits.
func SampleFiles(ctx context.Context, s FileScope, live func() bool) (FilePacket, error) {
	var none FilePacket
	if live == nil || s.Host == "" || !filepath.IsAbs(s.Root) || filepath.Clean(s.Root) != s.Root || s.Root == "/" || len(s.Base) == 0 || len(s.Base) > 8 {
		return none, ErrDenied
	}
	paths := make([]string, 0, len(s.Base))
	seen := map[string]bool{}
	for path, base := range s.Base {
		key := strings.ToLower(path)
		if !validSamplePath(path) || seen[key] || base != "" && (len(base) != 64 || !fullSHA.MatchString(base)) {
			return none, ErrDenied
		}
		seen[key] = true
		paths = append(paths, path)
	}
	sort.Strings(paths)
	valid := func() bool { return ctx.Err() == nil && live() && ctx.Err() == nil }
	if !valid() {
		return none, ErrDenied
	}
	first, err := sampleOnce(s, paths)
	if err != nil || !valid() {
		return none, ErrDenied
	}
	second, err := sampleOnce(s, paths)
	if err != nil || !valid() {
		return none, ErrDenied
	}
	if first.Version != second.Version {
		return none, ErrChanged
	}
	return second, nil
}

package sessionfile

import (
	"crypto/hmac"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// No payloads or Relay credentials are persisted. Each private record is MACed
// to its owner, Relay, host and file ID. Tampering cannot create a retry grant.
type record struct {
	Unconfirmed                                        bool
	ID, Session, Root, Relative, Turn, Call, SourceSHA string
	GeneratedImage                                     bool
	// Workspace is set only for an additional Git worktree. SnapshotFor
	// associates an explicitly selected image with the original HTML link.
	Workspace, SnapshotFor string
	At                     time.Time
	Generation             int64
	Removed                bool
}

func privateRead(path string, limit int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > limit {
		return nil, errPrivate
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, errPrivate
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, errPrivate
	}
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(b)) != info.Size() {
		return nil, errPrivate
	}
	return b, nil
}

func (m *Manager) load(id string) (r record, err error) {
	b, err := privateRead(filepath.Join(m.directory, id), 64<<10)
	if err != nil {
		return r, err
	}
	if len(b) < 33 || !hmac.Equal(b[:32], mac(m.key, "record", id, string(b[32:]))) ||
		json.Unmarshal(b[32:], &r) != nil || r.ID != id || m.fileID(r.Session, r.logical()) != id ||
		r.Generation < 1 || r.Generation > maxGeneration {
		return record{}, errPrivate
	}
	return r, nil
}

func (m *Manager) save(r record) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	data := append(mac(m.key, "record", r.ID, string(b)), b...)
	f, err := os.CreateTemp(m.directory, ".pending-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err != nil || closeErr != nil {
		return errPrivate
	}
	return os.Rename(f.Name(), filepath.Join(m.directory, r.ID))
}

func (r record) target() string {
	if r.SnapshotFor != "" {
		return r.SnapshotFor
	}
	return r.Relative
}

func (r record) logical() string {
	if r.Workspace != "" {
		return "\x00worktree/" + filepath.Join(r.Root, r.target())
	}
	if r.GeneratedImage {
		return "\x00output/" + r.Relative
	}
	return r.target()
}

func (r record) hashes() []string {
	prefix := r.Session + "\x00"
	absolute := filepath.ToSlash(filepath.Join(r.Root, r.target()))
	hashes := []string{SHA([]byte(prefix + absolute))}
	if !r.GeneratedImage && r.Workspace == "" {
		hashes = append([]string{SHA([]byte(prefix + r.target()))}, hashes...)
	}
	return hashes
}

func relative(root, path string) (string, bool) {
	if !filepath.IsAbs(root) || root == "/" || !safePath(path) {
		return "", false
	}
	if filepath.IsAbs(path) {
		var err error
		if path, err = filepath.Rel(root, path); err != nil {
			return "", false
		}
	}
	path = filepath.ToSlash(filepath.Clean(path))
	if path == "." || !filepath.IsLocal(path) || !safePath(path) {
		return "", false
	}
	return path, true
}

func bind(e Evidence, workspace, outputRoot string) (record, bool) {
	r := record{Session: e.Session, Root: workspace, Turn: e.Turn, Call: e.Call, At: e.At, SourceSHA: e.Expected}
	path, ok := relative(workspace, e.Path)
	if !ok && e.GeneratedImage && filepath.IsAbs(e.Path) && outputRoot != "" {
		path = filepath.Base(e.Path)
		ok = e.Path == filepath.Join(outputRoot, path) && safePath(path)
		// Codex external images must have the exact native handle, in the
		// configured account's dedicated thread directory. No cache search.
		if !ok || strings.Contains(path, "/") || strings.TrimSuffix(path, filepath.Ext(path)) != e.Call {
			return record{}, false
		}
		r.Root = outputRoot
		r.GeneratedImage = true
	}
	if !ok || !r.GeneratedImage && !safePath(workspace) || Risky(filepath.Base(path)) {
		return record{}, false
	}
	r.Relative = path
	return r, true
}

func (m *Manager) process(w work) {
	retry := w.retry.ID != ""
	sid := w.ev.Session
	id := w.retry.ID
	var r record
	if retry {
		sid = w.retry.Session
	} else {
		root, external, ok := m.options.Resolve(sid, w.ev.approval != nil)
		if !ok || w.lease.Err() != nil {
			return
		}
		r, ok = m.bindFile(w.ev, root, external)
		if !ok {
			return
		}
		id = m.fileID(sid, r.logical())
		r.ID = id
		if w.ev.Updated && len(w.ev.PostImage) == 0 {
			if w.ev.MovedFrom == "" {
				return
			}
			original, valid := relative(root, w.ev.MovedFrom)
			if !valid {
				return
			}
			previous, err := m.load(m.fileID(sid, original))
			if err != nil || previous.Removed || previous.SourceSHA == "" || previous.Root != root {
				return
			}
			r.SourceSHA = previous.SourceSHA
		}
	}
	// A relative path, an absolute alias and an ID-only retry can converge here.
	// Serialize their durable generation transitions before any source read.
	bucket, _ := hex.DecodeString(id[:2])
	lock := &m.locks[bucket[0]%64]
	lock.Lock()
	defer lock.Unlock()
	old, err := m.load(id)
	if err != nil && !os.IsNotExist(err) {
		return
	}
	if retry {
		if err != nil || old.Removed || (w.recovering && !old.Unconfirmed) || old.Session != sid || old.Generation != w.retry.Generation || old.SourceSHA == "" {
			return
		}
		if isImage(fileFormat(old.Relative)) && !m.options.Images {
			return
		}
		root, external, ok := m.options.Resolve(sid, true)
		if !ok || !m.validRoot(old, root, external) {
			return
		}
		r = old
	} else {
		if old.Generation >= maxGeneration || !r.At.After(old.At) || old.Call == r.Call && old.Turn == r.Turn {
			return
		}
		r.Generation = old.Generation + 1
	}
	if w.lease.Err() != nil || !m.allowed(sid, true) {
		return
	}
	format := fileFormat(r.Relative)
	limit := maxDocument
	if isImage(format) {
		limit = maxSource
	}
	data, reason := readSource(r, limit, m.started, retry || w.ev.approval != nil)
	if reason == "" {
		actual := SHA(data)
		if w.ev.Updated && len(w.ev.PostImage) > 0 && !verifyPatch(data, w.ev.PostImage) {
			reason = "changed"
		} else if r.SourceSHA != "" && actual != r.SourceSHA {
			reason = "changed"
		} else {
			r.SourceSHA = actual
		}
	}
	// A changed or inaccessible manual selection must not overwrite
	// a previously valid generation, even with failure metadata.
	if w.ev.approval != nil && reason != "" {
		return
	}
	// A failed read never turns a future arbitrary replacement into a grant.
	// Keep a recoverable grant before expensive work. A disconnect while
	// compressing or waiting for transfer must not lose a verified generation.
	if !retry {
		r.Unconfirmed = reason == "" && r.SourceSHA != ""
		if m.save(r) != nil {
			return
		}
		if r.Unconfirmed {
			marker, err := os.OpenFile(filepath.Join(m.retryDir(), r.ID), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
			if err == nil {
				_ = marker.Close()
			}
		} else if old.Unconfirmed {
			_ = os.Remove(filepath.Join(m.retryDir(), r.ID))
		}
	}
	if w.lease.Err() != nil || !m.allowed(sid, true) {
		return
	}
	if reason == "" {
		if isImage(format) {
			data, format, reason = compress(w.lease, data, format)
		} else {
			data, reason = staticDocument(data, format)
		}
	}
	if reason != "" {
		data = nil
		format = fileFormat(r.Relative)
	}
	if w.lease.Err() != nil || !m.allowed(sid, true) {
		return
	}
	select {
	case m.transfer <- struct{}{}:
		defer func() { <-m.transfer }()
	case <-w.lease.Done():
		return
	}
	if w.lease.Err() != nil || !m.allowed(sid, true) {
		return
	}
	result := m.upload(w.lease, r, data, format, reason)
	if result == "unconfirmed" && reason == "" && r.Unconfirmed {
		return
	}
	if r.Unconfirmed {
		r.Unconfirmed = false
		if m.save(r) == nil {
			_ = os.Remove(filepath.Join(m.retryDir(), r.ID))
		}
	}
	if result == "removed" {
		r.Removed = true
		r.SourceSHA = ""
		_ = m.save(r)
	}
}

// Only retry reservations with no acknowledgement. This directory contains
// opaque IDs, never paths, tokens or bodies. The MACed state, generation,
// admission and digest must still match at the time the worker opens a file.
func (m *Manager) retryDir() string {
	return filepath.Join(m.directory, "unconfirmed-"+m.fileID("", "retry"))
}

func (m *Manager) reconcileLoop() {
	defer m.wg.Done()
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-m.done:
			return
		case <-m.reconcile:
		case <-tick.C:
		}
		if !m.Enabled() {
			continue
		}
		dir, err := os.Open(m.retryDir())
		if err != nil {
			continue
		}
		entries, _ := dir.ReadDir(64)
		_ = dir.Close()
		sent := 0
		for _, entry := range entries {
			id := entry.Name()
			if !entry.Type().IsRegular() || !digestRE.MatchString(id) {
				continue
			}
			r, err := m.load(id)
			if err != nil || !r.Unconfirmed || r.Removed || time.Since(r.At) > 24*time.Hour {
				_ = os.Remove(filepath.Join(m.retryDir(), id))
				continue
			}
			if !m.allowed(r.Session, true) {
				continue
			}
			retry := Retry{Type: "session_file_retry", Session: r.Session, ID: id, Generation: r.Generation}
			if m.enqueue(id, work{retry: retry, recovering: true}, true) {
				sent++
			}
			if sent >= 4 {
				break
			}
		}
	}
}

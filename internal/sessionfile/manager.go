// Package sessionfile handles read-only Codex artifact capture. A relay can
// retry previously witnessed IDs. It cannot supply a path or launch a tool.
package sessionfile

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxDocument   = 2 << 20
	maxSource     = 20 << 20
	maxImage      = 3 << 20
	maxGeneration = 1<<53 - 1
)

var (
	identifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$`)
	digestRE   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	errPrivate = errors.New("private session file state unavailable")
)

type Options struct {
	// Allowed consults the same local admission gate as the session spool.
	Allowed                       func(session string, previouslyAdmitted bool) bool
	Relay, Owner, Host, Directory string
	Images                        bool
	HTTP                          *http.Client
	// Resolve returns only a live, locally authorized workspace. The optional
	// output root is the configured Codex home's generated_images/<thread>.
	Resolve  func(sessionID string, retry bool) (workspace, outputRoot string, ok bool)
	Worktree func(workspace, candidate string) bool
}

// Evidence describes a verified write or an explicitly selected local file.
// Expected binds complete documents to their exact bytes before upload.
type Evidence struct {
	// Only set by the local confirmation handler, never by remote retry or Codex.
	approval *localApproval
	// Only the initial scan of a terminal already admitted as exited. The
	// event and the file must still postdate this daemon's startup.
	ExitedRollout                       bool
	Updated                             bool
	PostImage                           []PostImage
	MovedFrom                           string
	Session, Turn, Call, Path, Expected string
	At                                  time.Time
	GeneratedImage                      bool
}

type Retry struct {
	Type       string `json:"type"`
	Session    string `json:"session_id"`
	ID         string `json:"file_id"`
	Generation int64  `json:"generation"`
}

type lease struct {
	context.Context
	cancel context.CancelFunc
	token  string
}

type work struct {
	recovering bool
	lease      *lease
	ev         Evidence
	retry      Retry
}

type runningFile struct {
	session string
	done    chan struct{}
}

type Manager struct {
	reconcile         chan struct{}
	inflight          map[*lease]runningFile
	worktrees         map[string]rootGrant
	options           Options
	origin, directory string
	key               []byte
	started           time.Time
	mu                sync.Mutex
	locks             [64]sync.Mutex
	active            *lease
	pending           map[string]work
	processing        map[string]bool
	text, image       chan string
	transfer          chan struct{}
	done              chan struct{}
	wg                sync.WaitGroup
}

func New(o Options) (*Manager, error) {
	origin, err := relayOrigin(o.Relay)
	if err != nil || o.Owner == "" || o.Host == "" || o.Directory == "" || o.HTTP == nil || o.Resolve == nil || !supportedOS {
		return nil, errPrivate
	}
	directory := filepath.Join(o.Directory, "codex-session-files-v1")
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, errPrivate
	}
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errPrivate
	}
	keyPath := filepath.Join(directory, "key")
	if _, err := os.Lstat(keyPath); os.IsNotExist(err) {
		key := make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, errPrivate
		}
		f, err := os.OpenFile(keyPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, errPrivate
		}
		_, writeErr := f.Write(key)
		if f.Close() != nil || writeErr != nil {
			return nil, errPrivate
		}
	}
	key, err := privateRead(keyPath, 32)
	if err != nil || len(key) != 32 {
		return nil, errPrivate
	}
	httpClient := *o.HTTP
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	httpClient.Jar = nil
	o.HTTP = &httpClient
	m := &Manager{reconcile: make(chan struct{}, 1), inflight: make(map[*lease]runningFile), options: o, origin: origin, directory: directory,
		key: mac(key, origin, o.Owner, o.Host), started: time.Now(),
		pending: map[string]work{}, processing: map[string]bool{},
		text: make(chan string, 128), image: make(chan string, 32), transfer: make(chan struct{}, 2), done: make(chan struct{})}
	if err := os.MkdirAll(m.retryDir(), 0700); err != nil {
		return nil, errPrivate
	}
	if info, err := os.Lstat(m.retryDir()); err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errPrivate
	}
	m.wg.Add(4)
	go m.reconcileLoop()
	go m.worker(m.text)
	go m.worker(m.text)
	go m.worker(m.image)
	return m, nil
}

func mac(key []byte, parts ...string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(strings.Join(parts, "\x00")))
	return h.Sum(nil)
}

func SHA(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (m *Manager) fileID(session, path string) string {
	return hex.EncodeToString(mac(mac(m.key, "session", session), path))
}

func (m *Manager) SetToken(token string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != nil {
		if token == m.active.token {
			return
		}
		m.active.cancel()
		m.active = nil
		clear(m.pending)
		clear(m.worktrees)
	}
	if digestRE.MatchString(token) {
		select {
		case <-m.done:
			return
		default:
		}
		ctx, cancel := context.WithCancel(context.Background())
		m.active = &lease{ctx, cancel, token}
		select {
		case m.reconcile <- struct{}{}:
		default:
		}
	}
}

func (m *Manager) Close() {
	close(m.done)
	m.SetToken("")
	m.wg.Wait()
	m.options.HTTP.CloseIdleConnections()
}

func (m *Manager) Enabled() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.active != nil
}

func (m *Manager) Submit(e Evidence) bool {
	if m == nil || !identifier.MatchString(e.Session) || !identifier.MatchString(e.Turn) ||
		!identifier.MatchString(e.Call) || e.At.Before(m.started) || e.At.After(time.Now().Add(time.Second)) ||
		(!safePath(e.Path) && !(e.GeneratedImage && filepath.IsAbs(e.Path) && len(e.Path) <= 4096 && safePath(filepath.Base(e.Path)))) || (e.Expected != "" && !digestRE.MatchString(e.Expected)) {
		return false
	}
	format := fileFormat(e.Path)
	image := isImage(format)
	if len(e.Session) > 64 || strings.HasPrefix(filepath.Base(e.Path), ".") || strings.ContainsAny(filepath.Base(e.Path), "?#") || format == "" || image && !m.options.Images || e.GeneratedImage && !image {
		return false
	}
	// Keep snapshots on the image worker independently of an in-flight
	// HTML write. Their shared target is serialized by the file ID lock.
	keyPath := filepath.Clean(e.Path)
	if e.approval != nil && e.approval.snapshotFor != "" {
		keyPath += "\x00snapshot/" + e.approval.snapshotFor
	}
	key := SHA([]byte(e.Session + "\x00" + keyPath))
	return m.enqueue(key, work{ev: e}, image)
}

func (m *Manager) Retry(r Retry) bool {
	if m == nil || r.Type != "session_file_retry" || !identifier.MatchString(r.Session) ||
		!digestRE.MatchString(r.ID) || r.Generation < 1 || r.Generation > maxGeneration {
		return false
	}
	// Route retries through the single image worker: no untrusted message can
	// select the image codec, root, or additional image concurrency.
	return m.enqueue(r.ID, work{retry: r}, true)
}

func (m *Manager) enqueue(key string, w work, image bool) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active == nil || w.ev.approval != nil && m.active != w.ev.approval.connection {
		return false
	}
	w.lease = m.active
	if prior, ok := m.pending[key]; ok && !prior.ev.At.Before(w.ev.At) {
		return w.ev.approval == nil
	}
	if !m.processing[key] {
		q := m.text
		if image {
			q = m.image
		}
		select {
		case q <- key:
		default:
			return false
		}
		m.processing[key] = true
	}
	m.pending[key] = w
	return true
}

func (m *Manager) worker(q <-chan string) {
	defer m.wg.Done()
	for {
		select {
		case <-m.done:
			return
		case key := <-q:
			for {
				m.mu.Lock()
				w, ok := m.pending[key]
				delete(m.pending, key)
				if !ok {
					delete(m.processing, key)
				}
				m.mu.Unlock()
				if !ok {
					break
				}
				if w.lease.Err() == nil {
					m.run(w)
				}
			}
		}
	}
}

func (w work) session() string {
	if w.retry.Session != "" {
		return w.retry.Session
	}
	return w.ev.Session
}

func (m *Manager) allowed(sid string, admitted bool) bool {
	return m.options.Allowed == nil || m.options.Allowed(sid, admitted)
}

func (m *Manager) run(w work) {
	sid := w.session()
	ctx, cancel := context.WithCancel(w.lease)
	w.lease = &lease{ctx, cancel, w.lease.token}
	running := runningFile{sid, make(chan struct{})}
	m.mu.Lock()
	m.inflight[w.lease] = running
	m.mu.Unlock()
	defer func() {
		cancel()
		m.mu.Lock()
		delete(m.inflight, w.lease)
		close(running.done)
		m.mu.Unlock()
	}()
	// A watcher can deliver its first native record just before Relay's
	// admission response. Wait without opening the path or requesting a slot.
	for n := 0; !m.allowed(sid, w.retry.ID != "" || w.ev.ExitedRollout || w.ev.approval != nil); n++ {
		if n >= 40 {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}
	if ctx.Err() == nil {
		m.process(w)
	}
}

// StopSession is called after the durable sync exclusion is recorded. Waiting
// for workers prevents the detach receipt racing an already-started PUT.
func (m *Manager) StopSession(ctx context.Context, sid string) bool {
	m.mu.Lock()
	var drains []chan struct{}
	delete(m.worktrees, sid)
	for key, w := range m.pending {
		if w.session() == sid {
			delete(m.pending, key)
		}
	}
	for l, r := range m.inflight {
		if r.session == sid {
			l.cancel()
			drains = append(drains, r.done)
		}
	}
	m.mu.Unlock()
	for _, done := range drains {
		select {
		case <-ctx.Done():
			return false
		case <-done:
		}
	}
	return true
}

func fileFormat(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".md", ".markdown":
		return "markdown"
	case ".html", ".htm":
		return "html"
	case ".png":
		return "png"
	case ".jpg", ".jpeg":
		return "jpeg"
	case ".webp":
		return "webp"
	}
	return ""
}

func isImage(format string) bool { return format == "png" || format == "jpeg" || format == "webp" }

func safePath(path string) bool {
	if filepath.IsAbs(path) {
		// The authorized workspace itself may be a native isolated worktree.
		path = strings.Replace(path, "/.codex/worktrees/", "/worktrees/", 1)
	}
	if len(path) == 0 || len(path) > 4096 || !utf8.ValidString(path) || strings.TrimSpace(path) != path ||
		len(filepath.Base(path)) > 255 || strings.ContainsAny(path, "\\:") {
		return false
	}
	for _, r := range path {
		if r < 32 || r == 127 || r >= 0x202a && r <= 0x202e || r >= 0x2066 && r <= 0x2069 {
			return false
		}
	}
	for _, part := range strings.Split(strings.ToLower(path), "/") {
		switch part {
		case "..", ".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".pocketctl", ".codex", ".password-store", "credentials", "secrets", "keychains":
			return false
		}
		if strings.HasPrefix(part, ".env") || strings.HasPrefix(part, "id_rsa") || strings.HasPrefix(part, "id_ed25519") {
			return false
		}
	}
	return true
}

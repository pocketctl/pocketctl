package session

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"
	"github.com/pocketctl/pocketctl/internal/protocol"
	_ "modernc.org/sqlite"
)

const (
	codexUsageRetryDelay = time.Second
	codexMaxPendingUsage = 128
)

// A native usage notification contains neither its model nor its rollout path.
// Only the session_meta and turn_context in the originating HOME are evidence.
type codexUsageRollout struct {
	hint string // immutable path from thread/started or thread/resume

	mu         sync.Mutex
	path       string // relative to usageHome when configured
	nextLookup time.Time
	file       os.FileInfo
	offset     int64
	ordinal    int64 // zero-based physical line in the rollout
	boundary   int64 // pending native subagent_history_start_ordinal
	owner      string
	thread     string
	models     map[string]string
}

func (p *codexProjection) resolveUsageModel(event *protocol.DaemonEvent) {
	if event.SourceTurnID == "" {
		return
	}
	p.mu.Lock()
	r := p.usageRollouts[event.SessionID]
	if r == nil && p.usageHome != "" {
		r = &codexUsageRollout{}
		p.usageRollouts[event.SessionID] = r
	}
	p.mu.Unlock()
	if r != nil {
		event.UsageMeta.Model = r.modelForTurn(p.usageHome, event.SessionID, event.SourceTurnID)
	}
}

func (r *codexUsageRollout) modelForTurn(home, thread, turn string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	f := openCodexUsageFile(home, r.path)
	if f == nil {
		if time.Now().Before(r.nextLookup) {
			return ""
		}
		r.nextLookup = time.Now().Add(codexUsageRetryDelay)
		r.path = codexUsagePath(home, r.hint)
		if r.path == "" && home != "" {
			r.path = findCodexUsageRollout(home, thread)
		}
		f = openCodexUsageFile(home, r.path)
		if f == nil {
			return ""
		}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	compressed := strings.HasSuffix(r.path, ".zst")
	same := r.file != nil && os.SameFile(r.file, info)
	if compressed && same && r.file.Size() == info.Size() && r.file.ModTime().Equal(info.ModTime()) {
		return r.models[turn]
	}
	if compressed || !same || info.Size() < r.offset || (r.file.Size() == info.Size() && !r.file.ModTime().Equal(info.ModTime())) {
		r.offset, r.owner, r.thread = 0, "", ""
		r.ordinal, r.boundary = 0, 0
		r.models = make(map[string]string)
	}
	r.file = info
	if compressed {
		// An archive has no seekable plaintext offsets. Read each file version
		// once and publish only after the decoder verifies the complete stream.
		decoder, err := zstd.NewReader(io.NewSectionReader(f, 0, info.Size()), zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(128<<20))
		if err != nil {
			return ""
		}
		err = r.readLines(decoder, thread)
		decoder.Close()
		if err != io.EOF {
			r.models = nil
		}
	} else if info.Size() > r.offset {
		// Snapshot EOF. A concurrent append or partial final line is picked up
		// by the next notification or the pending usage retry.
		if err := r.readLines(io.NewSectionReader(f, r.offset, info.Size()-r.offset), thread); err != io.EOF {
			return ""
		}
	}
	return r.models[turn]
}

func (r *codexUsageRollout) readLines(input io.Reader, thread string) error {
	reader := bufio.NewReaderSize(input, 64<<10)
	for {
		line, err := reader.ReadSlice('\n')
		size := int64(len(line))
		relevant := r.ordinal == r.boundary || (r.boundary == 0 &&
			(bytes.Contains(line, []byte(`"turn_context"`)) || bytes.Contains(line, []byte(`"session_meta"`))))
		if err == bufio.ErrBufferFull {
			// Most large records are tool output or images. Discard their
			// continuation without allocating the entire record.
			if relevant {
				line = bytes.Clone(line)
			}
			for err == bufio.ErrBufferFull {
				var fragment []byte
				fragment, err = reader.ReadSlice('\n')
				size += int64(len(fragment))
				if relevant {
					line = append(line, fragment...)
				}
			}
		}
		if err != nil {
			return err
		}
		r.offset += size
		if relevant {
			r.observe(line, thread)
		}
		r.ordinal++
	}
}

func (r *codexUsageRollout) observe(line []byte, thread string) {
	var record struct {
		Type    string `json:"type"`
		Payload struct {
			ID           string `json:"id"`
			Type         string `json:"type"`
			ThreadID     string `json:"thread_id"`
			TurnID       string `json:"turn_id"`
			Model        string `json:"model"`
			HistoryStart int64  `json:"subagent_history_start_ordinal"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &record) != nil {
		return
	}
	if r.ordinal == 0 {
		if record.Type == "session_meta" {
			r.owner, r.thread = record.Payload.ID, record.Payload.ID
			r.boundary = record.Payload.HistoryStart
		}
		return
	}
	if r.boundary != 0 {
		// A fork copies its parent's session_meta and turns. Restore the
		// child's ownership only at its exact, verified native boundary.
		if r.ordinal == r.boundary && record.Type == "event_msg" && record.Payload.Type == "thread_settings_applied" && record.Payload.ThreadID == r.owner {
			r.boundary = 0
		}
		return
	}
	switch record.Type {
	case "session_meta":
		r.thread = record.Payload.ID
	case "turn_context":
		turn, model := record.Payload.TurnID, strings.TrimSpace(record.Payload.Model)
		if r.owner == thread && r.thread == thread && (record.Payload.ThreadID == "" || record.Payload.ThreadID == thread) && turn != "" && model != "" {
			if previous, exists := r.models[turn]; exists && previous != model {
				// Conflicting native models cannot identify an individual
				// delayed usage notification within this turn.
				model = ""
			}
			r.models[turn] = model
		}
	}
}

// Prefer the native index. Its path is only a hint and is verified against
// the HOME, the file owner, and the requested native turn on every binding.
func findCodexUsageRollout(home, thread string) string {
	statePath := filepath.Join(home, "state_5.sqlite")
	if info, err := os.Lstat(statePath); err == nil && info.Mode().IsRegular() {
		uriPath := "/" + strings.TrimPrefix(filepath.ToSlash(statePath), "/")
		dsn := (&url.URL{Scheme: "file", Path: uriPath, RawQuery: "mode=ro"}).String()
		if db, err := sql.Open("sqlite", dsn); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			var path string
			err = db.QueryRowContext(ctx, "SELECT rollout_path FROM threads WHERE id = ?", thread).Scan(&path)
			cancel()
			db.Close()
			if err == nil {
				if found := codexUsagePath(home, path); found != "" {
					return found
				}
			}
		}
	}
	id, err := uuid.Parse(thread)
	if err != nil || id.String() != thread {
		return ""
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return ""
	}
	defer root.Close()
	// Native UUIDv7 carries the creation instant. The previous and next UTC
	// days cover local timezone boundaries without walking the sessions tree.
	dirs := []string{"archived_sessions"}
	if id.Version() == 7 {
		sec, nano := id.Time().UnixTime()
		date := time.Unix(sec, nano).UTC()
		for day := -1; day <= 1; day++ {
			dirs = append(dirs, filepath.Join("sessions", date.AddDate(0, 0, day).Format("2006/01/02")))
		}
	}
	var found string
	for _, dir := range dirs {
		entries, err := fs.ReadDir(root.FS(), filepath.ToSlash(dir))
		if err != nil && !os.IsNotExist(err) {
			return ""
		}
		for _, entry := range entries {
			name := strings.TrimSuffix(entry.Name(), ".zst")
			if !strings.HasPrefix(name, "rollout-") || !strings.HasSuffix(name, "-"+thread+".jsonl") {
				continue
			}
			path := codexUsagePath(home, filepath.Join(home, dir, entry.Name()))
			if path != "" {
				if found != "" && found != path {
					return "" // competing copies without an authoritative locator
				}
				found = path
			}
		}
	}
	return found
}

func codexUsagePath(home, path string) string {
	if path == "" || !filepath.IsAbs(path) {
		return ""
	}
	if home == "" {
		return path // standalone projector with a native started/resumed path
	}
	for _, candidate := range []string{path, path + ".zst"} {
		if !strings.HasSuffix(candidate, ".jsonl") && !strings.HasSuffix(candidate, ".jsonl.zst") {
			continue
		}
		canonical, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		if !isSubPath(filepath.Join(home, "sessions"), canonical) && !isSubPath(filepath.Join(home, "archived_sessions"), canonical) {
			continue
		}
		if info, err := os.Lstat(canonical); err == nil && info.Mode().IsRegular() {
			rel, _ := filepath.Rel(home, canonical)
			return rel
		}
	}
	return ""
}

func openCodexUsageFile(home, path string) *os.File {
	if path == "" {
		return nil
	}
	absolute := path
	if home != "" {
		absolute = filepath.Join(home, path)
	}
	if info, err := os.Lstat(absolute); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	var f *os.File
	if home != "" {
		f, _ = os.OpenInRoot(home, path)
	} else {
		f, _ = os.Open(path)
	}
	return f
}

type codexPendingUsage struct {
	event    protocol.DaemonEvent
	received time.Time
	retryAt  time.Time
}

// Hold the original event for one retry. Keep usage for each thread in native
// receipt order, including when the next notification already has evidence.
func (c *codexCoordinator) queueUsage(p *codexProjection, event protocol.DaemonEvent, received time.Time) bool {
	if p.usageHome == "" || event.SourceTurnID == "" {
		return false
	}
	var retryAt time.Time
	if event.UsageMeta.Model == "" {
		retryAt = time.Now().Add(codexUsageRetryDelay)
	} else {
		for i := len(p.pendingUsage) - 1; i >= 0; i-- {
			if prior := p.pendingUsage[i]; prior.event.SessionID == event.SessionID {
				retryAt = prior.retryAt
				break
			}
		}
		if retryAt.IsZero() {
			return false
		}
	}
	if len(p.pendingUsage) == codexMaxPendingUsage {
		oldest := p.pendingUsage[0]
		p.pendingUsage[0] = codexPendingUsage{}
		p.pendingUsage = p.pendingUsage[1:]
		c.publishProjectedAt([]protocol.DaemonEvent{oldest.event}, oldest.received)
	}
	p.pendingUsage = append(p.pendingUsage, codexPendingUsage{event, received, retryAt})
	return true
}

func (c *codexCoordinator) flushPendingUsage(p *codexProjection, now time.Time, draining bool) {
	kept := p.pendingUsage[:0]
	for _, usage := range p.pendingUsage {
		if !draining && now.Before(usage.retryAt) {
			kept = append(kept, usage)
			continue
		}
		if usage.event.UsageMeta.Model == "" {
			p.resolveUsageModel(&usage.event)
		}
		c.projectionMu.Lock()
		// The original usage was admitted while this connection was current.
		// Preserve it on reconnect. Publication still checks admission,
		// retirement and adoption fences for the session.
		c.publishProjectedAt([]protocol.DaemonEvent{usage.event}, usage.received)
		c.projectionMu.Unlock()
	}
	clear(p.pendingUsage[len(kept):])
	p.pendingUsage = kept
}

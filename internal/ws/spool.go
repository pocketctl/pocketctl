package ws

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	"github.com/pocketctl/pocketctl/internal/usageanalytics"
)

// spool persists the daemon's unacked outbound events to a local file so a
// daemon *process* crash/restart doesn't lose them. The in-memory outBuf already
// gives at-least-once delivery across a relay reconnect, but it evaporates if the
// daemon process dies; the spool is its durable mirror.
//
// Layout: newline-delimited JSON — one buffered event per line (the exact bytes
// that go on the wire, which already embed the seq). Appends happen per enqueue
// (no fsync: a process crash leaves the OS page cache intact, which is all we
// need; we are not guarding against power loss). Partial ACKs blank the prefix
// in place. Even older readers skip whitespace-only lines. Occasional atomic
// compaction bounds the dead space, and a fully ACKed file is truncated.
//
// All spool methods are nil-safe: when spooling is disabled (c.spool == nil) the
// client degrades to the previous in-memory-only behaviour.
type spool struct {
	// Account- and daemon-scoped sidecar, never truncated by transport ACKs.
	daily        *usageanalytics.Daily
	usageStopped atomic.Bool
	mu           sync.Mutex
	path         string
	f            *os.File
	cleared      int  // bytes of blank records since the last compaction
	needsRewrite bool // a missing append can be masked by old padding of the same size
}

// openSpool opens (creating parent dirs + file) the append handle for path.
func openSpool(path string) (*spool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0600)
	if err != nil {
		return nil, err
	}
	// A crash between the payload and its newline must not cause the next
	// append to be swallowed by an unterminated (possibly corrupt) record.
	info, err := f.Stat()
	if err == nil && info.Size() > 0 {
		var last [1]byte
		if _, err = f.ReadAt(last[:], info.Size()-1); err == nil && last[0] != '\n' {
			_, err = f.Write([]byte{'\n'})
		}
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return &spool{path: path, f: f}, nil
}

// append writes one event's wire bytes as a line. Best-effort: I/O errors are
// swallowed (the in-memory buffer remains the source of truth this session).
func (s *spool) append(data []byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.f == nil {
		s.needsRewrite = true
		return
	}
	// A failed append can leave a partial line, including when the disk
	// had no space for a newline. Separate later records until the next
	// successful rewrite. Recovery skips the extra blank lines.
	if s.needsRewrite {
		if _, err := s.f.Write([]byte{'\n'}); err != nil {
			return
		}
	}
	// Keep the newline in the same write for small frames. Copy into local
	// storage because the caller still owns the frame and its spare capacity.
	const smallLineBytes = 1024
	if len(data) < smallLineBytes {
		var line [smallLineBytes]byte
		copy(line[:], data)
		line[len(data)] = '\n'
		if _, err := s.f.Write(line[:len(data)+1]); err != nil {
			s.needsRewrite = true
		}
		return
	}
	_, dataErr := s.f.Write(data)
	_, newlineErr := s.f.Write([]byte{'\n'})
	if dataErr != nil || newlineErr != nil {
		s.needsRewrite = true
	}
}

// quarantine preserves an original frame before the ordered spool replaces it
// with a bounded diagnostic event. The append-only sidecar is deliberately not
// replayed; it exists for local diagnosis and manual recovery only.
func (s *spool) quarantine(data []byte) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	qf, err := os.OpenFile(s.path+".quarantine", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	if _, err = qf.Write(data); err == nil {
		_, err = qf.Write([]byte{'\n'})
	}
	if closeErr := qf.Close(); err == nil {
		err = closeErr
	}
	return err
}

// Reclaim at least 64 KiB per compaction and never copy more live bytes
// than have been retired. This also bounds slack for a small sliding window.
var spoolBlanks = bytes.Repeat([]byte{' '}, 64<<10)

func (s *spool) trim(acked, live int, events []bufferedEvent) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if live == 0 && s.f != nil && s.f.Truncate(0) == nil {
		s.cleared = 0
		s.needsRewrite = false
		return
	}
	if !s.needsRewrite && live > 0 && s.cleared+acked < max(len(spoolBlanks), live) && s.blankPrefix(acked, live) {
		s.cleared += acked
		return
	}
	if err := s.rewriteLocked(events, false); err != nil {
		s.needsRewrite = true
	}
}

// Keep O_APPEND on the main handle. A separate positional write erases the
// confirmed payload but leaves its final newline and the entire suffix intact,
// even on a short write. A previous crash, skipped corrupt line or failed append
// can invalidate offsets. In that case rebuild from the authoritative outBuf.
func (s *spool) blankPrefix(acked, live int) (cleared bool) {
	if s.f == nil {
		return false
	}
	current, err := s.f.Stat()
	if err != nil || current.Size() != int64(s.cleared+acked+live) {
		return false
	}
	f, err := os.OpenFile(s.path, os.O_WRONLY, 0)
	if err != nil {
		return false
	}
	defer func() {
		if err := f.Close(); err != nil {
			cleared = false
		}
	}()
	info, err := f.Stat()
	if err != nil || !os.SameFile(current, info) {
		return false
	}
	for offset, end := s.cleared, s.cleared+acked-1; offset < end; {
		n, err := f.WriteAt(spoolBlanks[:min(end-offset, len(spoolBlanks))], int64(offset))
		if err != nil {
			return false
		}
		offset += n
	}
	return true
}

// quarantineAndRewrite preserves rejected originals, then atomically replaces
// the replay spool with their same-sequence bounded diagnostics.
func (s *spool) quarantineAndRewrite(originals [][]byte, events []bufferedEvent) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	qf, err := os.OpenFile(s.path+".quarantine", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	for _, original := range originals {
		if _, err = qf.Write(original); err != nil {
			break
		}
		if _, err = qf.Write([]byte{'\n'}); err != nil {
			break
		}
	}
	if err == nil {
		err = qf.Sync()
	}
	if closeErr := qf.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return s.rewriteLocked(events, true)
}

func (s *spool) rewriteLocked(events []bufferedEvent, syncBeforeRename bool) error {
	tmp := s.path + ".tmp"
	tf, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(tf, 32<<10)
	for _, be := range events {
		if _, err = w.Write(be.data); err != nil {
			break
		}
		if err = w.WriteByte('\n'); err != nil {
			break
		}
	}
	if err == nil {
		err = w.Flush()
	}
	if err == nil && syncBeforeRename {
		err = tf.Sync()
	}
	if closeErr := tf.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if s.f != nil {
		_ = s.f.Close()
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		if nf, openErr := os.OpenFile(s.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600); openErr == nil {
			s.f = nf
		} else {
			s.f = nil
		}
		return err
	}
	s.cleared = 0
	s.needsRewrite = false
	if nf, err := os.OpenFile(s.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600); err == nil {
		s.f = nf
	} else {
		s.f = nil
	}
	return nil
}

// Close releases the spool's append handle. Nil-safe (matches append/trim).
// PR5: added so callers can release the file handle — required on Windows where
// an open handle blocks file deletion (TempDir cleanup). Was a prod gap found
// during C+D test-debt cleanup.
func (s *spool) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.f == nil {
		return nil
	}
	err := s.f.Close()
	if s.daily != nil {
		err = errors.Join(err, s.daily.Close())
	}
	s.f = nil
	return err
}

// loadSpool reads any previously-spooled unacked events from path, in seq order.
// Unparseable lines (e.g. a partial final record from a crash mid-append) are
// skipped. A missing file is not an error.
func loadSpool(path string) ([]bufferedEvent, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []bufferedEvent
	for _, line := range bytes.Split(raw, []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var probe struct {
			Seq int64 `json:"seq"`
		}
		if json.Unmarshal(line, &probe) != nil || probe.Seq <= 0 {
			continue
		}
		cp := make([]byte, len(line)) // bytes.Split aliases the backing array
		copy(cp, line)
		out = append(out, bufferedEvent{seq: probe.Seq, data: cp})
	}
	return out, nil
}

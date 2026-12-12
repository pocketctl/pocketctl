package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/session"
)

// The first user message and the first answer can arrive on separate polls.
// Keep only their bounded extracts and the cursor, never the transcript or an
// open descriptor. The normal path is the file already resolved by hydration.
type titleFile struct {
	path             string
	info             os.FileInfo
	offset           int64
	lines            int
	user, assistant  string
	retryAfter       time.Time
	awaitingNewline  bool
	skippingOversize bool
}

func (s *titleFile) collect(sm *session.SessionManager, agent, id, cwd string) {
	const limit = 500
	if time.Now().Before(s.retryAfter) {
		return
	}
	f, err := os.Open(s.path)
	if err != nil {
		// Use the regular resolver (including primary-home precedence) only on
		// first use or after losing the binding. Rate-limit missing-file retries.
		path, err := adapter.ResolveJSONLPathFor(agent, id, cwd)
		if err != nil {
			s.retryAfter = time.Now().Add(5 * time.Second)
			return
		}
		s.path = path
		f, err = os.Open(path)
		if err != nil {
			s.retryAfter = time.Now().Add(5 * time.Second)
			return
		}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	if s.info != nil && (!os.SameFile(s.info, info) || info.Size() < s.info.Size() ||
		(info.Size() == s.info.Size() && !info.ModTime().Equal(s.info.ModTime()))) {
		*s = titleFile{path: s.path}
	}
	s.info = info
	if s.lines >= limit || info.Size() == s.offset {
		return
	}
	if _, err := f.Seek(s.offset, io.SeekStart); err != nil {
		return
	}
	const maxRecord = 1 << 20
	scanner := bufio.NewScanner(f)
	scanner.Buffer(nil, maxRecord)
	// A complete JSON object at EOF is usable even without a final newline.
	// Leave partial data unconsumed. A delimiter added on a later poll still
	// belongs to the previous record and must not count toward the 500 twice.
	scanner.Split(func(data []byte, eof bool) (int, []byte, error) {
		advance, token, err := bufio.ScanLines(data, eof)
		// A large tool result can span polls. Discard it in bounded chunks
		// before Scanner hits its token limit, counting the line only once.
		if s.skippingOversize || (advance == 0 && len(data) >= maxRecord) {
			if advance == 0 || data[advance-1] != '\n' {
				s.skippingOversize = true
				s.offset += int64(len(data))
				return len(data), nil, nil
			}
			s.skippingOversize = false
			s.offset += int64(advance)
			return advance, []byte{}, nil
		}
		if advance > 0 {
			unterminated := data[advance-1] != '\n'
			if unterminated && !json.Valid(token) {
				return 0, nil, nil
			}
			if s.awaitingNewline && len(token) == 0 {
				token = nil
			}
			s.awaitingNewline = unterminated
			s.offset += int64(advance)
		}
		return advance, token, err
	})
	for s.lines < limit && scanner.Scan() {
		s.lines++
		if len(scanner.Bytes()) == 0 {
			continue
		}
		line := []string{scanner.Text()}
		if s.user == "" {
			s.user = adapter.ExtractFirstUserMessageFor(line, 200, agent)
		}
		if s.assistant == "" {
			s.assistant = adapter.ExtractFirstAssistantMessageFor(line, 200, agent)
		}
		if s.user != "" && s.assistant != "" {
			sm.GenerateTitle(id, s.user, s.assistant)
			s.user, s.assistant = "", ""
			return
		}
	}
}

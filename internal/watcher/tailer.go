package watcher

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/config"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
)

// SubAgentMeta holds metadata parsed from a sub-agent's .meta.json file.
type SubAgentMeta struct {
	AgentID     string // extracted from filename: agent-<id>.meta.json
	AgentType   string `json:"agentType"`
	Description string `json:"description"`
	ToolUseID   string `json:"toolUseId"`
}

// DiscoverSubAgents scans the subagents/ directory adjacent to a parent JSONL file.
// parentJSONLPath is the full path to the parent session's .jsonl file.
func DiscoverSubAgents(parentJSONLPath string) ([]SubAgentMeta, error) {
	// Derive subagents directory: /path/<session-id>.jsonl → /path/<session-id>/subagents/
	dir := filepath.Dir(parentJSONLPath)
	sessionDir := strings.TrimSuffix(filepath.Base(parentJSONLPath), ".jsonl")
	subagentsDir := filepath.Join(dir, sessionDir, "subagents")

	entries, err := os.ReadDir(subagentsDir)
	if err != nil {
		return nil, nil // directory doesn't exist yet — not an error
	}

	var metas []SubAgentMeta
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "agent-") || !strings.HasSuffix(name, ".meta.json") {
			continue
		}
		// Extract agent ID from filename: agent-<id>.meta.json
		agentID := strings.TrimPrefix(name, "agent-")
		agentID = strings.TrimSuffix(agentID, ".meta.json")

		data, err := os.ReadFile(filepath.Join(subagentsDir, name))
		if err != nil {
			continue
		}

		var meta SubAgentMeta
		if err := json.Unmarshal(data, &meta); err != nil {
			continue
		}
		meta.AgentID = agentID
		metas = append(metas, meta)
	}
	return metas, nil
}

// SubAgentJSONLPath returns the JSONL file path for a sub-agent.
func SubAgentJSONLPath(parentJSONLPath string, agentID string) string {
	dir := filepath.Dir(parentJSONLPath)
	sessionDir := strings.TrimSuffix(filepath.Base(parentJSONLPath), ".jsonl")
	return filepath.Join(dir, sessionDir, "subagents", "agent-"+agentID+".jsonl")
}

// JSONLTailer tracks and reads new lines from an agent's JSONL session file.
// Reuse the file handle and agent-specific parser. Idle tailers hold no read buffer.
type JSONLTailer struct {
	mu              sync.Mutex
	filePath        string
	offset          int64
	file            *os.File
	codexChild      bool
	childRotated    bool
	paused          atomic.Bool         // D2: paused during sendToIdleTerminal to avoid double-forward
	parser          adapter.JSONLParser // agent-specific stateful parser
	stableEventIDs  bool
	eventSourceID   string
	lineIndex       int64
	forwardedLine   atomic.Int64 // PTY update cursor, advanced only after forwarding a batch
	notBefore       time.Time
	localInputStart int64 // existing bytes when opened are history
	codexHome       string
	replayUntil     int64
	claudeV2        bool
	maxRecordBytes  int
}

type codexSessionSeedable interface {
	SetSessionID(string)
}

func rolloutHome(path, agent string) string {
	if agent == adapter.AgentCodex {
		if profile, ok := adapter.CodexHomeProfileForPath(path); ok {
			return profile.Home
		}
	}
	return ""
}

func seedCodexTailerSession(parser adapter.JSONLParser, agentType, filePath string) {
	if agentType != adapter.AgentCodex {
		return
	}
	meta, ok := adapter.ReadCodexRolloutMetadata(filePath)
	if !ok || meta.ID == "" {
		return
	}
	if seedable, ok := parser.(codexSessionSeedable); ok {
		seedable.SetSessionID(meta.ID)
	}
}

// Pause stops the tailer from forwarding new lines (used during sendToIdleTerminal
// to avoid double-forwarding stdout-captured events via adapter).
func (t *JSONLTailer) Pause() { t.paused.Store(true) }

// Resume re-enables line forwarding after a Pause.
func (t *JSONLTailer) Resume() { t.paused.Store(false) }

// IsPaused reports whether the tailer is currently paused.
func (t *JSONLTailer) IsPaused() bool { return t.paused.Load() }

func (t *JSONLTailer) StableEventIDs() bool { return t.stableEventIDs }

// SetPendingCmd records the slash command from a user message so the parser
// can attach it (e.g. "/compact") to the next command_receipt event.
func (t *JSONLTailer) SetPendingCmd(content string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.parser != nil {
		t.parser.SetPendingCmd(content)
	}
}

// NewJSONLTailer creates a tailer for the given JSONL file path.
// It starts from the end of the file (no historical replay). agentType selects
// the JSONL schema parser ("claude-code" / "codex").
func NewJSONLTailer(filePath, agentType string) (*JSONLTailer, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, fmt.Errorf("stat jsonl file: %w", err)
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, fmt.Errorf("open jsonl file: %w", err)
	}
	parser := adapter.NewJSONLParser(agentType)
	seedCodexTailerSession(parser, agentType, filePath)
	if claude, ok := parser.(*adapter.JSONLStreamParser); ok {
		// Restore incremental tasks before tailing from EOF without emitting old events.
		if err := claude.RestoreTaskState(io.LimitReader(f, info.Size())); err != nil {
			f.Close()
			return nil, fmt.Errorf("restore Claude task state: %w", err)
		}
	}
	return &JSONLTailer{
		filePath:        filePath,
		codexHome:       rolloutHome(filePath, agentType),
		localInputStart: info.Size(),
		eventSourceID:   CodexReplaySourceID(filePath),
		offset:          info.Size(), // Start from end
		file:            f,
		parser:          parser,
	}, nil
}

// NewJSONLTailerFromStart creates a tailer that reads from the beginning.
// agentType selects the JSONL schema parser ("claude-code" / "codex").
func NewJSONLTailerFromStart(filePath, agentType string) (*JSONLTailer, error) {
	return newJSONLTailerFromStart(filePath, agentType, false)
}

// ResumePTYTailer rebuilds parser state from the delivered prefix without
// publishing old turns again. Newly appended records still start at the cursor.
func ResumePTYTailer(filePath, agentType string, line int64) (*JSONLTailer, error) {
	t, err := newJSONLTailerFromLine(filePath, agentType, false, line)
	if err == nil {
		t.forwardedLine.Store(t.lineIndex)
	}
	return t, err
}

func (t *JSONLTailer) ForwardedLine() int64 { return t.forwardedLine.Load() }

// NewCodexObserverJSONLTailerFromStart reads a Desktop-owned Codex rollout
// with deterministic fallback record identities. Desktop history is replayed
// from the beginning after daemon restarts, so projections without a native
// semantic ID need an ID stable across tailer instances for Relay deduplication.
// Terminal startup hydration also uses this reader so fallback CLI history
// cannot manufacture new durable events after every daemon restart.
func NewCodexObserverJSONLTailerFromStart(filePath string) (*JSONLTailer, error) {
	absolutePath, err := filepath.Abs(filePath)
	if err != nil {
		return nil, fmt.Errorf("canonicalize Codex observer jsonl path: %w", err)
	}
	tailer, err := newJSONLTailerFromStart(filePath, adapter.AgentCodex, true)
	if err != nil {
		return nil, err
	}
	// Equivalent relative/absolute spellings name one source. A move or rename
	// intentionally changes this canonical path and therefore starts a new source.
	tailer.eventSourceID = CodexReplaySourceID(filepath.Clean(absolutePath))
	tailer.maxRecordBytes = codexObserverRecordLimit
	return tailer, nil
}

// NewClaudeJSONLTailerFromStart enables the Claude-only loss-aware reader and
// deterministic record identities. Codex callers continue using
// NewJSONLTailerFromStart and retain their existing behavior.
func NewClaudeJSONLTailerFromStart(filePath, sessionID string) (*JSONLTailer, error) {
	tailer, err := newJSONLTailerFromStart(filePath, adapter.AgentClaude, true)
	if err != nil {
		return nil, err
	}
	tailer.claudeV2 = true
	tailer.maxRecordBytes = 8 * 1024 * 1024
	source := sessionID + "|" + filepath.Clean(filePath)
	tailer.eventSourceID = fmt.Sprintf("%x", sha256.Sum256([]byte(source)))[:24]
	return tailer, nil
}

func ClaudeJSONLV2Enabled() bool {
	switch strings.ToLower(strings.TrimSpace(config.DaemonSwitch("POCKETCTL_CLAUDE_JSONL_V2"))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// newJSONLTailerFromStart optionally assigns stable record identities. The
// option is intentionally private and used only for Codex child migration;
// ordinary Codex/Claude and Claude child replay keep their legacy hashes.
func newJSONLTailerFromStart(filePath, agentType string, stableEventIDs bool) (*JSONLTailer, error) {
	return newJSONLTailerFromLine(filePath, agentType, stableEventIDs, 0)
}

func newJSONLTailerFromLine(filePath, agentType string, stableEventIDs bool, startLine int64) (*JSONLTailer, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, fmt.Errorf("stat jsonl file: %w", err)
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, fmt.Errorf("open jsonl file: %w", err)
	}
	parser := adapter.NewJSONLParser(agentType)
	seedCodexTailerSession(parser, agentType, filePath)
	var stateParser adapter.JSONLParser
	if agentType == adapter.AgentCodex || agentType == adapter.AgentClaude {
		// ACK cursors suppress already-delivered output, but stateful parsers
		// still need the skipped prefix to recover task/plan state and
		// the native turn that may span the cursor.
		stateParser = parser
	}
	offset, lineIndex, err := seekJSONLLine(f, startLine, stateParser)
	if err != nil {
		f.Close()
		return nil, fmt.Errorf("seek jsonl replay cursor: %w", err)
	}
	return &JSONLTailer{
		filePath:        filePath,
		codexHome:       rolloutHome(filePath, agentType),
		localInputStart: info.Size(),
		offset:          offset,
		file:            f,
		parser:          parser,
		stableEventIDs:  stableEventIDs,
		eventSourceID:   CodexReplaySourceID(filePath),
		lineIndex:       lineIndex,
	}, nil
}

func seekJSONLLine(f *os.File, startLine int64, stateParser adapter.JSONLParser) (int64, int64, error) {
	if startLine <= 0 {
		return 0, 0, nil
	}
	reader := bufio.NewReader(f)
	var offset int64
	var line int64
	for line < startLine {
		record, err := reader.ReadBytes('\n')
		offset += int64(len(record))
		if err == io.EOF {
			return offset, line, nil
		}
		if err != nil {
			return 0, 0, err
		}
		if stateParser != nil {
			text := strings.TrimSuffix(string(record), "\n")
			text = strings.TrimSuffix(text, "\r")
			_, _ = stateParser.Parse(text)
		}
		line++
	}
	return offset, line, nil
}

// Close releases the file handle.
func (t *JSONLTailer) Close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.file != nil {
		t.file.Close()
		t.file = nil
	}
}

// reopenFile reopens the file handle. Must be called with mu held.
func (t *JSONLTailer) reopenFile() error {
	f, err := os.Open(t.filePath)
	if err != nil {
		return err
	}
	if t.file != nil {
		t.file.Close()
	}
	t.file = f
	return nil
}

// TailNewLines reads any new lines appended since last call.
// Returns parsed DaemonEvents and any new lines (raw) for title extraction.
func (t *JSONLTailer) TailNewLines() ([]protocol.DaemonEvent, []string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	// Reopen if file handle was lost (e.g. after error)
	if t.file == nil {
		if err := t.reopenFile(); err != nil {
			return nil, nil, err
		}
	}

	info, err := t.file.Stat()
	if err != nil {
		t.file.Close()
		t.file = nil
		return nil, nil, err
	}

	if t.maxRecordBytes > 0 {
		return t.tailCompleteRecordsLocked(info)
	}

	if info.Size() <= t.offset {
		return nil, nil, nil // No new data
	}

	// File was truncated (rotated) — reset to beginning
	if info.Size() < t.offset {
		t.offset = 0
		t.lineIndex = 0
	}

	if _, err := t.file.Seek(t.offset, 0); err != nil {
		return nil, nil, err
	}

	var allEvents []protocol.DaemonEvent
	var rawLines []string
	buffer := jsonlScanBuffers.Get().(*[64 << 10]byte)
	defer jsonlScanBuffers.Put(buffer)
	scanner := bufio.NewScanner(t.file)
	scanner.Buffer(buffer[:], 1<<20)
	// The scanner reads ahead. Count actual consumed bytes (including CRLF)
	// to retain the physical position of records lacking native identifiers.
	nextOffset, recordStart := t.offset, t.offset
	scanner.Split(func(data []byte, eof bool) (int, []byte, error) {
		advance, token, err := bufio.ScanLines(data, eof)
		recordStart = nextOffset
		nextOffset += int64(advance)
		return advance, token, err
	})
	replaying := t.replayUntil > 0 && t.offset < t.replayUntil

	for scanner.Scan() {
		line := scanner.Text()
		rawLines = append(rawLines, line)
		if !t.notBefore.IsZero() && codexRecordBefore(line, t.notBefore) {
			t.lineIndex++
			continue
		}

		events, err := t.parser.Parse(line)
		if err != nil {
			t.lineIndex++
			continue // Skip unparseable lines
		}
		if t.offset >= t.localInputStart && !replaying {
			t.markLocalSubmit(line, events)
		}
		if !t.stableEventIDs {
			for i := range events {
				ev := &events[i]
				if ev.EventID == "" && ev.MemoryNative == nil && (ev.Type == "user_text" || ev.Type == "agent_text" && ev.Text != "") {
					ev.MemoryObservationID = fmt.Sprintf("observed:jsonl:%s:%d:%d", t.eventSourceID, recordStart, i)
				}
			}
		}
		if t.stableEventIDs {
			for i := range events {
				if events[i].EventID == "" {
					events[i].EventID = fmt.Sprintf("jsonl:%s:%d:%d", t.eventSourceID, t.lineIndex, i)
				}
				if replaying {
					events[i].Resync = true
				}
			}
		}
		allEvents = append(allEvents, events...)
		t.lineIndex++
	}

	// Update offset to current file position
	newOffset, _ := t.file.Seek(0, 1)
	t.offset = newOffset

	return allEvents, rawLines, nil
}

// Only a native user_message can corroborate an interactive-history submission.
func (t *JSONLTailer) markLocalSubmit(line string, events []protocol.DaemonEvent) {
	if t.codexHome == "" || len(events) != 1 || events[0].Type != "user_text" {
		return
	}
	var record struct {
		Type      string
		Timestamp time.Time
		Payload   struct{ Type string }
	}
	if json.Unmarshal([]byte(line), &record) != nil || record.Type != "event_msg" || record.Payload.Type != "user_message" {
		return
	}
	e := &events[0]
	e.LocalSubmitID = adapter.CodexTUISubmitID(t.codexHome, e.SessionID, e.Text, record.Timestamp)
}

func codexRecordBefore(line string, cutoff time.Time) bool {
	var envelope struct {
		Timestamp string `json:"timestamp"`
	}
	if json.Unmarshal([]byte(line), &envelope) != nil || envelope.Timestamp == "" {
		return false
	}
	recordedAt, err := time.Parse(time.RFC3339Nano, envelope.Timestamp)
	return err == nil && recordedAt.Before(cutoff)
}

var jsonlScanBuffers = sync.Pool{New: func() any { return new([64 << 10]byte) }}
var jsonlReaders = sync.Pool{New: func() any { return bufio.NewReaderSize(nil, 64*1024) }}

// readCompleteRecord consumes one newline-terminated record. Oversized records
// are drained without buffering the rest of the line and return a nil record.
func readCompleteRecord(reader *bufio.Reader, limit int) ([]byte, int64, error) {
	var record []byte
	var consumed int64
	for {
		fragment, err := reader.ReadSlice('\n')
		consumed += int64(len(fragment))
		if consumed <= int64(limit) {
			record = append(record, fragment...)
		} else {
			record = nil
		}
		if err != bufio.ErrBufferFull {
			return record, consumed, err
		}
	}
}

func (t *JSONLTailer) tailCompleteRecordsLocked(info os.FileInfo) ([]protocol.DaemonEvent, []string, error) {
	pathInfo, err := os.Stat(t.filePath)
	if err != nil {
		return nil, nil, err
	}
	rotated := !os.SameFile(info, pathInfo)
	if rotated {
		if err := t.reopenFile(); err != nil {
			return nil, nil, err
		}
		info = pathInfo
	}
	if rotated || info.Size() < t.offset {
		t.offset = 0
		t.lineIndex = 0
		if t.codexChild {
			t.childRotated = true
			t.replayUntil, t.localInputStart = 0, 0
			t.parser = adapter.NewJSONLParser(adapter.AgentCodex)
			seedCodexTailerSession(t.parser, adapter.AgentCodex, t.filePath)
		}
	}
	if info.Size() == t.offset {
		return nil, nil, nil
	}
	if _, err := t.file.Seek(t.offset, io.SeekStart); err != nil {
		return nil, nil, err
	}

	reader := jsonlReaders.Get().(*bufio.Reader)
	reader.Reset(t.file)
	defer func() {
		reader.Reset(nil)
		jsonlReaders.Put(reader)
	}()
	recordStart := t.offset
	var allEvents []protocol.DaemonEvent
	var rawLines []string
	for {
		record, consumed, err := readCompleteRecord(reader, t.maxRecordBytes)
		if err == io.EOF {
			// Retry an incomplete final record at the same offset on the next poll.
			return allEvents, rawLines, nil
		}
		if err != nil {
			return allEvents, rawLines, err
		}

		t.offset = recordStart + consumed
		t.lineIndex++
		if record == nil {
			allEvents = append(allEvents, protocol.DaemonEvent{
				Type:   "sync_warning",
				Reason: "jsonl_record_too_large",
			})
			recordStart = t.offset
			continue
		}

		line := strings.TrimSuffix(string(record), "\n")
		line = strings.TrimSuffix(line, "\r")
		if !t.notBefore.IsZero() && codexRecordBefore(line, t.notBefore) {
			recordStart = t.offset
			continue
		}
		rawLines = append(rawLines, line)
		events, parseErr := t.parser.Parse(line)
		if parseErr != nil {
			if t.claudeV2 {
				allEvents = append(allEvents, protocol.DaemonEvent{
					Type:   "sync_warning",
					Reason: "jsonl_parse_error",
				})
			}
			recordStart = t.offset
			continue
		}
		if recordStart >= t.localInputStart {
			t.markLocalSubmit(line, events)
		}
		if t.claudeV2 {
			recordHash := sha256.Sum256(record)
			for i := range events {
				if events[i].EventID == "" {
					identity := fmt.Sprintf("%s|%d|%x|%d", t.eventSourceID, recordStart, recordHash, i)
					eventHash := sha256.Sum256([]byte(identity))
					events[i].EventID = fmt.Sprintf("claude-jsonl:v1:%x", eventHash[:16])
				}
			}
		} else {
			// Preserve the original rollout/line/event identity across upgrades.
			for i := range events {
				if events[i].EventID == "" {
					events[i].EventID = fmt.Sprintf("jsonl:%s:%d:%d", t.eventSourceID, t.lineIndex-1, i)
					if t.childRotated {
						// Reused line numbers must not suppress new content at the
						// relay. Preserve the source/line prefix consumed by ACKs.
						hash := sha256.Sum256(record)
						events[i].EventID += fmt.Sprintf(":r%x", hash[:8])
					}
				}
				if recordStart < t.replayUntil {
					events[i].Resync = true
				}
			}
		}
		allEvents = append(allEvents, events...)
		recordStart = t.offset
		if t.offset >= info.Size() {
			return allEvents, rawLines, nil
		}
	}
}

// Run starts a periodic tail loop, sending events to outputCh.
// It also checks for the first user message to generate a title.
// Closes the file handle on exit.
func (t *JSONLTailer) Run(ctx context.Context, outputCh chan<- protocol.DaemonEvent, titleCb func(title string)) {
	defer t.Close()

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	titleSent := false

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			events, rawLines, err := t.TailNewLines()
			if err != nil {
				continue
			}

			// Send events. Stamp sessionID from the file name if the record didn't
			// carry one (e.g. sidechain turn_duration records emitted at turn end).
			sid := strings.TrimSuffix(filepath.Base(t.filePath), ".jsonl")
			for _, evt := range events {
				if evt.SessionID == "" {
					evt.SessionID = sid
				}
				protocol.FinalizeAgentPlanEvent(&evt)
				outputCh <- evt
			}

			t.mu.Lock()
			t.forwardedLine.Store(t.lineIndex)
			t.mu.Unlock()

			// Check for title from first user message
			if !titleSent && titleCb != nil && len(rawLines) > 0 {
				title := adapter.ExtractFirstUserMessage(rawLines, 60)
				if title != "" {
					titleCb(title)
					titleSent = true
				}
			}
		}
	}
}

// ResolveJSONLPath returns the JSONL file path for a given session and cwd.
// Claude Code stores sessions at ~/.claude/projects/<encoded-path>/<session-id>.jsonl
func ResolveJSONLPath(sessionID string, cwd string) (string, error) {
	home, err := config.HomeDir()
	if err != nil {
		return "", err
	}

	// Encode cwd: replace / with -
	encoded := "-" + strings.ReplaceAll(strings.TrimPrefix(cwd, "/"), "/", "-")
	dir := filepath.Join(home, ".claude", "projects", encoded)
	filePath := filepath.Join(dir, sessionID+".jsonl")

	if _, err := os.Stat(filePath); err != nil {
		// Try finding the file by searching for session ID across all project dirs
		return findJSONLBySessionID(home, sessionID)
	}

	return filePath, nil
}

// ExtractTitleFromJSONL reads the beginning of a JSONL file to extract a title
// from the first user message. Returns "Terminal Session" if no user message found.
func ExtractTitleFromJSONL(filePath string) string {
	f, err := os.Open(filePath)
	if err != nil {
		return "Terminal Session"
	}
	defer f.Close()

	var lines []string
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)
	// Read up to 500 lines looking for the first user message
	for i := 0; i < 500 && scanner.Scan(); i++ {
		lines = append(lines, scanner.Text())
	}

	title := adapter.ExtractFirstUserMessage(lines, 60)
	if title == "" {
		return "Terminal Session"
	}
	return title
}

func findJSONLBySessionID(home string, sessionID string) (string, error) {
	projectsDir := filepath.Join(home, ".claude", "projects")
	entries, err := os.ReadDir(projectsDir)
	if err != nil {
		return "", fmt.Errorf("read projects dir: %w", err)
	}

	target := sessionID + ".jsonl"
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		candidate := filepath.Join(projectsDir, entry.Name(), target)
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
	}

	return "", fmt.Errorf("jsonl file not found for session %s", sessionID)
}

// SubAgentTailer wraps a JSONLTailer for a sub-agent, stamping events with AgentID.
type SubAgentTailer struct {
	tailer          *JSONLTailer
	agentID         string
	parentSessionID string
	agentType       string
	dropChildStatus bool
	titleSent       bool // first user_text triggers title generation once
}

// NewSubAgentTailer creates a tailer for a sub-agent JSONL file that reads from the start.
func NewSubAgentTailer(filePath string, agentID string, parentSessionID string, agentType string) (*SubAgentTailer, error) {
	return NewSubAgentTailerForAgent(filePath, agentID, parentSessionID, agentType, adapter.AgentClaude)
}

// NewSubAgentTailerForAgent creates a relationship-aware child tailer using
// the requested JSONL parser while preserving the shared subagent protocol.
func NewSubAgentTailerForAgent(filePath string, agentID string, parentSessionID string, agentType string, parserAgent string) (*SubAgentTailer, error) {
	tailer, err := newJSONLTailerFromStart(filePath, parserAgent, parserAgent == adapter.AgentCodex)
	if err != nil {
		return nil, fmt.Errorf("create sub-agent tailer: %w", err)
	}
	if parserAgent == adapter.AgentCodex {
		tailer.codexChild = true
		tailer.maxRecordBytes = 8 << 20
	}
	return &SubAgentTailer{
		tailer: tailer, agentID: agentID, parentSessionID: parentSessionID,
		agentType: agentType, dropChildStatus: parserAgent == adapter.AgentCodex,
	}, nil
}

// NewCodexReplaySubAgentTailer creates the startup-history reader. It is
// intentionally Codex-only: Claude child replay retains its existing contract.
func NewCodexReplaySubAgentTailer(filePath, agentID, parentSessionID, agentType string, notBefore time.Time, startLine int64) (*SubAgentTailer, error) {
	tailer, err := newJSONLTailerFromLine(filePath, adapter.AgentCodex, true, startLine)
	if err != nil {
		return nil, fmt.Errorf("create Codex replay tailer: %w", err)
	}
	info, err := os.Stat(filePath)
	if err != nil {
		tailer.Close()
		return nil, fmt.Errorf("stat Codex replay file: %w", err)
	}
	tailer.codexChild = true
	tailer.maxRecordBytes = 8 << 20
	tailer.notBefore = notBefore
	tailer.replayUntil = info.Size()
	return &SubAgentTailer{
		tailer: tailer, agentID: agentID, parentSessionID: parentSessionID,
		agentType: agentType, dropChildStatus: true,
	}, nil
}

// TailNewLines reads new lines and stamps each event with the sub-agent's AgentID.
func (t *SubAgentTailer) TailNewLines() ([]protocol.DaemonEvent, error) {
	events, _, err := t.tailer.TailNewLines()
	if err != nil {
		return nil, err
	}
	stamped := events[:0]
	for i := range events {
		// Codex task_complete describes the child turn, not the root session.
		// Forwarding it as session_status would incorrectly complete the parent.
		if t.dropChildStatus && events[i].Type == "session_status" {
			continue
		}
		// A child rollout has no independent client Plan surface in phase one.
		// Never stamp its snapshot with the parent session id.
		if events[i].Type == "agent_plan" {
			continue
		}
		events[i].SessionID = t.parentSessionID
		events[i].ParentSessionID = t.parentSessionID
		events[i].RootSessionID = t.parentSessionID
		events[i].AgentID = t.agentID
		events[i].IsSubagent = true
		if t.dropChildStatus && events[i].TurnID != "" && events[i].SourceTurnID != "" {
			logicalTurnID := turn.LogicalTurnID(adapter.AgentCodex, t.parentSessionID, t.agentID, "native", events[i].SourceTurnID)
			events[i].TurnID = logicalTurnID
			events[i].ActorScope = protocol.ActorScopeSubagent
			if events[i].Type == protocol.EventTypeTurnStatus {
				events[i].EventID = turn.StatusEventID(logicalTurnID, events[i].TurnStatus)
			}
		}
		stamped = append(stamped, events[i])
	}
	return stamped, nil
}

// Run starts a periodic tail loop for a sub-agent, sending stamped events to outputCh.
// For events carrying Usage, an additional subagent_usage event is emitted so the
// relay can accumulate the sub-agent's token columns.
// On the first user_text event, a generate_subagent_title_request is emitted once.
// Closes the inner tailer on exit.
func (t *SubAgentTailer) Run(ctx context.Context, outputCh chan<- protocol.DaemonEvent) {
	t.RunWithNotifications(ctx, outputCh, nil)
}

// File notifications wake idle Codex children immediately. Keep polling for
// late writes and replacements even if a watch is lost. An idle return would
// cause the daemon supervisor to restart and replay this same child.
func (t *SubAgentTailer) RunWithNotifications(ctx context.Context, outputCh chan<- protocol.DaemonEvent, writes <-chan struct{}) {
	defer t.tailer.Close()
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	interval := time.Second
	for {
		select {
		case <-ctx.Done():
			return
		case _, ok := <-writes:
			if !ok {
				writes = nil
				continue
			}
		case <-timer.C:
		}
		events, err := t.TailNewLines()
		if t.tailer.codexChild && len(events) == 0 {
			interval = min(15*time.Second, interval*2)
		} else {
			interval = time.Second
		}
		timer.Reset(interval)
		if err != nil {
			continue
		}
		for _, evt := range events {
			outputCh <- evt // original event (already stamped with AgentID)
			// Sub-agent output with usage: emit extra subagent_usage for relay token accumulation.
			if evt.Usage != nil && evt.AgentID != "" {
				usageEventID := ""
				if evt.EventID != "" {
					usageEventID = evt.EventID + ":usage"
				}
				outputCh <- protocol.DaemonEvent{
					Type:            "subagent_usage",
					EventID:         usageEventID,
					Resync:          evt.Resync,
					SessionID:       t.parentSessionID,
					AgentID:         evt.AgentID,
					ParentSessionID: t.parentSessionID,
					RootSessionID:   t.parentSessionID,
					IsSubagent:      true,
					Usage:           evt.Usage,
				}
			}
			// First user_text → generate_subagent_title_request (once).
			if !t.titleSent && evt.Type == "user_text" && evt.Text != "" {
				t.titleSent = true
				titleEventID := ""
				if evt.EventID != "" {
					titleEventID = evt.EventID + ":title"
				}
				outputCh <- protocol.DaemonEvent{
					Type:            "generate_subagent_title_request",
					EventID:         titleEventID,
					Resync:          evt.Resync,
					SessionID:       t.parentSessionID,
					AgentID:         t.agentID,
					ParentSessionID: t.parentSessionID,
					RootSessionID:   t.parentSessionID,
					IsSubagent:      true,
					SubAgentType:    t.agentType,
					UserMessage:     evt.Text,
				}
			}
		}
	}
}

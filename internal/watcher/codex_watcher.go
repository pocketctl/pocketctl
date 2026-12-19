package watcher

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/platform"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

// Codex stores every session as a persistent append-only rollout file under
// $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<session-id>.jsonl. Unlike Claude's
// ephemeral ~/.claude/sessions/*.json (one live PID file per active session,
// removed on exit), codex rollouts accumulate forever — so we must NOT surface
// the whole history. CodexSessionWatcher discovers only *fresh* rollouts (file
// modified within codexFreshWindow), which captures sessions started while the
// daemon runs (mtime ≈ now) and ones active around daemon startup, while
// ignoring stale historical files.
//
// It emits the same SessionEvent type as SessionWatcher so the shared discovery
// handler can register it (with agentType "codex").
const (
	codexObserverRecordLimit   = 8 << 20
	codexScanInterval          = 5 * time.Second
	codexFreshWindow           = 5 * time.Minute
	defaultCodexReplayLookback = 24 * time.Hour
	codexHistoryDirsPerScan    = 4
	codexHistoryEntriesPerScan = 256
	codexMaxWatches            = 256
)

type terminalRollout struct {
	id       string
	modified time.Time
}

type CodexSessionWatcher struct {
	// Recovery considers previously active native sessions even outside the freshness window.
	PriorTerminalStates     map[string]string
	HasExitedTerminal       func(string) bool
	terminalPaths           map[string]terminalRollout
	pendingDesktop          map[string]os.FileInfo
	activePaths             map[string]bool // partial files and recently active native terminals
	historyDirs             []string
	historyDir              *os.File
	sweepStart, sweepCutoff time.Time
	notify                  *fsnotify.Watcher
	watches                 map[string]bool
	sessionsDirs            []string
	eventsCh                chan SessionEvent
	seen                    map[string]bool // rollout path → already processed
	seenSubagentIDs         map[string]bool // subagent session id → discovery emitted (dedupes mirrored homes)
	replayCursor            *CodexReplayCursorStore
	replayNotBefore         time.Time
	readMetadata            func(string) (adapter.CodexRolloutMetadata, bool)
	listProcesses           func() ([]platform.ProcessSnapshot, error)
}

// NewCodexSessionWatcher creates a watcher over the CODEX_HOME-aware sessions
// dirs: the primary home plus every additional home from
// POCKETCTL_CODEX_HOMES.
func NewCodexSessionWatcher() *CodexSessionWatcher {
	return NewCodexSessionWatcherWithReplayCursor(nil)
}

func NewCodexSessionWatcherWithReplayCursor(cursor *CodexReplayCursorStore) *CodexSessionWatcher {
	return &CodexSessionWatcher{
		sessionsDirs:    adapter.CodexSessionsDirs(),
		eventsCh:        make(chan SessionEvent, 32),
		seen:            make(map[string]bool),
		seenSubagentIDs: make(map[string]bool),
		replayCursor:    cursor,
		readMetadata:    adapter.ReadCodexRolloutMetadata,
		listProcesses:   ListNativeCodexTerminals,
	}
}

// Events returns the channel for session discovery events.
func (cw *CodexSessionWatcher) Events() <-chan SessionEvent { return cw.eventsCh }

// Start performs an initial scan (seeding the seen-set so a restart doesn't
// re-discover historical sessions) and then polls periodically. The sessions
// dir need not exist yet — scans tolerate a missing directory and pick sessions
// up once codex creates it.
func (cw *CodexSessionWatcher) Start(ctx context.Context) error {
	if len(cw.sessionsDirs) == 0 {
		return fmt.Errorf("codex sessions dir not resolved")
	}
	go func() {
		if fs, err := fsnotify.NewBufferedWatcher(128); err == nil {
			cw.notify = fs
			cw.watches = make(map[string]bool)
			defer fs.Close()
		}
		cw.scanHistoricalSubagents()
		cw.scan(time.Now())
		cw.PriorTerminalStates = nil
		cw.loop(ctx)
	}()
	return nil
}

func (cw *CodexSessionWatcher) loop(ctx context.Context) {
	ticker := time.NewTicker(codexScanInterval)
	defer ticker.Stop()
	defer cw.closeHistoryDir()
	var events <-chan fsnotify.Event
	var errs <-chan error
	if cw.notify != nil {
		events, errs = cw.notify.Events, cw.notify.Errors
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cw.scan(time.Now())
		case event, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			if event.Has(fsnotify.Remove | fsnotify.Rename) {
				delete(cw.watches, event.Name)
			}
			if event.Has(fsnotify.Create|fsnotify.Write) && rolloutName(filepath.Base(event.Name)) {
				cw.checkRollout(event.Name, time.Now().Add(-codexFreshWindow))
			}
		case _, ok := <-errs:
			// Periodic discovery is authoritative even after queue overflow.
			if !ok {
				errs = nil
			}
		}
	}
}

// kqueue opens a descriptor per child for directory watches. On those hosts
// watch only individual active files. The polling budget is independent of
// watch availability and still covers every home.
func (cw *CodexSessionWatcher) watch(path string, directory bool) {
	if cw.notify == nil || cw.watches[path] || len(cw.watches) >= codexMaxWatches {
		return
	}
	if directory != (runtime.GOOS == "linux" || runtime.GOOS == "windows") {
		return
	}
	if cw.notify.Add(path) == nil {
		cw.watches[path] = true
	}
}

func (cw *CodexSessionWatcher) scan(now time.Time) {
	// Share one process census across all rollouts discovered in this pass.
	list := cw.listProcesses
	if list != nil {
		cw.listProcesses = sync.OnceValues(list)
		defer func() { cw.listProcesses = list }()
	}
	cutoff := now.Add(-codexFreshWindow)
	if cw.sweepStart.IsZero() {
		// Bootstrap once while PriorTerminalStates is still available.
		cw.sweepStart = now
		for _, root := range cw.sessionsDirs {
			cw.watch(filepath.Join(root, now.Format("2006/01/02")), true)
		}
		cw.forEachDateDir(func(dir string) { cw.scanDay(dir, cutoff) })
		return
	}
	for path := range cw.activePaths {
		cw.checkRollout(path, cutoff)
	}
	today := now.Format("2006/01/02")
	for _, root := range cw.sessionsDirs {
		cw.scanDay(filepath.Join(root, today), cutoff)
	}

	// Walk a bounded portion of older dates. Reading a directory in chunks
	// also bounds the work when one old day contains thousands of rollouts.
	if cw.historyDir == nil && len(cw.historyDirs) == 0 {
		cw.sweepCutoff = cw.sweepStart
		// A large sweep can exceed five minutes. Include writes since the
		// preceding sweep began, even when a file notification was dropped.
		cw.sweepStart = now
		cw.forEachDateDir(func(dir string) {
			if !strings.HasSuffix(filepath.ToSlash(dir), "/"+today) {
				cw.historyDirs = append(cw.historyDirs, dir)
			}
		})
	}
	if cw.sweepCutoff.Before(cutoff) {
		cutoff = cw.sweepCutoff
	}
	remaining := codexHistoryEntriesPerScan
	for i := 0; i < codexHistoryDirsPerScan && remaining > 0; i++ {
		if cw.historyDir == nil {
			if len(cw.historyDirs) == 0 {
				break
			}
			dir := cw.historyDirs[0]
			cw.historyDirs = cw.historyDirs[1:]
			file, err := os.Open(dir)
			if err != nil {
				continue
			}
			cw.historyDir = file
			cw.watch(dir, true)
		}
		entries, err := cw.historyDir.ReadDir(remaining)
		cw.scanEntries(cw.historyDir.Name(), entries, cutoff)
		remaining -= len(entries)
		if err != nil || remaining > 0 {
			cw.closeHistoryDir()
		}
	}
}

func (cw *CodexSessionWatcher) closeHistoryDir() {
	if cw.historyDir != nil {
		cw.historyDir.Close()
		cw.historyDir = nil
	}
}

func (cw *CodexSessionWatcher) scanDay(dir string, cutoff time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cw.watch(dir, true)
	cw.scanEntries(dir, entries, cutoff)
}

func rolloutName(name string) bool {
	return strings.HasPrefix(name, "rollout-") && strings.HasSuffix(name, ".jsonl")
}

func (cw *CodexSessionWatcher) scanEntries(dir string, entries []os.DirEntry, cutoff time.Time) {
	for _, entry := range entries {
		if !entry.IsDir() && rolloutName(entry.Name()) {
			path := filepath.Join(dir, entry.Name())
			if !cw.activePaths[path] {
				cw.checkRollout(path, cutoff)
			}
		}
	}
}

func (cw *CodexSessionWatcher) forgetActive(path string) {
	delete(cw.activePaths, path)
	delete(cw.pendingDesktop, path)
	if cw.watches[path] {
		_ = cw.notify.Remove(path)
		delete(cw.watches, path)
	}
}

func (cw *CodexSessionWatcher) checkRollout(path string, cutoff time.Time) {
	if _, terminal := cw.terminalPaths[path]; cw.seen[path] && !terminal {
		return
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || (info.ModTime().Before(cutoff) && !cw.recoverRollout(info.Name())) {
		cw.forgetActive(path)
		return
	}
	if previous, ok := cw.terminalPaths[path]; ok && info.ModTime().After(previous.modified) {
		previous.modified = info.ModTime()
		cw.terminalPaths[path] = previous
		if cw.HasExitedTerminal != nil && cw.HasExitedTerminal(previous.id) {
			meta, ok := cw.readMetadata(path)
			if ok && meta.ID == previous.id {
				resumed := cw.projectSession(path, meta)
				if resumed.Pid > 0 {
					cw.eventsCh <- SessionEvent{Action: "discovered", Session: resumed, Filepath: path}
				}
			}
		}
	}
	if prev := cw.pendingDesktop[path]; prev != nil && os.SameFile(prev, info) && prev.Size() == info.Size() && prev.ModTime().Equal(info.ModTime()) {
		return
	}
	delete(cw.pendingDesktop, path)
	cw.inspectRollout(path, true)
	if _, terminal := cw.terminalPaths[path]; !cw.seen[path] || terminal {
		if cw.activePaths == nil {
			cw.activePaths = make(map[string]bool)
		}
		cw.activePaths[path] = true
		cw.watch(path, false)
	} else {
		cw.forgetActive(path)
	}
}

func (cw *CodexSessionWatcher) recoverRollout(name string) bool {
	// Rollout names end in the native UUID (36 ASCII bytes) and .jsonl.
	const suffix = 36 + len(".jsonl")
	if len(name) < suffix {
		return false
	}
	_, ok := cw.PriorTerminalStates[name[len(name)-suffix:len(name)-len(".jsonl")]]
	return ok
}

// forEachDateDir enumerates only valid Codex date leaves across every watched
// home. It intentionally does not use a session index: a fresh rollout can
// remain under an older directory after midnight or after its original
// creation date.
func (cw *CodexSessionWatcher) forEachDateDir(fn func(string)) {
	for _, sessionsDir := range cw.sessionsDirs {
		cw.forEachDateDirIn(sessionsDir, fn)
	}
}

func (cw *CodexSessionWatcher) forEachDateDirIn(sessionsDir string, fn func(string)) {
	years, err := os.ReadDir(sessionsDir)
	if err != nil {
		return
	}
	for _, year := range years {
		if !year.IsDir() || len(year.Name()) != len("2006") {
			continue
		}
		months, err := os.ReadDir(filepath.Join(sessionsDir, year.Name()))
		if err != nil {
			continue
		}
		for _, month := range months {
			if !month.IsDir() || len(month.Name()) != len("01") {
				continue
			}
			days, err := os.ReadDir(filepath.Join(sessionsDir, year.Name(), month.Name()))
			if err != nil {
				continue
			}
			for _, day := range days {
				if !day.IsDir() || len(day.Name()) != len("02") {
					continue
				}
				if _, err := time.Parse("2006/01/02", year.Name()+"/"+month.Name()+"/"+day.Name()); err != nil {
					continue
				}
				fn(filepath.Join(sessionsDir, year.Name(), month.Name(), day.Name()))
			}
		}
	}
}

// scanHistoricalSubagents walks persisted Codex history once at daemon start.
// Ordinary historical sessions remain invisible; only explicit subagent
// relations are emitted so legacy top-level child rows can be reconciled.
func (cw *CodexSessionWatcher) scanHistoricalSubagents() {
	lookback := codexReplayLookback()
	if lookback == 0 {
		return
	}
	now := time.Now()
	firstDay := now.Add(-lookback)
	cw.replayNotBefore = firstDay
	for _, root := range cw.sessionsDirs {
		cw.scanHistoricalSubagentsIn(root, firstDay, now)
	}
}

func (cw *CodexSessionWatcher) scanHistoricalSubagentsIn(root string, firstDay, now time.Time) {
	for day := firstDay; !day.After(now); day = day.AddDate(0, 0, 1) {
		dir := filepath.Join(root, day.Format("2006"), day.Format("01"), day.Format("02"))
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasPrefix(name, "rollout-") || !strings.HasSuffix(name, ".jsonl") {
				continue
			}
			cw.inspectRollout(filepath.Join(dir, name), false)
		}
	}
}

func codexReplayLookback() time.Duration {
	raw := strings.TrimSpace(os.Getenv("POCKETCTL_CODEX_REPLAY_LOOKBACK"))
	if raw == "" {
		return defaultCodexReplayLookback
	}
	if raw == "0" {
		return 0
	}
	lookback, err := time.ParseDuration(raw)
	if err != nil || lookback <= 0 {
		return defaultCodexReplayLookback
	}
	return lookback
}

// inspectRollout classifies one rollout. A path is marked seen only after an
// event is emitted. This lets partial files retry and prevents historical main
// sessions from suppressing a later fresh discovery.
func (cw *CodexSessionWatcher) inspectRollout(path string, fresh bool) {
	if cw.seen[path] {
		return
	}
	readMetadata := cw.readMetadata
	if readMetadata == nil {
		readMetadata = adapter.ReadCodexRolloutMetadata
	}
	meta, ok := readMetadata(path)
	if !ok || meta.ID == "" {
		return
	}
	if meta.IsSubagent {
		// The same subagent id can exist in several homes (mirrored or
		// archived copies via POCKETCTL_CODEX_HOMES). Deduping on the session
		// id prevents replaying its full history once per home.
		cw.seen[path] = true
		if cw.seenSubagentIDs[meta.ID] {
			return
		}
		session := cw.projectSession(path, meta)
		replayStartLine := int64(0)
		replayNotBefore := time.Time{}
		if !fresh {
			replayStartLine = cw.replayCursor.StartLine(path)
			replayNotBefore = cw.replayNotBefore
		}
		cw.eventsCh <- SessionEvent{
			Action:          "subagent_discovered",
			Session:         session,
			Filepath:        path,
			Replay:          !fresh,
			ReplayNotBefore: replayNotBefore,
			ReplayStartLine: replayStartLine,
		}
		cw.seen[path] = true
		cw.seenSubagentIDs[meta.ID] = true
		return
	}
	// An explicitly marked child with an incomplete parent link cannot be
	// published as a main session. Leave the path available for a later scan.
	if !fresh || meta.ThreadSource == "subagent" {
		return
	}
	session := cw.projectSession(path, meta)
	if session.AgentType == adapter.AgentCodexDesktop {
		// Desktop can flush a metadata-only rollout while closing an unused
		// thread. Leave it unseen so later writes can still trigger discovery.
		info, ready := CodexDesktopConversationReady(path)
		if !ready {
			if info != nil {
				if cw.pendingDesktop == nil {
					cw.pendingDesktop = make(map[string]os.FileInfo)
				}
				cw.pendingDesktop[path] = info
			}
			return
		}
	}
	if cw.HasExitedTerminal != nil && session.AgentType == adapter.AgentCodex && session.Source == "terminal" {
		if info, err := os.Stat(path); err == nil {
			if cw.terminalPaths == nil {
				cw.terminalPaths = make(map[string]terminalRollout)
			}
			cw.terminalPaths[path] = terminalRollout{meta.ID, info.ModTime()}
		}
	}
	cw.eventsCh <- SessionEvent{
		Action:   "discovered",
		Session:  session,
		Filepath: path,
	}
	cw.seen[path] = true
}

func (cw *CodexSessionWatcher) projectSession(path string, meta adapter.CodexRolloutMetadata) DiscoveredSession {
	classification := adapter.ClassifyCodexOrigin(meta)
	if !classification.Classified {
		slog.Warn("codex rollout origin unclassified; using terminal projection",
			"rollout", path,
			"session_id", meta.ID,
			"originator", meta.Originator,
			"native_source", string(meta.NativeSource))
	}

	agentType := classification.AgentType
	source := "terminal"
	if agentType == adapter.AgentCodexDesktop {
		source = "observer"
	}
	// Child rollout history is always parsed through Codex's subagent parser,
	// including children emitted by Desktop-owned parent rollouts.
	if meta.IsSubagent {
		agentType = adapter.AgentCodex
	}
	pid := 0
	status := protocol.StatusBusy
	if agentType == adapter.AgentCodexDesktop {
		// Only the native lifecycle replay can establish a running turn.
		status = protocol.StatusIdle
	}
	if agentType == adapter.AgentCodex && source == "terminal" && !meta.IsSubagent && cw.listProcesses != nil {
		// A fresh file is history evidence; keep a known lifecycle while
		// establishing the current process binding.
		if previous := cw.PriorTerminalStates[meta.ID]; previous != "" {
			status = previous
		}
		if processes, err := cw.listProcesses(); err == nil {
			pid = NativeCodexTerminalPID(processes, meta.Cwd)
			if len(processes) == 0 {
				status = "exited"
			}
		}
	}
	session := DiscoveredSession{
		SessionID:       meta.ID,
		StartedAt:       meta.StartedAt,
		Cwd:             meta.Cwd,
		Pid:             pid,
		Status:          status,
		ParentSessionID: meta.ParentThreadID,
		ForkedFromID:    meta.ForkedFromID,
		RootSessionID:   meta.RootSessionID,
		IsSubagent:      meta.IsSubagent,
		AgentNickname:   meta.AgentNickname,
		AgentPath:       meta.AgentPath,
		AgentType:       agentType,
		Source:          source,
		ControlMode:     "legacy_read_only",
		Capabilities:    []string{"history_sync"},
	}
	if profile, ok := adapter.CodexHomeProfileForPath(path); ok {
		session.CodexHomeID = profile.ID
		session.CodexHomeLabel = profile.Label
	}
	return session
}

// CodexDesktopConversationReady probes for publishable history using the same
// complete-record boundary and event parser as history replay.
// Stop at the first task or conversation event even for very large rollouts.
// Only cache a clean EOF (including a partial last line), never an I/O error.
func CodexDesktopConversationReady(path string) (os.FileInfo, bool) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, false
	}
	reader := bufio.NewReaderSize(f, 64<<10)
	parser := adapter.NewCodexJSONLParser()
	for {
		record, _, err := readCompleteRecord(reader, codexObserverRecordLimit)
		if err == io.EOF {
			return info, false
		}
		if err != nil {
			return nil, false
		}
		if record == nil {
			continue
		}
		events, err := parser.Parse(string(record))
		if err != nil {
			continue
		}
		for _, event := range events {
			switch event.Type {
			case "session_status", "tool_call", "tool_result":
				return info, true
			case "agent_text", "user_text":
				if strings.TrimSpace(event.Text) != "" || event.Usage != nil && (event.Usage.TotalTokens > 0 || event.Usage.InputTokens > 0 || event.Usage.OutputTokens > 0) {
					return info, true
				}
			}
		}
	}
}

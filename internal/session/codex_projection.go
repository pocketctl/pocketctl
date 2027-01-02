package session

import (
	"bytes"
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash"
	"strings"
	"sync"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/memorycontext"
	"github.com/pocketctl/pocketctl/internal/protocol"
	"github.com/pocketctl/pocketctl/internal/turn"
	"github.com/pocketctl/pocketctl/internal/usageanalytics"
)

// logicalCodexTurnID derives the PocketCtl logical id from the native turn id.
// Both the managed app-server projection and the registry use this single
// derivation so the two can never disagree (plan stage 3).
func logicalCodexTurnID(threadID, nativeTurnID string) string {
	return turn.LogicalTurnID(adapter.AgentCodex, threadID, "", "native", nativeTurnID)
}

// stampTurnIdentity binds native turn identity onto an event. status is only
// set for turn_status lifecycle events; content events carry identity only.
func stampTurnIdentity(ev *protocol.DaemonEvent, threadID, nativeTurnID, status string) {
	if ev == nil || nativeTurnID == "" {
		return
	}
	ev.TurnID = logicalCodexTurnID(threadID, nativeTurnID)
	ev.SourceTurnID = nativeTurnID
	ev.TurnOrigin = protocol.TurnOriginNative
	ev.TurnConfidence = protocol.TurnConfidenceNative
	if status != "" {
		ev.TurnStatus = status
	}
}

// codexProjection converts one app-server generation's native notifications
// into Pocketctl's stable event contract. It deliberately owns mutable item
// state: app-server deltas are append-only, while item/completed is the
// authoritative full snapshot used to converge clients after missed deltas.
type codexProjection struct {
	mu             sync.Mutex
	generation     uint64
	seen           map[string]struct{}
	activeTurn     map[string]string
	liveFileTurn   map[string]string
	completedTurn  map[string]struct{}
	threadStatus   map[string]string
	threadCwd      map[string]string
	usageHome      string
	usageRollouts  map[string]*codexUsageRollout
	pendingUsage   []codexPendingUsage // owned by the connection's event pump
	threadRevision map[string]uint64
	parts          map[string]codexProjectedPart
	turnDiff       map[string]string
	fileChangePath map[string]map[string]struct{}
	turnError      map[string]adapter.CodexProjectedError
	plans          map[string]managedPlanState

	recentText      list.List // completed part keys, oldest first; guarded by mu
	recentTextBytes int

	memoryUnknownTurns    map[string]bool
	memoryUnknownOverflow bool
}

// Completed item bodies are only needed to attach an optional local snapshot
// to a late text delta. Keep recent ones within a per-projector budget. All
// parts retain the incremental digest, byte count and identity chain.
const (
	codexRecentTextBytes = 4 << 20
	codexRecentTextCount = 256
)

type codexProjectedPart struct {
	digest   hash.Hash
	size     int
	text     string
	builder  *strings.Builder // only for live text; published strings stay immutable
	recent   *list.Element
	revision int
	eventID  string
	streamID string
}

// Compare compacted prefixes with the full digest. The wire content hash
// only carries the first eight bytes.
func (s *codexProjectedPart) matchesPrefix(value string, complete hash.Hash) bool {
	if s.size == len(s.text) {
		return strings.HasPrefix(value, s.text)
	}
	if len(value) < s.size {
		return false
	}
	if s.size == len(value) {
		return bytes.Equal(s.digest.Sum(nil), complete.Sum(nil))
	}
	sum := sha256.Sum256([]byte(value[:s.size]))
	return bytes.Equal(s.digest.Sum(nil), sum[:])
}

func codexPartDigest(data []byte) hash.Hash {
	h := sha256.New()
	h.Write(data)
	return h
}

func codexPartHash(h hash.Hash) string {
	return hex.EncodeToString(h.Sum(nil)[:8])
}

func (s *codexProjectedPart) appendDelta(delta string) {
	if s.digest == nil {
		s.digest = sha256.New()
	}
	s.digest.Write([]byte(delta))
	s.size += len(delta)
}

func (p *codexProjection) uncacheText(s *codexProjectedPart) {
	if s.recent != nil {
		p.recentText.Remove(s.recent)
		p.recentTextBytes -= len(s.text)
		s.recent = nil
	}
}

func (p *codexProjection) storeFinalText(key string, s codexProjectedPart, body string) {
	p.uncacheText(&s)
	s.builder = nil
	s.text = ""
	if len(body) > 0 && len(body) <= codexRecentTextBytes {
		for p.recentTextBytes+len(body) > codexRecentTextBytes || p.recentText.Len() >= codexRecentTextCount {
			oldest := p.recentText.Front().Value.(string)
			old := p.parts[oldest]
			p.uncacheText(&old)
			old.text = ""
			p.parts[oldest] = old
		}
		s.text = body
		s.recent = p.recentText.PushBack(key)
		p.recentTextBytes += len(body)
	}
	p.parts[key] = s
}

type codexThreadStatus struct {
	Type string `json:"type"`
}

type codexThreadItem struct {
	ID               string          `json:"id"`
	Type             string          `json:"type"`
	Text             string          `json:"text,omitempty"`
	Phase            string          `json:"phase,omitempty"`
	Content          json.RawMessage `json:"content,omitempty"`
	Command          string          `json:"command,omitempty"`
	Cwd              string          `json:"cwd,omitempty"`
	Status           string          `json:"status,omitempty"`
	AggregatedOutput *string         `json:"aggregatedOutput,omitempty"`
	ExitCode         *int            `json:"exitCode,omitempty"`
	Changes          []codexFileEdit `json:"changes,omitempty"`
	Server           string          `json:"server,omitempty"`
	Tool             string          `json:"tool,omitempty"`
	Arguments        json.RawMessage `json:"arguments,omitempty"`
	Result           json.RawMessage `json:"result,omitempty"`
	Error            json.RawMessage `json:"error,omitempty"`
	Summary          []string        `json:"summary,omitempty"`
}

type codexUserInput struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
	Role string `json:"role,omitempty"`
	Tag  string `json:"tag,omitempty"`
}

type codexFileEdit struct {
	Path     string              `json:"path"`
	Kind     codexFileChangeKind `json:"kind"`
	Diff     string              `json:"diff"`
	MovePath string              `json:"movePath,omitempty"`
}

func newCodexProjection(generation uint64) *codexProjection {
	return &codexProjection{
		generation:     generation,
		seen:           make(map[string]struct{}),
		activeTurn:     make(map[string]string),
		liveFileTurn:   make(map[string]string),
		completedTurn:  make(map[string]struct{}),
		threadStatus:   make(map[string]string),
		threadCwd:      make(map[string]string),
		usageRollouts:  make(map[string]*codexUsageRollout),
		threadRevision: make(map[string]uint64),
		parts:          make(map[string]codexProjectedPart),
		turnDiff:       make(map[string]string),
		fileChangePath: make(map[string]map[string]struct{}),
		turnError:      make(map[string]adapter.CodexProjectedError),

		memoryUnknownTurns: make(map[string]bool),
	}
}

func (p *codexProjection) Project(in codexapp.Inbound) []protocol.DaemonEvent {
	return p.project(in, false, nil)
}

// The authenticated turns/list response, not an item notification, supplies
// completion. Never infer success from idle, an absent status or a last delta.
func completedHistoryPart(status string, failure json.RawMessage, items []json.RawMessage) string {
	if status != "completed" || (len(failure) > 0 && string(failure) != "null") {
		return ""
	}
	id := ""
	for _, raw := range items {
		var item struct {
			Type, ID, Phase, Text string
			Error                 json.RawMessage
		}
		if json.Unmarshal(raw, &item) != nil || item.Type == "" {
			return ""
		}
		if item.Type != "agentMessage" || item.Phase == "commentary" {
			continue
		}
		if id != "" || item.ID == "" || item.Text == "" || (item.Phase != "" && item.Phase != "final_answer") || (len(item.Error) > 0 && string(item.Error) != "null") {
			return ""
		}
		id = item.ID
	}
	return id
}

// Content-bound consistency check inside the authenticated daemon envelope.
// This adds no event, status change, pending interaction, or extra ACK.
func bindHistoryCompletion(e *protocol.DaemonEvent, part string) {
	if part == "" || e.PartID != part || !e.Resync || e.Type != "agent_text" || !e.Final || e.Revision != 1 || e.MessagePhase == "commentary" || e.SourceTurnID == "" || e.TurnID != logicalCodexTurnID(e.SessionID, e.SourceTurnID) {
		return
	}
	binding := strings.Join([]string{"codex-history-v1", "completed", e.SessionID, e.SourceTurnID, e.TurnID, e.PartID, e.EventID, e.Text}, "\x00")
	e.CodexHistoryCompletion = fmt.Sprintf("%x", sha256.Sum256([]byte(binding)))
}

// ProjectHistorical hydrates persisted turn content into a fresh projector
// without presenting historical lifecycle transitions as live events.
func (p *codexProjection) ProjectHistorical(in codexapp.Inbound) []protocol.DaemonEvent {
	events := p.project(in, true, nil)
	for i := range events {
		events[i].Resync = true
	}
	return events
}

func (p *codexProjection) project(in codexapp.Inbound, historical bool, deltaBuf []protocol.DaemonEvent) (events []protocol.DaemonEvent) {
	if in.ID != nil { // server requests are handled by the interaction broker.
		return nil
	}
	if in.Method == "thread/tokenUsage/updated" {
		p.mu.Lock()
		events = p.projectUsage(in.Params)
		p.mu.Unlock()
		if len(events) > 0 {
			p.resolveUsageModel(&events[0])
		}
		return events
	}
	defer func() {
		for i := range events {
			e := &events[i]
			if (e.Type == "tool_call" || e.Type == "tool_result") && e.CallID != "" && e.CallMeta == nil {
				usageanalytics.Enrich(events[i:i+1], "codex-managed", "", "", "", "unknown", int64(e.Revision), false)
			}
		}
	}()
	p.mu.Lock()
	defer p.mu.Unlock()
	switch in.Method {
	case "thread/settings/updated":
		var params struct {
			ThreadID       string `json:"threadId"`
			ThreadSettings struct {
				Model  string `json:"model"`
				Effort string `json:"effort"`
			} `json:"threadSettings"`
		}
		if historical || json.Unmarshal(in.Params, &params) != nil || params.ThreadID == "" || params.ThreadSettings.Model == "" {
			return nil
		}
		return []protocol.DaemonEvent{{Type: "session_model_changed", SessionID: params.ThreadID, Model: params.ThreadSettings.Model, Effort: params.ThreadSettings.Effort}}
	case "thread/name/updated":
		var params struct {
			ThreadID   string `json:"threadId"`
			ThreadName string `json:"threadName"`
		}
		if json.Unmarshal(in.Params, &params) != nil || params.ThreadID == "" || strings.TrimSpace(params.ThreadName) == "" {
			return nil
		}
		return []protocol.DaemonEvent{{Type: "session_title_update", SessionID: params.ThreadID, Title: strings.TrimSpace(params.ThreadName), TitleSource: "codex", TitleUpdatedAt: time.Now().UTC().Format(time.RFC3339Nano)}}
	case "thread/started":
		return p.projectThreadStarted(in.Params)
	case "thread/status/changed":
		return p.projectThreadStatus(in.Params)
	case "turn/started", "turn/completed":
		return p.projectTurn(in.Method, in.Params, historical)
	case "error":
		return p.projectError(in.Params, historical)
	case "turn/plan/updated":
		return p.projectPlan(in.Params)
	case "turn/diff/updated":
		return p.projectTurnDiff(in.Params, historical)
	case "item/started", "item/completed":
		return p.projectItem(in.Method, in.Params, historical)
	case "item/agentMessage/delta":
		return p.projectDelta(deltaBuf, "agent_text", in.Params)
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/plan/delta":
		return p.projectDelta(deltaBuf, "agent_reasoning", in.Params)
	case "item/commandExecution/outputDelta":
		return p.projectDelta(deltaBuf, "tool_result", in.Params)
	default:
		return nil
	}
}

func (p *codexProjection) projectThreadStarted(raw json.RawMessage) []protocol.DaemonEvent {
	var params struct {
		Thread struct {
			ID           string            `json:"id"`
			Cwd          string            `json:"cwd"`
			ForkedFromID string            `json:"forkedFromId"`
			Path         string            `json:"path"`
			Name         *string           `json:"name"`
			Status       codexThreadStatus `json:"status"`
		} `json:"thread"`
	}
	if json.Unmarshal(raw, &params) != nil || params.Thread.ID == "" {
		return nil
	}
	if path := params.Thread.Path; path != "" {
		if prior := p.usageRollouts[params.Thread.ID]; prior == nil || prior.hint != path {
			p.usageRollouts[params.Thread.ID] = &codexUsageRollout{hint: path}
		}
	}
	if params.Thread.Cwd != "" {
		p.threadCwd[params.Thread.ID] = params.Thread.Cwd
	}
	key := p.key("thread/started", params.Thread.ID, digest(raw))
	if !p.mark(key) {
		return nil
	}
	title := ""
	if params.Thread.Name != nil {
		title = *params.Thread.Name
	}
	if params.Thread.Status.Type != "" {
		p.threadStatus[params.Thread.ID] = params.Thread.Status.Type
	}
	return []protocol.DaemonEvent{{
		Type: "session_discovered", SessionID: params.Thread.ID, ForkedFromID: params.Thread.ForkedFromID, Cwd: params.Thread.Cwd,
		Title: title, Status: mapCodexThreadStatus(params.Thread.Status.Type),
		Source: "terminal", Agent: adapter.AgentCodex, ControlMode: protocol.ControlManaged,
		Capabilities: []string{CodexCapabilityMessageAcceptance},
	}}
}

func (p *codexProjection) projectThreadStatus(raw json.RawMessage) []protocol.DaemonEvent {
	var params struct {
		ThreadID string            `json:"threadId"`
		Status   codexThreadStatus `json:"status"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" || params.Status.Type == "" {
		return nil
	}
	p.threadRevision[params.ThreadID]++
	if p.threadStatus[params.ThreadID] == params.Status.Type {
		return nil
	}
	p.threadStatus[params.ThreadID] = params.Status.Type
	return []protocol.DaemonEvent{{Type: "session_status", SessionID: params.ThreadID, Status: mapCodexThreadStatus(params.Status.Type)}}
}

func (p *codexProjection) projectTurn(method string, raw json.RawMessage, historical bool) []protocol.DaemonEvent {
	var params struct {
		ThreadID string `json:"threadId"`
		Turn     struct {
			ID     string          `json:"id"`
			Status string          `json:"status"`
			Error  json.RawMessage `json:"error,omitempty"`
		} `json:"turn"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" || params.Turn.ID == "" {
		return nil
	}
	provenance := "live"
	if historical {
		provenance = "historical"
	}
	key := p.key(method, provenance, params.ThreadID, params.Turn.ID, params.Turn.Status)
	if !p.mark(key) {
		return nil
	}
	// A late history page cannot replace or clear a different live turn.
	if active := p.activeTurn[params.ThreadID]; historical && active != "" && active != params.Turn.ID {
		return nil
	}
	if method == "turn/started" {
		var events []protocol.DaemonEvent
		if previous := p.activeTurn[params.ThreadID]; !historical && previous != "" && previous != params.Turn.ID {
			// A new native turn supersedes a turn whose interrupted completion
			// was missed. Close that identity before admitting the new one.
			p.completedTurn[params.ThreadID+"\x00"+previous] = struct{}{}
			previousEnd := p.turnStatusEvent(params.ThreadID, previous, protocol.TurnStateAbandoned, "superseded_by_native_turn")
			previousEnd.TurnConfidence = protocol.TurnConfidenceDerived
			events = append(events, previousEnd)
			p.clearManagedTurnDiff(params.ThreadID, previous)
			delete(p.turnError, p.turnErrorKey(params.ThreadID, previous))
		}
		p.activeTurn[params.ThreadID] = params.Turn.ID
		delete(p.completedTurn, params.ThreadID+"\x00"+params.Turn.ID)
		delete(p.turnError, p.turnErrorKey(params.ThreadID, params.Turn.ID))
		p.clearManagedTurnDiff(params.ThreadID, params.Turn.ID)
		if historical {
			return nil
		}
		p.liveFileTurn[params.ThreadID] = params.Turn.ID
		// The turn_status lifecycle event precedes the session status on the
		// wire (plan §3.3) and carries the full native identity.
		statusEvent := p.turnStatusEvent(params.ThreadID, params.Turn.ID, protocol.TurnStateRunning, "")
		p.mark(p.key("synthesized-turn", "live", params.ThreadID, params.Turn.ID))
		return append(events, []protocol.DaemonEvent{
			statusEvent,
			{Type: "session_status", SessionID: params.ThreadID, Status: protocol.StatusRunning},
		}...)
	}
	if active := p.activeTurn[params.ThreadID]; !historical && active != "" && active != params.Turn.ID {
		// Late completion of an older turn must not idle the new turn.
		return nil
	}
	var recovered []protocol.DaemonEvent
	if !historical && p.activeTurn[params.ThreadID] == params.Turn.ID {
		// Hydration may have supplied all content before the first live frame.
		// A native completion still needs its matching registry identity.
		recovered = p.synthesizeActiveTurn(params.ThreadID, params.Turn.ID, false)
	}
	var managedFileChanges []protocol.DaemonEvent
	if !historical && managedTurnCompletedSuccessfully(params.Turn.Status) {
		managedFileChanges = p.projectManagedTurnDiff(params.ThreadID, params.Turn.ID)
	}
	projectedError := adapter.ProjectCodexError(params.Turn.Error)
	if !projectedError.Present {
		projectedError = p.turnError[p.turnErrorKey(params.ThreadID, params.Turn.ID)]
	}
	if !historical {
		delete(p.liveFileTurn, params.ThreadID)
	}
	delete(p.activeTurn, params.ThreadID)
	p.completedTurn[params.ThreadID+"\x00"+params.Turn.ID] = struct{}{}
	p.clearManagedTurnDiff(params.ThreadID, params.Turn.ID)
	delete(p.turnError, p.turnErrorKey(params.ThreadID, params.Turn.ID))
	if historical {
		return nil
	}
	turnState, turnReason := mapNativeTurnCompletion(params.Turn.Status)
	terminal := p.turnStatusEvent(params.ThreadID, params.Turn.ID, turnState, turnReason)
	switch params.Turn.Status {
	case "inProgress":
		return append(append(recovered, managedFileChanges...), terminal, protocol.DaemonEvent{Type: "session_status", SessionID: params.ThreadID, Status: protocol.StatusRunning})
	case "failed":
		if !projectedError.Present {
			projectedError = adapter.CodexProjectedError{Present: true, Code: adapter.CodexTurnFailedCode, Message: adapter.CodexTurnFailedMessage}
		}
		return append(append(recovered, managedFileChanges...), []protocol.DaemonEvent{
			terminal,
			p.codexErrorEvent(params.ThreadID, params.Turn.ID, projectedError),
			{Type: "session_status", SessionID: params.ThreadID, Status: protocol.StatusIdle},
		}...)
	default:
		return append(append(recovered, managedFileChanges...), terminal, protocol.DaemonEvent{Type: "session_status", SessionID: params.ThreadID, Status: protocol.StatusIdle})
	}
}

func (p *codexProjection) projectError(raw json.RawMessage, historical bool) []protocol.DaemonEvent {
	if historical {
		return nil
	}
	var params struct {
		ThreadID  string          `json:"threadId"`
		TurnID    string          `json:"turnId"`
		WillRetry bool            `json:"willRetry"`
		Error     json.RawMessage `json:"error"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" || params.TurnID == "" {
		return nil
	}
	key := p.turnErrorKey(params.ThreadID, params.TurnID)
	if params.WillRetry {
		delete(p.turnError, key)
		return nil
	}
	// Only an active native turn may reserve pending diagnostic state. Stale
	// errors from a superseded turn must not grow the map or bind to a later turn.
	if p.activeTurn[params.ThreadID] != params.TurnID {
		return nil
	}
	if projected := adapter.ProjectCodexError(params.Error); projected.Present {
		p.turnError[key] = projected
	}
	return nil
}

func (p *codexProjection) codexErrorEvent(threadID, nativeTurnID string, projected adapter.CodexProjectedError) protocol.DaemonEvent {
	retryable := false
	logicalTurnID := logicalCodexTurnID(threadID, nativeTurnID)
	event := protocol.DaemonEvent{
		Type:              "error",
		SessionID:         threadID,
		Error:             projected.Message,
		Code:              projected.Code,
		Retryable:         &retryable,
		ActorScope:        protocol.ActorScopeRoot,
		FlowScope:         protocol.FlowScopeAuxiliary,
		ContentClass:      protocol.ContentClassLifecycle,
		ClassifierVersion: protocol.ClassifierVersionV1,
		EventID:           adapter.CodexErrorEventID(logicalTurnID, projected.Code, projected.Message),
	}
	stampTurnIdentity(&event, threadID, nativeTurnID, "")
	return event
}

// mapNativeTurnCompletion maps the native turn/completed status onto the
// frozen PocketCtl turn vocabulary. The completion notification itself is the
// authoritative terminal evidence; unknown native values record their raw form
// as the reason instead of being guessed into a different state.
func mapNativeTurnCompletion(native string) (state, reason string) {
	switch native {
	case "failed":
		return protocol.TurnStateFailed, "native_turn_failed"
	case "interrupted", "cancelled", "canceled":
		return protocol.TurnStateInterrupted, "native_turn_interrupted"
	case "":
		return protocol.TurnStateCompleted, "native_turn_completed"
	default:
		return protocol.TurnStateCompleted, "native:" + native
	}
}

func (p *codexProjection) turnStatusEvent(threadID, nativeTurnID, state, reason string) protocol.DaemonEvent {
	ev := protocol.DaemonEvent{
		Type:              protocol.EventTypeTurnStatus,
		SessionID:         threadID,
		EventID:           turn.StatusEventID(logicalCodexTurnID(threadID, nativeTurnID), state),
		ActorScope:        protocol.ActorScopeRoot,
		FlowScope:         protocol.FlowScopeAuxiliary,
		ContentClass:      protocol.ContentClassLifecycle,
		ClassifierVersion: protocol.ClassifierVersionV1,
	}
	stampTurnIdentity(&ev, threadID, nativeTurnID, state)
	if reason != "" {
		ev.TurnReason = reason
	}
	return ev
}

func (p *codexProjection) projectDelta(dst []protocol.DaemonEvent, eventType string, raw json.RawMessage) []protocol.DaemonEvent {
	var params struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
		ItemID   string `json:"itemId"`
		Delta    string `json:"delta"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" || params.TurnID == "" || params.ItemID == "" || params.Delta == "" {
		return nil
	}
	events := p.synthesizeActiveTurn(params.ThreadID, params.TurnID, false)
	if len(events) == 0 {
		events = dst
	}
	partKey := p.partKey(params.ThreadID, params.TurnID, params.ItemID, eventType)
	state := p.parts[partKey]
	if state.streamID == "" {
		state.streamID = p.contentStreamID(eventType, params.ThreadID, params.TurnID, params.ItemID)
	}
	var event protocol.DaemonEvent
	if eventType == "tool_result" {
		// The native final supplies the full output. Until then only its
		// prefix length and digest are needed to recognize corrections.
		state.appendDelta(params.Delta)
		event = protocol.DaemonEvent{
			Type: eventType, SessionID: params.ThreadID, CallID: params.ItemID, PartID: params.ItemID,
			Tool: "commandExecution", Output: params.Delta, StreamID: state.streamID, Streaming: true,
			EventID:         p.key("command-output", params.ThreadID, params.TurnID, params.ItemID, digest(raw)),
			PreviousEventID: state.eventID,
		}
	} else {
		state.revision++
		p.uncacheText(&state)
		// Never present a suffix as a full snapshot. After eviction, continue
		// emitting deltas with the original identity chain until the next final.
		if state.size == len(state.text) {
			if state.builder == nil {
				state.builder = &strings.Builder{}
				state.builder.WriteString(state.text)
			}
			state.builder.WriteString(params.Delta)
			state.text = state.builder.String()
		}
		state.appendDelta(params.Delta)
		eventID := p.key("part", digest([]byte(partKey)), fmt.Sprint(state.revision), codexPartHash(state.digest))
		event = protocol.DaemonEvent{
			Type: eventType, SessionID: params.ThreadID, PartID: params.ItemID,
			Text: params.Delta, Snapshot: state.text,
			StreamID: state.streamID, Streaming: true, Revision: state.revision,
			EventID: eventID, PreviousEventID: state.eventID,
		}
	}
	stampTurnIdentity(&event, params.ThreadID, params.TurnID, "")
	state.eventID = event.EventID
	p.parts[partKey] = state
	return append(events, event)
}

func (p *codexProjection) projectItem(method string, raw json.RawMessage, historical bool) []protocol.DaemonEvent {
	var params struct {
		ThreadID string          `json:"threadId"`
		TurnID   string          `json:"turnId"`
		Item     codexThreadItem `json:"item"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" || params.TurnID == "" {
		return nil
	}
	// Native delegation and future uninspected item types must taint the
	// parent even when UI conversion has no public event for them. Never infer
	// this from dialogue, tool arguments, or a child's returned prose.
	memoryTurn := p.key("memory-turn", params.ThreadID, params.TurnID)
	switch params.Item.Type {
	case "contextCompaction", "userMessage", "agentMessage", "reasoning", "plan", "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall":
	default:
		if len(p.memoryUnknownTurns) < 4096 {
			p.memoryUnknownTurns[memoryTurn] = true
		} else {
			// Retain a conservative ceiling rather than forgetting old taints
			// when this projector generation reaches its bounded graph budget.
			p.memoryUnknownOverflow = true
		}
	}
	if params.Item.ID == "" || params.Item.Type == "" {
		return nil
	}
	// thread/turns/list returns item snapshots, not lifecycle notifications.
	// An in-flight MCP snapshot is evidence of a running call only. A
	// completed snapshot can legitimately be the first record we see.
	computerUse := params.Item.Type == "mcpToolCall" && params.Item.Server == "cua_repl" && params.Item.Tool == "js"
	var outputDigest hash.Hash
	if computerUse {
		if historical && params.Item.Status == "inProgress" {
			method = "item/started"
		}
		key := p.key("cua-call", params.ThreadID, params.TurnID, params.Item.ID)
		if method == "item/started" {
			if _, finished := p.seen[key]; finished || !p.mark(key+":started") {
				return nil
			}
		} else if params.Item.Status != "inProgress" {
			// Ignore a replay of the same result with different envelope
			// timestamps. Preserve corrections to the result itself.
			result, failure := codexPartDigest(params.Item.Result), codexPartDigest(params.Item.Error)
			resultHash, errorHash := codexPartHash(result), codexPartHash(failure)
			if !p.mark(key + ":" + params.Item.Status + ":" + resultHash + ":" + errorHash) {
				return nil
			}
			p.mark(key)
			// RawMessage contains exactly the JSON value without surrounding
			// whitespace. Reuse its digest for the output, event and stream IDs.
			outputDigest = result
			if params.Item.hasError() {
				outputDigest = failure
			}
		}
	}
	// A turn snapshot can omit completedAtMs or reorder JSON keys. Emitting
	// the same native final twice would make it its own predecessor and
	// permanently block contiguous ACK. Keep corrections and phases distinct.
	if method == "item/completed" && params.Item.Type == "agentMessage" {
		identity := [5]string{params.ThreadID, params.TurnID, params.Item.ID, params.Item.Phase, params.Item.Text}
		encoded, _ := json.Marshal(identity)
		if !p.mark(p.key("agent-final", fmt.Sprintf("%x", sha256.Sum256(encoded)))) {
			return nil
		}
	} else if outputDigest == nil && !p.mark(p.key(method, params.ThreadID, params.TurnID, params.Item.ID, digest(raw))) {
		return nil
	}
	events := p.synthesizeActiveTurn(params.ThreadID, params.TurnID, historical)
	event, ok := p.convertItem(method, params.ThreadID, params.TurnID, params.Item, outputDigest)
	if ok {
		if event.Type == "tool_result" && computerUse {
			var failed bool
			event.ComputerUse, failed = computerUseObservation(params.Item)
			_, started := p.seen[p.key("cua-call", params.ThreadID, params.TurnID, params.Item.ID)+":started"]
			event.ComputerUseStartMissing = !started
			if failed {
				event.Status = "failed"
			}
		}
		if event.Type == "tool_call" || event.Type == "tool_result" {
			kind := "unknown"
			name := event.Tool
			server := ""
			outcome := "unknown"
			revision := int64(0)
			if params.Item.Type == "mcpToolCall" {
				kind = "mcp"
				name = params.Item.Tool
				server = params.Item.Server
			}
			if params.Item.Type == "commandExecution" || params.Item.Type == "fileChange" {
				kind = "builtin"
			}
			if method == "item/completed" {
				revision = 1
				if params.Item.Status == "completed" {
					outcome = "success"
				}
				if event.Status == "failed" || params.Item.Status == "error" || (params.Item.ExitCode != nil && *params.Item.ExitCode != 0) || params.Item.hasError() {
					outcome = "failure"
				}
			}
			event.CallMeta = &protocol.CallMetadata{Version: 1, InvocationID: params.Item.ID, Revision: revision, ToolKind: kind, ToolName: name, MCPServer: server, Outcome: outcome, EvidenceKind: "codex_native_item"}
		}
		stampTurnIdentity(&event, params.ThreadID, params.TurnID, "")
		event.MemoryNative = &protocol.MemoryNativeEvent{Producer: "codex", RecordID: params.Item.ID, RootID: params.TurnID, UserRoot: params.Item.Type == "userMessage", CompleteCall: params.Item.Type == "commandExecution" || params.Item.Type == "mcpToolCall" || params.Item.Type == "dynamicToolCall", Skill: strings.EqualFold(params.Item.Tool, "skill"), UnknownChild: p.memoryUnknownOverflow || p.memoryUnknownTurns[memoryTurn]}
		events = append(events, event)
		if method == "item/completed" && params.Item.Type == "fileChange" {
			fileChanges := p.projectManagedFileChanges(
				params.ThreadID, params.TurnID, params.Item,
			)
			p.rememberManagedFileChangePaths(params.ThreadID, params.TurnID, fileChanges)
			events = append(events, fileChanges...)
		}
	}
	return events
}

func (item *codexThreadItem) hasError() bool {
	return len(item.Error) > 0 && string(item.Error) != "null"
}

func (p *codexProjection) convertItem(method, threadID, turnID string, item codexThreadItem, outputDigest hash.Hash) (protocol.DaemonEvent, bool) {
	switch item.Type {
	case "contextCompaction":
		if method != "item/completed" {
			return protocol.DaemonEvent{}, false
		}
		return protocol.DaemonEvent{Type: "agent_compaction", SessionID: threadID, PartID: item.ID, Status: "completed", EventID: p.key("compaction", threadID, turnID, item.ID)}, true
	case "userMessage":
		if method != "item/completed" {
			return protocol.DaemonEvent{}, false
		}
		var contentItems []codexUserInput
		_ = json.Unmarshal(item.Content, &contentItems)
		var texts []string
		for _, content := range contentItems {
			if content.Type == "text" && content.Text != "" {
				// Phase 2 no-recursive-capture: the synthetic developer
				// context item is dropped by explicit tag, never by matching
				// user text (plan 11.4).
				if content.Role == "developer" && memorycontext.IsCodexContextTag(content.Tag) {
					continue
				}
				texts = append(texts, content.Text)
			}
		}
		if len(texts) == 0 {
			return protocol.DaemonEvent{}, false
		}
		text := strings.Join(texts, "\n")
		return protocol.DaemonEvent{
			Type: "user_text", SessionID: threadID, PartID: item.ID, Text: text, Snapshot: text,
			Revision: 1, EventID: p.key("user", threadID, turnID, item.ID, digest([]byte(text))),
		}, true

	case "agentMessage":
		if method != "item/completed" || item.Text == "" {
			return protocol.DaemonEvent{}, false
		}
		event := p.finalText(threadID, turnID, item.ID, "agent_text", item.Text)
		if item.Phase == "final_answer" || item.Phase == "commentary" {
			event.MessagePhase = item.Phase
		}
		return event, true

	case "reasoning", "plan":
		if method != "item/completed" {
			return protocol.DaemonEvent{}, false
		}
		text := item.Text
		if text == "" {
			var reasoningContent []string
			_ = json.Unmarshal(item.Content, &reasoningContent)
			text = strings.Join(append(append([]string(nil), item.Summary...), reasoningContent...), "\n")
		}
		if text == "" {
			return protocol.DaemonEvent{}, false
		}
		return p.finalText(threadID, turnID, item.ID, "agent_reasoning", text), true

	case "commandExecution":
		if method == "item/started" {
			input, _ := json.Marshal(map[string]string{"command": item.Command, "cwd": item.Cwd})
			return protocol.DaemonEvent{
				Type: "tool_call", SessionID: threadID, CallID: item.ID, PartID: item.ID,
				Tool: "commandExecution", Input: input, Status: item.Status,
				EventID: p.key("command", threadID, turnID, item.ID, item.Status),
			}, true
		}
		output := ""
		if item.AggregatedOutput != nil {
			output = *item.AggregatedOutput
		}
		event := p.finalToolResult(threadID, turnID, item, "command", "commandExecution", output, nil)
		event.PartID = item.ID
		return event, true

	case "fileChange":
		if method != "item/completed" {
			return protocol.DaemonEvent{}, false
		}
		files := make([]string, 0, len(item.Changes))
		var output strings.Builder
		for _, change := range item.Changes {
			files = append(files, change.Path)
			if change.Diff != "" {
				if output.Len() > 0 {
					output.WriteByte('\n')
				}
				output.WriteString(change.Diff)
			}
		}
		event := p.finalToolResult(threadID, turnID, item, "file", "fileChange", output.String(), nil)
		event.PartID = item.ID
		event.Files = files
		return event, true

	case "mcpToolCall", "dynamicToolCall":
		tool := item.Tool
		if item.Server != "" {
			tool = item.Server + "/" + tool
		}
		if method == "item/started" {
			return protocol.DaemonEvent{
				Type: "tool_call", SessionID: threadID, CallID: item.ID, PartID: item.ID,
				Tool: tool, Input: item.Arguments, Status: item.Status,
				EventID: p.key("tool", threadID, turnID, item.ID, item.Status),
			}, true
		}
		output := item.Result
		if item.hasError() {
			output = item.Error
		}
		event := p.finalToolResult(threadID, turnID, item, "tool", tool, string(output), outputDigest)
		event.PartID = item.ID
		return event, true
	}
	return protocol.DaemonEvent{}, false
}

func (p *codexProjection) finalText(threadID, turnID, itemID, eventType, text string) protocol.DaemonEvent {
	partKey := p.partKey(threadID, turnID, itemID, eventType)
	state := p.parts[partKey]
	state.revision++
	if state.streamID == "" {
		state.streamID = p.contentStreamID(eventType, threadID, turnID, itemID)
	}
	textDigest := codexPartDigest([]byte(text))
	contentHash := codexPartHash(textDigest)
	var superseded string
	if !state.matchesPrefix(text, textDigest) {
		superseded = state.streamID
		state.streamID = p.contentStreamID(eventType+"-correction", threadID, turnID, itemID, contentHash)
	}
	eventID := p.key("part", digest([]byte(partKey)), "final", contentHash)
	event := protocol.DaemonEvent{
		Type: eventType, SessionID: threadID, PartID: itemID, Text: text, Snapshot: text,
		StreamID: state.streamID, Streaming: true, Final: true,
		TotalBytes: len(text), ContentHash: contentHash, SupersededStreamID: superseded,
		Revision: state.revision, Replace: state.revision > 1,
		EventID: eventID, PreviousEventID: state.eventID,
	}
	state.digest, state.size, state.eventID = textDigest, len(text), eventID
	p.storeFinalText(partKey, state, text)
	return event
}

func (p *codexProjection) finalToolResult(
	threadID, turnID string, item codexThreadItem, kind, tool, output string, outputDigest hash.Hash,
) protocol.DaemonEvent {
	itemID, status := item.ID, item.Status
	if outputDigest == nil {
		outputDigest = codexPartDigest([]byte(output))
	}
	outputHash := codexPartHash(outputDigest)
	eventID := p.key(kind, threadID, turnID, itemID, status, outputHash)
	partKey := p.partKey(threadID, turnID, itemID, "tool_result")
	state := p.parts[partKey]
	if state.streamID == "" {
		state.streamID = p.contentStreamID("tool_result", threadID, turnID, itemID)
	}
	var superseded string
	if !state.matchesPrefix(output, outputDigest) {
		superseded = state.streamID
		state.streamID = p.contentStreamID(
			"tool_result-correction", threadID, turnID, itemID, outputHash,
		)
	}
	previousEventID := state.eventID
	state.digest, state.size, state.eventID = outputDigest, len(output), eventID
	p.parts[partKey] = state
	return protocol.DaemonEvent{
		Type: "tool_result", SessionID: threadID, CallID: itemID,
		Tool: tool, Output: output, Status: status,
		StreamID: state.streamID, Streaming: true, Final: true,
		TotalBytes: len(output), ContentHash: outputHash, SupersededStreamID: superseded,
		EventID: eventID, PreviousEventID: previousEventID,
	}
}

func (p *codexProjection) projectUsage(raw json.RawMessage) []protocol.DaemonEvent {
	var params struct {
		ThreadID   string `json:"threadId"`
		TurnID     string `json:"turnId"`
		TokenUsage struct {
			Total struct {
				TotalTokens int  `json:"totalTokens"`
				Input       *int `json:"inputTokens"`
				Output      *int `json:"outputTokens"`
				Cached      *int `json:"cachedInputTokens"`
				Reasoning   *int `json:"reasoningOutputTokens"`
			} `json:"total"`
			Last struct {
				InputTokens           *int `json:"inputTokens"`
				CachedInputTokens     *int `json:"cachedInputTokens"`
				OutputTokens          *int `json:"outputTokens"`
				ReasoningOutputTokens int  `json:"reasoningOutputTokens"`
				TotalTokens           int  `json:"totalTokens"`
			} `json:"last"`
		} `json:"tokenUsage"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" {
		return nil
	}
	key := p.key("usage", params.ThreadID, params.TurnID, digest(raw))
	if !p.mark(key) {
		return nil
	}
	// Keep legacy display values, but never issue an attributable delta
	// from an absent or null input, output, or cache counter.
	value := func(n *int) int {
		if n == nil {
			return 0
		}
		return *n
	}
	usageEvent := protocol.DaemonEvent{
		Type: "agent_text", SessionID: params.ThreadID, EventID: key,
		Usage: &protocol.ContextUsage{
			InputTokens:     value(params.TokenUsage.Last.InputTokens),
			OutputTokens:    value(params.TokenUsage.Last.OutputTokens),
			CacheRead:       value(params.TokenUsage.Last.CachedInputTokens),
			ReasoningTokens: params.TokenUsage.Last.ReasoningOutputTokens,
			TotalTokens:     params.TokenUsage.Last.TotalTokens,
		},
	}
	usageEvent.UsageMeta = usageanalytics.Metadata("codex-managed", "", "", "", "", "includes_cache", 0)
	// A last sample is an increment, not the cumulative thread counter.
	// Identify that increment by its native end position, never by an
	// invented provider request or a process-local generation number.
	u := params.TokenUsage.Last
	end := params.TokenUsage.Total.TotalTokens
	if PilotEnabled() && params.TurnID != "" && u.TotalTokens > 0 && end >= u.TotalTokens &&
		u.InputTokens != nil && u.OutputTokens != nil && u.CachedInputTokens != nil &&
		*u.InputTokens >= 0 && *u.OutputTokens >= 0 && *u.InputTokens <= u.TotalTokens &&
		*u.OutputTokens == u.TotalTokens-*u.InputTokens && *u.CachedInputTokens >= 0 && *u.CachedInputTokens <= *u.InputTokens &&
		u.ReasoningOutputTokens >= 0 && u.ReasoningOutputTokens <= *u.OutputTokens {
		rawID, _ := json.Marshal([]any{params.ThreadID, params.TurnID, end})
		usageEvent.UsageMeta.SourceUsageID = fmt.Sprintf("codex-last:%x", sha256.Sum256(rawID))
		usageEvent.UsageMeta.Mode = "delta"
		// Only a complete native first sample can corroborate its own end
		// position after recovery without the independent rollout tailer.
		t := params.TokenUsage.Total
		if end == u.TotalTokens && t.Input != nil && t.Output != nil && t.Cached != nil && t.Reasoning != nil &&
			*t.Input == *u.InputTokens && *t.Output == *u.OutputTokens && *t.Cached == *u.CachedInputTokens && *t.Reasoning == u.ReasoningOutputTokens {
			usageEvent.CodexUsageTotal = &protocol.ContextUsage{InputTokens: *t.Input, OutputTokens: *t.Output, CacheRead: *t.Cached, ReasoningTokens: *t.Reasoning, TotalTokens: end}
		}
	}
	stampTurnIdentity(&usageEvent, params.ThreadID, params.TurnID, "")
	return []protocol.DaemonEvent{usageEvent}
}

func (p *codexProjection) synthesizeActiveTurn(threadID, turnID string, historical bool) []protocol.DaemonEvent {
	if _, completed := p.completedTurn[threadID+"\x00"+turnID]; completed {
		return nil
	}
	p.activeTurn[threadID] = turnID
	provenance := "live"
	if historical {
		provenance = "historical"
	}
	key := p.key("synthesized-turn", provenance, threadID, turnID)
	if !p.mark(key) {
		return nil
	}
	if provenance == "historical" {
		return nil
	}
	return []protocol.DaemonEvent{
		p.turnStatusEvent(threadID, turnID, protocol.TurnStateRunning, ""),
		{Type: "session_status", SessionID: threadID, Status: protocol.StatusRunning},
	}
}

func (p *codexProjection) CurrentThreadStatus(threadID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.threadStatus[threadID]
}

func (p *codexProjection) ThreadStatusRevision(threadID string) uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.threadRevision[threadID]
}

func (p *codexProjection) ProjectResumedThread(raw json.RawMessage, threadID string, baseline uint64, overrideStatus string) ([]protocol.DaemonEvent, string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var thread map[string]any
	if json.Unmarshal(raw, &thread) != nil {
		return nil, ""
	}
	status := ""
	if native, ok := thread["status"].(map[string]any); ok {
		status, _ = native["type"].(string)
	}
	if overrideStatus != "" {
		status = overrideStatus
		thread["status"] = map[string]any{"type": status}
	} else if p.threadRevision[threadID] != baseline && p.threadStatus[threadID] != "" {
		status = p.threadStatus[threadID]
		thread["status"] = map[string]any{"type": status}
	}
	params, _ := json.Marshal(map[string]any{"thread": thread})
	events := p.projectThreadStarted(params)
	for i := range events {
		events[i].Resync = true
	}
	return events, status
}

func (p *codexProjection) mark(key string) bool {
	if _, exists := p.seen[key]; exists {
		return false
	}
	p.seen[key] = struct{}{}
	return true
}

func (p *codexProjection) key(parts ...string) string {
	return fmt.Sprintf("codex:%d:%s", p.generation, strings.Join(parts, ":"))
}

func (p *codexProjection) partKey(threadID, turnID, itemID, eventType string) string {
	return strings.Join([]string{threadID, turnID, itemID, eventType}, "\x00")
}

func (p *codexProjection) turnErrorKey(threadID, turnID string) string {
	return strings.Join([]string{threadID, turnID}, "\x00")
}

func (p *codexProjection) contentStreamID(eventType, threadID, turnID, itemID string, suffix ...string) string {
	parts := []string{"stream", eventType, threadID, turnID, itemID}
	parts = append(parts, suffix...)
	return p.key(parts...)
}

func mapCodexThreadStatus(status string) string {
	switch status {
	case "active":
		return protocol.StatusRunning
	case "idle":
		return protocol.StatusIdle
	case "systemError":
		return protocol.StatusError
	case "notLoaded":
		return protocol.StatusDisconnected
	default:
		return status
	}
}

func digest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

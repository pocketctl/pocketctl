package session

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketctl/pocketctl/internal/adapter"
	"github.com/pocketctl/pocketctl/internal/codexapp"
	"github.com/pocketctl/pocketctl/internal/daemon"
	"github.com/pocketctl/pocketctl/internal/protocol"
)

const (
	codexApprovalCommand     = "commandExecution"
	codexApprovalFile        = "fileChange"
	codexApprovalPermissions = "permissions"
	codexQuestion            = "requestUserInput"
	codexMcpElicitation      = "mcpElicitation"
)

type codexPendingInteraction struct {
	publicID          string
	nativeKey         string
	threadID          string
	turnID            string
	kind              string
	verifiedForTurn   string
	method            string
	requestID         codexapp.RequestID
	available         map[string]struct{}
	permissions       json.RawMessage
	securityContext   *protocol.ApprovalSecurityContext
	questions         []codexPendingQuestion
	hasSecret         bool
	elicitationMode   string
	elicitationSchema json.RawMessage
	allowSession      bool
	computerUse       bool
}

type codexPendingQuestion struct {
	id   string
	info protocol.QuestionInfo
}

type codexDeferredStatus struct {
	status   string
	revision uint64
}

type codexThreadSequencer struct {
	mu      sync.Mutex
	cond    *sync.Cond
	next    uint64
	serving uint64
}

func newCodexThreadSequencer() *codexThreadSequencer {
	sequencer := &codexThreadSequencer{}
	sequencer.cond = sync.NewCond(&sequencer.mu)
	return sequencer
}

type codexInteractions struct {
	sm         *SessionManager
	generation uint64
	// A process-local generation can repeat after a daemon restart.
	instance string
	client   codexRuntimeClient

	mu                  sync.Mutex
	pendingByPublic     map[string]*codexPendingInteraction
	pendingByNative     map[string]*codexPendingInteraction
	resolvedPublic      map[string]string
	resolvedNative      map[string]struct{}
	cuRecoveryBlocked   map[string]bool
	interruptedTurns    map[interruptedCodexTurn]bool
	decisionTurns       map[string]string
	endedTurns          map[interruptedCodexTurn]bool
	blockedTurns        map[interruptedCodexTurn]bool
	deferredStatus      map[string]codexDeferredStatus
	resolvingByThread   map[string]int
	lifecycleRevision   map[string]uint64
	sequencerMu         sync.Mutex
	sequencers          map[string]*codexThreadSequencer
	publicationGate     sync.Mutex
	closed              atomic.Bool
	done                chan struct{}
	closeOnce           sync.Once
	beforeLifecycleEmit func(protocol.DaemonEvent)
	afterSendBlocked    func()
}

type interruptedCodexTurn struct{ thread, turn string }

// The lifecycle sequencer serializes decisions and Stop, including a Stop
// whose native cancellation write failed. The latter is retryable only as Stop.
func (c *codexInteractions) stoppedLocked(p *codexPendingInteraction) bool {
	return p != nil && p.turnID != "" && c.interruptedTurns[interruptedCodexTurn{p.threadID, p.turnID}]
}

// Turn facts are scoped to this app-server connection, just like public
// request IDs. Ending a turn only fences a decision. It must not manufacture
// a cancellation, approval or reply for a still-pending native server request.
// mu linearizes this fence with markResolvingLocked (the last check before
// Respond). A response already in flight keeps its own lifecycle and receipt.
func (c *codexInteractions) observeDecisionTurn(e protocol.DaemonEvent) {
	if e.SessionID == "" || e.TurnID == "" || e.AgentID != "" || e.ActorScope == "subagent" || e.Resync {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	key := interruptedCodexTurn{e.SessionID, e.TurnID}
	switch e.Type {
	case protocol.EventTypeTurnStatus:
		switch e.TurnStatus {
		case protocol.TurnStateRunning:
			if c.endedTurns[key] {
				return
			}
			if previous := c.decisionTurns[e.SessionID]; previous != "" && previous != e.TurnID {
				c.endedTurns[interruptedCodexTurn{e.SessionID, previous}] = true
			}
			c.decisionTurns[e.SessionID] = e.TurnID
		case protocol.TurnStateCompleted, protocol.TurnStateFailed, protocol.TurnStateAbandoned, protocol.TurnStateInterrupted, protocol.TurnStateInterruptRequested:
			c.endedTurns[key] = true
			if e.TurnStatus != protocol.TurnStateCompleted && e.TurnStatus != protocol.TurnStateFailed {
				c.blockedTurns[key] = true
			}
		}
	case "approval_revalidated", "question_revalidated":
		// Reserved for an explicit native assertion. Codex currently provides
		// no such query. Never infer this from replay, waiting or a timer.
		p := c.pendingByPublic[e.SessionID+"\x00"+e.RequestID]
		if p == nil || p.turnID == "" || c.stoppedLocked(p) || c.endedTurns[key] ||
			c.decisionTurns[e.SessionID] != e.TurnID || e.EventID == "" || e.PreviousTurnID != logicalCodexTurnID(e.SessionID, p.turnID) {
			return
		}
		kind := "approval"
		if p.kind == codexQuestion {
			kind = "question"
		} else if !isCodexApprovalKind(p.kind) {
			return
		}
		if e.Type == kind+"_revalidated" && e.SourceEventID == kind+"_request:"+p.publicID {
			p.verifiedForTurn = e.TurnID
		}
	}
}

func (c *codexInteractions) supersededLocked(p *codexPendingInteraction) bool {
	current := c.decisionTurns[p.threadID]
	return current != "" && current != logicalCodexTurnID(p.threadID, p.turnID) && current != p.verifiedForTurn
}

func (c *codexInteractions) unverifiedLocked(p *codexPendingInteraction) bool {
	if p == nil {
		return false
	}
	current := c.decisionTurns[p.threadID]
	if p.turnID == "" {
		return current != ""
	}
	origin := logicalCodexTurnID(p.threadID, p.turnID)
	key := interruptedCodexTurn{p.threadID, origin}
	if c.blockedTurns[key] {
		return true
	}
	if current != "" && p.verifiedForTurn == current && !c.endedTurns[interruptedCodexTurn{p.threadID, current}] {
		return false
	}
	return c.endedTurns[key] || current != "" && current != origin
}

func newCodexInteractions(sm *SessionManager, generation uint64, client codexRuntimeClient) *codexInteractions {
	return &codexInteractions{
		sm: sm, generation: generation, instance: rand.Text(), client: client,
		pendingByPublic: make(map[string]*codexPendingInteraction),
		pendingByNative: make(map[string]*codexPendingInteraction),
		resolvedPublic:  make(map[string]string), resolvedNative: make(map[string]struct{}),
		interruptedTurns: make(map[interruptedCodexTurn]bool),
		decisionTurns:    make(map[string]string), endedTurns: make(map[interruptedCodexTurn]bool), blockedTurns: make(map[interruptedCodexTurn]bool),
		deferredStatus:    make(map[string]codexDeferredStatus),
		resolvingByThread: make(map[string]int),
		lifecycleRevision: make(map[string]uint64),
		sequencers:        make(map[string]*codexThreadSequencer),
		done:              make(chan struct{}),
	}
}

func (sm *SessionManager) codexInteractionBroker(sessionIDs ...string) *codexInteractions {
	if len(sessionIDs) > 0 {
		sm.mu.RLock()
		ps := sm.sessions[sessionIDs[0]]
		var coord *codexCoordinator
		if ps != nil {
			if b, ok := ps.Backend.(*CodexAppServerBackend); ok {
				coord = b.coord
			}
		}
		sm.mu.RUnlock()
		if coord != nil {
			return coord.interactionBroker()
		}
	}
	sm.mu.RLock()
	provider := sm.codexProvider
	sm.mu.RUnlock()
	if provider == nil || provider.coordinator == nil {
		return nil
	}
	if len(sessionIDs) > 0 {
		// During recovery the broker can receive an approval before backend attachment.
		var match *codexInteractions
		for _, coord := range provider.allCoordinators() {
			if b := coord.interactionBroker(); b != nil && b.HasPending(sessionIDs[0]) {
				if match != nil {
					return nil
				}
				match = b
			}
		}
		return match
	}
	coord, _, err := provider.coordinatorForHomeID("")
	if err != nil {
		return nil
	}
	return coord.interactionBroker()
}

func (c *codexInteractions) Handle(message codexapp.Inbound) {
	if message.ID == nil {
		if message.Method == "serverRequest/resolved" {
			c.handleResolved(message.Params)
		}
		return
	}
	switch message.Method {
	case "item/commandExecution/requestApproval":
		c.handleApproval(message, codexApprovalCommand)
	case "item/fileChange/requestApproval":
		c.handleApproval(message, codexApprovalFile)
	case "item/permissions/requestApproval":
		c.handleApproval(message, codexApprovalPermissions)
	case "item/tool/requestUserInput":
		c.handleQuestion(message)
	case "mcpServer/elicitation/request":
		c.handleMcpElicitation(message)
	case "item/tool/call":
		c.handleSessionHistoryTool(message)
	}
}

func (c *codexInteractions) handleSessionHistoryTool(message codexapp.Inbound) {
	if c.closed.Load() {
		return
	}
	var params struct {
		ThreadID  string          `json:"threadId"`
		Tool      string          `json:"tool"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if message.ID == nil {
		return
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "invalid_request"), nil)
		return
	}
	if params.Tool != protocol.SessionHistoryToolName {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "tool_not_allowed"), nil)
		return
	}
	reader := c.sm.getSessionHistoryReader()
	if reader == nil {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "feature_disabled"), nil)
		return
	}
	var args map[string]json.RawMessage
	if json.Unmarshal(params.Arguments, &args) != nil || len(args) < 1 || len(args) > 2 {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "invalid_request"), nil)
		return
	}
	for key := range args {
		if key != "target_session_id" && key != "cursor" {
			_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "invalid_request"), nil)
			return
		}
	}
	var target, cursor string
	if json.Unmarshal(args["target_session_id"], &target) != nil || target == "" {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "invalid_request"), nil)
		return
	}
	if raw, ok := args["cursor"]; ok && json.Unmarshal(raw, &cursor) != nil {
		_ = c.client.Respond(*message.ID, codexDynamicToolResponse(false, "invalid_request"), nil)
		return
	}
	requestID := *message.ID
	daemon.Go("codex-session-history-tool", nil, func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		result, err := reader(ctx, params.ThreadID, target, cursor)
		select {
		case <-c.done:
			return
		default:
		}
		if err != nil {
			_ = c.client.Respond(requestID, codexDynamicToolResponse(false, boundedSessionHistoryCode(err.Error())), nil)
			return
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			_ = c.client.Respond(requestID, codexDynamicToolResponse(false, "internal_error"), nil)
			return
		}
		_ = c.client.Respond(requestID, codexDynamicToolResponse(true, string(encoded)), nil)
	})
}

func codexDynamicToolResponse(success bool, text string) map[string]any {
	return map[string]any{
		"contentItems": []any{map[string]any{"type": "inputText", "text": text}},
		"success":      success,
	}
}

func boundedSessionHistoryCode(code string) string {
	switch code {
	case "unauthenticated", "invalid_request", "invalid_cursor", "not_found_or_not_owned",
		"feature_disabled", "timeout":
		return code
	default:
		return "internal_error"
	}
}

func (c *codexInteractions) handleMcpElicitation(message codexapp.Inbound) {
	var params struct {
		ThreadID        string          `json:"threadId"`
		TurnID          string          `json:"turnId"`
		ServerName      string          `json:"serverName"`
		Mode            string          `json:"mode"`
		Message         string          `json:"message"`
		ElicitationID   string          `json:"elicitationId"`
		URL             string          `json:"url"`
		Meta            json.RawMessage `json:"_meta"`
		RequestedSchema json.RawMessage `json:"requestedSchema"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" || message.ID == nil {
		c.rejectMcpElicitation(message, "invalid_params")
		return
	}
	// Unsupported requests must be answered, otherwise the native tool can
	// wait forever even when no remote client has a card to resolve.
	if params.Mode != "form" && params.Mode != "url" {
		c.rejectMcpElicitation(message, "unsupported_mode")
		return
	}
	allowSession := false
	if params.Mode == "form" {
		schema, err := parseMcpFormSchema(params.RequestedSchema)
		if err != nil {
			c.rejectMcpElicitation(message, "unsupported_schema")
			return
		}
		// Offer persistence only for the exact empty Computer Use confirmation.
		// Unknown metadata, ordinary forms and URL challenges stay one-shot.
		if params.ServerName == "cua_repl" && len(schema.Properties) == 0 {
			var meta struct{ Persist []string }
			allowSession = json.Unmarshal(params.Meta, &meta) == nil && containsString(meta.Persist, "session")
		}
	} else if err := validateMcpElicitationURL(params.URL); err != nil {
		c.rejectMcpElicitation(message, "invalid_url")
		return
	}
	pending := &codexPendingInteraction{
		threadID: params.ThreadID, turnID: params.TurnID, kind: codexMcpElicitation, computerUse: params.ServerName == "cua_repl",
		method: message.Method, requestID: *message.ID, elicitationMode: params.Mode,
		elicitationSchema: append(json.RawMessage(nil), params.RequestedSchema...), allowSession: allowSession,
	}
	release, open := c.beginLifecycle(params.ThreadID)
	if !open {
		return
	}
	defer release()
	if !c.addPending(pending) {
		return
	}
	event := protocol.DaemonEvent{
		Type: "mcp_elicitation_request", SessionID: params.ThreadID, RequestID: pending.publicID,
		ElicitationSession: allowSession, MCPServer: params.ServerName, ElicitationMode: params.Mode, ElicitationID: params.ElicitationID,
		Message: params.Message, URL: params.URL, ElicitationSchema: append(json.RawMessage(nil), params.RequestedSchema...),
	}
	c.publishPendingTransition(params.ThreadID, protocol.StatusWaitingQuestion, event)
}

func (c *codexInteractions) rejectMcpElicitation(message codexapp.Inbound, reason string) {
	// Never log the form, URL, metadata or submitted values: they can contain
	// credentials. The bounded reason is enough to diagnose incompatibility.
	slog.Warn("Codex MCP elicitation rejected", "reason", reason)
	if message.ID == nil || c.closed.Load() {
		return
	}
	if err := c.client.Respond(*message.ID, nil, &codexapp.RPCError{Code: -32602, Message: "PocketCtl cannot handle this MCP elicitation: " + reason}); err != nil {
		slog.Warn("Codex MCP elicitation rejection write failed", "reason", reason)
	}
}

func (c *codexInteractions) handleApproval(message codexapp.Inbound, kind string) {
	var params struct {
		ThreadID           string            `json:"threadId"`
		TurnID             string            `json:"turnId"`
		ItemID             string            `json:"itemId"`
		ApprovalID         string            `json:"approvalId"`
		Command            *string           `json:"command"`
		Cwd                string            `json:"cwd"`
		Reason             *string           `json:"reason"`
		GrantRoot          *string           `json:"grantRoot"`
		AvailableDecisions []json.RawMessage `json:"availableDecisions"`
		Permissions        json.RawMessage   `json:"permissions"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" || message.ID == nil {
		return
	}
	available := approvalDecisions(kind, params.AvailableDecisions)
	riskLevel, riskIncomplete, riskReasons := codexAttentionRisk(kind)
	incomplete := riskIncomplete == nil || *riskIncomplete
	securityContext := approvalSecurityContext(riskLevel, incomplete, riskReasons, codexApprovalActions(available))
	pending := &codexPendingInteraction{
		threadID: params.ThreadID, turnID: params.TurnID, kind: kind, method: message.Method,
		requestID: *message.ID, available: make(map[string]struct{}), permissions: append(json.RawMessage(nil), params.Permissions...),
		securityContext: &securityContext,
	}
	for _, decision := range available {
		pending.available[decision] = struct{}{}
	}
	if c.sm.teamReadOnlySession(params.ThreadID) {
		// A read-only Team run cannot turn a sandbox denial into an owner
		// approval that grants writes or broader filesystem permissions.
		result, _, err := codexApprovalResponse(pending, "reject")
		if err == nil {
			_ = c.client.Respond(pending.requestID, result, nil)
		}
		return
	}
	release, open := c.beginLifecycle(params.ThreadID)
	if !open {
		return
	}
	defer release()
	if !c.addPending(pending) {
		return
	}
	description := ""
	if params.Reason != nil {
		description = *params.Reason
	}
	command := ""
	if params.Command != nil {
		command = *params.Command
	}
	files := []string(nil)
	if params.GrantRoot != nil && *params.GrantRoot != "" {
		files = []string{*params.GrantRoot}
	}
	event := protocol.DaemonEvent{
		Type: "approval_request", SessionID: params.ThreadID, RequestID: pending.publicID,
		ApprovalKind: kind, AvailableDecisions: available, Tool: kind, CallID: params.ItemID,
		Command: command, Cwd: params.Cwd, Description: description, Files: files,
	}
	// A reconnect rotates the public, broker-scoped decision address. Keep
	// a separate, non-authorizing reference for a replayed native request.
	// Scope approvalId to its item; older servers only have a typed RPC id.
	if params.TurnID != "" && params.ItemID != "" {
		native := "approval:" + params.ApprovalID
		if params.ApprovalID == "" {
			native = "rpc:" + message.ID.Key()
		}
		identity, _ := json.Marshal([5]string{params.ThreadID, params.TurnID, params.ItemID, message.Method, native})
		key := sha256.Sum256(identity)
		event.ApprovalRef = hex.EncodeToString(key[:])
	}
	event.RiskLevel, event.RiskIncomplete, event.RiskReasons = riskLevel, riskIncomplete, riskReasons
	event.SecurityContext = securityContextForPublication(c.sm.trustedActionPolicy, pending.securityContext)
	if kind == codexApprovalPermissions && len(params.Permissions) > 0 {
		event.Input = append(json.RawMessage(nil), params.Permissions...)
	}
	c.publishPendingTransition(params.ThreadID, protocol.StatusWaitingApproval, event)
}

func (c *codexInteractions) handleQuestion(message codexapp.Inbound) {
	var params struct {
		ThreadID         string `json:"threadId"`
		TurnID           string `json:"turnId"`
		ItemID           string `json:"itemId"`
		AutoResolutionMs uint64 `json:"autoResolutionMs"`
		Questions        []struct {
			ID       string `json:"id"`
			Header   string `json:"header"`
			Question string `json:"question"`
			IsOther  bool   `json:"isOther"`
			IsSecret bool   `json:"isSecret"`
			Options  []struct {
				Label       string `json:"label"`
				Description string `json:"description"`
			} `json:"options"`
		} `json:"questions"`
	}
	if json.Unmarshal(message.Params, &params) != nil || params.ThreadID == "" || len(params.Questions) == 0 || message.ID == nil {
		return
	}
	pending := &codexPendingInteraction{
		threadID: params.ThreadID, turnID: params.TurnID, kind: codexQuestion,
		method: message.Method, requestID: *message.ID,
	}
	questions := make([]protocol.QuestionInfo, 0, len(params.Questions))
	for _, question := range params.Questions {
		info := protocol.QuestionInfo{
			ID: question.ID, Header: question.Header, Question: question.Question,
			Custom: question.IsOther || len(question.Options) == 0, Secret: question.IsSecret,
		}
		for _, option := range question.Options {
			info.Options = append(info.Options, protocol.QuestionOption{Label: option.Label, Description: option.Description})
		}
		pending.questions = append(pending.questions, codexPendingQuestion{id: question.ID, info: info})
		pending.hasSecret = pending.hasSecret || question.IsSecret
		questions = append(questions, info)
	}
	release, open := c.beginLifecycle(params.ThreadID)
	if !open {
		return
	}
	defer release()
	if !c.addPending(pending) {
		return
	}
	event := protocol.DaemonEvent{
		Type: "question_request", SessionID: params.ThreadID, RequestID: pending.publicID,
		Questions: questions, CallID: params.ItemID, AutoResolutionMs: params.AutoResolutionMs,
	}
	event.RiskLevel, event.RiskIncomplete, event.RiskReasons = codexAttentionRisk(codexQuestion)
	c.publishPendingTransition(params.ThreadID, protocol.StatusWaitingQuestion, event)
}

func (c *codexInteractions) addPending(pending *codexPendingInteraction) bool {
	pending.nativeKey = c.nativeKey(pending.threadID, pending.requestID)
	pending.publicID = c.publicID(pending.nativeKey)
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return false
	}
	if _, resolved := c.resolvedNative[pending.nativeKey]; resolved {
		c.mu.Unlock()
		return false
	}
	if _, exists := c.pendingByNative[pending.nativeKey]; exists {
		c.mu.Unlock()
		return false
	}
	c.pendingByNative[pending.nativeKey] = pending
	c.pendingByPublic[pending.threadID+"\x00"+pending.publicID] = pending
	c.lifecycleRevision[pending.threadID]++
	interrupted := c.stoppedLocked(pending)
	c.mu.Unlock()
	if interrupted {
		// Requests already in flight can arrive after Stop. Do not reopen a
		// question for that exact turn, or affect a subsequent turn.
		if err := c.cancelPending(pending, false); err != nil {
			slog.Warn("Codex late interaction cancellation write failed", "thread", pending.threadID)
		}
		return false
	}
	return true
}

// CancelTurn releases native approval waits before turn/interrupt. Lifecycle
// sequencing prevents a simultaneous UI answer from responding twice.
func (c *codexInteractions) CancelTurn(threadID, turnID string) error {
	release, open := c.beginLifecycle(threadID)
	if !open {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	defer release()
	c.mu.Lock()
	c.interruptedTurns[interruptedCodexTurn{threadID, turnID}] = true
	var pending []*codexPendingInteraction
	for _, request := range c.pendingByNative {
		if request.threadID == threadID && request.turnID == turnID {
			pending = append(pending, request)
		}
	}
	c.mu.Unlock()
	var errs []error
	for _, request := range pending {
		if err := c.cancelPending(request, true); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Caller holds the thread lifecycle sequencer. A failed write restores the
// pending request so another Stop can retry; no permission is ever granted.
func (c *codexInteractions) cancelPending(pending *codexPendingInteraction, published bool) error {
	var result any
	var rpcErr *codexapp.RPCError
	event := protocol.DaemonEvent{SessionID: pending.threadID, RequestID: pending.publicID, Reason: protocol.TurnReasonUserRequested}
	stampTurnIdentity(&event, pending.threadID, pending.turnID, "")
	switch pending.kind {
	case codexMcpElicitation:
		result = map[string]any{"action": "cancel"}
		event.Type, event.Action = "mcp_elicitation_resolved", "cancel"
	case codexApprovalCommand, codexApprovalFile, codexApprovalPermissions:
		action := "cancel"
		if _, ok := pending.available["cancel"]; !ok {
			action = "reject"
		}
		response, _, err := codexApprovalResponse(pending, action)
		if err != nil {
			rpcErr = &codexapp.RPCError{Code: -32800, Message: "Turn interrupted by user"}
		} else {
			result = response
		}
		event.Type, event.Action, event.Rejected = "approval_resolved", action, true
	default:
		rpcErr = &codexapp.RPCError{Code: -32800, Message: "Turn interrupted by user"}
		event.Type, event.Rejected = "question_resolved", true
	}
	c.mu.Lock()
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	if err := c.client.Respond(pending.requestID, result, rpcErr); err != nil {
		c.restoreAfterWriteFailure(pending)
		return fmt.Errorf("cancel Codex interaction: %w", err)
	}
	c.blockComputerUseRecovery(pending)
	if published {
		c.publishResolution(pending, event)
	} else {
		// No waiting card/state was published for this late request. In
		// particular, do not resurrect running after native completion.
		c.mu.Lock()
		c.decrementResolvingLocked(pending.threadID)
		c.mu.Unlock()
	}
	return nil
}

func (c *codexInteractions) ResolveApproval(ctx context.Context, threadID, publicID, action string) error {
	releaseDrive := func() {}
	if c.sm != nil {
		var err error
		ctx, releaseDrive, err = c.sm.acquireObserverDrive(ctx, threadID)
		if err != nil {
			return err
		}
	}
	defer releaseDrive()
	release, open := c.beginLifecycle(threadID)
	if !open {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	defer release()
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return fmt.Errorf("Codex interaction broker is closed")
	}
	pending, ok := c.pendingByPublic[threadID+"\x00"+publicID]
	if c.stoppedLocked(pending) || c.unverifiedLocked(pending) {
		c.mu.Unlock()
		return fmt.Errorf("Codex request is no longer verified for this turn")
	}
	if !ok || !isCodexApprovalKind(pending.kind) {
		_, resolved := c.resolvedPublic[threadID+"\x00"+publicID]
		c.mu.Unlock()
		if resolved {
			return &ResolvedElsewhereError{RequestID: publicID}
		}
		return fmt.Errorf("Codex approval request is not pending")
	}
	result, approved, err := codexApprovalResponse(pending, action)
	if err != nil {
		c.mu.Unlock()
		return err
	}
	if err := c.sm.enforceTrustedApprovalAction("codex", pending.securityContext, action); err != nil {
		c.mu.Unlock()
		return err
	}
	if PilotEnabled() && !pilotDecisionMatches(ctx, pending, action, c.decisionTurns[threadID]) {
		c.mu.Unlock()
		return ErrPilotDenied
	}
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	// Host inspection must not acquire the coordinator lock under c.mu.
	// Validate after admission, immediately before native consumption.
	if PilotEnabled() && !c.pilotDecisionLive(ctx, pending, action) {
		c.restoreAfterWriteFailure(pending)
		return ErrPilotDenied
	}
	if err := c.client.Respond(pending.requestID, result, nil); err != nil {
		c.restoreAfterWriteFailure(pending)
		return err
	}
	if c.closed.Load() {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	c.publishResolution(pending, protocol.DaemonEvent{
		Type: "approval_resolved", SessionID: threadID, RequestID: publicID,
		Action: action, Approved: approved,
	})
	return nil
}

func (c *codexInteractions) KnowsApproval(threadID, publicID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := threadID + "\x00" + publicID
	if pending := c.pendingByPublic[key]; pending != nil {
		return isCodexApprovalKind(pending.kind)
	}
	resolvedKind, resolved := c.resolvedPublic[key]
	return resolved && isCodexApprovalKind(resolvedKind)
}

func isCodexApprovalKind(kind string) bool {
	return kind == codexApprovalCommand || kind == codexApprovalFile || kind == codexApprovalPermissions
}

func (c *codexInteractions) KnowsQuestion(threadID, publicID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := threadID + "\x00" + publicID
	if pending := c.pendingByPublic[key]; pending != nil {
		return pending.kind == codexQuestion
	}
	resolvedKind, resolved := c.resolvedPublic[key]
	return resolved && resolvedKind == codexQuestion
}

func (c *codexInteractions) KnowsMcpElicitation(threadID, publicID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := threadID + "\x00" + publicID
	if pending := c.pendingByPublic[key]; pending != nil {
		return pending.kind == codexMcpElicitation
	}
	resolvedKind, resolved := c.resolvedPublic[key]
	return resolved && resolvedKind == codexMcpElicitation
}

func (c *codexInteractions) ResolveMcpElicitation(ctx context.Context, threadID, publicID, action string, content json.RawMessage) error {
	return c.resolveMcpElicitation(ctx, threadID, publicID, action, content, "")
}

func (c *codexInteractions) resolveMcpElicitation(ctx context.Context, threadID, publicID, action string, content json.RawMessage, attemptID string) error {
	releaseDrive := func() {}
	if c.sm != nil {
		var err error
		ctx, releaseDrive, err = c.sm.acquireObserverDrive(ctx, threadID)
		if err != nil {
			return err
		}
	}
	defer releaseDrive()
	release, open := c.beginLifecycle(threadID)
	if !open {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	defer release()
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return fmt.Errorf("Codex interaction broker is closed")
	}
	pending, ok := c.pendingByPublic[threadID+"\x00"+publicID]
	if c.stoppedLocked(pending) || c.unverifiedLocked(pending) {
		c.mu.Unlock()
		return fmt.Errorf("Codex request is no longer verified for this turn")
	}
	if !ok || pending.kind != codexMcpElicitation {
		_, resolved := c.resolvedPublic[threadID+"\x00"+publicID]
		c.mu.Unlock()
		if resolved {
			return &ResolvedElsewhereError{RequestID: publicID}
		}
		return fmt.Errorf("Codex MCP elicitation is not pending")
	}
	sessionGrant := action == "accept_session"
	if sessionGrant && pending.allowSession {
		action = "accept"
	}
	if action != "accept" && action != "decline" && action != "cancel" {
		c.mu.Unlock()
		return fmt.Errorf("invalid MCP elicitation action %q", action)
	}
	if action == "accept" && pending.elicitationMode == "form" {
		if err := validateMcpFormContent(pending.elicitationSchema, content); err != nil {
			c.mu.Unlock()
			return err
		}
	} else if len(content) > 0 && strings.TrimSpace(string(content)) != "null" {
		c.mu.Unlock()
		return fmt.Errorf("MCP elicitation content is only valid for accepted forms")
	}
	result := map[string]any{"action": action}
	if sessionGrant {
		result["_meta"] = map[string]string{"persist": "session"}
	}
	if action == "accept" && pending.elicitationMode == "form" {
		result["content"] = json.RawMessage(content)
	}
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	if err := c.client.Respond(pending.requestID, result, nil); err != nil {
		c.restoreAfterWriteFailure(pending)
		return err
	}
	if c.closed.Load() {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	if action != "accept" {
		c.blockComputerUseRecovery(pending)
	}
	// Form values may contain credentials or private data. Persist only the
	// resolution action, never the submitted content.
	c.publishResolution(pending, protocol.DaemonEvent{
		Type: "mcp_elicitation_resolved", SessionID: threadID, RequestID: publicID,
		InteractionAttemptID: attemptID, ElicitationSession: sessionGrant,
		Action: action, Redacted: action == "accept" && pending.elicitationMode == "form",
	})
	return nil
}

func (c *codexInteractions) HasPending(threadID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hasPendingOrResolvingLocked(threadID)
}

// DeferStatusIfPending keeps interaction waiting states authoritative while
// retaining the newest native lifecycle status for final reconciliation.
func (c *codexInteractions) PublishProjectedStatus(event protocol.DaemonEvent, prepare func() []protocol.DaemonEvent) {
	release, open := c.beginLifecycle(event.SessionID)
	if !open {
		return
	}
	defer release()
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
	c.lifecycleRevision[event.SessionID]++
	if c.hasPendingOrResolvingLocked(event.SessionID) {
		c.deferredStatus[event.SessionID] = codexDeferredStatus{status: event.Status, revision: c.lifecycleRevision[event.SessionID]}
		c.mu.Unlock()
		return
	}
	publishedEvents := prepare()
	c.mu.Unlock()
	for _, published := range publishedEvents {
		if !c.publishEvent(published) {
			return
		}
	}
}

func (c *codexInteractions) ResolveQuestion(ctx context.Context, threadID, publicID string, answers [][]string) error {
	releaseDrive := func() {}
	if c.sm != nil {
		var err error
		ctx, releaseDrive, err = c.sm.acquireObserverDrive(ctx, threadID)
		if err != nil {
			return err
		}
	}
	defer releaseDrive()
	release, open := c.beginLifecycle(threadID)
	if !open {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	defer release()
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return fmt.Errorf("Codex interaction broker is closed")
	}
	pending, ok := c.pendingByPublic[threadID+"\x00"+publicID]
	if c.stoppedLocked(pending) || c.unverifiedLocked(pending) {
		c.mu.Unlock()
		return fmt.Errorf("Codex request is no longer verified for this turn")
	}
	if !ok || pending.kind != codexQuestion {
		_, resolved := c.resolvedPublic[threadID+"\x00"+publicID]
		c.mu.Unlock()
		if resolved {
			return &ResolvedElsewhereError{RequestID: publicID}
		}
		return fmt.Errorf("Codex question request is not pending")
	}
	questions := make([]protocol.QuestionInfo, 0, len(pending.questions))
	for _, question := range pending.questions {
		questions = append(questions, question.info)
	}
	if err := protocol.ValidateQuestionAnswers(questions, answers); err != nil {
		c.mu.Unlock()
		return err
	}
	nativeAnswers := make(map[string]any, len(answers))
	for index, values := range answers {
		nativeAnswers[pending.questions[index].id] = map[string]any{"answers": append([]string(nil), values...)}
	}
	result := map[string]any{"answers": nativeAnswers}
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	if err := c.client.Respond(pending.requestID, result, nil); err != nil {
		c.restoreAfterWriteFailure(pending)
		return err
	}
	if c.closed.Load() {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	event := protocol.DaemonEvent{Type: "question_resolved", SessionID: threadID, RequestID: publicID}
	if pending.hasSecret {
		event.Redacted = true
	} else {
		event.Answers = answers
	}
	c.publishResolution(pending, event)
	return nil
}

func (c *codexInteractions) RejectQuestion(ctx context.Context, threadID, publicID string) error {
	releaseDrive := func() {}
	if c.sm != nil {
		var err error
		ctx, releaseDrive, err = c.sm.acquireObserverDrive(ctx, threadID)
		if err != nil {
			return err
		}
	}
	defer releaseDrive()
	release, open := c.beginLifecycle(threadID)
	if !open {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	defer release()
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return fmt.Errorf("Codex interaction broker is closed")
	}
	pending, ok := c.pendingByPublic[threadID+"\x00"+publicID]
	if c.stoppedLocked(pending) || c.unverifiedLocked(pending) {
		c.mu.Unlock()
		return fmt.Errorf("Codex request is no longer verified for this turn")
	}
	if !ok || pending.kind != codexQuestion {
		_, resolved := c.resolvedPublic[threadID+"\x00"+publicID]
		c.mu.Unlock()
		if resolved {
			return &ResolvedElsewhereError{RequestID: publicID}
		}
		return fmt.Errorf("Codex question request is not pending")
	}
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	rpcErr := &codexapp.RPCError{Code: -32800, Message: "request canceled"}
	if err := c.client.Respond(pending.requestID, nil, rpcErr); err != nil {
		c.restoreAfterWriteFailure(pending)
		return err
	}
	if c.closed.Load() {
		return fmt.Errorf("Codex interaction broker is closed")
	}
	c.publishResolution(pending, protocol.DaemonEvent{
		Type: "question_resolved", SessionID: threadID, RequestID: publicID, Rejected: true,
	})
	return nil
}

func (c *codexInteractions) handleResolved(raw json.RawMessage) {
	var params struct {
		ThreadID  string             `json:"threadId"`
		RequestID codexapp.RequestID `json:"requestId"`
	}
	if json.Unmarshal(raw, &params) != nil || params.ThreadID == "" {
		return
	}
	release, open := c.beginLifecycle(params.ThreadID)
	if !open {
		return
	}
	defer release()
	nativeKey := c.nativeKey(params.ThreadID, params.RequestID)
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
	if _, local := c.resolvedNative[nativeKey]; local {
		c.mu.Unlock()
		return
	}
	pending := c.pendingByNative[nativeKey]
	if pending == nil {
		c.resolvedNative[nativeKey] = struct{}{}
		c.mu.Unlock()
		return
	}
	c.markResolvingLocked(pending)
	c.mu.Unlock()
	c.blockComputerUseRecovery(pending)
	typeName := "approval_resolved"
	if pending.kind == codexQuestion {
		typeName = "question_resolved"
	} else if pending.kind == codexMcpElicitation {
		typeName = "mcp_elicitation_resolved"
	}
	c.publishResolution(pending, protocol.DaemonEvent{
		Type: typeName, SessionID: pending.threadID, RequestID: pending.publicID,
		Reason: protocol.InteractionResolvedElsewhere,
	})
}

func (c *codexInteractions) markResolvingLocked(pending *codexPendingInteraction) {
	c.removePendingLocked(pending)
	c.resolvedNative[pending.nativeKey] = struct{}{}
	c.resolvedPublic[pending.threadID+"\x00"+pending.publicID] = pending.kind
	c.resolvingByThread[pending.threadID]++
}

func (c *codexInteractions) removePendingLocked(pending *codexPendingInteraction) {
	delete(c.pendingByNative, pending.nativeKey)
	delete(c.pendingByPublic, pending.threadID+"\x00"+pending.publicID)
}

func (c *codexInteractions) restoreAfterWriteFailure(pending *codexPendingInteraction) {
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
	delete(c.resolvedNative, pending.nativeKey)
	delete(c.resolvedPublic, pending.threadID+"\x00"+pending.publicID)
	c.pendingByNative[pending.nativeKey] = pending
	c.pendingByPublic[pending.threadID+"\x00"+pending.publicID] = pending
	c.decrementResolvingLocked(pending.threadID)
	c.mu.Unlock()
}

func (c *codexInteractions) publishResolution(pending *codexPendingInteraction, event protocol.DaemonEvent) {
	threadID := pending.threadID
	stampTurnIdentity(&event, threadID, pending.turnID, "")
	event.SourceEventID = strings.TrimSuffix(event.Type, "_resolved") + "_request:" + pending.publicID
	c.publishEvent(event)
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
	c.decrementResolvingLocked(threadID)
	// A late receipt belongs to its original request only. Never synthesize
	// "running" for an already finished or superseded turn.
	if c.supersededLocked(pending) || (c.unverifiedLocked(pending) && c.deferredStatus[threadID].status == "") {
		c.mu.Unlock()
		return
	}
	final := !c.hasPendingOrResolvingLocked(threadID)
	candidate := c.deferredStatus[threadID]
	if candidate.status == "" {
		candidate = codexDeferredStatus{status: protocol.StatusRunning, revision: c.lifecycleRevision[threadID]}
	}
	if final {
		delete(c.deferredStatus, threadID)
	} else {
		// Later is personal presentation state. The native request still
		// blocks this turn. Never infer completion from a peer resolving.
		candidate.status = c.remainingWaitLocked(threadID)
	}
	c.mu.Unlock()
	if !final {
		c.sm.mu.Lock()
		ps := c.sm.sessions[threadID]
		unchanged := ps != nil && ps.Status == candidate.status
		c.sm.mu.Unlock()
		if unchanged {
			return
		}
	}
	if candidate.status != "" && c.setWaiting(threadID, candidate.status) {
		c.publishEvent(c.statusEvent(threadID, candidate.status))
	}
}

// Calls are serialized per thread by the lifecycle sequencer. A question
// takes priority over an approval regardless of arrival order.
func (c *codexInteractions) remainingWaitLocked(threadID string) string {
	status := ""
	for _, p := range c.pendingByPublic {
		if p.threadID != threadID || c.supersededLocked(p) || c.unverifiedLocked(p) || c.stoppedLocked(p) {
			continue
		}
		if !isCodexApprovalKind(p.kind) {
			return protocol.StatusWaitingQuestion
		}
		status = protocol.StatusWaitingApproval
	}
	return status
}

func (c *codexInteractions) publishPendingTransition(threadID, status string, event protocol.DaemonEvent) {
	c.mu.Lock()
	pending := c.pendingByPublic[threadID+"\x00"+event.RequestID]
	if pending != nil {
		stampTurnIdentity(&event, threadID, pending.turnID, "")
		event.EventID = event.Type + ":" + event.RequestID
	}
	unverified := c.unverifiedLocked(pending)
	if wait := c.remainingWaitLocked(threadID); wait != "" {
		status = wait
	}
	c.mu.Unlock()
	if unverified {
		// Keep the original request available for a late resolution, but
		// don't replace the current turn's status with a stale wait.
		c.publishEvent(event)
		return
	}
	if !c.setWaiting(threadID, status) || !c.publishEvent(event) {
		return
	}
	c.publishEvent(c.statusEvent(threadID, status))
}

func (c *codexInteractions) beginLifecycle(threadID string) (func(), bool) {
	if c.closed.Load() {
		return nil, false
	}
	c.sequencerMu.Lock()
	sequencer := c.sequencers[threadID]
	if sequencer == nil {
		sequencer = newCodexThreadSequencer()
		c.sequencers[threadID] = sequencer
	}
	c.sequencerMu.Unlock()
	sequencer.mu.Lock()
	ticket := sequencer.next
	sequencer.next++
	for ticket != sequencer.serving && !c.closed.Load() {
		sequencer.cond.Wait()
	}
	if c.closed.Load() {
		sequencer.mu.Unlock()
		return nil, false
	}
	sequencer.mu.Unlock()
	return func() {
		sequencer.mu.Lock()
		sequencer.serving++
		sequencer.cond.Broadcast()
		sequencer.mu.Unlock()
	}, true
}

func (c *codexInteractions) Close() {
	c.closeOnce.Do(func() {
		c.publicationGate.Lock()
		c.mu.Lock()
		c.closed.Store(true)
		c.mu.Unlock()
		close(c.done)
		c.publicationGate.Unlock()
		c.sequencerMu.Lock()
		sequencers := make([]*codexThreadSequencer, 0, len(c.sequencers))
		for _, sequencer := range c.sequencers {
			sequencers = append(sequencers, sequencer)
		}
		c.sequencerMu.Unlock()
		for _, sequencer := range sequencers {
			sequencer.mu.Lock()
			sequencer.cond.Broadcast()
			sequencer.mu.Unlock()
		}
	})
}

func (c *codexInteractions) publishEvent(event protocol.DaemonEvent) bool {
	if c.closed.Load() {
		return false
	}
	if c.beforeLifecycleEmit != nil {
		c.beforeLifecycleEmit(event)
	}
	for {
		c.publicationGate.Lock()
		if c.closed.Load() {
			c.publicationGate.Unlock()
			return false
		}
		select {
		case c.sm.outputCh <- event:
			c.publicationGate.Unlock()
			return true
		default:
			c.publicationGate.Unlock()
		}
		if c.afterSendBlocked != nil {
			c.afterSendBlocked()
		}
		timer := time.NewTimer(time.Millisecond)
		select {
		case <-c.done:
			timer.Stop()
			return false
		case <-timer.C:
		}
	}
}

func (c *codexInteractions) hasPendingOrResolvingLocked(threadID string) bool {
	if c.resolvingByThread[threadID] > 0 {
		return true
	}
	for _, pending := range c.pendingByNative {
		// A terminal may arrive just before serverRequest/resolved. Keep
		// that turn's deferred native status, never defer its successor.
		if pending.threadID == threadID && !c.supersededLocked(pending) {
			return true
		}
	}
	return false
}

func (c *codexInteractions) decrementResolvingLocked(threadID string) {
	if c.resolvingByThread[threadID] <= 1 {
		delete(c.resolvingByThread, threadID)
		return
	}
	c.resolvingByThread[threadID]--
}

func (c *codexInteractions) setWaiting(threadID, status string) bool {
	if !c.sm.canSyncLocal(threadID, status) {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed.Load() {
		return false
	}
	now := time.Now()
	c.sm.mu.Lock()
	ps := c.sm.sessions[threadID]
	if ps == nil {
		ps = &ProcessState{
			SessionID: threadID, Agent: adapter.AgentCodex, Source: "terminal",
			StartedAt: now, ControlMode: protocol.ControlManaged,
		}
		c.sm.sessions[threadID] = ps
	}
	ps.Status = status
	ps.LastActivityAt = now
	c.sm.mu.Unlock()
	return true
}

func (c *codexInteractions) statusEvent(threadID, status string) protocol.DaemonEvent {
	return protocol.DaemonEvent{
		Type: "session_status", SessionID: threadID, Status: status,
		LastActivityAt: time.Now().UTC().Format(time.RFC3339),
	}
}

func (c *codexInteractions) nativeKey(threadID string, requestID codexapp.RequestID) string {
	return fmt.Sprintf("%d\x00%s\x00%s", c.generation, threadID, requestID.Key())
}

func (c *codexInteractions) publicID(nativeKey string) string {
	hash := sha256.Sum256([]byte(c.instance + "\x00" + nativeKey))
	return fmt.Sprintf("codex:%d:%s", c.generation, hex.EncodeToString(hash[:12]))
}

func approvalDecisions(kind string, raw []json.RawMessage) []string {
	if kind == codexApprovalPermissions {
		return []string{"accept", "acceptForSession", "decline"}
	}
	if len(raw) == 0 {
		return []string{"accept", "acceptForSession", "decline", "cancel"}
	}
	decisions := make([]string, 0, len(raw))
	for _, item := range raw {
		var value string
		if json.Unmarshal(item, &value) == nil && value != "" {
			decisions = append(decisions, value)
		}
	}
	return decisions
}

func codexApprovalActions(decisions []string) []string {
	actions := make([]string, 0, len(decisions))
	for _, decision := range decisions {
		switch decision {
		case "accept":
			actions = append(actions, "once")
		case "acceptForSession":
			actions = append(actions, "always")
		case "decline":
			actions = append(actions, "reject")
		case "cancel":
			actions = append(actions, "cancel")
		}
	}
	return actions
}

func codexApprovalResponse(pending *codexPendingInteraction, action string) (map[string]any, bool, error) {
	decision := ""
	switch action {
	case "once":
		decision = "accept"
	case "always":
		decision = "acceptForSession"
	case "reject":
		decision = "decline"
	case "cancel":
		decision = "cancel"
	default:
		return nil, false, fmt.Errorf("invalid Codex approval action %q", action)
	}
	if _, ok := pending.available[decision]; !ok {
		return nil, false, fmt.Errorf("Codex approval decision %q is unavailable", decision)
	}
	if pending.kind != codexApprovalPermissions {
		return map[string]any{"decision": decision}, decision == "accept" || decision == "acceptForSession", nil
	}
	permissions := any(map[string]any{})
	if decision == "accept" || decision == "acceptForSession" {
		if len(pending.permissions) > 0 && strings.TrimSpace(string(pending.permissions)) != "null" {
			permissions = json.RawMessage(pending.permissions)
		}
	}
	scope := "turn"
	if decision == "acceptForSession" {
		scope = "session"
	}
	return map[string]any{"permissions": permissions, "scope": scope}, decision != "decline", nil
}

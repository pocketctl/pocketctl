package protocol

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	InputReceiptCapability        = "input_receipt_v2"
	TargetedInterruptCapability   = "targeted_interrupt_v1"
	ControlManaged                = "managed"
	ControlUnmanagedActive        = "unmanaged_active"
	ControlLegacyReadOnly         = "legacy_read_only"
	InteractionResolvedElsewhere  = "resolved_elsewhere"
	RiskReasonExecutesCommand     = "executes_command"
	RiskReasonChangesFiles        = "changes_files"
	RiskReasonRequestsPermissions = "requests_permissions"
	RiskReasonRequiresUserInput   = "requires_user_input"
	TeamCollaborationProtocolV1   = 1
	CapabilityTeamDispatchV1      = "team_collaboration_dispatch_v1"
	CapabilityTeamContextV1       = "team_collaboration_context_v1"
	CapabilityTeamReconcileV1     = "team_collaboration_reconcile_v1"
	CapabilityTeamDSHV1           = "team_collaboration_dsh_v1"
)

// Turn lifecycle vocabulary (plan §3.2/§3.4/§4). All values are optional wire
// metadata; older clients ignore them.
const (
	// EventTypeTurnStatus is the control event emitted on every observed turn
	// state change. At most one event per (turn_id, state).
	EventTypeTurnStatus = "turn_status"

	TurnStateRunning            = "running"
	TurnStateInterruptRequested = "interrupt_requested"
	TurnStateCompleted          = "completed"
	TurnStateInterrupted        = "interrupted"
	TurnStateFailed             = "failed"
	TurnStateAbandoned          = "abandoned"

	TurnOriginNative           = "native"
	TurnOriginRequest          = "request"
	TurnOriginSourceMessage    = "source_message"
	TurnOriginLegacyUnassigned = "legacy_unassigned"

	TurnConfidenceNative   = "native"
	TurnConfidenceDerived  = "derived"
	TurnConfidenceInferred = "inferred"

	ContinuationReasonAfterInterrupt = "after_interrupt"

	// InputMode values for UserMessageInput-style command objects.
	InputModeAuto    = "auto"
	InputModeNewTurn = "new_turn"
	InputModeSteer   = "steer"

	// ActorScope / FlowScope / ContentClass classification axes (plan §1/§4).
	// Orthogonal to the existing agent hierarchy fields.
	ActorScopeRoot          = "root"
	ActorScopeSubagent      = "subagent"
	ActorScopeUnknown       = "unknown"
	FlowScopeMain           = "main"
	FlowScopeAuxiliary      = "auxiliary"
	FlowScopeUnClassified   = "unclassified"
	ContentClassDialogue    = "dialogue"
	ContentClassExecution   = "execution"
	ContentClassInteraction = "interaction"
	ContentClassLifecycle   = "lifecycle"
	ContentClassTelemetry   = "telemetry"
	ContentClassUnknown     = "unknown"

	ClassifierVersionV1 = "v1"

	// Terminal turn reasons (plan §3.3).
	TurnReasonUserRequested                  = "user_requested"
	TurnReasonProcessCrash                   = "process_crash"
	TurnReasonSessionExitWithoutTurnTerminal = "session_exit_without_turn_terminal"
	TurnReasonActivityTimeout                = "activity_timeout"
	TurnReasonInputDispatchFailed            = "input_dispatch_failed"
	TurnReasonParentTurnInterrupted          = "parent_turn_interrupted"

	// Typed nack reason for input arriving while a turn is interrupt_pending.
	ReasonTurnInterruptPending = "turn_interrupt_pending"
	// Typed nack reason for backends that cannot accept another input while the
	// current native turn is still generating.
	ReasonSessionBusy             = "session_busy"
	ReasonSkillMentionUnavailable = "skill_mention_unavailable"
	// SessionHistoryToolName is shared by the stdio MCP server and Codex
	// app-server dynamic-tool adapter.
	SessionHistoryToolName = "pocketctl_read_session_history"
)

// MemoryContextHint narrows an authenticated Context request; it never grants scope access.
type MemoryContextHint struct {
	SceneID     string `json:"scene_id,omitempty"`
	TaskID      string `json:"task_id,omitempty"`
	Destination string `json:"destination,omitempty"`
	FactAt      string `json:"fact_at,omitempty"`
	KnownAt     string `json:"known_at,omitempty"`
}

// Client → Daemon commands
const PilotReviewDelivery = "pilot_review_delivery_v2"
const PilotReviewChallenge = "pilot_review_challenge_v2"
const PilotReviewPermit = "pilot_review_permit_v2"
const PilotHostCheck = "pilot_host_check_v1"

type ClientMessage struct {
	PilotAuthorize   func(context.Context, string, string) string `json:"-"`
	PilotConnection  string                                       `json:"-"`
	PilotDisconnect  <-chan struct{}                              `json:"-"`
	PilotProbe       string                                       `json:"pilot_probe,omitempty"`
	PilotMAC         string                                       `json:"pilot_mac,omitempty"`
	RequestTurnID    string                                       `json:"request_turn_id,omitempty"`
	RequestEventKey  string                                       `json:"request_event_key,omitempty"`
	PilotTicket      string                                       `json:"pilot_ticket,omitempty"`
	ComputerUseRetry *ComputerUseRetry                            `json:"computer_use_retry,omitempty"`

	UpdateChallenge string    `json:"update_challenge,omitempty"`
	UpdateSource    string    `json:"source_version,omitempty"`
	UpdateTarget    string    `json:"target_version,omitempty"`
	ReplyUpdate     func(any) `json:"-"`
	// ReplyAdoption writes only to the negotiated connection that issued this request.
	ReplyAdoption     func(DaemonEvent)           `json:"-"`
	AdoptionRequestID string                      `json:"adoption_request_id,omitempty"`
	OperationID       string                      `json:"operation_id,omitempty"`
	WaitMS            int64                       `json:"wait_ms,omitempty"`
	Unarchive         bool                        `json:"unarchive,omitempty"`
	TerminalSubmit    bool                        `json:"terminal_submit,omitempty"`
	QueueSteer        bool                        `json:"queue_steer,omitempty"`
	InterruptVersion  int                         `json:"interrupt_version,omitempty"`
	ExpectedTurnID    string                      `json:"expected_turn_id,omitempty"`
	QueueTurnID       string                      `json:"queue_turn_id,omitempty"`
	QueueDispatch     bool                        `json:"queue_dispatch,omitempty"`
	MemoryContextHint *MemoryContextHint          `json:"memory_context_hint,omitempty"`
	RetryOfTurnID     string                      `json:"retry_of_turn_id,omitempty"`
	ForkFrom          string                      `json:"fork_from,omitempty"`
	CommandReceiptID  string                      `json:"command_receipt_id,omitempty"`
	InvocationID      string                      `json:"invocation_id,omitempty"`
	Path              string                      `json:"path,omitempty"`
	Query             string                      `json:"query,omitempty"`
	Cursor            string                      `json:"cursor,omitempty"`
	Limit             int                         `json:"limit,omitempty"`
	Fallback          bool                        `json:"fallback,omitempty"`
	Type              string                      `json:"type"`
	Status            string                      `json:"status,omitempty"`
	SessionID         string                      `json:"session_id,omitempty"`
	Content           string                      `json:"content,omitempty"`
	Agent             string                      `json:"agent,omitempty"`
	Cwd               string                      `json:"cwd,omitempty"`
	Prompt            string                      `json:"prompt,omitempty"`
	RequestID         string                      `json:"request_id,omitempty"`
	MsgID             string                      `json:"msg_id,omitempty"`
	QuotaGrant        *QuotaGrant                 `json:"quota_grant,omitempty"`
	Collaboration     *CollaborationAuthorization `json:"collaboration,omitempty"`
	TeamContext       *CollaborationContext       `json:"team_context,omitempty"`
	Approved          bool                        `json:"approved,omitempty"`
	// Action upgrades OpenCode permission replies to once/always/reject. Empty
	// keeps the legacy Approved boolean contract for older clients.
	Action string `json:"action,omitempty"`
	// Answers is ordered exactly like an OpenCode question request's questions.
	Answers [][]string `json:"answers,omitempty"`
	// ElicitationAction and ElicitationContent answer a Codex MCP elicitation.
	// Content remains opaque JSON on the wire and is never copied into a
	// durable daemon event after the native app-server accepts it.
	InteractionAttemptID string          `json:"interaction_attempt_id,omitempty"`
	ElicitationAction    string          `json:"elicitation_action,omitempty"`
	ElicitationContent   json.RawMessage `json:"elicitation_content,omitempty"`
	// Phase 1 memory MCP grant broker (daemon<->relay control plane).
	Grant                string   `json:"grant,omitempty"`
	ExpiresIn            int      `json:"expires_in,omitempty"`
	TokenType            string   `json:"token_type,omitempty"`
	InstallationID       string   `json:"installation_id,omitempty"`
	ProviderPublicOrigin string   `json:"provider_public_origin,omitempty"`
	GrantServices        []string `json:"services,omitempty"`
	GrantErrorCode       string   `json:"code,omitempty"`
	// AgentName is an OpenCode session profile name, distinct from Agent (the
	// CLI type: claude-code/codex/opencode).
	AgentName string `json:"agent_name,omitempty"`
	// Choice carries the selected option index (e.g. "1") for an
	// interactive_response — the user's answer to a PTY selection prompt
	// surfaced as an interactive_prompt card.
	Choice     string            `json:"choice,omitempty"`
	Permission *PermissionConfig `json:"permission,omitempty"`
	// Model for session_create: opus/sonnet/haiku alias (or concrete model name).
	// Empty = follow the host's ~/.claude/settings.json default.
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
	// Worktree enables git worktree isolation for session_create: the session
	// runs inside a fresh worktree at <cwd>/.pocketctl/wt-<sid> instead of cwd.
	Worktree bool `json:"worktree,omitempty"`
	// AutoCreateDir creates cwd with os.MkdirAll when it doesn't exist.
	AutoCreateDir bool `json:"auto_create_dir,omitempty"`
	// Force overrides a cwd_in_use warning — create the session even though the
	// cwd already has other active sessions. (Scheme A: informed consent.)
	Force bool `json:"force,omitempty"`
	// CodexHomeID selects one daemon-configured Codex account/runtime. It is an
	// opaque allowlisted identity, never a client-supplied filesystem path.
	CodexHomeID    string `json:"codex_home_id,omitempty"`
	QuotaScopeID   string `json:"quota_scope_id,omitempty"`
	CardRef        string `json:"card_ref,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
	ResetType      string `json:"reset_type,omitempty"`
	// Read-only cross-host session history response fields. Identity and
	// authorization are resolved by Relay from the authenticated daemon.
	SourceSessionID        string                  `json:"source_session_id,omitempty"`
	TargetSessionID        string                  `json:"target_session_id,omitempty"`
	SessionHistoryMessages []SessionHistoryMessage `json:"messages,omitempty"`
	HasMore                bool                    `json:"has_more,omitempty"`
	NextCursor             string                  `json:"next_cursor,omitempty"`
	LargeSession           bool                    `json:"large_session,omitempty"`
	SnapshotThroughEventID string                  `json:"snapshot_through_event_id,omitempty"`
	SyncedThroughAt        string                  `json:"synced_through_at,omitempty"`
	PossiblyIncomplete     bool                    `json:"possibly_incomplete,omitempty"`
	UntrustedContent       bool                    `json:"untrusted_content,omitempty"`
}

type SessionHistoryReadRequest struct {
	Type            string `json:"type"`
	RequestID       string `json:"request_id"`
	SourceSessionID string `json:"source_session_id"`
	TargetSessionID string `json:"target_session_id"`
	Cursor          string `json:"cursor,omitempty"`
}

type SessionHistoryMessage struct {
	EventID    string `json:"event_id"`
	CreatedAt  string `json:"created_at,omitempty"`
	Role       string `json:"role"`
	Kind       string `json:"kind,omitempty"`
	Content    string `json:"content,omitempty"`
	Tool       string `json:"tool,omitempty"`
	CallID     string `json:"call_id,omitempty"`
	ChunkIndex *int   `json:"chunk_index,omitempty"`
	ChunkCount *int   `json:"chunk_count,omitempty"`
}

type SessionHistoryReadResult struct {
	Type                   string                  `json:"type"`
	SourceSessionID        string                  `json:"source_session_id"`
	TargetSessionID        string                  `json:"target_session_id"`
	Messages               []SessionHistoryMessage `json:"messages"`
	HasMore                bool                    `json:"has_more"`
	NextCursor             string                  `json:"next_cursor,omitempty"`
	LargeSession           bool                    `json:"large_session"`
	SnapshotThroughEventID string                  `json:"snapshot_through_event_id"`
	SyncedThroughAt        string                  `json:"synced_through_at,omitempty"`
	PossiblyIncomplete     bool                    `json:"possibly_incomplete"`
	UntrustedContent       bool                    `json:"untrusted_content"`
}

type CodexHomeOption struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Primary bool   `json:"primary,omitempty"`
}

// ApprovalSecurityContext is the daemon-authored, versioned authorization
// projection for one native approval request. Clients and Relay may narrow
// AllowedActions, but the daemon resolver remains the enforcement boundary.
type ApprovalSecurityContext struct {
	SchemaVersion            int      `json:"schema_version"`
	RiskLevel                string   `json:"risk_level"`
	ClassificationIncomplete bool     `json:"classification_incomplete"`
	RiskReasons              []string `json:"risk_reasons"`
	AllowedActions           []string `json:"allowed_actions"`
}

// Daemon → Client events
type DaemonEvent struct {
	// Opaque proof for a correlated session_meta read. Never an authorization token.
	RecoveryInstance        string `json:"recovery_instance,omitempty"`
	RecoveryTurn            string `json:"recovery_turn,omitempty"`
	ComputerUseStartMissing bool   `json:"-"`
	SupersededStreamID      string `json:"-"` // local only, retire a corrected prefix after admission

	ComputerUseReport *ComputerUseReport `json:"computer_use_report,omitempty"`

	Adoption            *AdoptionReceipt            `json:"adoption,omitempty"`
	MemoryObservationID string                      `json:"-"` // physical JSONL locator only, never causal evidence
	MemoryNative        *MemoryNativeEvent          `json:"-"`
	LocalSubmitID       string                      `json:"local_submit_id,omitempty"` // native interactive submission witnessed by the daemon
	MemorySource        *MemorySourceProvenance     `json:"memory_source,omitempty"`
	RetryOfTurnID       string                      `json:"retry_of_turn_id,omitempty"`
	AppliedConfig       *TeamRuntimeConfig          `json:"applied_config,omitempty"`
	ConfigRevision      int64                       `json:"config_revision,omitempty"`
	ConfigHash          string                      `json:"config_hash,omitempty"`
	Choice              string                      `json:"choice,omitempty"` // owner-selected PTY option on interaction_result
	Invocation          map[string]any              `json:"invocation,omitempty"`
	Directory           *DirectoryResult            `json:"directory,omitempty"`
	Type                string                      `json:"type"`
	Collaboration       *CollaborationAuthorization `json:"collaboration,omitempty"`
	TeamContext         *CollaborationContext       `json:"team_context,omitempty"`
	// Seq is a monotonically increasing per-connection sequence number stamped
	// by the ws.Client just before the event is sent to the relay. It enables
	// at-least-once delivery: the relay dedups by (daemon_id, seq) and acks the
	// highest contiguous seq it has persisted so the daemon can trim its
	// outbound replay buffer. Zero/omitted means a legacy event (no dedup).
	Seq                    int64                      `json:"seq,omitempty"`
	EventID                string                     `json:"event_id,omitempty"` // stable JSONL record identity across daemon restarts
	ReceiptVersion         int                        `json:"receipt_version,omitempty"`
	Evidence               string                     `json:"evidence,omitempty"`
	PreviousEventID        string                     `json:"previous_event_id,omitempty"` // causal predecessor for mutable native snapshots
	SessionID              string                     `json:"session_id"`
	TurnID                 string                     `json:"turn_id,omitempty"`
	ChangeSetID            string                     `json:"change_set_id,omitempty"`
	OldSessionID           string                     `json:"old_session_id,omitempty"`
	Text                   string                     `json:"text,omitempty"`
	DialogueMessageID      string                     `json:"dialogue_message_id,omitempty"`
	MessagePhase           string                     `json:"message_phase,omitempty"` // native assistant message phase
	Snapshot               string                     `json:"snapshot,omitempty"`      // full native text snapshot; Text may remain an append delta
	StreamID               string                     `json:"stream_id,omitempty"`
	ChunkSeq               *int                       `json:"chunk_seq,omitempty"`
	ByteOffset             *int                       `json:"byte_offset,omitempty"`
	Streaming              bool                       `json:"streaming,omitempty"`
	Final                  bool                       `json:"final,omitempty"`
	TotalBytes             int                        `json:"total_bytes,omitempty"`
	ContentHash            string                     `json:"content_hash,omitempty"`
	Truncated              bool                       `json:"truncated,omitempty"`
	OriginalType           string                     `json:"original_type,omitempty"`
	OriginalBytes          int                        `json:"original_bytes,omitempty"`
	DocumentID             string                     `json:"document_id,omitempty"`
	VersionID              string                     `json:"version_id,omitempty"`
	DisplayName            string                     `json:"display_name,omitempty"`
	DocumentFormat         string                     `json:"document_format,omitempty"`
	DocumentState          string                     `json:"document_state,omitempty"`
	DocumentReason         string                     `json:"document_reason,omitempty"`
	SourceEventID          string                     `json:"source_event_id,omitempty"`
	CapturedAt             string                     `json:"captured_at,omitempty"`
	ChunkCount             int                        `json:"chunk_count,omitempty"`
	ChunkIndex             *int                       `json:"chunk_index,omitempty"`
	ChunkData              string                     `json:"chunk_data,omitempty"`
	ChunkHash              string                     `json:"chunk_hash,omitempty"`
	MessageID              string                     `json:"message_id,omitempty"` // source message identity (OpenCode revisioned Parts)
	PartID                 string                     `json:"part_id,omitempty"`    // source Part identity for client-side upsert
	Revision               int                        `json:"revision,omitempty"`   // monotonically increasing per Part
	Replace                bool                       `json:"replace,omitempty"`    // replace the Part's accumulated text instead of appending
	CallID                 string                     `json:"call_id,omitempty"`
	Tool                   string                     `json:"tool,omitempty"`
	Input                  json.RawMessage            `json:"input,omitempty"`
	Output                 string                     `json:"output,omitempty"`
	Status                 string                     `json:"status,omitempty"`
	Error                  string                     `json:"error,omitempty"`
	Code                   string                     `json:"code,omitempty"`     // stable machine-readable error code (e.g. typed provider and invocation failures)
	Attempt                int                        `json:"attempt,omitempty"`  // retry attempt number (OpenCode retry Part)
	RetryAt                int64                      `json:"retry_at,omitempty"` // retry creation time in source milliseconds
	Auto                   bool                       `json:"auto,omitempty"`     // compaction was automatically triggered
	Overflow               bool                       `json:"overflow,omitempty"` // compaction followed a context overflow
	Mime                   string                     `json:"mime,omitempty"`
	Filename               string                     `json:"filename,omitempty"`
	URL                    string                     `json:"url,omitempty"`
	PartSource             json.RawMessage            `json:"part_source,omitempty"`
	Hash                   string                     `json:"hash,omitempty"`
	Files                  []string                   `json:"files,omitempty"`
	ChangeIndex            int                        `json:"change_index,omitempty"`
	ChangeTotal            int                        `json:"change_total,omitempty"`
	Path                   string                     `json:"path,omitempty"`
	ChangeKind             string                     `json:"change_kind,omitempty"`
	MovePath               string                     `json:"move_path,omitempty"`
	Diff                   string                     `json:"diff,omitempty"`
	Additions              int                        `json:"additions,omitempty"`
	Deletions              int                        `json:"deletions,omitempty"`
	Prompt                 string                     `json:"prompt,omitempty"`
	Description            string                     `json:"description,omitempty"`
	ProfileName            string                     `json:"profile_name,omitempty"`
	Todos                  []TodoItem                 `json:"todos,omitempty"`
	Explanation            string                     `json:"explanation,omitempty"`
	TaskListTitle          string                     `json:"task_list_title,omitempty"`
	Plan                   []PlanItem                 `json:"plan,omitempty"`
	CostUSD                float64                    `json:"cost_usd,omitempty"`
	Turns                  int                        `json:"turns,omitempty"`
	RiskLevel              string                     `json:"risk_level,omitempty"`
	RiskIncomplete         *bool                      `json:"classification_incomplete,omitempty"`
	RiskReasons            []string                   `json:"risk_reasons,omitempty"`
	SecurityContext        *ApprovalSecurityContext   `json:"security_context,omitempty"`
	RequestID              string                     `json:"request_id,omitempty"`
	MsgID                  string                     `json:"msg_id,omitempty"`
	ReservationID          string                     `json:"reservation_id,omitempty"`
	Approved               bool                       `json:"approved,omitempty"` // for approval_resolved: how it was answered (terminal-side)
	Title                  string                     `json:"title,omitempty"`
	TitleSource            string                     `json:"title_source,omitempty"`
	TitleUpdatedAt         string                     `json:"title_updated_at,omitempty"`
	NativeTitleAttempt     string                     `json:"title_attempt,omitempty"`
	NativeTitleRecheck     bool                       `json:"-"` // local maintenance hint, resolved before sequencing
	Cwd                    string                     `json:"cwd,omitempty"`
	Source                 string                     `json:"source,omitempty"`
	CodexUsageTotal        *ContextUsage              `json:"codex_usage_total,omitempty"`        // native cumulative cross-check only, never a second billable sample
	CodexHistoryCompletion string                     `json:"codex_history_completion,omitempty"` // binding on a native completed turns/list answer, never a live transition
	Resync                 bool                       `json:"resync,omitempty"`                   // reconnect replay, not a newly discovered session
	ExitReason             string                     `json:"exit_reason,omitempty"`
	LastActivityAt         string                     `json:"last_activity_at,omitempty"`
	SessionStartedAt       string                     `json:"session_started_at,omitempty"` // trusted native start time for terminal discovery
	TurnStartedAt          string                     `json:"turn_started_at,omitempty"`    // authoritative start of the currently active turn
	AgentID                string                     `json:"agent_id,omitempty"`           // sub-agent identifier (e.g. "afa8314e6e3f6e552)
	ForkedFromID           string                     `json:"forked_from_id,omitempty"`     // independent Codex conversation, never a subagent
	ParentSessionID        string                     `json:"parent_session_id,omitempty"`  // subagent's parent session (P0 subagent relation)
	IsSubagent             bool                       `json:"is_subagent,omitempty"`        // true for subagent-scoped events
	RootSessionID          string                     `json:"root_session_id,omitempty"`    // root session for multi-level aggregation
	SubagentKind           string                     `json:"subagent_kind,omitempty"`      // relation kind override (e.g. "sdk_session" for SDK-spawned claude sessions)
	Agent                  string                     `json:"agent,omitempty"`              // agent type for upgrade_result (claude-code, codex)
	SubAgentDesc           string                     `json:"subagent_desc,omitempty"`      // sub-agent task description
	SubAgentType           string                     `json:"subagent_type,omitempty"`      // sub-agent type (Explore, general-purpose, etc.)
	UserMessage            string                     `json:"user_message,omitempty"`       // for generate_title_request
	AssistantMessage       string                     `json:"assistant_message,omitempty"`  // for generate_title_request
	Reason                 string                     `json:"reason,omitempty"`             // failure reason code (no_cli, bad_cwd, start_fail, timeout, daemon_offline)
	Retryable              *bool                      `json:"retryable,omitempty"`          // whether the failed operation may be retried without starting a new action
	Commands               []CommandItem              `json:"commands,omitempty"`           // for command_list
	Command                string                     `json:"command,omitempty"`            // for command_receipt (e.g. "/compact")
	ReceiptStatus          string                     `json:"receipt_status,omitempty"`     // for command_receipt: success/failed/unavailable
	Message                string                     `json:"message,omitempty"`            // for command_receipt message
	Operation              string                     `json:"operation,omitempty"`          // failing interaction operation, for correlated UI rollback
	UsageMeta              *UsageMetadata             `json:"usage_meta,omitempty"`
	CallMeta               *CallMetadata              `json:"call_meta,omitempty"`
	Usage                  *ContextUsage              `json:"usage,omitempty"` // token usage for agent_text events
	Permission             *PermissionConfig          `json:"permission,omitempty"`
	PermissionEffective    string                     `json:"permission_effective,omitempty"`
	PermissionMutable      bool                       `json:"permission_mutable,omitempty"`
	PermissionMutableModes []string                   `json:"permission_mutable_modes,omitempty"`
	Model                  string                     `json:"model,omitempty"`  // resolved model name (session_meta event)
	Effort                 string                     `json:"effort,omitempty"` // current thinking-effort level (session_meta event)
	PreviousModel          string                     `json:"previous_model,omitempty"`
	PreviousEffort         string                     `json:"previous_effort,omitempty"`
	CreationCapabilities   *CodexCreationCapabilities `json:"creation_capabilities,omitempty"`
	Models                 []ModelOption              `json:"models,omitempty"` // available models (model_list event)
	CodexHomeID            string                     `json:"codex_home_id,omitempty"`
	CodexHomeLabel         string                     `json:"codex_home_label,omitempty"`
	CodexHomes             []CodexHomeOption          `json:"codex_homes,omitempty"`
	CwdSessions            int                        `json:"cwd_sessions,omitempty"`    // active session count on the same cwd (cwd_in_use/session_created)
	WorktreePath           string                     `json:"worktree_path,omitempty"`   // worktree absolute path when the session is isolated (Scheme D)
	WorktreeBranch         string                     `json:"worktree_branch,omitempty"` // git branch backing the worktree (Scheme D)
	RepositoryID           string                     `json:"repository_id,omitempty"`   // credential-free canonical Git remote identity
	Branch                 string                     `json:"branch,omitempty"`          // symbolic Git branch observation; never grants scope
	CommitSHA              string                     `json:"commit_sha,omitempty"`      // full Git HEAD observation when available
	CurrentAgent           string                     `json:"current_agent,omitempty"`   // selected OpenCode profile; Agent remains the CLI type
	Agents                 []SessionAgentOption       `json:"agents,omitempty"`
	Capabilities           []string                   `json:"capabilities,omitempty"`
	ControlMode            string                     `json:"control_mode,omitempty"`
	PermissionName         string                     `json:"permission_name,omitempty"`
	Patterns               []string                   `json:"patterns,omitempty"`
	Always                 []string                   `json:"always,omitempty"`
	Metadata               json.RawMessage            `json:"metadata,omitempty"`
	ToolMessageID          string                     `json:"tool_message_id,omitempty"`
	ToolCallID             string                     `json:"tool_call_id,omitempty"`
	PermissionVersion      string                     `json:"permission_version,omitempty"`
	Action                 string                     `json:"action,omitempty"`
	ApprovalRef            string                     `json:"approval_ref,omitempty"` // correlation only, never an address for a decision
	ApprovalKind           string                     `json:"approval_kind,omitempty"`
	AvailableDecisions     []string                   `json:"available_decisions,omitempty"`
	Questions              []QuestionInfo             `json:"questions,omitempty"`
	Answers                [][]string                 `json:"answers,omitempty"`
	Rejected               bool                       `json:"rejected,omitempty"`
	AutoResolutionMs       uint64                     `json:"auto_resolution_ms,omitempty"`
	Redacted               bool                       `json:"redacted,omitempty"`
	MCPServer              string                     `json:"mcp_server,omitempty"`
	InteractionAttemptID   string                     `json:"interaction_attempt_id,omitempty"`
	ElicitationSession     bool                       `json:"elicitation_session,omitempty"`
	ComputerUse            string                     `json:"computer_use,omitempty"`
	ElicitationMode        string                     `json:"elicitation_mode,omitempty"`
	ElicitationID          string                     `json:"elicitation_id,omitempty"`
	ElicitationSchema      json.RawMessage            `json:"elicitation_schema,omitempty"`
	ElicitationContent     json.RawMessage            `json:"elicitation_content,omitempty"`
	// Turn identity / lifecycle metadata (plan §4). All optional; enrichment
	// only — these fields never alter routing, dedup or existing hierarchy.
	SourceTurnID       string `json:"source_turn_id,omitempty"`
	TurnStatus         string `json:"turn_status,omitempty"`
	TurnReason         string `json:"turn_reason,omitempty"`
	TurnOrigin         string `json:"turn_origin,omitempty"`
	TurnConfidence     string `json:"turn_confidence,omitempty"` // native|derived|inferred
	PreviousTurnID     string `json:"previous_turn_id,omitempty"`
	ContinuationReason string `json:"continuation_reason,omitempty"`
	ActorScope         string `json:"actor_scope,omitempty"`
	FlowScope          string `json:"flow_scope,omitempty"`
	ContentClass       string `json:"content_class,omitempty"`
	ClassifierVersion  string `json:"classifier_version,omitempty"`

	CodeWorkspaceReceipt *TeamCodeWorkspaceReceipt `json:"code_workspace_receipt,omitempty"`
}

type CodexCreationCapabilities struct {
	Version           int      `json:"version"`
	Supported         bool     `json:"supported"`
	ManagedRuntime    bool     `json:"managed_runtime"`
	RemoteApprovals   bool     `json:"remote_approvals"`
	DefaultModel      string   `json:"default_model,omitempty"`
	PermissionPresets []string `json:"permission_presets"`
	ApprovalPolicies  []string `json:"approval_policies"`
	SandboxModes      []string `json:"sandbox_modes"`
	Reason            string   `json:"reason,omitempty"`
}

// ModelOption is one selectable model surfaced by a daemon for session creation.
type ModelOption struct {
	IsDefault                 bool     `json:"is_default,omitempty"`
	Alias                     string   `json:"alias"` // claude alias (opus/sonnet/haiku) — passed to --model
	Name                      string   `json:"name"`  // concrete display name (e.g. glm-5.2) — shown in the picker
	SupportedReasoningEfforts []string `json:"supported_reasoning_efforts,omitempty"`
	DefaultReasoningEffort    string   `json:"default_reasoning_effort,omitempty"`
}

// ContextUsage carries token consumption for a single assistant turn.
type ContextUsage struct {
	InputTokens     int `json:"input_tokens,omitempty"`
	OutputTokens    int `json:"output_tokens,omitempty"`
	CacheRead       int `json:"cache_read_tokens,omitempty"`
	CacheCreate     int `json:"cache_create_tokens,omitempty"`
	ReasoningTokens int `json:"reasoning_tokens,omitempty"`
	// TotalTokens is the provider-reported total. It is not summed with the
	// component fields because providers commonly include cached input and
	// reasoning output in input_tokens/output_tokens respectively.
	TotalTokens int `json:"total_tokens,omitempty"`
}

type PermissionConfig struct {
	Agent           string `json:"agent"`
	Mode            string `json:"mode,omitempty"`
	Preset          string `json:"preset,omitempty"`
	ApprovalPolicy  string `json:"approval_policy,omitempty"`
	SandboxMode     string `json:"sandbox_mode,omitempty"`
	DangerousBypass bool   `json:"dangerously_bypass,omitempty"`
}

// CommandItem represents a slash command or skill available in a session,
// surfaced to the web client for input autocompletion.
type CommandItem struct {
	ID          string   `json:"id,omitempty"`
	DisplayPath string   `json:"display_path,omitempty"`
	Unavailable string   `json:"unavailable,omitempty"`
	Name        string   `json:"name"`   // trigger name, e.g. "clear", "pocket-release", "codex:rescue"
	Source      string   `json:"source"` // builtin | project | user | plugin
	Kind        string   `json:"kind"`   // command | skill
	Description string   `json:"description,omitempty"`
	ArgHint     string   `json:"arg_hint,omitempty"`  // frontmatter argument-hint (mostly commands)
	Namespace   string   `json:"namespace,omitempty"` // plugin name, only for source=plugin
	Template    string   `json:"template,omitempty"`
	Hints       []string `json:"hints,omitempty"`
	Subtask     bool     `json:"subtask,omitempty"`
	Agent       string   `json:"agent,omitempty"`
	Model       string   `json:"model,omitempty"`
}

// SessionAgentOption is a user-selectable OpenCode Agent profile. The session
// layer filters hidden and subagent-only profiles before emitting this type.
type SessionAgentOption struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Mode        string `json:"mode"`
	Color       string `json:"color,omitempty"`
	Model       string `json:"model,omitempty"`
	Variant     string `json:"variant,omitempty"`
}

type QuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type QuestionInfo struct {
	ID       string           `json:"id,omitempty"`
	Header   string           `json:"header,omitempty"`
	Question string           `json:"question"`
	Options  []QuestionOption `json:"options,omitempty"`
	Multiple bool             `json:"multiple,omitempty"`
	Custom   bool             `json:"custom,omitempty"`
	Secret   bool             `json:"secret,omitempty"`
}

// TodoItem is OpenCode's session-level task snapshot. Status and priority stay
// as source strings so newer OpenCode values remain forward-compatible.
type TodoItem struct {
	Content  string `json:"content"`
	Status   string `json:"status"`
	Priority string `json:"priority"`
}

// PlanItem is one step in a Codex session-level plan snapshot. Unlike the
// forward-compatible OpenCode TodoItem, its status is a closed PocketCtl wire
// contract so clients never guess completion from unknown source values.
type PlanItem struct {
	Step   string `json:"step"`
	Status string `json:"status"`
}

const (
	PlanPending    = "pending"
	PlanInProgress = "in_progress"
	PlanCompleted  = "completed"
)

func ValidPlanStatus(status string) bool {
	switch status {
	case PlanPending, PlanInProgress, PlanCompleted:
		return true
	default:
		return false
	}
}

// FinalizeAgentPlanEvent derives the stable per-session Part identity after a
// caller has resolved and stamped SessionID. It intentionally leaves every
// other daemon event unchanged.
func FinalizeAgentPlanEvent(event *DaemonEvent) {
	if event != nil && event.Type == "agent_plan" && event.SessionID != "" && event.TaskListTitle == "" {
		event.PartID = "plan:" + event.SessionID
	}
}

const (
	MaxQuestionCount       = 16
	MaxQuestionOptionCount = 64
	MaxQuestionAnswerCount = 64
	MaxQuestionAnswerBytes = 4096
)

func ValidApprovalAction(action string) bool {
	switch action {
	case "once", "always", "reject":
		return true
	default:
		return false
	}
}

// ValidateQuestionAnswers validates the ordered OpenCode string[][] reply
// without altering labels or custom text. It rejects malformed/oversized
// client payloads before any request reaches the host OpenCode service.
func ValidateQuestionAnswers(questions []QuestionInfo, answers [][]string) error {
	if len(questions) == 0 || len(questions) > MaxQuestionCount {
		return fmt.Errorf("invalid question count: %d", len(questions))
	}
	if len(answers) != len(questions) {
		return fmt.Errorf("answer count %d does not match question count %d", len(answers), len(questions))
	}
	for i, q := range questions {
		if len(q.Options) > MaxQuestionOptionCount {
			return fmt.Errorf("question %d has too many options", i)
		}
		selected := answers[i]
		if len(selected) == 0 || len(selected) > MaxQuestionAnswerCount {
			return fmt.Errorf("question %d has invalid selection count", i)
		}
		if !q.Multiple && len(selected) != 1 {
			return fmt.Errorf("question %d requires exactly one answer", i)
		}
		options := make(map[string]struct{}, len(q.Options))
		for _, option := range q.Options {
			options[option.Label] = struct{}{}
		}
		for _, answer := range selected {
			if strings.TrimSpace(answer) == "" {
				return fmt.Errorf("question %d contains an empty answer", i)
			}
			if len(answer) > MaxQuestionAnswerBytes {
				return fmt.Errorf("question %d answer exceeds %d bytes", i, MaxQuestionAnswerBytes)
			}
			if _, ok := options[answer]; !ok && !q.Custom {
				return fmt.Errorf("question %d answer is not an option", i)
			}
		}
	}
	return nil
}

// Control messages
const UsageSyncCapability = "usage_daily_shadow_v1"

type UsageSyncChunk struct {
	Type   string `json:"type"`
	Epoch  string `json:"epoch"`
	Digest string `json:"digest"`
	Bytes  int    `json:"bytes"`
	Count  int    `json:"count"`
	Index  int    `json:"index"`
	Data   []byte `json:"data"`
}
type UsageSyncAck struct {
	Epoch    string `json:"epoch"`
	Digest   string `json:"digest"`
	Session  string `json:"session"`
	Shard    int    `json:"shard"`
	Revision int64  `json:"revision"`
}

type RegisterMessage struct {
	CodexSessionFiles bool `json:"codex_session_files_v1,omitempty"`

	UsageStore       string                             `json:"usage_store,omitempty"`
	UpdateInstance   string                             `json:"update_instance,omitempty"`
	TeamAgentConfigs map[string]*TeamConfigCapabilities `json:"team_agent_configs,omitempty"`
	Type             string                             `json:"type"`
	DaemonID         string                             `json:"daemon_id"`
	Hostname         string                             `json:"hostname"`
	Agents           []string                           `json:"agents"`
	AgentVersions    map[string]string                  `json:"agent_versions,omitempty"`
	AgentLatests     map[string]string                  `json:"agent_latests,omitempty"`
	AgentManageable  map[string]bool                    `json:"agent_manageable,omitempty"`
	OS               string                             `json:"os"`
	IP               string                             `json:"ip"`
	Arch             string                             `json:"arch,omitempty"`
	Version          string                             `json:"version,omitempty"`
	StartedAt        int64                              `json:"started_at,omitempty"`
	// AckedSeq is the highest event seq the daemon considers durably delivered
	// (acked + trimmed). On a fresh daemonSeq entry the relay seeds its persisted
	// water-mark from this, so a daemon that reconnects/restarts and replays only
	// its *unacked* tail (e.g. seq 51+) doesn't leave a phantom 1..50 gap that
	// would stall the contiguous ack mark. 0 for a fresh daemon.
	AckedSeq int64 `json:"acked_seq"`
	// Always emitted (no omitempty): an explicit empty list lets the relay
	// distinguish "daemon has zero live sessions" (reconcile/close all its
	// lingering running/busy rows) from a legacy daemon that never reports it.
	ActiveSessionIDs []string `json:"active_session_ids"`
	// Previously reported Desktop observers whose rollouts contained only session_meta.
	EmptyCodexDesktopSessionIDs []string `json:"empty_codex_desktop_session_ids,omitempty"`
	SupportsQuotaGrant          bool     `json:"supports_quota_grant,omitempty"`
	SupportsDocumentResolve     bool     `json:"supports_document_resolve,omitempty"`
	SupportsDirectoryBrowse     bool     `json:"supports_directory_browse,omitempty"`
	Capabilities                []string `json:"capabilities,omitempty"`
}

// CollaborationAuthorization is a Relay-authored, daemon-enforced binding for
// one Team Agent operation. It never grants arbitrary native-session access.
type CollaborationAuthorization struct {
	CodexFreshThread        bool                 `json:"codex_fresh_thread,omitempty"`
	PreviousNativeSessionID string               `json:"previous_native_session_id,omitempty"`
	Delivery                *TeamDeliveryBinding `json:"delivery,omitempty"`
	RequestedConfig         *TeamRuntimeConfig   `json:"requested_config,omitempty"`
	ConfigRevision          int64                `json:"config_revision,omitempty"`
	ConfigHash              string               `json:"config_hash,omitempty"`
	CapabilityRevision      string               `json:"capability_revision,omitempty"`
	ExecutionMode           string               `json:"execution_mode,omitempty"`
	ProtocolVersion         int                  `json:"protocol_version"`
	Operation               string               `json:"operation"`
	CallID                  string               `json:"call_id"`
	TeamSessionID           string               `json:"team_session_id"`
	BindingID               string               `json:"binding_id"`
	BindingRevision         int64                `json:"binding_revision"`
	OfferID                 string               `json:"offer_id"`
	OfferRevision           int64                `json:"offer_revision"`
	OwnerUserID             int                  `json:"owner_user_id"`
	DaemonID                string               `json:"daemon_id"`
}

type CollaborationContext struct {
	StepInputHash          string                      `json:"step_input_hash,omitempty"`
	SchemaVersion          int                         `json:"schema_version"`
	ContextVersion         int64                       `json:"context_version"`
	ContentHash            string                      `json:"content_hash"`
	HistoryThroughEventSeq int64                       `json:"history_through_event_seq"`
	PayloadHash            string                      `json:"payload_hash"`
	StableText             string                      `json:"stable_text"`
	Truncated              bool                        `json:"truncated,omitempty"`
	MemoryContext          *CollaborationMemoryContext `json:"memory_context,omitempty"`
}

type CollaborationMemoryContext struct {
	SchemaVersion  int                            `json:"schema_version"`
	InstallationID string                         `json:"installation_id"`
	OwnerScopeID   string                         `json:"owner_scope_id"`
	References     []CollaborationMemoryReference `json:"references"`
}

type CollaborationMemoryReference struct {
	SourceKind     string `json:"source_kind"`
	SourceID       string `json:"source_id"`
	SourceVersion  string `json:"source_version"`
	OwnerScopeID   string `json:"owner_scope_id"`
	InstallationID string `json:"installation_id"`
}

type QuotaGrant struct {
	ReservationID string `json:"reservation_id"`
	ExpiresAt     int64  `json:"expires_at"`
	Operation     string `json:"operation"`
}

type RegisterAckMessage struct {
	CodexSessionFiles bool   `json:"codex_session_files_v1,omitempty"`
	SessionFileToken  string `json:"session_file_token,omitempty"`

	UsageEpoch   string `json:"usage_epoch,omitempty"`
	Type         string `json:"type"`
	Status       string `json:"status"`
	ConnectionID string `json:"connection_id"`
	// SupportsEventAck advertises that this relay dedups (daemon_id, seq) events
	// and emits event_ack. When false/absent the daemon falls back to trimming
	// its outbound buffer on successful write (best-effort, legacy behavior).
	SupportsEventAck bool     `json:"supports_event_ack,omitempty"`
	Capabilities     []string `json:"capabilities,omitempty"`
	EventWindow      int      `json:"event_window,omitempty"`
	DaemonGeneration int64    `json:"daemon_generation,omitempty"`
	MaxEventBytes    int      `json:"max_event_bytes,omitempty"`
	MaxChunkBytes    int      `json:"max_chunk_bytes,omitempty"`
}

// EventAckMessage is sent by the relay to acknowledge durable receipt of daemon
// events up to and including UpToSeq (highest contiguous persisted seq). The
// daemon trims acknowledged events from its outbound replay buffer.
type EventAckMessage struct {
	Type             string `json:"type"`
	UpToSeq          int64  `json:"up_to_seq"`
	EventWindow      int    `json:"event_window,omitempty"`
	DaemonGeneration int64  `json:"daemon_generation,omitempty"`
}

// FlowControlMessage reduces the durable event sending window while Relay
// ingress is backpressured. Older relays never send it and are unaffected.
type FlowControlMessage struct {
	Type         string `json:"type"`
	Window       int    `json:"window"`
	RetryAfterMS int    `json:"retry_after_ms,omitempty"`
	Reason       string `json:"reason,omitempty"`
	BlockedSeq   int64  `json:"blocked_seq,omitempty"`
}

// RegisterRejectedMessage distinguishes retryable registration infrastructure
// failures from terminal policy/auth refusals. Missing Retryable remains false,
// preserving the terminal behavior expected from older Relay messages.
type RegisterRejectedMessage struct {
	Type         string `json:"type"`
	Reason       string `json:"reason,omitempty"`
	Message      string `json:"message,omitempty"`
	Used         int    `json:"used,omitempty"`
	Limit        int    `json:"limit,omitempty"`
	Retryable    bool   `json:"retryable,omitempty"`
	RetryAfterMS int    `json:"retry_after_ms,omitempty"`
}

// RelayRestartingMessage hints daemons that the relay is shutting down for a
// restart, so the imminent disconnect is expected (reconnect promptly, do not
// surface an error).
type RelayRestartingMessage struct {
	Type string `json:"type"`
}

// DisconnectMessage is a backwards-compatible relay control message that
// tells a daemon why the current connection is ending and whether it should
// reconnect. Older relays may still send kicked/error messages instead.
type DisconnectMessage struct {
	Type               string `json:"type"`
	Reason             string `json:"reason,omitempty"`
	Message            string `json:"message,omitempty"`
	Retryable          bool   `json:"retryable,omitempty"`
	RetryAfterMS       int    `json:"retry_after_ms,omitempty"`
	GracePeriodSeconds int    `json:"grace_period_seconds,omitempty"`
}

type PingMessage struct {
	Type            string                    `json:"type"`
	CpuPct          float64                   `json:"cpu_pct,omitempty"`
	MemPct          float64                   `json:"mem_pct,omitempty"`
	DiskPct         float64                   `json:"disk_pct,omitempty"`
	OpenCodeRuntime *OpenCodeRuntimeTelemetry `json:"opencode_runtime,omitempty"`
}

type OpenCodeRuntimeTelemetry struct {
	FallbackReasons map[string]uint64 `json:"fallback_reasons,omitempty"`
	HealthOK        uint64            `json:"health_ok,omitempty"`
	HealthFailed    uint64            `json:"health_failed,omitempty"`
}

type PongMessage struct {
	Type string `json:"type"`
}

type DaemonStatusMessage struct {
	Type     string `json:"type"`
	DaemonID string `json:"daemon_id"`
	Status   string `json:"status"`
}

type ReplayMessage struct {
	Type      string `json:"type"`
	SessionID string `json:"session_id"`
	LastSeq   int64  `json:"last_seq"`
}

// Session config
type SessionConfig struct {
	ForkFrom      string            `json:"fork_from,omitempty"`
	Effort        string            `json:"effort,omitempty"`
	Agent         string            `json:"agent"`
	Cwd           string            `json:"cwd"`
	Prompt        string            `json:"prompt"`
	AllowedTools  []string          `json:"allowed_tools,omitempty"`
	Permission    *PermissionConfig `json:"permission,omitempty"`
	Model         string            `json:"model,omitempty"` // resolved clean model name (no [...] suffix)
	Worktree      bool              `json:"worktree,omitempty"`
	AutoCreateDir bool              `json:"auto_create_dir,omitempty"`
	Force         bool              `json:"force,omitempty"`
	CodexHomeID   string            `json:"codex_home_id,omitempty"`
	// DeferInitialPrompt is an internal daemon orchestration flag. Managed
	// runtimes create their native session first; Relay registration completes
	// before the exact prompt enters the ordinary turn path. Never wire-visible.
	DeferInitialPrompt bool `json:"-"`
	// ClaudePrintSession is daemon-internal: Team receivers use the native
	// print/resume system-context channel instead of an interactive startup UI.
	ClaudePrintSession bool `json:"-"`
}

// Session states
const (
	StatusRunning         = "running"
	StatusBusy            = "busy"
	StatusRetry           = "retry"
	StatusWaitingApproval = "waiting_approval"
	StatusWaitingQuestion = "waiting_question"
	StatusIdle            = "idle"
	StatusExited          = "exited"
	StatusDisconnected    = "disconnected"
	StatusCompleted       = "completed"
	StatusError           = "error"
	StatusKilled          = "killed"
)

// Exit reasons for terminal session exits
const (
	ExitReasonUserInterrupt = "user_interrupt"
	ExitReasonNormalExit    = "normal_exit"
	ExitReasonProcessCrash  = "process_crash"
	ExitReasonSignalKill    = "signal_kill"
	ExitReasonUnknown       = "unknown"
)

// Failure reason codes for upgrade_result (status="failed"). Sent alongside
// `error` so clients can render actionable hints (e.g. permission_denied →
// instruct the user to switch claude to a sudo-free native install).
const (
	ReasonPermissionDenied = "permission_denied"
)

// MemoryMcpGrantRequest is the daemon->relay WS control message asking for a
// short memory.mcp capability grant (Phase 1). The relay derives the user
// from the AUTHENTICATED connection; the payload never carries identity.
type MemoryMcpGrantRequest struct {
	Type      string `json:"type"` // "memory_mcp_grant"
	RequestID string `json:"request_id,omitempty"`
	// ScopeInstallationIDs is an OPTIONAL explicit Phase 3 selection of at
	// most 16 installation ids. Empty keeps the personal-only default. The
	// daemon never parses the returned JWT and persists no scope list.
	ScopeInstallationIDs []string `json:"scope_installation_ids,omitempty"`
}

// MemoryMcpGrantResult is the relay->daemon success reply. The grant itself
// is a short-lived RS256 capability token; nothing here is persisted.
type MemoryMcpGrantResult struct {
	Type                 string   `json:"type"` // "memory_mcp_grant_result"
	RequestID            string   `json:"request_id,omitempty"`
	Grant                string   `json:"grant"`
	ExpiresIn            int      `json:"expires_in"`
	TokenType            string   `json:"token_type"`
	InstallationID       string   `json:"installation_id"`
	ProviderPublicOrigin string   `json:"provider_public_origin"`
	Services             []string `json:"services"`
}

// MemoryMcpGrantError is the bounded failure reply. Codes are a fixed
// allowlist; the relay never echoes error details or secrets.
type MemoryMcpGrantError struct {
	Type      string `json:"type"` // "memory_mcp_grant_error"
	RequestID string `json:"request_id,omitempty"`
	Code      string `json:"code"`
}

// MemoryCodegraphGrantRequest is the daemon->relay WS control message asking
// for a Phase 4 least-privilege `memory.codegraph.write` capability grant
// (ADR-0006). The payload never carries identity, repository paths, commits,
// or file facts; Relay derives the user from the AUTHENTICATED connection.
type MemoryCodegraphGrantRequest struct {
	Type      string `json:"type"` // "memory_codegraph_grant"
	RequestID string `json:"request_id,omitempty"`
	// ScopeInstallationIDs optionally names EXACTLY ONE explicit shared
	// installation target; empty keeps the personal-only default. The daemon
	// never parses the returned JWT and persists no scope list.
	ScopeInstallationIDs []string `json:"scope_installation_ids,omitempty"`
}

// MemoryCodegraphGrantResult is the relay->daemon success reply. TTL <= 60s;
// the client refreshes between upload batches.
type MemoryCodegraphGrantResult struct {
	Type                 string   `json:"type"` // "memory_codegraph_grant_result"
	RequestID            string   `json:"request_id,omitempty"`
	Grant                string   `json:"grant"`
	ExpiresIn            int      `json:"expires_in"`
	TokenType            string   `json:"token_type"`
	InstallationID       string   `json:"installation_id"`
	ProviderPublicOrigin string   `json:"provider_public_origin"`
	Services             []string `json:"services"`
}

// MemoryCodegraphGrantError is the bounded failure reply. Codes are a fixed
// allowlist; the relay never echoes error details, repository paths, or
// membership facts.
type MemoryCodegraphGrantError struct {
	Type      string `json:"type"` // "memory_codegraph_grant_error"
	RequestID string `json:"request_id,omitempty"`
	Code      string `json:"code"`
}

// MemoryCodegraphWriteService is the frozen Phase 4 least-privilege upload
// service id in the Relay extension catalog.
const MemoryCodegraphWriteService = "memory.codegraph.write"

// Frozen bounded error-code allowlist for the codegraph grant broker.
const (
	MemoryCodegraphErrUnauthenticated       = "unauthenticated"
	MemoryCodegraphErrInvalidRequest        = "invalid_request"
	MemoryCodegraphErrNoInstallation        = "no_installation"
	MemoryCodegraphErrServiceDisabled       = "service_disabled"
	MemoryCodegraphErrInstallationNotActive = "installation_not_active"
	MemoryCodegraphErrNotContributor        = "not_contributor"
	MemoryCodegraphErrFeatureDisabled       = "feature_disabled"
	MemoryCodegraphErrInternalError         = "internal_error"
)

// MemoryCodegraphGrantErrorCodes is the exhaustive allowlist a client may see.
var MemoryCodegraphGrantErrorCodes = map[string]bool{
	MemoryCodegraphErrUnauthenticated:       true,
	MemoryCodegraphErrInvalidRequest:        true,
	MemoryCodegraphErrNoInstallation:        true,
	MemoryCodegraphErrServiceDisabled:       true,
	MemoryCodegraphErrInstallationNotActive: true,
	MemoryCodegraphErrNotContributor:        true,
	MemoryCodegraphErrFeatureDisabled:       true,
	MemoryCodegraphErrInternalError:         true,
}

// MemoryContextGrantRequest is the daemon->relay WS control message asking
// for a session-bound `memory.context` capability grant (Phase 2 plan 10.1).
// The session must be owned by the authenticated daemon's user; identity is
// derived from the connection, never from this payload.
type MemoryContextGrantRequest struct {
	Type                 string   `json:"type"` // "memory_context_grant"
	RequestID            string   `json:"request_id,omitempty"`
	SessionID            string   `json:"session_id"`
	ScopeInstallationIDs []string `json:"scope_installation_ids,omitempty"`
}

// MemoryContextGrantResult is the relay->daemon success reply. TTL <= 300s.
type MemoryContextGrantResult struct {
	Type                 string   `json:"type"` // "memory_context_grant_result"
	RequestID            string   `json:"request_id,omitempty"`
	Grant                string   `json:"grant"`
	ExpiresIn            int      `json:"expires_in"`
	TokenType            string   `json:"token_type"`
	InstallationID       string   `json:"installation_id"`
	SessionID            string   `json:"session_id"`
	ProviderPublicOrigin string   `json:"provider_public_origin"`
	Services             []string `json:"services"`
}

// MemoryContextGrantError is the bounded failure reply.
type MemoryContextGrantError struct {
	Type      string `json:"type"` // "memory_context_grant_error"
	RequestID string `json:"request_id,omitempty"`
	Code      string `json:"code"`
}

// SessionRegistration is the daemon->relay WS message durably registering a
// managed native session BEFORE its initial prompt dispatch (Phase 2 plan
// 10.1 two-phase handshake step 2).
type SessionRegistration struct {
	Type      string `json:"type"` // "session_registration"
	RequestID string `json:"request_id,omitempty"`
	SessionID string `json:"session_id"`
}

// SessionRegistrationAck is the bounded readiness reply. It is NOT an
// authorization token; a missing/old relay or an ACK timeout makes the
// daemon proceed without context — session creation never fails for it.
type SessionRegistrationAck struct {
	Type      string `json:"type"` // "session_registration_ack"
	RequestID string `json:"request_id,omitempty"`
	SessionID string `json:"session_id"`
	Status    string `json:"status"` // "ready"
}

// UsageMetadata is versioned evidence for personal-v1. Legacy Usage semantics remain unchanged.
type UsageMetadata struct {
	Version         int    `json:"version"`
	Provider        string `json:"provider"`
	SourceUsageID   string `json:"source_usage_id"`
	RequestID       string `json:"request_id,omitempty"`
	Revision        int64  `json:"revision"`
	Mode            string `json:"mode"`
	OccurredAt      string `json:"occurred_at,omitempty"`
	Model           string `json:"model,omitempty"`
	AgentType       string `json:"agent_type,omitempty"`
	InputSemantics  string `json:"input_semantics"`
	ParentSessionID string `json:"parent_session_id,omitempty"`
	ChildAgentID    string `json:"child_agent_id,omitempty"`
}
type CallMetadata struct {
	Version      int    `json:"version"`
	InvocationID string `json:"invocation_id"`
	Revision     int64  `json:"revision"`
	ToolKind     string `json:"tool_kind"`
	ToolName     string `json:"tool_name,omitempty"`
	MCPServer    string `json:"mcp_server,omitempty"`
	OccurredAt   string `json:"occurred_at,omitempty"`
	Outcome      string `json:"outcome"`
	EvidenceKind string `json:"evidence_kind"`
	SkillKey     string `json:"skill_key,omitempty"`
	SkillName    string `json:"skill_name,omitempty"`
}

import type { AttentionInboxItem } from './attentionInbox'

export const TEAM_CONTRACT_VERSION = 'team-collaboration.v1' as const

export type TeamID = string
export type TeamAgentOfferID = string
export type TeamTaskID = string
export type TeamSessionID = string
export type TeamEventID = string
export type TeamRunID = string

export type TeamRole = 'admin' | 'member' | 'viewer'

export type TeamState = 'active' | 'dissolved'
export type TeamInvitationState = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired'
export type TeamAgentAvailability = 'online' | 'offline' | 'unsupported' | 'unmanaged' | 'occupied' | 'access_disabled'
export type TeamTaskState = 'open' | 'in_progress' | 'completed' | 'archived' | 'deleted'
export type TeamSessionState = 'active' | 'paused' | 'ended' | 'archived'
export type TeamRunState = 'ready' | 'running' | 'waiting_input' | 'blocked' | 'paused' | 'completed' | 'failed' | 'cancelled'
export type TeamMessageTargetMode = 'offers' | 'all' | 'discussion' | 'readonly_offer' | 'session_default'
export const TEAM_PROVIDERS = ['codex', 'claude-code', 'dsh'] as const
export type TeamProvider = typeof TEAM_PROVIDERS[number]
export function isTeamProvider(value: unknown): value is TeamProvider {
  return typeof value === 'string' && (TEAM_PROVIDERS as readonly string[]).includes(value)
}
export type TeamMemoryAccessState = 'available' | 'forbidden' | 'installation_paused' | 'feature_disabled'

export interface AgentRole {name:string;avatar:string;revision:number}
export interface TeamCapabilities {
  agent_roles_v1?:boolean
  peer_review_v1?:boolean
 task_readiness_v1?:boolean
 reads_enabled?:boolean
 agent_config_v2?:boolean
 private_interactions_v2?:boolean
 discussions_v2?:boolean
  schema_version: 1
  contract_version: typeof TEAM_CONTRACT_VERSION
  collaboration: boolean
  autorun: boolean
  memory_bridge: boolean
  writes_enabled: boolean
}

export interface TeamSummary {
  agent_limit?:number|null
  description?: string
  id: TeamID
  name: string
  creator_user_id: number
  state: TeamState
  revision: number
  member_count: number
  created_at: string
  updated_at: string
}

export interface TeamMember {
  role?: TeamRole
  id: string
  team_id: TeamID
  user_id: number
  display_label: string
  state: 'active' | 'left' | 'removed'
  revision: number
  joined_at: string
  ended_at: string | null
}

export interface TeamInvitation {
  role?: TeamRole
  id: string
  team_id: TeamID
  invited_by_user_id: number
  recipient_user_id: number | null
  recipient_email: string | null
  team_name?: string
  invited_by_label?: string
  state: TeamInvitationState
  revision: number
  expires_at: string
  created_at: string
}

export interface TeamAgentOffer {
  active_group_count?: number
  role?:AgentRole
  id: TeamAgentOfferID
  team_id: TeamID
  owner_user_id: number
  daemon_id: string
  host_display_name?: string | null
  provider: TeamProvider
  runtime_profile_id: string | null
  capability_revision: number
  state: 'active' | 'revoked'
  revision: number
  availability: TeamAgentAvailability
  installed: boolean
  online: boolean
  managed_callable: boolean
  dispatch_supported: boolean
  created_at: string
  updated_at: string
}

export interface TeamAgentCandidate {
  daemon_id: string
  hostname: string | null
  alias?: string | null
  provider: TeamProvider
  installed: boolean
  online: boolean
  managed_callable: boolean
  dispatch_supported: boolean
  availability: TeamAgentAvailability
  occupied_team_id: TeamID | null
}

export interface TeamTask {
  id: TeamTaskID
  team_id: TeamID
  creator_user_id: number
  title: string
  background: string
  state: TeamTaskState
  has_delivery_contract?: boolean
  requirements?: TeamTaskRequirementsState
  previous_state: 'open' | 'in_progress' | 'completed' | null
  revision: number
  holder_user_ids: number[]
  session_ids: TeamSessionID[]
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export interface TeamSessionParticipant {
  id: string
  user_id: number
  state: string
  revision: number
}

export interface TeamCodeScope { deploy_environments?: ('staging'|'production')[]; repository:string; base_sha:string; grant_revision:string; paths:string[]; tools:string[] }
export interface TeamCodeStep extends TeamCodeScope {kind:'develop'|'merge'|'verify'|'staging'|'production'}
export interface TeamSessionAgentBinding {
  role?:AgentRole
  active_call?: { id: string; accepted_at: string | null; waiting_owner: boolean }
  code_workspaces?:TeamCodeScope[]
  id: string
  offer_id: TeamAgentOfferID
  owner_user_id: number
  daemon_id: string
  provider: TeamProvider
  state: string
  revision: number
  native_session_id: string | null
  availability: TeamAgentAvailability
  read_only_question?: boolean
  config?:SessionAgentConfig
}

export interface TeamSessionSummary {
  round_budget?: number
  rounds_used?: number
  auto_reply?: boolean
  group_plans?:boolean
  group_assignments?:boolean
  current_user_role?: TeamRole
  id: TeamSessionID
  team_id: TeamID
  creator_user_id: number
  task_id: TeamTaskID | null
  title: string
  state: TeamSessionState
  revision: number
  latest_event_seq: number
  current_context_version: number
  unread_count?:number
  read_event_seq?:number
  preview?:string|null
  participants: TeamSessionParticipant[]
  agent_bindings: TeamSessionAgentBinding[]
  updated_at: string
  created_at: string
}

export type TeamSession = TeamSessionSummary

export interface TeamEventReference {
  event_id: TeamEventID
  event_seq: number
}

export interface TeamEvent {
  author_role?:AgentRole
  history_token?: string
  prompt_event_id?: string
 request_id?:string|null
  id: TeamEventID
  team_session_id: TeamSessionID
  event_seq: number
  kind: 'member_message' | 'agent_message' | 'status' | 'context' | 'run' | 'system'
  author_user_id: number | null
  author_offer_id: TeamAgentOfferID | null
  target_mode: TeamMessageTargetMode | null
  target_offer_ids: TeamAgentOfferID[]
  reference: TeamEventReference | null
  context_version: number | null
  call_id: string | null
  content: string
  created_at: string
}

export interface TeamContextReference {
  source_kind: 'team_event' | 'memory_claim' | 'memory_evidence' | 'wiki_section'
  source_id: string
  source_version: string
  owner_scope_id: string | null
  installation_id: string | null
}

export interface TeamContextSnapshot {
  id: string
  team_session_id: TeamSessionID
  version: number
  revision: number
  goal: string
  consensus: string[]
  open_questions: string[]
  references: TeamContextReference[]
  content_hash: string
  created_by_user_id: number
  created_at: string
}

export interface TeamRun {
  strategy?:'peer_review_v1'; topic?:string
 mode?:TeamRunMode|null
 participant_offer_ids?:string[]|null
 max_rounds?:number|null
 rounds_used?:number
 no_progress_count?:number
 structured_result?:{conclusion:string;todo:string[];disagreements:string[];reason:string}|null
  id: TeamRunID
  team_session_id: TeamSessionID
  initiator_user_id: number
  coordinator_offer_id: TeamAgentOfferID
  context_version: number
  state: TeamRunState
  stop_requested: boolean
  budget: {
    max_calls: number
    max_concurrent_calls: number
    max_duration_seconds: number
  }
  calls_used: number
  next_step: number
  processed_call_step: number
  revision: number
  waiting_question: string | null
  terminal_reason: string | null
  started_at: string | null
  deadline_at: string
  finished_at: string | null
  created_at: string
  updated_at: string
}

export interface TeamMemoryBinding {
  id: string
  team_id: TeamID
  owner_scope_kind: 'personal' | 'team' | 'organization'
  owner_scope_id: string
  installation_id: string
  revision: number
  created_by_user_id: number
  access_state: TeamMemoryAccessState
  permissions: string[]
  manageable: boolean
  created_at: string
  updated_at: string
}

export interface AssignmentMaterialFailure {
  reason?:'source_unavailable'|'read_access_changed'|'verification_unavailable'
  affected_item_ids?:string[]
  affected_materials?:Array<{reference_index:number;source_kind:string}>
}
export interface TeamApiErrorBody {
  error?: AssignmentMaterialFailure & {
    code?: string
    message?: string
    retryable?: boolean
    reconcile_required?: boolean
    current_revision?: number
  }
}

export type TeamApprovalState = 'pending' | 'submitting' | 'unknown' | 'allowed' | 'rejected' | 'timed_out' | 'expired' | 'resolved'

export interface TeamSharedApproval {
  automatic?: boolean
  created_at?: string
  event_id: string
  call_id: string
  provider: TeamProvider
  state: TeamApprovalState
}

export interface TeamPrivateInteraction extends AttentionInboxItem {
  auto_state?: 'reserved'|'sent'|'failed'|'skipped'
  call_id?: string | null
  event_id?: string | null
  shared_state?: TeamApprovalState
}

export interface TeamApprovalPolicy {
  call_id: string
  revision: number
  mode: 'off' | 'all' | 'search'
  remaining: number | null
  expires_at: string | null
  approved: number
}
export interface TeamInteractionList {
  sync_cursor?: string
  next_before?: string | null
  reset_required?: boolean
  removed_item_ids?: string[]
  removed_event_ids?: string[]
  approval_groups_v1?: boolean
  approval_calls?: TeamApprovalPolicy[]
  more_approvals?: boolean
  items: TeamPrivateInteraction[]
  shared_approvals?: TeamSharedApproval[]
  private_cursor: string
}

export interface TeamCallSummary {
  queue_reason?: 'quota_chats'|'quota_parallel'|'quota_sync'|'quota_confirm'|'queued'|null
  can_cancel?: boolean
  native_session_id?: string | null
  id: string
  event_id: string
  offer_id: string
  state: 'pending' | 'dispatched' | 'accepted' | 'completed' | 'failed' | 'blocked' | 'uncertain' | 'cancelled'
  outcome: 'waiting_owner' | 'memory_adapter_unsupported' | 'start_fail' | 'codex_project_skills_invalid' | null
  created_at: string
  updated_at: string
}

export interface TeamRuntimeConfig {
  model: string
  reasoning_effort: string | null
  permission_profile: string
}
export interface SessionAgentConfig {
  mode: 'default' | 'custom'
  default_snapshot: TeamRuntimeConfig | null
  override: Partial<TeamRuntimeConfig>
  requested_config: TeamRuntimeConfig | null
  applied_config: TeamRuntimeConfig | null
  config_revision: number
  applied_revision: number | null
  capability_revision: string | null
  status: 'unresolved' | 'pending' | 'applied' | 'rejected'
}
export interface TeamAgentConfigCapabilities {
  policy_revision?:number
  schema_version: 2
  revision: string
  models: Array<{ id: string; reasoning_efforts: string[] }>
  permission_profiles: string[]
  default_config: TeamRuntimeConfig
  default_source: string
  overridable_fields: Array<'model' | 'reasoning_effort'>
  read_only: boolean
  runtime_switch: 'recreate' | 'hot'
}
export type TeamRunMode = 'discussion' | 'review' | 'execute'

/** Advisory requirements do not grant repository or execution access. */
export interface TeamTaskRequirements {
  goal: string
  scope: string
  acceptance: string
  repository: {kind:'git';url:string}|{kind:'not_applicable';reason:string}|null
}
export interface TeamTaskRequirementsState {
  document: TeamTaskRequirements
  revision: number
  readiness: {status:'ready'|'needs_information';missing:Array<keyof TeamTaskRequirements>}
  override: {actor_user_id:number;reason:string;requirements_revision:number}|null
}
export interface TeamTaskRequirementHistory {
  events: Array<{
    event_id:string;actor_user_id:number|null;kind:'updated'|'override'
    requirements_revision:number;task_revision:number;details:Record<string,unknown>;created_at:string
  }>
  next_before_revision:number|null
}
export type TeamTaskPoolFilter='all'|'unclaimed'|'mine'
export interface TeamTaskRequirementsInput {request_id:string;expected_revision:number;requirements:TeamTaskRequirements}
export interface TeamTaskRequirementOverrideInput {request_id:string;expected_revision:number;reason:string}

import { allowed, enrolled, grant } from '../pilot/policy.js'
import { lockNativeContinuation, dispatchCommand } from './native-continuation.js'
import { messageCommandHash } from '../session-message-admissions.js'
import {deferCall,reserveTeamCall,settleRejectedTeamDispatch} from './quota.js'
import type {QuotaDecision} from '../quota.js'
import { sessionAgentConfigFlag } from './config.js'
import {CODEX_FRESH_TEAM_CONTEXT, supportsProviderContext} from './agent-offers.js'
import {workspaceReceipt} from './code-workspace-receipt.js'
import {stableDigest} from './delivery-contract.js'
import {requireCodeGrant,type CodeStep} from './code-step.js'
import { createHash } from 'node:crypto'
import type pg from 'pg'

import { TeamAgentConfigService, runtimeConfigHash } from './agent-config-service.js'
import type { TeamRuntimeConfig } from './types.js'
import { teamAccountsEnabled } from './access.js'
import { teamEventView } from './event-repository.js'
import type { TeamMemorySourceProjectorLike } from './memory-source-projector.js'
import type { TeamEvent, TeamProvider } from './types.js'

export const TEAM_DISPATCH_CAPABILITY = 'team_collaboration_dispatch_v1'
export const TEAM_RECONCILE_CAPABILITY = 'team_collaboration_reconcile_v1'
export const TEAM_COLLABORATION_PROTOCOL_VERSION = 1

export interface DispatchAuthorization {
  delivery?: { code?:CodeStep & {team_id:string;lease_generation:number}; task_id: string; spec_revision: number; attempt_id?: string }
  codex_fresh_thread?: true
  previous_native_session_id?: string
  protocol_version: number
  operation: 'create' | 'message'
  call_id: string
  team_session_id: string
  binding_id: string
  binding_revision: number
  offer_id: string
  offer_revision: number
  owner_user_id: number
  daemon_id: string
  requested_config?: TeamRuntimeConfig
  config_revision?: number
  config_hash?: string
  capability_revision?: string
  execution_mode?: 'discussion'|'review'|'execute'
}

export interface ClaimedDispatch {
  // Server-only snapshot. Never read from or serialized into the command.
  teamId: string
  initiatorUserId: number
  callId: string
  runId: string | null
  content: string
  provider: TeamProvider
  nativeSessionId: string | null
  providerRequestId: string
  authorization: DispatchAuthorization
}

export interface ProjectedDispatchEvent {
  event: TeamEvent
  participantUserIds: number[]
}

export function dispatchAuthorizationMatches(
  accounting: Record<string, unknown> | null | undefined,
  authorization: DispatchAuthorization,
  daemonId: string,
  ownerUserId: number,
): boolean {
  return Boolean(accounting && accounting.daemon_id === daemonId && Number(accounting.owner_user_id) === ownerUserId
    && accounting.binding_id === authorization.binding_id && accounting.offer_id === authorization.offer_id
    && Number(accounting.binding_revision) === authorization.binding_revision
    && Number(accounting.offer_revision) === authorization.offer_revision
    && Boolean(accounting.codex_fresh_thread) === Boolean(authorization.codex_fresh_thread)
    && (accounting.previous_native_session_id ?? null) === (authorization.previous_native_session_id ?? null)
    && (!accounting.code_workspace || (authorization.delivery?.code && stableDigest(accounting.code_workspace)===stableDigest(authorization.delivery.code)))
    && authorization.protocol_version === TEAM_COLLABORATION_PROTOCOL_VERSION
    && (!accounting.config_hash || (authorization.config_hash === accounting.config_hash && authorization.config_revision === Number(accounting.config_revision)))
    && authorization.daemon_id === daemonId && authorization.owner_user_id === ownerUserId)
}

export function dispatchProjectionKind(message: Record<string, unknown>): 'agent_message' | 'status' | null {
  // Native subagent streams remain private. Only the selected receiver's
  // root answer and lifecycle can settle its shared Team call.
  if (message.resync === true || message.is_subagent === true || (typeof message.agent_id === 'string' && message.agent_id.length > 0)) return null
  if (message.type === 'agent_text') {
    if (message.message_phase === 'commentary' || message.flow_scope === 'auxiliary' || message.actor_scope === 'subagent'
      || ['execution', 'interaction', 'telemetry', 'lifecycle'].includes(String(message.content_class))) return null
    return typeof message.text === 'string' && message.text.length > 0 ? 'agent_message' : null
  }
  if (dispatchActivityStatus(message) || dispatchTerminalStatus(message) || message.type === 'interactive_prompt' || message.type === 'approval_request') return 'status'
  return null
}

const toolActivity: ReadonlyMap<string, string> = new Map([
  ['read', 'reading_files'], ['read_file', 'reading_files'], ['edit', 'editing_files'], ['write', 'editing_files'],
  ['apply_patch', 'editing_files'], ['grep', 'searching'], ['glob', 'searching'], ['bash', 'running_command'],
  ['exec_command', 'running_command'], ['shell', 'running_command'],
])

function dispatchActivityStatus(message: Record<string, unknown>): string | null {
  if (message.type === 'agent_reasoning') return 'thinking'
  if (message.type === 'tool_call') {
    const name = typeof message.tool === 'string' ? message.tool.toLowerCase() : ''
    return toolActivity.get(name) ?? 'using_tool'
  }
  return null
}

function dispatchTerminalStatus(message: Record<string, unknown>): string | null {
  if ((message.type === 'error' && !message.operation) || (message.type === 'session_status' && message.status === 'error')) return 'failed'
  if (message.type !== 'turn_status') return null
  const status = String(message.turn_status ?? message.status ?? '')
  return ['completed', 'failed', 'interrupted', 'abandoned'].includes(status) ? status : null
}

function hasCapability(value: unknown, capability: string): boolean {
  return Array.isArray(value) && value.includes(capability)
}

const activeNativeCall = `
  FROM collaboration_calls call JOIN team_agent_offers offer ON offer.offer_id = call.offer_id
  WHERE call.native_session_id = $1 AND offer.daemon_id = $2 AND offer.owner_user_id = $3
    AND call.state IN ('dispatched', 'accepted')`

export class TeamDispatchRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly memorySources?: TeamMemorySourceProjectorLike,
    private readonly stepsEnabledForTeam: (teamId: string) => boolean = () => false,
    private readonly externalEnabledForTeam: (teamId: string) => boolean = () => false,
  ) {}

  async listPendingCallIds(limit = 50): Promise<string[]> {
    const stepTeams = (await this.pool.query<{ team_id: string }>(`SELECT DISTINCT s.team_id
      FROM collaboration_calls c JOIN team_task_step_attempts a ON a.call_id=c.call_id
      JOIN collaboration_sessions s ON s.team_session_id=c.team_session_id WHERE c.state='pending'`)).rows
    const enabledTeams = stepTeams.map(row => row.team_id).filter(id => this.stepsEnabledForTeam(id))
    const result = await this.pool.query<{ call_id: string }>(
      `SELECT c.call_id FROM collaboration_calls c
       JOIN collaboration_sessions s ON s.team_session_id=c.team_session_id
       LEFT JOIN team_task_step_attempts a ON a.call_id=c.call_id
       WHERE c.state='pending' AND (c.quota_retry_at IS NULL OR c.quota_retry_at<=now())
       AND NOT EXISTS(SELECT 1 FROM collaboration_calls earlier WHERE earlier.binding_id=c.binding_id
         AND earlier.state='pending' AND earlier.quota_waited_at IS NOT NULL
         AND (s.team_id=ANY($2::text[]) OR NOT EXISTS(SELECT 1 FROM team_task_step_attempts a0 WHERE a0.call_id=earlier.call_id))
         AND (earlier.created_at,earlier.call_id)<(c.created_at,c.call_id))
       AND (a.attempt_id IS NULL OR s.team_id=ANY($2::text[]))
       AND NOT (EXISTS(SELECT 1 FROM team_session_assignment_items i WHERE i.event_id=c.event_id)
         AND EXISTS(SELECT 1 FROM collaboration_calls previous WHERE previous.binding_id=c.binding_id AND previous.state IN ('dispatched','accepted','uncertain')))
       ORDER BY COALESCE(c.quota_retry_at,c.created_at),c.created_at,c.call_id LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), enabledTeams],
    )
    return result.rows.map(row => row.call_id)
  }

  private async transaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await run(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async claim(callId: string): Promise<(ClaimedDispatch & {grant:Extract<QuotaDecision,{allowed:true}>}) | null> {
    return this.transaction(async client => {
      await client.query(`SELECT s.team_session_id FROM collaboration_sessions s JOIN collaboration_calls c ON c.team_session_id=s.team_session_id WHERE c.call_id=$1 FOR UPDATE OF s`,[callId])
      const result = await client.query(
        `SELECT call.*, event.content, COALESCE(run.initiator_user_id, event.author_user_id) AS initiator_user_id, session.creator_user_id AS creator_id, run.deadline_at, session.state AS session_state, team.state AS team_state,
                binding.binding_id, binding.revision AS current_binding_revision, binding.state AS binding_state,
                binding.native_session_id AS binding_native_session_id, binding.applied_revision AS binding_applied_revision, binding.applied_config AS binding_applied_config, binding.owner_user_id AS binding_owner_user_id,
                offer.revision AS current_offer_revision, offer.state AS offer_state, offer.provider,
                offer.daemon_id, offer.owner_user_id, member.state AS membership_state,
                daemon.status AS daemon_status,daemon.agents, daemon.collaboration_capabilities, frozen.task_id AS delivery_task_id,frozen.spec_revision AS delivery_spec_revision,
                attempt.attempt_id AS delivery_attempt_id,session.team_id AS dispatch_team_id,
                (offer.team_id=session.team_id AND binding.team_session_id=session.team_session_id
                  AND binding.offer_id=call.offer_id AND event.team_session_id=session.team_session_id
                  AND (call.run_id IS NULL OR run.team_session_id=session.team_session_id)) AS same_dispatch_scope
         FROM collaboration_calls call
         LEFT JOIN team_call_delivery_specs frozen ON frozen.call_id=call.call_id
         LEFT JOIN team_task_step_attempts attempt ON attempt.call_id=call.call_id
         JOIN collaboration_events event ON event.event_id = call.event_id
         LEFT JOIN collaboration_runs run ON run.run_id = call.run_id
         JOIN collaboration_sessions session ON session.team_session_id = call.team_session_id
         JOIN collaboration_teams team ON team.team_id = session.team_id
         JOIN collaboration_session_agent_bindings binding ON binding.binding_id = call.binding_id
         JOIN team_agent_offers offer ON offer.offer_id = call.offer_id
         JOIN collaboration_team_memberships member ON member.team_id = session.team_id AND member.user_id = offer.owner_user_id
         JOIN daemons daemon ON daemon.daemon_id = offer.daemon_id AND daemon.user_id = offer.owner_user_id
         WHERE call.call_id = $1 FOR UPDATE OF call, binding, offer`, [callId],
      )
      const row = result.rows[0]
      if (!row || row.state !== 'pending') return null
      if (row.same_dispatch_scope !== true) {
        await client.query("UPDATE collaboration_calls SET state='blocked',outcome='team_access_revoked',finished_at=now(),updated_at=now() WHERE call_id=$1",[callId])
        return null
      }
      // A mixed-version deployment must not treat a reserved step as legacy
      // delivery. Keep the intent pending while the explicit step gate is off.
      if (row.delivery_attempt_id && !this.stepsEnabledForTeam(row.dispatch_team_id)) return null
      if (row.provider === 'agentteams' && !this.externalEnabledForTeam(row.dispatch_team_id)) return null
      if (!await teamAccountsEnabled(client, [Number(row.initiator_user_id), Number(row.owner_user_id)], true)) {
        await client.query(`UPDATE collaboration_calls SET state = 'blocked', outcome = 'team_access_revoked', updated_at = NOW(), finished_at = NOW() WHERE call_id = $1`, [callId])
        return null
      }
      if(row.deadline_at && new Date(row.deadline_at).getTime()<=Date.now()){
        await client.query("UPDATE collaboration_calls SET state='cancelled',outcome='run_deadline',finished_at=now(),updated_at=now() WHERE call_id=$1",[callId])
        return null
      }
      if(row.session_state==='paused')return deferCall(client,callId,'session_paused')
      if ((await client.query(`SELECT 1 FROM collaboration_calls earlier
        WHERE earlier.binding_id=$1 AND earlier.state='pending'
          AND ($3::boolean OR NOT EXISTS(SELECT 1 FROM team_task_step_attempts a WHERE a.call_id=earlier.call_id))
          AND (earlier.created_at,earlier.call_id)<(SELECT created_at,call_id FROM collaboration_calls WHERE call_id=$2)
        LIMIT 1`,[row.binding_id,callId,this.stepsEnabledForTeam(row.dispatch_team_id)])).rowCount) return null
      const unavailable = row.session_state !== 'active' || row.team_state !== 'active' || row.binding_state !== 'active'
        || row.offer_state !== 'active' || row.membership_state !== 'active' || row.daemon_status !== 'online'
        || Number(row.binding_owner_user_id) !== Number(row.owner_user_id)
        || !hasCapability(row.collaboration_capabilities, TEAM_DISPATCH_CAPABILITY)
        || !hasCapability(row.collaboration_capabilities, 'team_collaboration_context_v1')
        || !supportsProviderContext(row.provider, row.collaboration_capabilities)
        || (row.delivery_task_id && !hasCapability(row.collaboration_capabilities, 'team_task_delivery_v1'))
        || (row.delivery_attempt_id && !hasCapability(row.collaboration_capabilities, 'team_task_steps_v1'))
        || (row.provider === 'agentteams' && !hasCapability(row.collaboration_capabilities, 'team_external_agentteams_v1'))
        || (row.provider === 'agentteams' && row.delivery_attempt_id && !hasCapability(row.collaboration_capabilities, 'team_external_agentteams_steps_v1'))
        || (row.provider === 'dsh' && !hasCapability(row.collaboration_capabilities, 'team_collaboration_dsh_v1'))
      if (unavailable) {
        await client.query(`UPDATE collaboration_calls SET state = 'blocked', outcome = 'agent_unavailable', updated_at = NOW(), finished_at = NOW() WHERE call_id = $1`, [callId])
        return null
      }
      const conflict = await client.query(
        `SELECT 1 FROM collaboration_calls
         WHERE binding_id = $1 AND call_id <> $2 AND state IN ('dispatched', 'accepted', 'uncertain') LIMIT 1`,
        [row.binding_id, callId],
      )
      if (conflict.rows[0]) {
        // Confirmed group items already have stable task IDs. Wait for this binding's preceding call.
        if((await client.query('SELECT 1 FROM team_session_assignment_items WHERE event_id=$1',[row.event_id])).rowCount) return null
        await client.query(`UPDATE collaboration_calls SET state = 'blocked', outcome = 'native_session_busy', updated_at = NOW(), finished_at = NOW() WHERE call_id = $1`, [callId])
        return null
      }
      let frozen: Awaited<ReturnType<TeamAgentConfigService['freeze']>> = null
      if (row.config_hash || row.execution_mode === 'discussion' || row.execution_mode === 'review') {
        if(sessionAgentConfigFlag() !== 'on'){await client.query(`UPDATE collaboration_calls SET state='blocked',outcome='team_config_disabled',finished_at=NOW() WHERE call_id=$1`,[callId]);return null}
        try {
          frozen = await new TeamAgentConfigService(this.pool).freeze(client,row.team_session_id,row.offer_id,Number(row.initiator_user_id),row.execution_mode??undefined)
          if (!frozen || frozen.config_revision !== Number(row.config_revision) || frozen.config_hash !== row.config_hash) throw new Error('config_revision_stale')
        } catch {
          await client.query(`UPDATE collaboration_calls SET state='blocked',outcome='configuration_requires_confirmation',finished_at=NOW(),updated_at=NOW() WHERE call_id=$1`,[callId])
          return null
        }
      }
      if(row.code_workspace) {
        try { requireCodeGrant(row.code_workspace,row.agents,row.provider,row.dispatch_team_id,row.offer_id) }
        catch { await client.query("UPDATE collaboration_calls SET state='blocked',outcome='code_grant_changed',finished_at=NOW() WHERE call_id=$1",[callId]);return null }
        row.binding_native_session_id=null
      }
      const freshCodex = row.provider === 'codex' && hasCapability(row.collaboration_capabilities, CODEX_FRESH_TEAM_CONTEXT)
      const previousNativeSessionId = freshCodex ? row.binding_native_session_id : null
      // A fresh native thread needs the full bounded Team history. Keep the previous
      // binding until the authenticated session_created receipt commits its replacement.
      if (freshCodex) row.binding_native_session_id = null
      let replaceBinding=false
      if (frozen && (Number(row.binding_applied_revision) !== frozen.config_revision || !row.binding_applied_config || runtimeConfigHash(row.binding_applied_config)!==frozen.config_hash) && row.binding_native_session_id) {
        replaceBinding=true
        row.binding_native_session_id = null
      }
      const operation: 'create' | 'message' = row.binding_native_session_id ? 'message' : 'create'
      const providerRequestId = `team-${callId}`
      const call:ClaimedDispatch={
        teamId: row.dispatch_team_id,
        initiatorUserId: Number(row.initiator_user_id),
        callId,
        runId: row.run_id ?? null,
        content: String(row.content),
        provider: row.provider,
        nativeSessionId: row.binding_native_session_id,
        providerRequestId,
        authorization: {
          ...(row.delivery_task_id ? {delivery: {...(row.code_workspace?{code:row.code_workspace}:{}),task_id: row.delivery_task_id,spec_revision: Number(row.delivery_spec_revision), ...(row.delivery_attempt_id ? {attempt_id: row.delivery_attempt_id} : {})}} : {}),
          ...(freshCodex ? {codex_fresh_thread: true as const} : {}),
          ...(previousNativeSessionId ? {previous_native_session_id: previousNativeSessionId} : {}),
          ...(frozen ?? {}),
          ...(row.execution_mode ? {execution_mode:row.execution_mode} : {}),
          protocol_version: TEAM_COLLABORATION_PROTOCOL_VERSION,
          operation,
          call_id: callId,
          team_session_id: row.team_session_id,
          binding_id: row.binding_id,
          binding_revision: Number(row.current_binding_revision),
          offer_id: row.offer_id,
          offer_revision: Number(row.current_offer_revision),
          owner_user_id: Number(row.owner_user_id),
          daemon_id: row.daemon_id,
        },
      }
      const grant=await reserveTeamCall(client,call,Number(row.creator_id))
      if(!grant)return null
      if(replaceBinding)await client.query(`UPDATE collaboration_session_agent_bindings SET native_session_id=NULL WHERE binding_id=$1`,[row.binding_id])
      await client.query(
        `UPDATE collaboration_calls SET state = 'dispatched', outcome=NULL,quota_retry_at=NULL,quota_reservation_id=$9::uuid, operation = $2, provider_request_id = $3,
           binding_revision = $4, offer_revision = $5, native_session_id = $6, codex_fresh_thread=$7, previous_native_session_id=$8,
           dispatched_at = NOW(), updated_at = NOW() WHERE call_id = $1`,
        [callId, operation, providerRequestId, Number(row.current_binding_revision), Number(row.current_offer_revision), row.binding_native_session_id, freshCodex, previousNativeSessionId, grant.reservationId],
      )
      return {...call,grant}
    })
  }

  // The synchronous transport handoff is the admission boundary. Hold the
  // account locks until it returns, so a committed revocation cannot race a
  // context/quota preparation that started earlier. Receipts never use this gate.
  async sendIfEnabled(callId: string, send: () => boolean, claimed?: ClaimedDispatch): Promise<'sent' | 'unavailable' | 'access_denied'> {
    return this.transaction(async client => {
      const row = (await client.query(`SELECT call.state, call.operation, s.state AS session_state, offer.state AS offer_state, b.state AS binding_state, run.deadline_at, offer.owner_user_id, offer.team_id, offer.daemon_id, offer.provider,
          COALESCE(run.initiator_user_id, event.author_user_id) AS initiator_user_id
        FROM collaboration_calls call
        JOIN collaboration_sessions s ON s.team_session_id=call.team_session_id
        JOIN collaboration_teams team ON team.team_id=s.team_id AND team.state='active'
        JOIN collaboration_session_agent_bindings b ON b.binding_id=call.binding_id
          AND b.team_session_id=s.team_session_id AND b.offer_id=call.offer_id
        JOIN team_agent_offers offer ON offer.offer_id=call.offer_id AND offer.team_id=s.team_id
          AND offer.owner_user_id=b.owner_user_id AND offer.revision=call.offer_revision
        JOIN collaboration_events event ON event.event_id=call.event_id AND event.team_session_id=s.team_session_id
        LEFT JOIN collaboration_runs run ON run.run_id=call.run_id
        JOIN collaboration_session_participants participant ON participant.team_session_id=s.team_session_id
          AND participant.user_id=COALESCE(run.initiator_user_id,event.author_user_id) AND participant.state='active'
        WHERE call.call_id=$1 AND b.revision=call.binding_revision
          AND (call.run_id IS NULL OR run.team_session_id=s.team_session_id)
          AND ($2::text IS NULL OR (offer.daemon_id=$2 AND call.binding_id=$3 AND call.offer_id=$4
            AND call.team_session_id=$5 AND call.provider_request_id=$6))
        FOR UPDATE OF call FOR SHARE OF s,b,offer,team,event,participant`,
        [callId,claimed?.authorization.daemon_id,claimed?.authorization.binding_id,claimed?.authorization.offer_id,
          claimed?.authorization.team_session_id,claimed?.providerRequestId])).rows[0]
      if (!row && claimed) return 'access_denied'
      if (!row || row.state !== 'dispatched') return 'unavailable'
      // The room and offer now agree under lock. Also pin the identities that
      // were authorized before asynchronous context preparation began.
      if (claimed && (claimed.callId!==callId || claimed.teamId!==row.team_id ||
          claimed.initiatorUserId!==Number(row.initiator_user_id) ||
          claimed.authorization.owner_user_id!==Number(row.owner_user_id) ||
          claimed.authorization.operation!==row.operation || claimed.provider!==row.provider)) return 'access_denied'
      if(row.session_state!=='active'||row.offer_state!=='active'||row.binding_state!=='active'
        || row.deadline_at&&new Date(row.deadline_at).getTime()<=Date.now())return 'unavailable'
      if (row.provider === 'agentteams' && !this.externalEnabledForTeam(row.team_id)) return 'unavailable'
      if (!await teamAccountsEnabled(client, [Number(row.initiator_user_id), Number(row.owner_user_id)], true)) return 'access_denied'
      const members = await client.query(`SELECT user_id, role FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = ANY($2::int[]) AND state = 'active' ORDER BY user_id FOR SHARE`, [row.team_id, [...new Set([Number(row.initiator_user_id), Number(row.owner_user_id)])]])
      if (members.rows.length !== new Set([Number(row.initiator_user_id), Number(row.owner_user_id)]).size || members.rows.some(member => member.role === 'viewer')) return 'access_denied'
      if (row.operation === 'message' || claimed?.nativeSessionId) {
        if (!claimed || claimed.callId !== callId || !await lockNativeContinuation(client,claimed,messageCommandHash(dispatchCommand(claimed)))) return 'access_denied'
        if (claimed.authorization.config_hash) {
          try {
            const config = await new TeamAgentConfigService(this.pool).freeze(client,claimed.authorization.team_session_id,
              claimed.authorization.offer_id,Number(row.initiator_user_id),claimed.authorization.execution_mode)
            if (!config || config.config_hash !== claimed.authorization.config_hash ||
                config.capability_revision !== claimed.authorization.capability_revision) return 'access_denied'
          } catch { return 'access_denied' }
        }
      }
      // Final local dispatch is synchronous under the room and membership locks.
      for (const id of [Number(row.initiator_user_id), Number(row.owner_user_id)]) {
        if (enrolled(id) && (!grant(id).teams.includes(row.team_id) ||
            !allowed(id, 'automatic', row.daemon_id, 'daemon'))) return 'access_denied'
      }
      const sent=send()
      if(sent)await client.query(`UPDATE sessions SET team_sync_paused_at=NULL WHERE team_sync_paused_at IS NOT NULL
        AND session_id=(SELECT native_session_id FROM collaboration_calls WHERE call_id=$1)`,[callId])
      return sent ? 'sent' : 'unavailable'
    })
  }

  async stop(callId: string, state: 'blocked' | 'failed' | 'uncertain', outcome: string): Promise<void> {
    await this.pool.query(
      `UPDATE collaboration_calls SET state = $2::varchar, outcome = $3, updated_at = NOW(),
         finished_at = CASE WHEN $2::varchar IN ('blocked', 'failed') THEN NOW() ELSE finished_at END
       WHERE call_id = $1 AND state IN ('dispatched', 'accepted')`,
      [callId, state, outcome],
    )
  }

  async markReceiptTimedOut(callId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE collaboration_calls SET state = 'uncertain', outcome = 'dispatch_timeout', updated_at = NOW()
       WHERE call_id = $1 AND state = 'dispatched' AND accepted_at IS NULL RETURNING call_id`, [callId],
    )
    return Boolean(result.rows[0])
  }

  async markDaemonUncertain(daemonId: string): Promise<void> {
    await this.pool.query(
      `UPDATE collaboration_calls call SET state = 'uncertain', outcome = 'daemon_disconnected', updated_at = NOW()
       FROM team_agent_offers offer WHERE offer.offer_id = call.offer_id AND offer.daemon_id = $1
         AND call.state IN ('dispatched', 'accepted')`, [daemonId],
    )
  }

  async callAccounting(callId: string): Promise<any | null> {
    const result = await this.pool.query(
      `SELECT call.*, offer.daemon_id, offer.owner_user_id
       FROM collaboration_calls call JOIN team_agent_offers offer ON offer.offer_id = call.offer_id
       WHERE call.call_id = $1`, [callId],
    )
    return result.rows[0] ?? null
  }

  async bindNativeSession(callId: string, daemonId: string, ownerUserId: number, nativeSessionId: string, previousNativeSessionId?: string): Promise<boolean> {
    return this.transaction(async client => {
      const row = (await client.query(
        `SELECT call.*, offer.provider, offer.daemon_id, offer.owner_user_id, binding.native_session_id AS bound_session
         FROM collaboration_calls call JOIN team_agent_offers offer ON offer.offer_id = call.offer_id
         JOIN collaboration_session_agent_bindings binding ON binding.binding_id = call.binding_id
         WHERE call.call_id = $1 FOR UPDATE OF call, binding`, [callId],
      )).rows[0]
      if (!row || row.daemon_id !== daemonId || Number(row.owner_user_id) !== ownerUserId || row.operation !== 'create'
        || (row.previous_native_session_id ?? null) !== (previousNativeSessionId ?? null)
        || (previousNativeSessionId && (!row.codex_fresh_thread || row.provider !== 'codex' || row.code_workspace || previousNativeSessionId === nativeSessionId))) return false
      // A late replay may confirm its own original session but cannot reclaim the current binding.
      if (row.native_session_id) return row.native_session_id === nativeSessionId
      if (!['dispatched','accepted','uncertain'].includes(row.state)) return false
      if (!row.code_workspace && (row.bound_session ?? null) !== (previousNativeSessionId ?? null) && row.bound_session !== nativeSessionId) return false
      if (!row.code_workspace) await client.query(
        `UPDATE collaboration_session_agent_bindings SET native_session_id = $2, updated_at = NOW()
         WHERE binding_id = $1 AND (native_session_id IS NOT DISTINCT FROM $3 OR native_session_id = $2)`, [row.binding_id, nativeSessionId, previousNativeSessionId ?? null],
      )
      await client.query(`UPDATE collaboration_calls SET native_session_id = $2, updated_at = NOW() WHERE call_id = $1`, [callId, nativeSessionId])
      await client.query(`UPDATE collaboration_context_deliveries SET native_session_id=$2
        WHERE call_id=$1 AND state='accepted' AND native_session_id IS NULL`,[callId,nativeSessionId])
      return true
    })
  }

  async recordConfigReceipt(callId:string,daemonId:string,owner:number,config:unknown,revision:number,configHash:string):Promise<boolean> {
    return this.transaction(async client=>{
      const row=(await client.query(`SELECT c.*,e.event_seq AS config_call_event_seq FROM collaboration_calls c JOIN collaboration_events e ON e.event_id=c.event_id JOIN team_agent_offers o ON o.offer_id=c.offer_id
        WHERE c.call_id=$1 AND o.daemon_id=$2 AND o.owner_user_id=$3 FOR UPDATE OF c`,[callId,daemonId,owner])).rows[0]
      if(!row?.config_hash || row.config_hash!==configHash || Number(row.config_revision)!==revision || runtimeConfigHash(config as TeamRuntimeConfig)!==configHash)return false
      await client.query(`UPDATE collaboration_calls SET applied_config=$2::jsonb,applied_config_hash=$3 WHERE call_id=$1`,[callId,JSON.stringify(config),configHash])
      if(!row.code_workspace) await client.query(`UPDATE collaboration_session_agent_bindings SET applied_config=$2::jsonb,applied_revision=$3,applied_call_event_seq=$4,config_status=CASE WHEN config_revision=$3 AND requested_config=$2::jsonb THEN 'applied' WHEN config_revision=$3 THEN 'pending' ELSE config_status END
        WHERE binding_id=$1 AND (applied_revision IS NULL OR applied_revision<$3 OR (applied_revision=$3 AND applied_call_event_seq<=$4))`,[row.binding_id,JSON.stringify(config),revision,Number(row.config_call_event_seq)])
      return true
    })
  }

  async recordReceipt(callId: string, daemonId: string, ownerUserId: number, status: string, reason: string | null, workspace?:unknown): Promise<boolean> {
    const state = status === 'accepted' ? 'accepted' : (status === 'uncertain' || reason === 'duplicate_request' ? 'uncertain' : 'failed')
    return this.transaction(async client => {
      if (workspace!==undefined) {
        const scope=(await client.query(`SELECT l.attempt_id,l.generation,l.preparation_receipt,c.code_workspace,c.state,
              a.frozen_inputs FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
            JOIN team_task_step_attempts a ON a.call_id=c.call_id JOIN team_code_workspace_leases l ON l.attempt_id=a.attempt_id AND l.call_id=c.call_id
            WHERE c.call_id=$1 AND c.operation='create' AND c.code_workspace IS NOT NULL
              AND o.daemon_id=$2 AND l.daemon_id=$2 AND o.owner_user_id=$3
              AND c.state IN ('dispatched','accepted','uncertain','completed','failed') FOR UPDATE OF c,l`,[callId,daemonId,ownerUserId])).rows[0]
        const receipt=scope && workspaceReceipt(workspace,scope,status)
        if (!receipt) return false
        if (scope.preparation_receipt) return scope.preparation_receipt.phase===receipt.phase
        await client.query(`UPDATE team_code_workspace_leases SET preparation_receipt=jsonb_build_object('phase',$2::text,'at',clock_timestamp()),
          merge_conflict=$3::jsonb WHERE attempt_id=$1`,[scope.attempt_id,receipt.phase,receipt.conflict])
        // A delayed acceptance proves earlier preparation. It cannot revive a
        // disconnected or terminal native process or change a slot's owner.
        if (['completed','failed'].includes(scope.state)) return true
        if (receipt.conflict) reason='code_merge_conflict'
      }
      const result = await client.query(
        `UPDATE collaboration_calls call SET
           state = CASE WHEN call.code_workspace IS NOT NULL AND call.state='uncertain' AND call.outcome='daemon_disconnected'
             AND $4::varchar='accepted' THEN call.state ELSE $4::varchar END,
           outcome = CASE WHEN call.code_workspace IS NOT NULL AND call.state='uncertain' AND call.outcome='daemon_disconnected'
             AND $4::varchar='accepted' THEN call.outcome ELSE $5 END, updated_at = NOW(),
           accepted_at = CASE WHEN $4::varchar = 'accepted' THEN COALESCE(accepted_at, NOW()) ELSE accepted_at END,
           finished_at = CASE WHEN $4::varchar = 'failed' THEN NOW() ELSE finished_at END
         FROM team_agent_offers offer
         WHERE call.call_id = $1 AND offer.offer_id = call.offer_id AND offer.daemon_id = $2 AND offer.owner_user_id = $3
           AND call.state IN ('dispatched', 'accepted', 'uncertain')
           AND ($4::varchar <> 'failed' OR call.accepted_at IS NULL)
         RETURNING call.operation, call.native_session_id, call.provider_request_id, call.quota_reservation_id`,
        [callId, daemonId, ownerUserId, state, reason],
      )
      const call = result.rows[0]
      // Use the locked call, not an earlier read or a daemon-supplied grant.
      // A retry after a crash must see both the terminal call and its settlement.
      if (call?.quota_reservation_id && state === 'failed' && status === 'rejected') {
        const released = await settleRejectedTeamDispatch(client, callId, {
          userId: ownerUserId, daemonId, reservationId: call.quota_reservation_id,
          requestId: call.provider_request_id, operation: call.operation === 'create' ? 'create' : 'resume',
          sessionId: call.native_session_id,
        })
        // A standalone worker has no client sockets. Wake all Relays after commit.
        if (released) await client.query("SELECT pg_notify('team_quota_changed',$1)", [String(ownerUserId)])
      }
      return Boolean(call)
    })
  }

  /** Revisit only an already-persisted terminal of this exact external task.
   * A current-authorized recovery report triggers this; it never invents an event. */
  async reconcileExternalTerminal(daemonId:string,ownerUserId:number,callId:string,remoteTaskId:string,state:'succeeded'|'failed'|'cancelled'):Promise<ProjectedDispatchEvent|null> {
    const terminalState=state==='succeeded'?'completed':state==='cancelled'?'interrupted':'failed'
    const row=(await this.pool.query(`SELECT terminal.payload,terminal.daemon_generation,terminal.materialized_event_id
      FROM collaboration_calls call JOIN team_agent_offers offer ON offer.offer_id=call.offer_id
      JOIN event_inbox terminal ON terminal.session_id=call.native_session_id AND terminal.daemon_id=offer.daemon_id AND terminal.user_id=offer.owner_user_id
      WHERE call.call_id=$1 AND offer.daemon_id=$2 AND offer.owner_user_id=$3 AND offer.provider='agentteams'
        AND call.state='uncertain' AND call.outcome='daemon_disconnected'
        AND terminal.event_type='turn_status' AND terminal.status=2
        AND terminal.payload->>'source_turn_id'=$4 AND terminal.payload->>'turn_status'=$5
      ORDER BY terminal.inbox_id LIMIT 1`,[callId,daemonId,ownerUserId,remoteTaskId,terminalState])).rows[0]
    if(!row)return null
    return this.projectDaemonEvent(daemonId,ownerUserId,row.payload,Number(row.daemon_generation),row.materialized_event_id===null?null:Number(row.materialized_event_id))
  }

  async projectDaemonEvent(daemonId: string, ownerUserId: number, message: Record<string, unknown>, daemonGeneration?: number, materializedEventId?: number | null): Promise<ProjectedDispatchEvent | null> {
    const sessionId = typeof message.session_id === 'string' ? message.session_id : ''
    const seq = Number(message.seq)
    if (!sessionId || !Number.isSafeInteger(seq) || seq <= 0) return null
    if (daemonGeneration !== undefined && (!Number.isSafeInteger(daemonGeneration) || daemonGeneration <= 0)) return null
    const projectionKind = dispatchProjectionKind(message)
    if (!projectionKind) return null
    const terminal = dispatchTerminalStatus(message) !== null
    const agentText = projectionKind === 'agent_message'
    const nativeIdentity = [sessionId, daemonId, ownerUserId]
    const activity = dispatchActivityStatus(message)
    if (agentText || activity) {
      const probe = await this.pool.query<{ found: boolean }>(
        `SELECT EXISTS (SELECT 1 ${activeNativeCall}) AS found`, nativeIdentity,
      )
      if (!probe.rows[0].found) return null
    }
    return this.transaction(async client => {
      let call = (await client.query(
        `SELECT call.*, offer.owner_user_id, offer.daemon_id, offer.provider
         ${activeNativeCall}
         ORDER BY call.dispatched_at DESC LIMIT 1 FOR UPDATE OF call`, nativeIdentity,
      )).rows[0]
      if (!call && terminal && message.type === 'turn_status' && Number.isSafeInteger(daemonGeneration)) {
        // A disconnect is uncertainty about transport, not proof of native
        // failure. Recover only from the persisted original turn, with its
        // accepted dispatch receipt preceding this exact terminal in the same
        // trusted daemon generation. Canonical inbox rows may belong to an older
        // generation after deduplication: ordering comes from transport receipts.
        // Never infer completion from live status,
        // replayed history, an older turn, or an unaccepted dispatch.
        const recovered = (await client.query(
          `SELECT call.*, offer.owner_user_id, offer.daemon_id, offer.provider,
                  receipt.payload AS recovery_receipt
           FROM collaboration_calls call JOIN team_agent_offers offer ON offer.offer_id=call.offer_id
           JOIN event_inbox terminal ON terminal.session_id=call.native_session_id
             AND terminal.daemon_id=offer.daemon_id AND terminal.user_id=offer.owner_user_id
             AND terminal.daemon_generation=$4 AND terminal.seq=$5
             AND terminal.event_type='turn_status' AND terminal.status IN (1,2) AND terminal.payload=$6::jsonb
           JOIN LATERAL (
             SELECT r.payload,received.seq FROM event_inbox_receipt received
             JOIN event_inbox r ON r.inbox_id=received.inbox_id
             WHERE r.session_id=call.native_session_id AND r.daemon_id=offer.daemon_id
               AND r.user_id=offer.owner_user_id AND received.daemon_id=offer.daemon_id
               AND received.daemon_generation=terminal.daemon_generation
               AND received.seq<terminal.seq AND r.event_type='collaboration_dispatch_receipt' AND r.status=2
               AND r.payload->>'status'='accepted' AND r.payload->'collaboration'->>'call_id'=call.call_id
             ORDER BY received.seq DESC LIMIT 1
           ) receipt ON TRUE
           WHERE call.native_session_id=$1 AND offer.daemon_id=$2 AND offer.owner_user_id=$3
             AND call.state='uncertain' AND call.outcome='daemon_disconnected' AND call.accepted_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM event_inbox_receipt received_earlier
                 JOIN event_inbox earlier ON earlier.inbox_id=received_earlier.inbox_id
               WHERE earlier.session_id=terminal.session_id
                 AND earlier.daemon_id=terminal.daemon_id AND earlier.user_id=terminal.user_id
                 AND received_earlier.daemon_id=terminal.daemon_id
                 AND received_earlier.daemon_generation=terminal.daemon_generation
                 AND received_earlier.seq>receipt.seq AND received_earlier.seq<terminal.seq
                 AND earlier.event_type='turn_status'
                 AND COALESCE(earlier.payload->>'turn_status',earlier.payload->>'status') IN ('completed','failed','interrupted','abandoned')
             )
           ORDER BY call.dispatched_at DESC LIMIT 1 FOR UPDATE OF call`,
          [sessionId, daemonId, ownerUserId, daemonGeneration, seq, JSON.stringify(message)],
        )).rows[0]
        if (recovered && dispatchAuthorizationMatches(recovered, recovered.recovery_receipt?.collaboration, daemonId, ownerUserId)) call = recovered
      }
      if (!call) return null
      // DSH replays native history after restart with new transport sequences,
      // while new turns can reuse the previous process's sequences. Use native
      // identity across generations. Every provider's transport sequences can
      // restart at one, so transport identity includes the trusted generation.
      const nativeEventId = typeof message.event_id === 'string' ? message.event_id : ''
      const projectionKey = call.provider === 'dsh'
        ? `dsh:${createHash('sha256').update(JSON.stringify([daemonId, sessionId,
          nativeEventId ? ['native', nativeEventId] : ['transport', daemonGeneration ?? 0, seq],
        ])).digest('hex')}`
        : daemonGeneration === undefined ? `${daemonId}:${seq}` : `transport:${daemonId}:${daemonGeneration}:${seq}`
      // A reconnect can replay an old turn after a new call is dispatched to
      // the same native session. Sequence identity belongs to the daemon,
      // so an event already projected for any earlier call must stay there.
      const legacyKey = call.provider !== 'dsh' && daemonGeneration !== undefined ? `${daemonId}:${seq}` : null
      // The pre-upgrade key is trustworthy only with its original durable
      // generation. Coalesced activity needs the same replay protection as
      // visible events, including across native-thread continuations.
      const duplicate = await client.query(`
        SELECT 1 FROM (
          SELECT request_id,created_at FROM collaboration_events
            WHERE team_session_id=$1 AND request_id IN ($2,$3) AND call_id IS NOT NULL
          UNION ALL
          SELECT request_id,created_at FROM team_activity_receipts
            WHERE team_session_id=$1 AND request_id IN ($2,$3)
        ) seen
        WHERE seen.request_id=$2 OR (seen.request_id=$3 AND EXISTS (
          SELECT 1 FROM event_inbox i WHERE i.daemon_id=$4 AND i.user_id=$5
            AND i.daemon_generation=$6 AND i.seq=$7 AND i.session_id=$8 AND i.received_at<=seen.created_at
        )) LIMIT 1`, [call.team_session_id, projectionKey, legacyKey, daemonId, ownerUserId, daemonGeneration ?? null, seq, sessionId])
      if (duplicate.rowCount) return null

      // The Call row is locked. Inspect its latest event (not the group's),
      // including text and waits, so a return to an earlier state is visible.
      // Unknown tools share a fallback label but may be different operations.
      if (activity && activity !== 'using_tool') {
        const merged = await client.query(`
          INSERT INTO team_activity_receipts(team_session_id,request_id)
          SELECT $1,$2 FROM (
            SELECT kind,content FROM collaboration_events
            WHERE team_session_id=$1 AND call_id=$3 ORDER BY event_seq DESC LIMIT 1
          ) last_event WHERE kind='status' AND content=$4`,
          [call.team_session_id, projectionKey, call.call_id, activity])
        if (merged.rowCount) return null
      }
      const sequence = await client.query<{ latest_event_seq: string }>(
        `UPDATE collaboration_sessions SET latest_event_seq = latest_event_seq + 1, updated_at = NOW()
         WHERE team_session_id = $1 RETURNING latest_event_seq`, [call.team_session_id],
      )
      const digest = createHash('sha256').update(`${call.call_id}:${projectionKey}`).digest('hex').slice(0, 32)
      // Never copy private terminal diagnostics into the shared stream.
      const content = agentText ? String(message.text) : activity ?? dispatchTerminalStatus(message) ?? 'waiting_owner'
      // This ID comes from Relay materialization, never from daemon payload.
      const linkSource = agentText || message.type === 'approval_request'
      const source = linkSource && Number.isSafeInteger(materializedEventId) && materializedEventId! > 0
        ? (await client.query(`SELECT id FROM events WHERE id=$1 AND session_id=$2 AND event_type=$3`, [materializedEventId, sessionId, message.type])).rows[0]?.id ?? null
        : null
      // Derive the public reply link exclusively from the frozen run or explicitly
      // referenced two-person question. The daemon cannot select another room's event.
      const peer = agentText && call.role_snapshot && call.execution_mode === 'discussion'
        ? (await client.query(
          `SELECT answer.event_id, answer.event_seq
           FROM collaboration_events prompt
           LEFT JOIN collaboration_runs run ON run.run_id=$3
           JOIN collaboration_calls other ON other.team_session_id=prompt.team_session_id
             AND other.offer_id<>$4 AND other.state='completed' AND (
               (run.strategy='peer_review_v1' AND $5::int IN (3,4) AND other.run_id=run.run_id
                 AND other.run_step=5-$5::int)
               OR ($3 IS NULL AND prompt.target_mode='readonly_offer'
                 AND jsonb_array_length(prompt.target_offer_ids)=2
                 AND prompt.target_offer_ids ? other.offer_id AND other.event_id=prompt.reference_event_id))
           JOIN collaboration_events answer ON answer.call_id=other.call_id AND answer.kind='agent_message'
             AND answer.team_session_id=prompt.team_session_id AND answer.author_offer_id=other.offer_id
           WHERE prompt.event_id=$1 AND prompt.team_session_id=$2
           ORDER BY answer.event_seq LIMIT 1`,
          [call.event_id, call.team_session_id, call.run_id, call.offer_id, call.run_step],
        )).rows[0] : undefined
      const inserted = await client.query(
        `INSERT INTO collaboration_events
          (event_id, team_session_id, event_seq, kind, author_offer_id, call_id, content, request_id, native_source_event_id,
           reference_event_id, reference_event_seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [`cev_${digest}`, call.team_session_id, Number(sequence.rows[0].latest_event_seq), agentText ? 'agent_message' : 'status',
          call.offer_id, call.call_id, content, projectionKey, source, peer?.event_id ?? null, peer?.event_seq ?? null],
      )
      if (!terminal && !activity) {
        await client.query(`UPDATE collaboration_calls SET outcome = $2, updated_at = NOW() WHERE call_id = $1`,
          [call.call_id, agentText ? null : 'waiting_owner'])
      }
      if (terminal) {
        const completed = content === 'completed'
        await client.query(
          `UPDATE collaboration_calls SET state = $2, outcome = $3, finished_at = NOW(), updated_at = NOW() WHERE call_id = $1`,
          [call.call_id, completed ? 'completed' : 'failed', content],
        )
        if (call.code_workspace && message.type === 'turn_status') await client.query(`UPDATE team_code_workspace_leases
          SET terminal_receipt=jsonb_build_object('phase',$2::text,'at',clock_timestamp())
          WHERE call_id=$1 AND terminal_receipt IS NULL`,[call.call_id,completed?'completed':'failed'])

        await this.memorySources?.projectCompletedCall(
          client,
          call.call_id,
          teamEventView(inserted.rows[0]),
        )
      }
      const participants = await client.query<{ user_id: number }>(
        `SELECT user_id FROM collaboration_session_participants WHERE team_session_id = $1 AND state = 'active'`, [call.team_session_id],
      )
      return { event: teamEventView({ ...inserted.rows[0], prompt_event_id: terminal && content === 'completed' ? call.event_id : undefined }), participantUserIds: participants.rows.map(row => Number(row.user_id)) }
    })
  }
}

import type pg from 'pg'
import type { ClaimedDispatch } from './dispatch-repository.js'
import { supportsProviderContext, CODEX_FRESH_TEAM_CONTEXT } from './agent-offers.js'

export function dispatchCommand(call: ClaimedDispatch) {
  return {
    type: call.nativeSessionId ? 'collaboration_user_message' : 'collaboration_session_create',
    session_id: call.nativeSessionId ?? undefined,
    agent: call.provider,
    content: call.content,
    request_id: call.providerRequestId,
    msg_id: call.callId,
    collaboration: call.authorization,
  }
}

// Both callers hold the room, call, binding and offer through transaction end.
// Reconstruct authority from the durable graph; a matching provider is insufficient.
export async function lockNativeContinuation(db: pg.PoolClient, call: ClaimedDispatch, grantHash?: string) {
  const a = call.authorization
  if (!call.nativeSessionId || a.operation !== 'message' || a.call_id !== call.callId ||
      call.providerRequestId !== 'team-' + call.callId || a.protocol_version !== 1) return false
  const sending = grantHash !== undefined
  const {rows:[row]} = await db.query(`
    SELECT c.*, o.daemon_id, o.owner_user_id, d.collaboration_capabilities AS caps,
      b.revision AS live_binding, o.revision AS live_offer, o.role_name,
      b.applied_config,b.applied_revision,b.config_capability_revision,
      COALESCE(r.initiator_user_id,e.author_user_id) AS actor
    FROM collaboration_calls c
    JOIN collaboration_sessions room ON room.team_session_id=c.team_session_id AND room.state='active'
    JOIN collaboration_teams t ON t.team_id=room.team_id AND t.state='active'
    JOIN collaboration_events e ON e.event_id=c.event_id AND e.team_session_id=room.team_session_id
    LEFT JOIN collaboration_runs r ON r.run_id=c.run_id
    JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.state='active'
      AND b.team_session_id=room.team_session_id AND b.offer_id=c.offer_id
    JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.team_id=t.team_id
      AND o.owner_user_id=b.owner_user_id AND o.state='active'
    JOIN daemons d ON d.user_id=o.owner_user_id AND d.daemon_id=o.daemon_id AND d.status='online'
    JOIN sessions s ON s.session_id=b.native_session_id AND s.daemon_id=d.daemon_id
      AND s.user_id=d.user_id AND s.agent_type=o.provider
    JOIN collaboration_team_memberships m ON m.team_id=t.team_id AND m.user_id=COALESCE(r.initiator_user_id,e.author_user_id)
    JOIN collaboration_team_memberships owner ON owner.team_id=t.team_id AND owner.user_id=o.owner_user_id
    JOIN collaboration_session_participants p ON p.team_session_id=room.team_session_id AND p.user_id=m.user_id
    WHERE c.call_id=$1 AND c.state=$2 AND c.code_workspace IS NULL AND c.team_session_id=$3
      AND b.binding_id=$4 AND o.offer_id=$5 AND o.provider=$6 AND s.session_id=$7
      AND e.content=$8 AND m.state='active' AND m.role<>'viewer' AND p.state='active'
      AND owner.state='active' AND owner.role<>'viewer'
      AND s.archived_at IS NULL AND s.sync_stopped_at IS NULL AND s.team_pause_request IS NULL
      AND s.content_state NOT IN ('deleting','deleted') AND NOT COALESCE(s.is_subagent,false)
      AND s.parent_session_id IS NULL AND s.source='daemon' AND s.control_mode='managed'
      AND NOT EXISTS (SELECT 1 FROM deleted_sessions WHERE session_id=s.session_id)
      AND NOT EXISTS (SELECT 1 FROM session_aliases WHERE old_session_id=s.session_id)
      -- A binding pointing at another personal thread on the same owner/host
      -- must not confer Team authority. Confirm the last mapped call as well.
      AND s.session_id=(
        SELECT prior.native_session_id FROM collaboration_calls prior
        WHERE prior.binding_id=b.binding_id AND prior.team_session_id=room.team_session_id
          AND prior.offer_id=o.offer_id AND prior.call_id<>c.call_id
          AND prior.native_session_id IS NOT NULL AND prior.code_workspace IS NULL
          AND prior.state IN ('completed','failed')
        ORDER BY prior.created_at DESC,prior.call_id DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM collaboration_session_agent_bindings other
        WHERE other.native_session_id=s.session_id AND other.binding_id<>b.binding_id AND other.state='active')
      AND NOT EXISTS (SELECT 1 FROM collaboration_calls other WHERE other.native_session_id=s.session_id
        AND other.code_workspace IS NOT NULL)
    FOR SHARE OF c,room,t,e,b,o,d,s,m,owner,p`,
    [call.callId,sending?'dispatched':'pending',a.team_session_id,a.binding_id,a.offer_id,call.provider,call.nativeSessionId,call.content])
  if (!row || row.daemon_id!==a.daemon_id || Number(row.owner_user_id)!==a.owner_user_id ||
      Number(row.live_binding)!==a.binding_revision || Number(row.live_offer)!==a.offer_revision ||
      (row.execution_mode ?? undefined)!==a.execution_mode || (row.run_id ?? null)!==call.runId) return false
  const caps = row.caps
  if (!Array.isArray(caps) || !caps.includes('team_collaboration_dispatch_v1') ||
      !caps.includes('team_collaboration_context_v1') || !supportsProviderContext(call.provider,caps) ||
      (call.provider==='codex' && caps.includes(CODEX_FRESH_TEAM_CONTEXT)) ||
      (call.provider==='dsh' && !caps.includes('team_collaboration_dsh_v1')) ||
      (a.delivery && !caps.includes('team_task_delivery_v1')) ||
      (a.delivery?.attempt_id && !caps.includes('team_task_steps_v1'))) return false
  if (call.runId) {
    const run = (await db.query(`SELECT strategy FROM collaboration_runs WHERE run_id=$1 AND team_session_id=$2
      AND state='running' AND NOT stop_requested AND deadline_at>clock_timestamp()
      AND calls_used BETWEEN $3 AND (budget->>'max_calls')::int AND mode IS NOT DISTINCT FROM $4
      AND (mode IS NULL OR participant_offer_ids ? $5) FOR SHARE`,
      [call.runId,a.team_session_id,row.run_step,row.execution_mode,a.offer_id])).rows[0]
    if (!run || (run.strategy==='peer_review_v1' && (!row.role_name || a.execution_mode!=='discussion'))) return false
  }
  if (['discussion','review'].includes(row.execution_mode) &&
      (!row.config_hash || !['read_only','read-only'].includes(a.requested_config?.permission_profile ?? ''))) return false
  if (row.config_hash && (row.config_hash!==a.config_hash || Number(row.config_revision)!==a.config_revision ||
      Number(row.applied_revision)!==a.config_revision || row.config_capability_revision!==a.capability_revision ||
      !await configMatches(db,call))) return false
  if (!sending) return !row.provider_request_id && !row.quota_reservation_id
  if (row.operation!=='message' || row.provider_request_id!==call.providerRequestId ||
      row.native_session_id!==call.nativeSessionId || Number(row.binding_revision)!==a.binding_revision ||
      Number(row.offer_revision)!==a.offer_revision) return false
  const params = [row.quota_reservation_id,a.owner_user_id,a.daemon_id,call.nativeSessionId,call.providerRequestId,grantHash,call.callId]
  const key = 'id=$1 AND user_id=$2 AND daemon_id=$3 AND session_id=$4 AND request_id=$5 AND command_hash=$6 AND msg_id=$7 AND expires_at>clock_timestamp()'
  return Boolean((await db.query(`SELECT 1 FROM session_message_admissions WHERE ${key}
    AND state='issued' AND claimed_outcome IS NULL FOR SHARE`,params)).rowCount ||
    (await db.query(`SELECT 1 FROM quota_reservations WHERE ${key} AND state='pending' AND operation='resume' FOR SHARE`,params)).rowCount)
}

async function configMatches(db:pg.PoolClient, call:ClaimedDispatch) {
  return (await db.query(`SELECT 1 FROM collaboration_calls c JOIN collaboration_session_agent_bindings b USING(binding_id)
    WHERE c.call_id=$1 AND c.requested_config=$2::jsonb AND b.applied_config=c.requested_config
      AND c.config_revision=b.config_revision`,[call.callId,JSON.stringify(call.authorization.requested_config)])).rowCount
}

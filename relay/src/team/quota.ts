import type pg from 'pg'
import { accountQuota, currentPolicy } from '../quota-policy.js'
import {
  reserveConcurrentSessionInTransaction, settleQuotaReservation,
  type QuotaDecision, type QuotaReservationBinding,
} from '../quota.js'
import {
  admitSessionMessageInTransaction, claimContinueAdmissionOutcome, completeContinueAdmission, recoverContinueAdmission,
} from '../session-message-admissions.js'
import type { ClaimedDispatch } from './dispatch-repository.js'

const active = "('dispatched','accepted','uncertain')"
export async function deferCall(client: pg.PoolClient, call: string, reason: string) {
  await client.query(
    `UPDATE collaboration_calls SET outcome=$2,quota_waited_at=COALESCE(quota_waited_at,now()),
    quota_retry_at=now()+interval '2 seconds',updated_at=CASE WHEN outcome IS DISTINCT FROM $2 THEN now() ELSE updated_at END
    WHERE call_id=$1 AND state='pending'`,
    [call, reason],
  )
  return null
}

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

// Only an unsent command or a definite rejection can undo a dispatch.
// A live continuation has a message admission instead of a resume reservation.
export async function settleRejectedTeamDispatch(
  db: Pick<pg.Pool, 'query'>,
  callId: string,
  binding: QuotaReservationBinding,
): Promise<boolean> {
  if (binding.operation === 'create') {
    return binding.sessionId === null && (await settleQuotaReservation(db, binding, 'session_create_failed')).changed
  }
  if (!binding.sessionId) return false
  const { userId, daemonId, sessionId, requestId } = binding
  const admission = await recoverContinueAdmission(db, { userId, daemonId, sessionId, requestId }, callId, 'rejected')
  if (admission) {
    if (admission.id !== binding.reservationId) return false
    await claimContinueAdmissionOutcome(db, admission, 'rejected')
    await completeContinueAdmission(db, admission, 'rejected')
    return admission.state !== 'completed'
  }
  return (await settleQuotaReservation(db, binding, 'session_active')).changed
}

export async function reserveTeamCall(client: pg.PoolClient, call: ClaimedDispatch, creator: number) {
  const { callId, authorization: auth, nativeSessionId } = call
  const owner = auth.owner_user_id
  // One transaction owns the room, binding, and both user budgets. Nobody
  // sends a command before its session reservation and call state commit.
  for (const id of [...new Set([owner, creator])].sort((a, b) => a - b))
    await client.query('SELECT pg_advisory_xact_lock($1)', [id])
  const policy = await currentPolicy(client)
  const user = await accountQuota(client, owner, policy)
  const room = creator === owner ? user : await accountQuota(client, creator, policy)
  const { maxConcurrentTeamSessions: groups, maxParallelAgentsPerTeamSession: parallel } = room.enforced
  if (groups !== null || parallel !== null) {
    const {
      rows: [counts],
    } = await client.query(
      `SELECT count(DISTINCT s.team_session_id)::int AS groups,
      count(DISTINCT c.binding_id) FILTER(WHERE c.team_session_id=$2)::int AS parallel
      FROM collaboration_sessions s JOIN collaboration_calls c USING(team_session_id)
      WHERE s.creator_user_id=$1 AND c.state IN ${active}`,
      [creator, auth.team_session_id],
    )
    if (groups !== null && !counts.parallel && counts.groups >= groups)
      return deferCall(client, callId, 'quota_chats')
    if (parallel !== null && counts.parallel >= parallel) return deferCall(client, callId, 'quota_parallel')
  }
  if (
    nativeSessionId &&
    (
      await client.query(
        'SELECT 1 FROM sessions WHERE user_id=$1 AND session_id=$2 AND team_pause_request IS NOT NULL',
        [owner, nativeSessionId],
      )
    ).rowCount
  )
    return deferCall(client, callId, 'quota_confirm')
  const input = {
    userId: owner,
    daemonId: auth.daemon_id,
    requestId: call.providerRequestId,
    limit: user.enforced.maxConcurrentSessions,
  }
  let decision: QuotaDecision
  if (!nativeSessionId) {
    decision = await reserveConcurrentSessionInTransaction(client, {
      ...input,
      operation: 'create',
      agentType: call.provider,
      cwd: 'team-binding:' + auth.binding_id,
    })
  } else {
    const admission = await admitSessionMessageInTransaction(client, {
      ...input,
      sessionId: nativeSessionId,
      command: dispatchCommand(call),
    })
    if (admission.kind === 'conflict' || admission.kind === 'forbidden') {
      await client.query(
        `UPDATE collaboration_calls SET state='blocked',outcome=$2,finished_at=now(),updated_at=now()
        WHERE call_id=$1`,
        [callId, admission.kind === 'conflict' ? 'admission_conflict' : (admission.reason ?? 'session_not_found')],
      )
      return null
    }
    decision =
      admission.kind === 'resume'
        ? admission.decision
        : {
            allowed: true,
            reservationId: admission.admission.id,
            expiresAt: admission.admission.expiresAt.getTime(),
            reused: admission.reused,
          }
  }
  if (!decision.allowed) {
    if (decision.reason === 'concurrent_session_quota_exceeded') return deferCall(client, callId, 'quota_sync')
    await client.query(
      "UPDATE collaboration_calls SET state='blocked',outcome=$2,finished_at=now(),updated_at=now() WHERE call_id=$1",
      [callId, decision.reason],
    )
    return null
  }
  return decision
}

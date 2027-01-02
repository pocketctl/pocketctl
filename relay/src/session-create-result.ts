import { createHash } from 'node:crypto'
import type pg from 'pg'

type SessionCreateResult = { request_id: string; daemon_id: string } & (
  | { type: 'session_created'; session_id: string; reason?: never }
  | { type: 'session_create_pending'; reason: string; retryable: true; session_id?: never }
  | { type: 'session_create_failed'; reason: string; retryable?: false; dispatched?: false; session_id?: never }
)

export function inconclusiveCreateFailure(reason: unknown): boolean {
  return reason === 'native_session_create_uncertain' || reason === 'duplicate_request'
}

export function sessionCreateFailureLedgerId(userId: number | null, daemonId: string): string {
  const namespace = createHash('sha256').update(JSON.stringify([userId ?? 0, daemonId])).digest('hex').slice(0, 48)
  return `quota-failure:${namespace}`
}

/** Read a durable personal receipt, including pre-upgrade creates stopped after
 * claiming their temporary id. The claim alone is insufficient: an authorized
 * creation event and the live, owned canonical session must agree. */
export async function readSessionCreateResult(pool: Pick<pg.Pool, 'query'>, input: {
  userId: number; daemonId: string; requestId: string; projectId?: string | null; commandHash?: string; reviewOnly?: boolean
}): Promise<SessionCreateResult | null> {
  const reply = { request_id: input.requestId, daemon_id: input.daemonId }
  const { rows } = await pool.query(`SELECT r.operation,r.resource,r.daemon_id,r.agent_type,r.project_id,r.command_hash,r.state,r.settlement_reason,r.create_failure_reason,
      d.daemon_id IS NOT NULL AS owned_host,
      s.session_id,s.project_id AS session_project,
      (s.source='daemon' AND s.agent_type='codex' AND NOT s.is_subagent
        AND s.content_state NOT IN ('deleting','deleted')) AS review_session,
      CASE WHEN s.created_at >= r.created_at AND r.state IN ('pending','uncertain') THEN EXISTS (
        SELECT 1 FROM events e WHERE e.session_id=s.session_id AND e.user_id=r.user_id
          AND e.event_type='session_created' AND NOT e.owner_retired AND e.effect_status IN ('pending','completed')
          AND e.payload->>'request_id'=r.request_id AND e.logical_source_session_id=r.session_id
          AND public.native_event_authority(e.id,r.user_id)->>'sessionId'=s.session_id
      ) END AS confirmed_event
    FROM quota_reservations r
    LEFT JOIN daemons d ON d.daemon_id=r.daemon_id AND d.user_id=r.user_id
    LEFT JOIN sessions s ON s.user_id=r.user_id AND s.daemon_id=d.daemon_id AND
      s.session_id=public.native_session_authority(r.session_id,r.user_id,r.daemon_id)->>'sessionId'
    WHERE r.user_id=$1 AND r.request_id=$2`, [input.userId,input.requestId])
  const row = rows[0]
  if (!row || (input.reviewOnly && row.agent_type !== 'codex')) return null
  if (!row.owned_host || row.resource !== 'concurrent_session' || row.operation !== 'create'
    || row.daemon_id !== input.daemonId || (input.projectId !== undefined && row.project_id !== input.projectId)
    || (input.commandHash !== undefined && row.command_hash !== input.commandHash)) {
    return { ...reply, type: 'session_create_failed', reason: 'quota_reservation_binding_conflict', retryable: false }
  }
  if (row.session_id && row.session_project === row.project_id && ((row.state === 'settled' && row.settlement_reason === 'session_created')
    || (!input.reviewOnly && row.confirmed_event))) {
    if (input.reviewOnly && !row.review_session) return null
    return { ...reply, type: 'session_created', session_id: String(row.session_id) }
  }
  if (row.state === 'settled') {
    if (row.settlement_reason === 'session_create_failed' && row.create_failure_reason === 'unavailable_before_dispatch') {
      return { ...reply, type: 'session_create_failed', reason: 'daemon_offline', dispatched: false }
    }
    if (row.settlement_reason === 'session_create_failed') {
      let reason: string | undefined = row.create_failure_reason || (row.command_hash ? 'session_create_failed' : undefined)
      if (!reason) {
        // Before compact terminal reasons were recorded, a settled legacy
        // failure may have been an ambiguous duplicate. Require its own event.
        const saved = await pool.query(`SELECT payload->>'reason' AS reason FROM events
          WHERE session_id=$1 AND user_id=$2 AND event_type='session_create_failed' AND NOT owner_retired
            AND payload->>'request_id'=$3 AND effect_status IN ('pending','completed') LIMIT 2`,
          [sessionCreateFailureLedgerId(input.userId,input.daemonId),input.userId,input.requestId])
        if (saved.rows.length === 1) reason = saved.rows[0].reason
      }
      if (reason && !inconclusiveCreateFailure(reason)) {
        return { ...reply, type: 'session_create_failed', reason, retryable: false }
      }
    }
    if (['session_created','session_expired','user_deleted','daemon_deleted','reconciled'].includes(row.settlement_reason)) {
      return { ...reply, type: 'session_create_failed', reason: 'session_unavailable', retryable: false }
    }
  }
  return { ...reply, type: 'session_create_pending', reason: 'request_in_progress', retryable: true }
}

/** Resolve a missed rename for read-only detail navigation. Both the historical
 * edge and the current host must belong to the authenticated owner. */
export async function readOwnedSessionRename(pool: Pick<pg.Pool, 'query'>, userId: number, oldId: string) {
  return (await pool.query<{session_id: string; daemon_id: string}>(`SELECT s.session_id,s.daemon_id
    FROM session_aliases a JOIN sessions s ON s.session_id=public.native_session_authority(a.old_session_id,$2,a.request_daemon_id)->>'sessionId'
    JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
    WHERE a.old_session_id=$1 AND a.owner_user_id=$2 AND NOT a.blocked
      AND s.user_id=$2 AND s.daemon_id=a.request_daemon_id AND s.content_state NOT IN ('deleting','deleted')
      AND NOT EXISTS (SELECT 1 FROM deleted_sessions t WHERE t.session_id=s.session_id)`, [oldId,userId])).rows[0]
}

export async function readSessionMetadata<T>(pool: Pick<pg.Pool, 'query'>, userId: number, sessionId: string,
  read: (id: string) => Promise<T | undefined>): Promise<T | undefined> {
  const direct = await read(sessionId)
  if (direct) return direct
  const renamed = await readOwnedSessionRename(pool, userId, sessionId)
  return renamed ? read(renamed.session_id) : undefined
}

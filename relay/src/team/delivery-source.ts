import {requireCodeGrant} from './code-step.js'
import type pg from 'pg'
import { TeamRepositoryError } from './repository.js'

// These queries join the source Call (c), its binding (b), and its offer (o).
// A fresh Codex claim starts with a NULL native ID. Only its authenticated
// registration fills in the successor. Check every hop up to the live binding
// so an incomplete rotation or unrelated replacement cannot authorize bytes.
export const deliveryNativeBindingMatches = `(
  b.native_session_id = c.native_session_id OR (
    o.provider = 'codex' AND c.native_session_id IS NOT NULL AND b.native_session_id IS NOT NULL AND EXISTS (
      WITH RECURSIVE handoff(native_session_id, dispatched_at) AS (
        SELECT c.native_session_id, COALESCE(c.dispatched_at,c.created_at)
        UNION
        SELECT next.native_session_id,next.dispatched_at
        FROM handoff h JOIN collaboration_calls next ON next.previous_native_session_id = h.native_session_id
        WHERE next.binding_id = c.binding_id AND next.binding_revision = c.binding_revision
          AND next.offer_id = c.offer_id AND next.offer_revision = c.offer_revision AND next.team_session_id = c.team_session_id
          AND next.codex_fresh_thread AND next.operation = 'create' AND next.code_workspace IS NULL
          AND next.native_session_id IS NOT NULL AND next.native_session_id <> h.native_session_id
          AND next.dispatched_at >= h.dispatched_at
      ) SELECT 1 FROM handoff WHERE native_session_id = b.native_session_id
    )
  )
)`

/** Freeze publication authority for this transaction, not just at job polling.
 * Published Team copies have their own lifetime; this gate applies to new bytes
 * and new publication only. Read/receipt APIs never resurrect the private source. */
export async function requireDeliverySource(db: Pick<pg.PoolClient, 'query'>, taskId: string, teamId: string, actor: number, callId: string, specRevision: number) {
  let source
  try {
    source = (await db.query(`SELECT c.*,d.agents,o.provider,o.owner_user_id,o.daemon_id,o.state AS offer_state,o.revision AS current_offer_revision,
        b.state AS binding_state,b.revision AS current_binding_revision,${deliveryNativeBindingMatches} AS native_binding_matches,
        s.state AS session_state
      FROM collaboration_calls c
      JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.team_id=$2
      JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=o.owner_user_id
      JOIN collaboration_sessions s ON s.team_session_id=c.team_session_id AND s.team_id=$2
      JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.team_session_id=c.team_session_id
        AND b.offer_id=c.offer_id AND b.owner_user_id=o.owner_user_id
      JOIN team_call_delivery_specs f ON f.call_id=c.call_id AND f.task_id=c.task_id AND f.spec_revision=$4
      WHERE c.call_id=$1 AND c.task_id=$3 FOR SHARE OF c,o,s,b,d NOWAIT`, [callId,teamId,taskId,specRevision])).rows[0]
  } catch (error) {
    // Dispatch/binding mutations take a different lock order. Never wait while
    // holding the task lock: let the caller retry its unchanged original intent.
    if ((error as {code?: string}).code === '55P03') throw new TeamRepositoryError('source_busy', 'delivery source is changing; retry original request')
    throw error
  }
  if (!source || Number(source.owner_user_id) !== actor) throw new TeamRepositoryError('offer_owner_required', 'only the source Agent owner can publish its delivery')
  if (source.state !== 'completed' || source.session_state !== 'active' || source.offer_state !== 'active' || source.binding_state !== 'active'
      || !['create','message'].includes(source.operation) || !source.native_session_id || (!source.code_workspace && !source.native_binding_matches)
      || Number(source.offer_revision) !== Number(source.current_offer_revision) || Number(source.binding_revision) !== Number(source.current_binding_revision)) {
    throw new TeamRepositoryError('invalid_state', 'delivery source is no longer authorized')
  }
  if(source.code_workspace) requireCodeGrant(source.code_workspace,source.agents,source.provider,teamId,source.offer_id)
  // Same fence as manual/lifecycle deletion; a missing session row can simply
  // mean the native session has not synchronized, but a tombstone is definitive.
  const fence = (await db.query('SELECT pg_try_advisory_xact_lock(1885566061,hashtext($1)) AS held', [source.native_session_id])).rows[0]
  if (!fence?.held) throw new TeamRepositoryError('source_busy', 'source session lifecycle is changing')
  const unavailable = (await db.query(`SELECT 1 FROM deleted_sessions WHERE session_id=$1
    UNION ALL SELECT 1 FROM sessions WHERE session_id=$1 AND
      (user_id IS DISTINCT FROM $2 OR daemon_id IS DISTINCT FROM $3 OR content_state IN ('deleting','deleted')) LIMIT 1`,
    [source.native_session_id,actor,source.daemon_id])).rows[0]
  if (unavailable) throw new TeamRepositoryError('invalid_state', 'source session is no longer available for publication')
  return source
}

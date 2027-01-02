import type pg from 'pg'
import { verifiesInput } from '../session-handoff/native.js'
import type { MaterializationInput } from './types.js'

// Only the durable worker can park a receipt. A caller without a claimed
// inbox row must still reject an incomplete proof synchronously.
export class ReviewInputPending extends Error {}

// A remote review consumes a one-time dispatch challenge, never a resume
// reservation. This is historical evidence only. It grants no read, action,
// subscription or settlement, even if a reconnect delivers it after expiry.
export async function witnessedReviewReceipt(pool: pg.Pool, input: MaterializationInput) {
  const { payload: p, userId, daemonId, sessionId } = input
  if (input.eventType !== 'user_message_receipt' || !sessionId || !userId ||
      p.receipt_version !== 2 || p.status !== 'accepted' || p.evidence !== 'native_ack' ||
      input.context?.reservationId || input.context?.quotaOperation || input.context?.admission ||
      p.reason || p.reservation_id || (p.actor_scope ?? 'root') !== 'root' ||
      p.session_id !== sessionId || (p.daemon_id != null && p.daemon_id !== daemonId) ||
      typeof p.request_id !== 'string' || !p.request_id || p.msg_id !== p.request_id ||
      typeof p.turn_id !== 'string' || !p.turn_id) return false

  // Match both pinned rows to current ownership, not to current connections.
  // Require one native input; an issued or even spent ticket alone is insufficient.
  const {rows} = await pool.query(`
    SELECT h.record, h.runtime_binding->'remoteDispatch' AS pin, e.id AS echo_id, e.effect_status, e.payload
    FROM session_handoffs h
    JOIN sessions s ON s.id::text=h.source_row AND s.user_id=h.user_id
      AND s.session_id=h.record#>>'{source,session_id}' AND s.daemon_id=h.record#>>'{source,daemon_id}'
    JOIN sessions t ON t.id::text=h.record#>>'{target,row}' AND t.user_id=h.user_id
      AND t.session_id=$3 AND t.daemon_id=$4
    LEFT JOIN events e ON e.session_id=t.session_id AND e.user_id=h.user_id
      AND e.logical_source_session_id=t.session_id AND NOT e.owner_retired
      AND e.event_type='user_text'
      AND (e.payload->>'request_id'=$2 OR e.payload->>'msg_id'=$2 OR e.payload->>'event_id'='native-input:'||$2)
    WHERE h.user_id=$1 AND h.request_id=$2 AND h.source_row=h.record#>>'{source,row}'
      AND h.file_pin IS NULL AND h.workspace_pin IS NULL
      AND s.source='terminal' AND t.source='daemon' AND s.daemon_id<>t.daemon_id
      AND s.agent_type='codex' AND t.agent_type='codex'
      AND s.control_mode='managed' AND t.control_mode='managed'
      AND NOT coalesce(s.is_subagent,false) AND NOT coalesce(t.is_subagent,false)
      AND s.parent_session_id IS NULL AND t.parent_session_id IS NULL
      AND s.content_state NOT IN ('deleting','deleted') AND t.content_state NOT IN ('deleting','deleted')
    LIMIT 2`, [userId,p.request_id,sessionId,daemonId])
  if (rows.length !== 1) return false
  const {record:r,pin,payload:echo}=rows[0]
  if (pin?.state !== 'authorized' || pin.user !== userId || pin.request_id !== p.request_id ||
      r.request_id !== p.request_id || r.operation !== 'deliver' || r.mode !== 'review' ||
      !['waiting','result_unknown','accepted'].includes(r.phase) ||
      (r.received_turn_id && r.received_turn_id !== p.turn_id) ||
      !pin.grant || pin.grant !== r.policy || pin.preview_sha256 !== r.preview_sha256 ||
      pin.submission !== r.submission || r.daemon_id !== daemonId || r.runtime !== r.target?.revision ||
      r.target?.daemon_id !== daemonId || r.target?.session_id !== sessionId ||
      ![pin.version,pin.submission,pin.fence,pin.preview_sha256].every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x))) return false
  for (const key of ['source','target']) {
    const end=pin[key]
    if (!end?.connection || !end.generation || !end.proof ||
        !['row','session_id','daemon_id','revision'].every(k=>end[k] && end[k]===r[key]?.[k])) return false
  }
  if (pin.source.connection === pin.target.connection || pin.source.generation === pin.target.generation) return false
  // No quota action or canonical receipt until the matching input is durable.
  // A conflicting witness is a denial, not another reason to wait.
  if (rows[0].echo_id == null) {
    if (input.inboxId > 0) throw new ReviewInputPending()
    return false
  }
  const matches = !!echo && !echo.secret && !echo.redacted && !echo.agent_id && !echo.is_subagent &&
    (echo.actor_scope ?? 'root') === 'root' && (!echo.daemon_id || echo.daemon_id===daemonId) &&
    (!echo.session_id || echo.session_id===sessionId) &&
    verifiesInput(sessionId,p.request_id,p.turn_id,pin.preview_sha256,echo)
  if (!matches) return false
  if (rows[0].effect_status === 'pending' && input.inboxId > 0) throw new ReviewInputPending()
  return ['none','completed'].includes(rows[0].effect_status)
}

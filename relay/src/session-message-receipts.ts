import type pg from 'pg'
import { inputConfirmation, inputRecovery } from './metrics.js'

type Status = 'accepted' | 'rejected' | 'unknown'
type Evidence = {
  status?: string; reason?: string; evidence?: string; receipt_version?: number
  turn_id?: string; msg_id?: string; request_id?: string; updated_at?: string
}
export function receiptStatus(p: Evidence): Status {
  if (p.reason === 'evidence_conflict') return 'unknown'
  if (p.receipt_version === 2) {
    if (p.status === 'accepted' && ['native_ack','native_echo'].includes(p.evidence ?? '')) return 'accepted'
    if (p.status === 'rejected' && ['native_rejected','not_written'].includes(p.evidence ?? '')) return 'rejected'
    return 'unknown'
  }
  if (p.evidence === 'write_unconfirmed') return 'unknown'
  if (p.status === 'accepted') return 'accepted'
  if (p.status !== 'rejected') return 'unknown'
  if (/dispatch_failed|disconnected|timeout|execution_failed|native_reply_lost|request_in_progress|timed out|broken pipe|unexpected EOF/i.test(p.reason ?? '') && !['not_written','native_rejected'].includes(p.evidence ?? '')) return 'unknown'
  return 'rejected'
}

// A terminal outcome belongs to this input, not to every input on the Turn.
// Never return arbitrary JSONB fields (in particular prompt/answer/error text).
export function mergeReceipts(request_id: string, records: Evidence[], admission?: string) {
  let best: Evidence | undefined
  let status: Status = 'unknown'
  let conflict = false
  for (const record of records) {
    const next = receiptStatus(record)
    if (record.reason === 'evidence_conflict' || (next !== 'unknown' && status !== 'unknown'
      && (status !== next || (best?.turn_id && record.turn_id && best.turn_id !== record.turn_id)))) conflict = true
    if (!best || (next !== 'unknown' && (status === 'unknown' || (!best.turn_id && record.turn_id)))) {
      best = record
      status = next
    }
  }
  // Reservation completion or session_active cannot prove acceptance of an
  // individual message. Only the matching continue grant records that fact.
  if (admission === 'accepted' || admission === 'rejected') {
    if (status !== 'unknown' && status !== admission) conflict = true
    if (status === 'unknown' && (admission === 'accepted' || !best)) {
      status = admission
      best = undefined
    }
  }
  if (conflict) return {request_id, status:'unknown', reason:'evidence_conflict', receipt_version:2}
  return { request_id, status, reason:best?.reason, evidence:best?.evidence,
    turn_id:best?.turn_id, receipt_version:best?.receipt_version, updated_at:best?.updated_at }
}

export async function readMessageReceipts(pool: pg.Pool, userId: number, session: string, ids: string[]) {
  const result = await pool.query(`
    WITH owned AS (
      SELECT s.session_id,s.user_id,s.daemon_id,s.agent_type FROM sessions s
      JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
      WHERE s.content_state NOT IN ('deleting','deleted') AND s.user_id=$1 AND s.session_id=$2
        AND NOT COALESCE(s.is_subagent,false) AND s.parent_session_id IS NULL
    ), evidence AS MATERIALIZED (
      SELECT e.id,e.created_at,e.event_type,e.payload->>'request_id' AS rid,e.payload->>'msg_id' AS mid,
        jsonb_build_object('status',CASE WHEN e.event_type='user_text' THEN 'accepted' ELSE e.payload->>'status' END,
          'reason',e.payload->>'reason','evidence',CASE WHEN e.event_type='user_text' THEN 'native_echo' ELSE e.payload->>'evidence' END,
          'turn_id',e.payload->>'turn_id','receipt_version',e.payload->'receipt_version','updated_at',e.created_at) AS record
      FROM events e JOIN owned s ON s.session_id=e.session_id
      WHERE (e.payload->>'request_id'=ANY($3::text[]) OR e.payload->>'msg_id'=ANY($3::text[]))
        AND COALESCE(e.payload->>'agent_id','')='' AND COALESCE(e.payload->>'actor_scope','')<>'subagent'
        AND COALESCE(e.payload->>'is_subagent','')<>'true'
        AND (e.event_type='user_message_receipt' OR
          (e.event_type='user_text' AND s.agent_type='codex'
           AND e.payload->>'event_id'='native-input:' || (e.payload->>'msg_id')
           AND COALESCE(e.payload->>'source_turn_id','')<>'' AND COALESCE(e.payload->>'turn_id','')<>''))
    )
    SELECT q.rid, a.outcome, a.issued_at, COALESCE(jsonb_agg(jsonb_strip_nulls(e.record) ORDER BY e.id DESC)
      FILTER (WHERE e.id IS NOT NULL),'[]') AS records
    FROM owned s CROSS JOIN unnest($3::text[]) WITH ORDINALITY q(rid,ord)
    LEFT JOIN session_message_admissions a ON a.user_id=s.user_id AND a.request_id=q.rid
      AND COALESCE(a.canonical_session_id,a.session_id)=s.session_id AND a.daemon_id=s.daemon_id
    LEFT JOIN evidence e ON COALESCE(NULLIF(e.rid,''),e.mid)=q.rid AND (a.id IS NULL OR a.msg_id IS NOT DISTINCT FROM e.mid)
    GROUP BY q.rid,q.ord,a.outcome,a.issued_at ORDER BY q.ord`, [userId,session,ids])
  return result.rows.map(row => {
    const receipt = mergeReceipts(row.rid, row.records, row.outcome)
    inputRecovery.inc({ result: receipt.reason === 'evidence_conflict' ? 'conflict' : receipt.status })
    if (receipt.status !== 'unknown' && receipt.updated_at && row.issued_at) {
      const elapsed = Date.parse(receipt.updated_at) - new Date(row.issued_at).getTime()
      if (Number.isFinite(elapsed) && elapsed >= 0) inputConfirmation.observe(elapsed / 1000)
    }
    return receipt
  })
}

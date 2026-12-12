import {mapAttentionItemRow} from '../attention-inbox/repository.js'
import {serializeAttentionItem} from '../attention-inbox/dto.js'
import type pg from 'pg'
import type {TeamProvider} from './types.js'

export type ApprovalState = 'pending' | 'submitting' | 'unknown' | 'allowed' | 'rejected' | 'timed_out' | 'expired' | 'resolved'
type Receipt = { action?: unknown; approved?: unknown; rejected?: unknown; reason?: unknown }

export function approvalState(state: string, receipt: Receipt | null, claudeHook: boolean): ApprovalState {
  if (state === 'expired') return 'expired'
  if (state === 'resolved') {
    if (!receipt) return 'resolved'
    if (receipt.reason === 'claude_progress_observed') return 'resolved'
    if (receipt.reason === 'timed_out') return 'timed_out'
    if (receipt.reason === 'claude_result_unconfirmed' || receipt.reason === 'channel_write_failed') return 'unknown'
    if (receipt.approved === true || receipt.action === 'once' || receipt.action === 'always') return 'allowed'
    if (receipt.rejected === true || receipt.action === 'reject') return 'rejected'
    if (receipt.reason || receipt.action) return 'resolved'
    // Claude hook finish emits a bare resolution for a denial: Go omits the
    // false approved flag. Every non-decision hook finish carries a reason.
    if (receipt.approved === false || claudeHook) return 'rejected'
    return 'resolved'
  }
  if (state === 'submitting') return 'submitting'
  if (state === 'open' || state === 'snoozed') return 'pending'
  return 'unknown'
}

interface ApprovalNotice {
  auto_state: string | null
  created_at: Date
  event_id: string
  call_id: string
  provider: TeamProvider
  item_id: string | null
  state: string
  receipt: Receipt | null
  claude_hook: boolean
}

// Start from the public waiting event. A reused native thread or a second
// approval on the same call must never attach its decision to an earlier card.
export async function readTeamApprovalNotices(client: pg.PoolClient, session: string,limit=100, eventIds?: string[]) {
  const visible = eventIds ? `WITH visible(event_id) AS (SELECT unnest($2::text[]))` : `WITH recent AS (
       SELECT event_id FROM collaboration_events WHERE team_session_id=$1 AND kind='status'
         AND content='waiting_owner' AND native_source_event_id IS NOT NULL ORDER BY event_seq DESC LIMIT $2
     ), pending AS (
       SELECT notice.event_id FROM collaboration_sessions group_session
       JOIN team_agent_offers offer ON offer.team_id=group_session.team_id
       JOIN attention_items item ON item.user_id=offer.owner_user_id AND item.daemon_id=offer.daemon_id
         AND item.kind='approval' AND item.state IN ('open','snoozed','submitting','result_unknown')
       JOIN collaboration_events notice ON notice.native_source_event_id=item.source_event_id
         AND notice.team_session_id=group_session.team_session_id AND notice.author_offer_id=offer.offer_id
         AND notice.kind='status' AND notice.content='waiting_owner'
       WHERE group_session.team_session_id=$1
       ORDER BY notice.event_seq DESC LIMIT $2
     ), visible AS (SELECT event_id FROM recent UNION SELECT event_id FROM pending)`
  const result = await client.query<ApprovalNotice>(`${visible}
     SELECT auto.state AS auto_state, notice.event_id, notice.created_at, c.call_id, o.provider, i.item_id,
       CASE WHEN receipt.id IS NOT NULL THEN 'resolved' ELSE COALESCE(i.state, CASE
         WHEN attention_approval_expiry_reason(s.status,s.archived_at) IS NOT NULL
           OR source.id<=s.approval_closed_through_event_id THEN 'expired'
         WHEN source.body_storage<>'cold' AND c.state IN ('dispatched','accepted') THEN 'open'
         ELSE 'result_unknown' END) END AS state,
       CASE WHEN observed.id IS NOT NULL THEN jsonb_build_object('reason','claude_progress_observed')
         WHEN i.resolution->>'source'='daemon' THEN i.resolution ELSE receipt.verdict END AS receipt,
       o.provider='claude-code' AND COALESCE(source.payload->>'approval_kind',i.context->>'approval_kind','')=''
         AND COALESCE(source.payload->>'tool',i.context->>'tool','')<>'' AS claude_hook
     FROM visible JOIN collaboration_events notice USING(event_id)
     JOIN collaboration_calls c ON c.call_id=notice.call_id AND c.team_session_id=notice.team_session_id
     JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.offer_id=notice.author_offer_id
     JOIN events source ON source.id=notice.native_source_event_id AND source.event_type='approval_request'
       AND source.session_id=c.native_session_id
     JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=o.owner_user_id
     JOIN sessions s ON s.session_id=source.session_id AND s.daemon_id=o.daemon_id AND s.user_id=o.owner_user_id
     LEFT JOIN attention_items i ON i.user_id=o.owner_user_id AND i.daemon_id=o.daemon_id
       AND i.session_id=source.session_id AND i.kind='approval'
       AND (i.source_event_id=source.id OR i.request_id=source.payload->>'request_id')
     LEFT JOIN team_call_approval_attempts auto ON auto.item_id=i.item_id AND auto.call_id=c.call_id
     LEFT JOIN LATERAL (
       SELECT r.id, jsonb_build_object('approved',r.payload->'approved','rejected',r.payload->'rejected',
         'action',r.payload->'action','reason',r.payload->'reason') AS verdict
       FROM events r WHERE (i.item_id IS NULL OR i.state NOT IN ('resolved','expired'))
         AND r.session_id=source.session_id AND r.id>${eventIds ? 'source.id' : `CASE WHEN i.item_id IS NULL THEN source.id
           ELSE GREATEST(source.id,(SELECT last_event_id FROM attention_projection_cursor
             WHERE projector_name='attention-inbox-v1')) END`}
         AND r.event_type='approval_resolved' AND (md5(r.payload->>'request_id')=md5(source.payload->>'request_id') AND r.payload->>'request_id'=source.payload->>'request_id')
       ORDER BY r.id LIMIT 1
     ) receipt ON TRUE
     -- A Claude Channel write closes the card immediately. Only a later native
     -- observation for this exact request can confirm its neutral closure.
     LEFT JOIN LATERAL (
       SELECT r.id FROM events r WHERE o.provider='claude-code'
         AND r.session_id=source.session_id AND r.event_type='approval_resolved'
         AND (md5(r.payload->>'request_id')=md5(COALESCE(i.request_id,source.payload->>'request_id')) AND r.payload->>'request_id'=COALESCE(i.request_id,source.payload->>'request_id'))
         AND r.payload->>'reason'='claude_progress_observed'
         AND r.id>CASE WHEN i.resolution->>'source'='daemon'
             AND i.resolution->>'reason'='claude_result_unconfirmed' THEN COALESCE(i.resolution_event_id,source.id)
           WHEN receipt.verdict->>'reason'='claude_result_unconfirmed' THEN receipt.id END
       ORDER BY r.id LIMIT 1
     ) observed ON TRUE
     WHERE notice.team_session_id=$1 AND notice.kind='status' AND notice.content='waiting_owner'
     ORDER BY notice.event_seq DESC`, [session,eventIds ?? limit])
  return result.rows
}

export function serializeTeamInteractions(rows:pg.QueryResultRow[], approvals:Awaited<ReturnType<typeof readTeamApprovalNotices>>) {
   // Only a private item actually returned to this actor can replace its
   // public notice. Historical resolutions may never have had an Inbox item.
   const privateCalls = new Map(rows.map(row => [row.item_id, row.call_id]))
   const notices = new Map<string, { event_id: string; shared_state: ApprovalState }>()
   const shared_approvals = []
   for (const row of approvals) {
     const state = approvalState(row.state, row.receipt, row.claude_hook)
     if (row.item_id && privateCalls.get(row.item_id) === row.call_id && !notices.has(row.item_id)) {
       notices.set(row.item_id, {event_id: row.event_id, shared_state: state})
     } else {
       shared_approvals.push({event_id: row.event_id, created_at: row.created_at, call_id: row.call_id, provider: row.provider, state,...(state==='allowed' && row.auto_state==='sent'?{automatic:true}:{})})
     }
   }
   const items = rows.map(row => {
     const item = serializeAttentionItem(mapAttentionItemRow(row))
     const receipt = row.resolution?.source === 'daemon' ? row.resolution : null
     const hook = row.provider === 'claude-code' && !row.context?.approval_kind && Boolean(row.context?.tool)
     return {...item, call_id: row.call_id,...(row.auto_state ? {auto_state:row.auto_state} : {}), ...(row.kind === 'approval'
       ? notices.get(row.item_id) ?? {shared_state: approvalState(row.state, receipt, hook)} : {})}
   })
   return {items,shared_approvals}
}

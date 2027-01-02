import type pg from 'pg'
import { personalItemSQL, requestTurnStateSQL } from './approval-lifecycle.js'
import { mapAttentionItemRow } from './repository.js'
import { mapAttentionEventRow } from './projection-worker.js'
import { projectAttentionEvent } from './projector.js'
import type { AttentionInboxMode, AttentionItemKind, AttentionItemRecord } from './types.js'
import type { AttentionInboxService } from './service.js'

export type Lookup = { route: 'actions'; item: AttentionItemRecord } | { route: 'detail' | 'syncing'; source_event_id?: string; source_event_key?: string; request_turn_id?: string; request_verified?: boolean; verified_for_turn?: string }
export interface InteractionTarget {
  sessionId: string
  kind: AttentionItemKind
  requestId: string
  daemonId?: string
  turnId?: string
  eventKey?: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** The latest native event is authoritative even while the projector is behind.
 * An absent event is never permission to use the legacy write path. */
export async function lookupInteraction(
  db: Pick<pg.Pool, 'query'>, mode: AttentionInboxMode, userId: number,
  target: InteractionTarget, lock = false,
): Promise<Lookup | null> {
  const { sessionId, kind, requestId } = target
  if (lock) {
    // A lock wait must not leave us using a statement snapshot from before
    // a concurrent ownership/turn transition.
    await db.query(`SELECT 1 FROM sessions s JOIN daemons d USING(daemon_id,user_id)
      WHERE s.user_id=$1 AND s.session_id=$2 FOR SHARE OF s,d`, [userId,sessionId])
  }
  const result = await db.query(`SELECT s.user_id,s.daemon_id,s.agent_type,s.control_mode,s.capabilities,
      s.status AS session_status, s.title AS session_title, d.alias AS daemon_alias,d.hostname AS daemon_hostname,
      e.id::text AS id,e.event_type,e.session_id,e.created_at,e.payload, i.item_id, to_jsonb(i) AS item,
      i.source_event_id::text AS projected_source, e.id>s.approval_closed_through_event_id AS current_request,
      ${requestTurnStateSQL} AS turn_state,
      attention_approval_expiry_reason(s.status,s.archived_at) IS NULL AS live
    FROM sessions s JOIN daemons d USING(daemon_id,user_id)
    LEFT JOIN attention_items i ON i.session_id=s.session_id AND i.daemon_id=s.daemon_id
      AND i.user_id=s.user_id AND i.request_id=$3 AND i.kind=$4
    LEFT JOIN LATERAL (
      SELECT id,event_type,session_id,created_at,payload FROM events
      WHERE session_id=s.session_id AND NOT owner_retired AND (user_id IS NULL OR user_id=s.user_id)
        AND event_type IN ($4||'_request',$4||'_resolved')
        AND payload->>'request_id'=$3 ORDER BY id DESC LIMIT 1
    ) e ON true
    WHERE s.user_id=$1 AND s.session_id=$2 AND s.session_id NOT LIKE 'app-review-demo-%'
      AND s.session_id NOT LIKE 'pending-%' AND s.content_state NOT IN ('deleting','deleted')
      AND NOT COALESCE(s.is_subagent,false) AND s.parent_session_id IS NULL AND s.sync_stopped_at IS NULL
      AND s.agent_type<>'codex-desktop' AND s.source IS DISTINCT FROM 'observer'
      AND s.control_mode IS DISTINCT FROM 'legacy_read_only'
      AND (s.agent_type NOT IN ('codex','opencode','zcode-managed') OR s.control_mode='managed'
        OR (s.control_mode IS NULL AND s.source='daemon'))
      AND ${personalItemSQL}
      AND NOT EXISTS (SELECT 1 FROM collaboration_events notice WHERE notice.native_source_event_id=e.id
        AND notice.kind='status' AND notice.content='waiting_owner')
    ${lock ? 'FOR SHARE OF s,d' : ''}`, [userId, sessionId, requestId, kind])
  const row = result.rows[0]
  if (!row || (target.daemonId && row.daemon_id !== target.daemonId)) return null
  if ((target.turnId !== undefined && target.turnId !== row.payload?.turn_id)
    || (target.eventKey !== undefined && target.eventKey !== row.payload?.event_id)) return null
  const nativeKey = row.payload?.event_id
  const turn = row.payload?.turn_id
  const exact = row.agent_type === 'codex' && !!turn && !!nativeKey
  const verifiedFor: string | undefined = row.turn_state?.startsWith('verified:')
    ? row.turn_state.slice('verified:'.length) : undefined
  const current = row.current_request && row.turn_state !== 'unknown'
  const item = row.item ? mapAttentionItemRow({ ...row.item, source_event_id: row.projected_source, session_title: row.session_title,
    session_status: row.session_status, daemon_display_name: row.daemon_alias || row.daemon_hostname }) : null
  if (item && item.provider !== row.agent_type) return null
  if (mode === 'on' && item) {
    if (!['resolved','expired'].includes(item.state)
      && (String(row.projected_source) !== String(row.id) || !row.live || !current ||
          (exact && row.item.source_event_key !== nativeKey))) {
      return { route: 'syncing' }
    }
    if (exact && current && String(row.projected_source) === String(row.id)) {
      item.requestTurnId = turn
      // Exact lookup only. 'verified:<turn>' denotes a different, successor
      // turn. Never confer that special authorization on the original turn.
      item.requestCurrent = row.turn_state === 'current' && row.live === true &&
        target.turnId === turn && target.eventKey === nativeKey && target.daemonId === row.daemon_id &&
        row.item.source_event_key === nativeKey && ['open','snoozed'].includes(item.state)
      item.requestVerified = !!verifiedFor
      item.verifiedForTurn = verifiedFor
    }
    return { route: 'actions', item }
  }
  if (!row.id || row.event_type !== kind + '_request' || !row.live || !current) return { route: 'syncing' }
  if (item && !['open','snoozed'].includes(item.state)) return { route: 'syncing' }
  const event = mapAttentionEventRow(row)
  if (mode === 'on') {
    if (projectAttentionEvent(event)?.operation === 'upsert') return { route: 'syncing' }
    // A trusted policy with zero actions cannot be bypassed via raw WS.
    if (kind === 'approval' && event.capabilities.includes('trusted_action_policy_v1')) return null
  }
  const timeout = event.payload.auto_resolution_ms
  if (typeof timeout === 'number' && timeout > 0 && event.createdAt.getTime() + timeout <= Date.now()) return null
  if (item?.expiresAt && item.expiresAt.getTime() <= Date.now()) return null
  if (exact) return { route: 'detail', source_event_id: row.id, source_event_key: nativeKey,
    request_turn_id: turn, request_verified: !!verifiedFor, verified_for_turn: verifiedFor }
  return { route: 'detail' }
}

export function isDecision(type: string): boolean {
  return ['approval_response','question_response','question_reject'].includes(type)
}

export function detailTarget(message: Record<string, any>): InteractionTarget | null {
  if (typeof message.request_id !== 'string' || !message.request_id || typeof message.session_id !== 'string' || !message.session_id) return null
  return { sessionId: message.session_id, requestId: message.request_id, daemonId: message.daemon_id,
    turnId: message.request_turn_id, eventKey: message.request_event_key,
    kind: message.type === 'approval_response' ? 'approval' : 'question' }
}

export class DetailInteractionRouter {
  constructor(private readonly pool: pg.Pool, private readonly mode: AttentionInboxMode, private readonly inbox: AttentionInboxService) {}

  get acceptsInboxActions() { return this.mode === 'on' }

  async route(userId: number, message: Record<string, any>) {
    const target = detailTarget(message)
    const match = target && await lookupInteraction(this.pool, this.mode, userId, target)
    if (!match) return 'item_not_found'
    if (match.route === 'detail') {
      if (match.request_turn_id && (!target?.turnId || !target.eventKey)) return 'interaction_syncing'
      return 'detail'
    }
    if (match.route !== 'actions') return 'interaction_syncing'
    // Older clients lacking version evidence must reload instead of adopting
    // the revision of a replacement command with the same native request ID.
    if (message.item_id !== match.item.itemId || !Number.isSafeInteger(message.expected_revision)
      || typeof message.idempotency_key !== 'string' || !UUID.test(message.idempotency_key)) return 'stale_revision'
    const action = message.type === 'question_reject' ? 'reject'
      : message.type === 'question_response' ? 'answer' : message.action
    if (message.type === 'approval_response' && (!['once','always','reject','cancel'].includes(action)
      || (message.approved !== undefined && message.approved !== (action === 'once' || action === 'always')))) return 'action_not_allowed'
    const result = await this.inbox.submitAction({
      userId, personal: true, itemId: match.item.itemId, idempotencyKey: message.idempotency_key,
      request: { actionId: action, expectedRevision: message.expected_revision,
        ...(action === 'answer' ? { answers: message.answers } : {}) },
    })
    return result.outcome === 'error' ? result.code : result.outcome
  }

  async canDeliverDetail(db: pg.PoolClient, userId: number, message: Record<string, any>, daemonId: string) {
    const target = detailTarget(message)
    if (!target) return false
    const match = await lookupInteraction(db, this.mode, userId, { ...target, daemonId }, true)
    return match?.route === 'detail' && (!match.request_turn_id || !!(target.turnId && target.eventKey))
  }
}

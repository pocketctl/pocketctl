import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import { TeamAgentConfigService } from './agent-config-service.js'

import type { TeamEvent, TeamMessageTargetMode } from './types.js'

export interface AppendMemberEventInput {
  teamSessionId: string
  authorUserId: number
  requestId: string
  content: string
  targetMode: TeamMessageTargetMode
  targetOfferIds: string[]
  referenceEventId: string | null
  contextVersion: number
}

type MemberEventRequest = Omit<AppendMemberEventInput, 'contextVersion'> & {contextVersion?:number}

function memberRequestHash(input: Pick<MemberEventRequest, 'content' | 'targetMode' | 'targetOfferIds' | 'referenceEventId' | 'contextVersion'>): string {
  return createHash('sha256').update(JSON.stringify({
    content: input.content,
    target_mode: input.targetMode,
    target_offer_ids: input.targetMode === 'offers' || input.targetMode === 'readonly_offer' ? [...new Set(input.targetOfferIds)].sort() : [],
    reference_event_id: input.referenceEventId,
    ...(input.targetMode === 'readonly_offer' ? {context_version: input.contextVersion} : {}),
  })).digest('hex')
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

// This token contains no message text. Include the joined prompt anchor since it can
// change independently of the discussion row.
const historyToken = "md5(jsonb_build_array(e.event_id,e.event_seq,e.xmin::text,c.event_id)::text)"
const discussionJoin = `FROM collaboration_events e
  LEFT JOIN collaboration_calls c ON e.kind='status' AND e.content='completed'
    AND c.call_id=e.call_id AND c.team_session_id=e.team_session_id`

export function teamEventView(row: any): TeamEvent {
  return {
    id: row.event_id,
    ...(row.history_token ? { history_token: row.history_token } : {}),
    request_id: row.request_id ?? null,
    team_session_id: row.team_session_id,
    event_seq: Number(row.event_seq),
    kind: row.kind,
    author_user_id: row.author_user_id === null ? null : Number(row.author_user_id),
    author_offer_id: row.author_offer_id,
    ...(row.author_role ? {author_role:row.author_role} : {}),
    target_mode: row.target_mode,
    target_offer_ids: Array.isArray(row.target_offer_ids) ? row.target_offer_ids : [],
    reference: row.reference_event_id === null ? null : {
      event_id: row.reference_event_id,
      event_seq: Number(row.reference_event_seq),
    },
    context_version: row.context_version === null ? null : Number(row.context_version),
    call_id: row.call_id,
    ...(row.prompt_event_id ? { prompt_event_id: row.prompt_event_id } : {}),
    content: row.content,
    created_at: iso(row.created_at),
  }
}

export class TeamEventRepository {
  async findMemberEventReceipt(client: pg.PoolClient, input: MemberEventRequest): Promise<{ event: TeamEvent; call_ids: string[] } | null> {
    const duplicate = await client.query(
      `SELECT * FROM collaboration_events
       WHERE team_session_id = $1 AND author_user_id = $2 AND request_id = $3 FOR UPDATE`,
      [input.teamSessionId, input.authorUserId, input.requestId],
    )
    if (duplicate.rows[0]) {
      const row = duplicate.rows[0]
      // Compare the accepted client intent. Older request_hash values also
      // contain server-derived Context/targets, so reconstruct from the row.
      if (memberRequestHash({
        content: row.content,
        targetMode: row.target_mode,
        targetOfferIds: row.target_offer_ids,
        referenceEventId: row.reference_event_id,
        contextVersion: Number(row.context_version),
      }) !== memberRequestHash(input)) throw new Error('event_idempotency_conflict')
      const calls = await client.query<{ call_id: string }>(
        `SELECT call_id FROM collaboration_calls WHERE event_id = $1
         ORDER BY array_position($2::text[], offer_id), offer_id`,
        [row.event_id, row.target_offer_ids],
      )
      return { event: teamEventView(row), call_ids: calls.rows.map(call => call.call_id) }
    }
    return null
  }

  async appendMemberEvent(client: pg.PoolClient, input: AppendMemberEventInput): Promise<{ event: TeamEvent; call_ids: string[] }> {
    const duplicate = await this.findMemberEventReceipt(client, input)
    if (duplicate) return duplicate
    const fingerprint = memberRequestHash(input)
    let reference: { event_id: string; event_seq: string } | undefined
    if (input.referenceEventId) {
      const found = await client.query<{ event_id: string; event_seq: string }>(
        `SELECT event_id, event_seq FROM collaboration_events
         WHERE event_id = $1 AND team_session_id = $2`,
        [input.referenceEventId, input.teamSessionId],
      )
      reference = found.rows[0]
      if (!reference) throw new Error('reference_not_found')
    }
    const sequence = await client.query<{ latest_event_seq: string }>(
      `UPDATE collaboration_sessions
       SET latest_event_seq = latest_event_seq + 1, updated_at = NOW()
       WHERE team_session_id = $1 RETURNING latest_event_seq`,
      [input.teamSessionId],
    )
    const eventId = `cev_${randomUUID()}`
    const inserted = await client.query(
      `INSERT INTO collaboration_events
        (event_id, team_session_id, event_seq, kind, author_user_id, target_mode,
         target_offer_ids, reference_event_id, reference_event_seq, context_version,
         content, request_id, request_hash)
       VALUES ($1, $2, $3, 'member_message', $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [eventId, input.teamSessionId, Number(sequence.rows[0].latest_event_seq), input.authorUserId,
        input.targetMode, JSON.stringify(input.targetOfferIds), reference?.event_id ?? null,
        reference ? Number(reference.event_seq) : null, input.contextVersion, input.content,
        input.requestId, fingerprint],
    )
    const callIds: string[] = []
    for (const offerId of input.targetOfferIds) {
      const mode = input.targetMode === 'readonly_offer' ? 'discussion' : undefined
      const frozen = await new TeamAgentConfigService(client as unknown as pg.Pool).freeze(client, input.teamSessionId, offerId, input.authorUserId, mode)
      const callId = `ccl_${randomUUID()}`
      await client.query(
        `INSERT INTO collaboration_calls
          (call_id, team_session_id, event_id, offer_id, binding_id, context_version,
           context_snapshot_hash, history_through_event_seq,requested_config,config_revision,config_hash,execution_mode)
         SELECT $1, $2, $3, $4, binding.binding_id, $5, context.content_hash, GREATEST($6::bigint - 1, 0),$7::jsonb,$8,$9,$10
         FROM collaboration_session_agent_bindings
           binding
         LEFT JOIN collaboration_context_versions context
           ON context.team_session_id = binding.team_session_id AND context.version = $5
         WHERE binding.team_session_id = $2 AND binding.offer_id = $4 AND binding.state = 'active'`,
        [callId, input.teamSessionId, eventId, offerId, input.contextVersion, Number(sequence.rows[0].latest_event_seq),frozen ? JSON.stringify(frozen.requested_config):null,frozen?.config_revision??null,frozen?.config_hash??null,mode??null],
      )
      callIds.push(callId)
    }
    return { event: teamEventView(inserted.rows[0]), call_ids: callIds }
  }

  async historyWindowVersion(db: Pick<pg.Pool, 'query'>, session: string, after: number, through: number): Promise<string | null> {
    const { rows } = await db.query(
      `SELECT ${historyToken} AS token ${discussionJoin}
       WHERE e.team_session_id=$1 AND e.event_seq>$2 AND e.event_seq<=$3 ORDER BY e.event_seq LIMIT 2001`,
      [session, after, through],
    )
    if (rows.length > 2000) return null
    return createHash('sha256').update(rows.map(row => row.token).join('')).digest('hex')
  }

  async listEvents(db: Pick<pg.Pool, 'query'>, teamSessionId: string, afterSeq: number, limit: number, highWater?: number, webHistory = false): Promise<{ events: TeamEvent[]; next_cursor: number | null }> {
    const result = await db.query(
      `SELECT e.*, c.event_id AS prompt_event_id ${webHistory ? ', ' + historyToken + ' AS history_token' : ''}
       ${discussionJoin}
       WHERE e.team_session_id = $1 AND e.event_seq > $2 AND ($4::bigint IS NULL OR e.event_seq <= $4)
       ORDER BY e.event_seq ASC LIMIT $3`,
      [teamSessionId, afterSeq, limit + 1, highWater ?? null],
    )
    const hasMore = result.rows.length > limit
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows
    return {
      events: rows.map(teamEventView),
      next_cursor: hasMore ? Number(rows[rows.length - 1].event_seq) : null,
    }
  }
}

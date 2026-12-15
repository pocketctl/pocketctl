import type { Pool } from 'pg'
import { EVENT_BODY_COLUMNS, hydratePostgresEventRows } from '../session-history/postgres-reader.js'
import type { ShareEvent } from './model.js'

export interface Position { after: string; through: string }
export interface SharePage {
  position: Position
  next?: Position
  events: ShareEvent[]
}
export const PAGE_ROWS = 64
export const PAGE_BYTES = 128 * 1024

// id is bigint. Never round a cursor through a JS number. Bound the scan
// before inspecting JSON, including for sessions with retired or private rows.
export async function readSharePage(pool: Pool, sessionId: string, cursor?: Position, only?: string[]): Promise<SharePage> {
  const position = cursor ?? {
    after: '0',
    through: (await pool.query(
      'SELECT id::text AS last FROM events WHERE session_id=$1 ORDER BY id DESC LIMIT 1',
      [sessionId],
    )).rows[0]?.last ?? '0',
  }
  const { rows: heads } = await pool.query(`
    SELECT id::text AS key, event_type, octet_length(payload::text) AS bytes,
           body_manifest_id, body_chunk_ordinal
    FROM events WHERE session_id=$1 AND id>$2::bigint AND id<=$3::bigint
      ${only ? 'AND id=ANY($5::bigint[])' : ''}
    ORDER BY id ASC LIMIT $4`, [sessionId, position.after, position.through, PAGE_ROWS + 1, ...(only ? [only] : [])])

  let bytes = 0
  let chunk: string | undefined
  const ids: string[] = []
  for (const head of heads) {
    if (ids.length === PAGE_ROWS) break
    // At most one archive chunk per read. Admit a single large event for progress.
    if (head.body_manifest_id) {
      const key = head.body_manifest_id + '/' + head.body_chunk_ordinal
      if (chunk && key !== chunk) break
      chunk = key
    }
    if (ids.length && bytes + head.bytes > PAGE_BYTES) break
    ids.push(head.key)
    bytes += head.bytes
  }
  if (!ids.length) return { position, events: [] }
  const { rows } = await pool.query(`
    SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS}
    FROM events WHERE session_id=$1 AND id=ANY($2::bigint[]) ORDER BY id ASC LIMIT $3`,
    [sessionId, ids, PAGE_ROWS])
  const events = await hydratePostgresEventRows(pool, sessionId, rows)

  // Cold payload sizes are unknown until hydration. Prefer a turn boundary,
  // but never let one huge turn expand the page.
  let end = ids.length
  bytes = 0
  for (const event of events) {
    bytes += Buffer.byteLength(JSON.stringify(event.payload))
    if (bytes > PAGE_BYTES) {
      end = Math.max(1, ids.indexOf(String(event.id)))
      break
    }
  }
  if (end < heads.length) {
    for (let i = end; i >= Math.ceil(end / 2); i--) {
      if (heads[i].event_type === 'user_text') { end = i; break }
    }
  }
  const after = ids[end - 1]
  return {
    position,
    events: events.filter(row => BigInt(row.id) <= BigInt(after)),
    next: end < heads.length ? { after, through: position.through } : undefined,
  }
}

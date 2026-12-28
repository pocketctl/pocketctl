import { createHash } from 'node:crypto'
import type pg from 'pg'

interface HistoryWindow { first: number; last: number; count: number; version: string }
const maxRows = 8192
const maxPages = 32

// xmin conservatively invalidates a window on every update to a covered event.
// Cold bodies and renamed/foreign sources continue through full authorization and hydration.
export function makeHistoryWindow(rows: any[], owner: number, session: string): HistoryWindow | undefined {
  if (!rows.length || rows.length > maxRows) return
  const hash = createHash('sha256')
  let last = 0
  for (const row of rows) {
    const id = Number(row.id)
    if (!Number.isSafeInteger(id) || id <= last || typeof row.replay_version !== 'string' ||
        !row.replay_version || row.session_id !== session || row.logical_source_session_id !== session ||
        row.body_storage !== 'hot' || row.owner_retired || (row.user_id != null && Number(row.user_id) !== owner)) return
    hash.update(String(id) + ':' + row.replay_version + '\n')
    last = id
  }
  return { first: Number(rows[0].id), last, count: rows.length, version: hash.digest('hex') }
}

export async function validateHistoryWindows(db: Pick<pg.Pool, 'query'>, owner: number, session: string, cursor: number, windows: unknown): Promise<boolean> {
  return !!await readVerifiedHistoryHeaders(db, owner, session, cursor, windows)
}

// Preserve the exact IDs and row versions for callers that subsequently need
// bodies. Do not apply event-type or visibility filters before the row limit.
export async function readVerifiedHistoryHeaders(db: Pick<pg.Pool, 'query'>, owner: number, session: string, cursor: number, windows: unknown):
    Promise<{ id: number | string; replay_version: string; event_type: string }[] | undefined> {
  if (!Array.isArray(windows) || !windows.length || windows.length > maxPages) return
  let count = 0, last = 0
  for (const part of windows) {
    if (!part || !Number.isSafeInteger(part.first) || part.first <= last || !Number.isSafeInteger(part.last) ||
        part.last < part.first || !Number.isSafeInteger(part.count) || part.count < 1 ||
        typeof part.version !== 'string' || !/^[a-f0-9]{64}$/.test(part.version)) return
    count += part.count
    last = part.last
  }
  if (last !== cursor || count > maxRows) return
  const { rows } = await db.query(
    'SELECT e.id,e.xmin::text AS replay_version,e.session_id,e.logical_source_session_id,e.body_storage,e.user_id,e.owner_retired,e.event_type ' +
    'FROM events e WHERE e.session_id=$1 AND e.id BETWEEN $3 AND $4 ' +
    "AND EXISTS (SELECT 1 FROM sessions s JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=$2 WHERE s.session_id=$1 AND s.user_id=$2 AND s.content_state NOT IN ('deleting','deleted') " +
    "AND public.native_session_authority(s.session_id,$2,NULL) @> jsonb_build_object('state','current','sessionId',s.session_id) AND NOT EXISTS (SELECT 1 FROM deleted_sessions t WHERE t.session_id=s.session_id)) ORDER BY e.id LIMIT $5",
    [session, owner, windows[0].first, cursor, count + 1],
  )
  if (rows.length !== count) return
  let offset = 0
  for (const part of windows) {
    const actual = makeHistoryWindow(rows.slice(offset, offset + part.count), owner, session)
    if (!actual || actual.first !== part.first || actual.last !== part.last || actual.version !== part.version) return
    offset += part.count
  }
  return rows
}

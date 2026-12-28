import type pg from 'pg'
import { makeHistoryWindow, readVerifiedHistoryHeaders, validateHistoryWindows } from './history-window.js'
import { historySessionSQL, hydratePostgresEventRows } from './session-history/postgres-reader.js'
import { publicSessionPayload } from './materialization/event-materializer.js'

const threshold = 16 * 1024
const maxBytes = 2 * 1024 * 1024
const maxChunks = 256
// Only ordinary text cards can resolve an output reference. Diff, question,
// computer use and nested agent cards have their own interpretation of output.
const textTool = /^(bash|shell|exec_command|shell_command|commandExecution|read|read_file|grep|glob|WebSearch|WebFetch)$/i
const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512 && !id.includes('\0')
function ordinary(payload: any, session: string) {
  return payload.session_id === session && !payload.agent_id && !payload.is_subagent && !payload.computer_use &&
    (!payload.actor_scope || payload.actor_scope === 'root') && !payload.team_session_id && !payload.payload
}

function outputReference(rows: any[], owner: number, session: string, call: string, tool: string) {
  if (!validId(call) || !validId(tool) || !textTool.test(tool) || !rows.length || rows.length > maxChunks) return
  const first = rows[0].payload
  const stream = first.stream_id
  if (stream != null && (!validId(stream) || stream.includes('correction'))) return
  let bytes = 0
  for (const [index, row] of rows.entries()) {
    const p = row.payload
    const terminal = index === rows.length - 1
    if (row.event_type !== 'tool_result' || p.type !== 'tool_result' || !ordinary(p, session) ||
        p.call_id !== call || (p.tool != null && p.tool !== tool) || p.stream_id !== stream || p.turn_id !== first.turn_id ||
        p.replace || p.superseded_stream_id || p.truncated || p.result !== undefined || p.output_ref !== undefined ||
        (p.output !== undefined && typeof p.output !== 'string')) return
    if (stream) {
      if (p.streaming !== true || p.chunk_seq !== index || p.byte_offset !== bytes ||
          (p.final === true) !== terminal || (!terminal && (!p.output || p.total_bytes != null))) return
    } else if (!terminal || p.streaming || p.final === false || p.chunk_seq != null || p.byte_offset != null) return
    bytes += Buffer.byteLength(p.output ?? '')
    if (bytes > maxBytes) return
  }
  const last = rows[rows.length - 1].payload
  if (bytes <= threshold || ((stream || last.total_bytes != null) && bytes !== last.total_bytes) ||
      (last.status && !['completed', 'success', 'error', 'failed'].includes(last.status))) return
  // Leave room for jsonb's whitespace in the bounded detail query, including
  // unusually large escaped strings or per-event metadata.
  if (rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row.payload)), 0) > 4 * 1024 * 1024) return
  const window = makeHistoryWindow(rows, owner, session)
  if (window) return { ...window, bytes, tool, session_id: session }
}

// Work on a wire copy. Duplicate or interleaved results for a call (including
// a Codex correction) are deliberately left to the existing stream assembler.
export function deferToolOutputs(events: any[], owner: number, session: string): any[] {
  const calls = new Map<string, any>()
  const results = new Map<string, number[]>()
  events.forEach(({payload:p}, index) => {
    if (!validId(p?.call_id)) return
    if (p.type === 'tool_call') calls.set(p.call_id, calls.has(p.call_id) ? null : p)
    if (p.type !== 'tool_result') return
    const indexes = results.get(p.call_id) ?? []
    indexes.push(index)
    results.set(p.call_id, indexes)
  })
  const projected = events.slice()
  for (const [call, indexes] of results) {
    if (indexes.length > maxChunks || indexes.at(-1)! - indexes[0] + 1 !== indexes.length) continue
    const start = calls.get(call)
    if (start === null || (start && !ordinary(start, session))) continue
    const rows = indexes.map(index => events[index])
    const ref = outputReference(rows, owner, session, call, start?.tool ?? rows[0].payload.tool)
    if (!ref) continue
    for (const index of indexes) {
      const { output, ...payload } = events[index].payload
      projected[index] = { ...events[index], payload: { ...payload, output_ref: ref } }
    }
  }
  return projected
}

export async function readToolOutput(pool: pg.Pool, owner: number, session: string, call: string, ref: any) {
  if (!validId(call) || !ref || ref.session_id !== session || !validId(ref.tool) || !textTool.test(ref.tool) ||
      !Number.isSafeInteger(ref.first) || ref.first < 1 || !Number.isSafeInteger(ref.last) || ref.last < ref.first ||
      !Number.isSafeInteger(ref.bytes) || ref.bytes <= threshold || ref.bytes > maxBytes ||
      !Number.isSafeInteger(ref.count) || ref.count < 1 || ref.count > maxChunks ||
      typeof ref.version !== 'string' || !/^[a-f0-9]{64}$/.test(ref.version)) return

  // Verify the bounded, unfiltered interval without touching any payload.
  // A forged range cannot force a scan in search of sparse tool results.
  const headers = await readVerifiedHistoryHeaders(pool, owner, session, ref.last, [ref])
  if (!headers || headers.some(row => row.event_type !== 'tool_result')) return

  // Match the verified versions before detoasting even if a body changed
  // between the header check and this second statement.
  const { rows } = await pool.query(`WITH selected AS MATERIALIZED (
      SELECT e.id,e.xmin::text AS replay_version,e.session_id,e.logical_source_session_id,e.event_type,
             e.user_id,e.owner_retired,e.body_storage,e.payload
        FROM events e JOIN unnest($3::bigint[], $4::text[]) AS expected(id, version)
          ON e.id=expected.id AND e.xmin::text=expected.version
        WHERE e.session_id=$1 AND e.body_storage='hot' AND NOT e.owner_retired
          AND (e.user_id=$2 OR e.user_id IS NULL)
          AND e.event_type='tool_result' AND e.logical_source_session_id=$1
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id=$1 AND NOT COALESCE(s.is_subagent,false)
            AND ${historySessionSQL('s','$2')})
    ) SELECT * FROM selected WHERE (SELECT SUM(octet_length(payload::text)) FROM selected) <= $5 ORDER BY id`,
    [session, owner, headers.map(row => row.id), headers.map(row => row.replay_version), 8 * 1024 * 1024])
  if (rows.length !== ref.count) return
  const authorized = await hydratePostgresEventRows(pool, session, rows)
  const projected = authorized.map(row => ({ ...row, payload: publicSessionPayload(row.event_type, row.payload) }))
  const actual = outputReference(projected, owner, session, call, ref.tool)
  if (!actual || actual.version !== ref.version || actual.bytes !== ref.bytes ||
      actual.first !== ref.first || actual.last !== ref.last || actual.count !== ref.count) return
  // Recheck the entire retained interval after hydration, including any rows
  // skipped by the more restrictive body query.
  if (!await validateHistoryWindows(pool, owner, session, actual.last, [actual])) return
  return projected.map(row => (row.payload as Record<string, unknown>).output ?? '').join('')
}

import { personalTeamBindingSQL } from '../team/personal-session-binding.js'
import { createHash } from 'node:crypto'
import type pg from 'pg'
import type { MaterializationInput } from '../materialization/types.js'
import { withSessionMaterializationFence } from '../db.js'

type Phase = 'running' | 'approval' | 'question' | 'tool' | 'thinking'
export type Progress = { sessionID: string, running: number, waiting: number, phase: Phase | 'completed' | 'failed', startedAt: number }
export type Snapshot = { session_ids: string[], activity: Progress | null }
type DB = Pick<pg.Pool, 'query'>

// Same predicate at opt-in, aggregation and dispatch. A watch never grants
// access, including after a Team adopts a native personal session.
export const watchable = `
  s.session_id NOT LIKE 'pending-%' AND s.is_subagent IS NOT TRUE
  AND s.archived_at IS NULL AND s.sync_stopped_at IS NULL
  AND s.content_state NOT IN ('deleting','deleted')
  AND NOT EXISTS(SELECT FROM session_sync_admissions a WHERE a.user_id=s.user_id
    AND a.session_id=s.session_id AND a.state IN ('denied','stopped'))
  AND ${personalTeamBindingSQL} IS NULL
  AND NOT EXISTS(SELECT FROM deleted_sessions d WHERE d.session_id=s.session_id)`

export async function getWatchSnapshot(db:DB, userId:number):Promise<Snapshot> {
  const { rows } = await db.query<{ session_id:string, phase:Phase | null, started_at:number }>(
    `SELECT s.session_id,w.phase,floor(extract(epoch FROM w.started_at))::float8 AS started_at
      FROM session_watch_state w JOIN sessions s ON s.id=w.session_row AND s.user_id=w.user_id
      WHERE w.user_id=$1 AND w.watch_id IS NOT NULL AND ${watchable} ORDER BY s.session_id`, [userId])
  const active = rows.filter(row => row.phase !== null)
  const waiting = active.filter(row => row.phase === 'approval' || row.phase === 'question').length
  const phase = (['approval','question','tool','thinking'] as const).find(p => active.some(row => row.phase === p)) ?? 'running'
  return {
    session_ids:rows.map(row => row.session_id),
    activity:active.length ? {
      sessionID:active.length === 1 ? active[0].session_id : '',
      running:active.length - waiting, waiting, phase,
      startedAt:active.reduce((min, row) => Math.min(min, row.started_at),active[0].started_at),
    } : null,
  }
}

export async function setWatch(pool:pg.Pool,userId:number,sessionId:string,watched:boolean):Promise<{state:Snapshot,changed:boolean} | null> {
  return withSessionMaterializationFence(pool,sessionId,async client => {
    let changed:boolean
    if (watched) {
      const r = await client.query(`
        INSERT INTO session_watch_state(session_row,user_id,watch_id,watched_at,phase,started_at)
        SELECT s.id,s.user_id,gen_random_uuid(),clock_timestamp(),
          CASE WHEN f.session_row IS NOT NULL THEN NULL
            WHEN s.status='waiting_approval' THEN 'approval' WHEN s.status='waiting_question' THEN 'question'
            WHEN s.status IN ('running','busy','retry','waiting') THEN 'running' END,
          CASE WHEN f.session_row IS NULL AND s.status IN ('running','busy','retry','waiting','waiting_approval','waiting_question')
            THEN COALESCE(s.turn_started_at,clock_timestamp()) END
        FROM sessions s
        LEFT JOIN session_watch_team_fences f ON f.session_row=s.id AND f.user_id=s.user_id
        WHERE s.session_id=$1 AND s.user_id=$2 AND ${watchable}
        ON CONFLICT(session_row) DO UPDATE SET
          watch_id=EXCLUDED.watch_id,watched_at=EXCLUDED.watched_at,
          phase=COALESCE(session_watch_state.phase,EXCLUDED.phase),
          started_at=COALESCE(session_watch_state.started_at,EXCLUDED.started_at),
          turn_hash=CASE WHEN session_watch_state.phase IS NULL AND EXCLUDED.phase IS NOT NULL THEN NULL
            ELSE session_watch_state.turn_hash END
        WHERE session_watch_state.user_id=EXCLUDED.user_id AND session_watch_state.watch_id IS NULL`,[sessionId,userId])
      changed = !!r.rowCount
    } else {
      const r = await client.query(`UPDATE session_watch_state w SET watch_id=NULL,watched_at=NULL
        FROM sessions s WHERE w.session_row=s.id AND s.session_id=$1 AND w.user_id=$2 AND w.watch_id IS NOT NULL`,[sessionId,userId])
      changed = !!r.rowCount
    }
    const state = await getWatchSnapshot(client,userId)
    return watched && !state.session_ids.includes(sessionId) ? null : {state,changed}
  })
}

type Transition = {
  kind:'turn'|'terminal'|'phase'|'stop'|'status'
  phase?:Phase
  success?:boolean
  failure?:boolean
  hash?:Buffer
}
const phaseByEvent = new Map<string,Phase>([
  ['approval_request','approval'],['question_request','question'],['interactive_prompt','question'],
  ['question_resolved','running'],['approval_resolved','running'],['agent_reasoning','thinking'],
  ['tool_call','tool'],['tool_result','running'],
])
const phaseByStatus = new Map<string,Phase>([
  ['running','running'],['busy','running'],['retry','running'],['waiting','running'],
  ['waiting_approval','approval'],['waiting_question','question'],
])

export function watchTransition(type:string, p:Record<string,unknown>):Transition | null {
  if (p.resync !== undefined && p.resync !== false || p.is_subagent || p.agent_id ||
    p.actor_scope !== undefined && p.actor_scope !== 'root') return null
  if (type === 'agent_reasoning' && (Number(p.chunk_seq) > 0 || Number(p.revision) > 1)) return null
  const source = p.memory_source as {source_path?:string,source_gap_reason?:string} | undefined
  if (source?.source_path === 'historical_resync' || source?.source_gap_reason === 'historical_replay') return null
  if (type === 'turn_status' && p.turn_reason === 'daemon_restart_reconcile') return {kind:'stop'}
  const phase = phaseByEvent.get(type)
  if (!phase && type !== 'turn_status' && type !== 'session_status') return null
  const hash = typeof p.turn_id === 'string' && p.turn_id.trim() ? createHash('sha256').update(p.turn_id).digest() : undefined
  if (phase) return { kind:'phase', phase, hash }
  if (type === 'session_status') {
    if (typeof p.status !== 'string') return null
    const status = p.status
    const next = phaseByStatus.get(status)
    if (next) return {kind:'status', phase:next}
    if (['idle','completed','disconnected'].includes(status)) return {kind:'stop'}
    if (!['error','killed','exited'].includes(status)) return null
    // Explicit user stops may send killed with no reason or exited/user_interrupt.
    if (p.exit_reason === 'user_interrupt' || p.exit_reason === 'normal_exit') return {kind:'stop'}
    if (status === 'error' || p.exit_reason === 'process_crash' || p.exit_reason === 'signal_kill') {
      return {kind:'terminal',failure:true,hash}
    }
    return {kind:'stop'}
  }
  if (!hash || typeof p.turn_status !== 'string') return null
  const status = p.turn_status
  // Older Codex projections map unknown native states to "completed" and
  // carry the original value in turn_reason, including native:inProgress.
  if (status === 'completed' && typeof p.turn_reason === 'string' && p.turn_reason.startsWith('native:')
    && p.turn_reason !== 'native:completed') return null
  if (['completed','failed','interrupted','abandoned'].includes(status)) {
    return {kind:'terminal',success:status === 'completed',failure:status === 'failed',hash}
  }
  const next = phaseByStatus.get(status)
  return next ? { kind:'turn', phase:next, hash } : null
}

// Called only on an inserted canonical row, on its fenced transaction client.
// No network I/O, no history scans and no work for streamed agent_text.
export async function recordWatchEvent(db:DB,input:MaterializationInput,eventId:number):Promise<void> {
  if (!input.sessionId || input.userId === null) return
  const t = watchTransition(input.eventType,input.payload)
  if (!t) return
  const legacyFailure = input.eventType === 'session_status' && t.failure && !t.hash
  const params = [input.sessionId,input.userId,eventId,
    legacyFailure ? createHash('sha256').update('session-status:'+eventId).digest() : t.hash ?? null]
  if (t.kind === 'phase' || t.kind === 'stop' || t.kind === 'status') {
    await db.query(`UPDATE session_watch_state w SET phase=$5,
        started_at=CASE WHEN $5::text IS NULL THEN NULL ELSE COALESCE(w.started_at,$7::timestamptz,now()) END,
        ended_phase=$6,last_event_id=$3,
        turn_hash=CASE WHEN $8 AND w.phase IS NULL THEN NULL ELSE w.turn_hash END
      FROM sessions s WHERE s.id=w.session_row AND s.session_id=$1 AND s.user_id=$2 AND w.user_id=s.user_id
        AND w.last_event_id<$3 AND (w.turn_hash IS NULL OR $4::bytea IS NULL OR w.turn_hash=$4)
        AND ($8 OR w.phase IS NOT NULL) AND w.phase IS DISTINCT FROM $5`,
    [...params,t.phase ?? null,t.success === false ? 'failed' : 'completed',input.receivedAt,t.kind === 'status'])
    return
  }
  const terminal = t.kind === 'terminal'
  await db.query(`
    WITH candidate AS (
      -- An old session_status.error lacks a turn_id. Reuse the current
      -- failure identity even when a preceding idle has already closed it.
      SELECT s.id,s.user_id,COALESCE(CASE WHEN $10 THEN (
          SELECT turn_hash FROM session_watch_state WHERE session_row=s.id AND (phase IS NOT NULL OR ended_phase='failed')
        ) END,$4::bytea) AS turn_hash
      FROM sessions s WHERE s.session_id=$1 AND s.user_id=$2 AND ${watchable}
    ), changed AS (
      INSERT INTO session_watch_state AS w(session_row,user_id,last_event_id,turn_hash,phase,started_at,ended_phase)
      SELECT c.id,c.user_id,$3,c.turn_hash,$5,CASE WHEN NOT $6 THEN COALESCE($7::timestamptz,now()) END,
        CASE WHEN $6 AND NOT $8 THEN 'failed' ELSE 'completed' END
      FROM candidate c WHERE NOT EXISTS(
        SELECT FROM session_watch_terminals t WHERE t.session_row=c.id AND t.turn_hash=c.turn_hash)
      ON CONFLICT(session_row) DO UPDATE SET last_event_id=$3,turn_hash=EXCLUDED.turn_hash,phase=$5,ended_phase=EXCLUDED.ended_phase,
        started_at=CASE WHEN NOT $6 AND (w.turn_hash=EXCLUDED.turn_hash OR w.turn_hash IS NULL) AND w.phase IS NOT NULL
          THEN w.started_at ELSE EXCLUDED.started_at END
      WHERE w.user_id=EXCLUDED.user_id AND w.last_event_id<$3
        AND (NOT $6 OR w.turn_hash IS NULL OR w.turn_hash=EXCLUDED.turn_hash)
      RETURNING w.session_row,w.user_id,w.watch_id,w.watched_at,w.turn_hash
    ), result_source AS (
      -- Preserve the current phase on a late terminal, but index the original
      -- turn at this materialization fence. The terminal PK absorbs retries.
      SELECT * FROM changed
      UNION ALL
      SELECT w.session_row,w.user_id,w.watch_id,w.watched_at,c.turn_hash
      FROM candidate c JOIN session_watch_state w ON w.session_row=c.id AND w.user_id=c.user_id
      WHERE $6 AND NOT EXISTS (SELECT FROM changed)
    )
    INSERT INTO session_watch_terminals(session_row,turn_hash,watch_id,created_at,failure,device_ids,recipient,result_event,return_ref)
      SELECT c.session_row,c.turn_hash,c.watch_id,COALESCE($7::timestamptz,clock_timestamp()),$9,
        CASE WHEN $9 THEN (
            SELECT array_agg(d.id) FROM devices d LEFT JOIN session_watch_installations i
              ON i.user_id=d.user_id AND i.device_id=d.id
            WHERE d.user_id=c.user_id AND COALESCE(i.failure_enabled,true))
          WHEN $8 AND c.watch_id IS NOT NULL AND c.watched_at<=COALESCE($7::timestamptz,clock_timestamp()) THEN
            (SELECT array_agg(i.device_id) FROM session_watch_installations i WHERE i.user_id=c.user_id
              AND i.device_id IS NOT NULL AND i.completion_enabled) END,
        CASE WHEN $9 OR ($8 AND c.watch_id IS NOT NULL AND c.watched_at<=COALESCE($7::timestamptz,clock_timestamp())) THEN c.user_id END,
        $3, CASE WHEN $9 OR ($8 AND c.watch_id IS NOT NULL AND c.watched_at<=COALESCE($7::timestamptz,clock_timestamp())) THEN gen_random_uuid() END
      FROM result_source c WHERE $6
      ON CONFLICT DO NOTHING`,[...params,t.phase ?? null,terminal,input.receivedAt,t.success === true,t.failure === true,!!legacyFailure])
}

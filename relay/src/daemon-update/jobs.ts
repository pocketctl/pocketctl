import { randomUUID } from 'node:crypto'
import type pg from 'pg'

export const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
export const stableTag = /^v(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/
const phases = ['queued','preparing','awaiting_authorization','switching','verifying','rolling_back','restored','succeeded','rolled_back','failed','needs_attention'] as const
type Phase = typeof phases[number]
interface Recovery {
  total: number
  restored: number
  pending: {id: string, reason: string}[]
  server_changed: boolean
}

// The daemon supplies a small, owner-visible summary. Drop unknown fields,
// paths, RPC errors and unbounded identifiers before persistence.
export function recoveryReport(raw: unknown): Recovery | null {
  if (!raw || typeof raw !== 'object') return null
  const {total, restored, pending, server_changed} = raw as Recovery
  if (!Number.isSafeInteger(total) || total < 0 || total > 100000 || !Number.isSafeInteger(restored) ||
      restored < 0 || restored > total || !Array.isArray(pending) || pending.length > Math.min(total-restored, 3) ||
      typeof server_changed !== 'boolean') return null
  const entries: Recovery['pending'] = []
  for (const item of pending) {
    if (!item || typeof item.id !== 'string' || (item.id !== '' && !/^[a-f0-9]{8}$/i.test(item.id)) ||
        !['missing','timeout','backend','runtime'].includes(item.reason)) return null
    entries.push({id:item.id, reason:item.reason})
  }
  return {total, restored, pending:entries, server_changed}
}

export interface UpdateJob {
  recovery?: Recovery | null
  id: string
  source_instance: string
  source_version: string
  target_version: string
  phase: Phase
  detail: string
  finished: boolean
}
export class UpdateRejected extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}
export function newer(current: string, target: string) {
  if (!stableTag.test(target)) return false
  const match = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([A-Za-z0-9.-]+))?$/.exec(current)
  if (!match) return false
  const parts = target.slice(1).split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = parts[i] - Number(match[i + 1])
    if (diff) return diff > 0
  }
  return !!match[4]
}

export async function latestJob(pool: pg.Pool, host: string, owner: number, activeOnly=false, registration: string|null=null) {
  const {rows} = await pool.query<UpdateJob>(`SELECT id,source_instance,source_version,target_version,phase,detail,finished,recovery
    FROM daemon_update_jobs WHERE daemon_id=$1 AND user_id=$2 AND (NOT $3 OR NOT finished)
    AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM daemons d WHERE d.daemon_id=$1 AND d.user_id=$2
        AND d.status='online' AND d.registration_id=$4))
    ORDER BY created_at DESC LIMIT 1`, [host, owner, activeOnly, registration])
  return rows[0] ?? null
}

// All admission paths lock the same host row. The partial unique index also fences other writers.
export async function requestJob(pool: pg.Pool, host: string, owner: number, key: string, target: string,
  live: () => {version: string, supported: boolean, instance: string} | undefined,
  eligible: () => Promise<string|null>) {
  if (!uuid.test(key) || !stableTag.test(target)) throw new UpdateRejected(400, 'invalid_update_request')
  // Cached catalogue work precedes the row lock; receipt replay still works offline.
  const [{rows:[prior]}, {rows:[active]}] = await Promise.all([
    pool.query('SELECT job_id FROM daemon_update_requests WHERE user_id=$1 AND daemon_id=$2 AND request_id=$3',[owner,host,key]),
    pool.query('SELECT id FROM daemon_update_jobs WHERE user_id=$1 AND daemon_id=$2 AND NOT finished',[owner,host])
  ])
  const release = prior || active || !live()?.supported ? null : await eligible()
  const tx = await pool.connect()
  try {
    await tx.query('BEGIN')
    const owned = await tx.query('SELECT 1 FROM daemons WHERE daemon_id=$1 AND user_id=$2 FOR UPDATE',[host,owner])
    if (!owned.rowCount) throw new UpdateRejected(404,'host_not_found')
    const replay = await tx.query<UpdateJob>(`SELECT j.* FROM daemon_update_requests r JOIN daemon_update_jobs j ON r.job_id=j.id
      WHERE r.user_id=$1 AND r.daemon_id=$2 AND r.request_id=$3`, [owner,host,key])
    let job = replay.rows[0]
    if (job && job.target_version !== target) throw new UpdateRejected(409,'idempotency_conflict')
    if (!job) {
      const active = await tx.query<UpdateJob>('SELECT * FROM daemon_update_jobs WHERE daemon_id=$1 AND user_id=$2 AND NOT finished',[host,owner])
      job = active.rows[0]
      if (job && job.target_version !== target) throw new UpdateRejected(409,'host_update_in_progress')
      if (!job) {
        const conn = live()
        if (!conn?.supported) throw new UpdateRejected(409,conn ? 'host_update_unsupported' : 'host_offline')
        if (!newer(conn.version,target)) throw new UpdateRejected(409,'target_not_newer')
        if (!release) throw new UpdateRejected(503,'release_unavailable')
        if (release !== target) throw new UpdateRejected(409,'release_changed')
        const created = await tx.query<UpdateJob>(`INSERT INTO daemon_update_jobs
          (id,daemon_id,user_id,source_version,target_version,source_instance) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [randomUUID(),host,owner,conn.version,target,conn.instance])
        job = created.rows[0]
      }
      await tx.query('INSERT INTO daemon_update_requests(user_id,daemon_id,request_id,job_id) VALUES ($1,$2,$3,$4)',[owner,host,key,job.id])
    }
    await tx.query('COMMIT')
    return job
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally { tx.release() }
}

export async function applyReceipt(pool: pg.Pool, host: string, owner: number, runtime: {version:string, instance:string, registration:string},
  msg: {request_id?: string,target_version?: string,phase?: string,detail?: string,recovery?: unknown}, lateConfirmation = false) {
  const phase = msg.phase as Phase
  if (!uuid.test(msg.request_id ?? '') || !phases.includes(phase) || typeof msg.target_version !== 'string') return
  // Receipts can be delayed across a reconnect. Monotonic transitions and immutable terminal rows
  // prevent a stale progress frame from undoing a completed rollback.
  const predecessors = phases.slice(0, phases.indexOf(phase) + 1).filter(p =>
    !['succeeded','rolled_back','failed','needs_attention'].includes(p))
  if (phase === 'succeeded') predecessors.splice(0,predecessors.length,'verifying')
  if (phase === 'rolled_back') predecessors.splice(0,predecessors.length,'restored')
  if (phase === 'failed') predecessors.splice(0,predecessors.length,'queued','preparing','awaiting_authorization','switching')
  const recheck = phase === 'rolled_back' && lateConfirmation
  const recovery = ['switching','rolling_back','needs_attention'].includes(phase) ? recoveryReport(msg.recovery) : null
  const done = ['succeeded','rolled_back','failed'].includes(phase)
  await pool.query(`WITH live AS (
      SELECT 1 FROM daemons WHERE daemon_id=$2 AND user_id=$3 AND registration_id=$10 AND status='online' FOR SHARE
    ) UPDATE daemon_update_jobs SET phase=$4, detail=$5, finished=$6, recovery=$12::jsonb, updated_at=now()
    WHERE EXISTS (SELECT 1 FROM live) AND id=$1 AND daemon_id=$2 AND user_id=$3 AND NOT finished
      AND (phase=ANY($7::text[]) OR (phase='needs_attention' AND detail='restored_service_unhealthy'
        AND ($13::boolean OR ($4='needs_attention' AND $5=detail AND $12::jsonb IS NOT NULL))))
      AND target_version=$8 AND ($4 NOT IN ('succeeded','rolled_back') OR source_instance<>$11::uuid) AND ($4 <> 'succeeded' OR ltrim(target_version,'v')=ltrim($9,'v'))
      AND ($4 <> 'rolled_back' OR ltrim(source_version,'v')=ltrim($9,'v'))
      AND (phase,detail,recovery) IS DISTINCT FROM ($4,$5,$12::jsonb)`, [msg.request_id,host,owner,phase,
      typeof msg.detail === 'string' ? msg.detail.slice(0,400) : '',done,predecessors,msg.target_version,runtime.version,runtime.registration,runtime.instance,recovery,recheck])
}

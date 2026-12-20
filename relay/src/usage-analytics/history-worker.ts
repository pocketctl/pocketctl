import {usingRecordStore} from './daily-query.js'
import {initialDelay,claimHealthyMaintenance} from '../ops/storage-maintenance.js'
import {buildRevisionBase} from './revision.js'
import {pruneExpiredReports,reportSweep} from './reports.js'
import type pg from 'pg'
import { partialDayMark } from './history-query.js'
import { buildHistoryDay } from './history-build.js'

const intervalMs = 5_000
// Jitter keeps a batch of hot days from repeatedly waking up together.
export function historyRetrySeconds(failures: number, random = Math.random()) {
  return Math.min(3600, Math.round(60 * 2 ** Math.min(6, failures) * (1 + random * 0.25)))
}
const batchSize = 1
const retentionBatchSize = 64
const utcToday = "(statement_timestamp() AT TIME ZONE 'UTC')::date"
const dirty = `NOT ${usingRecordStore} AND (built_revision IS DISTINCT FROM revision OR
  (tokens<>'[]'::jsonb AND token_composition_revision IS DISTINCT FROM revision))`
const key = 'owner_user_id=$1 AND daemon_id=$2 AND day=$3::date'

const hourEnd = "(date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')"
const dayStart = "(day::timestamp AT TIME ZONE 'UTC')"
const mark = partialDayMark('h.owner_user_id','h.daemon_id',dayStart,hourEnd)
const hourlyDue = `NOT ${usingRecordStore} AND h.day=${utcToday} AND ${hourEnd}>${dayStart} AND
  (h.hourly_through IS DISTINCT FROM ${hourEnd} OR h.hourly_mark IS DISTINCT FROM ${mark})`
export interface HistoryDayKey {
  owner_user_id: number
  daemon_id: string
  day: string
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code
}

/** Return false if the key is already built, skipped by another worker, or raced a source write. */
export async function refreshHistoryDay(pool: pg.Pool, day: HistoryDayKey, hourly = false, guarded = false): Promise<boolean> {
  const client = await pool.connect().catch(error=>{
    console.error('[usage-history] day refresh failed',{step:'connect',code:errorCode(error)})
    throw error
  })
  const values = [day.owner_user_id, day.daemon_id, day.day]
  let revision: string | undefined
  let failures = 0
  let step = 'claim'
  let discardClient = false
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='1s'")
    if (guarded && !hourly && !await claimHealthyMaintenance(client)) {
      await client.query('ROLLBACK')
      return false
    }
    // Only refreshers take this advisory lock. Source transactions can still
    // commit during the build, in which case REPEATABLE READ protects publish.
    const lock = await client.query<{ acquired: boolean }>(`
      SELECT pg_try_advisory_xact_lock(hashtextextended(
        jsonb_build_array('usage-history-day', $1::int, $2::text, $3::text)::text, 0)) AS acquired
    `, values)
    if (!lock.rows[0].acquired) {
      await client.query('ROLLBACK')
      return false
    }
    const due = hourly ? hourlyDue : `${dirty} AND day BETWEEN ${utcToday}-364 AND ${utcToday}-1`
    const state = await client.query<{ revision: string; failures: number; through: Date | null; mark: string | null }>(`
      SELECT revision::text, failures,${hourly ? hourEnd : 'NULL::timestamptz'} AS through,
        ${hourly ? mark : 'NULL::numeric'} AS mark
      FROM public.usage_history_days h WHERE ${key} AND ${due} AND retry_at<=statement_timestamp()
    `, values)
    const row = state.rows[0]
    revision = row?.revision
    if (!row) {
      await client.query('ROLLBACK')
      return false
    }
    failures = row.failures
    step = 'build'
    const data = await buildHistoryDay(client, day.owner_user_id, day.daemon_id, day.day, row.through ?? undefined)
    step = 'publish'
    const update = row.through ? await client.query(`
      UPDATE public.usage_history_days SET hourly_through=$5,hourly_mark=$6,
        hourly_payload=jsonb_build_object('tokens',$7::jsonb,'calls',$8::jsonb,'skills',$9::jsonb),failures=0,retry_at='-infinity'
      WHERE ${key} AND revision=$4::bigint
    `, [...values, revision, row.through, row.mark, data.tokens, data.calls, data.skills]) : await client.query(`
      UPDATE public.usage_history_days
      SET built_revision=revision, token_composition_revision=revision, tokens=$5::jsonb, residual=$6::jsonb, calls=$7::jsonb, skills=$8::jsonb,
        hourly_through=NULL,hourly_mark=NULL,hourly_payload=NULL,failures=0,retry_at='-infinity'
      WHERE ${key} AND revision=$4::bigint AND ${dirty}
    `, [...values, revision, data.tokens, data.residual, data.calls, data.skills])
    await client.query('COMMIT')
    return update.rowCount === 1
  } catch (error) {
    try {
      await client.query('ROLLBACK')
      if (errorCode(error) === '40001') return false
      if (revision !== undefined) {
        await client.query('BEGIN')
        await client.query("SET LOCAL statement_timeout='1s'; SET LOCAL lock_timeout='500ms'")
        await client.query(`
          UPDATE public.usage_history_days SET failures=least(failures+1,30),retry_at=statement_timestamp()+make_interval(secs=>$5)
          WHERE ${key} AND revision=$4::bigint
        `, [...values, revision, historyRetrySeconds(failures)])
        await client.query('COMMIT')
      }
    } catch {
      // Discard a connection whose cleanup failed, so it cannot leave an open
      // transaction in the pool. The unbuilt key remains eligible for retry.
      discardClient = true
    }
    console.error('[usage-history] day refresh failed', { step, day: day.day, hourly, failures: failures + 1, code: errorCode(error) })
    throw error
  } finally {
    client.release(discardClient)
  }
}

// The legacy path uses one autocommit statement. Keep every guarded scan
// or prune on a single checked-out connection, even with a one-client pool.
type QueryDB = Pick<pg.Pool, 'query'>
async function historyBatch<T>(pool: pg.Pool, guarded: boolean, work: (db: QueryDB) => Promise<T>) {
  if (!guarded) return work(pool)
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL statement_timeout='1s'; SET LOCAL lock_timeout='100ms'")
    if (!await claimHealthyMaintenance(client)) {
      await client.query('ROLLBACK')
      return undefined
    }
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally {
    client.release(discard)
  }
}

async function pruneHistoryDays(pool: QueryDB) {
  return pool.query(`
    WITH expired AS (
      SELECT owner_user_id, daemon_id, day FROM public.usage_history_days
      WHERE day < ((statement_timestamp()-interval '5 minutes') AT TIME ZONE 'UTC')::date-364
      ORDER BY day, owner_user_id, daemon_id LIMIT $1 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.usage_history_days h USING expired e
    WHERE (h.owner_user_id,h.daemon_id,h.day)=(e.owner_user_id,e.daemon_id,e.day)
  `, [retentionBatchSize])
}

export function createHistoryWorker(pool: pg.Pool, delay={online:initialDelay(), history:120000+Math.floor(Math.random()*60000)}) {
  let generation=0
  let draining: Promise<void>|undefined
  let historyAfter = Infinity
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  let canBuildBase:boolean|undefined
  const sweep=reportSweep(pool)
  let nextPrune = 0
  let nextReportPrune=0
  let nextHourlyRefresh = 0

  const reportError = (error: unknown): void => {
    console.error('[usage-history] refresh failed', { code: errorCode(error) })
  }

  const run = async (boot:number): Promise<void> => {
    const live=()=>running&&generation===boot
    const candidates: Array<HistoryDayKey & { hourly: boolean }> = []
    const startedAt = Date.now()
    if (startedAt >= nextHourlyRefresh) {
      const due = await pool.query<HistoryDayKey>(`
        SELECT owner_user_id, daemon_id, to_char(day, 'YYYY-MM-DD') AS day
        FROM public.usage_history_days h WHERE ${hourlyDue} AND retry_at<=statement_timestamp()
        ORDER BY owner_user_id,daemon_id LIMIT $1
      `, [batchSize])
      candidates.push(...due.rows.map(day => ({ ...day, hourly: true })))
      // Drain a backlog in bounded batches. Recheck late corrections and failed
      // partial days within a minute, even without a new hour boundary.
      nextHourlyRefresh = due.rows.length === batchSize ? 0 : Math.min(startedAt + 60_000, (Math.floor(startedAt / 3_600_000) + 1) * 3_600_000)
    }
    if(!live())return
    const guarded=Boolean(process.env.PERSONAL_USAGE_DAILY_READ_OWNERS?.trim())||process.env.STORAGE_MAINTENANCE_GUARD==='1'
    const daily = startedAt >= historyAfter ? await historyBatch(pool, guarded, db => db.query<HistoryDayKey>(`
      SELECT owner_user_id, daemon_id, to_char(day, 'YYYY-MM-DD') AS day FROM public.usage_history_days
      WHERE ${dirty} AND retry_at <= statement_timestamp()
        AND day BETWEEN ${utcToday}-364 AND ${utcToday}-1
      ORDER BY day DESC, owner_user_id, daemon_id LIMIT $1
    `, [batchSize])) : undefined
    if (daily) candidates.push(...daily.rows.map(day => ({ ...day, hourly: false })))
    for (const day of candidates) {
      if (!live()) return
      try {
        await refreshHistoryDay(pool, day, day.hourly, guarded)
      } catch { /* refreshHistoryDay records the stage and retry count. */ }
    }
    if(live() && process.env.PERSONAL_USAGE_REPORT_WRITE==='true')await sweep()
    if (!daily || !live()) return
    if(process.env.PERSONAL_USAGE_REPORT_WRITE==='true' && Date.now()>=nextReportPrune){
      const deleted=await historyBatch(pool, guarded, db => pruneExpiredReports(db, retentionBatchSize))
      if (!deleted) return
      nextReportPrune=deleted.rowCount===retentionBatchSize?0:Date.now()+60_000
    }
    if (live() && Date.now() >= nextPrune) {
      const pruned = await historyBatch(pool, guarded, pruneHistoryDays)
      if (!pruned) return
      nextPrune = Date.now() + 60_000
    }
    // A restricted history-only role remains usable during a rolling grant.
    if (live() && canBuildBase===undefined) {
      const access=await pool.query(`SELECT bool_and(coalesce(has_table_privilege(
        current_user,to_regclass('public.'||name),permission),false)) AS allowed
        FROM (VALUES ('usage_revision_bases','SELECT'),('usage_revision_bases','UPDATE'),
          ('usage_revision_bases','INSERT'),('usage_revision_dirty','SELECT'),
          ('usage_revision_dirty','DELETE'),('usage_revision_dirty','UPDATE')) grants(name,permission)`)
      canBuildBase=access.rows[0].allowed
    }
    if(live() && canBuildBase)await buildRevisionBase(pool,undefined,guarded).catch(reportError)

  }

  const schedule = (delay: number,boot:number): void => {
    if (!running||boot!==generation) return
    timer = setTimeout(() => {
      timer = undefined
      if(!running||boot!==generation)return
      active = run(boot).catch(reportError).finally(() => {
        if(boot===generation)active = undefined
        schedule(intervalMs,boot)
      })
    }, delay)
    timer.unref()
  }

  return {
    start(): void {
      if (running) return
      running = true
      historyAfter=Date.now()+delay.history
      const boot=++generation
      if(draining)void draining.then(()=>schedule(delay.online,boot))
      else schedule(delay.online,boot)
    },
    async stop(): Promise<void> {
      running = false
      generation++
      if (timer) clearTimeout(timer)
      timer = undefined
      const previous=draining=active??draining
      await previous
      if(draining===previous)draining=undefined
      if(active===previous)active=undefined
    },
  }
}

import {buildRevisionBase} from './revision.js'
import {reportSweep} from './reports.js'
import type pg from 'pg'
import { partialDayMark } from './history-query.js'
import { buildHistoryDay } from './history-build.js'

const intervalMs = 5_000
// Jitter keeps a batch of hot days from repeatedly waking up together.
export function historyRetrySeconds(failures: number, random = Math.random()) {
  return Math.min(3600, Math.round(60 * 2 ** Math.min(6, failures) * (1 + random * 0.25)))
}
const batchSize = 8
const retentionBatchSize = 64
const utcToday = "(statement_timestamp() AT TIME ZONE 'UTC')::date"
const dirty = "(built_revision IS DISTINCT FROM revision OR (tokens<>'[]'::jsonb AND token_composition_revision IS DISTINCT FROM revision))"
const key = 'owner_user_id=$1 AND daemon_id=$2 AND day=$3::date'

const hourEnd = "(date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')"
const dayStart = "(day::timestamp AT TIME ZONE 'UTC')"
const mark = partialDayMark('h.owner_user_id','h.daemon_id',dayStart,hourEnd)
const hourlyDue = `h.day=${utcToday} AND ${hourEnd}>${dayStart} AND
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
export async function refreshHistoryDay(pool: pg.Pool, day: HistoryDayKey, hourly = false): Promise<boolean> {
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

async function pruneHistoryDays(pool: Pick<pg.Pool, 'query'>): Promise<void> {
  await pool.query(`
    WITH expired AS (
      SELECT owner_user_id, daemon_id, day FROM public.usage_history_days
      WHERE day < ${utcToday}-364
      ORDER BY day, owner_user_id, daemon_id LIMIT $1 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.usage_history_days h USING expired e
    WHERE (h.owner_user_id,h.daemon_id,h.day)=(e.owner_user_id,e.daemon_id,e.day)
  `, [retentionBatchSize])
}

export function createHistoryWorker(pool: pg.Pool) {
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  let canBuildBase:boolean|undefined
  const sweep=reportSweep(pool)
  let nextPrune = 0
  let nextHourlyRefresh = 0

  const reportError = (error: unknown): void => {
    console.error('[usage-history] refresh failed', { code: errorCode(error) })
  }

  const run = async (): Promise<void> => {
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
    const daily = await pool.query<HistoryDayKey>(`
      SELECT owner_user_id, daemon_id, to_char(day, 'YYYY-MM-DD') AS day FROM public.usage_history_days
      WHERE ${dirty} AND retry_at <= statement_timestamp()
        AND day BETWEEN ${utcToday}-364 AND ${utcToday}-1
      ORDER BY day DESC, owner_user_id, daemon_id LIMIT $1
    `, [batchSize])
    candidates.push(...daily.rows.map(day => ({ ...day, hourly: false })))
    for (const day of candidates) {
      if (!running) return
      try {
        await refreshHistoryDay(pool, day, day.hourly)
      } catch { /* refreshHistoryDay records the stage and retry count. */ }
    }
    if (running && Date.now() >= nextPrune) {
      nextPrune = Date.now() + 60_000
      await pruneHistoryDays(pool)
    }
    // A restricted history-only role remains usable during a rolling grant.
    if (running && canBuildBase===undefined) {
      const access=await pool.query(`SELECT bool_and(coalesce(has_table_privilege(
        current_user,to_regclass('public.'||name),permission),false)) AS allowed
        FROM (VALUES ('usage_revision_bases','SELECT'),('usage_revision_bases','UPDATE'),
          ('usage_revision_bases','INSERT'),('usage_revision_dirty','SELECT'),
          ('usage_revision_dirty','DELETE'),('usage_revision_dirty','UPDATE')) grants(name,permission)`)
      canBuildBase=access.rows[0].allowed
    }
    if(running && canBuildBase)await buildRevisionBase(pool).catch(reportError)
    if(running && process.env.PERSONAL_USAGE_REPORT_WRITE==='true')await sweep()

  }

  const schedule = (delay: number): void => {
    if (!running) return
    timer = setTimeout(() => {
      timer = undefined
      active = run().catch(reportError).finally(() => {
        active = undefined
        schedule(intervalMs)
      })
    }, delay)
    timer.unref()
  }

  return {
    start(): void {
      if (running) return
      running = true
      schedule(0)
    },
    async stop(): Promise<void> {
      running = false
      if (timer) clearTimeout(timer)
      timer = undefined
      await active
    },
  }
}

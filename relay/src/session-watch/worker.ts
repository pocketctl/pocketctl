import type pg from 'pg'
import { sendLiveActivity, sendPushNotification, sessionCompletionPush, sessionStatusPush } from '../push.js'
import { activityAction } from './activity.js'
import { getWatchSnapshot, watchable } from './progress.js'

type Delivery = { alert:typeof sendPushNotification, live:typeof sendLiveActivity }
const delivery:Delivery = { alert:sendPushNotification,live:sendLiveActivity }

// The common idle tick uses one checkout. This snapshot is only a work hint:
// neither a failed poll nor a failed final authorization query consumes a job.
async function pendingWork(pool: pg.Pool) {
  const {rows} = await pool.query<{live:boolean, alerts:unknown[]}>(`
    WITH pending AS (
      SELECT session_row,turn_hash FROM session_watch_terminals
        WHERE device_ids IS NOT NULL ORDER BY created_at LIMIT 8
    )
    SELECT EXISTS(SELECT FROM session_watch_installations
      WHERE live_enabled AND dirty AND next_send_at<=now()) AS live,
      COALESCE(jsonb_agg(jsonb_build_object('id',session_row,'turn',encode(turn_hash,'hex'))),'[]') AS alerts
    FROM pending`)
  return rows[0]
}

// Lock only still-pending rows. Claim and validate in a single statement so
// a database error rolls back both. No fallible checkout between claim and
// transport. An ambiguous transport result must never be automatically retried.
async function dispatchAlerts(pool:pg.Pool,send:Delivery['alert'],alerts:unknown[]) {
  const jobs = await pool.query(`
    WITH pending AS (
      SELECT t.session_row,t.turn_hash,t.watch_id,t.device_ids,t.created_at,t.failure,t.return_ref,t.delivery_revoked
      FROM jsonb_to_recordset($1::jsonb) AS hint(id integer,turn text)
      JOIN session_watch_terminals t ON t.session_row=hint.id AND t.turn_hash=decode(hint.turn,'hex')
      WHERE t.device_ids IS NOT NULL ORDER BY t.created_at FOR UPDATE OF t SKIP LOCKED
    ), claimed AS (
      UPDATE session_watch_terminals t SET device_ids=NULL,watch_id=NULL FROM pending p
        WHERE t.session_row=p.session_row AND t.turn_hash=p.turn_hash
        RETURNING p.session_row,p.turn_hash,p.watch_id,p.device_ids,p.created_at,p.failure,p.return_ref,p.delivery_revoked
    )
    SELECT s.session_id,d.device_token,s.user_id,d.id AS device_id,d.platform,c.failure,c.return_ref,
      c.session_row,c.turn_hash,c.watch_id FROM claimed c
      JOIN session_watch_state w ON w.session_row=c.session_row
      JOIN sessions s ON s.id=w.session_row AND s.user_id=w.user_id
      JOIN devices d ON d.user_id=s.user_id AND d.id=ANY(c.device_ids)
      LEFT JOIN session_watch_installations i ON i.user_id=d.user_id AND i.device_id=d.id
    WHERE NOT c.delivery_revoked AND c.created_at>now()-interval '15 minutes' AND ${watchable}
      AND NOT EXISTS(SELECT FROM devices newer WHERE newer.device_token=d.device_token
        AND (newer.last_seen_at,newer.id)>(d.last_seen_at,d.id))
      AND (CASE WHEN c.failure THEN COALESCE(i.failure_enabled,true)
        ELSE c.watch_id=w.watch_id AND i.completion_enabled END)`,[JSON.stringify(alerts)])
  await Promise.all(jobs.rows.map(async d => {
    const push=d.failure ? sessionStatusPush('','error',d.session_id) : sessionCompletionPush(d.session_id)
    if (d.return_ref && push.data && process.env.SESSION_CONTINUITY!=='off') push.data.return_ref=d.return_ref
    return send(pool,d.device_token,d.platform,push)
  }))
}

async function dispatchActivities(pool:pg.Pool,send:Delivery['live']) {
  // A short claim, with no checked-out connection held during APNs I/O.
  // xmin distinguishes changes made during delivery, including a new update token.
  const jobs = await pool.query(`
    WITH pending AS (
      SELECT installation_id FROM session_watch_installations
        WHERE live_enabled AND dirty AND next_send_at<=now() ORDER BY next_send_at LIMIT 16 FOR UPDATE SKIP LOCKED
    )
    UPDATE session_watch_installations i SET next_send_at=clock_timestamp()+interval '15 seconds'
      FROM pending WHERE i.installation_id=pending.installation_id
      RETURNING i.installation_id,i.user_id,i.start_token,i.activity_token,i.dismissed,i.last_state,i.ended_phase,i.xmin::text AS version`)
  await Promise.all(jobs.rows.map(async job => {
    const state = (await getWatchSnapshot(pool,job.user_id)).activity
    const action = activityAction(job,state)
    const id = [job.installation_id,job.user_id,job.version]
    if (action) {
      const current = await pool.query(`SELECT FROM session_watch_installations
        WHERE installation_id=$1 AND user_id=$2 AND xmin::text=$3 AND live_enabled AND NOT dismissed`,id)
      if (!current.rowCount) {
        await pool.query(`UPDATE session_watch_installations SET next_send_at=now()
          WHERE installation_id=$1 AND user_id=$2`,id.slice(0,2))
        return
      }
      const result = await send(action)
      if (result === 'retry') return // keep dirty, retry after the lease
      if (result === 'invalid') {
        await pool.query(`UPDATE session_watch_installations SET
          start_token=CASE WHEN $4='start' THEN NULL ELSE start_token END,
          activity_token=CASE WHEN $4='start' THEN activity_token ELSE NULL END,
          last_state=NULL,dirty=false WHERE installation_id=$1 AND user_id=$2 AND xmin::text=$3`,[...id,action.event])
        return
      }
    }
    await pool.query(`UPDATE session_watch_installations SET
        dirty=(xmin::text<>$3),
        last_state=CASE WHEN $4 THEN $5::jsonb WHEN $6 OR dismissed THEN NULL ELSE last_state END,
        dismissed=CASE WHEN $6 AND xmin::text=$3 THEN false ELSE dismissed END,
        activity_token=CASE WHEN $7 AND activity_token=$8 THEN NULL ELSE activity_token END,
        next_send_at=clock_timestamp()+interval '1 second'
      WHERE installation_id=$1 AND user_id=$2 AND live_enabled`,
    [...id,!!action,state,state === null,action?.event === 'end',job.activity_token])
  }))
}

export async function drainSessionWatch(pool:pg.Pool,send:Delivery=delivery):Promise<void> {
  return drain(pool,send)
}

async function drain(pool:pg.Pool,send:Delivery,onWork?:(live:boolean,alerts:number)=>void) {
  const {live,alerts} = await pendingWork(pool)
  onWork?.(live,alerts.length)
  const outcomes = await Promise.allSettled([
    live ? dispatchActivities(pool,send.live) : undefined,
    alerts.length ? dispatchAlerts(pool,send.alert,alerts) : undefined,
  ])
  for (const outcome of outcomes) if (outcome.status==='rejected') throw outcome.reason
}

export function startSessionWatchWorker(pool:pg.Pool,ready:()=>boolean) {
  let active = false
  const timer = setInterval(async () => {
    if (active || !ready()) return
    active = true
    let work: {live:boolean, alerts:number} | undefined
    try { await drain(pool,delivery,(live,alerts)=>{ work={live,alerts} }) }
    catch (error) {
      console.error('[session-watch] poll failed', {
        stage:work?'pending':'probe', ...work, errorName:error instanceof Error ? error.name : 'unknown',
      })
    }
    finally { active = false }
  },1000)
  timer.unref()
  return () => clearInterval(timer)
}

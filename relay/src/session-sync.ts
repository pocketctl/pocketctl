import type pg from 'pg'
import { getUserPlanAndWhitelist, lockSessionMaterializationFence } from './db.js'
import { quotaEnforcementMode, resolveEntitlements } from './entitlements.js'
import { SYNC_HOLDS_SQL, UNSETTLED_RESERVATION_COUNT_SQL } from './quota.js'

const live = ['running','busy','retry','idle','waiting','waiting_approval','waiting_question']
export const syncCapability = 'session_sync_v1'
export type AdmissionResult = 'allowed' | 'denied' | 'stopped' | 'unavailable'

async function transaction<T>(pool: pg.Pool, user: number, session: string,
  action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    await c.query('SELECT pg_advisory_xact_lock($1)', [user])
    await c.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE',[user])
    await lockSessionMaterializationFence(c,session)
    const value = await action(c)
    await c.query('COMMIT')
    return value
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally { c.release() }
}

// A retry after a lost reply observes the same decision. In particular, an
// overflowed session cannot enter later when a different session releases.
export async function admitLocalSync(pool: pg.Pool, user: number, daemon: string, session: string,
  registration: string, active: boolean): Promise<AdmissionResult> {
  if (!session || session.length > 64 || session.startsWith('pending-')) return 'denied'
  return transaction(pool,user,session,async c => {
    const host = await c.query('SELECT 1 FROM daemons WHERE user_id=$1 AND daemon_id=$2 AND registration_id=$3 FOR SHARE',[user,daemon,registration])
    if (!host.rowCount) return 'unavailable'
    const {plan,whitelist} = await getUserPlanAndWhitelist(c as unknown as pg.Pool,user)
    const limit = quotaEnforcementMode()==='enforce' ? resolveEntitlements(plan,whitelist).maxConcurrentSessions : null
    const key = [user,session]
    const prior = (await c.query('SELECT daemon_id,state FROM session_sync_admissions WHERE user_id=$1 AND session_id=$2',key)).rows[0]
    if (prior?.state==='denied' || prior?.state==='stopped') return prior.state
    if (prior && prior.daemon_id!==daemon) return 'unavailable'
    const row = (await c.query('SELECT daemon_id,user_id,status,sync_stopped_at,source FROM sessions WHERE session_id=$1 FOR UPDATE',[session])).rows[0]
    if (row && (row.user_id!==user || row.daemon_id!==daemon)) return 'unavailable'
    if (row?.sync_stopped_at) return 'stopped'
    if (prior?.state==='pending') {
      await c.query('UPDATE session_sync_admissions SET registration_id=$3 WHERE user_id=$1 AND session_id=$2',[...key,registration])
      return 'allowed'
    }
    if ((await c.query('SELECT 1 FROM deleted_sessions WHERE session_id=$1 UNION ALL SELECT 1 FROM session_aliases WHERE old_session_id=$1',[session])).rowCount) return 'denied'
    const occupied = row && live.includes(row.status)
    // A remote create or resume already owns its slot. A later file watcher
    // must never turn that process into a detachable local terminal.
    if (occupied && row.source==='daemon') return 'allowed'
    const held = (await c.query(`SELECT 1 FROM (${SYNC_HOLDS_SQL}) h WHERE session_id=$2 LIMIT 1`,key)).rowCount
    let state = active && !occupied && !held ? 'pending' : 'admitted'
    if (limit!==null && !occupied && !held && (active || !row)) {
      const counts = (await c.query(UNSETTLED_RESERVATION_COUNT_SQL,[user])).rows[0]
      if (Number(counts.active_count)+Number(counts.reservation_count)>=limit) state='denied'
    }
    await c.query(`INSERT INTO session_sync_admissions(user_id,session_id,daemon_id,state,registration_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(user_id,session_id) DO UPDATE SET state=excluded.state,registration_id=excluded.registration_id,changed_at=now()`,[...key,daemon,state,registration])
    if (state==='denied' && row) {
      await c.query(`UPDATE sessions SET sync_stopped_at=COALESCE(last_activity_at,updated_at,now()),
        exit_reason='sync_stopped',control_mode='legacy_read_only',capabilities='[]'
        WHERE user_id=$1 AND session_id=$2`,key)
    }
    return state==='denied' ? 'denied' : 'allowed'
  })
}

export async function readSessionSync(pool: pg.Pool,user: number) {
  const result = await pool.query(`
    WITH active AS (
      SELECT s.session_id,s.daemon_id,s.agent_type,s.title,s.status,s.source,
        EXISTS (SELECT 1 FROM collaboration_session_agent_bindings b WHERE b.native_session_id=s.session_id) AS team,
        EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.user_id=$1 AND a.daemon_id=s.daemon_id AND a.session_id=s.session_id AND a.state='admitted') AS admitted
      FROM sessions s WHERE s.user_id=$1 AND s.status=ANY($2::text[]) AND NOT COALESCE(s.is_subagent,false)
        AND s.session_id NOT LIKE 'pending-%' AND s.sync_stopped_at IS NULL
    ), holds AS (${SYNC_HOLDS_SQL})
    SELECT a.*,COALESCE(NULLIF(d.alias,''),d.hostname) AS host,d.status='online' AS online
    FROM active a LEFT JOIN daemons d ON d.daemon_id=a.daemon_id AND d.user_id=$1
    UNION ALL
    SELECT NULL,NULL,NULL,NULL,'reserved',NULL,false,false,NULL,false FROM holds h
      WHERE NOT EXISTS (SELECT 1 FROM active a WHERE a.session_id=h.session_id)
    ORDER BY session_id`,[user,live])
  return result.rows.map(row => ({
    session_id:row.session_id, daemon_id:row.daemon_id, host:row.host, title:row.title,
    agent_type:row.agent_type, status:row.status, online:row.online,
    kind: !row.session_id ? 'reserved' : row.team ? 'team' : row.source==='observer' ? 'desktop'
      : row.source==='terminal' ? 'terminal' : 'remote',
    can_stop: !!(row.admitted && row.online && !row.team && ['observer','terminal'].includes(row.source)),
  }))
}

// Only the authenticated owning daemon can acknowledge a local detach. A
// disconnected or uncertain daemon continues to occupy its slot.
export async function confirmSessionSyncStop(pool: pg.Pool,user: number,daemon: string,session: string,receipt?:string) {
  return transaction(pool,user,session,async c=>{
    const result = await c.query(`UPDATE sessions s SET sync_stopped_at=COALESCE(sync_stopped_at,now()),
        status='completed',turn_started_at=NULL,exit_reason='sync_stopped',control_mode='legacy_read_only',capabilities='[]'
      WHERE user_id=$1 AND daemon_id=$2 AND session_id=$3 AND source IN ('terminal','observer')
        AND NOT COALESCE(is_subagent,false)
        AND NOT EXISTS(SELECT 1 FROM collaboration_session_agent_bindings b WHERE b.native_session_id=s.session_id)
        AND EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.user_id=$1 AND a.daemon_id=$2
          AND a.session_id=$3 AND a.state IN ('admitted','stopped')
          AND ($4::text IS NULL OR a.stop_receipt=$4))
      RETURNING sync_stopped_at`,[user,daemon,session,receipt??null])
    if (!result.rowCount) return null
    await c.query(`UPDATE session_sync_admissions SET state='stopped',stop_receipt=NULL,changed_at=now()
      WHERE user_id=$1 AND daemon_id=$2 AND session_id=$3`,[user,daemon,session])
    await c.query(`UPDATE session_message_admissions SET state='completed', completed_at=now(), outcome='sync_stopped'
      WHERE user_id=$1 AND daemon_id=$2 AND COALESCE(canonical_session_id,session_id)=$3 AND state IN ('issued','uncertain')`,[user,daemon,session])
    return result.rows[0].sync_stopped_at as Date
  })
}

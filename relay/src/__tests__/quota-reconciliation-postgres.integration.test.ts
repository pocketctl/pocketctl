import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { initDB } from '../db.js'
import { getQuotaSnapshot, reserveConcurrentSession } from '../quota.js'
import { resolveEntitlements } from '../entitlements.js'
import { reconcileLegacyQuota } from '../quota-reconciliation.js'
import { readSessionCreateResult, sessionCreateFailureLedgerId } from '../session-create-result.js'
import { resetDurableIngressTestDatabase } from './durable-ingress-test-db.js'

const url = process.env.TEST_DATABASE_URL!
const run = process.env.RUN_POSTGRES_INTEGRATION === '1' && url
;(run ? describe : describe.skip)('legacy quota reconciliation', () => {
  const pool = new pg.Pool({ connectionString: url })
  let user: number
  const preview = (reviewedCreate?: string) => reconcileLegacyQuota(pool, { action: 'preview', reviewedCreate })
  const apply = (expected: string, reviewedCreate?: string) => reconcileLegacyQuota(pool, {
    action: 'apply', expected, reviewedCreate, operator: 'ops', reason: 'reviewed migration',
  })
  const usage = async () => (await getQuotaSnapshot(pool, user, resolveEntitlements('free',false))).resources.concurrent_sessions
  beforeAll(async () => {
    vi.stubEnv('POCKETCTL_MODE','saas')
    vi.stubEnv('QUOTA_ENFORCEMENT','enforce')
    await initDB(pool)
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await pool.end()
  })
  beforeEach(async () => {
    await resetDurableIngressTestDatabase(pool, url)
    user = (await pool.query("INSERT INTO users(email,password_hash) VALUES('legacy@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query(`INSERT INTO daemons(daemon_id,hostname,user_id,registration_id,status,collaboration_capabilities,
      started_at,last_login_at,last_heartbeat) VALUES('old','old',$1,'a','offline','[]',
      extract(epoch FROM now()-interval '4 days')::bigint, now()-interval '4 days',now()-interval '3 days')`,[user])
  })
  async function local(...ids: string[]) {
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,status,source,created_at,updated_at,last_activity_at)
      SELECT id,'old',$1,'idle','terminal',now()-interval '8 days',now()-interval '5 days',now()-interval '5 days'
      FROM unnest($2::text[]) id`,[user,ids])
  }
  test('works with read-only policy tables and rejects a changed revision', async () => {
    await local('offline')
    const old = await preview()
    await pool.query('UPDATE quota_policy_current SET revision=revision+1')
    await expect(apply(old.expected)).rejects.toThrow(/preview changed/)
    await pool.query('REVOKE UPDATE ON quota_policy_current,quota_policy_versions FROM CURRENT_USER')
    try {
      expect((await pool.query("SELECT has_any_column_privilege('quota_policy_current','update') AS writable")).rows[0].writable).toBe(false)
      const result = await apply((await preview()).expected)
      expect(result).toMatchObject({applied:true, local:1})
    } finally {
      await pool.query('GRANT UPDATE ON quota_policy_current,quota_policy_versions TO CURRENT_USER')
    }
  })
  test('a policy revision changed during settlement rolls back both the session and audit', async () => {
    await local('offline')
    const {expected} = await preview()
    await pool.query(`CREATE FUNCTION test_reconcile_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE quota_policy_current SET revision=revision+1;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_reconcile_revision AFTER INSERT ON audit_log
        FOR EACH ROW EXECUTE FUNCTION test_reconcile_revision()`)
    try {
      await expect(apply(expected)).rejects.toThrow(/Policy changed/)
      expect((await preview()).expected).toBe(expected)
      expect((await pool.query("SELECT FROM audit_log WHERE action='quota_reconciled'")).rowCount).toBe(0)
    } finally {
      await pool.query('DROP TRIGGER test_reconcile_revision ON audit_log; DROP FUNCTION test_reconcile_revision()')
    }
  })
  test('preview does not write, stale review fails closed and simultaneous applies commit once', async () => {
    await local('cold','working')
    await pool.query(`UPDATE sessions SET source='observer',content_state='cold',archived_at=now()-interval '2 days' WHERE session_id='cold';
      UPDATE sessions SET status='busy',turn_started_at=last_activity_at WHERE session_id='working'`)
    const { expected, local: count } = await preview()
    expect(count).toBe(2)
    expect(await usage()).toMatchObject({used:2})
    await expect(reconcileLegacyQuota(pool,{ action:'apply', expected })).rejects.toThrow(/operator/)
    await pool.query("UPDATE daemons SET status='online'")
    await expect(apply(expected)).rejects.toThrow(/preview changed/)
    await pool.query("UPDATE daemons SET status='offline',registration_id='b'")
    await expect(apply(expected)).rejects.toThrow(/preview changed/)
    expect(await usage()).toMatchObject({used:2})
    const next = await preview()
    const results = await Promise.allSettled([apply(next.expected),apply(next.expected)])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(await usage()).toMatchObject({used:0})
    expect((await pool.query(`SELECT session_id,status,turn_started_at,sync_stopped_at,content_state,archived_at IS NOT NULL AS archived
      FROM sessions ORDER BY session_id`)).rows).toEqual([
      {session_id:'cold',status:'completed',turn_started_at:null,sync_stopped_at:null,content_state:'cold',archived:true},
      {session_id:'working',status:'completed',turn_started_at:null,sync_stopped_at:null,content_state:'hot',archived:false},
    ])
    expect((await pool.query("SELECT details FROM audit_log WHERE action='quota_reconciled'")).rows)
      .toHaveLength(2)
    expect((await preview()).local).toBe(0)
  })
  test('skips modern, exempt, recent, admitted, paused and pending work even when offline', async () => {
    await local('review','waiting','remote','paused','new','admitted','pending-123','recent','child')
    await pool.query(`UPDATE sessions SET status='waiting_question' WHERE session_id='waiting';
      UPDATE sessions SET source='daemon' WHERE session_id='remote';
      UPDATE sessions SET team_sync_paused_at=now() WHERE session_id='paused';
      UPDATE sessions SET created_at=now() WHERE session_id='new';
      UPDATE sessions SET updated_at=now() WHERE session_id='recent';
      UPDATE sessions SET is_subagent=true WHERE session_id='child';
      INSERT INTO session_sync_admissions(user_id,session_id,daemon_id,state,registration_id)
        SELECT user_id,session_id,daemon_id,'admitted','old' FROM sessions WHERE session_id='admitted'`)
    expect((await preview()).local).toBe(1)
    await pool.query('UPDATE users SET whitelist=true')
    expect((await preview()).local).toBe(0)
    await pool.query(`UPDATE users SET whitelist=false; UPDATE daemons SET collaboration_capabilities='["session_sync_v1"]'`)
    expect((await preview()).local).toBe(0)
    await pool.query("UPDATE daemons SET collaboration_capabilities='[]',last_heartbeat=now()")
    expect((await preview()).local).toBe(0)
  })
  test('a disconnected create requires explicit review and an independent restart, with no intervening receipt', async () => {
    const id = randomUUID()
    await pool.query(`INSERT INTO quota_reservations(id,user_id,resource,operation,daemon_id,request_id,agent_type,cwd,
        created_at,expires_at,state,settlement_reason)
      VALUES($1,$2,'concurrent_session','create','old','unknown','codex','/test',
        now()-interval '7 days',now()-interval '6 days','uncertain','daemon_offline'),
      ($3,$2,'concurrent_session','create','old','retry','codex','/test',
        now()-interval '4 days',now()-interval '3 days','settled','session_create_failed')`,[id,user,randomUUID()])
    expect((await preview()).personal).toBe(0)
    await expect(preview(id)).rejects.toThrow(/not eligible/)
    await pool.query(`INSERT INTO daemon_ack_checkpoint(daemon_id,daemon_generation,updated_at)
      SELECT daemon_id,started_at,last_heartbeat FROM daemons`)
    const {expected} = await preview(id)
    await expect(apply(expected)).rejects.toThrow(/preview changed/)
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload)
      VALUES($1,$2,'session_create_failed','{"request_id":"unknown"}')`, [user,sessionCreateFailureLedgerId(user,'old')])
    await expect(apply(expected,id)).rejects.toThrow(/not eligible/)
    expect(await usage()).toMatchObject({reserved:1})
    await pool.query("DELETE FROM events WHERE event_type='session_create_failed'")
    expect(await apply(expected,id)).toMatchObject({personal:1,applied:true})
    expect(await usage()).toMatchObject({reserved:0})
    const request = {userId:user,daemonId:'old',requestId:'unknown'}
    expect(await readSessionCreateResult(pool,request)).toMatchObject({type:'session_create_failed',reason:'session_unavailable'})
    const decision = await reserveConcurrentSession(pool, {
      ...request, operation:'create',limit:2,now:new Date(Date.now()+48*3600000),
    })
    expect(decision).toMatchObject({allowed:false,reason:'quota_request_already_finalized'})
  })
})

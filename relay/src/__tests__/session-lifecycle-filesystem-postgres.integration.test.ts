import { runScheduledSegment } from '../session-lifecycle/segment-scheduler.js'
import { runSessionSegment } from '../session-lifecycle/segment.js'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { initDB, getSessionAllEvents, advanceSessionActivity, lockSessionMaterializationFence } from '../db.js'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'
import { releasedConfig } from './session-lifecycle-release-fixture.js'
import { sessionLifecycleConfig } from '../session-lifecycle/config.js'
import { createSessionLifecycleWorker } from '../session-lifecycle/worker.js'
import { SessionLifecycleExecutor } from '../session-lifecycle/executor.js'
import { enableSessionColdBodies } from '../session-lifecycle/cold-schema.js'
import { configuredArchiveStorage, installConfiguredHistoryReader } from '../session-history/runtime.js'
import { withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { remainingHotBodiesSql } from '../session-lifecycle/remaining-hot-bodies.js'
import { AttentionNotificationRepository } from '../attention-inbox/notification-repository.js'
import { PurgePressure } from '../session-lifecycle/purge-pressure.js'
import { maintenanceSlot, nextMaintenanceAt } from '../session-lifecycle/schedule.js'
import { RELAY_SOURCE_CAPTURE_SQL } from '../shared-source/capture-contract.js'
import { RELAY_SOURCE_HEADER_SQL } from '../shared-source/header-contract.js'
import type { ArchiveStorage } from '../session-archive/storage.js'

const suite = process.env.RUN_SESSION_LIFECYCLE_POSTGRES === '1' ? describe : describe.skip
suite('production lifecycle with actual private disk and dedicated PostgreSQL', () => {
  let pool: pg.Pool, directory: string, userId: number, storage: ArchiveStorage, env: Record<string, string>
  beforeAll(async () => { pool = await lifecycleTestPool(); await initDB(pool); await enableSessionColdBodies(pool) }, 30_000)
  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'production')
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'pocketctl-lifecycle-disk-pg-')))
    env = { NODE_ENV: 'production', SESSION_LIFECYCLE_STORAGE_DRIVER: 'filesystem', SESSION_LIFECYCLE_OBJECT_DIRECTORY: join(directory, 'archive'),
      SESSION_LIFECYCLE_EFFECTIVE_AT: '2026-01-01T00:00:00Z', SESSION_LIFECYCLE_TRANSITION_DEADLINE: '2026-02-01T00:00:00Z' }
    installConfiguredHistoryReader(pool, sessionLifecycleConfig(env), env)
    storage = configuredArchiveStorage(pool)!
    await pool.query('TRUNCATE users,daemons,sessions,events,subagents,deleted_sessions,extension_source_outbox,extension_feed RESTART IDENTITY CASCADE')
    await pool.query('TRUNCATE session_lifecycle_deletions,extension_session_deletions,session_archive_object_deletions')
    await pool.query('TRUNCATE session_lifecycle_scan_state,session_lifecycle_daily_runs')
    await pool.query("UPDATE session_lifecycle_purge_control SET paused=false,next_page_at='-infinity',foreground_busy_until='-infinity'")
    userId = (await pool.query("INSERT INTO users(email,password_hash) VALUES('disk-release@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,alias) VALUES('host',$1,'Disk fixture host')", [userId])
    await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,status,title,last_activity_at,last_business_activity_at,activity_verified)
      VALUES('root',$1,'host','idle','Production disk fixture',NOW()-interval '40 days',NOW()-interval '40 days',true)`, [userId])
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status) VALUES
      ($1,'root','user_text','{"text":"exact original 中文"}','completed'),($1,'root','agent_text','{"text":"exact original response"}','completed')`,[userId])
    await pool.query("UPDATE events SET created_at=NOW()-interval '40 days'")
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
  })
  afterEach(() => { vi.unstubAllEnvs(); if (directory) rmSync(directory, { recursive: true, force: true }) })
  afterAll(async () => {
    if (!pool) return
    await pool.query('TRUNCATE users,daemons,sessions,events,subagents,deleted_sessions RESTART IDENTITY CASCADE')
    await pool.query('ALTER TABLE events ALTER COLUMN payload SET NOT NULL')
    await pool.query('ALTER TABLE session_document_versions ALTER COLUMN content_bytes SET NOT NULL')
    await pool.end()
  })
  async function run(config = releasedConfig(storage.namespace!, {}, env)) {
    let report: Record<string, unknown> = {}
    await createSessionLifecycleWorker(pool, config, storage, 'disk-test-secret', { workerId: 'disk-production-fixture', onReport: value => { report = value } }).runOnce()
    return report
  }
  async function segmentFixture() {
    await pool.query("UPDATE sessions SET last_activity_at=now(),last_business_activity_at=now() WHERE session_id='root'")
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at) VALUES
      ($1,'root','agent_text','{"turn_id":"done","actor_scope":"root","text":"分段","usage":{"input_tokens":123}}','completed',now()-interval '8 days'),
      ($1,'root','tool_result','{"turn_id":"done","actor_scope":"root","result":"ok"}','completed',now()-interval '8 days'),
      ($1,'root','turn_status','{"turn_id":"done","actor_scope":"root","turn_status":"completed"}','completed',now()-interval '8 days'),
      ($1,'root','agent_text','{"turn_id":"open","actor_scope":"root","text":"unfinished"}','completed',now()-interval '8 days'),
      ($1,'root','agent_text','{"turn_id":"new","actor_scope":"root","text":"recent"}','completed',now()),
      ($1,'root','turn_status','{"turn_id":"new","actor_scope":"root","turn_status":"completed"}','completed',now())`,[userId])
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    return {config:releasedConfig(storage.namespace!,{},env),target:{userId,sessionId:'root'}}
  }

  test('segment scheduler is opt-in, resumes sparse pages and retries failed uploads',async()=>{
    const {config}=await segmentFixture()
    await pool.query("UPDATE sessions SET created_at=now()-interval '10 days'")
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at)
      SELECT $1,'root','user_text','{}','completed',now()-interval '8 days' FROM generate_series(1,1020)`,[userId])
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at) VALUES
      ($1,'root','agent_text','{"turn_id":"last","actor_scope":"root","text":"tail"}','completed',now()-interval '8 days'),
      ($1,'root','turn_status','{"turn_id":"last","actor_scope":"root","turn_status":"completed"}','completed',now()-interval '8 days')`,[userId])
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    await pool.query('INSERT INTO session_segment_schedule(user_id) VALUES($1)',[userId])
    const tick=async(adapter=storage)=>{
      await pool.query("UPDATE session_lifecycle_purge_control SET next_page_at='-infinity'")
      await pool.query("UPDATE session_segment_schedule SET next_at='-infinity'")
      await runScheduledSegment(pool,config,adapter)
    }
    const checkpoint=async()=> (await pool.query('SELECT after_id::text,last_result FROM session_segment_schedule')).rows[0]
    await tick()
    expect((await checkpoint()).last_result).toBeNull()
    await pool.query('UPDATE session_segment_schedule SET paused=false')
    await tick()
    const saved=await checkpoint()
    expect(saved.last_result).toBe('published')
    expect(Number(saved.after_id)).toBeGreaterThan(0)
    await pool.query('UPDATE session_segment_schedule SET paused=true')
    await tick()
    expect(await checkpoint()).toEqual(saved)
    await pool.query('UPDATE session_segment_schedule SET paused=false')
    await tick()
    const emptyPage=await checkpoint()
    expect(emptyPage.last_result).toBe('scanned')
    expect(BigInt(emptyPage.after_id)).toBeGreaterThan(BigInt(saved.after_id))
    const failure=Object.create(storage)
    failure.put=async()=>{throw Error('simulated_upload_failure')}
    await expect(tick(failure)).rejects.toThrow('simulated_upload_failure')
    expect(await checkpoint()).toEqual({...emptyPage,last_result:'retry'})
    await tick()
    expect(await checkpoint()).toEqual({after_id:'0',last_result:'published'})
    expect((await pool.query("SELECT id FROM events WHERE body_storage='cold'")).rowCount).toBe(3)
    await tick()
    expect((await checkpoint()).last_result).toBe('sweep_complete')
  })

  test('segment preview does not write, publication preserves usage, hot controls, cold history and archive clock',async()=>{
    const {config,target}=await segmentFixture()
    const history=async()=>(await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root')))
      .map(({id,event_type,payload,created_at})=>({id,event_type,payload,created_at}))
    const before=await history()
    const fields=async()=>(await pool.query('SELECT id,body_header,event_hash,logical_source_session_id FROM events ORDER BY id')).rows
    const original=await fields()
    expect(await runSessionSegment(pool,config,target)).toMatchObject({events:2,published:false})
    expect((await pool.query('SELECT 1 FROM session_archive_manifests')).rowCount).toBe(0)
    expect(await runSessionSegment(pool,config,target,storage)).toMatchObject({events:2,published:true})
    expect((await pool.query('SELECT content_state,archived_at FROM sessions')).rows).toEqual([{content_state:'mixed',archived_at:null}])
    expect((await pool.query("SELECT event_type FROM events WHERE payload IS NULL ORDER BY id")).rows.map(r=>r.event_type)).toEqual(['agent_text','tool_result'])
    expect(await fields()).toEqual(original)
    installConfiguredHistoryReader(pool,config,env)
    expect(await history()).toEqual(before)
    // A deep link must retain its exact event across a P3 move and never
    // treat an archive object as an authorization token.
    const {around}=await import('../session-progress/history.js')
    const event_id=String(before.find(e=>e.payload.text==='分段')!.id)
    const window=await around(pool,userId,'root',{event_id})
    expect(window?.target).toBe(event_id)
    expect(window?.events.find(e=>e.id===event_id)?.text).toBe('分段')
    expect(await around(pool,userId+1,'root',{event_id})).toBeUndefined()
    expect(await runSessionSegment(pool,config,target,storage)).toMatchObject({events:0,published:false})
  })

  test('segment pages after 100 records and never cools reopened or recent turns',async()=>{
    const {config,target}=await segmentFixture()
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at)
      SELECT $1,'root','agent_text',jsonb_build_object('turn_id','bulk','actor_scope','root','seq',n),'completed',now()-interval '7 days'
      FROM generate_series(1,104) n`,[userId])
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at) VALUES
      ($1,'root','turn_status','{"turn_id":"bulk","actor_scope":"root","turn_status":"completed"}','completed',now()-interval '7 days'),
      ($1,'root','agent_text','{"turn_id":"done","actor_scope":"root","text":"reopened"}','completed',now())`,[userId])
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    const first=await runSessionSegment(pool,config,target,storage)
    expect(first.nextAfterId).toBeTruthy()
    const second=await runSessionSegment(pool,config,{...target,afterId:first.nextAfterId!},storage)
    expect(second.nextAfterId).toBeNull()
    expect(first.events+second.events).toBe(104)
    expect((await pool.query("SELECT 1 FROM events WHERE body_storage='cold' AND body_header->>'turn_id'<>'bulk'")).rowCount).toBe(0)
  })

  test.each(['late','outage','epoch','corrupt'])('segment fails closed on %s during transfer',async fault=>{
    const {config,target}=await segmentFixture()
    const adapter:ArchiveStorage={namespace:storage.namespace,read:key=>storage.read(key),delete:key=>storage.delete(key),
      put:async(key,bytes)=>{
        if(fault==='outage') throw Error('fixture outage')
        await storage.put(key,fault==='corrupt'?Buffer.from('bad bytes'):bytes)
        if(fault==='late') await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status)
          VALUES($1,'root','agent_text','{"turn_id":"done","actor_scope":"root","text":"late"}','completed')`,[userId])
        if(fault==='epoch') await pool.query("UPDATE sessions SET activity_epoch=activity_epoch+1 WHERE session_id='root'")
      }}
    await expect(runSessionSegment(pool,config,target,adapter)).rejects.toThrow()
    expect((await pool.query("SELECT 1 FROM session_archive_manifests WHERE state='uploading' AND upload_deadline IS NOT NULL")).rowCount).toBe(1)
    expect((await pool.query("SELECT 1 FROM events WHERE payload IS NULL")).rowCount).toBe(0)
    expect((await pool.query("SELECT content_state FROM sessions")).rows[0].content_state).toBe('hot')
  })

  test('segment refuses a running session, unverified owner and observation mode',async()=>{
    const {config,target}=await segmentFixture()
    await expect(runSessionSegment(pool,{...config,mode:'observe'},target,storage)).rejects.toThrow('not_ready')
    await expect(runSessionSegment(pool,config,{...target,userId:userId+1},storage)).rejects.toThrow('ineligible')
    await pool.query("UPDATE sessions SET status='running'")
    await expect(runSessionSegment(pool,config,target,storage)).rejects.toThrow('ineligible')
  })
  test.each([[70,false],[70,true],[100,true]])('worker reports demo exclusion at %s days (verified=%s) without scheduling', async (days, verified) => {
    await pool.query("UPDATE sessions SET source='app_review_demo',activity_verified=$1,last_activity_at=NOW()-($2::int*interval '1 day')", [verified, days])
    const before = (await pool.query('SELECT * FROM sessions')).rows
    const report = await run()
    expect(report).toMatchObject({ scanned: 1, executed: 0 })
    expect(report.blocked).toEqual({ demo_excluded: 1 })
    expect((await pool.query('SELECT * FROM session_lifecycle_jobs')).rows).toEqual([])
    expect((await pool.query('SELECT * FROM sessions')).rows).toEqual(before)
  })
  test.each(['archive','cool','purge'] as const)('executor cancels a previously queued %s after demo classification', async action => {
    const config = releasedConfig(storage.namespace!, {}, env)
    const executor = new SessionLifecycleExecutor(pool, config, storage, 'disk-test-secret')
    await executor.jobs.enqueue({ userId, sessionId: 'root', activityEpoch: '0', action, policyVersion: config.policyVersion })
    await pool.query("UPDATE sessions SET source='app_review_demo',last_activity_at=NOW()-interval '100 days'")
    const before = (await pool.query('SELECT * FROM sessions')).rows
    expect(await executor.execute((await executor.jobs.claim('demo-direct-fixture', 300_000))!)).toBe('cancelled')
    expect((await pool.query('SELECT * FROM sessions')).rows).toEqual(before)
    expect((await pool.query('SELECT payload FROM events')).rows.every(row => row.payload !== null)).toBe(true)
    expect((await pool.query('SELECT * FROM session_lifecycle_deletions')).rows).toEqual([])
    expect((await pool.query('SELECT * FROM session_archive_manifests')).rows).toEqual([])
    expect((await pool.query('SELECT * FROM attention_notifications')).rows).toEqual([])
  })
  test('complete production release archives to disk and reads exact history after reader restart', async () => {
    const report = await run()
    expect(report).toMatchObject({ scanned: 1, executed: 1 })
    expect((await pool.query("SELECT archive_reason,content_state FROM sessions WHERE session_id='root'")).rows[0])
      .toEqual({ archive_reason: 'inactivity', content_state: 'cold' })
    expect((await pool.query('SELECT payload FROM events')).rows.every(row => row.payload === null)).toBe(true)
    installConfiguredHistoryReader(pool, sessionLifecycleConfig(env), env)
    const rows = await withSessionHistoryScope({ userId }, () => getSessionAllEvents(pool, 'root'))
    expect(rows.map(row => row.payload.text)).toEqual(['exact original 中文', 'exact original response'])
  })
  describe('cold publication under Memory row contention', () => {
    beforeEach(async () => {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS shared;
        CREATE TABLE shared.memory_source_contract(version int);
        CREATE TABLE shared.memory_source_work(source_kind text,root_key text,revision bigint,
          storage_revision bigint,updated_at timestamptz,PRIMARY KEY(source_kind,root_key));
        CREATE SEQUENCE archive_publish_attempts;
        CREATE FUNCTION count_archive_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF EXISTS(SELECT 1 FROM capture_new WHERE body_storage='cold') THEN
            PERFORM nextval('public.archive_publish_attempts');
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER archive_publish_observe AFTER UPDATE ON events REFERENCING NEW TABLE AS capture_new
          FOR EACH STATEMENT EXECUTE FUNCTION count_archive_publish()`)
      for (const sql of [...RELAY_SOURCE_HEADER_SQL, ...RELAY_SOURCE_CAPTURE_SQL]) await pool.query(sql)
      await pool.query("INSERT INTO shared.memory_source_work VALUES('relay_event',$1,1,0,NOW())", [`${userId}:root`])
    })
    afterEach(async () => {
      vi.restoreAllMocks()
      await pool.query(`DROP TRIGGER IF EXISTS archive_publish_observe ON events;
        DROP TRIGGER IF EXISTS memory_source_capture_body_marker ON events;
        DROP TRIGGER IF EXISTS memory_source_capture_insert ON events;
        DROP TRIGGER IF EXISTS memory_source_capture_update ON events;
        DROP TRIGGER IF EXISTS memory_source_capture_delete ON events;
        DROP FUNCTION IF EXISTS count_archive_publish();
        DROP SEQUENCE IF EXISTS archive_publish_attempts;
        DROP TABLE IF EXISTS shared.memory_source_work, shared.memory_source_contract`)
    })

    async function lockMemorySource() {
      const db = await pool.connect()
      try {
        await db.query('BEGIN')
        await db.query("SELECT 1 FROM shared.memory_source_work WHERE source_kind='relay_event' AND root_key=$1 FOR UPDATE", [`${userId}:root`])
        return db
      } catch (error) {
        try { await db.query('ROLLBACK') } finally { db.release() }
        throw error
      }
    }

    test.each(['same session', 'new activity', 'expired lease'] as const)('rechecks publication after rollback (%s)', async scenario => {
      const owner = await lockMemorySource()
      const puts = vi.spyOn(storage, 'put')
      const execution = run()
      let commitChange = false
      try {
        // The statement trigger proves the UPDATE reached PostgreSQL. Reacquiring
        // the transaction's user lock proves rollback released it before the retry.
        await vi.waitFor(async () => {
          const { rows: [row] } = await pool.query(`SELECT is_called AND pg_try_advisory_xact_lock($1::bigint) AS rolled_back
            FROM archive_publish_attempts`, [userId])
          expect(row.rolled_back).toBe(true)
        }, { interval: 10, timeout: 5000 })
        if (scenario === 'new activity') {
          await lockSessionMaterializationFence(owner, 'root')
          await advanceSessionActivity(owner, 'root', new Date())
          commitChange = true
        } else if (scenario === 'expired lease') {
          await owner.query("UPDATE session_lifecycle_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE state='running'")
          commitChange = true
        }
      } finally {
        try { await owner.query(commitChange ? 'COMMIT' : 'ROLLBACK') } finally { owner.release(); await execution }
      }
      expect(puts).toHaveBeenCalledTimes(1)
      const { rows: [job] } = await pool.query('SELECT state,attempt,result FROM session_lifecycle_jobs')
      const expected = {
        'same session': { state: 'succeeded', result: { publish_lock_retries: 1 } },
        'new activity': { state: 'cancelled', result: { reason: 'business_activity' } },
        'expired lease': { state: 'running', result: null },
      }
      expect(job).toMatchObject({ ...expected[scenario], attempt: 1 })
      const { rows: [manifest] } = await pool.query("SELECT count(*)::int AS published FROM session_archive_manifests WHERE state='published'")
      expect(manifest.published).toBe(scenario === 'same session' ? 1 : 0)
      const { rows: [source] } = await pool.query('SELECT storage_revision::int AS revision FROM shared.memory_source_work')
      expect(source.revision).toBe(scenario === 'same session' ? 1 : 0)
      expect((await withSessionHistoryScope({ userId }, () => getSessionAllEvents(pool, 'root'))).map(row => row.payload.text))
        .toEqual(['exact original 中文', 'exact original response'])
    })

    test.each([[60_000, 3], [1000, 1]])('falls back after the allowed attempts (budget=%s ms)', async (runBudgetMs, attempts) => {
      const owner = await lockMemorySource()
      const puts = vi.spyOn(storage, 'put')
      const config = { ...releasedConfig(storage.namespace!, {}, env), runBudgetMs }
      try {
        expect(await run(config)).toMatchObject({ scheduledAction: 'archive', executed: 1, dailyRunComplete: true })
        const { rows: [job] } = await pool.query('SELECT state,attempt,result,next_attempt_at FROM session_lifecycle_jobs')
        expect(job).toMatchObject({ state: 'partial', attempt: 1, next_attempt_at: nextMaintenanceAt('archive', new Date()),
          result: { reason: 'cold_transfer_failed', stage: 'archive_publish', sqlstate: '55P03', publish_lock_retries: attempts - 1 } })
        expect((await pool.query('SELECT last_value::int AS attempts FROM archive_publish_attempts')).rows[0].attempts).toBe(attempts)
        expect(puts).toHaveBeenCalledTimes(1)
        expect((await pool.query('SELECT 1 FROM session_archive_manifests')).rowCount).toBe(0)
        expect((await withSessionHistoryScope({ userId }, () => getSessionAllEvents(pool, 'root'))).map(row => row.payload.text))
          .toEqual(['exact original 中文', 'exact original response'])
        vi.spyOn(PurgePressure.prototype, 'allows').mockReturnValue(true)
        await pool.query("UPDATE session_lifecycle_purge_control SET paused=false,next_page_at='-infinity',foreground_busy_until='-infinity'")
        expect(await run()).toMatchObject({ scheduledAction: 'purge', dailyRunComplete: true })
      } finally {
        try { await owner.query('ROLLBACK') } finally { owner.release() }
      }
    })

    test('an unrelated SQLSTATE 55P03 does not retry archive publication', async () => {
      await pool.query(`CREATE OR REPLACE FUNCTION count_archive_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS(SELECT 1 FROM capture_new WHERE body_storage='cold') THEN
          PERFORM nextval('public.archive_publish_attempts');
          RAISE EXCEPTION 'another resource is busy' USING ERRCODE='55P03';
        END IF;
        RETURN NULL;
      END $$`)
      expect(await run()).toMatchObject({ scheduledAction: 'archive', executed: 1, dailyRunComplete: true })
      expect((await pool.query('SELECT state,result FROM session_lifecycle_jobs')).rows).toEqual([
        { state: 'partial', result: { reason: 'cold_transfer_failed' } },
      ])
      expect((await pool.query('SELECT last_value::int AS attempts FROM archive_publish_attempts')).rows[0].attempts).toBe(1)
    })
  })
  test('final publication checks only the hot index range after a frequent session loses its last hot events',async()=>{
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const {rows:[index]}=await db.query("SELECT pg_get_indexdef('public.idx_events_hot_session_page'::regclass) AS ddl")
      // Shadow only events on this connection, preserving the index definition
      // installed by initDB. Deliberately leave statistics from before the move.
      await db.query(`CREATE TEMP TABLE events (id bigint PRIMARY KEY,session_id varchar(128),
        user_id int,owner_retired boolean,body_storage text,padding text) ON COMMIT DROP`)
      await db.query(index.ddl.replace(' ON public.events ', ' ON pg_temp.events '))
      await db.query(`CREATE INDEX ON events(session_id,id);
        INSERT INTO events SELECT i,CASE WHEN i<=3000 THEN 'frequent' ELSE 'other-'||(i%200) END,
          16,false,CASE WHEN i<=2800 THEN 'cold' ELSE 'hot' END,repeat('x',512)
          FROM generate_series(1,40000) i;
        ANALYZE events;
        UPDATE events SET body_storage='cold' WHERE session_id='frequent' AND body_storage='hot'`)
      const params=['frequent',16]
      const plan=await db.query('EXPLAIN (ANALYZE, COSTS OFF) '+remainingHotBodiesSql,params)
      const executed=plan.rows.map(row=>String(row['QUERY PLAN'])).filter(line=>!line.includes('never executed')).join('\n')
      expect(executed).toContain('idx_events_hot_session_page')
      expect(executed).not.toContain('Seq Scan on events')
      expect((await db.query(remainingHotBodiesSql,params)).rows[0]).toEqual({eligible:false,physical:false})
      await db.query("UPDATE events SET body_storage='hot',owner_retired=true WHERE id=3000")
      expect((await db.query(remainingHotBodiesSql,params)).rows[0]).toEqual({eligible:false,physical:true})
      await db.query("UPDATE events SET body_storage='hot',user_id=NULL WHERE id=2999")
      expect((await db.query(remainingHotBodiesSql,params)).rows[0]).toEqual({eligible:true,physical:true})
    } finally { await db.query('ROLLBACK');db.release() }
  })
  test('failed archive defers until the next daily slot and its legacy cool sibling lets purge proceed',async()=>{
    const config=releasedConfig(storage.namespace!,{},env)
    const executor=new SessionLifecycleExecutor(pool,config,storage,'disk-test-secret')
    const identity={userId,sessionId:'root',activityEpoch:'0',policyVersion:config.policyVersion}
    // Old deployments could persist both operations in the same generation.
    const cool=await executor.jobs.enqueue({...identity,action:'cool'})
    const archive=await executor.jobs.enqueue({...identity,action:'archive'})
    const failure=vi.spyOn(storage,'put').mockRejectedValue(new Error('temporary storage failure'))
    try {
      expect(await run(config)).toMatchObject({scheduledAction:'archive',executed:1,dailyRunComplete:true})
      const {rows:[retry]}=await pool.query('SELECT state,result,next_attempt_at FROM session_lifecycle_jobs WHERE operation_id=$1',[archive.operationId])
      expect(retry).toMatchObject({state:'partial',result:{reason:'cold_transfer_failed'},next_attempt_at:nextMaintenanceAt('archive',new Date())})
      vi.spyOn(PurgePressure.prototype,'allows').mockReturnValue(true)
      await pool.query("UPDATE session_lifecycle_purge_control SET paused=false,next_page_at='-infinity',foreground_busy_until='-infinity'")
      expect(await run(config)).toMatchObject({scheduledAction:'purge',dailyRunComplete:true})
    } finally { failure.mockRestore();vi.restoreAllMocks() }
    await pool.query('UPDATE session_lifecycle_jobs SET next_attempt_at=NOW() WHERE operation_id=$1',[archive.operationId])
    const retry=await executor.jobs.claim('recovery',300_000)
    expect(retry?.operationId).toBe(archive.operationId)
    expect(await executor.execute(retry!)).toBe('succeeded')
    expect((await pool.query('SELECT state,attempt FROM session_lifecycle_jobs WHERE operation_id=$1',[cool.operationId])).rows[0])
      .toEqual({state:'cancelled',attempt:0})
    expect((await pool.query("SELECT content_state FROM sessions WHERE session_id='root'")).rows[0].content_state).toBe('cold')
  })
  test('budget-limited cold transfer continues after restart in the same daily batch and notification', async () => {
    await pool.query("INSERT INTO session_lifecycle_daily_runs(policy_version,action,scheduled_at,completed_at) VALUES('session-lifecycle-v5','purge',$1,NOW())", [maintenanceSlot('purge', new Date())])
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at)
      SELECT $1,'root','agent_text',jsonb_build_object('text',repeat('x',100),'sequence',i),'completed',NOW()-interval '40 days'
      FROM generate_series(1,100) i`,[userId])
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    const expected = (await pool.query('SELECT payload FROM events ORDER BY id')).rows.map(r => r.payload)
    const config = { ...releasedConfig(storage.namespace!, {}, env), batchBytes: 8192, maxChunkBytes: 4096 }
    expect(await run(config)).toMatchObject({ executed: 1, dailyRunComplete: false })
    const first = (await pool.query("SELECT count(*)::int n FROM events WHERE body_storage='cold'")).rows[0].n
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThan(expected.length)
    expect((await pool.query("SELECT count(*)::int n FROM session_lifecycle_daily_runs WHERE action='archive' AND completed_at IS NULL")).rows[0].n).toBe(1)
    expect(await run(config)).toMatchObject({ scanned: 0, executed: 0, dailyRunComplete: false })
    for (let i = 0; i < 10; i++) {
      await pool.query("UPDATE session_lifecycle_jobs SET next_attempt_at=NOW() WHERE state='partial'")
      const report = await run(config)
      if (report.dailyRunComplete) break
    }
    expect((await pool.query('SELECT state FROM session_lifecycle_jobs')).rows).toEqual([{ state: 'succeeded' }])
    expect((await pool.query('SELECT content_state FROM sessions')).rows[0].content_state).toBe('cold')
    expect((await pool.query('SELECT count(*)::int n FROM attention_notifications')).rows[0].n).toBe(1)
    expect((await withSessionHistoryScope({ userId }, () => getSessionAllEvents(pool, 'root'))).map(r => r.payload)).toEqual(expected)
    expect(await run(config)).not.toHaveProperty('scheduledAction')
  })
  test('detached history is archived, readable only by its owner and protected from immediate expiry',async()=>{
    await pool.query("UPDATE sessions SET daemon_id=NULL,created_at=now()-interval '40 days',last_activity_at=NULL,last_business_activity_at=NULL,activity_verified=false")
    expect(await run()).toMatchObject({scheduledAction:'archive',executed:1})
    const row=(await pool.query(`SELECT s.content_state,s.archive_reason,r.daemon_id,r.reason_code,r.state,r.notification_id,
      r.effective_purge_at=s.archived_at+interval '48 hours' AS full_period
      FROM sessions s JOIN session_lifecycle_results r USING(session_id) WHERE r.action='archive'`)).rows[0]
    expect(row).toMatchObject({content_state:'cold',archive_reason:'inactivity',daemon_id:null,reason_code:'inactivity_5_days',state:'succeeded',full_period:true})
    expect(await run()).toMatchObject({scheduledAction:'purge',executed:0})
    const history=await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))
    expect(history.map(e=>e.payload.text)).toEqual(['exact original 中文','exact original response'])
    await expect(withSessionHistoryScope({userId:userId+1},()=>getSessionAllEvents(pool,'root'))).rejects.toThrow()
    await pool.query('UPDATE attention_notifications SET published_at=now() WHERE notification_id=$1',[row.notification_id])
    const notices=new AttentionNotificationRepository(pool,'disk-test-secret')
    expect((await notices.get(userId,row.notification_id))?.subjects[0]).toMatchObject({action:'archive',sessionId:'root'})
    expect(await notices.get(userId,row.notification_id,'host')).toBeNull()
    expect(await notices.get(userId+1,row.notification_id)).toBeNull()
  })
  test('an overdue active-list session survives the purge batch immediately after its first archive', async () => {
    await pool.query("UPDATE sessions SET last_activity_at=NOW()-interval '100 days',last_business_activity_at=NOW()-interval '100 days'")
    await pool.query("UPDATE events SET created_at=NOW()-interval '100 days'")
    expect(await run()).toMatchObject({scheduledAction:'archive',executed:1})
    expect(await run()).toMatchObject({scheduledAction:'purge',executed:0})
    const result = (await pool.query(`SELECT archived_at, effective_purge_at=archived_at+interval '48 hours' AS full_period
      FROM sessions JOIN session_lifecycle_results USING(session_id) WHERE session_id='root'`)).rows
    expect(result).toHaveLength(1)
    expect(result[0].full_period).toBe(true)
    expect(await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))).toHaveLength(2)
  })
  test('manual archive uses its own clock even before five days of inactivity', async () => {
    await pool.query("UPDATE sessions SET last_activity_at=NOW()-interval '4 days',last_business_activity_at=NOW()-interval '4 days'")
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '3 days',archive_reason='manual'")
    expect(await run()).toMatchObject({scheduledAction:'archive',executed:0})
    expect(await run()).toMatchObject({scheduledAction:'purge',executed:1})
    expect((await pool.query("SELECT session_id FROM session_lifecycle_deletions")).rows).toEqual([{session_id:'root'}])
  })
  test('production purge commits deletion and disk compensation completes with enforcement off', async () => {
    await run()
    const keys = (await pool.query('SELECT object_key FROM session_archive_chunks')).rows.map(row => row.object_key)
    expect(keys.length).toBeGreaterThan(0)
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '4 days',last_activity_at=NOW()-interval '100 days',last_business_activity_at=NOW()-interval '100 days'")
    await pool.query("UPDATE events SET created_at=NOW()-interval '100 days'")
    expect(await run()).toMatchObject({ executed: 1 })
    expect((await pool.query("SELECT count(*)::int AS n FROM sessions WHERE session_id='root'")).rows[0].n).toBe(0)
    expect((await pool.query('SELECT count(*)::int AS n FROM session_lifecycle_deletions')).rows[0].n).toBe(1)
    await pool.query('UPDATE session_archive_object_deletions SET next_attempt_at=NOW()')
    await run({ ...sessionLifecycleConfig(env), mode: 'off' })
    for (const key of keys) await expect(storage.read(key)).rejects.toThrow()
    expect((await pool.query("SELECT state FROM session_lifecycle_results WHERE action='purge'")).rows[0].state).toBe('succeeded')
  })
  test('incomplete production release reports all blockers and creates no automatic jobs', async () => {
    const report = await run({ ...sessionLifecycleConfig(env), effectiveAt: null, transitionDeadline: null })
    expect(report.readinessBlockers).toEqual(['policy_not_effective', 'historical_transition_not_configured', 'production_release_not_ready'])
    expect(report).toMatchObject({ executed: 0, scanned: 0 })
    expect((await pool.query('SELECT count(*)::int AS n FROM session_lifecycle_jobs')).rows[0].n).toBe(0)
  })
  test('executor independently rejects missing release evidence before mutating a session', async () => {
    const executor = new SessionLifecycleExecutor(pool, sessionLifecycleConfig(env), storage, 'disk-test-secret')
    await executor.jobs.enqueue({ userId, sessionId: 'root', activityEpoch: '0', action: 'archive', policyVersion: 'session-lifecycle-v5' })
    const lease = (await executor.jobs.claim('direct-fixture', 300_000))!
    await expect(executor.execute(lease)).rejects.toThrow('production_release_not_ready')
    expect((await pool.query("SELECT archive_reason,content_state FROM sessions WHERE session_id='root'")).rows[0])
      .toEqual({ archive_reason: null, content_state: 'hot' })
  })
  test('future effective dates block both scheduling and direct execution', async () => {
    const config = releasedConfig(storage.namespace!, { effectiveAt: '2099-01-01T00:00:00Z', transitionDeadline: '2099-02-01T00:00:00Z' },
      { ...env, SESSION_LIFECYCLE_EFFECTIVE_AT: '2099-01-01T00:00:00Z', SESSION_LIFECYCLE_TRANSITION_DEADLINE: '2099-02-01T00:00:00Z' })
    expect(await run(config)).toMatchObject({ executed: 0, readinessBlockers: ['policy_not_effective'] })
    expect((await pool.query('SELECT count(*)::int AS n FROM session_lifecycle_jobs')).rows[0].n).toBe(0)
    const executor = new SessionLifecycleExecutor(pool, config, storage, 'disk-test-secret')
    await executor.jobs.enqueue({ userId, sessionId: 'root', activityEpoch: '0', action: 'archive', policyVersion: 'session-lifecycle-v5' })
    await expect(executor.execute((await executor.jobs.claim('future-direct', 300_000))!)).rejects.toThrow('policy_not_effective')
  })
  test('a historical session past 90 days is not purged before the transition deadline', async () => {
    await pool.query("UPDATE sessions SET created_at='2025-01-01',last_activity_at='2025-12-01'")
    const config = releasedConfig(storage.namespace!, { transitionDeadline: '2099-02-01T00:00:00Z' }, { ...env, SESSION_LIFECYCLE_TRANSITION_DEADLINE: '2099-02-01T00:00:00Z' })
    expect(await run(config)).toMatchObject({ executed: 1 })
    expect((await pool.query("SELECT content_state FROM sessions WHERE session_id='root'")).rows[0].content_state).toBe('cold')
    expect((await pool.query('SELECT count(*)::int AS n FROM session_lifecycle_deletions')).rows[0].n).toBe(0)
  })
  test('disk-space refusal leaves original hot bodies readable and records a retryable partial result', async () => {
    env.SESSION_LIFECYCLE_FILESYSTEM_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER)
    const config = sessionLifecycleConfig(env)
    installConfiguredHistoryReader(pool, config, env)
    storage = configuredArchiveStorage(pool)!
    expect(await run()).toMatchObject({ executed: 1 })
    expect((await pool.query("SELECT content_state FROM sessions WHERE session_id='root'")).rows[0].content_state).toBe('hot')
    expect((await withSessionHistoryScope({ userId }, () => getSessionAllEvents(pool, 'root'))).map(row => row.payload.text))
      .toEqual(['exact original 中文', 'exact original response'])
    expect((await pool.query('SELECT state FROM session_lifecycle_jobs')).rows[0].state).toBe('partial')
  })
  test('stale pending work is abandoned under the fence, preserving exact cold bodies and counters',async()=>{
    await pool.query("UPDATE sessions SET status='running',turn_started_at=NOW()-interval '40 days',total_tokens=123")
    await pool.query("UPDATE events SET effect_status='pending'")
    expect(await run()).toMatchObject({executed:1})
    expect((await pool.query("SELECT status,turn_started_at,content_state,total_tokens FROM sessions WHERE session_id='root'")).rows[0])
      .toMatchObject({status:'abandoned',turn_started_at:null,content_state:'cold',total_tokens:'123'})
    expect((await pool.query('SELECT DISTINCT effect_status FROM events')).rows).toEqual([{effect_status:'abandoned'}])
    expect((await pool.query('SELECT pending_effects FROM session_lifecycle_stale_audit')).rows[0].pending_effects).toBe(2)
    expect((await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))).map(row=>row.payload.text))
      .toEqual(['exact original 中文','exact original response'])
  })

  test('new business data arriving during stale-session transfer cancels publication',async()=>{
    await pool.query("UPDATE sessions SET status='running',turn_started_at=NOW()-interval '40 days'")
    const original=storage.put.bind(storage)
    storage.put=async(key,bytes)=>{await original(key,bytes);await advanceSessionActivity(pool,'root',new Date())}
    expect(await run()).toMatchObject({executed:1})
    expect(['hot','mixed']).toContain((await pool.query("SELECT content_state FROM sessions WHERE session_id='root'")).rows[0].content_state)
    expect((await pool.query('SELECT payload FROM events')).rows.every(row=>row.payload!==null)).toBe(true)
    expect((await pool.query("SELECT state FROM session_lifecycle_jobs WHERE action='archive'")).rows[0].state).toBe('cancelled')
  })

})

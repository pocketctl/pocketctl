import { createHash,randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,test } from 'vitest'
import { deleteSession,initDB,advanceSessionActivity,getSessionAllEvents,renameOwnedDaemonSession } from '../db.js'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'
import { sessionLifecycleConfig } from '../session-lifecycle/config.js'
import { inspectLifecycleEligibility } from '../session-lifecycle/eligibility.js'
import {runSessionUsageRevocationRepair} from '../session-lifecycle/usage-retention.js'
import {acceptOwnedSessionDeletion} from '../session-lifecycle/manual-purge.js'
import {runAcceptedPurge} from '../session-lifecycle/purge-slices.js'
import { SessionLifecycleExecutor } from '../session-lifecycle/executor.js'
import { enableSessionColdBodies } from '../session-lifecycle/cold-schema.js'
import { PrivateObjectArchiveStorage } from '../session-archive/object-storage.js'
import type { ArchiveStorage } from '../session-archive/storage.js'
import { installPostgresHistoryBodyReader,withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { installDocumentBodyReader,readDocumentBody } from '../session-documents/body-reader.js'
import { ArchiveObjectCollector } from '../session-archive/object-gc.js'
import { createSessionLifecycleWorker } from '../session-lifecycle/worker.js'
import { recoverContinueAdmission } from '../session-message-admissions.js'
import { recoverQuotaReservation } from '../quota.js'

const suite=process.env.RUN_SESSION_LIFECYCLE_POSTGRES==='1'&&process.env.RUN_SESSION_LIFECYCLE_OBJECTS==='1'?describe:describe.skip
suite('actual archive, cooling and business resume PostgreSQL + private objects',()=>{
  let pool:pg.Pool,userId:number,storage:PrivateObjectArchiveStorage,executor:SessionLifecycleExecutor
  let onPut:(()=>Promise<void>)|undefined,failPut=false
  let lastError:unknown
  const keys=new Set<string>(),config=sessionLifecycleConfig({SESSION_LIFECYCLE_EFFECTIVE_AT:'2026-01-01T00:00:00Z',SESSION_LIFECYCLE_TRANSITION_DEADLINE:'2026-01-01T00:00:00Z'})
  const limits={maxRawBytes:config.maxChunkBytes,maxCompressedBytes:config.maxCompressedBytes,maxRecords:1000}
  const adapter:ArchiveStorage={get namespace(){return storage.namespace},put:async(key,bytes)=>{keys.add(key);if(failPut)throw new Error('fixture outage');await storage.put(key,bytes);await onPut?.()},read:key=>storage.read(key),delete:key=>storage.delete(key)}
  beforeAll(async()=>{
    pool=await lifecycleTestPool();await initDB(pool);await enableSessionColdBodies(pool)
    const endpoint=process.env.TEST_SESSION_LIFECYCLE_OBJECT_ENDPOINT??''
    if(endpoint!=='http://127.0.0.1:18690'||process.env.TEST_SESSION_LIFECYCLE_OBJECT_BUCKET!=='pocketctl-session-lifecycle-test')throw new Error('dedicated object fixture required')
    storage=new PrivateObjectArchiveStorage({endpoint,bucket:'pocketctl-session-lifecycle-test',region:'us-east-1',localTest:true,maxObjectBytes:config.maxCompressedBytes,
      credentials:{accessKeyId:'lifecycle-test',secretAccessKey:'lifecycle-test-only'}})
    executor=new SessionLifecycleExecutor(pool,config,adapter,'lifecycle-fixture-secret',error=>{lastError=error})
    installPostgresHistoryBodyReader(pool,adapter,limits);installDocumentBodyReader(pool,adapter,limits)
  },30000)
  beforeEach(async()=>{
    await pool.query('TRUNCATE users,daemons,sessions,events,subagents,deleted_sessions,session_aliases,extension_source_outbox,extension_feed RESTART IDENTITY CASCADE')
    await pool.query('TRUNCATE session_lifecycle_deletions,extension_session_deletions,session_archive_object_deletions')
    userId=(await pool.query("INSERT INTO users(email,password_hash) VALUES('execute@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,alias) VALUES('host',$1,'Fixture host')",[userId])
    await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,status,title,last_activity_at,last_business_activity_at,activity_verified)
      VALUES('root',$1,'host','idle','真实自动归档',NOW()-interval '40 days',NOW()-interval '40 days',true)`,[userId])
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status) VALUES($1,'root','user_text','{"text":"exact content"}','completed'),
      ($1,'root','agent_text','{"text":"exact response","usage":{"input_tokens":10,"output_tokens":3}}','completed')`,[userId])
    await pool.query("UPDATE events SET created_at=NOW()-interval '40 days'")
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    onPut=undefined;failPut=false
  })
  afterEach(async()=>{for(const key of keys)await storage.delete(key);keys.clear()})
  afterAll(async()=>{if(pool){await pool.query('TRUNCATE users,daemons,sessions,events,subagents,deleted_sessions RESTART IDENTITY CASCADE');await pool.query('ALTER TABLE events ALTER COLUMN payload SET NOT NULL');await pool.query('ALTER TABLE session_document_versions ALTER COLUMN content_bytes SET NOT NULL');await pool.end()}storage?.close()})
  async function lease(action:'archive'|'cool'|'purge'='archive',sessionId='root'){
    const row=(await pool.query("SELECT activity_epoch::text FROM sessions WHERE session_id=$1",[sessionId])).rows[0]
    await executor.jobs.enqueue({userId,sessionId,activityEpoch:row.activity_epoch,action,policyVersion:config.policyVersion})
    return (await executor.jobs.claim('fixture-worker',300000))!
  }
  test('real automatic archive publishes exact event bodies and a durable completed notification',async()=>{
    const identities=async()=> (await pool.query(`SELECT p.* FROM events e JOIN native_source_publications p
      ON p.source_kind='relay_event' AND p.source_key=e.id::text WHERE e.session_id='root' ORDER BY e.id`)).rows
    const originals=await identities()
    const before=await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))
    const result=await executor.execute(await lease())
    expect({result,error:result==='succeeded'?null:String(lastError)}).toEqual({result:'succeeded',error:null})
    const row=(await pool.query("SELECT archive_reason,content_state,last_activity_at FROM sessions WHERE session_id='root'")).rows[0]
    expect(row).toMatchObject({archive_reason:'inactivity',content_state:'cold'})
    expect(await identities()).toEqual(originals)
    expect((await pool.query('SELECT payload FROM events')).rows.every(row=>row.payload===null)).toBe(true)
    const after=await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))
    expect(after.map(row=>row.payload)).toEqual(before.map(row=>row.payload))
    expect((await pool.query('SELECT state,stages FROM session_lifecycle_results')).rows).toEqual([{state:'succeeded',stages:{archive:'succeeded',cool:'succeeded'}}])
    expect((await pool.query('SELECT count(*)::int AS n FROM attention_notifications')).rows[0].n).toBe(1)
  })
  test('rebinding a detached session during upload fences the publication',async()=>{
    await pool.query("UPDATE sessions SET daemon_id=NULL WHERE session_id='root'")
    onPut=async()=>{await pool.query("UPDATE sessions SET daemon_id='host' WHERE session_id='root'")}
    expect(await executor.execute(await lease())).toBe('cancelled')
    expect((await pool.query("SELECT 1 FROM session_archive_manifests WHERE state='published'")).rowCount).toBe(0)
    expect((await pool.query("SELECT 1 FROM events WHERE body_storage='hot' AND payload IS NOT NULL")).rowCount).toBe(2)
  })
  test.each([true,false])('document version and exact bytes remain readable after cooling (detached=%s)',async detached=>{
    if(detached)await pool.query("UPDATE sessions SET daemon_id=NULL WHERE session_id='root'")
    const bytes=Buffer.from('# 生命周期\n真实文档字节'),sha=createHash('sha256').update(bytes).digest('hex')
    await pool.query(`INSERT INTO session_documents(document_id,user_id,session_id,display_name,document_format,state,last_source_turn_id,last_source_event_id,captured_at)
      VALUES('doc',$1,'root','设计.md','markdown','available','turn','source',NOW())`,[userId])
    await pool.query(`INSERT INTO session_document_versions(version_id,user_id,session_id,document_id,source_turn_id,source_event_id,byte_size,sha256,captured_at,content_bytes,committed_at)
      VALUES('version',$1,'root','doc','turn','source',$2,$3,NOW(),$4,NOW()-interval '40 days')`,[userId,bytes.length,sha,bytes])
    expect(await executor.execute(await lease())).toBe('succeeded')
    const version=(await pool.query("SELECT * FROM session_document_versions WHERE version_id='version'")).rows[0]
    expect(version.content_bytes).toBeNull()
    expect(await readDocumentBody(pool,{userId,sessionId:'root',documentId:'doc',versionId:'version'},version)).toEqual(bytes)
  })
  test('object outage retains all hot bodies and the successful archive stage; retry uses one business operation',async()=>{
    const first=await lease();failPut=true
    expect(await executor.execute(first)).toBe('partial')
    expect((await pool.query('SELECT payload FROM events')).rows.every(row=>row.payload!==null)).toBe(true)
    expect((await pool.query('SELECT stages FROM session_lifecycle_results')).rows[0].stages).toEqual({archive:'succeeded',cool:'failed'})
    await pool.query('UPDATE session_lifecycle_jobs SET next_attempt_at=NOW()')
    failPut=false;const retry=(await executor.jobs.claim('retry-worker',300000))!
    expect(retry.operationId).toBe(first.operationId)
    expect(await executor.execute(retry)).toBe('succeeded')
    expect((await pool.query('SELECT count(*)::int AS n FROM attention_notifications')).rows[0].n).toBe(1)
  })
  test('a business message during transfer cancels old publication and restores only inactivity archive',async()=>{
    const old=await lease();onPut=async()=>{onPut=undefined;await advanceSessionActivity(pool,'root',new Date())}
    expect(await executor.execute(old)).toBe('cancelled')
    const row=(await pool.query("SELECT archive_reason,archived_at,content_state FROM sessions WHERE session_id='root'")).rows[0]
    expect(row).toEqual({archive_reason:null,archived_at:null,content_state:'mixed'})
    expect((await pool.query('SELECT payload FROM events')).rows.every(row=>row.payload!==null)).toBe(true)
    expect((await pool.query("SELECT count(*)::int AS n FROM session_lifecycle_results WHERE action='resume'")).rows[0].n).toBe(1)
    await advanceSessionActivity(pool,'root',new Date())
    expect((await pool.query("SELECT count(*)::int AS n FROM session_lifecycle_results WHERE action='resume'")).rows[0].n).toBe(1)
  })
  test('manual archive survives business resume and old cold content stays readable',async()=>{
    await pool.query("UPDATE sessions SET archived_at=NOW(),archive_reason='manual'")
    expect(await executor.execute(await lease('cool'))).toBe('succeeded')
    await advanceSessionActivity(pool,'root',new Date())
    expect((await pool.query('SELECT archive_reason,content_state FROM sessions')).rows[0]).toEqual({archive_reason:'manual',content_state:'mixed'})
    expect((await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root')))[0].payload).toEqual({text:'exact content'})
  })
  test('changed dependency identity prevents stale publication',async()=>{
    const old=await lease();onPut=async()=>{onPut=undefined;await pool.query("UPDATE sessions SET parent_session_id='missing'")}
    expect(await executor.execute(old)).toBe('cancelled')
    expect((await pool.query('SELECT payload FROM events')).rows.every(row=>row.payload!==null)).toBe(true)
    expect((await pool.query('SELECT content_state,cooling_operation_id FROM sessions')).rows[0]).toEqual({content_state:'hot',cooling_operation_id:null})
  })
  test('expired permits survive archive and close atomically with the renamed host and its SDK child',async()=>{
    await pool.query(`INSERT INTO session_message_admissions(id,user_id,daemon_id,session_id,request_id,command_hash,state,claimed_outcome,outcome,expires_at)
      VALUES(gen_random_uuid(),$1,'host','root','permit','hash','uncertain','accepted',NULL,NOW()-interval '14 days'),
            (gen_random_uuid(),$1,'host','root','recorded','hash','uncertain','accepted','accepted',NOW()-interval '14 days')`,[userId])
    await pool.query(`INSERT INTO quota_reservations(id,user_id,resource,operation,daemon_id,session_id,request_id,expires_at,state)
      VALUES(gen_random_uuid(),$1,'concurrent_session','resume','host','root','resume',NOW()-interval '14 days','uncertain'),
            (gen_random_uuid(),$1,'concurrent_session','create','host',NULL,'unbound',NOW()-interval '14 days','pending')`,[userId])
    const renamed='renamed-expired'
    await renameOwnedDaemonSession(pool,{oldSessionId:'root',newSessionId:renamed,daemonId:'host',userId})
    await pool.query(`INSERT INTO subagents(parent_session_id,agent_id,kind,status,created_at,updated_at)
      VALUES($1,'sdk-child','sdk_session','abandoned',NOW()-interval '20 days',NOW()-interval '18 days')`,[renamed])
    expect(await executor.execute(await lease('archive',renamed))).toBe('succeeded')
    expect((await pool.query('SELECT state FROM session_message_admissions')).rows[0].state).toBe('uncertain')
    expect((await pool.query("SELECT state FROM quota_reservations WHERE request_id='resume'")).rows[0].state).toBe('uncertain')
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '4 days'")
    expect((await inspectLifecycleEligibility(pool,renamed,config)).prediction.action).toBe('purge')
    const job=await lease('purge',renamed)
    await executor.execute(job)
    expect((await pool.query('SELECT session_id FROM session_lifecycle_deletions WHERE operation_id=$1',[job.operationId])).rows).toEqual([{session_id:renamed}])
    expect((await pool.query('SELECT 1 FROM subagents')).rowCount).toBe(0)
    expect((await pool.query('SELECT state,outcome,claimed_outcome FROM session_message_admissions ORDER BY request_id')).rows)
      .toEqual([{state:'completed',outcome:'session_expired',claimed_outcome:'accepted'},
        {state:'completed',outcome:'accepted',claimed_outcome:'accepted'}])
    expect((await pool.query('SELECT request_id,state,settlement_reason FROM quota_reservations ORDER BY request_id')).rows)
      .toEqual([{request_id:'resume',state:'settled',settlement_reason:'session_expired'},
        {request_id:'unbound',state:'pending',settlement_reason:null}])
    await expect(recoverContinueAdmission(pool,{userId,daemonId:'host',sessionId:renamed,requestId:'permit'})).rejects.toThrow()
    await expect(recoverContinueAdmission(pool,{userId,daemonId:'host',sessionId:renamed,requestId:'recorded'})).rejects.toThrow()
    await expect(recoverQuotaReservation(pool,{userId,daemonId:'host',sessionId:'root',requestId:'resume',operation:'resume'},'session_active')).rejects.toThrow()
  })
  test('a newly issued grant after enqueue fences the purge and preserves expired holds',async()=>{
    await pool.query("UPDATE sessions SET archive_reason='manual',archived_at=NOW()-interval '10 days'")
    const job=await lease('purge')
    await pool.query(`INSERT INTO session_message_admissions(id,user_id,daemon_id,session_id,request_id,command_hash,expires_at)
      VALUES(gen_random_uuid(),$1,'host','root','old','hash',NOW()-interval '14 days'),
            (gen_random_uuid(),$1,'host','root','new','hash',NOW()+interval '20 seconds')`,[userId])
    expect(await executor.execute(job)).toBe('cancelled')
    expect((await pool.query("SELECT 1 FROM session_message_admissions WHERE state='issued'")).rowCount).toBe(2)
    expect((await pool.query("SELECT 1 FROM sessions WHERE session_id='root'")).rowCount).toBe(1)
  })
  test('changing the automatic purge cohort after claim fences a queued deletion',async()=>{
    await pool.query("UPDATE sessions SET archive_reason='manual',archived_at=NOW()-interval '10 days'")
    const job=await lease('purge')
    try{
      await pool.query("UPDATE session_lifecycle_purge_control SET admission_scope='{}'")
      await executor.execute(job)
      expect((await pool.query('SELECT result FROM session_lifecycle_jobs WHERE operation_id=$1',[job.operationId])).rows[0].result.reason)
        .toBe('purge_admission_deferred')
      expect((await pool.query("SELECT 1 FROM deleted_sessions WHERE session_id='root'")).rowCount).toBe(0)
      await pool.query('UPDATE session_lifecycle_jobs SET next_attempt_at=clock_timestamp() WHERE operation_id=$1',[job.operationId])
      expect(await executor.jobs.claim('canary-test',60_000)).toBeNull()
      await pool.query('UPDATE session_lifecycle_purge_control SET admission_scope=$1::jsonb',[JSON.stringify({[userId]:['root']})])
      expect((await executor.jobs.claim('canary-test',60_000))?.operationId).toBe(job.operationId)
    }finally{await pool.query('UPDATE session_lifecycle_purge_control SET admission_scope=NULL')}
  })
  test('resumes a document_versions checkpoint with latest versions across page commits', async () => {
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id) VALUES('neighbor',$1,'host')", [userId])
    await pool.query(`INSERT INTO session_documents(document_id,user_id,session_id,display_name,document_format,state,last_source_turn_id,last_source_event_id,captured_at)
      SELECT doc,$1,session,doc,'markdown','available','turn','source',now()
      FROM (VALUES ('doc-a','root'),('doc-b','root'),('keep','neighbor')) docs(doc,session)`, [userId])
    await pool.query(`INSERT INTO session_document_versions(version_id,user_id,session_id,document_id,source_turn_id,source_event_id,byte_size,sha256,captured_at,content_bytes)
      SELECT version_id,d.user_id,d.session_id,d.document_id,'turn','source',0,lpad(n::text,64,'0'),now(),''::bytea
      FROM (VALUES ('doc-a','a-latest',1),('doc-a','b-old',2),('doc-a','c-old',3),
                   ('doc-b','d-latest',1),('keep','e-latest',1)) versions(doc,version_id,n)
      JOIN session_documents d ON d.document_id=versions.doc`)
    await pool.query(`UPDATE session_documents d SET latest_version_id=v.version_id
      FROM session_document_versions v WHERE v.document_id=d.document_id AND v.version_id LIKE '%-latest'`)

    expect(await acceptOwnedSessionDeletion(pool,userId,'root',{})).toBe(true)
    const {rows:[job]} = await pool.query("SELECT operation_id FROM session_lifecycle_jobs WHERE session_id='root'")
    await pool.query(`UPDATE session_lifecycle_purge_progress SET stage='document_versions',page_size=1,consecutive_failures=3
      WHERE operation_id=$1`, [job.operation_id])
    const tick = async () => {
      const claim = await executor.jobs.claimAcceptedPurge('document-purge',300000)
      expect(claim?.operationId).toBe(job.operation_id)
      await runAcceptedPurge(pool,claim!)
      return (await pool.query('SELECT result FROM session_lifecycle_jobs WHERE operation_id=$1',[job.operation_id])).rows[0].result
    }
    const remaining = async () => (await pool.query('SELECT version_id FROM session_document_versions ORDER BY version_id')).rows.map(row => row.version_id)
    expect(await tick()).toMatchObject({reason:'purge_page_pending',stage:'document_versions'})
    expect(await remaining()).toEqual(['a-latest','c-old','d-latest','e-latest'])
    expect(await tick()).toMatchObject({reason:'purge_page_pending',stage:'document_versions'})
    expect(await tick()).toMatchObject({reason:'purge_page_pending',stage:'documents'})
    expect(await remaining()).toEqual(['a-latest','d-latest','e-latest'])
    expect(await tick()).toMatchObject({reason:'purge_page_pending',stage:'documents'})
    expect(await remaining()).toEqual(['d-latest','e-latest'])

    for (let i=0;i<10;i++) {
      const result = await tick()
      if (result.reason==='external_cleanup_pending') break
      expect(result.reason).toBe('purge_page_pending')
    }
    expect((await pool.query('SELECT operation_id FROM session_lifecycle_deletions WHERE database_deleted_at IS NOT NULL')).rows).toEqual([job])
    expect((await pool.query('SELECT document_id,latest_version_id FROM session_documents')).rows).toEqual([{document_id:'keep',latest_version_id:'e-latest'}])
    expect(await remaining()).toEqual(['e-latest'])
  })
  test('admitted purges survive page timeouts, concurrent lease loss and a fault before the last page',async()=>{
    const count=5_525
    const boundedPool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,options:'-c statement_timeout=1500',max:2})
    const bounded=new SessionLifecycleExecutor(boundedPool,config,adapter,'fixture-secret')
    const options={writeUsageFacts:true,usageFactsAuthoritative:true}
    try{
      await pool.query("UPDATE sessions SET archive_reason='manual',archived_at=NOW()-interval '10 days'")
      await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at)
        SELECT $1,'root','user_text','{}','completed',NOW()-interval '40 days' FROM generate_series(1,$2::int)`,[userId,count-2])
      await pool.query("INSERT INTO events(session_id,event_type,payload,effect_status) VALUES('neighbor','user_text','{}','completed')")
      await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
      await pool.query(`INSERT INTO token_usage_facts(fact_key,user_id,daemon_id,session_id,usage_date,recorded_at,input)
        SELECT 'fixture:'||i,$1,'host',CASE WHEN i=0 THEN 'neighbor' ELSE 'root' END,CURRENT_DATE,NOW(),10
        FROM generate_series(0,1740) i`,[userId])
      await pool.query(`INSERT INTO session_message_admissions(id,user_id,daemon_id,session_id,request_id,command_hash,expires_at)
        VALUES(gen_random_uuid(),$1,'host','root','expired','hash',NOW()-interval '14 days')`,[userId])
      await pool.query(`CREATE TABLE lifecycle_test_fault AS SELECT max(id) AS id FROM events WHERE session_id='root';
        CREATE FUNCTION lifecycle_test_page_fault() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF (SELECT count(*) FROM removed)>75 THEN PERFORM pg_sleep(4); END IF;
          IF EXISTS(SELECT 1 FROM removed JOIN lifecycle_test_fault USING(id)) THEN
            RAISE EXCEPTION 'fixture late page failure' USING ERRCODE='23514';
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER lifecycle_test_fault AFTER DELETE ON events REFERENCING OLD TABLE AS removed
        FOR EACH STATEMENT EXECUTE FUNCTION lifecycle_test_page_fault()`)
      await pool.query('ANALYZE events,native_source_publications,token_usage_facts,lifecycle_test_fault')
      // A later sequence may already be materialized while its earlier ACK gap
      // is unresolved. Deleting the session may strip its body, not the receipt.
      await pool.query(`WITH inserted AS (
        INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,status,received_at)
        VALUES($1,'host',867,82,'purge-gap:82','root','session_meta',1,'{}',2,now()-interval '40 days') RETURNING inbox_id)
        INSERT INTO event_inbox_receipt(inbox_id,daemon_id,daemon_generation,seq) SELECT inbox_id,'host',867,82 FROM inserted`,[userId])
      const bulk=await lease('purge')
      expect(await bounded.execute(bulk,options)).toBe('partial')
      const result=async()=>(await pool.query('SELECT result FROM session_lifecycle_jobs WHERE operation_id=$1',[bulk.operationId])).rows[0].result
      expect(await result()).toMatchObject({reason:'purge_page_pending'})
      expect((await pool.query("SELECT content_state FROM sessions WHERE session_id='root'")).rows[0].content_state).toBe('deleting')
      expect((await pool.query("SELECT 1 FROM deleted_sessions WHERE session_id='root'")).rowCount).toBe(1)
      expect((await pool.query("SELECT 1 FROM session_lifecycle_deletions WHERE session_id='root'")).rowCount).toBe(0)
      const tick=async()=>{
        const j=await bounded.jobs.claimAcceptedPurge('page-runner',300000)
        expect(j?.operationId).toBe(bulk.operationId)
        await runAcceptedPurge(boundedPool,j!)
        return result()
      }
      // A stale claimant must not advance the cursor, even after it resumes.
      const stale=(await bounded.jobs.claimAcceptedPurge('stale',300000))!
      await pool.query("UPDATE session_lifecycle_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE operation_id=$1",[bulk.operationId])
      await runAcceptedPurge(boundedPool,stale)
      expect((await pool.query('SELECT stage FROM session_lifecycle_purge_progress WHERE operation_id=$1',[bulk.operationId])).rows[0].stage).toBe('usage')
      const drive=async(reason:string,max:number)=>{
        for(let i=0;i<max;i++){const r=await tick();if(r.reason===reason)return r;expect(r.reason).toBe('purge_page_pending')}
        throw Error('checkpoint did not reach '+reason)
      }
      const failed=await drive('database_purge_failed',15)
      expect(failed).toMatchObject({strategy:'checkpoint',sqlstate:'57014',stage:'events',page_size:100})
      expect(await bounded.jobs.claimAcceptedPurge('no-hot-retry',300000)).toBeNull()
      const reset=()=>pool.query('UPDATE session_lifecycle_jobs SET next_attempt_at=clock_timestamp() WHERE operation_id=$1',[bulk.operationId])
      await reset()
      expect(await drive('database_purge_failed',120)).toMatchObject({strategy:'checkpoint',sqlstate:'23514',stage:'events',page_size:50})
      const remaining=(await pool.query("SELECT count(*)::int n FROM events WHERE session_id='root'")).rows[0].n
      expect(remaining).toBeGreaterThan(0);expect(remaining).toBeLessThanOrEqual(50)
      expect((await pool.query("SELECT 1 FROM session_lifecycle_deletions WHERE session_id='root'")).rowCount).toBe(0)
      await pool.query('DELETE FROM lifecycle_test_fault');await reset()
      await drive('external_cleanup_pending',4)
      expect((await pool.query("SELECT inbox_id FROM event_inbox_receipt WHERE daemon_id='host' AND daemon_generation=867 AND seq=82")).rows)
        .toEqual([{inbox_id:null}])
      for(let i=0;i<50&&await runSessionUsageRevocationRepair(pool);i++){}
      expect((await pool.query("SELECT session_id FROM events")).rows).toEqual([{session_id:'neighbor'}])
      expect((await pool.query('SELECT session_id,count(*)::int AS n,sum(input)::int AS tokens,session_attribution_revoked AS revoked FROM token_usage_facts GROUP BY 1,4 ORDER BY 1')).rows)
        .toEqual([{session_id:'neighbor',n:1,tokens:10,revoked:false},{session_id:'root',n:1740,tokens:17400,revoked:true}])
      expect((await pool.query('SELECT outcome FROM session_message_admissions')).rows[0].outcome).toBe('session_expired')
      expect((await pool.query('SELECT operation_id FROM session_lifecycle_deletions WHERE session_id=$1',['root'])).rows[0].operation_id).toBe(bulk.operationId)
    }finally{
      await pool.query("DELETE FROM event_inbox_receipt WHERE daemon_id='host' AND daemon_generation=867")
      await boundedPool.end()
      await pool.query('DROP TRIGGER IF EXISTS lifecycle_test_fault ON events; DROP FUNCTION IF EXISTS lifecycle_test_page_fault(); DROP TABLE IF EXISTS lifecycle_test_fault')
    }
  },180000)
  test.runIf(process.env.RUN_SESSION_LIFECYCLE_CAPACITY==='1')('an existing failed purge can retire 84606 events and their source identities',async()=>{
    await pool.query("UPDATE sessions SET archive_reason='manual',archived_at=NOW()-interval '10 days'")
    await pool.query("DELETE FROM events WHERE session_id='root'")
    // The fixture restarts event IDs between tests. Durable source identities
    // outlive that reset; allocate fresh keys so every retirement is observable.
    await pool.query(`SELECT setval(pg_get_serial_sequence('events','id'),
      COALESCE(max(source_key::bigint),0)+1,false)
      FROM native_source_publications WHERE source_kind='relay_event'`)
    await pool.query('ANALYZE native_source_publications')
    const range=(await pool.query(`WITH inserted AS (
      INSERT INTO events(user_id,session_id,event_type,payload,effect_status,created_at)
      SELECT $1,'root','user_text','{}','completed',NOW()-interval '40 days' FROM generate_series(1,84606) RETURNING id
    ) SELECT min(id) AS first,max(id) AS last FROM inserted`,[userId])).rows[0]
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    await pool.query('ANALYZE events')
    const publications=`FROM generate_series($1::bigint,$2::bigint) n JOIN native_source_publications p
      ON p.source_kind='relay_event' AND p.source_key=n::text`
    expect((await pool.query(`SELECT count(*)::int AS n ${publications} WHERE NOT p.retired AND p.source_session_id='root'`,[range.first,range.last])).rows[0].n).toBe(84606)
    const previous=await lease('purge')
    await executor.jobs.finish(previous,'partial',{reason:'database_purge_failed'},0)
    const retry=await executor.jobs.claim('upgraded-worker',300000)
    expect(retry?.operationId).toBe(previous.operationId)
    await executor.execute(retry!,{writeUsageFacts:true,usageFactsAuthoritative:true})
    for(let pages=0;pages<900;pages++){
      const claimed=await executor.jobs.claimAcceptedPurge('capacity',300000);if(!claimed)break
      await runAcceptedPurge(pool,claimed)
    }
    expect((await pool.query("SELECT 1 FROM events WHERE session_id='root'")).rowCount).toBe(0)
    expect((await pool.query(`SELECT count(*)::int AS n ${publications} WHERE p.retired AND p.owner_key IS NULL
      AND p.source_session_id IS NULL AND p.publication_xid IS NULL AND p.publication_order IS NULL`,[range.first,range.last])).rows[0].n).toBe(84606)
    const lookup=(await pool.query(`EXPLAIN SELECT retired FROM native_source_publications
      WHERE source_kind='relay_event' AND source_key=$1 FOR UPDATE`,[range.first])).rows.map(r=>r['QUERY PLAN']).join(' ')
    expect(lookup).toContain('native_source_publications_pkey')
    expect(lookup).not.toContain('native_source_publications_personal_owner')
    expect((await pool.query("SELECT operation_id FROM session_lifecycle_deletions WHERE session_id='root'")).rows[0].operation_id).toBe(previous.operationId)
  },600000)
  test('bounded passes publish a prefix and retry remaining bodies without rewriting published objects',async()=>{
    await pool.query('DELETE FROM events')
    for(let index=0;index<8;index++)await pool.query("INSERT INTO events(session_id,event_type,payload,effect_status,user_id) VALUES('root','user_text',$1,'completed',$2)",[JSON.stringify({text:'a'.repeat(6000),index}),userId])
    await pool.query("UPDATE events SET created_at=NOW()-interval '40 days'")
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    const bounded=new SessionLifecycleExecutor(pool,{...config,batchBytes:20000,maxChunkBytes:8000,maxCompressedBytes:10000},adapter,'fixture-secret')
    const first=await lease()
    expect(await bounded.execute(first)).toBe('partial')
    const count=(await pool.query("SELECT count(*)::int AS n FROM events WHERE body_storage='cold'")).rows[0].n
    expect(count).toBeGreaterThan(0);expect(count).toBeLessThan(8)
    expect((await pool.query('SELECT content_state FROM sessions')).rows[0].content_state).toBe('mixed')
    for(let attempt=0;attempt<3;attempt++){
      await pool.query("UPDATE session_lifecycle_jobs SET next_attempt_at=NOW() WHERE state='partial'")
      const next=await bounded.jobs.claim('bounded-worker',300000)
      if(!next)break
      await bounded.execute(next)
    }
    expect((await pool.query('SELECT content_state FROM sessions')).rows[0].content_state).toBe('cold')
    expect((await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))).map(row=>row.payload.index)).toEqual([0,1,2,3,4,5,6,7])
  })
  test('post-archive purge commits durable tombstone, removes every body and completes only after object compensation',async()=>{
    expect(await executor.execute(await lease())).toBe('succeeded')
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '4 days',last_activity_at=NOW()-interval '100 days',last_business_activity_at=NOW()-interval '100 days'")
    await pool.query("UPDATE events SET created_at=NOW()-interval '100 days'")
    const purging=await lease('purge')
    expect(await executor.execute(purging,{extensionMode:'enabled'})).toBe('partial')
    expect((await pool.query("SELECT 1 FROM sessions WHERE session_id='root'")).rows).toEqual([])
    expect((await pool.query("SELECT 1 FROM events WHERE session_id='root'")).rows).toEqual([])
    expect((await pool.query("SELECT 1 FROM deleted_sessions WHERE session_id='root'")).rows).toHaveLength(1)
    const jobs=(await pool.query("SELECT * FROM session_archive_object_deletions WHERE session_id='root'")).rows
    expect(jobs.length).toBeGreaterThan(0)
    expect((await pool.query('SELECT objects_completed_at FROM session_lifecycle_deletions')).rows[0].objects_completed_at).toBeNull()
    await pool.query('UPDATE session_archive_object_deletions SET next_attempt_at=NOW()')
    expect(await new ArchiveObjectCollector(pool,adapter).runOnce()).toBe(jobs.length)
    await createSessionLifecycleWorker(pool,{...config,mode:'off'},adapter,'fixture-secret',{workerId:'compensation-only'}).runOnce()
    expect((await pool.query('SELECT state,stages FROM session_lifecycle_results WHERE operation_id=$1',[purging.operationId])).rows[0])
      .toEqual({state:'succeeded',stages:{database:'succeeded',objects:'succeeded',memory:'succeeded'}})
    for(const job of jobs)await expect(storage.read(job.object_key)).rejects.toThrow()
  })
  test('an unrecordable unique input holds only its source and its referenced event',async()=>{
    await pool.query(`INSERT INTO token_usage_accounting_state(key,completed_at) VALUES('baseline-v1',now()-interval '2 days')
      ON CONFLICT(key) DO UPDATE SET completed_at=EXCLUDED.completed_at`)
    const {rows:[input]}=await pool.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,
      event_type,priority_class,payload,status,materialized_event_id)
      VALUES($1,'host',1,1,'bad-number','root','agent_text',1,'{"usage":{"input_tokens":"invalid"}}',2,(SELECT min(id) FROM events))
      RETURNING inbox_id,materialized_event_id`,[userId])
    await pool.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,status)
      VALUES($1,'host',1,2,'healthy','root','agent_text',1,'{"usage":{"input_tokens":7}}',2)`,[userId])
    await acceptOwnedSessionDeletion(pool,userId,'root',{writeUsageFacts:true,usageFactsAuthoritative:true})
    const drain=async()=>{
      for(let page=0;page<30;page++){
        const claim=await executor.jobs.claimAcceptedPurge('isolated-source',300000)
        if(!claim)return
        await runAcceptedPurge(pool,claim)
      }
      throw new Error('source isolation did not yield')
    }
    await drain()
    expect((await pool.query('SELECT dedup_key FROM event_inbox')).rows).toEqual([{dedup_key:'bad-number'}])
    expect((await pool.query('SELECT id FROM events')).rows).toEqual([{id:input.materialized_event_id}])
    expect((await pool.query('SELECT stage,inbox_retry_round,inbox_error FROM session_lifecycle_purge_progress')).rows)
      .toEqual([{stage:'inbox',inbox_retry_round:1,inbox_error:'22P02'}])
    expect((await pool.query('SELECT 1 FROM session_lifecycle_deletions')).rowCount).toBe(0)
    expect((await pool.query('SELECT input::int FROM token_usage_facts')).rows).toEqual([{input:7}])
    await pool.query(`UPDATE event_inbox SET payload='{"usage":{"input_tokens":11}}' WHERE inbox_id=$1`,[input.inbox_id])
    await pool.query("UPDATE session_lifecycle_jobs SET next_attempt_at=clock_timestamp() WHERE session_id='root'")
    await drain()
    expect((await pool.query('SELECT count(*) FROM events')).rows[0].count).toBe('0')
    expect((await pool.query('SELECT sum(input)::int AS n FROM token_usage_facts')).rows[0].n).toBe(18)
    expect((await pool.query('SELECT 1 FROM session_lifecycle_deletions')).rowCount).toBe(1)
  })
  test('provider deletion receipts stop at the owner boundary of a renamed session',async()=>{
    await renameOwnedDaemonSession(pool,{oldSessionId:'root',newSessionId:'transferred',daemonId:'host',userId})
    const owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES('new-owner@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,alias) VALUES('new-daemon',$1,'New daemon')",[owner])
    await pool.query("UPDATE sessions SET user_id=$1,daemon_id='new-daemon' WHERE session_id='transferred'",[owner])
    await renameOwnedDaemonSession(pool,{oldSessionId:'transferred',newSessionId:'current',daemonId:'new-daemon',userId:owner})
    await pool.query(`INSERT INTO extension_providers(provider_id,manifest_version,manifest) VALUES('alias-purge-test',1,'{}') ON CONFLICT DO NOTHING`)
    await pool.query(`INSERT INTO extension_installations(installation_id,provider_id,owner_user_id,status,granted_scopes,
      subscriptions,enabled_services,event_filter,start_policy)
      VALUES(gen_random_uuid(),'alias-purge-test',$1,'active',ARRAY['session:deletion:read'],'{}','{}','{}','from_now')`,[owner])
    await deleteSession(pool,'current')
    expect((await pool.query('SELECT session_id FROM extension_session_deletions ORDER BY session_id')).rows)
      .toEqual([{session_id:'current'},{session_id:'transferred'}])
    expect((await pool.query("SELECT 1 FROM deleted_sessions WHERE session_id='root'")).rowCount).toBe(0)
  })
  test('purging a renamed archive follows owned routes, receipts and deliveries while preserving unrelated data',async()=>{
    const archivedId = 'renamed'
    await renameOwnedDaemonSession(pool,{oldSessionId:'root',newSessionId:archivedId,daemonId:'host',userId})
    expect(await executor.execute(await lease('archive',archivedId))).toBe('succeeded')
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '4 days',last_activity_at=NOW()-interval '100 days',last_business_activity_at=NOW()-interval '100 days'")
    await pool.query("UPDATE events SET created_at=NOW()-interval '100 days'")
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id,status) VALUES('neighbor',$1,'host','idle')",[userId])
    const otherOwner = (await pool.query("INSERT INTO users(email,password_hash) VALUES('other@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,status,received_at,materialized_event_id)
      VALUES ($1,'host',1,1,'old','root','agent_text',1,'{"usage":{"input_tokens":17}}',2,NOW()-interval '100 days',(SELECT min(id) FROM events)),
             ($1,'host',1,2,'other','neighbor','user_text',1,'{}',2,NOW(),NULL),
             ($2,'elsewhere',1,3,'different-owner','root','user_text',1,'{}',2,NOW(),NULL),
             ($1,'host',1,4,'via-event',NULL,'user_text',1,'{}',2,NOW()-interval '100 days',(SELECT max(id) FROM events))`,[userId,otherOwner])
    // Only receipts already covered by the durable contiguous ACK can disappear.
    await pool.query(`INSERT INTO daemon_ack_checkpoint(daemon_id,daemon_generation,ack_seq) VALUES('host',1,4)
      ON CONFLICT(daemon_id,daemon_generation) DO UPDATE SET ack_seq=EXCLUDED.ack_seq`)
    await pool.query(`INSERT INTO event_inbox_receipt(inbox_id,daemon_id,daemon_generation,seq)
      SELECT inbox_id,daemon_id,daemon_generation,seq FROM event_inbox`)
    await pool.query(`INSERT INTO realtime_outbox(inbox_id,delivery_key,user_id,session_id,event_type,audience,payload,delivered_at)
      SELECT inbox_id,'old-target',NULL::integer,'root','user_text','session','{}'::jsonb,NULL FROM event_inbox WHERE dedup_key='other'
      UNION ALL SELECT inbox_id,'other-target',$1::integer,'neighbor','user_text','session','{}'::jsonb,NOW() FROM event_inbox WHERE dedup_key='other'`,[userId])
    await pool.query(`INSERT INTO subagents(parent_session_id,agent_id,status,created_at)
      VALUES('root','old-child','completed',NOW()-interval '100 days'),('neighbor','kept-child','completed',NOW())`)
    const eligibility = () => inspectLifecycleEligibility(pool,archivedId,config)
    expect((await eligibility()).prediction.blockedReasons).toContain('outbox_pending')
    await pool.query("UPDATE realtime_outbox SET delivered_at=NOW() WHERE delivery_key='old-target'")
    await pool.query("UPDATE event_inbox SET status=1 WHERE dedup_key='old'")
    expect((await eligibility()).prediction.blockedReasons).toContain('inbox_pending')
    await pool.query("UPDATE event_inbox SET status=2 WHERE dedup_key='old'")
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,source_event_type)
      VALUES(gen_random_uuid(),$1,'host','root','request','codex','question','open','question')`,[userId])
    expect((await eligibility()).prediction.blockedReasons).toContain('attention_pending')
    await pool.query("UPDATE attention_items SET state='resolved' WHERE session_id='root'")
    await pool.query(`INSERT INTO extension_feed(owner_user_id,topic,source_kind,source_id,session_id,payload)
      VALUES($1,'history','canonical_event','old-feed','root','{}'),($2,'history','canonical_event','other-feed','root','{}')`,[userId,otherOwner])
    await pool.query(`INSERT INTO quota_reservations(id,user_id,resource,operation,session_id,request_id,expires_at,state,settled_at)
      VALUES(gen_random_uuid(),$1,'session','create','root','old-quota',NOW(),'settled',NOW()-interval '2 days'),
            (gen_random_uuid(),$1,'session','create','root','recent-quota',NOW(),'settled',NOW())`,[userId])
    await pool.query(`INSERT INTO token_usage_accounting_state(key,completed_at) VALUES('baseline-v1',NOW()-interval '110 days')
      ON CONFLICT(key) DO UPDATE SET completed_at=EXCLUDED.completed_at`)
    // A live child may still store its parent's pre-rename ID.
    await pool.query("UPDATE sessions SET parent_session_id='root' WHERE session_id='neighbor'")
    expect((await eligibility()).sessionIds).toEqual(['neighbor',archivedId])
    expect((await inspectLifecycleEligibility(pool,'neighbor',config)).sessionIds).toEqual(['neighbor',archivedId])
    expect((await eligibility()).prediction.action).not.toBe('purge')
    await pool.query("UPDATE sessions SET parent_session_id=NULL WHERE session_id='neighbor'")
    const job = await lease('purge',archivedId)
    await executor.execute(job,{extensionMode:'enabled',writeUsageFacts:true,usageFactsAuthoritative:true})
    expect((await pool.query('SELECT session_id FROM sessions')).rows,String(lastError)).toEqual([{session_id:'neighbor'}])
    expect((await pool.query('SELECT dedup_key FROM event_inbox ORDER BY dedup_key')).rows.map(row=>row.dedup_key)).toEqual(['different-owner','other'])
    expect((await pool.query('SELECT seq::int FROM event_inbox_receipt ORDER BY seq')).rows.map(row=>row.seq)).toEqual([2,3])
    expect((await pool.query('SELECT delivery_key FROM realtime_outbox')).rows).toEqual([{delivery_key:'other-target'}])
    expect((await pool.query('SELECT agent_id FROM subagents')).rows).toEqual([{agent_id:'kept-child'}])
    expect((await pool.query('SELECT 1 FROM attention_items')).rowCount).toBe(0)
    expect((await pool.query('SELECT source_id FROM extension_feed')).rows).toEqual([{source_id:'other-feed'}])
    expect((await pool.query('SELECT request_id FROM quota_reservations')).rows).toEqual([{request_id:'recent-quota'}])
    expect((await pool.query("SELECT input::int,session_attribution_revoked FROM token_usage_facts WHERE fact_key LIKE 'inbox:%'")).rows)
      .toEqual([{input:17,session_attribution_revoked:true}])
    expect((await pool.query("SELECT 1 FROM deleted_sessions WHERE session_id=$1",[archivedId])).rowCount).toBe(1)
    expect((await pool.query("SELECT 1 FROM extension_source_outbox WHERE source_kind='session_deleted' AND session_id=$1",[archivedId])).rowCount).toBe(1)
  })
  test('object collector refuses referenced published bodies',async()=>{
    expect(await executor.execute(await lease())).toBe('succeeded')
    const chunk=(await pool.query('SELECT c.object_key,m.storage_namespace FROM session_archive_chunks c JOIN session_archive_manifests m USING(manifest_id) LIMIT 1')).rows[0]
    await pool.query("INSERT INTO session_archive_object_deletions(storage_namespace,object_key,user_id,session_id,next_attempt_at) VALUES($1,$2,$3,'root',NOW())",[chunk.storage_namespace,chunk.object_key,userId])
    expect(await new ArchiveObjectCollector(pool,adapter).runOnce()).toBe(0)
    expect((await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))).length).toBe(2)
  })
  test('remote deletion failure remains pending; expired notices never resurrect when cleanup later completes',async()=>{
    expect(await executor.execute(await lease())).toBe('succeeded')
    await pool.query("UPDATE sessions SET archived_at=NOW()-interval '4 days',last_activity_at=NOW()-interval '100 days',last_business_activity_at=NOW()-interval '100 days'")
    await pool.query("UPDATE events SET created_at=NOW()-interval '100 days'")
    const purging=await lease('purge')
    expect(await executor.execute(purging,{extensionMode:'enabled'})).toBe('partial')
    await pool.query('UPDATE session_archive_object_deletions SET next_attempt_at=NOW()')
    const outage:ArchiveStorage={...adapter,delete:async()=>{throw new Error('fixture delete outage')}}
    expect(await new ArchiveObjectCollector(pool,outage).runOnce()).toBe(0)
    expect((await pool.query('SELECT state,last_error_code FROM session_archive_object_deletions')).rows[0])
      .toEqual({state:'pending',last_error_code:'object_delete_failed'})
    await pool.query("UPDATE attention_notifications SET expires_at=NOW()-interval '1 day'")
    await pool.query('UPDATE session_archive_object_deletions SET next_attempt_at=NOW()')
    await new ArchiveObjectCollector(pool,adapter).runOnce()
    await createSessionLifecycleWorker(pool,{...config,mode:'off'},adapter,'fixture-secret',{workerId:'expired-compensation'}).runOnce()
    expect((await pool.query('SELECT count(*)::int AS n FROM attention_notifications')).rows[0].n).toBe(0)
    expect((await pool.query('SELECT state,title_snapshot FROM session_lifecycle_results WHERE operation_id=$1',[purging.operationId])).rows[0])
      .toEqual({state:'succeeded',title_snapshot:''})
  })
  test.skipIf(process.env.RUN_SESSION_LIFECYCLE_CAPACITY!=='1')('5000-event incompressible history retains exact bodies under the default transfer budget',async()=>{
    await pool.query('DELETE FROM events')
    const expected=createHash('sha256'),count=5000
    for(let start=0;start<count;start+=100){
      const payloads=[]
      for(let index=start;index<start+100;index++){
        const text=randomBytes(9000).toString('base64');expected.update(text)
        payloads.push({text,index,type:'user_text'})
      }
      await pool.query(`INSERT INTO events(session_id,event_type,payload,effect_status,user_id)
        SELECT 'root','user_text',value,'completed',$2 FROM jsonb_array_elements($1::jsonb)`,[JSON.stringify(payloads),userId])
    }
    await pool.query("UPDATE events SET created_at=NOW()-interval '40 days'")
    await pool.query('UPDATE attention_projection_cursor SET last_event_id=(SELECT max(id) FROM events)')
    const before=(await pool.query(`SELECT sum(pg_column_size(payload))::text AS payload_bytes,pg_total_relation_size('events')::text AS relation_bytes FROM events`)).rows[0]
    const started=performance.now()
    const outcome=await executor.execute(await lease())
    expect({outcome,error:outcome==='succeeded'?null:String(lastError)}).toEqual({outcome:'succeeded',error:null})
    const coolingMs=performance.now()-started,readStarted=performance.now()
    const rows=await withSessionHistoryScope({userId},()=>getSessionAllEvents(pool,'root'))
    const actual=createHash('sha256');for(const row of rows)actual.update(row.payload.text)
    expect(rows).toHaveLength(count);expect(actual.digest('hex')).toBe(expected.digest('hex'))
    const readMs=performance.now()-readStarted
    const after=(await pool.query(`SELECT COALESCE(sum(pg_column_size(payload)),0)::text AS payload_bytes,pg_total_relation_size('events')::text AS relation_bytes FROM events`)).rows[0]
    const chunks=(await pool.query('SELECT count(*)::int AS count,sum(raw_bytes)::text AS raw_bytes,sum(compressed_bytes)::text AS compressed_bytes FROM session_archive_chunks')).rows[0]
    expect(BigInt(chunks.raw_bytes)).toBeLessThanOrEqual(BigInt(config.batchBytes))
    writeFileSync('../docs/reports/session-lifecycle-docker-2026-10-12/capacity.json',JSON.stringify({scope:'isolated PostgreSQL and MinIO; one session; not production capacity acceptance',count,bodyBytes:count*12000,
      before,after,chunks,coolingMs,readMs,processPeakRssKiB:process.resourceUsage().maxRSS,physicalSpaceNote:'relation_bytes includes dead tuples and indexes; no VACUUM FULL was performed'},null,2)+'\n')
  },120000)
})

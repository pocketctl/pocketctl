import pg from 'pg'
import {afterAll,beforeAll,beforeEach,describe,expect,test,vi} from 'vitest'
import {applyMemorySchema} from '../schema.js'
import {assertMemoryTestDatabase} from '../testing/test-db.js'
import {createDailyMaintenanceWorker} from '../maintenance/worker.js'
import * as daily from '../maintenance/daily.js'
const url=process.env.MEMORY_TEST_DATABASE_URL,suite=url&&process.env.RUN_MEMORY_POSTGRES_INTEGRATION==='1'?describe:describe.skip
const id='71717171-7171-4171-8171-717171717171'
suite('durable daily maintenance PostgreSQL',()=>{
 let pool:pg.Pool
 const reports:Array<Record<string,any>>=[],errors:unknown[]=[]
 const inbox={mode:'enabled' as const,bodyDays:7,metadataDays:14,batchSize:2,intervalMs:60000}
 const data={mode:'enabled' as const,bodyDays:14,batchSize:2,intervalMs:86400000}
 const slot=new Date(Date.now()-86400000);slot.setUTCHours(19,0,0,0)
 const make=(report=async(r:Record<string,any>)=>{reports.push(r)})=>createDailyMaintenanceWorker({pool,inbox,data,signal:new AbortController().signal,report,onError:e=>errors.push(e)})
 beforeAll(async()=>{pool=new pg.Pool({connectionString:url,max:6});await assertMemoryTestDatabase(pool,url!);await applyMemorySchema(pool)})
 afterAll(async()=>{vi.restoreAllMocks();await pool?.end()})
 beforeEach(async()=>{
  vi.restoreAllMocks();vi.spyOn(daily,'dailyMaintenanceSlot').mockReturnValue(slot)
  await pool.query('TRUNCATE memory_maintenance_runs,memory_installations CASCADE')
  await pool.query(`INSERT INTO memory_installations(installation_id,provider_id,relay_status,local_status,config_version,created_at) VALUES($1,'pocketctl-memory','active','ready',1,$2::timestamptz-INTERVAL '7 days')`,[id,slot])
  await pool.query(`INSERT INTO memory_inbox_checkpoints(installation_id,last_ack_feed_id) VALUES($1,10)`,[id])
  await pool.query(`INSERT INTO memory_feed_inbox(installation_id,feed_id,envelope_version,recorded_at,topic,source_kind,source_id,session_id,event_type,data,classification,payload_hash,projection_state,projected_at)
   SELECT $1,n,1,NOW(),'session.event.v1','canonical_event',n::text,'s','agent_text','{"text":"private"}','{}',decode(repeat('ab',32),'hex'),'projected',NOW()-INTERVAL '15 days' FROM generate_series(1,5) n`,[id])
  reports.length=0;errors.length=0
 })
 async function step(){await pool.query("UPDATE memory_maintenance_runs SET next_attempt_at=NOW()-INTERVAL '1 second'");const w=make();try{await w.runOnce()}finally{await w.stop()}}
 test('restart drains more than one batch, only once per day, with atomic counters and bounded deletion',async()=>{
  for(let i=0;i<20;i++)await step()
  expect(errors).toEqual([])
  expect((await pool.query('SELECT count(*)::int n FROM memory_feed_inbox')).rows[0].n).toBe(0)
  const rows=(await pool.query('SELECT * FROM memory_maintenance_runs ORDER BY scope_key')).rows
  expect(rows).toHaveLength(2);expect(rows.every(r=>r.state==='completed')).toBe(true)
  expect(rows.find(r=>r.installation_id===id).counts).toMatchObject({inbox_body:5,inbox_metadata:5})
  await step();expect((await pool.query('SELECT count(*)::int n FROM memory_maintenance_runs')).rows[0].n).toBe(2)
  expect(reports.some(r=>r.state==='completed'&&r.counts.inbox_body===5)).toBe(true)
 })
 test('global maintenance closes old pending revisions in batches and skips leased or locked jobs',async()=>{
  vi.mocked(daily.dailyMaintenanceSlot).mockReturnValue(null)
  await pool.query("INSERT INTO memory_maintenance_runs(scheduled_at,scope_key,stage) VALUES($1,'global',3)",[slot])
  const bundle=(await pool.query(`INSERT INTO memory_task_bundles(installation_id,session_id,task_key,revision,source_digest,watermark)
   VALUES($1,'session','dialogue:test',2,sha256('input'),1) RETURNING bundle_id`,[id])).rows[0].bundle_id
  await pool.query(`INSERT INTO memory_jobs(job_id,installation_id,job_type,idempotency_key,payload,state,available_at)
   SELECT gen_random_uuid(),$1,'consolidate_task',n::text,jsonb_build_object('bundle_id',$2::text,
    'bundle_revision',CASE n WHEN 504 THEN '2' WHEN 505 THEN '3' WHEN 506 THEN 'invalid' ELSE '1' END),
    CASE WHEN n=503 THEN 'running' ELSE 'pending' END,now()+interval '7 days'
   FROM generate_series(1,506) n`,[id,bundle])
  const lock=await pool.connect()
  try{
   await lock.query('BEGIN')
   await lock.query("SELECT job_id FROM memory_jobs WHERE installation_id=$1 AND idempotency_key='1' FOR UPDATE",[id])
   await step()
   const status=async()=>(await pool.query("SELECT state,counts FROM memory_maintenance_runs WHERE scope_key='global'")).rows[0]
   expect(await status()).toMatchObject({state:'running',counts:{superseded_consolidation_jobs:500}})
   await lock.query('COMMIT')
   await step()
   expect(await status()).toMatchObject({state:'completed',counts:{superseded_consolidation_jobs:502}})
   expect((await pool.query(`SELECT idempotency_key,state FROM memory_jobs WHERE installation_id=$1
    AND completed_at IS NULL ORDER BY idempotency_key`,[id])).rows).toEqual([
    {idempotency_key:'503',state:'running'},{idempotency_key:'504',state:'pending'},
    {idempotency_key:'505',state:'pending'},{idempotency_key:'506',state:'pending'}])
   expect(errors).toEqual([])
  }finally{await lock.query('ROLLBACK');lock.release()}
 })
 test('before 03:00 no new cycle starts, but an unfinished old cycle resumes',async()=>{
  vi.mocked(daily.dailyMaintenanceSlot).mockReturnValue(null)
  await step();expect((await pool.query('SELECT count(*)::int n FROM memory_maintenance_runs')).rows[0].n).toBe(0)
  vi.mocked(daily.dailyMaintenanceSlot).mockReturnValue(slot);await step()
  vi.mocked(daily.dailyMaintenanceSlot).mockReturnValue(null);await step()
  expect((await pool.query("SELECT counts FROM memory_maintenance_runs WHERE installation_id IS NOT NULL")).rows[0].counts.inbox_metadata).toBeGreaterThan(0)
 })
 test('counter persistence failure rolls back destructive work and GC floor',async()=>{
  await step()
  await pool.query(`UPDATE memory_maintenance_runs SET stage=1,next_attempt_at=NOW()-INTERVAL '1 second' WHERE installation_id=$1`,[id])
  await pool.query("UPDATE memory_maintenance_runs SET state='completed' WHERE scope_key='global'")
  await pool.query(`CREATE FUNCTION maintenance_fail_counts() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.counts ? 'inbox_body' THEN RAISE EXCEPTION 'fixture';END IF;RETURN NEW;END $$;
   CREATE TRIGGER maintenance_fail_counts BEFORE UPDATE ON memory_maintenance_runs FOR EACH ROW EXECUTE FUNCTION maintenance_fail_counts()`)
  try{await step();expect(errors).toHaveLength(1)
   expect((await pool.query('SELECT count(*)::int n FROM memory_feed_inbox')).rows[0].n).toBe(5)
   expect((await pool.query('SELECT gc_feed_id::int n FROM memory_inbox_checkpoints')).rows[0].n).toBe(0)
  }finally{await pool.query('DROP TRIGGER maintenance_fail_counts ON memory_maintenance_runs;DROP FUNCTION maintenance_fail_counts()')}
 })
 test('report delivery failure remains retryable without rerunning committed cleanup',async()=>{
  const w=make(async()=>{throw new Error('offline')});await w.runOnce();await w.stop()
  expect(errors.length).toBeGreaterThan(0)
  expect((await pool.query('SELECT count(*)::int n FROM memory_maintenance_runs WHERE installation_id IS NOT NULL AND revision>reported_revision')).rows[0].n).toBe(1)
  await pool.query("UPDATE memory_maintenance_runs SET report_retry_at=NOW()-INTERVAL '1 second'")
  await step();expect(reports.length).toBeGreaterThan(0)
 })
 test('retries four completed historical snapshots in order without running cleanup again',async()=>{
  vi.mocked(daily.dailyMaintenanceSlot).mockReturnValue(null)
  const counts={inbox_skipped_retired:1,failure_unmatched:7,failure_last_success_epoch:1795737600}
  const days=Array.from({length:4},(_,i)=>new Date(slot.getTime()-(3-i)*86400000))
  for(const day of days){
   await pool.query(`INSERT INTO memory_maintenance_runs(scheduled_at,scope_key,installation_id,stage,state,revision,reported_revision,
    counts,cursor,started_at,completed_at) VALUES
    ($1,'global',NULL,4,'completed',12,0,'{}','{}',$1,$1::timestamptz+interval '10 minutes'),
    ($1,$2::uuid::text,$2::uuid,4,'completed',120,2,$3,'{"done":true}',$1,$1::timestamptz+interval '5 minutes')`,[day,id,JSON.stringify(counts)])
  }
  const offline=make(async()=>{throw Error('rejected by old Relay')})
  try{expect(await offline.runOnce()).toBe(false)}finally{await offline.stop()}
  expect(errors).toHaveLength(4)
  await step()
  expect(reports).toEqual([])
  await pool.query("UPDATE memory_maintenance_runs SET report_retry_at=NOW() WHERE installation_id=$1",[id])
  await step()
  expect(reports).toEqual(days.map(day=>({installation_id:id,scheduled_at:day.toISOString(),
   revision:120,state:'completed',last_error_code:null,counts,started_at:day.toISOString(),
   completed_at:new Date(day.getTime()+600000).toISOString()})))
  const result=await pool.query(`SELECT state,stage,revision,reported_revision,counts,cursor FROM memory_maintenance_runs
   WHERE installation_id=$1 ORDER BY scheduled_at`,[id])
  expect(result.rows).toEqual(days.map(()=>({state:'completed',stage:4,revision:'120',reported_revision:'120',counts,cursor:{done:true}})))
  await step()
  expect(reports).toHaveLength(4)
  expect((await pool.query('SELECT count(*)::int n FROM memory_feed_inbox')).rows[0].n).toBe(5)
 })
 test('concurrent workers cannot count or delete the same batch twice',async()=>{
  await step();await pool.query("UPDATE memory_maintenance_runs SET state='completed' WHERE scope_key='global'")
  await pool.query("UPDATE memory_maintenance_runs SET stage=1,next_attempt_at=NOW()-INTERVAL '1 second' WHERE installation_id IS NOT NULL")
  const a=make(),b=make();await Promise.all([a.runOnce(),b.runOnce()]);await a.stop();await b.stop()
  const r=(await pool.query('SELECT counts FROM memory_maintenance_runs WHERE installation_id IS NOT NULL')).rows[0]
  expect(r.counts.inbox_metadata).toBe(2);expect(errors).toEqual([])
 })
})

import {allLifecycleCandidatesSettled} from '../curation/task-repository.js'
import Fastify from 'fastify'
import {createHealthSnapshot,registerReadiness} from '../reporting/readiness.js'
import pg from 'pg'
import {beforeAll,beforeEach,afterAll,describe,test,expect} from 'vitest'
import {bindSourcePool} from '../sources/pool-context.js'
import {LIFECYCLE_SOURCE_POLICY} from '../episodes/source-admission.js'
import {applyMemorySchema} from '../schema.js'
import {assertMemoryTestDatabase} from '../testing/test-db.js'
import {createMemoryMetrics,updateBusinessHealthGauges} from '../metrics.js'
import {loadLifecycleHealth,summarizeLifecycleHealth} from '../reporting/lifecycle-health.js'
const url=process.env.MEMORY_TEST_DATABASE_URL
const suite=url&&process.env.RUN_MEMORY_POSTGRES_INTEGRATION==='1'?describe:describe.skip
suite('bounded lifecycle health PostgreSQL',()=>{
 let pool:pg.Pool
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
 beforeAll(async()=>{pool=new pg.Pool({connectionString:url});await assertMemoryTestDatabase(pool,url!);await applyMemorySchema(pool)})
 beforeEach(async()=>{
  await pool.query('TRUNCATE memory_installations CASCADE')
  await pool.query(`INSERT INTO memory_installations(installation_id,provider_id,relay_status,local_status,config_version) VALUES($1,'pocketctl-memory','active','ready',1)`,[id])
  await pool.query(`INSERT INTO memory_owner_scopes(installation_id,owner_scope_kind,owner_scope_id,state,authorization_epoch) VALUES($1,'personal',$1,'active',1)`,[id])
  await pool.query(`INSERT INTO memory_curation_policies(installation_id,mode) VALUES($1,'enabled')`,[id])
  await pool.query(`INSERT INTO source_sessions(installation_id,session_id,first_recorded_at,last_recorded_at) VALUES($1,'session',NOW(),NOW())`,[id])
 })
 afterAll(async()=>{await pool?.end()})
 async function turns(n:number){await pool.query(`INSERT INTO source_turns(installation_id,turn_id,session_id,state,terminal_at) SELECT $1,'turn-'||lpad(n::text,6,'0'),'session','completed',NOW() FROM generate_series(1,$2::int)n`,[id,n])}
 async function receipt(digest:number,disposition:string,complete:boolean,ago:string){await pool.query(`INSERT INTO memory_source_processing_receipts(installation_id,session_id,turn_id,source_digest,policy_version,disposition,allowed_count,excluded_count,complete,created_at) VALUES($1,'session','turn-000001',decode(repeat($2,32),'hex'),$6,$3,0,1,$4,NOW()-$5::interval)`,[id,digest.toString().padStart(2,'0'),disposition,complete,ago,LIFECYCLE_SOURCE_POLICY])}
 async function completedProjection(digest:number,mode:'enabled'|'shadow'){
  await pool.query(`INSERT INTO memory_task_bundles(installation_id,bundle_id,session_id,task_key,source_digest,watermark,state)
   VALUES($1,$1,'session','source:turn-000001',decode(repeat($2,32),'hex'),1,'completed')`,[id,digest.toString().padStart(2,'0')])
  await pool.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,policy_revision,policy_hash,model_config_hash,mode,state)
   SELECT installation_id,bundle_id,revision,source_digest,1,repeat('a',64),repeat('b',64),$2,'completed' FROM memory_task_bundles WHERE installation_id=$1`,[id,mode])
 }
 test('counts each original window once and preserves uncertainty about missing amounts',async()=>{
  await completedProjection(1,'enabled')
  const run=(await pool.query("UPDATE memory_curation_runs SET state='provider_result_unknown',checkpoint_protocol=1 WHERE installation_id=$1 RETURNING run_id",[id])).rows[0].run_id
  await pool.query(`INSERT INTO memory_curation_calls(installation_id,run_id,window_index,input_digest,state,usage)
    VALUES($1,$2,0,'a','unknown','{"costMicros":17}'),($1,$2,1,'b','unknown',NULL),
    ($1,$2,2,'c','possible',NULL)`,[id,run])
  const health=summarizeLifecycleHealth(await loadLifecycleHealth(pool,'enabled'),'enabled')
  expect(health.consolidation.external_uncertainty).toEqual({calls:2,calls_without_recorded_price:1,recorded_cost_micros:'17',capped:false})
 })
 test('historical projected receipts remain visible without proving current input',async()=>{
  await turns(2);await receipt(1,'provenance_unknown',false,'2 hours');await receipt(2,'no_durable_conclusion',true,'1 hour')
  const result=summarizeLifecycleHealth(await loadLifecycleHealth(pool,'enabled'),'enabled')
  expect(result.coverage).toMatchObject({turns:2,receipt_turns:0,complete_turns:0,missing_receipt_turns:2})
  expect(result.latest_recorded_projection_receipts).toEqual({receipt_turns:1,complete_turns:1,provenance_unknown_turns:0})
  await completedProjection(3,'enabled')
  await receipt(3,'no_durable_conclusion',true,'0 seconds')
  expect((await loadLifecycleHealth(pool,'enabled'))[0]).toMatchObject({receipt_turns:1,complete_turns:1,missing_receipt_turns:1})
 })
 async function withNativeHealth(work:(client:pg.PoolClient,report:()=>Promise<ReturnType<typeof summarizeLifecycleHealth>>)=>Promise<void>){
  const client=await pool.connect()
  const db={query:client.query.bind(client)}
  bindSourcePool(db,{namespace:'memory'})
  try{
   await client.query('BEGIN')
   // The native columns also exist after the projection relations have been retired.
   await client.query(`CREATE TEMP TABLE memory_dialogue_turns(installation_id uuid,session_id text,turn_id text,requested_generation bigint,requested_at timestamptz,
     PRIMARY KEY(installation_id,session_id,turn_id)) ON COMMIT DROP;
    CREATE INDEX ON memory_dialogue_turns(installation_id,requested_at DESC);
    CREATE TEMP TABLE memory_dialogue_compile_receipts(installation_id uuid,session_id text,turn_id text,generation bigint,status text,reason text,input_digest text,PRIMARY KEY(installation_id,session_id,turn_id,generation)) ON COMMIT DROP;
    CREATE TEMP TABLE work_episodes (LIKE public.work_episodes INCLUDING ALL) ON COMMIT DROP;
    ALTER TABLE work_episodes ADD COLUMN dialogue_completion jsonb, ADD COLUMN dialogue_generation bigint;
    CREATE INDEX ON work_episodes(installation_id,compiled_at DESC,turn_id,session_id)
     WHERE compiler_version='relay-turn-v1' AND terminal_at IS NOT NULL AND state='ready';
    CREATE TEMP TABLE memory_task_bundles (LIKE public.memory_task_bundles INCLUDING ALL) ON COMMIT DROP;
    ALTER TABLE memory_task_bundles ADD COLUMN dialogue_members jsonb;
    CREATE TEMP TABLE memory_curation_runs (LIKE public.memory_curation_runs INCLUDING ALL) ON COMMIT DROP`)
   await client.query("SET LOCAL statement_timeout='3s'; SET LOCAL jit=off")
   await work(client,async()=>summarizeLifecycleHealth(await loadLifecycleHealth(db,'enabled'),'enabled'))
  }finally{await client.query('ROLLBACK');client.release()}
 }
 test('native health follows current input, blocked intake and retained completion independently',async()=>{
  await withNativeHealth(async(client,report)=>{
   const turn='turn-000001', source='bb'.repeat(32), old='aa'.repeat(32), episode='cc'.repeat(32)
   await client.query(`INSERT INTO work_episodes(installation_id,episode_id,session_id,turn_id,state,terminal_at,event_count,
    compiler_version,compiled_at,source_digest,evidence_manifest,dialogue_completion)
    VALUES($1,gen_random_uuid(),'session',$2,'ready',now(),2,'relay-turn-v1',now(),decode($3,'hex'),'{}',$4)`,
    [id,turn,episode,{digest:old,policy:1}])
   await client.query(`INSERT INTO memory_task_bundles(installation_id,session_id,task_key,source_digest,watermark,state,
    reason_code,dialogue_members) VALUES($1,'session',$2,decode($3,'hex'),2,'blocked','task_binding_changed',$4)`,
    [id,'dialogue:'+turn,source,JSON.stringify([{id:'a'},{id:'b'}])])
   const writeReceipt=async(digest:string,policy:string,disposition:string,complete:boolean)=>{
    await client.query(`INSERT INTO memory_source_processing_receipts(installation_id,session_id,turn_id,source_digest,
     policy_version,disposition,allowed_count,excluded_count,complete)
     VALUES($1,'session',$2,decode($3,'hex'),$4,$5,2,0,$6)`,[id,turn,digest,policy,disposition,complete])
   }
   await writeReceipt(old,LIFECYCLE_SOURCE_POLICY,'provenance_unknown',false)
   await writeReceipt(source,'obsolete-admission-policy','no_durable_conclusion',true)
   expect(await report()).toMatchObject({input_coverage:{trusted_turns:1,unknown_turns:0},
    coverage:{turns:1,receipt_turns:0,missing_receipt_turns:1,complete_turns:0,blocked_turns:1},decisions:{committed:0}})

   // The accepted current generation is part of coverage before an episode exists.
   await client.query("INSERT INTO memory_dialogue_turns VALUES($1,'session',$2,2,clock_timestamp()),($1,'session','waiting',1,clock_timestamp())",[id,turn])
   expect((await report()).coverage).toMatchObject({turns:2,missing_receipt_turns:2,complete_turns:0})
   await client.query("DELETE FROM memory_dialogue_turns")

   // A marker under an old curation policy cannot certify processing, even for the right digest.
   const marker=async(value:Record<string,unknown>)=>client.query('UPDATE work_episodes SET dialogue_completion=$1',[value])
   await marker({digest:source,policy:9})
   expect((await report()).coverage.complete_turns).toBe(0)
   await client.query("UPDATE memory_task_bundles SET state='completed'")
   await marker({digest:source,policy:1})
   expect((await report()).coverage).toMatchObject({complete_turns:1,blocked_turns:0})
   // A raw receipt has no curation revision column. Use the run on this revision
   // and digest. A conflicting current negative receipt wins over an inline claim.
   await client.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,
    policy_revision,policy_hash,model_config_hash,mode,state)
    SELECT installation_id,bundle_id,revision,source_digest,1,repeat('a',64),repeat('b',64),'enabled','completed' FROM memory_task_bundles`)
   await writeReceipt(source,LIFECYCLE_SOURCE_POLICY,'provenance_unknown',false)
   expect((await report()).coverage).toMatchObject({complete_turns:0,receipt_turns:1,provenance_unknown_turns:1})
   expect((await report()).processing_accountability.policy_window).toMatchObject({provenance_unknown:1,unfinished:0})
   await client.query(`CREATE TEMP TABLE memory_candidates ON COMMIT DROP AS TABLE public.memory_candidates WITH NO DATA;
    CREATE TEMP TABLE memory_curation_decisions ON COMMIT DROP AS TABLE public.memory_curation_decisions WITH NO DATA`)
   const child=(await client.query(`INSERT INTO memory_task_bundles(installation_id,session_id,task_key,
    source_digest,watermark,bundle_kind,parent_bundle_id,parent_revision)
    SELECT installation_id,session_id,'child',source_digest,1,'task',bundle_id,revision FROM memory_task_bundles RETURNING bundle_id`)).rows[0].bundle_id
   const childRun=(await client.query(`INSERT INTO memory_candidates(installation_id,bundle_id,bundle_revision,candidate_id,curation_run_id)
    VALUES($1,$2,1,$2,gen_random_uuid()) RETURNING curation_run_id`,[id,child])).rows[0].curation_run_id
   await client.query(`INSERT INTO memory_curation_decisions(installation_id,decision_id,candidate_id,run_id,action,state)
     VALUES($1,gen_random_uuid(),$2,$3,'defer','skipped')`,[id,child,childRun])
   expect((await report()).processing_accountability.policy_window).toMatchObject({provenance_unknown:0,unfinished:1})
   await client.query("UPDATE memory_curation_decisions SET action='skip',run_id=gen_random_uuid()")
   expect((await report()).processing_accountability.policy_window.unfinished).toBe(1)
   await client.query('UPDATE memory_curation_decisions SET run_id=$1',[childRun])
   expect((await report()).processing_accountability.policy_window).toMatchObject({provenance_unknown:1,unfinished:0})
   await client.query(`UPDATE memory_source_processing_receipts SET complete=true,disposition='no_durable_conclusion'
    WHERE source_digest=decode($1,'hex') AND policy_version=$2`,[source,LIFECYCLE_SOURCE_POLICY])
   await marker({})
   expect((await report()).coverage).toMatchObject({complete_turns:1,receipt_turns:1})
   await client.query('UPDATE memory_curation_runs SET policy_revision=9')
   expect((await report()).coverage).toMatchObject({complete_turns:0,receipt_turns:0})
   await marker({digest:source,policy:1})
   await client.query('DELETE FROM memory_task_bundles')
   expect(await report()).toMatchObject({input_coverage:{trusted_turns:1},coverage:{receipt_turns:1,complete_turns:1}})

   // New admission summaries are bound to both the episode and admission policy.
   const admission={episode_digest:episode,digest:source,source_policy:LIFECYCLE_SOURCE_POLICY,provenance:'trusted',allowed_count:2,excluded_count:0}
   const attest=async(value:Record<string,unknown>)=>client.query('UPDATE work_episodes SET evidence_manifest=$1',[{lifecycle_admission:value}])
   await attest(admission)
   await marker({digest:old,policy:1})
   expect(await report()).toMatchObject({input_coverage:{trusted_turns:1},coverage:{receipt_turns:0,complete_turns:0}})
   await marker({digest:source,policy:1})
   for(const invalid of [{episode_digest:old},{source_policy:'obsolete'},{provenance:'invalid'},{allowed_count:0},{allowed_count:1.5}]){
    await attest({...admission,...invalid})
    expect(await report()).toMatchObject({input_coverage:{trusted_turns:0,unverified_turns:1},coverage:{complete_turns:0}})
   }
   await attest({...admission,provenance:'unknown',allowed_count:1,excluded_count:1})
   await marker({digest:source,policy:1,disposition:'provenance_unknown'})
   expect(await report()).toMatchObject({input_coverage:{unknown_turns:1,with_trusted_input_turns:1,partially_trusted_turns:1,trusted_turns:0},coverage:{receipt_turns:1,complete_turns:0,provenance_unknown_turns:1}})
   await attest({...admission,provenance:'unknown',allowed_count:0,excluded_count:2})
   expect((await report()).input_coverage).toMatchObject({with_trusted_input_turns:0,partially_trusted_turns:0,unknown_turns:1})
   await marker({digest:source,policy:1})
   expect((await report()).coverage.complete_turns).toBe(0)
   await client.query("UPDATE work_episodes SET evidence_manifest='{}'")
   for(const malformed of [{},{digest:'bad',policy:1},{digest:source,policy:1,disposition:null},
    {digest:source,policy:'1'},{digest:source,policy:1,source_policy:'obsolete'},{digest:source,policy:1,disposition:'unsupported'}]){
    await marker(malformed)
    expect((await report()).coverage).toMatchObject({receipt_turns:0,complete_turns:0})
   }
   // Use the full native query for a capped sample, after the stale-receipt scenarios.
   await client.query(`INSERT INTO work_episodes(installation_id,episode_id,session_id,turn_id,state,terminal_at,
    compiler_version,compiled_at,source_digest) SELECT $1,gen_random_uuid(),'session','other-'||n,'ready',now(),
    'relay-turn-v1',now(),decode(repeat('00',32),'hex') FROM generate_series(1,1001)n`,[id])
   expect((await report()).coverage).toMatchObject({turns:1000,counts_capped:true,complete_turns:0})
  })
 },45000)
 test('ready partitions current turn evidence and keeps old terminal gaps outside the recent cohort',async()=>{
  await withNativeHealth(async(client,report)=>{
   await client.query("UPDATE memory_curation_policies SET updated_at=now()-interval '2 days'")
   await client.query(`INSERT INTO memory_dialogue_turns SELECT $1,'session',name,2,
     now()-age::interval FROM (VALUES ('trusted','2 minutes'),('unknown','3 hours'),('skip','1 minute'),
      ('gap','2 hours'),('external','3 hours'),('waiting','20 minutes'),('fresh','1 minute'),
      ('compile-failure','1 minute')) sample(name,age)`,[id])
   await client.query(`INSERT INTO memory_dialogue_compile_receipts
    (installation_id,session_id,turn_id,generation,status,reason,input_digest)
    SELECT $1,'session',name,generation,status,reason,repeat('cc',32) FROM (VALUES
      ('trusted',2,'published',NULL),('unknown',2,'not_admitted','provenance_unknown'),
      ('skip',2,'not_admitted','operational_turn'),('gap',2,'input_gap','message_incomplete'),
      ('external',2,'published',NULL),('waiting',1,'input_gap','message_incomplete'),
      ('fresh',2,'published',NULL),('compile-failure',2,'failed','source_reference_unavailable')) sample(name,generation,status,reason)`,[id])
   // 'fresh' has a matching compile receipt, but its episode still belongs to generation 1.
   await client.query(`INSERT INTO work_episodes(installation_id,episode_id,session_id,turn_id,state,terminal_at,event_count,
      compiler_version,compiled_at,source_digest,dialogue_generation,evidence_manifest,dialogue_completion)
    SELECT $1,gen_random_uuid(),'session',name,'ready',now(),2,'relay-turn-v1',now(),decode(repeat('cc',32),'hex'),gen,
     jsonb_build_object('lifecycle_admission',jsonb_build_object('episode_digest',repeat('cc',32),'digest',repeat('bb',32),
      'source_policy',$2::text,'provenance',provenance,'allowed_count',allowed,'excluded_count',2-allowed)),
     CASE WHEN name='external' THEN NULL WHEN name='unknown'
       THEN jsonb_build_object('policy',1,'digest',repeat('bb',32),'disposition','provenance_unknown')
       ELSE jsonb_build_object('policy',1,'digest',repeat('bb',32)) END
    FROM (VALUES ('trusted',2,'trusted',2),('unknown',2,'unknown',0),('external',2,'trusted',2),
     ('fresh',1,'trusted',2)) sample(name,gen,provenance,allowed)`,[id,LIFECYCLE_SOURCE_POLICY])
   await client.query(`INSERT INTO memory_task_bundles(installation_id,bundle_id,session_id,task_key,revision,source_digest,
      watermark,state,reason_code,dialogue_members)
     VALUES($1,$1,'session','dialogue:external',2,decode(repeat('bb',32),'hex'),1,'failed','external_result_unconfirmed','[]')`,[id])
   await client.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,policy_revision,
     policy_hash,model_config_hash,mode,state,reconciliation_code,started_at)
    VALUES($1,$1,2,decode(repeat('bb',32),'hex'),1,repeat('a',64),repeat('b',64),'enabled','blocked','external_result_unconfirmed',now()-interval '2 hours')`,[id])
   const snapshot=createHealthSnapshot({load:async()=>({lifecycle:await report()})})
   const app=Fastify()
   try{
    registerReadiness(app,{probe:()=>client.query('SELECT 1'),health:snapshot,compatibility:{}})
    await snapshot.refresh()
    const response=await app.inject({method:'GET',url:'/ready'})
    expect(response.statusCode).toBe(200)
    const {lifecycle,readiness}=response.json()
    expect(readiness).toBe('ready')
    expect(lifecycle.processing_accountability).toEqual({basis:'current_native_input',unfinished_deadline_seconds:600,
     policy_window:{turns:8,trusted_complete:1,policy_skipped:1,provenance_unknown:1,input_gap:1,
      external_result_unconfirmed:1,compile_failed:1,shadow_processed:0,unfinished:2,overdue_unfinished:1,counts_capped:false},
     recent:{window_seconds:3600,turns:5,trusted_complete:1,policy_skipped:1,provenance_unknown:0,input_gap:0,
      external_result_unconfirmed:0,compile_failed:1,shadow_processed:0,unfinished:2,overdue_unfinished:1,counts_capped:false}})
    expect(lifecycle.coverage.missing_receipt_turns).toBe(4)
   }finally{await app.close();await snapshot.stop()}

   const external=async(expected:number)=>{
    expect((await report()).processing_accountability.policy_window.external_result_unconfirmed).toBe(expected)
   }
   // Bundle reason alone has no authority. Each mismatched run must be rejected.
   for(const [column,stale,current] of [
    ['policy_revision','8','1'],['authorization_epoch','9','1'],['bundle_revision','1','2'],
    ['source_digest',"decode(repeat('aa',32),'hex')","decode(repeat('bb',32),'hex')"],
    ['mode',"'shadow'","'enabled'"]] as const){
    await client.query(`UPDATE memory_curation_runs SET ${column}=${stale}`)
    await external(0)
    await client.query(`UPDATE memory_curation_runs SET ${column}=${current}`)
   }
   await external(1)
   await client.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,policy_revision,
    policy_hash,model_config_hash,mode,state) SELECT installation_id,bundle_id,bundle_revision,source_digest,policy_revision,
     policy_hash,repeat('c',64),mode,'running' FROM memory_curation_runs`)
   await external(0)
   await client.query("UPDATE memory_dialogue_turns SET requested_generation=3 WHERE turn_id='gap'")
   expect((await report()).processing_accountability.policy_window).toMatchObject({input_gap:0,unfinished:4,overdue_unfinished:3})
  })
 },45000)
 test('recent native requests and legacy episodes survive a full policy sample of old recompiled turns',async()=>{
  await withNativeHealth(async(client,report)=>{
   await client.query("UPDATE memory_curation_policies SET updated_at=now()-interval '1 day'")
   await client.query(`INSERT INTO memory_dialogue_turns
    SELECT $1,'session','backlog-'||n,1,now()-interval '2 hours' FROM generate_series(1,1001) n`,[id])
   await client.query(`INSERT INTO work_episodes(installation_id,episode_id,session_id,turn_id,state,terminal_at,
    compiler_version,compiled_at,source_digest,dialogue_generation)
    SELECT installation_id,gen_random_uuid(),session_id,turn_id,'ready',requested_at,'relay-turn-v1',now(),
     decode(repeat('aa',32),'hex'),1 FROM memory_dialogue_turns`)
   await client.query("INSERT INTO memory_dialogue_turns VALUES($1,'session','recent-gap',1,now()-interval '15 minutes')",[id])
   await client.query("INSERT INTO memory_dialogue_compile_receipts VALUES($1,'session','recent-gap',1,'input_gap','message_incomplete',NULL)",[id])
   await client.query(`INSERT INTO work_episodes(installation_id,episode_id,session_id,turn_id,state,terminal_at,
    compiler_version,compiled_at,source_digest) VALUES($1,gen_random_uuid(),'session','recent-legacy','ready',now(),
    'relay-turn-v1',now()-interval '16 minutes',decode(repeat('aa',32),'hex'))`,[id])
   await client.query('ANALYZE work_episodes; ANALYZE memory_dialogue_turns; ANALYZE memory_dialogue_compile_receipts')
   expect((await report()).processing_accountability).toMatchObject({
    policy_window:{turns:1000,input_gap:0,counts_capped:true},
    recent:{turns:2,input_gap:1,overdue_unfinished:1,counts_capped:false}})
   await client.query(`UPDATE memory_dialogue_turns SET requested_at=now()-interval '30 minutes'
    WHERE turn_id IN (SELECT 'backlog-'||n FROM generate_series(1,998)n)`)
   expect((await report()).processing_accountability.recent).toMatchObject({turns:1000,input_gap:1,counts_capped:false})
   await client.query("UPDATE memory_dialogue_turns SET requested_at=now()-interval '30 minutes' WHERE turn_id='backlog-999'")
   expect((await report()).processing_accountability.recent).toMatchObject({turns:1000,input_gap:1,counts_capped:true})
  })
 },45000)
 test('projected recent sentinel depends only on the number of recent inputs',async()=>{
  await pool.query("UPDATE memory_curation_policies SET updated_at=now()-interval '1 day'")
  await turns(1002)
  await pool.query("UPDATE source_turns SET updated_at=now()-interval '2 hours'")
  const outcomes=async()=>summarizeLifecycleHealth(await loadLifecycleHealth(pool,'enabled'),'enabled').processing_accountability
  expect(await outcomes()).toMatchObject({policy_window:{turns:1000,counts_capped:true},recent:{turns:0,counts_capped:false}})
  await pool.query("UPDATE source_turns SET updated_at=now() WHERE turn_id<='turn-001000'")
  expect((await outcomes()).recent).toMatchObject({turns:1000,counts_capped:false})
  await pool.query("UPDATE source_turns SET updated_at=now() WHERE turn_id='turn-001001'")
  expect((await outcomes()).recent).toMatchObject({turns:1000,counts_capped:true})
 },45000)
 test('pre-policy historical and running turns do not create coverage alarms',async()=>{
  await turns(3)
  await pool.query("UPDATE source_turns SET updated_at=NOW()-interval '1 day' WHERE turn_id='turn-000001'")
  await pool.query("UPDATE source_turns SET state='running',terminal_at=NULL WHERE turn_id='turn-000002'")
  await pool.query("UPDATE source_turns SET state='interrupt_requested',terminal_at=NULL WHERE turn_id='turn-000003'")
  const result=summarizeLifecycleHealth(await loadLifecycleHealth(pool,'enabled'),'enabled')
  expect(result.coverage).toMatchObject({turns:0,missing_receipt_turns:0,status:'idle',observation_window_basis:'per_installation_policy_updated_at'})
  expect(result.coverage.observation_window_start).toEqual(expect.any(String))
  expect(result.execution.status).toBe('idle')
 })
 test('reports an isolated failure separately and alerts on repeated independent failures',async()=>{
  await pool.query(`INSERT INTO memory_task_bundles(installation_id,bundle_id,session_id,task_key,source_digest,watermark,revision,state,updated_at,next_evaluate_at) VALUES($1,$1,'session','source:turn-000001',decode(repeat('aa',32),'hex'),1,2,'blocked',NOW()-interval '2 hours',NOW()-interval '1 hour')`,[id])
  await pool.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,policy_revision,policy_hash,model_config_hash,mode,state) VALUES($1,$1,1,decode(repeat('aa',32),'hex'),1,repeat('a',64),repeat('b',64),'enabled','failed')`,[id])
  let rows=await loadLifecycleHealth(pool,'enabled')
  expect(rows[0]).toMatchObject({consolidation_failed:0,consolidation_stalled:1})
  await pool.query(`INSERT INTO memory_curation_runs(installation_id,bundle_id,bundle_revision,source_digest,policy_revision,policy_hash,model_config_hash,mode,state) VALUES($1,$1,2,decode(repeat('aa',32),'hex'),1,repeat('a',64),repeat('b',64),'enabled','failed')`,[id])
  rows=await loadLifecycleHealth(pool,'enabled')
  expect(summarizeLifecycleHealth(rows,'enabled').execution.status).toBe('healthy')
  expect(rows[0].curation_progress).toMatchObject({inputs:1,failed:1})
  await pool.query(`INSERT INTO memory_task_bundles(installation_id,session_id,task_key,source_digest,watermark,state)
   SELECT $1,'session','source:more-'||n,decode(repeat('bb',32),'hex'),1,'failed' FROM generate_series(1,2)n`,[id])
  const systemic=await loadLifecycleHealth(pool,'enabled')
  expect(summarizeLifecycleHealth(systemic,'enabled').execution.status).toBe('degraded')
  expect(systemic[0].curation_progress).toMatchObject({inputs:3,failed:3})
  expect(rows[0].consolidation_failed).toBe(1)
  expect(summarizeLifecycleHealth(rows,'off').execution.status).toBe('disabled')
 })
 test('accounts for terminal shadow observation without asserting trusted completion',async()=>{
  await turns(1);await completedProjection(1,'shadow');await receipt(1,'no_durable_conclusion',false,'0 seconds')
  const report=summarizeLifecycleHealth(await loadLifecycleHealth(pool,'shadow'),'shadow')
  expect(report.processing_accountability.policy_window).toMatchObject({turns:1,shadow_processed:1,
   trusted_complete:0,unfinished:0})
  expect(report.coverage.complete_turns).toBe(0)
 })
 test('metrics distinguish shadow coverage from execution and clear disabled alerts',async()=>{
  await turns(1);await completedProjection(1,'shadow');await receipt(1,'provenance_unknown',false,'0 seconds')
  const metrics=createMemoryMetrics()
  await updateBusinessHealthGauges(pool,metrics,true,'shadow')
  let text=await metrics.registry.metrics()
  expect(text).toContain('pocketctl_memory_lifecycle_alerts{reason="source_provenance_unknown"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_execution{state="healthy"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_coverage{kind="provenance_unknown_turns"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_coverage{kind="input_unknown_turns"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_modes{stage="curation",mode="shadow"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_turn_outcomes{cohort="recent",kind="provenance_unknown"} 1')
  await updateBusinessHealthGauges(pool,metrics,true,'off')
  text=await metrics.registry.metrics()
  expect(text).toContain('pocketctl_memory_lifecycle_alerts{reason="source_provenance_unknown"} 0')
  expect(text).toContain('pocketctl_memory_lifecycle_execution{state="disabled"} 1')
  expect(text).toContain('pocketctl_memory_lifecycle_turn_outcomes{cohort="recent",kind="provenance_unknown"} 0')
  expect(text).not.toContain(id)
 })
 test('indexed metadata access avoids sorting terminal-turn and latest receipt histories',async()=>{
  await turns(1);await receipt(1,'provenance_unknown',false,'1 hour')
  const client=await pool.connect()
  try{
   await client.query('BEGIN READ ONLY')
   await client.query('SET LOCAL enable_seqscan=off')
   await client.query('SET LOCAL enable_bitmapscan=off')
   const turnsPlan=(await client.query(`EXPLAIN(FORMAT JSON) SELECT turn_id,session_id FROM source_turns
    WHERE installation_id=$1 AND state IN('completed','interrupted','failed','abandoned')
     AND updated_at>NOW()-interval '1 hour' ORDER BY updated_at DESC,turn_id LIMIT 1001`,[id])).rows[0]['QUERY PLAN']
   const receiptPlan=(await client.query(`EXPLAIN(FORMAT JSON) SELECT disposition,complete FROM memory_source_processing_receipts
    WHERE installation_id=$1 AND turn_id='turn-000001' AND session_id='session'
    ORDER BY created_at DESC,source_digest,policy_version LIMIT 1`,[id])).rows[0]['QUERY PLAN']
   expect(JSON.stringify(turnsPlan)).toContain('memory_source_turns_lifecycle_health')
   expect(JSON.stringify(receiptPlan)).toContain('memory_processing_receipt_latest')
   expect(JSON.stringify(turnsPlan)).not.toContain('"Node Type":"Sort"')
   expect(JSON.stringify(receiptPlan)).not.toContain('"Node Type":"Sort"')
  }finally{await client.query('ROLLBACK');client.release()}
 })
 test('settlement probes use all three lifecycle indexes on PostgreSQL',async()=>{
  await completedProjection(1,'enabled')
  const c=await pool.connect()
  try{
   await c.query('BEGIN READ ONLY')
   await c.query('SET LOCAL enable_seqscan=off; SET LOCAL enable_bitmapscan=off; SET LOCAL enable_hashjoin=off; SET LOCAL enable_mergejoin=off')
   const result=await c.query(`EXPLAIN(ANALYZE, FORMAT JSON) SELECT ${allLifecycleCandidatesSettled('b')}
    FROM memory_task_bundles b WHERE b.installation_id=$1 AND b.bundle_id=$1`,[id])
   const plan=JSON.stringify(result.rows[0]['QUERY PLAN'])
   for(const index of ['memory_children_by_parent_revision','memory_candidates_by_bundle_revision','memory_decisions_by_candidate_run'])
    expect(plan).toContain(index)
  }finally{await c.query('ROLLBACK');c.release()}
 })
 test('metadata sample caps without reading source bodies or claiming full coverage',async()=>{
  await turns(1002)
  const result=summarizeLifecycleHealth(await loadLifecycleHealth(pool,'enabled'),'enabled')
  expect(result.coverage).toMatchObject({turns:1000,missing_receipt_turns:1000,counts_capped:true,status:'limited'})
 })
})

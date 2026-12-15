import pg from 'pg'
import {afterAll,beforeAll,describe,expect,test} from 'vitest'
import {initDB} from '../db.js'
import {assertNativeInputStartSchema,installNativeInputStart} from '../shared-source/input-start.js'
import {installRetiredEventBits} from '../shared-source/retired-event-bits.js'
import {compactRetiredPublications,inspectRetiredPublications} from '../ops/compact-retired-publications.js'

const url=process.env.INPUT_START_RELAY_TEST_DATABASE_URL
const adminUrl=process.env.INPUT_START_FIXTURE_ADMIN_DATABASE_URL
const suite=url&&adminUrl?describe:describe.skip
const ids=['1','7','8','8191','8192','8193','9223372036854775807']
suite('native retirement restricted PG compactor',()=>{
 let pool:pg.Pool,admin:pg.Pool,worker:pg.Pool
 const checksum=async()=> (await pool.query(`
   SELECT array_agg(k ORDER BY k::bigint) AS keys FROM (
     SELECT source_key k FROM public.native_source_publications WHERE source_kind='relay_event' AND retired AND public.native_retirement_id(source_key) IS NOT NULL
     UNION ALL SELECT (segment_id*8192+bit)::text FROM public.native_relay_retired_bits CROSS JOIN generate_series(0,8191) bit WHERE get_bit(bits,bit)=1
   ) u`)).rows[0].keys as string[]
 async function state(enabled:boolean){
  await pool.query('SELECT public.native_retirement_enable(generation,$1) FROM public.native_retirement_state',[enabled])
 }
 beforeAll(async()=>{
  const u=new URL(url!),a=new URL(adminUrl!)
  if(u.search||u.hash||u.pathname!=='/shared_input_start_relay_test'||u.username!=='shared_input_start_relay_test'||!['127.0.0.1','localhost','host.docker.internal'].includes(u.hostname)
    ||a.host!==u.host||a.pathname!==u.pathname||a.search||a.hash||a.username!=='postgres')throw Error('dedicated_input_start_fixture_required')
  pool=new pg.Pool({connectionString:url,statement_timeout:15000,lock_timeout:1000})
  admin=new pg.Pool({connectionString:adminUrl})
  expect((await pool.query('SELECT current_database()=current_user AND NOT rolsuper AS ok FROM pg_roles WHERE rolname=current_user')).rows).toEqual([{ok:true}])
  await admin.query(`DO $$ BEGIN
    IF to_regrole('pocketctl_retirement_definer') IS NULL THEN CREATE ROLE pocketctl_retirement_definer NOLOGIN; END IF;
    IF to_regrole('pocketctl_retirement_worker') IS NULL THEN CREATE ROLE pocketctl_retirement_worker NOLOGIN; END IF;
  END $$;
  REVOKE pg_read_all_stats FROM shared_input_start_relay_test;
  GRANT pocketctl_retirement_definer TO shared_input_start_relay_test;
  DROP SCHEMA IF EXISTS memory CASCADE;DROP SCHEMA IF EXISTS shared CASCADE;
  DROP SCHEMA public CASCADE;CREATE SCHEMA public AUTHORIZATION shared_input_start_relay_test`)
  worker=new pg.Pool({connectionString:adminUrl,options:'-c role=pocketctl_retirement_worker',max:2})
  expect((await worker.query('SELECT current_user AS role')).rows[0].role).toBe('pocketctl_retirement_worker')
  await initDB(pool)
  await pool.query(`INSERT INTO public.native_source_publications(source_kind,source_key,retired)
    SELECT 'relay_event',k,true FROM unnest($1::text[]) k`,[[...ids,'-1','0','01','9223372036854775808']])
  await pool.query(`INSERT INTO public.native_source_publications(source_kind,source_key,owner_key,source_session_id,publication_xid,publication_order)
    VALUES ('team_collaboration','7','t','s',1,2),('team_delivery','7','[1,2]','s',1,3),('relay_event','9','u','s',1,4)`)
  await installRetiredEventBits(pool)
  await installRetiredEventBits(pool)
  await installNativeInputStart(pool)
  await assertNativeInputStartSchema(pool)
  await expect(state(true)).rejects.toThrow('native_retirement_contract_required')
  const {applyMemorySchema}=await import(new URL('../../../memory/src/schema.ts',import.meta.url).href)
  const {applySharedSourceContract}=await import(new URL('../../../memory/src/migrations/shared-db/contract.ts',import.meta.url).href)
  await applyMemorySchema(pool,{namespace:'memory'})
  await applySharedSourceContract(pool)
 },90000)
 afterAll(async()=>{await worker?.end();await pool?.end();await admin?.end()})
 test('dual-read only, preview does not advance history and worker cannot write tables',async()=>{
  await expect(compactRetiredPublications(worker,128)).rejects.toThrow('native_retirement_not_enabled')
  await expect(worker.query('DELETE FROM public.native_source_publications')).rejects.toMatchObject({code:'42501'})
  await expect(worker.query('UPDATE public.native_retirement_state SET phase=\'enabled\'')).rejects.toMatchObject({code:'42501'})
  const c=await worker.connect()
  try{
   await c.query('BEGIN READ ONLY')
   expect(await inspectRetiredPublications(c,128)).toMatchObject({removed:0,invalid:4,phase:'dual_read'})
  }finally{await c.query('ROLLBACK');c.release()}
  expect(await checksum()).toEqual(ids)
  await expect(state(true)).rejects.toThrow('native_retirement_fence_required')
  const other=await admin.connect()
  try{
    await other.query('BEGIN; SELECT 1')
    await state(false)
    await expect(state(true)).rejects.toThrow('native_retirement_visibility_required')
    await admin.query('GRANT pg_read_all_stats TO shared_input_start_relay_test')
    await expect(state(true)).rejects.toThrow('native_retirement_drain_required')
  }finally{await other.query('ROLLBACK');other.release()}
  await state(true)
 })
 test.each([['before bits','BEFORE INSERT','native_relay_retired_bits'],['after bits','AFTER INSERT','native_relay_retired_directory'],
    ['after delete','AFTER DELETE','native_source_publications']])('rollback after backend termination %s',async(_,timing,table)=>{
   await admin.query(`CREATE FUNCTION public.test_abort_batch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ BEGIN
      PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(1); RETURN NULL; END $$;
     CREATE TRIGGER abort_retirement ${timing} ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.test_abort_batch()`)
   try{await expect(compactRetiredPublications(worker,128)).rejects.toMatchObject({code:'57P01'})}
   finally{await admin.query('DROP FUNCTION public.test_abort_batch() CASCADE')}
   expect(await checksum()).toEqual(ids)
   expect((await pool.query('SELECT FROM native_relay_retired_bits')).rowCount).toBe(0)
 })
 test('before commit connection loss and committed result discarded',async()=>{
   const c=await worker.connect()
   await c.query('BEGIN')
   expect((await compactRetiredPublications(c,128)).removed).toBe(4)
   c.release(true)
   expect(await checksum()).toEqual(ids)
   await compactRetiredPublications(worker,128)
   expect(await checksum()).toEqual(ids)
 })
 test('all offsets, invalid keys, distinct Team keys and first proofs survive retries',async()=>{
   for(let n=0;n<8;n++)if((await compactRetiredPublications(worker,128)).done)break
   expect(await checksum()).toEqual(ids)
   expect((await pool.query('SELECT sum(set_count)::int n FROM native_relay_retired_bits')).rows[0].n).toBe(ids.length)
   expect((await pool.query('SELECT public.native_relay_bit_retired(k) AS denied FROM unnest($1::text[]) k',[ids])).rows.every(r=>r.denied)).toBe(true)
   expect((await pool.query("SELECT count(*)::int n FROM native_source_publications WHERE retired")).rows[0].n).toBe(4)
   expect((await pool.query("SELECT publication_order FROM native_source_publications WHERE NOT retired ORDER BY publication_order")).rows.map(r=>r.publication_order)).toEqual(['2','3','4'])
   expect((await pool.query("INSERT INTO native_source_publications(source_kind,source_key,retired) SELECT 'relay_event','7',true FROM generate_series(1,1000)")).rowCount).toBe(0)
   await expect(pool.query('TRUNCATE native_relay_retired_bits')).rejects.toThrow('native_retirement_storage_immutable')
   await expect(pool.query('DELETE FROM native_relay_retired_directory')).rejects.toThrow('native_retirement_storage_immutable')
   await expect(pool.query('UPDATE native_relay_retired_bits SET bits=decode(repeat(\'00\',1024),\'hex\')')).rejects.toThrow('native_retirement_storage_immutable')
   await state(false)
   await expect(compactRetiredPublications(worker,128)).rejects.toThrow('native_retirement_not_enabled')
   await state(true)
 })
 test.each(['READ COMMITTED','REPEATABLE READ','SERIALIZABLE'])('%s cannot publish while a deleted unique key is in flight',async mode=>{
  const key=String(10+128*['READ COMMITTED','REPEATABLE READ','SERIALIZABLE'].indexOf(mode))
  await pool.query("INSERT INTO native_source_publications(source_kind,source_key,retired) VALUES('relay_event',$1,true)",[key])
  const writer=await pool.connect(),compactor=await worker.connect()
  try{
   await writer.query('BEGIN ISOLATION LEVEL '+mode)
   const pid=(await writer.query("SELECT pg_backend_pid() AS pid, public.native_relay_bit_retired($1) AS denied",[key])).rows[0]
   expect(pid.denied).toBe(false)
   await compactor.query('BEGIN')
   expect((await compactRetiredPublications(compactor,128)).removed).toBe(1)
   const write=writer.query("INSERT INTO native_source_publications(source_kind,source_key,owner_key,source_session_id) VALUES('relay_event',$1,'x','replay')",[key])
    .then(r=>String(r.rowCount),e=>e.code)
   let blocked=false
   for(let n=0;n<50&&!blocked;n++){
    blocked=(await pool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',[pid.pid])).rows[0].blocked
   }
   expect(blocked).toBe(true)
   expect((await pool.query("SELECT retired FROM native_source_publications WHERE source_kind='relay_event' AND source_key=$1",[key])).rows[0]?.retired).toBe(true)
   await compactor.query('COMMIT')
   expect(await write).toBe('40001')
   await writer.query('ROLLBACK')
   expect((await pool.query("INSERT INTO native_source_publications(source_kind,source_key,owner_key,source_session_id) VALUES('relay_event',$1,'x','replay')",[key])).rowCount).toBe(0)
   expect((await pool.query("SELECT public.native_relay_bit_retired($1) denied",[key])).rows[0].denied).toBe(true)
  }finally{await compactor.query('ROLLBACK');await writer.query('ROLLBACK');writer.release();compactor.release()}
 })
 test('forced RLS and unexpected execute grants cannot reopen a retired ID',async()=>{
  const c=await pool.connect()
  try{
   await c.query('BEGIN; GRANT EXECUTE ON FUNCTION public.native_retirement_enable(uuid,boolean) TO pocketctl_retirement_worker')
   expect((await c.query('SELECT native_retirement_ready() AS ok')).rows[0].ok).toBe(false)
   await c.query('ROLLBACK; BEGIN')
   for(const table of ['native_relay_retired_bits','native_relay_retired_directory'])
    await c.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
   expect((await c.query('SELECT native_retirement_ready() AS ok')).rows[0].ok).toBe(false)
   await expect(c.query("SELECT native_relay_bit_retired('7')")).rejects.toMatchObject({code:'42501'})
  }finally{await c.query('ROLLBACK');c.release()}
 })
 test('later segments progress while the first segment keeps receiving retirements',async()=>{
  const c=await worker.connect()
  try{
   await c.query('BEGIN')
   await pool.query("INSERT INTO native_source_publications(source_kind,source_key,retired) VALUES ('relay_event','32770',true)")
   await compactRetiredPublications(c,128)
   expect((await c.query("SELECT native_retirement_batch(128,true) AS page")).rows[0].page.scanned).toBe(128)
   await c.query('COMMIT')
   expect((await pool.query("SELECT native_relay_bit_retired('32770') AS denied")).rows[0].denied).toBe(true)
   const pos=async()=>(await pool.query('SELECT scan_offset FROM native_retirement_dirty WHERE segment_id=0')).rows[0].scan_offset
   const before=await pos()
   await pool.query("INSERT INTO native_source_publications(source_kind,source_key,retired) VALUES ('relay_event','31',true)")
   expect(await pos()).toBe(before)
   // With two dirty segments every second visit returns to this segment.
   for(let i=0;i<2;i++)await compactRetiredPublications(worker,128)
   expect(await pos()).toBeGreaterThan(before)
  }finally{await c.query('ROLLBACK');c.release()}
 })
 test('directory drift fails closed, including admission and dry run',async()=>{
  const c=await pool.connect()
  try{
   await c.query('BEGIN; ALTER TABLE public.native_relay_retired_bits DISABLE TRIGGER native_retirement_monotone; DELETE FROM public.native_relay_retired_bits WHERE segment_id=0; ALTER TABLE public.native_relay_retired_bits ENABLE TRIGGER native_retirement_monotone')
   await expect(c.query("SELECT public.native_relay_bit_retired('7')")).rejects.toThrow('native_retirement_segment_corrupt')
  }finally{await c.query('ROLLBACK');c.release()}
 })
})

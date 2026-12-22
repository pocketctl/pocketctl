import {randomUUID} from 'node:crypto'
import Fastify from 'fastify'
import pg from 'pg'
import {afterAll,beforeAll,expect,it,vi} from 'vitest'
import {initDB} from '../db.js'
import {installMaintenance} from '../ops/storage-maintenance-schema.js'
import {runMaintenance} from '../ops/storage-maintenance.js'
import {dailyDigest} from '../usage-analytics/daily-query.js'
import {installDailySchema} from '../usage-analytics/daily-schema.js'
import {dueDays,pickContinuousDaily,reconcileDaily} from '../usage-analytics/daily-reconcile.js'
import {publishDaily} from '../usage-analytics/daily-writer.js'
import {publishReports,reportSweep} from '../usage-analytics/reports.js'
import {personalUsageQuery,replyPersonalUsage} from '../usage-analytics/routes.js'
import {registry} from '../metrics.js'

const enabled=process.env.RUN_POSTGRES_INTEGRATION==='1'
const test=it.skipIf(!enabled)
const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:2})
const gen='avail-'+randomUUID()
const host=gen+'-a', other=gen+'-b'
const today=new Date().toISOString().slice(0,10)
const now=new Date(today+'T12:00:00Z')
const day=new Date(+now-86400000).toISOString().slice(0,10)
const owners:number[]=[]
const owner=()=>owners[0]
const request=(daemon='all',q:Record<string,string>={})=>personalUsageQuery(pool,owner(),{daemon,range:'30d',...q},'dashboard')
const tick=()=>({generation:gen,readyAt:1,sampledAt:Date.now()-100,cpu:10,pool:20,oldest:0,oldestLimit:10,p95:1,p95Limit:10,wal:1,walLimit:10,free:100,freeFloor:10})
const due=()=>pool.query(`UPDATE storage_maintenance_control SET paused=false,generation=$1,healthy_since=now()-interval '10 minutes',
 last_sample=now(),usage_next_run_at='-infinity',next_run_at='-infinity'`,[gen])
beforeAll(async()=>{
 if(!enabled)return
 const url=new URL(process.env.TEST_DATABASE_URL!)
 if(url.hostname!=='127.0.0.1'||url.pathname!=='/pocketctl_personal_usage_test')throw Error('isolated database only')
 await initDB(pool)
 await installDailySchema(pool)
 await installMaintenance(pool)
 for(let i=0;i<3;i++){
  const {rows:[{id}]}=await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'test') RETURNING id",[gen+i+'@example.test'])
  owners.push(id)
  await pool.query("INSERT INTO usage_history_owners(owner_user_id) VALUES($1)",[id])
  await pool.query("INSERT INTO usage_daily_enrollments(owner_user_id) VALUES($1)",[id])
 }
 vi.stubEnv('PERSONAL_USAGE_ENABLED','true')
 vi.stubEnv('PERSONAL_USAGE_HISTORY_READ','true')
 vi.stubEnv('PERSONAL_USAGE_HISTORY_READ_OWNERS',owners.join(','))
 vi.stubEnv('PERSONAL_USAGE_DAILY_READ_OWNERS',owners.join(','))
 vi.stubEnv('PERSONAL_USAGE_REPORT_READ','true')
 vi.stubEnv('PERSONAL_USAGE_SNAPSHOT_SECRET','usage-availability-snapshot-test-only')
 vi.stubEnv('USAGE_DAILY_KEY','usage-availability-daily-test-only')
 for(const [name,n] of [[host,20],[other,35]] as const){
  await pool.query('INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,$1)',[name,owner()])
  await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,
    agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,request_id,quality)
    VALUES($1,$2,$2,$2,$2,'test','model',$3,now(),'source',$4,0,0,0,$4,$2,'normalized')`,[owner(),name,day+'T01:00:00Z',n])
 }
},60000)

afterAll(async()=>{
 vi.useRealTimers()
 vi.unstubAllEnvs()
 if(owners.length){
  await pool.query("DELETE FROM maintenance_job_progress WHERE generation=$1",[gen])
  await pool.query("UPDATE storage_maintenance_control SET paused=true,healthy_since=NULL,usage_next_run_at='-infinity' WHERE generation=$1",[gen])
  await pool.query("DELETE FROM users WHERE id=ANY($1::int[])",[owners])
 }
 await pool.end()
})

test('one incomplete host cannot contaminate the aggregate or stall verified host reports',async()=>{
 vi.useFakeTimers({toFake:['Date']})
 vi.setSystemTime(now)
 const db=await pool.connect()
 try{
  await db.query('BEGIN')
  await publishDaily(db,{owner_user_id:owner(),daemon_id:host,day})
  await db.query('COMMIT')
 }finally{db.release()}
 expect(await publishReports(pool,owner(),now)).toBe(false)
 expect((await request(host)).analysis.total).toBe('20')
 await expect(request()).rejects.toThrow('usage_report_preparing')
 await expect(request(other)).rejects.toThrow('usage_report_preparing')
 const app=Fastify()
 app.get('/api/tokens/dashboard',(req,reply)=>replyPersonalUsage(req,reply,pool,owner(),'dashboard'))
 try{
  const r=await app.inject('/api/tokens/dashboard')
  expect(r.statusCode).toBe(503)
  expect(r.json()).toEqual({error:'usage_report_preparing'})
  expect(r.headers['x-pocketctl-usage-state']).toBe('preparing')
  const timeout=Fastify()
  const error=Object.assign(new Error('fixture'),{code:'57014'})
  const broken={connect:async()=>({query:async()=>{throw error},release(){}})} as unknown as pg.Pool
  timeout.get('/',(req,reply)=>replyPersonalUsage(req,reply,broken,owner(),'dashboard'))
  const response=await timeout.inject('/')
  expect(response.json()).toEqual({error:'usage_query_timeout'})
  expect(response.headers['x-pocketctl-usage-state']).toBeUndefined()
  await timeout.close()
 }finally{await app.close()}
 expect(await registry.metrics()).not.toContain('pocketctl_usage_report_sweep_timestamp_seconds')
 const sweep=reportSweep(pool)
 for(let i=0;i<3;i++){
  for(let n=0;n<4;n++)await sweep()
  vi.setSystemTime(Date.now()+61000)
 }
 const stats=await registry.metrics()
 expect(stats).toContain('pocketctl_usage_report_pending_versions 1')
 expect(stats).toContain('pocketctl_usage_report_consecutive_failures 3')
 expect(stats).not.toContain(host)
 const client=await pool.connect()
 try{
  await client.query('BEGIN')
  await publishDaily(client,{owner_user_id:owner(),daemon_id:other,day})
  await client.query('COMMIT')
 }finally{client.release()}
 for(let n=0;n<4;n++)await sweep()
 expect(await registry.metrics()).toContain('pocketctl_usage_report_consecutive_failures 0')
 expect((await request()).analysis.total).toBe('55')
 vi.setSystemTime(+now+6*3600000)
 const old=await request()
 expect(old.meta.report_state).toBe('updating')
 const details=await personalUsageQuery(pool,owner(),{range:'30d',snapshot_token:old.meta.snapshot_token},'sessions')
 expect(details.meta.as_of).toBe(now.toISOString())
 await pool.query('UPDATE usage_token_projection SET total=total+1 WHERE owner_user_id=$1 AND daemon_id=$2',[owner(),other])
 await expect(request()).rejects.toThrow('usage_report_preparing')
 await expect(request('all',{snapshot_token:old.meta.snapshot_token})).rejects.toThrow('snapshot_changed')
 expect((await request(host)).analysis.total).toBe('20')
 vi.useRealTimers()
})

test('fresh requests stop at UTC midnight while an unexpired signed request stays pinned',async()=>{
 vi.useFakeTimers({toFake:['Date']})
 const midnight=Date.parse(today+'T00:00:00Z')+86400000
 const actor=owners[1]
 const read=(q:Record<string,string>={})=>personalUsageQuery(pool,actor,{daemon:'all',range:'30d',...q},'dashboard')
 try{
  vi.setSystemTime(midnight-1000)
  expect(await publishReports(pool,actor)).toBe(true)
  const old=await read()
  vi.setSystemTime(midnight)
  await expect(read()).rejects.toThrow('usage_report_preparing')
  const pinned=await read({snapshot_token:old.meta.snapshot_token})
  expect(pinned.meta.as_of).toBe(old.meta.as_of)
  expect(pinned.meta.report_state).toBe('updating')
 }finally{vi.useRealTimers()}
})

test('partial-day cleanup keeps the snapshot grace period and closed days',async()=>{
 const db=await pool.connect()
 const actor=owners[1]
 try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  const {rows:[{cutoff}]}=await db.query("SELECT date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS cutoff")
  await db.query(`WITH samples(daemon_id,through) AS (VALUES
     ('expired',date_trunc('minute',now())-interval '8 hours 30 minutes'+interval '1 second'),
     ('pinned',date_trunc('minute',now())-interval '7 hours 30 minutes'+interval '1 second'),
     ('closed',$2::timestamptz-interval '24 hours')
   ), days AS (
    INSERT INTO usage_history_days(owner_user_id,daemon_id,day)
    SELECT $1,daemon_id,((through-interval '1 microsecond') AT TIME ZONE 'UTC')::date FROM samples
    RETURNING owner_user_id,daemon_id,day,revision
   )
   INSERT INTO usage_daily_versions(owner_user_id,daemon_id,day,through,mark,key_version)
   SELECT owner_user_id,daemon_id,day,through,revision,$3 FROM days JOIN samples USING(daemon_id)`,[actor,cutoff,dailyDigest('key-version')])
  const job={job_kind:'usage' as const,scope_key:String(actor),generation:gen,page_size:128,cursor:{days:1},cutoff,attempts:0}
  expect((await reconcileDaily(db,job)).phase).toBe('pruning')
  expect((await reconcileDaily(db,job)).phase).toBe('current')
  const retained=await db.query('SELECT daemon_id FROM usage_daily_versions WHERE owner_user_id=$1 ORDER BY daemon_id',[actor])
  expect(retained.rows.map(r=>r.daemon_id)).toEqual(['closed','pinned'])
 }finally{await db.query('ROLLBACK');db.release()}
})

test('continuous claims rank real gaps, bound work and recheck idle owners and retry gates',async()=>{
 vi.useRealTimers()
 await pool.query(`INSERT INTO maintenance_job_progress(job_kind,scope_key,generation,status,cursor,next_run_at)
   SELECT 'usage',id::text,$1,'ready','{"continuous":true,"days":365}',now()-interval '10 seconds'
   FROM unnest($2::int[]) id`,[gen,owners])
 await pool.query(`INSERT INTO usage_history_days(owner_user_id,daemon_id,day)
   SELECT $1,'hot-'||n,$2::date FROM generate_series(1,6)n`,[owners[2],day])
 const run=()=>runMaintenance(pool,tick(),reconcileDaily,'usage',gen,pickContinuousDaily)
 const get=async(id:number)=>(await pool.query('SELECT *,extract(epoch from next_run_at-now()) AS delay FROM maintenance_job_progress WHERE generation=$1 AND scope_key=$2',[gen,id])).rows[0]
 await due()
 expect(await run()).toBe('advanced')
 const first=await get(owners[2])
 expect(Number(first.verified_count)).toBeGreaterThan(0)
 expect(Number(first.verified_count)).toBeLessThanOrEqual(4)
 expect(first.phase).toBe('publishing')
 expect(await run()).toBe('cooldown')
 await due()
 await pool.query("UPDATE maintenance_job_progress SET next_run_at=now()-interval '3 minutes' WHERE generation=$1 AND scope_key=$2",[gen,owners[1]])
 expect(await run()).toBe('advanced')
 const idle=await get(owners[1])
 expect(idle.phase).toBe('current')
 expect(Number(idle.delay)).toBeLessThanOrEqual(60)
 await pool.query("UPDATE maintenance_job_progress SET attempts=1,next_run_at=now() WHERE generation=$1 AND scope_key=$2",[gen,owners[2]])
 await due()
 expect(await run()).toBe('advanced')
 expect(Number((await get(owners[2])).verified_count)).toBe(Number(first.verified_count)+1)
 const client=await pool.connect()
 try{
  const {rows:[{cutoff}]}=await client.query("SELECT date_trunc('hour',now()) AS cutoff")
  expect(await dueDays(client,owners[2],cutoff,365,10)).toHaveLength(5-Number(first.verified_count))
 }finally{client.release()}
})

test('prioritizes four gaps over twelve idle accounts across 7956 host days',async()=>{
 const db=await pool.connect()
 const generation='scale-'+gen
 try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  const {rows}=await db.query(`INSERT INTO users(email,password_hash)
    SELECT $1::text||n||'@example.test','fixture' FROM generate_series(1,13) n RETURNING id`,[generation])
  const ids=rows.map(r=>r.id)
  const hot=ids[12]
  await db.query('INSERT INTO usage_history_owners(owner_user_id) SELECT unnest($1::int[])',[ids])
  await db.query(`INSERT INTO usage_history_days(owner_user_id,daemon_id,day)
    SELECT id,'host-'||h,(now() AT TIME ZONE 'UTC')::date-d
    FROM unnest($1::int[]) WITH ORDINALITY u(id,i)
    CROSS JOIN LATERAL generate_series(1,CASE WHEN i=13 THEN 9 WHEN i<=6 THEN 2 ELSE 1 END) h
    CROSS JOIN LATERAL generate_series(1,CASE WHEN i=13 THEN 282 ELSE 301 END) d`,[ids])
  const v=await db.query(`INSERT INTO usage_daily_versions(owner_user_id,daemon_id,day,through,mark,key_version)
    SELECT owner_user_id,daemon_id,day,(day+1)::timestamp AT TIME ZONE 'UTC',
      revision+CASE WHEN owner_user_id=$2 AND daemon_id='host-4' AND day=(now() AT TIME ZONE 'UTC')::date-1 THEN 1 ELSE 0 END,$3
    FROM usage_history_days WHERE owner_user_id=ANY($1::int[])
      AND NOT(owner_user_id=$2 AND daemon_id IN ('host-1','host-2','host-3') AND day=(now() AT TIME ZONE 'UTC')::date-1)`,
    [ids,hot,dailyDigest('key-version')])
  expect(v.rowCount).toBe(7953)
  await db.query(`INSERT INTO maintenance_job_progress(job_kind,scope_key,generation,status,cursor,next_run_at)
    SELECT 'usage',id::text,$2,'ready','{"days":365,"continuous":true}',
      now()-CASE WHEN id=$3 THEN interval '1 second' ELSE interval '45 seconds' END
    FROM unnest($1::int[]) id`,[ids,generation,hot])
  const started=performance.now()
  const selected=await pickContinuousDaily(db,generation)
  const rankMs=performance.now()-started
  expect(selected?.scope_key).toBe(String(hot))
  const result=await reconcileDaily(db,selected!)
  expect(result.count).toBeGreaterThan(0)
  expect(result.count).toBeLessThanOrEqual(4)
  const {rows:[{cutoff}]}=await db.query("SELECT date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS cutoff")
  expect(await dueDays(db,hot,cutoff,365,8)).toHaveLength(4-result.count)
  console.info('synthetic usage repair',{owners:13,days:7956,rankMs:Math.round(rankMs),repaired:result.count})
 }finally{
  await db.query('ROLLBACK')
  db.release()
 }
},30000)

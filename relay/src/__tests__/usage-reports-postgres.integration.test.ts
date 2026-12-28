import {randomUUID} from 'node:crypto'
import {beforeAll,afterAll,it,vi,expect} from 'vitest'
import pg from 'pg'
import {initDB} from '../db.js'
import {buildRevisionBase,usageRevision} from '../usage-analytics/revision.js'
import {assertHistorySchema} from '../usage-analytics/history-schema.js'
import {publishReports,reportSweep} from '../usage-analytics/reports.js'
import {personalUsageQuery} from '../usage-analytics/routes.js'
import {resolvePersonalUsageScope} from '../usage-analytics/scope.js'
import {getPersonalDashboard} from '../usage-analytics/token-service.js'
import {rangeWindow,DAY} from '../usage-analytics/range.js'
import {refreshHistoryDay,historyRetrySeconds} from '../usage-analytics/history-worker.js'

const enabled=process.env.RUN_POSTGRES_INTEGRATION==='1'
const test=enabled?it:it.skip
const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:4})
const key=randomUUID()
const host='report-'+key
const second='alt-'+key
const session='session-'+key
const midnight=Date.parse(new Date().toISOString().slice(0,10)+'T00:00:00Z')
const yesterday=new Date(midnight-DAY).toISOString().slice(0,10)
const now=new Date(midnight+12*3600000)
const win=rangeWindow('all',now)
let owner:number
const day=()=>({owner_user_id:owner,daemon_id:host,day:yesterday})
const request=(q:Record<string,string>={})=>personalUsageQuery(pool,owner,{range:'30d',...q},'dashboard')
beforeAll(async()=>{
 if(!enabled)return
 if(!new URL(process.env.TEST_DATABASE_URL!).pathname.includes('personal_usage_test'))throw Error('isolated database required')
 await initDB(pool)
 vi.stubEnv('PERSONAL_USAGE_ENABLED','true')
 vi.stubEnv('PERSONAL_USAGE_HISTORY_READ','true')
 vi.stubEnv('PERSONAL_USAGE_REPORT_READ','true')
 vi.stubEnv('PERSONAL_USAGE_REPORT_WRITE','true')
 await assertHistorySchema(pool)
 await assertHistorySchema(pool,{write:true})
 vi.stubEnv('PERSONAL_USAGE_SNAPSHOT_SECRET','usage-reports-test-secret-at-least-32')
 owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id",[key+'@example.test'])).rows[0].id
 vi.stubEnv('PERSONAL_USAGE_HISTORY_READ_OWNERS',String(owner))
 await pool.query('INSERT INTO usage_history_owners(owner_user_id) VALUES($1)',[owner])
 await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES ($1,$2,'A'),($3,$2,'B')",[host,owner,second])
 await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type) VALUES($1,$2,$3,'test')",[session,host,owner])
 await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,request_id,quality)
    SELECT $1,$2,$3,i::text,i::text,'test','model'||i,$4::timestamptz-i*interval '1 day',now(),'source',9007199254740993,0,0,0,9007199254740993,'same','normalized'
    FROM generate_series(0,1) i`,[owner,host,session,new Date(midnight+1000)])
 vi.useFakeTimers({toFake:['Date']})
 vi.setSystemTime(now)
},60000)

afterAll(async()=>{
 vi.useRealTimers()
 vi.unstubAllEnvs()
 if(owner){
  await pool.query('DELETE FROM deleted_sessions WHERE session_id=$1',[session])
  await pool.query('DELETE FROM users WHERE id=$1',[owner])
 }
 await pool.end()
})

it('bounds retry delay and jitters repeated failures',()=>{
 expect(historyRetrySeconds(0,0)).toBe(60)
 expect(historyRetrySeconds(2,0.5)).toBe(270)
 expect(historyRetrySeconds(30,1)).toBe(3600)
})

test('compacts immutable and spanning intervals with exact sums and isolates uncommitted invalidations',async()=>{
 const scope=await resolvePersonalUsageScope(pool,owner,'all',win)
 const revision=(fast:boolean)=>usageRevision(pool,scope,win,true,fast)
 const insert=`INSERT INTO usage_scope_changes(owner_user_id,daemon_id,from_at,to_exclusive,revision,legacy_day)
  VALUES ($1,$2,$3::timestamptz-interval '5 hours',$3::timestamptz+interval '1 second',9007199254740997,false),
         ($1,$2,$3::timestamptz-interval '1 day',$3::timestamptz,51,true),
         ($1,$2,$3::timestamptz-interval '1 day',$3::timestamptz+interval '1 second',19,true)`
 await pool.query(insert,[owner,host,now])
 const before=await revision(false)
 expect(await buildRevisionBase(pool,owner)).toBe(true)
 expect(await revision(true)).toBe(before)
 const other=await resolvePersonalUsageScope(pool,owner,second,win)
 expect(await usageRevision(pool,other,win,true,true)).toBe('0')
 const writer=await pool.connect()
 try{
  await writer.query('BEGIN')
  await writer.query(insert,[owner,host,now])
  await pool.query(insert,[owner,second,now])
  expect(await buildRevisionBase(pool,owner)).toBe(true)
  const partial=await revision(true)
  await writer.query('COMMIT')
  expect(await revision(true)).not.toBe(partial)
  expect(await revision(true)).toBe(await revision(false))
  await buildRevisionBase(pool,owner)
  expect(await revision(true)).toBe(await revision(false))
  await pool.query("DELETE FROM usage_scope_changes WHERE owner_user_id=$1 AND daemon_id=$2 AND NOT hourly_marker",[owner,second])
  expect(await revision(true)).toBe(await revision(false))
  expect(await buildRevisionBase(pool,owner)).toBe(true)
  expect(await revision(true)).toBe(await revision(false))
 }finally{await writer.query('ROLLBACK');writer.release()}
})

test('publishes once, matches five ranges and single-host results, pins coverage, sessions and calls',async()=>{
 await expect(request({daemon:'foreign-host'})).rejects.toThrow('daemon_not_found')
 await expect(request()).rejects.toThrow('usage_report_preparing')
 expect(await publishReports(pool,owner,now)).toBe(false)
 expect(await refreshHistoryDay(pool,day())).toBe(true)
 expect(await publishReports(pool,owner,now)).toBe(true)
 expect(await publishReports(pool,owner,now)).toBe(false)
 for(const daemon of ['all',host,second]){
  const scope=await resolvePersonalUsageScope(pool,owner,daemon,win)
  for(const range of ['today','7d','14d','30d','all'] as const){
   const {meta,...data}=await request({daemon,range})
   expect(data).toEqual(await getPersonalDashboard(pool,scope,range,now,true))
   expect(meta.report_state).toBe('ready')
  }
 }
 const dashboard=await request()
 expect(dashboard.analysis.requests).toBe('1')
 expect(dashboard.analysis.total).toBe('18014398509481986')
 const snapshot_token=dashboard.meta.snapshot_token
 for(const endpoint of ['coverage','calls','sessions'] as const){
  const section=await personalUsageQuery(pool,owner,{range:'30d',snapshot_token},endpoint)
  expect(section.meta.as_of).toBe(dashboard.meta.as_of)
 }
 const combined=await personalUsageQuery(pool,owner,{range:'30d',include_dashboard:'1'},'sessions')
 expect(combined.dashboard.meta.snapshot_token).toBe(combined.meta.snapshot_token)
 expect(combined.dashboard.overview).toEqual(dashboard.overview)
})

test('allows bounded stale hours, rejects stale attribution, and never recomputes a dirty dashboard on read',async()=>{
 vi.setSystemTime(+now+3600000)
 const previous=await request()
 expect(previous.meta.report_state).toBe('updating')
 expect(previous.meta.as_of).toBe(now.toISOString())
 vi.setSystemTime(+now+6*3600000)
 const delayed=await request()
 expect(delayed.meta).toMatchObject({report_state:'updating',as_of:now.toISOString()})
 expect(delayed.analysis).toEqual(previous.analysis)
 vi.setSystemTime(+now+7*3600000)
 await expect(request()).rejects.toThrow('usage_report_preparing')
 vi.setSystemTime(now)
 const token=(await request()).meta.snapshot_token
 await pool.query('INSERT INTO deleted_sessions(session_id) VALUES($1)',[session])
 await expect(request({snapshot_token:token})).rejects.toThrow('snapshot_authorization_changed')
 await expect(request()).rejects.toThrow('usage_report_preparing')
 expect(await publishReports(pool,owner,now)).toBe(true)
 expect((await request()).unattributed_total).toBe(previous.analysis.total)
 const updated=await request()
 await pool.query('UPDATE usage_token_projection SET total=total+1 WHERE owner_user_id=$1 AND logical_usage_id=$2',[owner,'1'])
 await expect(request({snapshot_token:updated.meta.snapshot_token})).rejects.toThrow('snapshot_changed')
 await expect(request()).rejects.toThrow('usage_report_preparing')
 expect(await refreshHistoryDay(pool,day())).toBe(true)
 expect(await publishReports(pool,owner,now)).toBe(true)
 expect((await request()).analysis.total).toBe('18014398509481987')
})

test('background sweep publishes the new cutoff, keeps signed pagination and refuses stale UTC days',async()=>{
 const next=new Date(+now+3600000)
 vi.setSystemTime(+next-1000)
 const earlier=await request()
 vi.setSystemTime(next)
 const sweep=reportSweep(pool)
 await sweep()
 expect((await request()).meta.as_of).toBe(next.toISOString())
 expect((await request({snapshot_token:earlier.meta.snapshot_token})).meta.as_of).toBe(earlier.meta.as_of)
 const pinned=(await personalUsageQuery(pool,owner,{range:'30d'},'sessions')).meta
 expect(pinned.as_of).not.toBe(earlier.meta.as_of)
 await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,request_id,quality)
   VALUES ($1,$2,$3,'new','new','test','model',$4,now(),'source',1,0,0,0,1,'later','normalized')`,[owner,host,session,next])
 expect((await request({snapshot_token:pinned.snapshot_token})).meta.as_of).toBe(pinned.as_of)
 vi.setSystemTime(midnight+DAY)
 await expect(request()).rejects.toThrow('usage_report_preparing')
})

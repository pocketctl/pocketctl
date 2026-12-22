import {activateDailyRead} from './daily-query.js'
import {usageRevision} from './revision.js'
import {readReport} from './reports.js'
import { completedHour } from '../reporting-hour.js'
import type pg from 'pg'
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify'
import {UsageError} from './contracts.js'
import {assertPersonalQuery,resolvePersonalUsageScope} from './scope.js'
import {parseRange,rangeWindow} from './range.js'
import {readUsageAnalyticsSchemaCapabilities} from './schema.js'
import {issueSnapshot,readSnapshot} from './snapshot.js'
import {getPersonalDashboard} from './token-service.js'
import {getPersonalSessions} from './session-service.js'
import {readUsageCoverage} from './coverage.js'
import {getPersonalCalls} from './call-service.js'
import {installUsageTimingHooks,startUsageTiming,type UsageTiming} from './observability.js'

export type PersonalEndpoint='dashboard'|'sessions'|'session'|'calls'|'object'|'coverage'

const allowedQuery=['contract','daemon','range','snapshot_token','page','limit','q','category','kind','call_object_id','skill_object_id','include_dashboard']
function historyEnabled(actor: number) {
 if(process.env.PERSONAL_USAGE_HISTORY_READ!=='true')return false
 const owners=process.env.PERSONAL_USAGE_HISTORY_READ_OWNERS
 return owners===undefined||owners.split(',').some(value=>value.trim()===String(actor))
}

export async function personalUsageQuery(
 pool:pg.Pool, actor:number, q:Record<string,unknown>, endpoint:PersonalEndpoint, id?:string, timing?:UsageTiming,
){
 if(process.env.PERSONAL_USAGE_ENABLED!=='true')throw new UsageError('personal_usage_not_enabled',503)
 assertPersonalQuery(q)
 if(Object.keys(q).some(k=>!allowedQuery.includes(k)))throw new UsageError('invalid_query')
 const includeDashboard=q.include_dashboard==='1'
 if(q.include_dashboard!==undefined && (!includeDashboard || q.snapshot_token!==undefined ||
    (endpoint!=='sessions' && endpoint!=='calls')))throw new UsageError('invalid_query')
 if(q.contract!==undefined&&q.contract!=='personal-v1')throw new UsageError('unsupported_contract')
 const range=parseRange(q.range),daemon=q.daemon===undefined?'all':q.daemon
 if(typeof daemon!=='string'||daemon.length>64||!daemon)throw new UsageError('invalid_daemon')
 if(q.snapshot_token!==undefined&&typeof q.snapshot_token!=='string')throw new UsageError('invalid_query')
 const snapshot=typeof q.snapshot_token==='string'?readSnapshot(q.snapshot_token,actor,daemon,range):null
 const through=snapshot?new Date(snapshot.as_of):completedHour(new Date())
 const measure=<T>(phase:Parameters<UsageTiming['measure']>[0],fn:()=>Promise<T>)=>timing?timing.measure(phase,fn):fn()
 let client:pg.PoolClient
 try { client=await measure('pool',()=>pool.connect()) }
 catch(error) {
  if(error instanceof Error&&error.message==='timeout exceeded when trying to connect')
   throw new UsageError('usage_pool_timeout',503)
  throw error
 }
 let destroy=false
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await client.query("SET LOCAL statement_timeout='5s'")
  const {historyWatermark,historyComponents,hourlyHistory,compactRevision,reports,recordStore}=await measure('readiness',()=>readUsageAnalyticsSchemaCapabilities(client)).catch(error=>{
   if((error as {code?:string}).code==='57014')throw error
   throw new UsageError('usage_schema_not_ready',503)
  })
  const history=hourlyHistory&&historyWatermark&&(historyComponents||endpoint==='calls'||endpoint==='object')&&(recordStore||historyEnabled(actor))&&await measure('readiness',async()=>(
   await client.query('SELECT 1 FROM usage_history_owners WHERE owner_user_id=$1',[actor])
  ).rowCount===1)
  if(timing)timing.history=history
  const published=history && process.env.PERSONAL_USAGE_REPORT_READ==='true'
  if(published && (!reports || !compactRevision))throw new UsageError('usage_schema_not_ready',503)
  const report=published?await measure('snapshot',()=>readReport(client,actor,daemon,range,through,!!snapshot,endpoint==='dashboard'||includeDashboard)):null
  const asOf=report?.as_of??through
  const w=rangeWindow(range,asOf)
  const scopeWindow=rangeWindow('all',asOf)
  const scope=await measure('authorization',()=>resolvePersonalUsageScope(client,actor,daemon,scopeWindow,published))
  if(snapshot&&snapshot.authorization_revision!==scope.authorizationRevision)throw new UsageError('snapshot_authorization_changed',409)
  const revision=await measure('snapshot',()=>usageRevision(client,scope,scopeWindow,historyWatermark,compactRevision))
  if(snapshot&&snapshot.revision!==revision)throw new UsageError('snapshot_changed',409)
  if(report && (report.authority!==scope.reportAuthority || report.revision!==revision)){
   throw new UsageError(snapshot?'snapshot_changed':'usage_report_preparing',snapshot?409:503)
  }
  if(scope.useDaily){
   if(!history||!historyComponents)throw new UsageError('usage_schema_not_ready',503)
   await activateDailyRead(client,scope,scopeWindow)
  }
  // Only read-service SQL uses this adapter; existing pool query overloads stay
  // available to callers. Timing counts every query, including a failed one.
  const db=timing?{query:(sql:string,params?:unknown[])=>measure('sql',()=>client.query(sql,params))} as Pick<pg.Pool,'query'>:client
  const loadDashboard=async()=>report?{...report.dashboard,hosts:scope.daemons}:getPersonalDashboard(db,scope,range,asOf,history&&historyComponents)
  const data:any=await measure('result',async()=>{
   if(endpoint==='dashboard')return loadDashboard()
   if(endpoint==='sessions'||endpoint==='session')return getPersonalSessions(db,scope,range,asOf,q,endpoint==='session'?id:undefined,history)
   if(endpoint==='calls'||endpoint==='object')return getPersonalCalls(db,scope,range,asOf,q,endpoint==='object'?id:undefined,history)
   return {coverage:await readUsageCoverage(db,scope,w),reason:'Observed record dates are not continuous collection coverage.'}
  })
  // A fresh list can recover the visible overview and page after a stale
  // snapshot in the same authorized repeatable-read transaction.
  const dashboard=includeDashboard?await measure('result',loadDashboard):null
  const snapshotToken=q.snapshot_token??issueSnapshot({actor,daemon,range,as_of:asOf.toISOString(),revision,authorization_revision:scope.authorizationRevision})
  const withMeta=(value:typeof data)=>({meta:{
   contract:'personal-v1',accounting_version:'normalized-v1',scope:{kind:'personal',daemon},range,window_days:w.days,
   timezone:'UTC',requested_from:w.from,to_exclusive:asOf.toISOString(),as_of:asOf.toISOString(),
   display_from:value.analysis?.display_from??value.display_from??w.from,granularity:value.analysis?.granularity??value.granularity??'day',
   coverage:value.analysis?.coverage??(typeof value.coverage==='string'?value.coverage:'unknown'),
   snapshot_token:snapshotToken,revision,
   ...(report?{report_state:+asOf<+completedHour(new Date())?'updating':'ready'}:{}),
  },...value})
  await client.query('COMMIT')
  return dashboard?{...withMeta(data),dashboard:withMeta(dashboard)}:withMeta(data)
 }catch(error){
  try{await client.query('ROLLBACK')}catch{destroy=true}
  const code=(error as {code?:string}).code
  if(code==='42P01')throw new UsageError('usage_schema_not_ready',503)
  if(code==='57014')throw new UsageError('usage_query_timeout',503)
  throw error
 }finally{client.release(destroy)}
}

export async function replyPersonalUsage(
 req:FastifyRequest,reply:FastifyReply,pool:pg.Pool,actor:number,endpoint:PersonalEndpoint,id?:string,
){
 const timing=startUsageTiming(req,reply,endpoint)
 try{return await personalUsageQuery(pool,actor,req.query as Record<string,unknown>,endpoint,id,timing)}
 catch(error){
  timing.outcome=error instanceof UsageError?error.code:'unexpected_error'
  if(error instanceof UsageError){
   // Preserve the public contract. Only this exact upstream signal is
   // excluded from the maintenance sampler, never general 5xx telemetry.
   if(error.status===503 && error.code==='usage_report_preparing'){
    reply.header('x-pocketctl-usage-state','preparing')
   }
   return reply.code(error.status).send({error:error.code})
  }
  throw error
 }
}
export function registerPersonalUsageRoutes(app:FastifyInstance,options:{pool:pg.Pool;verify:(token:string)=>Promise<{userId:number}|null>;ready:()=>boolean}){
 installUsageTimingHooks(app)
 for(const [path,endpoint] of [['/api/usage/calls','calls'],['/api/usage/calls/:objectId','object'],['/api/usage/coverage','coverage']] as const){
  app.get(path,async(req,reply)=>{
   const header=req.headers.authorization
   const actor=header?.startsWith('Bearer ')?await options.verify(header.slice(7)):null
   if(!actor)return reply.code(401).send({error:'authorization_required'})
   if(!options.ready())return reply.code(503).send({error:'database_unavailable'})
   return replyPersonalUsage(req,reply,options.pool,actor.userId,endpoint,(req.params as {objectId?:string})?.objectId)
  })
 }
}

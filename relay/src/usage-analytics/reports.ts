import {dailyEnabled,pendingDailyVersions,requireDailyEnrollment,usingRecordStore} from './daily-query.js'
import type pg from 'pg'
import {reportHealth} from './report-health.js'
import {staleReportHours, retainReportHours} from './report-policy.js'
import {completedHour} from '../reporting-hour.js'
import {UsageError, type UsageRange} from './contracts.js'
import {rangeWindow} from './range.js'
import {usageRevisions} from './revision.js'
import {resolvePersonalUsageScope} from './scope.js'
import {readTokenRows, type TokenRow} from './token-repository.js'
import {dashboardParts} from './token-service.js'

export const reportSchemaSQL = `
 CREATE TABLE IF NOT EXISTS public.usage_hourly_reports (
   owner_user_id int NOT NULL REFERENCES public.usage_history_owners(owner_user_id) ON DELETE CASCADE,
   daemon_id text NOT NULL, as_of timestamptz NOT NULL, revision numeric NOT NULL,
   authority text NOT NULL, payload jsonb NOT NULL,
   PRIMARY KEY(owner_user_id,daemon_id,as_of)
 );
 CREATE INDEX IF NOT EXISTS usage_report_expiry ON public.usage_hourly_reports(as_of);
`

type DB = Pick<pg.Pool,'query'>
const ranges: UsageRange[] = ['today','7d','14d','30d','all']
const hour = 3_600_000
export function pruneExpiredReports(db: DB, batchSize: number) {
 // The caller serializes guarded maintenance. Locking the selection with
 // FOR UPDATE would also require UPDATE on immutable reports.
 return db.query(`
   DELETE FROM public.usage_hourly_reports
   WHERE ctid IN (
     SELECT ctid FROM public.usage_hourly_reports
     WHERE as_of<now()-make_interval(hours=>$2)
     ORDER BY as_of LIMIT $1
   )
 `, [batchSize, retainReportHours])
}

// Store the range-independent parts just once. Never persist host labels,
// signatures, request keys, session names or user-supplied search terms.
export function dashboardPayload(rows:TokenRow[],asOf:Date) {
 const {common,variant}=dashboardParts(rows,asOf)
 return {common,variants:Object.fromEntries(ranges.map(range=>[range,variant(range)]))}
}

export async function publishReports(pool:pg.Pool, owner:number, now=new Date()) {
 const result=await publishReportBatch(pool,owner,now)
 return result.ready && result.published
}

async function publishReportBatch(pool:pg.Pool,owner:number,now:Date) {
 const asOf=completedHour(now)
 const window=rangeWindow('all',asOf)
 const client=await pool.connect()
 try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  await client.query("SET LOCAL statement_timeout='12s'; SET LOCAL lock_timeout='500ms'")
  const eligible=await client.query(`
   SELECT pg_try_advisory_xact_lock(hashtextextended('usage-report:'||o.owner_user_id::text,0)) AS locked
   FROM usage_history_owners o WHERE owner_user_id=$1 AND ($4::boolean OR ${usingRecordStore} OR NOT EXISTS (
     SELECT 1 FROM usage_history_days h WHERE h.owner_user_id=o.owner_user_id
       AND h.day >= ($2::timestamptz AT TIME ZONE 'UTC')::date
       AND h.day < ($3::timestamptz AT TIME ZONE 'UTC')::date
       AND (built_revision IS DISTINCT FROM revision OR
         (tokens<>'[]'::jsonb AND token_composition_revision IS DISTINCT FROM revision))
   ))
  `,[owner,window.from,asOf,dailyEnabled(owner)])
  if(!eligible.rows[0]?.locked){
   await client.query('ROLLBACK')
   return {ready:false,published:false,pending:0}
  }
  const scope=await resolvePersonalUsageScope(client,owner,'all',window,true)
  let pending=0
  if(scope.useDaily){
   await requireDailyEnrollment(client,scope)
   const gaps=await pendingDailyVersions(client,scope,window)
   for(const count of gaps.values())pending+=count
   // Keep the full authority digest, exactly as for a single-host request.
   // No partial window may contribute to a host or account total.
   scope.windows=scope.windows.filter(w=>!gaps.has(w.daemonId))
   scope.daily=true
  }
  const ready=pending===0
  const hosts=scope.windows.map(w=>w.daemonId).filter(d=>d!=='all')
  const targets=ready?['all',...hosts]:hosts
  if(!targets.length){
   await client.query('ROLLBACK')
   return {ready,published:false,pending}
  }
  const {revision,byHost}=await usageRevisions(client,scope,window,true,true)
  const markFor=(host:string)=>host==='all'?revision:byHost.get(host)??'0'
  const cached=await client.query<{daemon_id:string;revision:string}>(`SELECT daemon_id,revision::text FROM usage_hourly_reports
    WHERE owner_user_id=$1 AND as_of=$2 AND authority=$3`,[owner,asOf,scope.reportAuthority])
  const marks=new Map(cached.rows.map(r=>[r.daemon_id,r.revision]))
  const changed=targets.filter(d=>marks.get(d)!==markFor(d))
  if(!changed.length){
   await client.query('ROLLBACK')
   return {ready,published:false,pending}
  }
  // Keep request deduplication across all five ranges. Skip unaffected hosts
  // if we are only replacing individual host reports.
  if(!changed.includes('all')){
   const included=new Set(changed)
   scope.windows=scope.windows.filter(w=>included.has(w.daemonId))
  }
  const rows=await readTokenRows(client,scope,window,{aggregate:true,history:true})
  const groups=new Map<string,TokenRow[]>()
  for(const row of rows){
   const group=groups.get(row.daemon_id)??[]
   group.push(row)
   groups.set(row.daemon_id,group)
  }
  await client.query('DELETE FROM usage_hourly_reports WHERE owner_user_id=$1 AND as_of=$2 AND daemon_id=ANY($3::text[])',[owner,asOf,changed])
  for(const daemon of changed){
   const mark=markFor(daemon)
   const payload=dashboardPayload(daemon==='all'?rows:groups.get(daemon)??[],asOf)
   await client.query(`INSERT INTO usage_hourly_reports(owner_user_id,daemon_id,as_of,revision,authority,payload)
     VALUES($1,$2,$3,$4,$5,$6)`,[owner,daemon,asOf,mark,scope.reportAuthority,payload])
  }
  await client.query('COMMIT')
  return {ready,published:true,pending}
 } catch(error) {
  await client.query('ROLLBACK')
  throw error
 } finally {client.release()}
}

// Keep signed pagination pinned. A fresh request may reuse an earlier
// completed hour only on the same UTC date and only with unchanged inputs.
export async function readReport(db:DB,owner:number,daemon:string,range:UsageRange,through:Date,pinned:boolean,includeDashboard:boolean) {
 const earliest=pinned?through:new Date(Math.max(+through-staleReportHours*hour,Date.parse(rangeWindow('today',through).from)))
 const {rows}=await db.query<{as_of:Date;revision:string;authority:string;dashboard:any}>(`
   SELECT as_of,revision::text,authority,
     CASE WHEN $6::boolean THEN (payload->'common') || (payload->'variants'->$5::text)
          ELSE '{}'::jsonb END AS dashboard
   FROM usage_hourly_reports WHERE owner_user_id=$1 AND daemon_id=$2 AND as_of BETWEEN $3 AND $4
   ORDER BY as_of DESC LIMIT 1`,[owner,daemon,earliest,through,range,includeDashboard])
 const report=rows[0]
 if(!report?.dashboard){
  // Keep missing/unauthorized hosts indistinguishable even during warmup.
  await resolvePersonalUsageScope(db,owner,daemon,rangeWindow('all',through))
  throw new UsageError(pinned?'snapshot_changed':'usage_report_preparing',pinned?409:503)
 }
 return report
}

// A rotating, bounded sweep prevents one broken owner from starving others.
// Unchanged hours pay only the authority and revision checks.
export function reportSweep(pool:pg.Pool){
 let cursor=0
 let due=0
 const monitor=reportHealth()
 return async()=>{
  if(Date.now()<due)return
  const now=new Date()
  const target=completedHour(now)
  const batch=await pool.query(`SELECT o.owner_user_id,
    (SELECT max(as_of) FROM usage_hourly_reports r WHERE r.owner_user_id=o.owner_user_id
      AND daemon_id='all' AND as_of<=$2) AS latest
    FROM usage_history_owners o WHERE owner_user_id>$1 ORDER BY owner_user_id LIMIT 1`,[cursor,target])
  for(const {owner_user_id,latest} of batch.rows){
   cursor=owner_user_id
   try{
    const result=await publishReportBatch(pool,owner_user_id,now)
    monitor.observe(owner_user_id,target,latest,result.ready,result.pending)
   }catch(error){
    monitor.observe(owner_user_id,target,latest,false,0)
    console.error('[usage-history] report failed',{code:(error as {code?:string}).code})
   }
  }
  if(!batch.rows.length){
   monitor.finish()
   cursor=0
   const now=Date.now()
   due=Math.min(now+60_000,Math.floor(now/hour)*hour+hour)
  }
 }
}

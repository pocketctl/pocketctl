import type pg from 'pg'
import {retainReportHours} from './report-policy.js'
import {dailyDigest} from './daily-query.js'
import {partialDayMark} from './history-query.js'
import {publishDaily} from './daily-writer.js'
import type {Batch,Job,PickOnlineJob} from '../ops/storage-maintenance.js'

const start="h.day::timestamp AT TIME ZONE 'UTC'"
const end="(h.day+1)::timestamp AT TIME ZONE 'UTC'"
const mark=partialDayMark('h.owner_user_id','h.daemon_id',start,'$2::timestamptz')

// Shared by the bounded priority scan and the exact in-transaction recheck.
function missingDays(owner:string){
 return `FROM public.usage_history_days h
  WHERE h.owner_user_id=${owner} AND h.day BETWEEN ($2::timestamptz AT TIME ZONE 'UTC')::date-($3::int-1)
    AND ($2::timestamptz AT TIME ZONE 'UTC')::date AND ${start}<$2::timestamptz
  AND NOT EXISTS (
    SELECT 1 FROM public.usage_daily_versions v
    WHERE (v.owner_user_id,v.daemon_id,v.day)=(h.owner_user_id,h.daemon_id,h.day)
      AND v.through=least(${end},$2::timestamptz) AND v.key_version=$4
      AND v.mark=CASE WHEN ${end}<=$2::timestamptz THEN h.revision ELSE ${mark} END
  )`
}

const cutoffSQL="date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'"

// Only the continuous runner uses this ordering. An old due time wins after
// two minutes so an active account cannot indefinitely displace redaction on
// a quiet one. Report payloads are never needed by the maintenance role.
export const pickContinuousDaily:PickOnlineJob=async(db,generation)=>{
 const {rows:[state]}=await db.query(`SELECT ${cutoffSQL} AS cutoff,
   (SELECT bool_and(has_column_privilege(current_user,to_regclass('public.usage_hourly_reports'),col,'SELECT'))
    FROM unnest(ARRAY['as_of','owner_user_id','daemon_id']) col) AS can_read_heads
   WHERE EXISTS(SELECT FROM public.maintenance_job_progress
     WHERE job_kind='usage' AND status='ready' AND ($1::text IS NULL OR generation=$1)
       AND cursor @> '{"continuous":true}' AND next_run_at<=now())`,[generation])
 if(!state)return
 const lastReport=state.can_read_heads?`(SELECT max(as_of) FROM public.usage_hourly_reports
   WHERE owner_user_id=q.scope_key::int AND daemon_id='all' AND as_of<=$2)`:
   `(q.cursor->>'readyThrough')::timestamptz`
 const {rows}=await db.query<Job>(`WITH queue AS MATERIALIZED (
   SELECT scope_key,generation,next_run_at,cursor FROM public.maintenance_job_progress
   WHERE job_kind='usage' AND status='ready' AND ($1::text IS NULL OR generation=$1)
     AND cursor @> '{"continuous":true}' AND next_run_at<=now()
   ORDER BY next_run_at,scope_key LIMIT 32
 ), ranked AS MATERIALIZED (
   SELECT q.*, ${lastReport} AS last_report,
     (SELECT count(*) FROM (SELECT 1 ${missingDays('q.scope_key::int')} LIMIT 128) d) AS pending
   FROM queue q
 )
 SELECT j.* FROM ranked r JOIN public.maintenance_job_progress j USING(scope_key,generation)
 WHERE j.job_kind='usage'
 ORDER BY CASE WHEN r.next_run_at<now()-interval '2 minutes' THEN r.next_run_at END NULLS LAST,
   (r.pending>0) DESC,r.last_report ASC NULLS FIRST,r.pending DESC,r.next_run_at,r.scope_key
 LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,[generation,state.cutoff,365,dailyDigest('key-version')])
 return rows[0]
}

// All comparisons and the replacement must use a single MVCC snapshot.
// A changed day is itself the durable work item. A late change behind the
// cursor cannot fall out of a high-water-mark-only scan.
export async function dueDays(db:pg.PoolClient,owner:number,through:Date,days:number,limit:number){
 if(!Number.isInteger(days)||days<1||days>365||!Number.isInteger(limit)||limit<1||limit>128)
  throw Error('invalid_daily_window')
 return (await db.query<{owner_user_id:number;daemon_id:string;day:string;through:Date}>(`
  SELECT h.owner_user_id,h.daemon_id,to_char(h.day,'YYYY-MM-DD') AS day,least(${end},$2::timestamptz) AS through
  ${missingDays('$1')}
  ORDER BY h.day DESC,h.daemon_id LIMIT $5`,[owner,through,days,dailyDigest('key-version'),limit])).rows
}

// Revocation authority is checked on every foreground read. Sweep the older
// frozen copies too, even when the latest hourly version is already current.
// Restrict each pass to one owner and one version. A missing version is never
// treated as zero by the reader, and will be rebuilt anonymously when due.
export async function discardRevokedVersion(db:pg.PoolClient,owner:number){
 const lookups=[['usage_token_daily','source_session'],['usage_token_daily','parent_session_id'],
   ['usage_tool_daily','source_session'],['usage_skill_daily','source_session']].map(([table,col])=>
   `(SELECT v.version_id FROM public.session_usage_revocations r
    JOIN public.${table} t ON t.${col}=r.source_session
    JOIN public.usage_daily_versions v USING(version_id)
    WHERE r.scope_owner IN (0,$1) AND v.owner_user_id=$1 LIMIT 1)`)
 return (await db.query(`DELETE FROM public.usage_daily_versions WHERE version_id=(
   ${lookups.join(' UNION ALL ')} LIMIT 1)`,[owner])).rowCount===1
}

export const reconcileDaily:Batch=async(db,job)=>{
 const owner=Number(job.scope_key)
 const days=Number(job.cursor.days)
 const continuous=job.cursor.continuous===true
 if(!Number.isSafeInteger(owner)||owner<=0||job.job_kind!=='usage')throw Error('invalid_usage_scope')
 const through=continuous?(await db.query(`SELECT ${cutoffSQL} AS cutoff`)).rows[0].cutoff:job.cutoff
 const cursor={days,continuous,through,readyThrough:job.cursor.readyThrough}
 if(await discardRevokedVersion(db,owner)){
  return {count:0,cursor,phase:'redacting',done:false}
 }
 // Limit opportunistic batching to cheap continuous repairs. Re-enter the
 // scheduler before another heavy day. Any failure rolls back the whole batch.
 const started=performance.now()
 const limit=continuous && !job.attempts?4:1
 const keys=await dueDays(db,owner,through,days,limit+1)
 if(keys.length){
  let count=0
  let lastDay=keys[0].day
  for(const key of keys.slice(0,limit)){
   if(await publishDaily(db,key,key.through,job.page_size))count++
   lastDay=key.day
   if(performance.now()-started>=200)break
  }
  return {count,cursor:{...cursor,lastDay,
    readyThrough:count===keys.length?through:cursor.readyThrough},phase:'publishing',done:false}
 }
 // Keep the report fallback and pinned snapshots intact. Remove only one
 // obsolete partial version per transaction, never a closed day.
 const expired=await db.query(`DELETE FROM public.usage_daily_versions WHERE version_id=(
   SELECT version_id FROM public.usage_daily_versions WHERE owner_user_id=$1
    AND through<(day+1)::timestamp AT TIME ZONE 'UTC' AND through<now()-make_interval(hours=>$2)
   ORDER BY through LIMIT 1)`,[owner,retainReportHours])
 return {count:0,cursor:{...cursor,readyThrough:through},phase:expired.rowCount?'pruning':'current',done:!continuous&&!expired.rowCount}
}

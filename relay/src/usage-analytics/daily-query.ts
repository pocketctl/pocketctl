import type pg from 'pg'
import {createHmac} from 'node:crypto'
import {type AuthorizedUsageScope,type Window,UsageError} from './contracts.js'
import {partialDayMark,scopeWindowsSQL} from './history-query.js'

export function dailyDigest(...identity:(string|number)[]){
 const key=process.env.USAGE_DAILY_KEY
 if(!key||Buffer.byteLength(key,'utf8')<32)throw Error('usage_daily_key_required')
 return createHmac('sha256',key).update(JSON.stringify(identity)).digest('hex')
}
// The catalog switch and the views change in the same transaction. Readers
// that hold an earlier snapshot keep their original authorization digest.
export const usingRecordStore = `EXISTS(SELECT 1 FROM pg_class
 WHERE oid=to_regclass('public.token_usage_facts') AND relkind='v')`

export function dailyEnabled(owner:number){
 return (process.env.PERSONAL_USAGE_DAILY_READ_OWNERS??'').split(',').map(x=>x.trim()).includes(String(owner))
}
const midnight="h.day::timestamp AT TIME ZONE 'UTC'"
const end="(h.day+1)::timestamp AT TIME ZONE 'UTC'"
export const dailyWindows=`${scopeWindowsSQL},
 expected AS MATERIALIZED (
  SELECT h.owner_user_id,h.daemon_id,h.day,LEAST(w.end_at,${end}) AS through,
    CASE WHEN w.end_at>=${end} THEN h.revision
      ELSE ${partialDayMark('h.owner_user_id','h.daemon_id',midnight,'w.end_at')} END AS mark
  FROM scope_windows w JOIN usage_history_days h ON h.owner_user_id=w.owner AND h.daemon_id=w.daemon
   AND h.day>=(w.start_at AT TIME ZONE 'UTC')::date AND h.day<=(w.end_at AT TIME ZONE 'UTC')::date
  WHERE ${midnight}>=w.start_at AND ${midnight}<w.end_at
 ),
 daily_versions AS MATERIALIZED (
   SELECT v.* FROM expected h JOIN usage_daily_versions v USING(owner_user_id,daemon_id,day,through,mark)
 )`

// Run in the same repeatable-read transaction as the data query. Never
// rebuild missing days on a foreground request, or mix two HMAC key versions.
export async function pendingDailyVersions(db:Pick<pg.Pool,'query'>,scope:AuthorizedUsageScope,w:Window){
 const {rows}=await db.query<{daemon_id:string;pending:number}>(`WITH ${dailyWindows}
   SELECT h.daemon_id,count(*)::int AS pending FROM expected h
   LEFT JOIN public.usage_daily_versions v USING(owner_user_id,daemon_id,day,through,mark)
   WHERE v.key_version IS DISTINCT FROM $4 GROUP BY h.daemon_id`,
   [JSON.stringify(scope.windows),w.from,w.toExclusive,dailyDigest('key-version')])
 return new Map(rows.map(row=>[row.daemon_id,row.pending]))
}

export async function requireDailyReady(db:Pick<pg.Pool,'query'>,scope:AuthorizedUsageScope,w:Window){
 if((await pendingDailyVersions(db,scope,w)).size)throw new UsageError('usage_report_preparing',503)
}

export async function requireDailyEnrollment(db:Pick<pg.Pool,'query'>,scope:AuthorizedUsageScope){
 const seeded=await db.query('SELECT 1 FROM public.usage_daily_enrollments WHERE owner_user_id=$1',[scope.actorUserId])
 if(!seeded.rowCount)throw new UsageError('usage_report_preparing',503)
}

export async function activateDailyRead(db:Pick<pg.Pool,'query'>,scope:AuthorizedUsageScope,w:Window){
 await requireDailyEnrollment(db,scope)
 await requireDailyReady(db,scope,w)
 scope.daily=true
}

// The existing aggregate deduplicates keys across periods, models and aliases.
// Emit the amounts exactly once per cell. Additional keys contribute zero,
// including a null identity witness in partially identified cells.
const amounts=['input','output','cache_read','cache_create','total'].map(name=>
 `CASE WHEN ids.ord=1 THEN t.${name} WHEN t.${name} IS NOT NULL THEN 0 END AS ${name}`).join(',')
export const dailyProjection=`
 projected AS MATERIALIZED (
  SELECT v.owner_user_id,v.daemon_id,t.source_session,
   CASE WHEN NOT session_usage_revoked(v.owner_user_id,t.parent_session_id) THEN t.parent_session_id END AS parent_session_id,t.child_agent_id,
   t.agent_type,t.model,ids.request_id,t.attribution_revoked,v.day,${amounts},t.verified
  FROM daily_versions v JOIN usage_token_daily t USING(version_id)
  CROSS JOIN LATERAL unnest(
    ARRAY(SELECT encode(m.digest,'hex') FROM usage_request_membership m WHERE m.cell_id=t.cell_id)
    || CASE WHEN t.missing_request THEN ARRAY[NULL::text] ELSE ARRAY[]::text[] END
  ) WITH ORDINALITY ids(request_id,ord)
  WHERE v.owner_user_id=ANY($4::int[]) AND v.daemon_id=ANY($5::text[])
 )`

export function dailyCalls(skills:boolean){
 const key='v.owner_user_id,v.daemon_id,v.day,t.source_session,(t.attribution_revoked OR session_usage_revoked(v.owner_user_id,t.source_session)) AS attribution_revoked'
 if(skills)return `SELECT ${key},t.skill_key,t.skill_name,t.n FROM daily_versions v JOIN usage_skill_daily t USING(version_id)`
 return `SELECT ${key},t.tool_kind,t.tool_name,t.mcp_server,o.outcome,true AS has_start,o.n
   FROM daily_versions v JOIN usage_tool_daily t USING(version_id)
   CROSS JOIN LATERAL (VALUES ('success',t.success),('failure',t.failure),('unknown',t.unknown_count)) o(outcome,n)
   WHERE o.n>0`
}

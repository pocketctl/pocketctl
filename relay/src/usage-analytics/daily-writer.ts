import type pg from 'pg'
import {DAY} from './range.js'
import {dailyDigest} from './daily-query.js'
import {historyResidualSQL,partialDayMark,tokenCompleteSplit} from './history-query.js'
import type {HistoryDayKey} from './history-worker.js'

const interval=`owner_user_id=$1 AND daemon_id=$2 AND occurred_at>=$3::timestamptz AND occurred_at<$4::timestamptz`
const source=`CASE WHEN NOT revoked THEN source_session END`
// Test the same two revocation scopes as session_usage_revoked. The planner
// can hash this uncorrelated set once or probe the composite primary key.
const revoked=(col:string)=>`EXISTS(SELECT 1 FROM public.session_usage_revocations r
 WHERE r.scope_owner IN (0,$1) AND r.source_session=fact.${col})`
const flags=`(attribution_revoked OR ${revoked('source_session')})`
export const qualityReason=`CASE WHEN quality='revision_order_unverified' THEN quality
 WHEN time_basis<>'source' THEN 'source_time_fallback' WHEN quality<>'normalized' THEN quality
 ELSE 'no_continuous_source_cursor' END`

// Only used under an existing repeatable-read transaction. No network IO,
// commits, or external leases between replacing cells and their version.
export async function publishDaily(db:pg.PoolClient,k:HistoryDayKey,through?:Date,pageSize=128){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>128)throw Error('invalid_daily_page_size')
 const from=new Date(k.day+'T00:00:00Z'),end=new Date(+from+DAY)
 const until=through??end
 if(!(until>from && until<=end))throw Error('invalid_daily_cutoff')
 const identity=[k.owner_user_id,k.daemon_id,from.toISOString(),until.toISOString()]
 const mark=+until===+end?'h.revision':partialDayMark('h.owner_user_id','h.daemon_id','$3::timestamptz','$4::timestamptz')
 const keyVersion=dailyDigest('key-version')
 const result=await db.query(`SELECT (${mark})::text AS mark,
   EXISTS(SELECT 1 FROM usage_daily_versions v WHERE (v.owner_user_id,v.daemon_id,v.day)=(h.owner_user_id,h.daemon_id,h.day)
    AND v.through=$4::timestamptz AND v.mark=${mark} AND v.key_version=$5) AS built
   FROM usage_history_days h WHERE h.owner_user_id=$1 AND h.daemon_id=$2 AND h.day=($3::timestamptz AT TIME ZONE 'UTC')::date`,
   [...identity,keyVersion])
 if(!result.rowCount)throw Error('daily_source_not_enrolled')
 if(result.rows[0].built)return false
 const key=[k.owner_user_id,k.daemon_id,k.day,until.toISOString()]
 await db.query('DELETE FROM usage_daily_versions WHERE owner_user_id=$1 AND daemon_id=$2 AND day=$3 AND through=$4',key)
 const inserted=await db.query(`WITH live_windows AS (SELECT $1::int AS owner,$2::text AS daemon,
    $3::date::timestamp AT TIME ZONE 'UTC' AS start_at,$4::timestamptz AS end_at),${historyResidualSQL}
  INSERT INTO usage_daily_versions(owner_user_id,daemon_id,day,through,mark,key_version,residual)
  SELECT $1,$2,$3,$4,$5,$6,coalesce(sum(total),0) FROM legacy RETURNING version_id`,
  [...key,result.rows[0].mark,keyVersion])
 const version=inserted.rows[0].version_id
 const params=[...identity,version]
 // Stream identities through the keyed digest. A single hot cell may have
 // more identities than the page size. Only its first row carries the sums.
 await db.query(`DECLARE usage_daily_page NO SCROLL CURSOR FOR WITH f AS MATERIALIZED (
    SELECT source_session, parent_session_id, child_agent_id, agent_type, model, input, output, cache_read, cache_create,
      total, quality, time_basis, request_id, ${flags} AS revoked, ${revoked('parent_session_id')} AS parent_revoked
    FROM usage_token_projection fact WHERE ${interval}
   ), grouped AS (
   SELECT ${source} AS source_session,CASE WHEN NOT revoked AND NOT parent_revoked THEN parent_session_id END AS parent_session_id,
     CASE WHEN NOT revoked THEN child_agent_id END AS child_agent_id, agent_type,model,revoked AS attribution_revoked,
     CASE WHEN bool_and(input IS NOT NULL) THEN sum(input)::text END AS input,
     CASE WHEN bool_and(output IS NOT NULL) THEN sum(output)::text END AS output,
     CASE WHEN bool_and(cache_read IS NOT NULL) THEN sum(cache_read)::text END AS cache_read,
     CASE WHEN bool_and(cache_create IS NOT NULL) THEN sum(cache_create)::text END AS cache_create,
     sum(total)::text AS total,bool_and(quality='normalized' AND time_basis='source') AS verified,
     bool_or(request_id IS NULL) AS missing_request,
     array_agg(DISTINCT request_id) FILTER(WHERE request_id IS NOT NULL) AS ids
   FROM f GROUP BY 1,2,3,4,5,6,${tokenCompleteSplit}
   ), numbered AS MATERIALIZED (
     SELECT nextval(pg_get_serial_sequence('public.usage_token_daily','cell_id')) AS cell_id, g.* FROM grouped g
   )
   SELECT g.cell_id,g.source_session,g.parent_session_id,g.child_agent_id,g.agent_type,g.model,
     g.attribution_revoked,g.input,g.output,g.cache_read,g.cache_create,g.total,g.verified,g.missing_request,
     i.id,coalesce(i.ord,1)=1 AS first
   FROM numbered g LEFT JOIN LATERAL unnest(g.ids) WITH ORDINALITY i(id,ord) ON true`,identity)
 for(;;){
  const tokens=await db.query(`FETCH FORWARD ${pageSize} FROM usage_daily_page`)
  if(!tokens.rows.length)break
  const rows=tokens.rows.map(({id,...rest})=>({...rest,
    digest:id===null?null:dailyDigest(rest.attribution_revoked?'anonymous':'request',k.owner_user_id,id)}))
  await db.query(`WITH cells AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($2::jsonb) f(cell_id bigint,source_session text,parent_session_id text,
      child_agent_id text,agent_type text,model text,attribution_revoked boolean,input numeric,output numeric,
      cache_read numeric,cache_create numeric,total numeric,verified boolean,missing_request boolean,digest text,first boolean)
   ), saved AS (
    INSERT INTO usage_token_daily(version_id,cell_id,source_session,parent_session_id,child_agent_id,agent_type,model,
      attribution_revoked,input,output,cache_read,cache_create,total,verified,missing_request) OVERRIDING SYSTEM VALUE
    SELECT $1,cell_id,source_session,parent_session_id,child_agent_id,agent_type,model,
      attribution_revoked,input,output,cache_read,cache_create,total,verified,missing_request FROM cells WHERE first
   ) INSERT INTO usage_request_membership(cell_id,digest)
     SELECT cell_id,decode(digest,'hex') FROM cells WHERE digest IS NOT NULL`,[version,JSON.stringify(rows)])
  if(tokens.rows.length<pageSize)break
 }
 await db.query('CLOSE usage_daily_page')
 await db.query(`WITH f AS (SELECT *,${flags} AS revoked FROM usage_call_facts fact WHERE ${interval})
  INSERT INTO usage_tool_daily(version_id,source_session,attribution_revoked,runtime,tool_kind,tool_name,mcp_server,success,failure,unknown_count)
  SELECT $5,${source},revoked,runtime,tool_kind,tool_name,mcp_server,
   count(*) FILTER(WHERE has_start AND outcome='success'), count(*) FILTER(WHERE has_start AND outcome='failure'),
   count(*) FILTER(WHERE NOT has_start OR outcome='unknown')
  FROM f GROUP BY 2,3,4,5,6,7`,params)
 await db.query(`WITH f AS (SELECT *,${flags} AS revoked FROM usage_skill_facts fact WHERE ${interval})
  INSERT INTO usage_skill_daily(version_id,source_session,attribution_revoked,runtime,skill_key,skill_name,n)
  SELECT $5,${source},revoked,runtime,skill_key,skill_name,count(*) FROM f GROUP BY 2,3,4,5,6`,params)
 await db.query(`INSERT INTO usage_daily_observations(version_id,agent_type,capability,reason,first_seen,last_synced)
  SELECT $5,agent_type,capability,reason,min(occurred_at),max(received_at) FROM (
    SELECT agent_type,'tokens' AS capability,occurred_at,received_at,${qualityReason} AS reason FROM usage_token_projection WHERE ${interval}
    UNION ALL SELECT runtime,'tools',occurred_at,received_at,'no_continuous_source_cursor' FROM usage_call_facts WHERE ${interval}
    UNION ALL SELECT runtime,'skills',occurred_at,occurred_at,'no_continuous_source_cursor' FROM usage_skill_facts WHERE ${interval}
  ) f GROUP BY 2,3,4`,params)
 return true
}

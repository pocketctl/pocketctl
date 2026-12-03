import type pg from 'pg'
import type {LifecycleJob} from './repository.js'

const columns = ['input','output','cache_read','cache_create','requests'] as const
type Counts = string[]
interface PeerProgress {
  day: string
  lastPeer: string
  peer?: string
  cursor: string
  eventTime?: string
  subtotal: Counts
  total: Counts
}
export interface LegacyUsageProgress {
  model?: string
  agent?: string
  eventCursor?: string
  captured?: boolean
  peers?: PeerProgress
}

const zero = (): Counts => columns.map(()=>'0')
const add = (a:Counts,b:Counts): Counts => a.map((value,i)=>(BigInt(value)+BigInt(b[i])).toString())
const colList = columns.join(',')

// Use the session/id index for the sealed session. Historical peer pages
// seek by UTC day in the existing lifecycle activity index; preserve PG's
// full timestamp precision and use id to break ties across commits.
async function eventPage(db:pg.PoolClient,session:string,cursor:string,limit:number,day?:string,eventTime?:string) {
  const order=day?'created_at,id':'id'
  const predicate=day ? `event_type='agent_text' AND event_type NOT IN
      ('session_discovered','session_status','session_meta','command_list','subagent_discovered')
      AND created_at>=($4::date::timestamp AT TIME ZONE 'UTC')
      AND created_at<(($4::date+1)::timestamp AT TIME ZONE 'UTC')
      AND (created_at,id)>($5::timestamptz,$2::bigint)` : 'id>$2'
  const params=day?[session,cursor,limit,day,eventTime??'-infinity']:[session,cursor,limit]
  const {rows} = await db.query(`WITH page AS MATERIALIZED (
    SELECT id,created_at,(created_at AT TIME ZONE 'UTC')::date AS date,
      CASE WHEN event_type='agent_text' THEN COALESCE(payload,body_header)->'usage' END AS usage
    FROM events WHERE session_id=$1 AND ${predicate} ORDER BY ${order} LIMIT $3
  ), totals AS (
    SELECT date::text AS day, ARRAY[
      sum(COALESCE((usage->>'input_tokens')::bigint,0)),
      sum(COALESCE((usage->>'output_tokens')::bigint,0)),
      sum(COALESCE((usage->>'cache_read_tokens')::bigint,0)),
      sum(COALESCE((usage->>'cache_create_tokens')::bigint,0)), count(*)
    ]::text[] AS counts FROM page
    WHERE usage IS NOT NULL GROUP BY date
  ), tail AS (SELECT id,created_at FROM page ORDER BY ${day?'created_at DESC,id DESC':'id DESC'} LIMIT 1)
    SELECT (SELECT id::text FROM tail) AS cursor,(SELECT created_at::text FROM tail) AS time,count(*)::int AS picked,
    (SELECT COALESCE(jsonb_object_agg(day,counts),'{}') FROM totals) AS days FROM page`,
    params)
  return rows[0] as {cursor:string|null;time:string|null;picked:number;days:Record<string,Counts>}
}

// Only used after the existing atomic snapshot exceeds its budget. All staged
// counts and cursors commit in the same fenced transaction as the job lease.
export async function legacyUsagePage(db:pg.PoolClient,job:LifecycleJob,daemon:string|null,
  progress:LegacyUsageProgress,limit:number,legacyRollups:boolean):Promise<boolean>{
  const op=job.operationId, owner=job.userId, session=job.sessionId
  const checkpoint=async()=>{
    await db.query('UPDATE session_lifecycle_purge_progress SET legacy_usage=$2 WHERE operation_id=$1',[op,progress])
    return false
  }
  if(!progress.captured){
    if(progress.model===undefined){
      const {rows:[identity]}=await db.query("SELECT COALESCE(model,'unknown') AS model,COALESCE(agent_type,'unknown') AS agent FROM sessions WHERE session_id=$1",[session])
      progress.model=identity.model
      progress.agent=identity.agent
    }
    const page=await eventPage(db,session,progress.eventCursor??'0',limit)
    await db.query(`INSERT INTO session_lifecycle_usage_days(operation_id,date,${colList})
      SELECT $1,key::date,${columns.map((_,i)=>`(value->>${i})::bigint`).join(',')} FROM jsonb_each($2::jsonb)
      ON CONFLICT(operation_id,date) DO UPDATE SET
        ${columns.map(c=>`${c}=session_lifecycle_usage_days.${c}+EXCLUDED.${c}`).join(',')}`,[op,page.days])
    progress.eventCursor=page.cursor??progress.eventCursor
    progress.captured=page.picked<limit
    return checkpoint()
  }
  if(daemon===null){
    // Detached sessions contributed to account-wide live totals only. Publish
    // their daily snapshot in one transaction before any event page drains.
    await db.query(`INSERT INTO session_usage_retention_totals(user_id,session_id,daemon_id,agent_type,
      total_tokens,tok_input,tok_output,tok_cache_read,tok_cache_create,detached_days)
      SELECT user_id,session_id,NULL,$3,COALESCE(total_tokens,0),COALESCE(tok_input,0),COALESCE(tok_output,0),
        COALESCE(tok_cache_read,0),COALESCE(tok_cache_create,0),
        (SELECT jsonb_object_agg(date::text,jsonb_build_array(input,output,cache_read,cache_create))
         FROM session_lifecycle_usage_days WHERE operation_id=$4)
      FROM sessions WHERE session_id=$1 AND user_id=$2 ON CONFLICT DO NOTHING`,[session,owner,progress.agent,op])
    return true
  }
  const {rows:[pending]}=await db.query(`SELECT date::text AS day,ARRAY[${colList}]::text[] AS counts,
    date>(now() AT TIME ZONE 'UTC')::date AS future,date=(now() AT TIME ZONE 'UTC')::date AS today FROM session_lifecycle_usage_days
    WHERE operation_id=$1 AND (NOT settled OR
      (needs_past_rollup AND date<(now() AT TIME ZONE 'UTC')::date)) ORDER BY date LIMIT 1`,[op])
  if(!pending){
    if(legacyRollups){
      await db.query(`INSERT INTO token_daily_stats(user_id,daemon_id,model,date,${colList})
        SELECT $2,$3,$4,date,${colList} FROM session_lifecycle_usage_days
        WHERE operation_id=$1 AND date=(now() AT TIME ZONE 'UTC')::date
        ON CONFLICT(user_id,daemon_id,date,model) DO UPDATE SET
          ${columns.map(c=>`${c}=token_daily_stats.${c}+EXCLUDED.${c}`).join(',')}`,
        [op,owner,daemon,progress.model])
    }
    await db.query(`INSERT INTO session_usage_retention_totals(user_id,session_id,daemon_id,agent_type,
        total_tokens,tok_input,tok_output,tok_cache_read,tok_cache_create)
      SELECT user_id,session_id,$2,$3,COALESCE(total_tokens,0),COALESCE(tok_input,0),COALESCE(tok_output,0),
        COALESCE(tok_cache_read,0),COALESCE(tok_cache_create,0) FROM sessions WHERE session_id=$1
      ON CONFLICT DO NOTHING`,[session,daemon,progress.agent])
    return true
  }
  const key=[owner,daemon,progress.model,pending.day]
  const dims='user_id=$1 AND daemon_id=$2 AND model=$3 AND date=$4'
  const publish=async(counts:Counts)=>{
    await db.query(`INSERT INTO token_daily_stats(user_id,daemon_id,model,date,${colList})
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(user_id,daemon_id,date,model)
      DO NOTHING`,
      [...key,...counts])
  }
  const settle=async()=>{
    await db.query(`INSERT INTO session_usage_retention_daily(user_id,daemon_id,model,date,session_id,agent_type,staged,${colList})
      VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [...key,session,progress.agent,...pending.counts])
    await db.query('UPDATE session_lifecycle_usage_days SET settled=true,needs_past_rollup=$3 WHERE operation_id=$1 AND date=$2',
      [op,pending.day,legacyRollups&&(pending.today||pending.future)])
    delete progress.peers
    return checkpoint()
  }
  if(!legacyRollups||pending.future||pending.today)return settle()
  if((await db.query(`SELECT 1 FROM token_daily_stats WHERE ${dims}`,key)).rowCount)return settle()

  // A missing historical rollup includes matching live peers and previously
  // retained sessions. Visit one peer/page at a time, preserving existing rolls.
  const scan:PeerProgress=progress.peers??={day:pending.day,lastPeer:'',cursor:'0',subtotal:zero(),total:pending.counts}
  if(scan.day!==pending.day)throw Error('legacy rollup day changed')
  if(!scan.peer){
    const {rows:[next]}=await db.query(`SELECT session_id FROM (
      (SELECT session_id FROM sessions WHERE user_id=$1 AND daemon_id=$2 AND COALESCE(model,'unknown')=$3
        AND session_id>$5 AND session_id<>$6 ORDER BY session_id LIMIT 1)
      UNION ALL (SELECT session_id FROM session_usage_retention_daily WHERE ${dims}
        AND session_id>$5 AND session_id<>$6 ORDER BY session_id LIMIT 1)
    ) peers ORDER BY session_id LIMIT 1`,[...key,scan.lastPeer,session])
    if(!next){
      await publish(scan.total)
      return settle()
    }
    scan.peer=next.session_id as string
  }
  // If a peer finishes retention between pages, replace its partial sum with
  // the immutable daily snapshot, including when its event bodies are draining.
  const page=await eventPage(db,scan.peer,scan.cursor,limit,pending.day,scan.eventTime)
  const {rows:[state]}=await db.query(`SELECT EXISTS(SELECT 1 FROM sessions WHERE session_id=$5
    AND user_id=$1 AND daemon_id=$2 AND COALESCE(model,'unknown')=$3) AS live,
    (SELECT ARRAY[${colList}]::text[] FROM session_usage_retention_daily WHERE ${dims} AND session_id=$5) AS counts`,
    [...key,scan.peer])
  if(state.counts||!state.live){
    scan.subtotal=state.counts??zero()
  }else{
    scan.subtotal=add(scan.subtotal,page.days[pending.day]??zero())
    if(page.picked===limit){
      scan.cursor=page.cursor!
      scan.eventTime=page.time!
      return checkpoint()
    }
  }
  scan.total=add(scan.total,scan.subtotal)
  scan.lastPeer=scan.peer
  delete scan.peer
  delete scan.eventTime
  scan.cursor='0'
  scan.subtotal=zero()
  return checkpoint()
}

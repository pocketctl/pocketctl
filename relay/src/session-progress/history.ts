import type pg from 'pg'
import {presentedStateSQL} from '../attention-inbox/approval-lifecycle.js'
import { personalTeamBindingSQL } from '../team/personal-session-binding.js'
import { EVENT_BODY_COLUMNS, historySessionSQL, hydratePostgresEventRows, withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { publicSessionPayload } from '../materialization/event-materializer.js'
import { compactReadingRows,streamIdentity,observeCall,type Calls,type Row } from './reading.js'
import { findCompleteForwardReplayBoundary, findCompleteReplayBoundary } from '../replay-page.js'
import { visibleDesktopSession } from '../session-lifecycle/visibility.js'

export type Binding = { id:number, session_id:string, daemon_id:string|null, user_id:number, source:string, agent_type:string, status:string, managed_by_team:boolean }
export async function authorize(pool:Pick<pg.Pool,'query'>, user:number, session:string, host?:string):Promise<Binding|undefined> {
  const row = (await pool.query<Binding>(`SELECT s.id,s.session_id,s.daemon_id,s.user_id,s.source,s.agent_type,s.status,
    ${personalTeamBindingSQL} IS NOT NULL AS managed_by_team
    FROM sessions s WHERE s.session_id=public.native_session_authority($1,$2,NULL)->>'sessionId'
      AND ${historySessionSQL('s','$2')} AND ${visibleDesktopSession('s')}
      AND s.is_subagent IS NOT TRUE AND NOT EXISTS (SELECT FROM deleted_sessions d WHERE d.session_id=s.session_id)
      AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.user_id=s.user_id AND a.session_id=s.session_id AND a.state='denied')`,[session,user])).rows[0]
  if (!row || (host && host!==row.daemon_id)) return
  return row
}
export async function current(pool:pg.Pool, b:Binding) {
  const r=await authorize(pool,b.user_id,b.session_id)
  return r?.id===b.id && r.managed_by_team===b.managed_by_team && r.daemon_id===b.daemon_id && r.source===b.source && r.agent_type===b.agent_type
}
export const columns = `id::text,session_id,event_type,payload,created_at,logical_source_session_id,${EVENT_BODY_COLUMNS}`
export async function hydrate(pool:pg.Pool,b:Binding,rows:any[]){
  return withSessionHistoryScope({userId:b.user_id,authorize:()=>current(pool,b)},async()=>{
    const bodies=await hydratePostgresEventRows(pool,b.session_id,rows)
    return bodies.map(r=>({id:String(r.id),at:r.created_at,type:r.event_type,source:r.logical_source_session_id,payload:publicSessionPayload(r.event_type,r.payload)}))
  })
}
// Restore call identities at a raw page boundary without walking the
// session. A cold call has no call_id in its header, so verify the body.
export async function priorCalls(pool:pg.Pool,b:Binding,rows:Row[]):Promise<Calls>{
  if(!rows.some(row=>row.type==='tool_result' && row.payload.call_id))return []
  const prior=(await pool.query(`SELECT * FROM (SELECT ${columns} FROM events
    WHERE session_id=$1 AND id<$2 AND NOT owner_retired AND (user_id IS NULL OR user_id=$3)
    ORDER BY events.id DESC LIMIT 96) ctx WHERE event_type='tool_call'`,[b.session_id,rows[0].id,b.user_id])).rows
  if(!prior.length)return []
  const calls=new Map<string,string|null>()
  for(const row of await hydrate(pool,b,prior))observeCall(calls,row)
  return [...calls]
}

export const decimal=(id:unknown):id is string=>typeof id==='string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id)<=9223372036854775807n
const requestTypes = "('approval_request','question_request','mcp_elicitation_request','interactive_prompt')"
export async function around(pool:pg.Pool, user:number, session:string, q:Record<string,string>) {
  if (Object.values(q).some(x=>typeof x!=='string'||x.length>512||x.includes('\0'))) return
  const b=await authorize(pool,user,session,q.daemon_id)
  if(!b || (q.row && String(b.id)!==q.row))return
  const id=b.session_id
  let target=q.event_id
  if(!target && q.native_event_id){
    const found=await pool.query(`SELECT id::text FROM events WHERE session_id=$1 AND COALESCE(payload,body_header)?'event_id'
      AND left(COALESCE(payload,body_header)->>'event_id',512)=$2 AND COALESCE(payload,body_header)->>'event_id'=$2
      AND NOT owner_retired AND (user_id=$3 OR user_id IS NULL) LIMIT 2`,[id,q.native_event_id,user])
    if(found.rows.length!==1)return
    target=found.rows[0].id
  }
  if(!target && (q.request_id || q.turn_id)) {
    const key=q.request_id?'request_id':'turn_id'
    const condition=q.request_id?'event_type IN '+requestTypes:"event_type='turn_status' AND payload->>'turn_status' IN ('completed','failed','interrupted','abandoned')"
    // Legacy links without an event id are only safe for unique source identities.
    const found=await pool.query(`SELECT id::text FROM events WHERE session_id=$1 AND ${condition}
      AND left(payload->>'${key}',512)=$2 AND payload->>'${key}'=$2 AND NOT owner_retired AND (user_id=$3 OR user_id IS NULL) LIMIT 2`,[id,q.request_id||q.turn_id,user])
    if(found.rows.length!==1)return
    target=found.rows[0].id
  }
  if(!decimal(target))return
  // Isolate the two authorized owner scopes before merging the reverse page.
  // A single OR can make PostgreSQL walk the global id index on sparse sessions.
  const side=async (back:boolean)=>{
    const order=back?'DESC':'ASC'
    const predicate=`session_id=$1 AND NOT owner_retired AND id ${back?'<=':'>'} $2`
    const rows=(await pool.query(back?`SELECT * FROM (
        (SELECT e.id AS cursor,${columns} FROM events e WHERE ${predicate} AND user_id=$3
          ORDER BY e.id DESC LIMIT 96)
        UNION ALL
        (SELECT e.id AS cursor,${columns} FROM events e WHERE ${predicate} AND user_id IS NULL
          ORDER BY e.id DESC LIMIT 96)
      ) scoped ORDER BY cursor DESC LIMIT 96`:
      `SELECT ${columns} FROM events WHERE ${predicate} AND (user_id IS NULL OR user_id=$3)
        ORDER BY events.id ${order} LIMIT 96`,[id,target,user])).rows
    const events=await hydrate(pool,b,rows)
    const end=back?findCompleteReplayBoundary(events,12):findCompleteForwardReplayBoundary(events,12)
    const part=events.slice(0,end?end.endIndex+1:events.length<96?events.length:12)
    return {part:back?part.reverse():part,partial:!end&&rows.length>=96,more:part.length<rows.length,next:events[part.length]?.id??null}
  }
  const before=await side(true),after=await side(false)
  const rows=[...before.part,...after.part]
  const hit=rows.find(e=>e.id===target)
  const kind=hit?.type==='approval_request'?'approval':hit?.type==='question_request'?'question':undefined
  if(!hit || q.kind && q.kind!==kind || q.request_id && (hit.payload.request_id!==q.request_id ||
      !['approval_request','question_request','mcp_elicitation_request','interactive_prompt'].includes(hit.type)) ||
      q.turn_id && hit.payload.turn_id!==q.turn_id || q.native_event_id && hit.payload.event_id!==q.native_event_id)return
  const calls=await priorCalls(pool,b,rows)
  let items=compactReadingRows(rows,calls)
  // A late gap fill may lie beyond the visual page. Seek proof for just
  // the selected stream; never widen the displayed interval or its cursor.
  if(hit.payload.streaming===true && typeof hit.payload.stream_id==='string' &&
     items.some(item=>item.partial && item.ids.includes(target!))){
    const fragments=(await pool.query(`WITH nearby AS MATERIALIZED (
      (SELECT id FROM events WHERE session_id=$1 AND id<=$2 ORDER BY id DESC LIMIT 4096)
      UNION ALL
      (SELECT id FROM events WHERE session_id=$1 AND id>$2 ORDER BY id LIMIT 4096)
    ) SELECT ${columns} FROM events WHERE session_id=$1 AND id IN (SELECT id FROM nearby)
      AND NOT owner_retired AND (user_id IS NULL OR user_id=$3) AND event_type=$4
      AND COALESCE(payload,body_header)->>'stream_id'=$5 ORDER BY events.id LIMIT 257`,
      [id,target,user,hit.type,hit.payload.stream_id])).rows
    if(fragments.length && fragments.length<=256){
      const identity=streamIdentity(hit)
      const parts=(await hydrate(pool,b,fragments)).filter(r=>streamIdentity(r)===identity)
      const [complete]=compactReadingRows(parts,calls)
      if(complete && !complete.partial && complete.ids.includes(target)){
        const first=items.findIndex(item=>item.ids.includes(target!))
        items=items.flatMap((item,index)=>index===first?[{...complete,row:{...complete.row,id:hit.id}}]:
          streamIdentity(item.row)===identity?[]:[item])
      }
    }
  }
  const selected=items.find(item=>item.ids.includes(target))
  if(!selected)return
  let bytes=0
  const events=items.map(item=>{
    const e=item.row
    const payload=e.payload
    const text=e.type==='agent_file_change'?[payload.path,payload.move_path,payload.diff].filter(Boolean).join('\n'):payload.text??payload.output??payload.result??payload.question??payload.questions??payload.command??payload.message??payload.items??payload.plan??payload.changes??payload.turn_status??payload.input
    const raw=typeof text==='string'?text:JSON.stringify(text??'')
    const body=raw.slice(0,item===selected?32768:2048)
    bytes+=Buffer.byteLength(body)
    const truncated=item.partial || raw.length>body.length
    return {id:e.id,type:e.type,at:e.at,text:body,truncated,turn_id:payload.turn_id,request_id:payload.request_id,
      native_event_id:payload.event_id,stream_id:payload.stream_id,key:truncated?null:item.reading}
  })
  // Resolution is about this precise event, even when reached by native key or event ID.
  const request=hit.payload.request_id
  const state=request?(await pool.query(`SELECT
      CASE WHEN i.state='resolved' AND i.resolution->>'reason'='user_requested' THEN 'canceled'
           ELSE ${presentedStateSQL} END AS state,
      i.revision::text,i.item_id FROM attention_items i JOIN sessions s USING (user_id,daemon_id,session_id)
      WHERE i.user_id=$1 AND i.daemon_id=$2 AND i.session_id=$3 AND i.request_id=$4 AND i.source_event_id=$5`,
    [user,b.daemon_id,id,request,target])).rows[0]:undefined
  if(!await current(pool,b))return
  const interaction=request && kind && state ? {
    id:target,kind,request_id:request,key:hit.payload.event_id,turn_id:hit.payload.turn_id,
    item_id:state.item_id,revision:state.revision,state:state.state,
  }:undefined
  return {session_id:id,row:String(b.id),daemon_id:b.daemon_id,target:selected.row.id,events,interaction,state:state?.state,revision:state?.revision,
    before:before.more?events[0]?.id:null,after:after.more?events.at(-1)?.id:null,next:after.next,coverage:before.partial||after.partial||events.some(e=>e.truncated)||bytes>256*1024?'partial':'complete'}
}

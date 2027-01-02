import type pg from 'pg'
import {liveInteractionSQL,personalItemSQL,presentedStateSQL} from '../attention-inbox/approval-lifecycle.js'
import {attentionInboxConfig} from '../attention-inbox/config.js'
import {columns, current, decimal, hydrate, type Binding} from './history.js'
import {summarize} from './summary.js'

// Don't load all pages or join tool bodies onto the session list. The left overlap
// supplies plan baselines, stream starts and commands issued before leaving.
async function page(db:pg.Pool,b:Binding,low:string,high:string,limit:number){
  const headers=(await db.query(`SELECT id::text, pg_column_size(payload) AS bytes,body_storage
    FROM events WHERE session_id=$1 AND id>$2 AND id<=$3 AND NOT owner_retired AND (user_id IS NULL OR user_id=$4)
    ORDER BY events.id DESC LIMIT $5`,[b.session_id,low,high,b.user_id,limit+1])).rows
  let total=0
  const ids=headers.slice(0,limit).filter(h=>{
    const bytes=h.bytes??32768
    if(bytes>512*1024 || total+bytes>3*1024*1024)return false
    total+=bytes
    return true
  }).map(h=>h.id)
  const partial=headers.length!==ids.length
  if(!ids.length)return {events:[],partial}
  const rows=(await db.query(`SELECT ${columns} FROM events WHERE session_id=$1 AND id=ANY($2::bigint[])
    AND NOT owner_retired AND (user_id=$3 OR user_id IS NULL) ORDER BY events.id`,[b.session_id,ids,b.user_id])).rows
  try{
    const events=await hydrate(db,b,rows)
    return {events,partial:partial||ids.length!==events.length}
  }catch(err){
    // A missing archive isn't proof there was no activity. Retry only authorized hot rows.
    if(!rows.some(r=>r.body_storage==='cold') || !await current(db,b))throw err
    return {events:await hydrate(db,b,rows.filter(r=>r.body_storage!=='cold' && r.payload)),partial:true}
  }
}
const pendingLimit=32
async function outstanding(db:pg.Pool,b:Binding){
  if(b.managed_by_team || b.source==='observer'||b.agent_type==='codex-desktop'||attentionInboxConfig().mode!=='on')return []
  // The Inbox title is fixed English UI copy. Only project a bounded source
  // question/tool, never the whole context, command arguments or options.
  const items=await db.query(`SELECT i.kind,i.request_id,i.source_event_id::text AS id,i.revision::text AS revision,
      e.payload->>'event_id' AS key,i.item_id,left(CASE
        WHEN i.kind='question' AND jsonb_typeof(i.context#>'{questions,0,question}')='string'
          THEN i.context#>>'{questions,0,question}'
        WHEN i.kind='approval' AND jsonb_typeof(i.context->'tool')='string'
          THEN i.context->>'tool'
        ELSE '' END,140) AS title, ${presentedStateSQL} AS state, e.payload->>'turn_id' AS turn_id
    FROM sessions s JOIN attention_items i USING(user_id,daemon_id,session_id)
    JOIN events e ON e.id=i.source_event_id AND e.session_id=i.session_id
    WHERE s.id=$1 AND s.user_id=$2 AND i.state IN ('open','submitting','snoozed','result_unknown')
      AND ${personalItemSQL} AND (${liveInteractionSQL} OR (${presentedStateSQL}) IN ('submitting','result_unknown'))
    ORDER BY CASE (${presentedStateSQL}) WHEN 'open' THEN 0 WHEN 'result_unknown' THEN 1 WHEN 'submitting' THEN 2 ELSE 3 END,
      i.updated_at DESC,i.item_id LIMIT $3`,[b.id,b.user_id,pendingLimit+1])
  return items.rows
}
export async function changes(db:pg.Pool,b:Binding,v:any,q:Record<string,string>){
  if(v.state==='hidden')return
  const through=q.through||v.frozen
  if(through!==v.frozen && through!==v.offered && through!==v.displayed)return
  // A returning daemon republishes discovery and metadata. These update
  // the transport cursor, not the set of work facts beyond frozen U.
  const hasLater=()=>db.query(`SELECT 1 FROM events WHERE session_id=$1 AND id>$2
    AND event_type NOT IN ('session_discovered','session_meta')
    AND NOT owner_retired AND (user_id IS NULL OR user_id=$3) LIMIT 1`,[b.session_id,through,b.user_id])
  if(q.live==='1'){
    const [pending,tail]=await Promise.all([outstanding(db,b),hasLater()])
    if(!await current(db,b))return
    return {ref:v.ref,pending:pending.slice(0,pendingLimit),pending_truncated:pending.length>pendingLimit,
      newer:!!tail.rowCount}
  }
  if(through===v.offered&&through!==v.frozen){
    const saved=await db.query(`UPDATE session_view_checkpoints SET displayed=GREATEST(displayed,$2)
       WHERE ref=$1 AND state<>'hidden' AND offered=$2 RETURNING displayed`,[v.ref,through])
    if(saved.rows[0]?.displayed!==through)return
  }
  if(!decimal(through)&&through!=='0')return
  const base=v.start_id||'0'
  const baseline=base!=='0'?await page(db,b,'0',base,96):{events:[],partial:false}
  const range=await page(db,b,base,through,320)
  const missing=(base!=='0' && baseline.events.at(-1)?.id!==base)||
    (through!==base && range.events.at(-1)?.id!==through)
  const summary=summarize([...baseline.events,...range.events],v.start_id,range.partial||missing)
  const pending=await outstanding(db,b)
  const tail=await hasLater()
  if(!await current(db,b))return
  return {session_id:b.session_id,row:String(b.id),ref:v.ref,basis:v.basis,left:v.left_at,returned:v.returned_at,
    through,from:v.start_id,newer:!!tail.rowCount,...summary,pending:pending.slice(0,pendingLimit),
    // Keep the combined flag for older clients. Historical coverage stays
    // frozen even when the live request list later drops below the limit.
    pending_truncated:pending.length>pendingLimit,history_partial:summary.partial,
    partial:summary.partial||pending.length>pendingLimit}
}

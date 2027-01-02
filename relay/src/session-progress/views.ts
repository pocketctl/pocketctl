import type pg from 'pg'
import { EVENT_BODY_COLUMNS } from '../session-history/postgres-reader.js'
import { originalID,streamIdentity,scanRows,type Scan,type Row } from './reading.js'
import {authorize,current,decimal,hydrate,priorCalls,type Binding} from './history.js'
import {changes} from './changes.js'
import {recentResults} from './results.js'
import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify'

type Runner=(req:FastifyRequest,res:FastifyReply,fn:(user:number)=>Promise<unknown>)=>Promise<unknown>
type DB=Pick<pg.Pool,'query'>
const validRef=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const identity=(b:Binding)=>[b.user_id,b.id,b.daemon_id]
const scope='user_id=$1 AND session_row=$2 AND daemon_id IS NOT DISTINCT FROM $3'
async function tail(db:DB,b:Binding):Promise<string>{
  return (await db.query(`SELECT id::text FROM events WHERE session_id=$1 AND NOT owner_retired
    AND (user_id IS NULL OR user_id=$2) ORDER BY events.id DESC LIMIT 1`,[b.session_id,b.user_id])).rows[0]?.id??'0'
}

export async function lookupView(db:DB,b:Binding,ref:unknown){
  if(!validRef(ref))return
  return (await db.query(`SELECT * FROM session_view_checkpoints WHERE ${scope} AND ref=$4
    AND touched>now()-interval '2 days'`,[...identity(b),ref])).rows[0]
}
async function position(db:DB,b:Binding){
  return (await db.query(`SELECT read_id::text FROM session_read_positions WHERE ${scope}`,identity(b))).rows[0]?.read_id??null
}
// A scan cursor is scoped to one view and the observed account R. It is
// neither a client claim nor an acknowledgement. Re-read the page that
// offered candidates on submission. Advance only over pages with none.
const readFields=['event_id','stream_id','turn_id','call_id','tool','part_id','message_id',
  'byte_offset','chunk_seq','total_bytes','final','streaming','agent_id','actor_scope',
  'content_class','is_subagent','resync']
const projected=readFields.map(name=>"'"+name+"',e.payload->'"+name+"'").join(',')
const fragment=`CASE event_type
  WHEN 'agent_text' THEN payload->'text'
  WHEN 'tool_result' THEN payload->'output'
  WHEN 'agent_file_change' THEN payload->'diff' END`
async function nextMessages(pool:pg.Pool,b:Binding,start:string|null,v:any){
  const base=start??'0'
  // V2 used global ID adjacency and could checkpoint a half-appended
  // fragment on overflow. A format change replays from R, never resets R.
  const scan:Scan=v.read_scan?.format===3 && v.read_scan.base===base && Array.isArray(v.read_scan.streams)
    ? structuredClone(v.read_scan) : {base,through:base,calls:[],streams:[],pending:[]}
  if(scan.streams.length||scan.pending.length){
    const runs=scan.streams.flatMap(s=>s.runs??[])
    if(runs.length){
      // Recheck the exact retained IDs, including interior deletions. Only
      // the count crosses the wire. Rehydrate bodies solely for replays below.
      const count=await pool.query(`SELECT count(*)::int AS n
        FROM jsonb_to_recordset($2::jsonb) r(id bigint,step bigint,count int,ids bigint[])
        CROSS JOIN LATERAL generate_series(0,r.count-1) i
        JOIN events e ON e.id=CASE WHEN r.ids IS NULL THEN r.id+i*r.step ELSE r.ids[i+1] END
        WHERE e.session_id=$1 AND NOT e.owner_retired AND (e.user_id IS NULL OR e.user_id=$3)`,
        [b.session_id,JSON.stringify(runs),b.user_id])
      if(count.rows[0].n!==runs.reduce((sum,r)=>sum+r.count,0))return {messages:[],scanning:false,blocked:true}
    }
    // A persisted scan has no authority once a retained proof is removed.
    const ids=[...new Set([...scan.pending.map(item=>item.id),
      ...scan.streams.flatMap(stream=>[stream.first,...stream.recent.map(f=>f.id),...stream.waiting.map(f=>f.id)])])]
    const check=await pool.query(`SELECT id FROM events WHERE session_id=$1 AND id=ANY($2::bigint[])
      AND NOT owner_retired AND (user_id IS NULL OR user_id=$3)`,[b.session_id,ids,b.user_id])
    if(check.rowCount!==ids.length)return {messages:[],scanning:false,blocked:true}
  }
  const rows=(await pool.query(`SELECT e.id::text,e.session_id,e.event_type,e.logical_source_session_id,${EVENT_BODY_COLUMNS},
      CASE WHEN e.payload IS NOT NULL THEN jsonb_build_object(${projected}) END AS payload,
      CASE WHEN streaming AND COALESCE(jsonb_typeof(piece),'string')='string' THEN octet_length(COALESCE(piece#>>'{}','')) END AS bytes,
      CASE WHEN streaming THEN encode(sha256(convert_to(COALESCE(piece#>>'{}',''),'UTF8')),'hex') END AS fingerprint
    FROM (SELECT *,payload->>'streaming'='true' AS streaming,${fragment} AS piece FROM events
      WHERE session_id=$1 AND id>$2 AND id<=$3 AND NOT owner_retired AND (user_id IS NULL OR user_id=$4)
      ORDER BY id LIMIT 256) e ORDER BY e.id`,[b.session_id,scan.through,v.offered,b.user_id])).rows
  // Cold headers contain offsets but no body, call id or complete visibility
  // metadata. Use the authorized, bounded P3 reader for those records.
  const cold=rows.filter(row=>row.body_storage==='cold')
  const bodies=new Map<string,any>()
  if(cold.length){
    try{
      for(const row of await hydrate(pool,b,cold))bodies.set(row.id,row.payload)
    }catch(err){
      if(!await current(pool,b))throw err
      // Do not hide the entire view or read through a missing object.
      return {messages:[],scanning:false,blocked:true}
    }
  }
  const page:Row[]=rows.map(row=>({
    id:row.id,type:row.event_type,source:row.logical_source_session_id,
    payload:bodies.get(row.id)??row.payload,
    ...(row.fingerprint?{proof:{length:row.bytes,hash:row.fingerprint}}:{})
  }))
  if(scan.through===base && start)scan.calls=await priorCalls(pool,b,page)
  const before=scan.through
  // Include the current page as an earlier fragment may be evicted during this pass.
  const originals=new Map(page.map(r=>[r.id,r]))
  const ids=new Set<string>()
  for(const row of page){
    const stream=scan.streams.find(s=>s.identity===streamIdentity(row))
    if(stream && Number.isSafeInteger(row.payload.chunk_seq)){
      const id=originalID(stream,row.payload.chunk_seq) ?? stream.recent.concat(stream.waiting).find(f=>f.seq===row.payload.chunk_seq)?.id
      if(id)ids.add(id)
    }
  }
  if(ids.size){
    const old=await pool.query(`SELECT id::text,session_id,event_type,logical_source_session_id,payload,${EVENT_BODY_COLUMNS}
      FROM events WHERE session_id=$1 AND id=ANY($2::bigint[]) AND NOT owner_retired AND (user_id IS NULL OR user_id=$3)`,
      [b.session_id,[...ids],b.user_id])
    try{
      for(const row of await hydrate(pool,b,old.rows))originals.set(row.id,row)
    }catch(err){
      if(!await current(pool,b))throw err
      return {messages:[],scanning:false,blocked:true}
    }
  }
  const {messages,blocked}=scanRows(scan,page,originals)
  // Failed append can mutate its in-memory reorder buffer. Never persist that
  // state. Also bound aggregate checkpoint space for hostile sparse streams.
  if(!blocked && !messages.length && before!==scan.through){
    if(Buffer.byteLength(JSON.stringify(scan))>2*1024*1024)return {messages:[],scanning:false,blocked:true}
    // Losing a race with another poll may repeat work, never skip ahead.
    await pool.query(`UPDATE session_view_checkpoints SET read_scan=$5
      WHERE ${scope} AND ref=$4 AND read_scan IS NOT DISTINCT FROM $6::jsonb`,
      [...identity(b),v.ref,{...scan,format:3},v.read_scan])
  }
  return {messages,blocked:blocked||!!scan.pending.length&&BigInt(scan.through)>=BigInt(v.offered),scanning:!blocked && !messages.length && before!==scan.through && BigInt(scan.through)<BigInt(v.offered)}
}
async function open(pool:pg.Pool,b:Binding,visit:unknown){
  if(typeof visit!=='string'||!/^[a-zA-Z0-9_-]{4,100}$/.test(visit))return
  const args=identity(b)
  // Reap stale tabs in bounded batches. Never drop an account read cursor with a view.
  await pool.query(`DELETE FROM session_view_checkpoints WHERE ref IN
    (SELECT ref FROM session_view_checkpoints WHERE user_id=$1 AND session_row=$2
      AND touched<now()-interval '2 days' LIMIT 32)`,args.slice(0,2))
  // Receipt time is liveness, not view order. A delayed hide never
  // constitutes a foreground interaction on the older device.
  const prior=(await pool.query(`SELECT *, EXISTS(
      SELECT 1 FROM session_view_checkpoints WHERE ${scope} AND state='active'
        AND touched>now()-interval '90 seconds' AND COALESCE(last_interaction,returned_at)>=now()-interval '3 minutes'
    ) AS concurrent,
      COALESCE(last_interaction,returned_at)<now()-interval '3 minutes' AS idle,
      touched-(CASE WHEN synced=frozen THEN returned_at
        ELSE COALESCE(last_offer_at,returned_at) END)>interval '3 minutes' AS delayed
    FROM session_view_checkpoints WHERE ${scope} AND state<>'opening' AND synced IS NOT NULL
    ORDER BY COALESCE(last_interaction,returned_at) DESC, returned_at DESC LIMIT 1`,args)).rows
  const read=await position(pool,b)
  const last=prior[0]
  const concurrent=last?.concurrent
  const explicit= last?.state==='hidden' && !concurrent && !last.delayed
  const basis=explicit?'away':last?.idle && last.interaction_id?'interaction':last?'view':read?'read':'recent'
  const high=await tail(pool,b)
  const from=basis==='interaction'?last.interaction_id:last?.synced??read
  const v=(await pool.query(`INSERT INTO session_view_checkpoints(user_id,session_row,daemon_id,visit,start_id,frozen,offered,basis,left_at)
    VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8)
    ON CONFLICT(user_id,session_row,visit) DO UPDATE SET visit=excluded.visit
      WHERE session_view_checkpoints.daemon_id IS NOT DISTINCT FROM excluded.daemon_id
    RETURNING *`,[...args,visit,from,high,basis,explicit?last.touched:null])).rows[0]
  return v
}
function acceptedOverlap(v:any,read:string|null,messages:{id:string,key:string|null,commit?:string|null}[]){
  const stored=v.read_seen
  if(stored?.base!==(read??'0') || !Array.isArray(stored?.keys) ||
    stored.keys.some((key:string,i:number)=>key!==messages[i]?.key))return []
  return stored.keys as string[]
}
async function advance(pool:pg.Pool,b:Binding,v:any,body:any){
  const start=await position(pool,b)
  let next=body.through
  if(body.explicit!==true){
    if(start && !(await pool.query('SELECT 1 FROM events WHERE session_id=$1 AND id=$2 AND NOT owner_retired',[b.session_id,start])).rowCount)return
    const seen=body.seen
    if(!Array.isArray(seen)||!seen.length||seen.length>48||seen.some(k=>typeof k!=='string'||!k))return
    const {messages:expected}=await nextMessages(pool,b,start,v)
    const keys=[...acceptedOverlap(v,start,expected),...seen]
    if(new Set(keys).size!==keys.length || keys.some((k,i)=>expected[i]?.key!==k || expected.some((m,j)=>m.key===k&&j!==i)))return
    const last=expected[keys.length-1]
    if(last.commit===null){
      const saved=await pool.query(`UPDATE session_view_checkpoints SET read_seen=$5
        WHERE ${scope} AND ref=$4 AND read_seen IS NOT DISTINCT FROM $6::jsonb`,
        [...identity(b),v.ref,{base:start??'0',keys},v.read_seen])
      if(!saved.rowCount)return
      v.read_seen={base:start??'0',keys}
      return start??null
    }
    next=last.commit??last.id
  }
  if(!decimal(next)||BigInt(next)>BigInt(v.offered))return
  if(body.explicit===true && ![v.offered,v.frozen].includes(next))return start && BigInt(next)<=BigInt(start)?start:undefined
  const r=await pool.query(`INSERT INTO session_read_positions(user_id,session_row,daemon_id,read_id)
    SELECT $1,$2,$3::varchar,e.id FROM events e JOIN sessions s ON s.session_id=e.session_id
    WHERE s.user_id=$1 AND s.id=$2 AND s.daemon_id IS NOT DISTINCT FROM $3 AND e.id=$4
    AND NOT e.owner_retired AND (e.user_id=$1 OR e.user_id IS NULL)
    AND s.content_state NOT IN ('deleting','deleted')
    AND ($5::boolean OR COALESCE((SELECT read_id FROM session_read_positions WHERE ${scope}),0)=$6)
    ON CONFLICT(user_id,session_row) DO UPDATE SET read_id=GREATEST(session_read_positions.read_id,EXCLUDED.read_id),updated_at=now()
    WHERE session_read_positions.daemon_id IS NOT DISTINCT FROM EXCLUDED.daemon_id
    RETURNING read_id::text`,[...identity(b),next,body.explicit===true,start||0])
  return r.rows[0]?.read_id
}
export function registerViews(app:FastifyInstance,pool:pg.Pool,run:Runner,broadcast:(user:number,data:object)=>void){
  const wrap=(req:FastifyRequest,res:FastifyReply,fn:(uid:number)=>Promise<unknown>)=>run(req,res,async uid=>{
    res.header('Cache-Control','private, no-store')
    if(process.env.SESSION_CONTINUITY!=='off'){
      const result=await fn(uid)
      if(result!==undefined)return result
    }
    res.code(404);return {error:'unavailable'}
  })
  app.get('/api/sessions/:id/changes',(req,res)=>wrap(req,res,async user=>{
    const q=req.query as Record<string,string>
    const b=await authorize(pool,user,(req.params as any).id,q.daemon_id)
    if(!b)return
    const v=await lookupView(pool,b,q.ref)
    if(!v)return
    return changes(pool,b,v,q)
  }))
  app.get('/api/session-results',(req,res)=>wrap(req,res,u=>recentResults(pool,u,req.query as any)))
  app.get('/api/session-returns/:ref',(req,res)=>wrap(req,res,u=>recentResults(pool,u,{},(req.params as any).ref)))
  for(const op of ['view/open','view/checkpoint','view/status','read-progress']){
    app.post('/api/sessions/:id/'+op,(req,res)=>wrap(req,res,async user=>{
      const body=req.body as any
      if(!body || typeof body!=='object')return
      const b=await authorize(pool,user,(req.params as any).id,body.daemon_id)
      if(!b)return
      const v=op==='view/open'?await open(pool,b,body.visit):await lookupView(pool,b,body.ref)
      if(!v || body.visit && body.visit!==v.visit)return
      const stale=()=>{res.code(409);return {error:'stale_view'}}
      if(op==='view/checkpoint'){
        if(!['hidden','active'].includes(body.state)||!Number.isSafeInteger(body.version)||body.version<1)return stale()
        if(body.synced!==v.offered && body.synced!==v.frozen)return stale()
        const observed=body.interaction_synced??body.synced
        const acted=body.interacted===true && body.state==='active' &&
          (observed===v.frozen||observed===v.offered) && BigInt(observed)<=BigInt(body.synced)
        const r=await pool.query(`UPDATE session_view_checkpoints SET state=$5,version=$6,touched=clock_timestamp(),
          synced=GREATEST(synced,$7),last_interaction=CASE WHEN $8 THEN GREATEST(last_interaction,
            CASE WHEN $9=frozen THEN returned_at WHEN $9=offered THEN last_offer_at END) ELSE last_interaction END,
          interaction_id=CASE WHEN $8 AND $9 IN (frozen,offered) THEN GREATEST(interaction_id,$9) ELSE interaction_id END
          WHERE ${scope} AND ref=$4 AND version<$6 AND state<>'hidden' AND $7 IN (frozen,offered) RETURNING version`,
          [...identity(b),v.ref,body.state,body.version,body.synced,acted,acted?observed:null])
        return r.rowCount?{ok:true}:stale()
      }
      let read=await position(pool,b)
      if(op==='read-progress'){
        if(v.state==='hidden')return stale()
        read=await advance(pool,b,v,body)
        if(read===undefined)return stale()
        broadcast(user,{type:'session_read_changed',session_id:b.session_id})
      }
      if(op==='view/status'){
        v.offered=(await pool.query(`UPDATE session_view_checkpoints SET offered=GREATEST(offered,$5),
          last_offer_at=CASE WHEN $5>offered THEN clock_timestamp() ELSE last_offer_at END
          WHERE ${scope} AND ref=$4 RETURNING offered`,[...identity(b),v.ref,await tail(pool,b)])).rows[0]?.offered
        if(!v.offered)return
      }
      const {messages,scanning,blocked}=await nextMessages(pool,b,read,v)
      if(!await current(pool,b))return
      return {session_id:b.session_id,row:String(b.id),daemon_id:b.daemon_id,ref:v.ref,from:v.start_id,through:v.frozen,
        latest:v.offered,returned:v.returned_at,left:v.left_at,basis:v.basis,read,messages:messages.slice(acceptedOverlap(v,read,messages).length).slice(0,48).map(({id,key})=>({id,key})),scanning,blocked,team:b.managed_by_team}
    }))
  }
}

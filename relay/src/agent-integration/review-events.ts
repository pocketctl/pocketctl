import { createHash } from 'node:crypto'
import type pg from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { sampleRemoteReview, type RemoteBinding, type RemoteReader } from './remote-review.js'
import { EVENT_BODY_COLUMNS, historySessionSQL, hydratePostgresEventRows,
  inheritPostgresHistoryBodyReader, withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { isCollaborationManagedSession } from '../team/personal-session-binding.js'
import { digest } from './im-repository.js'
import { ReviewNotes, reviewAllowed, type Authorization, type Endpoint, type ReviewDelivery, type ReviewPorts } from './review-notes.js'

const sha=(s:string)=>createHash('sha256').update(s)
const short=(s:string)=>sha(s).digest('hex').slice(0,16)

// Mirrors internal/turn.LogicalTurnID and managed Codex projection.finalText.
// A native event key binds the target, native turn, item and exact final bytes.
function nativeFinal(session:string,sourceTurn:string,p:Record<string,unknown>) {
  if (typeof p.text!=='string'||typeof p.part_id!=='string'||!p.part_id||
      typeof p.event_id!=='string'||p.content_hash!==short(p.text)) return false
  const part=short([session,sourceTurn,p.part_id,'agent_text'].join('\x00'))
  return /^codex:[0-9]+:part:/.test(p.event_id) &&
    p.event_id.split(':').slice(2).join(':')==='part:'+part+':final:'+p.content_hash
}

type DB = pg.PoolClient
export type ReadCodexFinal = (db:pg.Pool|DB,input:{
  user:number;host:string;session:string;row:string;event:string;turn:string;native:string
  authorize:()=>Promise<boolean>
})=>Promise<string|null>

function finalInput(user:number,p:Endpoint,event:string,turn:string,native:string,authorize:()=>Promise<boolean>) {
  return {user,host:p.daemon_id,session:p.session_id,row:p.row,event,turn,native,authorize}
}
type Inspect = (db:DB,user:number,delivery:ReviewDelivery)=>Promise<Omit<Authorization,'record'|'userId'>|null>

// E resolves the original dispatch lease and rechecks both live grants and runtime
// instances, including non-escalation throughout execution. No HTTP proof input.
export function reviewAuthorization(inspect:Inspect):ReviewPorts['authorize'] {
  return async (db,user,request)=>{
    const journal=await db.query(`SELECT record,source_row FROM session_handoffs
      WHERE user_id=$1 AND request_id=$2 FOR SHARE`,[user,request])
    const r:ReviewDelivery=journal.rows[0]?.record
    if (!r || !reviewAllowed(r) || r.request_id!==request || journal.rows[0].source_row!==r.source.row ||
        r.runtime!==r.target.revision || r.daemon_id!==r.target.daemon_id) return null
    const proof=await inspect(db,user,structuredClone(r))
    return proof ? {...proof,userId:user,record:r} : null
  }
}

async function personal(db:DB,user:number,p:Endpoint,peer?:RemoteBinding['source']) {
  const row=await db.query(`SELECT d.registration_id,d.status FROM sessions s JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
    WHERE ${historySessionSQL('s','$1')} AND s.id=$2 AND s.session_id=$3 AND s.daemon_id=$4
    AND s.is_subagent IS NOT TRUE AND NOT EXISTS (SELECT FROM deleted_sessions x WHERE x.session_id=s.session_id)
    AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.user_id=s.user_id AND a.session_id=s.session_id AND a.state='denied')
    AND s.archived_at IS NULL AND s.agent_type='codex' AND s.control_mode='managed'
    AND s.source IN ('terminal','daemon') FOR SHARE OF s,d`,[user,p.row,p.session_id,p.daemon_id])
  if (row.rowCount!==1 || await isCollaborationManagedSession(db,user,p.session_id)) throw Error('denied')
  // The DB activation can precede the Router map swap. Compare against
  // this read's registrations, never the historical delivery sockets.
  // The final fence holds the same daemon rows through COMMIT.
  if (peer && (row.rows[0].status!=='online' || row.rows[0].registration_id!==peer.connection))
    throw Error('remote_changed')
}

type RemoteFence = (user:number,record:ReviewDelivery)=>{binding:RemoteBinding}
async function lockJournal(db:DB,user:number,r:ReviewDelivery,remote?:RemoteFence) {
  // Also enforce exact journal identity when E supplies its own authorize callback.
  const entry=await db.query(`SELECT record FROM session_handoffs WHERE user_id=$1 AND request_id=$2
    AND source_row=$3 AND record @> $4::jsonb FOR SHARE`,[user,r.request_id,r.source.row,r])
  const stored:ReviewDelivery=entry.rows[0]?.record
  if (!stored || !reviewAllowed(stored) || stored.runtime!==r.target.revision ||
      stored.daemon_id!==r.target.daemon_id || stored.refs.length!==r.refs.length ||
      (!remote && stored.source.daemon_id!==stored.target.daemon_id)) throw Error('journal')
  const binding=remote?.(user,stored).binding
  if (stored.create_request_id) {
    const created=await db.query(`SELECT record FROM session_handoffs WHERE user_id=$1 AND request_id=$2
      AND source_row=$3 FOR SHARE`,[user,stored.create_request_id,r.source.row])
    const c=created.rows[0]?.record
    const same=(a:Endpoint,b:Endpoint)=>a?.row===b.row && a.session_id===b.session_id && a.daemon_id===b.daemon_id
    if (c?.operation!=='create'||c.phase!=='created'||c.mode!=='review'||c.request_id!==stored.create_request_id||
        !same(c.source,r.source)||!same(c.target,r.target)) throw Error('creation')
  }
  await personal(db,user,r.source,binding?.source)
  await personal(db,user,r.target,binding?.target)
  return stored
}

// Compare the exact row versions before the second native read and again
// under share locks. No cold-body hydration, runtime calls or Git in commit.
async function eventFence(db:DB,auth:Authorization,turn:string,remote?:RemoteFence) {
  const {record:r,userId:user}=auth
  const stored=await lockJournal(db,user,r,remote)
  const journal=await db.query('SELECT xmin::text AS version FROM session_handoffs WHERE user_id=$1 AND request_id=$2 FOR SHARE',[user,r.request_id])
  if (journal.rowCount!==1) throw Error('journal')
  const refs=stored.refs
  if (refs.length>7) throw Error('material')
  const rows=await db.query(`SELECT id::text,xmin::text AS version,session_id,
      public.native_session_authority(logical_source_session_id,$1,NULL) AS authority
    FROM events WHERE user_id=$1 AND NOT owner_retired AND (
      (session_id=$2 AND (id=ANY($3::bigint[]) OR
        (event_type IN ('agent_text','turn_status') AND COALESCE(payload,body_header)->>'turn_id'=ANY($4::text[]))))
      OR (session_id=$5 AND (
        COALESCE(payload,body_header)->>'turn_id'=$6 OR
        (event_type='user_text' AND (COALESCE(payload,body_header)->>'msg_id'=$7 OR
         COALESCE(payload,body_header)->>'request_id'=$7 OR COALESCE(payload,body_header)->>'event_id'='native-input:'||$7)))))
    ORDER BY events.id LIMIT 2057 FOR SHARE`,
    [user,r.source.session_id,refs.map(x=>x.event_id),refs.filter(x=>x.section==='done').map(x=>x.turn_id),
      r.target.session_id,turn||null,r.request_id])
  if (rows.rows.length>=2057 || rows.rows.some(x=>x.authority?.state!=='current' ||
      x.authority.sessionId!==x.session_id)) throw Error('denied')
  return digest(stored,journal.rows,rows.rows)
}

type NativeRead = (db:DB,input:Parameters<ReadCodexFinal>[1])=>Promise<string|null>
async function verifyJournal(db:DB,user:number,r:ReviewDelivery,
    readFinal?:NativeRead,authorize?:()=>Promise<boolean>,remote?:RemoteFence) {
  const stored=await lockJournal(db,user,r,remote)
  // Only inspect source headers. Never hydrate or concatenate selected source bodies.
  const ids=stored.refs.map(x=>x.event_id)
  if (ids.length>7 || new Set(ids).size!==ids.length) throw Error('material')
  const heads=await db.query(`SELECT id::text,event_type,
      COALESCE(payload,body_header)->>'event_id' AS native_key,
      COALESCE(payload,body_header)->>'source_turn_id' AS native_turn,
      COALESCE(payload,body_header)->'revision' AS revision,
      COALESCE(payload,body_header)->'final' AS final,
      COALESCE(payload,body_header)->>'message_phase' AS phase,
      COALESCE(payload,body_header)->>'daemon_id' AS host,
      COALESCE(payload,body_header)->>'session_id' AS session,
      COALESCE(payload,body_header)->>'turn_id' AS turn,COALESCE(payload,body_header)->>'request_id' AS request
    FROM events WHERE session_id=$1 AND user_id=$2 AND NOT owner_retired AND id=ANY($3::bigint[])
      AND event_type IN ('user_text','agent_text') AND effect_status IN ('completed','none')
      AND COALESCE(COALESCE(payload,body_header)->>'secret','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'redacted','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'agent_id','')=''
      AND COALESCE(COALESCE(payload,body_header)->>'is_subagent','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'actor_scope','root')='root'
      AND public.native_session_authority(logical_source_session_id,$2,NULL) @> jsonb_build_object('state','current','sessionId',$1::text) FOR SHARE`,
    [r.source.session_id,user,ids])
  if (heads.rowCount!==ids.length || !stored.refs.every(ref=>heads.rows.some(h=>h.id===ref.event_id &&
      ref.section===(h.event_type==='user_text'?'goal':'done') &&
      (h.turn??undefined)===ref.turn_id && (h.request??undefined)===ref.request_id))) throw Error('material')
  for (const ref of stored.refs) {
    const h=heads.rows.find(x=>x.id===ref.event_id)
    if ((h.host!=null && h.host!==r.source.daemon_id) || (h.session!=null && h.session!==r.source.session_id) || h.final===false) throw Error('material')
    if (ref.section!=='done') continue
    // A pins the original final at dispatch. Check that evidence separately
    // from preview_sha256, which authenticates only the edited destination input.
    if (!readFinal || !authorize || !ref.turn_id || !ref.source_turn_id || !ref.native_event_id ||
        !Number.isSafeInteger(ref.revision) || h.revision<1 || h.revision!==ref.revision ||
        h.native_key!==ref.native_event_id || h.native_turn!==ref.source_turn_id ||
        h.final!==true || (h.phase && h.phase!=='final_answer') ||
        !/^[0-9a-f]{64}$/.test(ref.final_sha256??'')) throw Error('material')
    const text=await readFinal(db,finalInput(user,r.source,h.id,h.turn,h.native_turn,authorize))
    if (!text?.trim() || sha(text).digest('hex')!==ref.final_sha256) throw Error('material')
  }
  return stored
}

export function reviewEventPorts(pool:pg.Pool,readCodexFinal?:ReadCodexFinal) {
  return eventPorts(pool,readCodexFinal)
}

// Only remoteReviewLookup can supply a live cross-host fence.
function eventPorts(pool:pg.Pool,readCodexFinal?:NativeRead,remote?:RemoteFence):Pick<ReviewPorts,'echo'|'result'|'eventFence'> {
  async function events(db:DB,userId:number,t:Endpoint,key:string,echo:boolean) {
    inheritPostgresHistoryBodyReader(pool,db)
    const filter=echo
      ? "event_type='user_text' AND (COALESCE(payload,body_header)->>'msg_id'=$3 OR COALESCE(payload,body_header)->>'request_id'=$3 OR COALESCE(payload,body_header)->>'event_id'='native-input:'||$3)"
      : "COALESCE(payload,body_header)->>'turn_id'=$3 AND (event_type<>'agent_text' OR COALESCE(payload,body_header)->>'final'='true')"
    const {rows}=await db.query(`SELECT id::text,session_id,event_type,payload,effect_status,${EVENT_BODY_COLUMNS}
      FROM events WHERE user_id=$1 AND session_id=$2 AND NOT owner_retired AND ${filter}
      ORDER BY events.id LIMIT 257 FOR SHARE`,[userId,t.session_id,key])
    if (rows.length>256) throw Error('ambiguous')
    return withSessionHistoryScope({userId},()=>hydratePostgresEventRows(db,t.session_id,rows))
  }
  return {
    eventFence:(db,auth,turn)=>eventFence(db,auth,turn,remote),
    async echo(db,r,auth,authorize) {
      if (!auth) throw Error('denied')
      inheritPostgresHistoryBodyReader(pool,db)
      const stored=await verifyJournal(db,auth.userId,r,readCodexFinal,authorize,remote)
      const rows=await events(db,auth.userId,r.target,r.request_id,true)
      if (!rows.length) return null
      const {payload:p,id,effect_status}=rows[0]
      if (rows.length!==1 || (p.daemon_id!=null && p.daemon_id!==r.target.daemon_id) || (p.type && p.type!=='user_text') || p.secret || p.redacted || p.agent_id || (p.actor_scope && p.actor_scope!=='root') ||
          p.event_id!=='native-input:'+r.request_id || p.msg_id!==r.request_id ||
          p.request_id!==r.request_id || typeof p.source_turn_id!=='string' || !p.source_turn_id ||
          p.turn_id!=='turn:v1:codex:'+sha([r.target.session_id,'','native',p.source_turn_id].join('|')).digest('base64url') || typeof p.text!=='string' || !p.text.trim() ||
          (p.session_id && p.session_id!==r.target.session_id) || p.is_subagent ||
          (stored.received_turn_id && stored.received_turn_id!==p.turn_id)) throw Error('unconfirmed')
      if (!['completed','none'].includes(effect_status)) return null
      return {...r.target,msg_id:p.msg_id,text:p.text,turn_id:p.turn_id,source_turn_id:p.source_turn_id,
        identity:digest(id,p.event_id,p.source_turn_id,stored)}
    },
    async result(db,r,turn,auth,sourceTurn,authorize) {
      if (!auth || !sourceTurn) throw Error('denied')
      const rows=await events(db,auth.userId,r.target,turn,false)
      const base={reviewer:auth.reviewer,provider:'Codex',target_row:r.target.row,turn_id:turn,
        text:'',event_id:'',highImpact:false}
      const stop={...base,outcome:'failed' as const}
      const statusKey='turn:'+createHash('sha256').update(turn).digest('base64url').slice(0,16)+':status:'
      for (const {payload:p,event_type:type,effect_status} of rows) {
        if (!['none','completed'].includes(effect_status)) return null
        if ((p.daemon_id!=null && p.daemon_id!==r.target.daemon_id) || (p.type && p.type!==type) || p.secret || p.redacted || p.turn_id!==turn || (p.session_id && p.session_id!==r.target.session_id) ||
            (p.source_turn_id && p.source_turn_id!==sourceTurn) || p.is_subagent || p.agent_id ||
            (p.actor_scope && p.actor_scope!=='root') || p.high_impact || p.approval_id || p.approval_kind || p.tool_use_id ||
            /approval|permission|tool_use|tool_call|command_execution|elicitation|interactive_prompt/.test(type) ||
            (type==='user_text' && p.msg_id && p.msg_id!==r.request_id)) return stop
      }
      const statuses=rows.filter(e=>e.event_type==='turn_status')
      if (statuses.some(({payload:p})=>p.event_id!==statusKey+p.turn_status ||
          p.source_turn_id!==sourceTurn || !['running','completed'].includes(p.turn_status))) return stop
      const done=statuses.filter(e=>e.payload.turn_status==='completed')
      if (!done.length) return statuses.length ? {...base,outcome:'waiting'} : null
      const finals=rows.filter(e=>e.event_type==='agent_text' && e.payload.message_phase!=='commentary')
      if (done.length>1 || finals.length>1) return stop
      if (!finals.length) return null
      const {payload,id}=finals[0]
      const p={...payload}
      if (p.final!==true ||
          (p.request_id && p.request_id!==r.request_id) ||
          p.source_turn_id!==sourceTurn || !Number.isSafeInteger(p.revision) || p.revision<1 ||
          (p.message_phase && p.message_phase!=='final_answer') || (p.flow_scope && p.flow_scope!=='main') ||
          (p.content_class && p.content_class!=='dialogue')) return stop
      // The shared reader owns bounded stream reconstruction, including for full
      // snapshots. A missing fragment is recoverable by reading the same request.
      if (readCodexFinal) {
        if (!authorize) throw Error('denied')
        const text=await readCodexFinal(db,finalInput(auth.userId,r.target,id,turn,sourceTurn,authorize))
        if (text===null) return null
        if (p.text!==undefined && p.text!==text) return stop
        p.text=text
      } else if (p.streaming && (p.text===undefined || p.chunk_seq || p.previous_event_id || p.replace)) {
        return null
      }
      if (typeof p.text!=='string' || !nativeFinal(r.target.session_id,sourceTurn,p) || !p.text.trim() ||
          (p.snapshot!==undefined && p.snapshot!==p.text)) return stop
      return {...base,outcome:'completed',event_id:id,native_event_id:p.event_id,text:p.text,
        version:digest(p.revision,p.part_id,p.content_hash,done[0].id,done[0].payload.event_id)}
    }
  }
}

// Internal metrics only. Never emit an exception, identifier, payload or SQL.
function category(error:unknown){
  const reason=error instanceof Error?error.message:''
  if(['remote_timeout','busy','expired','offline','unavailable'].includes(reason)||
     /timeout|timed out/i.test(reason))return 'transient'
  if(['remote_revoked','denied','remote_identity'].includes(reason))return 'denied'
  if(['remote_changed','changed','reconcile','stale'].includes(reason))return 'changed'
  if(['unconfirmed','material','journal','creation'].includes(reason))return 'evidence'
  return 'unavailable'
}

export interface RemoteReviewAccess {
  trace?(event:{stage:string;outcome:string;ms:number;challenges:number}):void
  // Only local DB queries and the current authenticated registration map.
  // At commit use this exact client, re-evaluate the allowlist and lock the
  // original dispatch binding. Every read must compare the exact journal
  // record, both current grants and registrations. No cached observations
  // or inspect calls inside binding().
  binding(db:DB,user:number,record:ReviewDelivery,phase:'read'|'commit'):Promise<RemoteBinding|null>
  inspect:RemoteReader['inspect']
}

// The instance is per lookup, not per account. Concurrent tabs cannot lend
// each other an observation, native receipt, or a successful final check.
export async function remoteReviewLookup(pool:pg.Pool,readFinal:ReadCodexFinal,access:RemoteReviewAccess,
    user:number,request:string,sourceRow:string,confirmEvent?:string) {
  if (typeof readFinal!=='function') throw Error('remote_reader')
  type Sample=Awaited<ReturnType<typeof sampleRemoteReview>>
  let latest:Sample|undefined
  let received:string|null=null
  let challenges=0
  async function measured<T>(stage:string,work:()=>Promise<T>):Promise<T>{
    if(!access.trace)return work()
    const at=performance.now()
    let outcome='ok'
    try{return await work()}
    catch(e){outcome=category(e);throw e}
    finally{
      try{access.trace({stage,outcome,ms:Math.ceil(performance.now()-at),challenges})}
      catch{ /* A diagnostic sink must not affect the decision. */ }
    }
  }
  function requireSample(actor:number,r:ReviewDelivery) {
    if (!latest || latest.auth.userId!==actor || !isDeepStrictEqual(latest.auth.record,r))
      throw Error('remote_identity')
    if (Date.now()>=latest.expires) throw Error('remote_timeout')
    return latest
  }
  async function recheck(db:DB,sample:Sample,phase:'read'|'commit'){
    const {record}=sample.auth
    requireSample(user,record)
    const live=await access.binding(db,user,structuredClone(record),phase)
    if(!live)throw Error('remote_revoked')
    if(!isDeepStrictEqual(sample.binding,live))throw Error('remote_changed')
    if(requireSample(user,record)!==sample)throw Error('remote_changed')
  }
  // The shared native parser treats failures as missing text. Preserve a
  // nested lease error across that boundary (including a target-only error
  // which could otherwise be persisted as an unknown result).
  const native=eventPorts(pool,async(db,input)=>{
    let failure:Error|undefined
    // Only material-only reads can use a bounded pair of host observations.
    // Keep file resampling on every callback for mutable file reviews.
    const material=latest?.binding.file_pin===null
    let before:Sample|undefined
    const text=await readFinal(db,{...input,authorize:async()=>{
      try{
        if(failure)throw failure
        const pinned=before
        if(material && pinned){
          // The native history reader can re-enter repeatedly during body
          // hydration. Check live grants on each entry, without refreshing
          // the observation's deadline or checking out a second client.
          await measured('native_binding',()=>recheck(db,pinned,'read'))
        }else{
          if(!await input.authorize())throw Error('denied')
          before=latest
        }
        return true
      }catch(e){
        failure=e instanceof Error?e:Error('denied')
        throw failure
      }
    }})
    if(failure)throw failure
    if(material){
      if(!before || requireSample(user,before.auth.record)!==before)throw Error('denied')
      // Independent post-read challenge even on missing/incomplete bodies.
      if(!await input.authorize())throw Error('denied')
    }
    return text
  },requireSample)
  const authorize=reviewAuthorization(async(db,actor,r)=>{
    if (actor!==user || r.request_id!==request || r.source.row!==sourceRow) throw Error('remote_identity')
    const next=await sampleRemoteReview(actor,r,{
      binding:()=>access.binding(db,actor,structuredClone(r),'read'),
      inspect:(...args)=>{challenges++;return access.inspect(...args)},
    })
    if (latest && (!isDeepStrictEqual(next.binding,latest.binding) ||
        next.current?.version!==latest.current?.version || !isDeepStrictEqual(next.auth,latest.auth)))
      throw Error('remote_changed')
    latest=next
    const {primary,reviewer,version,grant,readOnly}=next.auth
    return {primary,reviewer,version,grant,readOnly}
  })
  const finalize=async(db:DB,auth:Authorization)=>{
    const sample=requireSample(auth.userId,auth.record)
    await recheck(db,sample,'commit')
    return isDeepStrictEqual(auth,sample.auth)
  }
  const notes=new ReviewNotes(pool,{
    ...native,
    authorize:(...args)=>measured('authorize',async()=>{
      const auth=await authorize(...args)
      if(!auth)throw Error('denied')
      return auth
    }),
    eventFence:(db,auth,turn)=>measured('release' in db?'locked_fence':'read_fence',
      ()=>native.eventFence!(db,auth,turn)),
    finalize:(db,auth)=>measured('finalize',()=>finalize(db,auth)),
    afterWrite:(db,auth)=>measured('after_write',()=>finalize(db,auth)),
    async echo(...args) {
      const echo=await native.echo(...args)
      received=echo?sha(echo.text).digest('hex'):null
      return echo
    },
    async files(_db,actor,r) {
      const {binding,current}=requireSample(actor,r)
      return binding.file_pin?{pin:binding.file_pin,current,received_sha256:received}:null
    },
  })
  return measured(confirmEvent===undefined?'read':'confirm',
    ()=>notes.lookup(user,request,sourceRow,confirmEvent))
}

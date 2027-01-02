import {measured,reviewTrace} from './review-trace.js'
import {observationTTL,sampleRemoteReview} from '../agent-integration/remote-review.js'
import {reviewAllowed,type ReviewDelivery,type Endpoint} from '../agent-integration/review-notes.js'
import {allowed,grantSnapshot} from './policy.js'
import type pg from 'pg'
import {remoteReviewLookup,type RemoteReviewAccess} from '../agent-integration/review-events.js'
import {authorize} from '../session-progress/history.js'
import {isDeepStrictEqual} from 'node:util'
import {historySessionSQL} from '../session-history/postgres-reader.js'
import {personalTeamBindingSQL} from '../team/personal-session-binding.js'
import {binding,bindingBatch,type HostReader} from './remote-host.js'
import {readCodexFinal} from './codex-final.js'

export type ReviewTransport={
  readPilotHost:HostReader
  pilotConnection(host:string,user:number):string|null
}

// Only deliveries already pinned at dispatch are eligible. No WS waits inside
// the final database transaction. A replacement connection invalidates the read.
export function reviewAccess(pool:pg.Pool,transport:ReviewTransport):RemoteReviewAccess{
  const access:RemoteReviewAccess={
    async binding(db,user,r,phase){
      const q=await db.query(`SELECT runtime_binding,file_pin FROM session_handoffs
        WHERE user_id=$1 AND request_id=$2 AND record=$3::jsonb AND source_row=$4
        AND workspace_pin IS NULL ${phase==='commit'?'FOR SHARE':''}`,[user,r.request_id,r,r.source.row])
      const stored=q.rows[0]?.runtime_binding,files=q.rows[0]?.file_pin
      const dispatch=stored?.remoteDispatch
      if(dispatch && (dispatch.state!=='authorized'||dispatch.user!==user||dispatch.request_id!==r.request_id||
        dispatch.preview_sha256!==r.preview_sha256||files||dispatch.grant!==binding(user,r.source).Revision))return null
      const pin=dispatch?{revision:dispatch.grant,origin:dispatch.source.generation,reviewer:dispatch.target.generation,
        sourceProof:dispatch.source.proof,targetProof:dispatch.target.proof}:stored
      if(!r.preview_sha256||!/^[a-f0-9]{64}$/.test(r.preview_sha256)||!pin?.revision||!!files!==!!pin.file_version||!!files!==!!pin.file_grant)return null
      const ends=[r.source,r.target]
      for(const p of ends){
        const owned=await authorize(db,user,p.session_id,p.daemon_id)
        if(!owned||String(owned.id)!==p.row||owned.session_id!==p.session_id||owned.managed_by_team||
          owned.agent_type!=='codex'||owned.source!==binding(user,p).Source)return null
      }
      const bindings=ends.map((p,i)=>{
        const b=binding(user,p)
        if(b.Revision!==pin.revision||b.Generation!==(i?pin.reviewer:pin.origin)||
          (dispatch?(i?!!b.Enrollment:!b.Enrollment):b.Enrollment!==(i?'':pin.file_grant??'')))throw Error('changed')
        return b
      })
      const [source,target]=ends.map((p,i)=>{
        const b=bindings[i]
        const connection=transport.pilotConnection(p.daemon_id,user)
        if(!connection)throw Error('offline')
        return {...p,source:b.Source as 'terminal'|'daemon',generation:b.Generation,proof:i?pin.targetProof:pin.sourceProof,connection}
      })
      return {userId:user,request_id:r.request_id,grant:pin.revision,preview_sha256:r.preview_sha256,
        source,target,file_version:pin.file_version??null,file_pin:files}
    },
    async inspect(peer,query,signal){
      if(signal.aborted||transport.pilotConnection(peer.daemon_id,peer.userId)!==peer.connection)throw Error('offline')
      const result=await measured('peer.'+query.source,()=>transport.readPilotHost(pool,peer.userId,query,query))
      if(signal.aborted||!result.current()||result.request_id!==query.request_id||result.connection!==peer.connection||
        result.observation.generation!==query.generation||result.observation.source!==query.source)throw Error('changed')
      return {peer,correlation:query,observation:result.observation,...(result.snapshot&&query.operation==='observe-files'?{snapshot:result.snapshot}:{})}
    }
  }
  return {...access,trace:event=>{
    if(process.env.POCKETCTL_PILOT_TRACE==='1')console.info('[pilot-review-stage]',JSON.stringify({at:Date.now(),...event}))
  },binding:(...args)=>measured('binding.'+args[3],()=>access.binding(...args))}
}
export function remoteLookup(pool:pg.Pool,t:ReviewTransport,user:number,request:string,row:string,event?:string){
  return measured(event===undefined?'read':'confirm',()=>remoteReviewLookup(pool,readCodexFinal,reviewAccess(pool,t),user,request,row,event))
}

const personalRoot=`${historySessionSQL('s','$1')}
       AND s.archived_at IS NULL AND s.sync_stopped_at IS NULL AND s.parent_session_id IS NULL
       AND s.is_subagent IS NOT TRUE AND s.control_mode='managed' AND s.agent_type='codex'
       AND NOT EXISTS (SELECT FROM deleted_sessions x WHERE x.session_id=s.session_id)
       AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.user_id=s.user_id AND a.session_id=s.session_id AND a.state='denied')
       AND ${personalTeamBindingSQL} IS NULL`

// Board reads existing decisions only. ReviewNotes.lookup can persist notes and
// must never be used to populate this list. Do not hold a client during WSS I/O.
export async function remoteBoardLinks(pool:pg.Pool,t:ReviewTransport,user:number,revision:string,partial:()=>void=()=>{}){
  const startGrant=grantSnapshot(user)
  const current=()=>!!revision && startGrant.revision===revision && startGrant.allow.includes('board.read') &&
    isDeepStrictEqual(startGrant,grantSnapshot(user))
  if(!current())return []
  const access=reviewAccess(pool,t)
  const db={query:pool.query.bind(pool)} as pg.PoolClient
  let initial:ReturnType<typeof bindingBatch>
  try{initial=bindingBatch(user,revision)}catch{return []}
  const endpoints=initial.boardEndpoints()
  if(!endpoints.length)return []
  // Scope both ends before the ninth-row coverage sentinel. Only the small
  // binding set is materialized, not the user's handoff history.
  const {rows}=await pool.query(`WITH visible AS MATERIALIZED (
    SELECT b.source,b.generation,jsonb_build_object('daemon_id',s.daemon_id,
      'session_id',s.session_id,'row',s.id::text) AS endpoint
    FROM jsonb_to_recordset($2::jsonb) b(daemon_id text,session_id text,"row" text,source text,generation text)
    JOIN sessions s ON s.session_id=b.session_id AND s.id::text=b."row"
      AND s.daemon_id=b.daemon_id AND s.source=b.source
    WHERE ${personalRoot}
  )
    SELECT h.request_id,h.record,n.state FROM session_handoffs h
    LEFT JOIN pilot_review_notes n USING(user_id,request_id,source_row)
    JOIN visible a ON a.source='terminal' AND h.record->'source' @> a.endpoint
      AND h.runtime_binding#>>'{remoteDispatch,source,generation}'=a.generation
    JOIN visible b ON b.source='daemon' AND h.record->'target' @> b.endpoint
      AND h.runtime_binding#>>'{remoteDispatch,target,generation}'=b.generation
    WHERE h.user_id=$1 AND h.runtime_binding->'remoteDispatch'->>'state'='authorized'
    AND h.runtime_binding#>>'{remoteDispatch,grant}'=$3
    AND h.record->>'phase'='accepted' AND h.file_pin IS NULL AND h.workspace_pin IS NULL
    ORDER BY h.seq DESC LIMIT 9`,[user,JSON.stringify(endpoints),revision])
  const endpoint=({daemon_id,session_id,row,revision}:Endpoint)=>({daemon_id,session_id,row,revision})
  type Active={daemon_id:string;registration_id:string;session_id:string;row:string;source:string}
  const sessions=new Set<string>()
  const inspect=async ({record,request_id,state}:pg.QueryResultRow)=>{
    const start=performance.now()
    try{
      const r:ReviewDelivery=record
      if(!reviewAllowed(r)||request_id!==r.request_id||!r.received_turn_id||
        r.runtime!==r.target.revision||r.daemon_id!==r.target.daemon_id)return
      const visible=()=>current()&&allowed(user,'board.read',r.source.daemon_id,'terminal')&&
        allowed(user,'board.read',r.target.daemon_id,'daemon')
      if(!visible()){reviewTrace('board.visibility',start,Error('denied'));return}
      const pinned=[initial(r.source),initial(r.target)]
      const sample=await sampleRemoteReview(user,r,{
        binding:()=>access.binding(db,user,r,'read'),inspect:access.inspect,
      })
      if(sample.auth.grant!==revision||sample.binding.file_pin)return
      const {source,target}=sample.binding
      reviewTrace('board.sample',start)
      const pair=[source,target]
      for(const p of pair)sessions.add(p.session_id)
      return (online:Map<string,Active>,live:ReturnType<typeof bindingBatch>)=> {
        try{
          for(const [i,p] of pair.entries()){
            const b=live(p)
            if(!isDeepStrictEqual(b,pinned[i])||b.Generation!==p.generation||b.Source!==p.source)return []
            const row=online.get(p.session_id)
            if(!row||row.row!==p.row||row.source!==p.source||row.daemon_id!==p.daemon_id||
               row.registration_id!==p.connection||t.pilotConnection(p.daemon_id,user)!==p.connection){
              partial()
              return []
            }
          }
        }catch{return []}
        if(Date.now()>=sample.expires){partial();reviewTrace('board.final',start,Error('expired'));return []}
        return [{userId:user,request_id,revision,source:endpoint(r.source),target:endpoint(r.target),
          mode:r.mode,phase:r.phase,review_scope:'material_only',native_received:true,
          opinion:state==='confirmed'||state==='human_review'?state:undefined}]
      }
    }catch(error){
      reviewTrace('board.sample',start,error)
      // Never report counts, hosts or reasons for an unavailable pair.
      if(!(error instanceof Error && ['denied','revoked','remote_revoked'].includes(error.message)))partial()
      return
    }
  }
  // One Board challenge pair per account at a time, even across tabs.
  // A second connection slot stays available for interactive review.
  const deadline=Date.now()+observationTTL
  const pending=[]
  if(rows.length>8)partial()
  for(const row of rows.slice(0,8)){
    if(!current())return []
    if(Date.now()>=deadline){partial();break}
    pending.push(await boardTurn(t,user,async()=>{
      if(Date.now()>=deadline){partial();return}
      return inspect(row)
    }))
  }
  if(Date.now()>=deadline){partial();return []}
  if(!sessions.size||!current())return []
  // A daemon can commit a new registration before the Router swaps sockets.
  // Check all sampled pairs together, after the last challenge, without holding
  // a connection across network I/O. Recheck the live socket and TTL above.
  const active=await pool.query<Active>(
    `SELECT d.daemon_id,d.registration_id,s.session_id,s.id::text AS row,s.source
     FROM daemons d JOIN sessions s ON s.daemon_id=d.daemon_id AND s.user_id=d.user_id
     WHERE d.user_id=$1 AND d.status='online' AND d.registration_id IS NOT NULL
       AND s.session_id=ANY($2::text[]) AND ${personalRoot}`,[user,[...sessions]])
  const online=new Map(active.rows.map(p=>[p.session_id,p]))
  // No awaits after this point. Re-read both files once for the whole response.
  let live:ReturnType<typeof bindingBatch>
  try{live=bindingBatch(user,revision)}catch{return []}
  if(!current())return []
  return pending.flatMap(read=>read?.(online,live)??[])
}

// Queue work, never proofs. A waiter obtains fresh authority after admission.
const boards=new WeakMap<ReviewTransport,Map<number,{tail:Promise<void>,depth:number}>>()
async function boardTurn<T>(transport:ReviewTransport,user:number,work:()=>Promise<T>){
  let queue=boards.get(transport)
  if(!queue){queue=new Map();boards.set(transport,queue)}
  const slot=queue.get(user)??{tail:Promise.resolve(),depth:0}
  if(slot.depth>=8)throw Error('busy')
  const prior=slot.tail
  slot.depth++
  let release!:()=>void
  const done=new Promise<void>(resolve=>{release=resolve})
  slot.tail=done
  queue.set(user,slot)
  try{await prior;return await work()}
  finally{release();if(--slot.depth===0)queue.delete(user)}
}

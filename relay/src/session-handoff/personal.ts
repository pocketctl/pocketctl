import {catalogStage} from './catalog-trace.js'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import type pg from 'pg'
import type { Router } from '../router.js'
import { personalControlDenied } from '../session-message-admissions.js'
import { CREATE_CAPABLE_AGENT_TYPES } from '../session-observer-policy.js'
import { personalTeamBindingSQL } from '../team/personal-session-binding.js'
import { historySessionSQL, EVENT_BODY_COLUMNS, withSessionHistoryScope, hydratePostgresEventRows } from '../session-history/postgres-reader.js'
import { codexTurn } from './native.js'
import { handoffJournal } from './journal.js'
import { HandoffService, type DispatchContext, type Grant, type Ports, type Session, type Snapshot } from './service.js'
import type { Identity, Mode } from './types.js'

type Origin=Pick<Identity,'daemon_id'|'session_id'>
type Row=Origin & {
  row:string; epoch:string; modified:string; agent_type:string; cwd:string; status:string
  source:string; control_mode:string; capabilities:string[]; title:string
}
export interface Scope {
  revision:string; allow:string[]; hosts:string[]; sources:string[]
}
// Server-only, freshly sampled from the owning daemon. The same canonical
// workspace key denotes the same writable tree, including symlink aliases.
export interface RuntimeProof {
  remote?:{version:string;connection:string}
  daemon_id:string; cwd:string; agent:string; generation:string; workspace:string
  exists:boolean; authorized:boolean; isolated:boolean
  sandbox:'read-only'|'workspace-write'; canWrite:boolean; canElevate:boolean
  // Absent for an explicit creation grant.
  session?: {row:string; session_id:string; idle:boolean; writesStopped:boolean}
}
// Only for a co-located daemon. Sample must come from the trusted runtime,
// never the HTTP body. Reject symlink aliases and replaced worktrees.
export async function verifyLocalDirectories(host:string, grants:RuntimeProof[]):Promise<RuntimeProof[]>{
  const verified:RuntimeProof[]=[]
  for(const p of grants){
    if(p.daemon_id!==host || !p.authorized || !isAbsolute(p.cwd) || !p.workspace)continue
    try {
      if(await realpath(p.cwd)!==p.cwd)continue
      const info=await stat(p.cwd,{bigint:true})
      if(!info.isDirectory() || p.workspace!==host+':'+info.dev+':'+info.ino)continue
      verified.push({...p,exists:true})
    } catch { /* Missing or inaccessible directory. */ }
  }
  return verified
}
export interface PersonalOptions {
  pool:pg.Pool
  readCodexFinal?(db:pg.Pool|pg.PoolClient,input:{
    user:number;host:string;session:string;row:string;event:string;turn:string;native:string
    authorize:()=>Promise<boolean>
  }):Promise<string|null>
  router:Pick<Router,'registerClient'|'unregisterClient'|'handleClientMessage'|'isTeamDaemonOnline'>
  dispatch?(user:number, command:Record<string,unknown>, context:DispatchContext):Promise<boolean>
  filesEnabled?(user:number,origin:Identity):boolean
  grant(user:number):Scope
  inspect(user:number, origin:Identity, hosts:readonly string[]):Promise<RuntimeProof[]>
}
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const same=(a:Origin,b:Origin)=>a.session_id===b.session_id && a.daemon_id===b.daemon_id
const stopped=new Set(['idle','completed','exited','stopped','failed'])
const launchable=new Set(['codex','claude-code'])
const proofFor=(proofs:RuntimeProof[],r:Row)=>{
  const matches=proofs.filter(p=>p.session?.row===r.row && p.session.session_id===r.session_id &&
    p.daemon_id===r.daemon_id && p.agent===r.agent_type && p.cwd===r.cwd)
  return matches.length===1?matches[0]:undefined
}
export function permittedModes(source:Row, proof:RuntimeProof|undefined, dest:RuntimeProof, row?:Row):Mode[]{
  if(dest.authorized!==true || dest.exists!==true || !dest.cwd || !dest.workspace || !dest.generation ||
    (row && (dest.session?.idle!==true || !stopped.has(row.status)))) return []
  if(dest.sandbox==='read-only' && dest.canWrite===false && dest.canElevate===false &&
    (row || dest.agent==='codex'))return ['review']
  if(dest.sandbox!=='workspace-write' || dest.canWrite!==true || dest.canElevate!==false ||
    !proof?.generation || !proof.workspace || proof.authorized!==true) return []
  const quiet=proof.session?.writesStopped===true && proof.session.idle===true && stopped.has(source.status)
  const separate=dest.isolated===true && dest.workspace!==proof.workspace
  return quiet||separate ? ['execute'] : []
}

async function owned(pool:pg.Pool,user:number,hosts:string[],sources:string[]){
  const result=await pool.query<Row>(`SELECT s.id::text AS row,s.session_id,s.daemon_id,s.agent_type,s.cwd,
    s.title,s.status,s.source,s.control_mode,s.capabilities,s.activity_epoch::text AS epoch,s.updated_at::text AS modified
    FROM sessions s WHERE ${historySessionSQL('s','$1')}
      AND s.daemon_id=ANY($2::text[]) AND s.source=ANY($3::text[])
      AND s.archived_at IS NULL AND s.sync_stopped_at IS NULL AND s.parent_session_id IS NULL
      AND s.is_subagent IS NOT TRUE AND ${personalTeamBindingSQL} IS NULL
      AND NOT EXISTS (SELECT FROM deleted_sessions d WHERE d.session_id=s.session_id)
      AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.user_id=s.user_id AND a.session_id=s.session_id AND a.state='denied')
      ORDER BY s.id`,[user,hosts,sources])
  return result.rows.filter(r=>CREATE_CAPABLE_AGENT_TYPES.has(r.agent_type) && !personalControlDenied({
    daemonId:r.daemon_id,agentType:r.agent_type,source:r.source,controlMode:r.control_mode,
    capabilities:r.capabilities??[],status:r.status
  }))
}
async function materialPage(pool:pg.Pool,user:number,r:Row,authorize:()=>Promise<boolean>,
  readFinal:PersonalOptions['readCodexFinal']):Promise<Snapshot['materials']>{
  const result=await pool.query(`WITH recent AS MATERIALIZED (
      SELECT id FROM events WHERE session_id=$1 ORDER BY id DESC LIMIT 4096
    ) SELECT id::text,session_id,event_type,payload,created_at,${EVENT_BODY_COLUMNS}
    FROM events WHERE id IN (SELECT id FROM recent) AND session_id=$1 AND user_id=$2 AND NOT owner_retired
      AND pg_column_size(COALESCE(payload,body_header))<=524288
      AND event_type IN ('user_text','agent_text') AND effect_status IN ('completed','none')
      AND (event_type='user_text' OR (
        COALESCE(payload,body_header)->>'final'='true'
        AND COALESCE(COALESCE(payload,body_header)->>'message_phase','final_answer')='final_answer'))
      AND COALESCE(COALESCE(payload,body_header)->>'secret','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'agent_id','')=''
      AND COALESCE(COALESCE(payload,body_header)->>'is_subagent','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'actor_scope','root')='root'
      AND public.native_session_authority(logical_source_session_id,$2,NULL)
        @> jsonb_build_object('state','current','sessionId',$1::text)
    ORDER BY events.id DESC LIMIT 24`,[r.session_id,user])
  catalogStage('hydrate')
  const rows=await withSessionHistoryScope({userId:user,authorize},()=>hydratePostgresEventRows(pool,r.session_id,result.rows))
  const materials:Snapshot['materials']=[]
  const seen=new Set<string>()
  // Limit expensive stream reads independently of the 24 candidate heads.
  let budget=6
  for(const e of rows){
    const p=e.payload
    if(!p || p.agent_id || (p.actor_scope!=null && p.actor_scope!=='root') || p.is_subagent || p.secret || p.redacted || p.high_impact || p.approval_id || p.tool_use_id ||
      (p.flow_scope!=null && p.flow_scope!=='main') || (p.content_class!=null && p.content_class!=='dialogue') ||
      (p.session_id!=null && p.session_id!==r.session_id) || (p.daemon_id!=null && p.daemon_id!==r.daemon_id) ||
      (p.turn_id!=null && typeof p.turn_id!=='string') || (p.request_id!=null && typeof p.request_id!=='string'))continue
    const event_id=String(e.id)
    const ref={event_id,turn_id:p.turn_id??undefined,request_id:p.request_id??undefined}
    const valid=(text:unknown):text is string=>typeof text==='string' && !!text.trim() && text.length<=32000
    if(e.event_type==='user_text'){
      if(!p.streaming && p.final!==false && valid(p.text))materials.push({...ref,section:'goal',text:p.text})
      continue
    }
    if(p.final!==true || !p.turn_id?.trim() || (p.message_phase!=null && p.message_phase!=='final_answer') ||
      (p.turn_status!=null && p.turn_status!=='completed') || seen.has(p.turn_id))continue
    // Every native final (including a full snapshot) uses the shared verifier.
    // A failed verification must never fall through to legacy plaintext.
    if(p.streaming || p.stream_id || p.part_id || p.source_turn_id || p.content_hash || String(p.event_id).startsWith('codex:')){
      if(!readFinal || r.agent_type!=='codex' || typeof p.source_turn_id!=='string' || !p.source_turn_id ||
        p.turn_id!==codexTurn(r.session_id,p.source_turn_id) || typeof p.event_id!=='string' || !p.event_id ||
        !Number.isSafeInteger(p.revision) || p.revision<1 || budget--<=0)continue
      let text:string|null
      try{
        text=await readFinal(pool,{user,host:r.daemon_id,session:r.session_id,row:r.row,event:event_id,
          turn:p.turn_id,native:p.source_turn_id,authorize})
      }catch{continue}
      if(!valid(text))continue
      materials.push({...ref,section:'done',text,proof:{native_event_id:p.event_id,source_turn_id:p.source_turn_id,
        revision:p.revision,final_sha256:createHash('sha256').update(text).digest('hex')}})
    }else{
      if(!valid(p.text) || (p.streaming!=null && p.streaming!==false) || p.turn_status!=='completed')continue
      materials.push({...ref,section:'done',text:p.text})
    }
    seen.add(p.turn_id)
  }
  return materials
}
// A creation grant and the subsequently observed runtime have different
// generations. Compare their immutable directory, policy and permission ceiling.
const pin=({generation,workspace,remote}:RuntimeProof)=>({generation,workspace,...(remote?{remote}:{})})
function binding(user:number,scope:Scope,p:RuntimeProof){
  return hash([user,scope.revision,p.daemon_id,p.agent,p.cwd,p.workspace,p.sandbox,p.canWrite,p.canElevate])
}
function session(user:number,r:Row,scope:Scope,proof:RuntimeProof|undefined,modes:Mode[]):Session{
  return {pin:proof?pin(proof):undefined,binding:proof?binding(user,scope,proof):undefined,userId:user,personal:true,observer:false,control:true,readOnlySandbox:modes.includes('review'),
    row:r.row,session_id:r.session_id,daemon_id:r.daemon_id,title:r.title||r.session_id,cwd:r.cwd||'',
    agent:r.agent_type,revision:hash([scope,r,proof??null]),modes}
}

export function personalPorts(options:PersonalOptions):Ports {
  const {pool,router}=options
  const journal=handoffJournal(pool)
  async function read(user:number,origin:Origin,includeMaterials=true):Promise<Snapshot>{
    const scope=structuredClone(options.grant(user))
    if(!scope.revision || !scope.hosts.includes(origin.daemon_id))throw Error('denied')
    catalogStage('owned')
    const rows=await owned(pool,user,scope.hosts,scope.sources)
    const source=rows.find(r=>same(r,origin))
    if(!source)throw Error('denied')
    const enabled=scope.allow.includes('handoff')
    const key={row:source.row,session_id:source.session_id,daemon_id:source.daemon_id,revision:scope.revision}
    catalogStage('inspect')
    const proofs=enabled ? await options.inspect(user,key,[...scope.hosts]) : []
    // Host inspection is asynchronous. A newer Relay row cannot be paired
    // with a proof from the previous read, even when both now look idle.
    catalogStage('resample')
    const observed=enabled ? await owned(pool,user,scope.hosts,scope.sources) : rows
    const before=new Map(rows.map(row=>[row.row,hash(row)]))
    const from=proofFor(proofs,source)
    const live=(host:string)=>scope.hosts.includes(host)&&router.isTeamDaemonOnline(host,user)
    // Cross-host review requires two fresh registered proofs. No execution or creation.
    const reviewPair=(p:RuntimeProof,r?:Row)=>(source.daemon_id===p.daemon_id ||
      (!!from?.remote?.version && p.remote?.connection && p.remote.connection!==from.remote.connection &&
       scope.allow.includes('review.dispatch') && source.source==='terminal' && r?.source==='daemon' && r.status==='idle')) &&
      source.agent_type==='codex' && source.control_mode==='managed' && p.agent==='codex' &&
      ['terminal','daemon'].includes(source.source) &&
      (!r || (r.control_mode==='managed' && ['terminal','daemon'].includes(r.source)))
    const targets=observed.filter(r=>r.row!==source.row).map(r=>{
      const unavailable=()=>session(user,r,scope,undefined,[])
      if(before.get(r.row)!==hash(r) || !live(r.daemon_id) || !live(source.daemon_id))return unavailable()
      const proof=proofFor(proofs,r)
      const candidates=proofs.filter(p=>p.daemon_id===r.daemon_id &&
        (p.session?.row===r.row || p.session?.session_id===r.session_id))
      if(!proof || candidates.length!==1){
        // Missing or ambiguous observations cannot establish a change. A
        // single contradictory identity on a stable row is definitive.
        return {...unavailable(),creationConflict:candidates.length===1}
      }
      if(!proof.authorized || !proof.exists || proof.canElevate)
        return {...unavailable(),creationConflict:true}
      if(!proof.generation || !proof.workspace || !from?.generation || !from.authorized || !from.exists ||
        !proof.session?.idle || !stopped.has(r.status))return unavailable()
      const remoteReview=!!proof.remote && !!from?.remote && proof.sandbox==='read-only' && reviewPair(proof,r)
      if((!remoteReview&&!scope.allow.includes('message')) || (r.status!=='idle' && !scope.allow.includes('resume')))
        return {...unavailable(),creationConflict:true}
      const modes=permittedModes(source,from,proof,r).filter(m=>m!=='review'||reviewPair(proof,r))
      // The source may still be writing. Absence of isolation alone does
      // not prove a permanent permission mismatch.
      if(!modes.length && proof.sandbox==='workspace-write' && proof.canWrite && !proof.canElevate)
        return unavailable()
      return session(user,r,scope,proof,modes)
    })
    const create:Grant[]=[]
    for(const p of proofs){
      if(!from?.generation || !from.authorized || !from.exists || p.session || !scope.allow.includes('message') || !launchable.has(p.agent) || !scope.allow.includes('resume') ||
         !scope.sources.includes('daemon') || !live(p.daemon_id))continue
      const modes=permittedModes(source,from,p).filter(m=>m!=='review'||reviewPair(p))
      if(modes.length)create.push({pin:pin(p),binding:binding(user,scope,p),id:hash([user,key,scope,p]),daemon_id:p.daemon_id,cwd:p.cwd,
        agent:p.agent,modes,readOnlySandbox:modes.includes('review')})
    }
    const authorize=async()=>hash(scope)===hash(options.grant(user)) &&
      (await owned(pool,user,[source.daemon_id],[source.source])).some(r=>hash(r)===hash(source))
    catalogStage('materials')
    const materials=includeMaterials&&enabled ? await materialPage(pool,user,source,authorize,options.readCodexFinal) : []
    catalogStage('authorize')
    if(!await authorize())throw Error('changed')
    const fileReview=enabled && source.source==='terminal' && source.agent_type==='codex' &&
      source.control_mode==='managed' && live(source.daemon_id) && !!from?.authorized && !!from.exists &&
      !!from.generation && !!options.filesEnabled?.(user,key)
    return {fileReview,policyRevision:scope.revision,source:session(user,source,scope,from,[]),handoff:enabled,materials,targets,create}
  }
  async function rejectedBeforeDispatch(user:number,command:Record<string,unknown>,context:DispatchContext){
    if(options.dispatch){
      if(!context.revision || options.grant(user).revision!==context.revision)return true
      const submitted=await options.dispatch(user,command,context)
      if(typeof submitted!=='boolean')throw Error('unconfirmed')
      return !submitted
    }
    // Use the Router's internal client transport, not a direct Daemon send.
    // Keep normal authorization, quota, request binding and native receipt handling.
    let rejected=false
    const socket={readyState:1,send:(raw:string)=>{
      const msg=JSON.parse(raw)
      if(msg.request_id!==command.request_id || (msg.daemon_id && msg.daemon_id!==command.daemon_id))return
      if(command.type==='session_create' && msg.type==='session_create_failed' && msg.dispatched===false)
        rejected=true
      if(command.type==='user_message' && msg.type==='user_message_receipt' && msg.receipt_version===2 &&
        msg.session_id===command.session_id && msg.msg_id===command.msg_id &&
        msg.status==='rejected' && msg.evidence==='not_written')rejected=true
    },close:()=>{}} as unknown as Parameters<Router['registerClient']>[0]
    router.registerClient(socket,user,'queue')
    try {await router.handleClientMessage(socket,command)}
    finally {router.unregisterClient(socket)}
    return rejected
  }
  return {...journal,read,
    // The service re-reads the complete proof after claim, including directory existence.
    directory:async(user,dest)=>router.isTeamDaemonOnline(dest.daemon_id,user)&&dest.modes.includes('execute'),
    async create(user,g,mode,id,context){
      const permission=g.agent==='codex'?{agent:'codex',preset:'custom',approval_policy:mode==='review'?'never':'on-request',
        sandbox_mode:mode==='review'?'read-only':'workspace-write'}:{agent:'claude-code',mode:'manual'}
      const rejected=await rejectedBeforeDispatch(user,{type:'session_create',daemon_id:g.daemon_id,agent:g.agent,cwd:g.cwd,permission,request_id:id},context)
      if(rejected)return {type:'session_create_failed',request_id:id,daemon_id:g.daemon_id,dispatched:false}
      return {type:'session_create_pending',daemon_id:g.daemon_id,request_id:id}
    },
    async send(user,t,command,context){
      const rejected=await rejectedBeforeDispatch(user,command,context)
      const state=rejected ? {type:'user_message_receipt',status:'rejected',receipt_version:2,evidence:'not_written'}
        : {type:'handoff_submitted'}
      return {...state,daemon_id:t.daemon_id,session_id:t.session_id,msg_id:command.msg_id,request_id:command.request_id}
    }
  }
}
export function personalHandoff(options:PersonalOptions){return new HandoffService(personalPorts(options))}

import {sampleFiles,marker,fileGrant,type SampledFiles} from './review-files.js'
const filePins=new WeakMap<object,SampledFiles>()
import {prepareReview,type DispatchPin} from './workspace-review.js'
import { randomUUID,createHash } from 'node:crypto'
import { lstatSync,writeFileSync } from 'node:fs'
import { join,isAbsolute } from 'node:path'
import type pg from 'pg'
import { authorize } from '../session-progress/history.js'
import { personalPorts,type PersonalOptions } from '../session-handoff/personal.js'
import type { DispatchContext } from '../session-handoff/service.js'
import { allowed,capability,grant } from './policy.js'
import { localPilot } from './local-im.js'
import { inspect,allocations,observationKey,type Observation } from './host.js'

// Keys are short-lived internal client objects. Nothing in an HTTP or WS
// payload can establish intent, account or runtime authority.
const workspacePins=new WeakMap<object,DispatchPin>()
const intents=new WeakMap<object,DispatchContext>()
export function dispatchPort(options:PersonalOptions):NonNullable<PersonalOptions['dispatch']>{
 const ports=personalPorts(options)
 return async(user,command,ctx)=>{
   const latest=await ports.read(user,ctx.source,false)
   if(!latest.handoff||latest.source.revision!==ctx.source.revision||latest.policyRevision!==ctx.revision)return false
   const target=ctx.target
   if(target){
     if(!latest.targets.some(t=>t.session_id===target.session_id&&t.row===target.row&&t.revision===target.revision&&t.modes.includes(ctx.mode)))return false
   }else if(!latest.create.some(g=>g.id===ctx.grantId&&g.cwd===command.cwd&&g.agent===command.agent&&g.modes.includes(ctx.mode)))return false
   let rejected=false
   const socket={readyState:1,send:(raw:string)=>{
     const m=JSON.parse(raw)
     if(m.request_id===command.request_id && (m.dispatched===false||m.evidence==='not_written'||m.code==='session_access_denied'))rejected=true
   },close:()=>{}} as unknown as Parameters<PersonalOptions['router']['registerClient']>[0]
   if(ctx.mode==='review'&&target){
     try{
       const prepared=await prepareReview(options.pool,options.router,user,String(command.request_id),ctx.source.session_id)
       if(prepared)workspacePins.set(socket,prepared)
       if(ctx.fileVersion || (typeof command.content==='string' && command.content.includes(marker))){
         if(!ctx.fileVersion || !latest.fileReview || typeof command.content!=='string')return false
         if(prepared||!command.content.split(marker)[0].trim())return false
         const files=await sampleFiles(options.pool,user,ctx.source,true)
         if(files.snapshot.version!==ctx.fileVersion||!command.content.endsWith(files.suffix)||command.content.split(marker).length!==2)return false
         filePins.set(socket,files)
       }
     }catch{return false}
   }
   intents.set(socket,ctx)
   options.router.registerClient(socket,user,'queue')
   try{await options.router.handleClientMessage(socket,command)}
   finally{filePins.delete(socket);workspacePins.delete(socket);intents.delete(socket);options.router.unregisterClient(socket)}
   return !rejected
 }
}

export async function issuePilotTicket(pool:pg.Pool|pg.PoolClient,socket:object,user:number|null,host:string,msg:any,claimedItem?:string){
 const dir=process.env.POCKETCTL_PILOT_TICKETS
 const path=process.env.POCKETCTL_PILOT_INSPECT_SOCKET
 if(!dir||host!==process.env.POCKETCTL_PILOT_DAEMON)return true
 const action=capability(msg)
 if(!action)return true
 if(!user||!path||!localPilot()||!isAbsolute(dir)||!['message','resume','approval'].includes(action))return false
 const g=grant(user),ctx=intents.get(socket)
 if(!g.revision||!msg.request_id||!allowed(user,action,host))return false
 const sample=async(id:string)=>{
   const row=await authorize(pool,user,id,host)
   if(!row||row.managed_by_team||row.agent_type!=='codex'||!allowed(user,action,host,row.source))throw Error('denied')
   const r=await inspect(path,host,id)
   if(!r.generation||r.host!==host||r.source!==row.source||r.session!==id||!r.workspace)throw Error('changed')
   return {...r,row:String(row.id)}
 }
 try{
  const st=lstatSync(dir)
  if(!st.isDirectory()||(st.mode&0o777)!==0o700||st.uid!==process.getuid?.())return false
  let origin:(Observation & {row:string})|undefined
  if(ctx){
    if(ctx.revision!==g.revision||!allowed(user,'handoff',host)||ctx.source.daemon_id!==host)return false
    origin=await sample(ctx.source.session_id)
    if(origin.row!==ctx.source.row||origin.generation!==ctx.pins?.origin?.generation||origin.workspace!==ctx.pins?.origin?.workspace)return false
  }
  let workspace='',generation='',row='',source='daemon',targetProof=''
  if(msg.type==='session_create'){
    if(!ctx||ctx.target||msg.agent!=='codex'||msg.prompt||msg.force||msg.fork_from||msg.worktree||msg.auto_create_dir)return false
    const root=(await allocations(path,host,user)).find(a=>a.cwd===msg.cwd&&a.role===ctx.mode)
    if(!root||!root.home||!root.workspace||root.home!==ctx.pins?.destination?.generation||root.workspace!==ctx.pins?.destination?.workspace||root.workspace===origin?.workspace)return false
    if(ctx.mode==='review'){
      if(!allowed(user,'review',host,'daemon')||msg.permission?.sandbox_mode!=='read-only')return false
      // Even the dedicated local reviewer crosses the remote gate under
      // ordinary policy. Only its verified private host may disable prompts.
      msg.permission={agent:'codex',preset:'custom',sandbox_mode:'read-only',approval_policy:'on-request'}
    }
    workspace=root.workspace
    msg.codex_home_id=root.home
  }else{
    const r=await sample(msg.session_id)
    if(action==='approval'){
      // The Inbox route has locked the personal claim. The direct route
      // has verified the original request under the materialization fence.
      // Only explicit rejection or cancellation is enabled for this local runtime.
      if(ctx||msg.type!=='approval_response'||!['reject','cancel'].includes(msg.action)||msg.approved||
         !msg.interaction_attempt_id||r.role==='review')return false
      const events=await pool.query(`SELECT e.payload->>'turn_id' AS turn,e.payload->>'event_id' AS key
        FROM events e WHERE e.user_id=$1 AND e.session_id=$2 AND e.event_type='approval_request'
        AND NOT e.owner_retired AND e.payload->>'request_id'=$3
        AND e.payload->>'tool'='commandExecution'
        AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM attention_items i
          WHERE i.item_id::text=$4 AND i.user_id=$1 AND i.session_id=$2 AND i.request_id=$3
            AND i.provider='codex' AND i.kind='approval' AND i.source_event_id=e.id
            AND i.source_event_key=e.payload->>'event_id'))
        ORDER BY e.id DESC LIMIT 2`,[user,msg.session_id,msg.request_id,claimedItem??null])
      const proof=events.rows[0]
      if(events.rowCount!==1||!proof.turn||proof.key!=='approval_request:'+msg.request_id||
         (!claimedItem&&(msg.request_turn_id!==proof.turn||msg.request_event_key!==proof.key)))return false
      msg.request_turn_id=proof.turn
      msg.request_event_key=proof.key
    }
    if(action==='message'&&(!r.idle||msg.msg_id!==msg.request_id||typeof msg.content!=='string'||msg.queue_dispatch))return false
    if(ctx&&(!ctx.target||ctx.target.row!==r.row||ctx.target.session_id!==r.session||ctx.mode!==r.role||r.generation!==ctx.pins?.destination?.generation||r.workspace!==ctx.pins?.destination?.workspace||r.workspace===origin?.workspace))return false
    if(!ctx&&r.role==='review')return false
    targetProof=observationKey(r);workspace=r.workspace;generation=r.generation;source=r.source;row=r.row
  }
  if(!workspace||grant(user).revision!==g.revision||!allowed(user,action,host,source))return false
  const prepared=workspacePins.get(socket),files=filePins.get(socket)
  if(ctx?.mode==='review'&&ctx.target&&origin){
    if(prepared&&(!allowed(user,'verify.read',host,'daemon')||!allowed(user,'workspace.read',host,'daemon')||prepared.pin.revision!==g.revision))return false
    if(!allowed(user,'review',host,origin.source)||!allowed(user,'review',host,source))return false
    const digest=createHash('sha256').update(msg.content).digest('hex')
    if(ctx.fileVersion!==files?.snapshot.version)return false
    if(files&&(prepared||files.generation!==origin.generation||files.enrollment!==fileGrant()||
       !msg.content.endsWith(files.suffix)))return false
    const filePin=files?{userId:user,source:ctx.source,target:ctx.target,request_id:msg.request_id,grant:g.revision,
      primary:origin.generation,reviewer:generation,preview_sha256:digest,original:files.snapshot}:null
    const saved=await pool.query(`UPDATE session_handoffs SET runtime_binding=$3,file_pin=$12::jsonb
      WHERE user_id=$1 AND request_id=$2 AND file_pin IS NULL AND runtime_binding IS NULL AND record->>'phase'='waiting'
      AND record->>'mode'='review' AND record->>'preview_sha256'=$4 AND source_row=$5 AND record->'target'->>'row'=$6
      AND record->'source'->>'session_id'=$7 AND record->'target'->>'session_id'=$8
      AND record->'source'->>'revision'=$9 AND record->'target'->>'revision'=$10
      AND record->>'request_id'=$2 AND record->>'operation'='deliver' AND workspace_pin IS NOT DISTINCT FROM $11::jsonb`,
      [user,msg.request_id,{origin:origin.generation,reviewer:generation,revision:g.revision,
        file_version:files?.snapshot.version,file_grant:files?.enrollment,sourceProof:observationKey(origin),targetProof},digest,origin.row,row,origin.session,msg.session_id,ctx.source.revision,ctx.target.revision,prepared?.pin??null,filePin])
    if(saved.rowCount!==1)return false
  }
  const key=randomUUID()
  const ticket={FileVersion:files?.snapshot.version,FileGrant:files?.enrollment,Snapshot:prepared?.pin.snapshot_id,Enrollment:prepared?.enrollment,...(action==='approval'?{Decision:msg.action,Turn:msg.request_turn_id,
      Event:msg.request_event_key,Attempt:msg.interaction_attempt_id}:{}),User:String(user),Host:host,Revision:g.revision,Action:action,Request:msg.request_id,Session:msg.session_id,
    Row:row,Source:source,Generation:generation,Workspace:workspace,Mode:ctx?.mode,Origin:origin?.session,
    OriginRow:origin?.row,OriginGeneration:origin?.generation,OriginSource:origin?.source,
    Body:createHash('sha256').update(msg.content??'').digest('hex'),Expires:Date.now()+15000}
  writeFileSync(join(dir,key),JSON.stringify(ticket),{mode:0o600,flag:'wx'})
  msg.pilot_ticket=key
  return true
 }catch{return false}
}

import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,lstat,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import type pg from 'pg'
import {authorize} from '../session-progress/history.js'
import {getSessionRuntimePolicy} from '../db.js'
import {allowed,grant} from './policy.js'
import {localPilot} from './local-im.js'
import {readSocket,inspect} from './host.js'

export interface Online {isTeamDaemonOnline(host:string,user:number):boolean}
type Input=Record<string,unknown>
function exact(input:unknown,keys:string[]):input is Input {
  return !!input && typeof input==='object' && !Array.isArray(input) &&
    Object.keys(input).length===keys.length && keys.every(k=>Object.hasOwn(input,k))
}
const id=(x:unknown)=>typeof x==='string' && x.length<=256 && !!x.trim()
export function workspaceInput(op:string,input:unknown,workspace:string) {
  if(op==='list')return exact(input,[])
  if(op==='confirm'||op==='preview'){
    if(!exact(input,op==='preview'?['selection']:['selection','fingerprint']))return false
    const q=input.selection
    return exact(q,['request_id','invocation_id','repository_id','workspace_id','snapshot_id']) &&
      Object.values(q).every(id) && q.workspace_id===workspace &&
      (op==='preview'||(typeof input.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(input.fingerprint)))
  }
  return ['check','history','skills','read'].includes(op) &&
    exact(input,op==='read'?['workspace_id','request_id']:['workspace_id']) &&
    input.workspace_id===workspace && (op!=='read'||id(input.request_id))
}

async function binding(pool:Pick<pg.Pool,'query'>,router:Online,user:number,op:string){
  const host=process.env.POCKETCTL_PILOT_DAEMON
  const path=process.env.POCKETCTL_PILOT_INSPECT_SOCKET
  const revision=grant(user).revision
  if(!revision || !localPilot() || !host || !path || !router.isTeamDaemonOnline(host,user))return
  const raw=await readFile(process.env.POCKETCTL_PILOT_WORKSPACE!)
  const {User,Generation,Workspace,Binding:s}=JSON.parse(raw.toString())
  if(User!==String(user)||s?.daemon_id!==host||!id(s.session_id)||!id(s.row)||!id(s.revision)||!id(s.workspace_id))return
  const b=await authorize(pool,user,s.session_id,host)
  if(!b||String(b.id)!==s.row||b.managed_by_team||b.source!=='daemon')return
  const p=await getSessionRuntimePolicy(pool,b.session_id,user)
  if(!p||p.daemonId!==host||p.isSubagent||p.personalReadOnly||p.syncStoppedAt||p.controlMode!=='managed'||p.agentType!=='codex')return
  const proof=await inspect(path,host,b.session_id)
  const query=op==='confirm'||op==='preview'
  if(proof.role!=='execute'||proof.generation!==Generation||proof.workspace!==Workspace||proof.cwd!==s.cwd||
     proof.approval!=='on-request'||(query&&!proof.idle))return
  const {rowCount}=await pool.query(`SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND daemon_id=$3 AND session_id=$4 AND cwd=$5
    AND archived_at IS NULL AND sync_stopped_at IS NULL AND parent_session_id IS NULL AND NOT coalesce(is_subagent,false)
    AND source='daemon' AND control_mode='managed' AND agent_type='codex' AND ($6::boolean=false OR status='idle')`,
    [b.id,user,host,b.session_id,s.cwd,query])
  const can=(scope:string)=>allowed(user,scope,host,'daemon')
  if(!rowCount||!can('workspace.read')||(query&&!can('workspace.query'))||
    (['read','history','observations'].includes(op)&&!can('verify.read'))||!router.isTeamDaemonOnline(host,user)||grant(user).revision!==revision)return
  return {path,s,revision,digest:createHash('sha256').update(raw).digest('hex')}
}

// Snapshot the grant before IPC, then verify the same live scope before releasing a result.
// A timeout on confirm is ambiguous. The caller may only read the original request.
export async function workspaceHost<T>(pool:Pick<pg.Pool,'query'>,router:Online,user:number,op:string,input:Input,session?:string){
  const b=await binding(pool,router,user,op)
  if(!b||session!==undefined && b.s.session_id!==session)return
  if(session!==undefined && op==='check') input={workspace_id:b.s.workspace_id}
  // Journal batches are internal. Never expose raw proofs through /workspace/:op.
  if(op==='observations'){
    if(!session || session!==b.s.session_id || !exact(input,[]))return
  }else if(!workspaceInput(op,input,b.s.workspace_id))return
  if(op==='skills'&&b.s.revision!==b.revision)return [] as T
  if(op==='skills'&&!allowed(user,'workspace.query',b.s.daemon_id,'daemon'))return [] as T
  const dir=process.env.POCKETCTL_PILOT_TICKETS!
  const st=await lstat(dir)
  if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o777)!==0o700||await realpath(dir)!==dir)return
  const key=randomUUID()
  await writeFile(join(dir,key+'.workspace'),JSON.stringify({User:String(user),Revision:b.revision,Digest:b.digest,
    Op:op,Request:input.request_id,Selection:input.selection,Fingerprint:input.fingerprint,Expires:Date.now()+15000}),
    {mode:0o600,flag:'wx'})
  const result=await readSocket<T>(b.path,'/workspace/'+op,key)
  const after=await binding(pool,router,user,op)
  if(!after||after.digest!==b.digest||after.revision!==b.revision)throw Error('workspace changed')
  return result
}

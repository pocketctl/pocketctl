import {type Observation,validObservation} from './observation.js'
export {type Observation,validObservation,observationKey} from './observation.js'
import { request } from 'node:http'
import { dirname,isAbsolute } from 'node:path'
import { lstat,realpath } from 'node:fs/promises'
import type pg from 'pg'
import {authorize} from '../session-progress/history.js'
import {verifyLocalDirectories, type PersonalOptions, type RuntimeProof} from '../session-handoff/personal.js'
import {allowed,grant} from './policy.js'
import {localPilot} from './local-im.js'

export async function readSocket<T>(socketPath:string,path:string,ticket?:string):Promise<T>{
  const directory=dirname(socketPath)
  const [dir,file]=await Promise.all([lstat(directory),lstat(socketPath)])
  if(!isAbsolute(socketPath)||await realpath(directory)!==directory||
     !dir.isDirectory()||!file.isSocket()||dir.uid!==process.getuid?.()||file.uid!==dir.uid||
     (dir.mode&0o777)!==0o700||(file.mode&0o777)!==0o600)throw Error('unavailable')
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,agent:false,method:ticket?'POST':'GET',path,headers:ticket?{'X-Workspace-Ticket':ticket}:undefined,
      signal:AbortSignal.timeout(ticket?16000:1500)},res=>{
      let text=''
      res.setEncoding('utf8')
      res.on('error',reject)
      res.on('data',chunk=>{text+=chunk;if(text.length>(ticket?524288:16384))res.destroy(Error('overflow'))})
      res.on('end',()=>{
        try {
          if(ticket&&res.statusCode===409)throw Error('workspace changed')
          if(res.statusCode!==200)throw Error('unavailable')
          resolve(JSON.parse(text))
        }catch(error){reject(error)}
      })
    })
    req.on('error',reject)
    req.end()
  })
}

export async function inspect(socketPath:string,host:string,id:string){
  const r=await readSocket<Observation>(socketPath,'/session?'+new URLSearchParams({host,id}))
  if(!validObservation(r,host,id))throw Error('unavailable')
  return r
}
export function allocations(path:string,host:string,user:number){
  return readSocket<Array<{role:string;cwd:string;workspace:string;home:string}>>(path,'/roots?'+new URLSearchParams({host,user:String(user)}))
}
// Never treat an idle observation as a write fence. In particular, a
// mutable read-only session cannot act as an independent immutable reviewer.
export function localInspector(pool:pg.Pool,router:PersonalOptions['router']):PersonalOptions['inspect'] {
  return async (user,source,hosts)=>{
    const path=process.env.POCKETCTL_PILOT_INSPECT_SOCKET
    const host=process.env.POCKETCTL_PILOT_DAEMON
    if(!localPilot() || !host || !path || !hosts.includes(host) || source.daemon_id!==host ||
       !allowed(user,'handoff',host) || !router.isTeamDaemonOnline(host,user))return []
    const {rows}=await pool.query(`SELECT id::text AS row,session_id,cwd,source,status,xmin::text AS version FROM sessions
      WHERE user_id=$1 AND daemon_id=$2 AND source IN ('terminal','daemon') AND control_mode='managed'
      AND agent_type='codex' AND NOT coalesce(is_subagent,false) AND parent_session_id IS NULL
      AND archived_at IS NULL AND sync_stopped_at IS NULL ORDER BY (session_id=$3) DESC,id DESC LIMIT 16`,
      [user,host,source.session_id])
    const result:RuntimeProof[]=[]
    for(const row of rows){
      const b=await authorize(pool,user,row.session_id,host)
      if(!b||!allowed(user,'handoff',host,row.source)||b.managed_by_team||String(b.id)!==row.row)continue
      const sample:Observation|null=await inspect(path,host,row.session_id).catch(()=>null)
      // A pending status projection does not establish a different permission.
      // Leave the creation unconfirmed until both observations agree.
      if(row.session_id!==source.session_id && (row.status!=='idle'||!sample?.idle))continue
      if(!sample || sample.mutable!==false || sample.host!==host || sample.session!==row.session_id || sample.cwd!==row.cwd ||
        !sample.started || !sample.workspace || !sample.generation || sample.source!==row.source ||
        !['execute','source','review'].includes(sample.role) ||
        (sample.role==='review' && (sample.approval!=='never'||sample.sandbox!=='read-only')) ||
        !['workspace-write','read-only'].includes(sample.sandbox))continue
      // Never publish a binding if the sampled Relay row changed during IPC.
      const stable=await pool.query('SELECT 1 FROM sessions WHERE id=$1 AND xmin::text=$2',[row.row,row.version])
      if(!stable.rowCount || !allowed(user,'handoff',host,row.source))continue
      result.push({daemon_id:host,cwd:sample.cwd,agent:'codex',generation:sample.generation,workspace:sample.workspace,
        exists:false,authorized:true,isolated:sample.role==='execute',sandbox:sample.sandbox,canWrite:sample.sandbox==='workspace-write',
        canElevate:sample.mutable || !sample.generation,
        session:{row:row.row,session_id:row.session_id,idle:sample.idle===true,writesStopped:false}})
    }
    if(!result.some(r=>r.session?.session_id===source.session_id && r.session.row===source.row))return []
    if(allowed(user,'handoff',host,'daemon')){
      for(const r of await allocations(path,host,user).catch(()=>[])){
        const review=r.role==='review'
        if(!r.home||(!review&&r.role!=='execute')||(review&&!allowed(user,'review',host,'daemon')))continue
        result.push({daemon_id:host,cwd:r.cwd,agent:'codex',generation:r.home,workspace:r.workspace,
          exists:false,authorized:true,isolated:!review,sandbox:review?'read-only':'workspace-write',canWrite:!review,canElevate:false})
      }
    }
    if(!router.isTeamDaemonOnline(host,user)||grant(user).revision!==source.revision)return []
    return verifyLocalDirectories(host,result)
  }
}

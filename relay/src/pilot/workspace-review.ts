import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import type pg from 'pg'
import {pinReviewWorkspace,type ReviewWorkspaceReader} from '../agent-integration/review-workspace.js'
import type {WorkspaceRead} from '../agent-integration/workspace-check.js'
import type {ReviewDelivery} from '../agent-integration/review-notes.js'
import {workspaceHost,type Online} from './workspace-host.js'
import {allowed,grant} from './policy.js'

type DB=Pick<pg.Pool,'query'>
type Snapshot=WorkspaceRead['snapshot']
type Pin=NonNullable<ReturnType<typeof pinReviewWorkspace>>
export type DispatchPin={pin:Pin;enrollment:string}
const permits=(user:number,host:string)=>allowed(user,'verify.read',host,'daemon')&&allowed(user,'workspace.read',host,'daemon')

// Sample outside the dispatch transaction. The admission ticket carries the
// matching config digest and snapshot for a second check in the daemon.
export async function prepareReview(db:DB,router:Online,user:number,request:string,session:string){
  const path=process.env.POCKETCTL_PILOT_WORKSPACE
  if(!path)return
  const raw=await readFile(path)
  const {Binding:b,User}=JSON.parse(raw.toString())
  if(b.session_id!==session)return
  if(User!==String(user)||!permits(user,b.daemon_id)||grant(user).revision!==b.revision)throw Error('denied')
  const row=await db.query("SELECT record FROM session_handoffs WHERE user_id=$1 AND request_id=$2 AND runtime_binding IS NULL",[user,request])
  const r:ReviewDelivery=row.rows[0]?.record
  if(!r||r.request_id!==request||r.source.session_id!==session||r.phase!=='waiting')throw Error('changed')
  const s=await workspaceHost<Snapshot>(db,router,user,'check',{},session)
  if(!s||!permits(user,b.daemon_id)||!(await readFile(path)).equals(raw)||
    s.versions.some(v=>!v.directory_id||!v.directory))throw Error('changed')
  const pin=pinReviewWorkspace(user,r,s)
  if(!pin)throw Error('version unavailable')
  // Commit the immutable pin *before* control admission. Never wait on the
  // host while holding the journal lock. A retry cannot replace this row.
  const saved=await db.query(`UPDATE session_handoffs SET workspace_pin=$3
    WHERE user_id=$1 AND request_id=$2 AND workspace_pin IS NULL AND runtime_binding IS NULL
      AND source_row=$4 AND record=$5::jsonb AND record->>'phase'='waiting'`,
    [user,request,pin,r.source.row,r])
  if(saved.rowCount!==1)throw Error('changed')
  return {pin,enrollment:createHash('sha256').update(raw).digest('hex')}
}

// The journal, never the browser, chooses which tool receipts to inspect.
// There is no enterprise connector in the local pilot.
type Batch={snapshot:Snapshot;results:WorkspaceRead['result'][];partial:boolean;truncated:boolean}

export async function hostObservations(db:DB,router:Online,user:number,session:string):Promise<{snapshot:Snapshot;checks:Pick<WorkspaceRead,'result'|'current'>[];partial:boolean;truncated:boolean}>{
  const rev=grant(user).revision
  const data=await workspaceHost<Batch>(db,router,user,'observations',{},session)
  const s=data?.snapshot
  if(!s || !data || s.session_id!==session || !permits(user,s.daemon_id) || grant(user).revision!==rev ||
    typeof data.partial!=='boolean'||typeof data.truncated!=='boolean'||!Array.isArray(data.results) ||
    !s.snapshot_id || !Array.isArray(s.versions)||s.versions.length>8 || data.results.length>s.versions.length)
    throw Error('workspace unavailable')
  const repos=new Set(s.versions.map(v=>v.repository_id))
  const requests=new Set<string>()
  const calls=new Set<string>()
  const checks=data.results.map(result=>{
    const c=result.call
    if(!c.request_id||requests.has(c.request_id)||!repos.delete(c.repository_id)||c.revision!==s.revision||
      c.session_id!==s.session_id||c.workspace_id!==s.workspace_id||c.daemon_id!==s.daemon_id||
      c.requirement_ref!==s.requirement_ref||c.environment!==s.environment)throw Error('ambiguous receipt')
    requests.add(c.request_id)
    const call=result.proof?.call_id
    if(call && calls.has(call))throw Error('ambiguous receipt')
    if(call)calls.add(call)
    return {result,current:{pipeline_id:'',report_id:'',check_id:''}}
  })
  if(new Set(s.versions.map(v=>v.repository_id)).size!==s.versions.length)throw Error('ambiguous snapshot')
  return {snapshot:s,checks,truncated:data.truncated,partial:data.partial||data.truncated||repos.size!==0}
}

export function workspaceReader(router:Online):ReviewWorkspaceReader{
  return async(db,user,r)=>{
    const q=await db.query('SELECT workspace_pin FROM session_handoffs WHERE user_id=$1 AND request_id=$2 AND source_row=$3',
      [user,r.request_id,r.source.row])
    const pin:Pin|undefined=q.rows[0]?.workspace_pin
    if(!pin)return null
    const {daemon_id,session_id}=r.source
    if(!permits(user,daemon_id))throw Error('denied')
    const batch=await hostObservations(db,router,user,session_id)
    if(!permits(user,daemon_id))throw Error('denied')
    return {pin,...batch}
  }
}

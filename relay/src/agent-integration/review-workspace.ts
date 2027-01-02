import type pg from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { digest } from './im-repository.js'
import type { ReviewDelivery } from './review-notes.js'
import { cleanVersion, projectWorkspaceChecks, type WorkspaceCheckInput, validCheckTime, type WorkspaceRead } from './workspace-check.js'

type Snapshot=WorkspaceRead['snapshot']
type Dispatch=Pick<ReviewDelivery,'request_id'|'source'|'target'|'preview_sha256'|'operation'|'mode'>

function validate(r:Dispatch,s:Snapshot) {
  if (r.mode!=='review' || r.operation!=='deliver' || !r.request_id ||
      !/^[a-f0-9]{64}$/.test(r.preview_sha256??'') || !r.target || r.target.row===r.source.row ||
      s.row!==r.source.row || s.daemon_id!==r.source.daemon_id || s.session_id!==r.source.session_id ||
      !s.row || !s.session_id || !s.daemon_id || !s.requirement_ref || !s.workspace_id || !s.environment ||
      !s.revision || !s.snapshot_id || !validCheckTime(s.checked_at) || s.versions.length>8 ||
      new Set(s.versions.map(v=>v.repository_id)).size!==s.versions.length ||
      new Set(s.versions.map(v=>v.origin)).size!==s.versions.length ||
      s.versions.some(v=>!v.repository_id || !v.origin || !v.expected_branch)) throw Error('workspace denied')
}

function versions(s:Snapshot) {
  return s.versions.map(v=>({
    repository_id:v.repository_id, expected_branch:v.expected_branch,branch:v.branch,
    commit_sha:v.commit_sha,worktree:v.worktree,state:v.state,source:v.source,
    location:digest(v.origin,v.directory,v.directory_id),
  })).sort((a,b)=>a.repository_id.localeCompare(b.repository_id))
}

function identity(user:number,r:Dispatch) {
  const endpoint=(e:Dispatch['source'])=>[e.daemon_id,e.session_id,e.row,e.revision]
  return digest(user,r.request_id,r.preview_sha256,endpoint(r.source),endpoint(r.target))
}

// Only the trusted handoff dispatch transaction can persist this server-side
// association. Never synthesize it on first view or accept a client-supplied pin.
export function pinReviewWorkspace(user:number,r:Dispatch,s:Snapshot) {
  validate(r,s)
  if (!Number.isSafeInteger(user) || user<1 || s.versions.length<2 || !s.versions.every(cleanVersion)) return null
  return {identity:identity(user,r),workspace_id:s.workspace_id,revision:s.revision,
    requirement_ref:s.requirement_ref,environment:s.environment,snapshot_id:s.snapshot_id,
    checked_at:s.checked_at!,versions:versions(s)}
}

export type ReviewWorkspaceRead={
  pin:NonNullable<ReturnType<typeof pinReviewWorkspace>>
  snapshot:Snapshot
  checks:WorkspaceCheckInput[]
  partial?:boolean
  truncated?:boolean
}
export type ReviewWorkspaceReader=(db:pg.PoolClient,user:number,record:ReviewDelivery)=>Promise<ReviewWorkspaceRead|null>

const material={basis:'material_only',inspection:'materials',trustedPassed:false} as const

// Every check describes today's authorized snapshot. The opinion continues
// to refer to the original selection even when a newer pipeline succeeds.
function summarize(user:number,r:Dispatch,{pin,snapshot:s,checks,partial,truncated}:ReviewWorkspaceRead) {
  validate(r,s)
  if (pin.identity!==identity(user,r) || pin.workspace_id!==s.workspace_id ||
      pin.requirement_ref!==s.requirement_ref || pin.environment!==s.environment ||
      !validCheckTime(pin.checked_at) || !pin.snapshot_id || !pin.revision ||
      pin.versions.length<2 || !pin.versions.every(cleanVersion) ||
      new Set(pin.versions.map(v=>v.repository_id)).size!==pin.versions.length) throw Error('workspace denied')
  const same=pin.revision===s.revision && pin.snapshot_id===s.snapshot_id && isDeepStrictEqual(pin.versions,versions(s))
  const scope={userId:user,row:s.row,daemonId:s.daemon_id,sessionId:s.session_id}
  const reports=projectWorkspaceChecks(scope,s,checks)
  const ids=new Set([...pin.versions,...s.versions].map(v=>v.repository_id))
  const repositories=[...ids].sort().map(repository_id=>{
    const original=pin.versions.find(x=>x.repository_id===repository_id)
    const v=s.versions.find(x=>x.repository_id===repository_id)
    const report=reports.find(x=>x.repository_id===repository_id)
    // An unchanged token with changed content cannot authenticate a green
    // receipt for the old group. A fresh group may carry its own new checks.
    const check=!same && pin.snapshot_id===s.snapshot_id && report?.status==='passed'
      ?undefined:report
    return {repository_id,expected_branch:v?.expected_branch??original!.expected_branch,
      branch:v?.branch??'',commit_sha:v?.commit_sha??'',worktree:v?.worktree??'missing',
      reviewed_sha:original?.commit_sha,reviewed_branch:original?.branch,reviewed_worktree:original?.worktree,
      status:check?.status??(report?'stale':'missing'),check}
  })
  return {basis:same?'current':'stale',inspection:'materials',trustedPassed:false,
    partial:partial===true || truncated===true || repositories.some(r=>!r.check),truncated:truncated===true,
    requirement_ref:s.requirement_ref,workspace_id:s.workspace_id,environment:s.environment,revision:s.revision,
    reviewed_snapshot_id:pin.snapshot_id,reviewed_at:pin.checked_at,snapshot_id:s.snapshot_id,
    checked_at:s.checked_at,repositories} as const
}

export async function readReviewWorkspace(db:pg.PoolClient,user:number,record:ReviewDelivery,load?:ReviewWorkspaceReader) {
  if (!load) return material
  const first=structuredClone(await load(db,user,structuredClone(record)))
  if (!first) return material
  const before=summarize(user,record,first)
  const latest=await load(db,user,structuredClone(record))
  if (!latest || !isDeepStrictEqual(first.pin,latest.pin)) throw Error('workspace denied')
  // A hidden proof change can leave an identical missing/stale projection.
  const ordered=(read:ReviewWorkspaceRead)=>read.checks.map(({current,result})=>({
    current,result:{...result,call:{...result.call,target:{...result.call.target,checked_at:null}}}
  })).sort((a,b)=>
    a.result.call.repository_id.localeCompare(b.result.call.repository_id))
  if (!isDeepStrictEqual(ordered(first),ordered(latest))) throw Error('workspace changed')
  const after=summarize(user,record,latest)
  // A new sampling timestamp by itself does not invalidate the same Git state.
  if (!isDeepStrictEqual({...before,checked_at:null},{...after,checked_at:null})) throw Error('workspace changed')
  return after
}

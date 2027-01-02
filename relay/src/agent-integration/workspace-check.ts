import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Scope } from './im.js'
import { digest } from './im-repository.js'

interface Version {
  repository_id:string; origin:string; directory?:string; directory_id?:string; checked_at?:string; branch:string; expected_branch:string; commit_sha:string
  worktree:string; state:string; source:string
}
interface Context {
  workspace_id:string; revision:string; requirement_ref:string; environment:string
  daemon_id:string; session_id:string; snapshot_id:string
}
interface Result {
  call:Context & {repository_id:string; target:Version; request_id:string; invocation_id:string
    skill?:{invocation_id:string;name:string;mode:string};created_at?:string}
  stage:string; source:string; verification:string
  proof?:{
    tool_started_at?:string;tool_finished_at?:string;observed_sha?:string
    action_id:string; request_id:string; invocation_id:string; repository_id:string; session_id:string
    turn_id:string; source_turn_id?:string; event_id:string; relay_event_id?:string; call_id:string; tool_result:string
    branch:string; commit_sha:string; environment:string; pipeline_id:string; report_id:string
    check_id?:string; checked_at?:string; platform_result:string; final?:boolean; conflict?:boolean
  }
}
export interface WorkspaceRead {
  userId:number
  snapshot:Context & {row:string;versions:Version[];checked_at?:string}
  result:Result
  // Independent current platform identifiers and optional server-side native receipt.
  current:{pipeline_id:string;report_id:string;check_id:string} & Partial<Pick<NonNullable<Result['proof']>,
    'action_id'|'turn_id'|'source_turn_id'|'event_id'|'relay_event_id'|'call_id'|'checked_at'>>
}
type Status='stale'|'result_unknown'|'missing'|'passed'|'failed'
const labels={
  zh:{stale:'版本已过期',result_unknown:'结果未知',missing:'缺少证据',passed:'平台检查通过',failed:'平台检查失败'},
  en:{stale:'Outdated',result_unknown:'Unknown outcome',missing:'Missing evidence',passed:'Platform check passed',failed:'Platform check failed'},
}
const present=(s:unknown):s is string=>typeof s==='string' && !!s.trim()
const rowId=(s:unknown)=>present(s) && /^[1-9][0-9]{0,18}$/.test(s) && BigInt(s)<=9223372036854775807n
export const validCheckTime=(s:unknown):s is string=>present(s) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(s) &&
  Number.isFinite(Date.parse(s)) && Date.parse(s)<=Date.now()
export const cleanVersion=(v:Omit<Version,"origin">)=>v.worktree==='clean' && v.state==='ready' && v.source==='host_git' &&
  present(v.expected_branch) && v.expected_branch===v.branch && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.commit_sha)

// Match workspacelite.Call.Fingerprint (Go JSON field order, zero Created,
// HTML escaping). Do not expose the directory or origin in the projection.
function fingerprint(c:Result['call']) {
  const v=c.target
  const body={
    workspace_id:c.workspace_id,snapshot_id:c.snapshot_id,repository_id:c.repository_id,
    invocation_id:c.invocation_id,request_id:c.request_id,
    skill:{invocation_id:c.skill?.invocation_id,name:c.skill?.name,mode:c.skill?.mode},
    target:{directory_id:v.directory_id||undefined,repository_id:v.repository_id,directory:v.directory,expected_branch:v.expected_branch,origin:v.origin,
      branch:v.branch,commit_sha:v.commit_sha,state:v.state,worktree:v.worktree,source:v.source},
    requirement_ref:c.requirement_ref,daemon_id:c.daemon_id,session_id:c.session_id,revision:c.revision,
    environment:c.environment,created_at:'0001-01-01T00:00:00Z',
  }
  const json=JSON.stringify(body).replace(/[<>&\u2028\u2029]/g,ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'))
  return createHash('sha256').update(json).digest('hex')
}

export function projectWorkspaceCheck(scope:Scope,request:string,data:WorkspaceRead,locale:'zh'|'en'='zh') {
  if (!data || data.userId!==scope.userId || !present(request)) throw Error('denied')
  const {snapshot:s,result:r,current}=data
  const c=r.call,p=r.proof
  if (!rowId(s.row) || s.row!==scope.row || s.daemon_id!==scope.daemonId || s.session_id!==scope.sessionId ||
      c.request_id!==request || !present(c.repository_id) || !present(c.invocation_id) ||
      (['workspace_id','requirement_ref','daemon_id','session_id','environment'] as const).some(k=>!present(s[k]) || s[k]!==c[k]))
    throw Error('denied')
  const repos=s.versions.filter(v=>v.repository_id===c.repository_id)
  const v=repos[0]
  if (repos.length!==1 || !present(v.origin) || v.origin!==c.target.origin || c.target.repository_id!==c.repository_id ||
      v.directory!==c.target.directory) throw Error('denied')

  function project(status:Status,tool=false,platform=false) {
    const summary=[locale==='zh'?'主机查询':'Host query',v.repository_id,labels[locale][status],
      platform?p?.check_id:null,platform?p?.checked_at:null].filter(Boolean).join(' · ')
    return {status,source:'host' as const,trustedPassed:false as const,request_id:request,
      commit_sha:c.target.commit_sha,repository_id:v.repository_id,invocation_id:c.invocation_id,
      environment:s.environment,snapshot_id:c.snapshot_id,branch:c.target.branch,revision:c.revision,row:s.row,
      evidence:{source:'check' as const,id:digest(scope.userId,s.row,request),summary},
      ...(tool && p ? {tool_result:p.tool_result,action_id:p.action_id,call_id:p.call_id,turn_id:p.turn_id||undefined,
        tool_started_at:p.tool_started_at,tool_finished_at:p.tool_finished_at,observed_sha:p.observed_sha,
        source_turn_id:p.source_turn_id,native_event_id:p.event_id||undefined,relay_event_id:p.relay_event_id}:{}),
      ...(platform && p ? {pipeline_id:p.pipeline_id,report_id:p.report_id,
        checked_at:p.checked_at,check_id:p.check_id,platform_result:p.platform_result}:{}),
    }
  }
  if (!s.revision || c.revision!==s.revision || !s.snapshot_id || c.snapshot_id!==s.snapshot_id || c.target.directory_id!==v.directory_id ||
      r.verification==='stale' || c.target.commit_sha!==v.commit_sha || c.target.branch!==v.branch ||
      !v.expected_branch || v.expected_branch!==v.branch || c.target.expected_branch!==v.branch) return project('stale')
  if (!cleanVersion(v) || !cleanVersion(c.target)) return project('missing')
  if (r.stage==='result_unknown' || r.verification==='conflict' || p?.conflict) return project('result_unknown')
  if (!p || ![p.action_id,p.call_id].every(present) ||
      (p.relay_event_id!==undefined && !rowId(p.relay_event_id)) ||
      (p.source_turn_id!==undefined && !present(p.source_turn_id)) ||
      p.request_id!==request || p.session_id!==s.session_id || p.environment!==s.environment ||
      p.repository_id!==v.repository_id || p.invocation_id!==c.invocation_id ||
      p.branch!==v.branch || p.commit_sha!==v.commit_sha) return project('missing')
  if (c.skill ? !present(c.skill.name) || c.skill.mode!=='query' || c.skill.invocation_id!==c.invocation_id || !present(c.target.directory) ||
      !validCheckTime(c.created_at) || p.action_id!==fingerprint(c) :
      !current?.action_id || current.action_id!==p.action_id) return project('missing')
  if ((['action_id','call_id','turn_id','source_turn_id','event_id','relay_event_id'] as const)
      .some(k=>current?.[k]!==undefined && current[k]!==p[k])) return project('missing')
  // C's fixed Git subprocess has no Agent input. Never fabricate a receipt
  // or promote its exit code to a platform verdict.
  if (!p.turn_id && !p.event_id && !p.source_turn_id && !p.relay_event_id &&
      c.skill?.mode==='query' && r.source==='tool_event' && r.stage==='returned') {
    const timed=validCheckTime(p.tool_started_at) && validCheckTime(p.tool_finished_at) &&
      Date.parse(p.tool_started_at)>=Date.parse(c.created_at!) &&
      Date.parse(p.tool_finished_at)>=Date.parse(p.tool_started_at)
    return project('missing',timed && (p.tool_result==='failed' ||
      (p.tool_result==='passed' && p.observed_sha===v.commit_sha)))
  }
  if (p.observed_sha!==undefined && p.observed_sha!==v.commit_sha) return project('missing')
  if (!present(p.event_id) || !present(p.turn_id)) return project('missing')
  const tool=['passed','failed'].includes(p.tool_result) &&
    ((r.stage==='returned' && r.source==='tool_event') || (r.stage==='platform' && r.source==='host_query'))
  if (!tool || r.verification!=='host_observed' || r.stage!=='platform' || p.final!==true ||
      !validCheckTime(p.checked_at) || (c.created_at && Date.parse(p.checked_at)<Date.parse(c.created_at)) ||
      ![p.pipeline_id,p.report_id,p.check_id,current?.pipeline_id,current?.report_id,current?.check_id].every(present))
    return project('missing',tool)
  if (p.pipeline_id!==current.pipeline_id || p.report_id!==current.report_id || p.check_id!==current.check_id ||
      (current.checked_at!==undefined && current.checked_at!==p.checked_at)) return project('stale',tool)
  if (p.tool_result!=='passed' || !['passed','failed'].includes(p.platform_result)) return project('missing',tool)
  return project(p.platform_result==='passed'?'passed':'failed',true,true)
}

// load is read-only. A fresh authorization and observation must fence every projection.
export async function readWorkspaceCheck(scope:Scope,request:string,
  load:(scope:Scope,request:string)=>Promise<WorkspaceRead|null>,locale:'zh'|'en'='zh') {
  const origin=Object.freeze({...scope})
  const first=structuredClone(await load(origin,request))
  if (!first) throw Error('denied')
  const report=projectWorkspaceCheck(origin,request,first,locale)
  const live=await load(origin,request)
  if (!live) throw Error('denied')
  projectWorkspaceCheck(origin,request,live,locale)
  if (first.snapshot.revision!==live.snapshot.revision || first.snapshot.workspace_id!==live.snapshot.workspace_id ||
      first.snapshot.requirement_ref!==live.snapshot.requirement_ref || first.snapshot.environment!==live.snapshot.environment)
    throw Error('denied')
  const state=(data:WorkspaceRead)=>data.snapshot.versions.map(({checked_at,...v})=>v)
  if (first.snapshot.snapshot_id!==live.snapshot.snapshot_id || !isDeepStrictEqual(state(first),state(live)) ||
      !isDeepStrictEqual(first.current,live.current) || !isDeepStrictEqual(first.result,live.result))
    return projectWorkspaceCheck(origin,request,{...first,result:{...first.result,verification:'stale'}},locale)
  return report
}

export type WorkspaceCheckInput=Pick<WorkspaceRead,'result'|'current'>

// The authorized host selects the newest receipt per repository. Refuse
// duplicates here instead of deciding which observation looks more favorable.
export function projectWorkspaceChecks(scope:Scope,snapshot:WorkspaceRead['snapshot'],
    checks:WorkspaceCheckInput[],locale:'zh'|'en'='zh') {
  const ids=new Set(snapshot.versions.map(v=>v.repository_id))
  if (!Number.isSafeInteger(scope.userId) || scope.userId<1 || !rowId(scope.row) ||
      scope.row!==snapshot.row || scope.daemonId!==snapshot.daemon_id || scope.sessionId!==snapshot.session_id ||
      ids.size!==snapshot.versions.length || ids.size>8 || checks.length>ids.size) throw Error('ambiguous checks')
  const repositories=new Set<string>(),requests=new Set<string>()
  const calls=new Set<string>()
  const reports=checks.map(({result,current})=>{
    const {repository_id,request_id}=result.call
    if (!ids.has(repository_id) || repositories.has(repository_id) || requests.has(request_id))
      throw Error('ambiguous checks')
    const call=result.proof?.call_id
    if (call && calls.has(call)) throw Error('ambiguous checks')
    if (call) calls.add(call)
    repositories.add(repository_id)
    requests.add(request_id)
    return projectWorkspaceCheck(scope,request_id,{userId:scope.userId,snapshot,result,current},locale)
  })
  return reports.sort((a,b)=>a.repository_id.localeCompare(b.repository_id))
}

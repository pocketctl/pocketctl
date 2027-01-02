import { readFileSync } from 'node:fs'
import type { SessionRuntimePolicy } from '../db.js'

// Enrollment is fixed for the lifetime of a server. Removing a grant from the
// live policy file must not turn an enrolled account into an unrestricted one.
export function enrolled(user: number | null): user is number {
  return !!user && (process.env.POCKETCTL_PILOT_USERS ?? '').split(',').some(id=>id.trim()===String(user))
}
const strings=(x:unknown):string[]=>Array.isArray(x) ? x.filter((s):s is string=>typeof s==='string' && !!s) : []
export function liveExpiry(expires:unknown):expires is number {
  const now=Date.now()
  return typeof expires==='number' && Number.isSafeInteger(expires) && expires>now && expires<=now+3600000
}

export function grant(user:number) {
  const {expires,...scope}=grantSnapshot(user)
  return scope
}

export function grantSnapshot(user:number) {
  const {prepare,...scope}=readPolicy(user)
  return scope
}

const remoteReads=new Set(['host.inspect','review','board.read','handoff.read','continuity.read'])
function readPolicy(user:number) {
  const empty={hosts:[] as string[],teams:[] as string[],allow:[] as string[],sources:[] as string[],revision:'',expires:0,prepare:undefined}
  if(!enrolled(user)) return empty
  try {
    const row=JSON.parse(readFileSync(process.env.POCKETCTL_PILOT_FILE!,'utf8'))[String(user)]
    // Absolute Unix milliseconds. Legacy unbounded files must be reissued.
    if(!liveExpiry(row.expires))return empty
    if(typeof row.revision!=='string'||!row.revision.trim())return empty
    const requested=strings(row.allow)
    const preparing=requested.includes('review.prepare')
    const mapped=row.prepare!==undefined
    const dispatch=process.env.POCKETCTL_PILOT_REMOTE_DISPATCH==='1' && process.env.POCKETCTL_PILOT_LOCAL!=='1'
    // A stale mapping, mixed privileges or partial rotation must not enable
    // either write path. Prepare and dispatch never share a window.
    const prepare=dispatch && mapped && preparing && requested.includes('review') &&
      requested.every(cap=>cap==='review.prepare'||remoteReads.has(cap)) ? row.prepare : undefined
    const allow=requested.filter(cap=>process.env.POCKETCTL_PILOT_REMOTE_READ!=='1' ||
      remoteReads.has(cap) || (cap==='review.prepare' && !!prepare) ||
      (dispatch && !mapped && !preparing && (cap==='handoff'||cap==='review.dispatch')))
    return {hosts:strings(row.hosts),teams:strings(row.teams),allow,prepare,
      sources:strings(row.sources),revision:row.revision as string,expires:row.expires}
  } catch { return empty }
}
export function allowed(user:number, capability:string, host:string|null, source?:string|null) {
  const g=grant(user)
  return !!host && g.hosts.includes(host) && g.allow.includes(capability) &&
    (source===undefined || (!!source && g.sources.includes(source)))
}
const reads = new Set(['replay','replay_task_snapshot','replay_subagent','get_session_meta','get_tool_output',
 'set_locale','ping','list_sessions','list_daemons','list_commands','list_invocations','list_directory','search_directory',
 'read_codex_rate_limits','session_sync_list','session_document_resolve','list_projects'])
// A status lookup has no session yet. Bind it to the original host and
// re-read the scope after the database lookup, without granting control.
export function createLookupRevision(user:number, host:string):string | null {
  const scope=grant(user)
  return scope.hosts.includes(host) && scope.sources.includes('daemon') &&
    ['handoff.read','review','host.inspect'].every(key=>scope.allow.includes(key))
    ? scope.revision : null
}
export function capability(msg:Record<string,unknown>) {
  const type=String(msg.type)
  if(reads.has(type) || (type==='message_queue' && msg.action==='read'))return null
  if(type==='message_queue'){
    if(msg.action==='resume')return 'resume'
    if(msg.action==='enqueue'||msg.action==='steer')return 'message'
    return 'control'
  }
  if(['approval_response','question_response','question_reject','mcp_elicitation_response','interactive_response'].includes(type))return 'approval'
  if(type==='invoke_command'||(type==='user_message'&&msg.invocation_id))return 'skill.invoke'
  if(type==='user_message'||type.startsWith('message_queue_'))return 'message'
  if(type==='session_create'||type==='session_adopt'||type==='session_resume')return 'resume'
  return 'control'
}
export function canSend(user:number|null,msg:Record<string,unknown>,policy?:SessionRuntimePolicy|null,host?:string|null) {
  if(!enrolled(user))return true
  if(!policy&&msg.type==='session_create'&&process.env.POCKETCTL_PILOT_REMOTE_READ==='1')return prepareReviewer(user,msg,host)
  const cap=capability(msg)
  if(!cap)return true
  const daemon=policy?.daemonId ?? host
  if(process.env.POCKETCTL_PILOT_TICKETS && daemon===process.env.POCKETCTL_PILOT_DAEMON &&
    (msg.queue_dispatch || (msg.type==='message_queue' && msg.action!=='read') ||
      String(msg.type).startsWith('message_queue_')))return false
  if(msg.daemon_id && msg.daemon_id!==daemon)return false
  if(!policy) return !msg.session_id && allowed(user,cap,daemon??null,'daemon')
  if(policy.personalReadOnly || policy.syncStoppedAt || policy.isSubagent || policy.source==='observer'
    || policy.controlMode==='legacy_read_only' || (policy.agentType==='codex' && policy.controlMode!=='managed'))return false
  if(!allowed(user,cap,daemon??null,policy.source))return false
  if(cap==='message' && ['completed','exited','failed','stopped','error'].includes(policy.status??'') &&
    !allowed(user,'resume',daemon??null,policy.source))return false
  return true
}

// A single operator-provisioned, empty reviewer. The browser cannot supply a
// prompt, permission profile, home, path override, tools or extra arguments.
function prepareReviewer(user:number,msg:Record<string,unknown>,host?:string|null){
  const g=readPolicy(user)
  return !!host && msg.daemon_id===host && msg.agent==='codex' && msg.type==='session_create' &&
    Object.keys(msg).sort().join(',')==='agent,cwd,daemon_id,request_id,type' &&
    g.hosts.includes(host) && g.sources.includes('daemon') && g.allow.includes('review.prepare') &&
    g.prepare?.host===host && typeof msg.cwd==='string' && msg.cwd===g.prepare.cwd &&
    typeof msg.request_id==='string' && /^[0-9a-f-]{36}$/.test(msg.request_id) && msg.request_id===g.prepare.request
}

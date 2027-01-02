import {isDeepStrictEqual} from 'node:util'
import {hostObservations} from './workspace-review.js'
import {workspaceHost,type Online} from './workspace-host.js'
import type {FastifyInstance} from 'fastify'
import type pg from 'pg'
import {readFileSync} from 'node:fs'
import {projectWorkspaceChecks,readWorkspaceCheck,type WorkspaceRead} from '../agent-integration/workspace-check.js'
import {getSessionRuntimePolicy} from '../db.js'
import {authorize} from '../session-progress/history.js'
import {allowed,grant} from './policy.js'
import {localPilot} from './local-im.js'
import {actor} from './routes.js'

// Read-only import from the isolated host. No browser-provided paths or results.
// Exposing an executor requires a live, fenced host channel.
type Export = WorkspaceRead & {snapshot:WorkspaceRead['snapshot'] & {cwd:string;title:string}}
async function load(pool:pg.Pool,user:number,verify=false) {
  if(!localPilot() || !process.env.POCKETCTL_PILOT_EXPORT) return null
  const data:Export = JSON.parse(readFileSync(process.env.POCKETCTL_PILOT_EXPORT,'utf8'))
  const s=data.snapshot
  if(data.userId!==user || !s.session_id || !s.daemon_id || !s.row || !s.revision)return null
  const b=await authorize(pool,user,s.session_id,s.daemon_id)
  if(!b || b.managed_by_team || String(b.id)!==s.row || b.source!=='daemon') return null
  const p=await getSessionRuntimePolicy(pool,b.session_id,user)
  if(!p || p.personalReadOnly || p.syncStoppedAt || p.controlMode!=='managed' || p.agentType!=='codex')return null
  const row=await pool.query('SELECT 1 FROM sessions WHERE user_id=$1 AND id=$2 AND cwd=$3 AND daemon_id=$4 AND session_id=$5',
    [user,b.id,s.cwd,s.daemon_id,s.session_id])
  if(!row.rowCount || !allowed(user,'workspace.read',s.daemon_id,b.source) ||
    (verify && !allowed(user,'verify.read',s.daemon_id,b.source)))return null
  return data
}

export function registerWorkspace(app:FastifyInstance,pool:pg.Pool,router:Online) {
  app.post('/api/pilot/workspace/:op',{bodyLimit:4096},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store')
    const user=await actor(req,pool)
    const op=(req.params as {op:string}).op
    const body=req.body as {workspace_id?:string;request_id?:string}
    if(process.env.POCKETCTL_PILOT_WORKSPACE!==undefined){
      if(!user)return reply.code(404).send()
      try {
        const result=await workspaceHost(pool,router,user,op,body)
        if(result===undefined)return reply.code(403).send()
        return result
      }catch(error){return reply.code((error as Error).message==='workspace changed'?409:503).send()}
    }
    reply.header('X-Workspace-Mode','offline')
    const data=user && await load(pool,user,op==='read'||op==='history')
    if(!data) return reply.code(404).send()
    const {snapshot:s,result}=data
    if(op==='list')return [s]
    if(body?.workspace_id!==s.workspace_id)return reply.code(404).send()
    if(op==='check')return s
    if(op==='skills')return []
    if(op==='history')return [result.call.request_id]
    if(op==='read'&&body.request_id===result.call.request_id)return result
    return reply.code(403).send()
  })
  app.get('/api/pilot/evidence/:session',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store')
    const user=await actor(req,pool)
    if(!user || !grant(user).allow.includes('board.read'))return reply.code(404).send()
    const policyRevision=grant(user).revision
    if(process.env.POCKETCTL_PILOT_WORKSPACE!==undefined){
      const id=(req.params as {session:string}).session
      const can=(host:string)=>grant(user).revision===policyRevision &&
        allowed(user,'board.read',host,'daemon') && allowed(user,'verify.read',host,'daemon')
      const first=await hostObservations(pool,router,user,id).catch(()=>null)
      if(!first||!can(first.snapshot.daemon_id))return reply.code(404).send()
      const fresh=await hostObservations(pool,router,user,id).catch(()=>null)
      if(!fresh||!can(fresh.snapshot.daemon_id))return reply.code(404).send()
      const stable=(batch:typeof first)=>({...batch,snapshot:{...batch.snapshot,checked_at:null,
        versions:batch.snapshot.versions.map(({checked_at,...v})=>v).sort((a,b)=>a.repository_id.localeCompare(b.repository_id))},
        checks:batch.checks.map(({result,current})=>({current,result:{...result,call:{...result.call,
          target:{...result.call.target,checked_at:null}}}})).sort((a,b)=>a.result.call.repository_id.localeCompare(b.result.call.repository_id))})
      if(!isDeepStrictEqual(stable(first),stable(fresh)))return reply.code(409).send()
      const {snapshot:s,checks,partial,truncated}=fresh
      const scope={userId:user,daemonId:s.daemon_id,sessionId:id,row:s.row}
      let reports
      try{
        reports=projectWorkspaceChecks(scope,s,checks,(req.query as {lang?:string}).lang==='en'?'en':'zh')
      }catch{return reply.code(404).send()}
      const {workspace_id,revision,daemon_id,session_id,row,requirement_ref,environment,snapshot_id}=s
      const versions=s.versions.map(({repository_id,expected_branch,branch,commit_sha,worktree,state,source})=>
        ({repository_id,expected_branch,branch,commit_sha,worktree,state,source}))
      if((req.query as {format?:string}).format==='board')return {userId:user,reports,partial,truncated,
        snapshot:{workspace_id,revision,daemon_id,session_id,row,requirement_ref,environment,snapshot_id,
          checked_at:(s as typeof s & {checked_at:string}).checked_at,versions}}
      return versions.map(v=>({source:'resource',id:snapshot_id+'/'+v.repository_id,
        summary:[v.repository_id,v.branch,v.commit_sha,v.worktree].join(' · ')}))
    }
    const data=await load(pool,user,true)
    if(!data || data.snapshot.session_id!==(req.params as {session:string}).session)return (req.query as {format?:string}).format==='board'?reply.code(404).send():[]
    const {snapshot:s,result}=data
    const report=await readWorkspaceCheck({userId:user,daemonId:s.daemon_id,sessionId:s.session_id,row:s.row},
      result.call.request_id,async()=>load(pool,user,true),(req.query as {lang:string}).lang==='en'?'en':'zh')
    if(!allowed(user,'board.read',s.daemon_id,'daemon'))return reply.code(404).send()
    if((req.query as {format?:string}).format==='board'){
      const live=await load(pool,user,true)
      if(!live || grant(user).revision!==policyRevision || !allowed(user,'board.read',s.daemon_id,'daemon') ||
        JSON.stringify(live.snapshot)!==JSON.stringify(s) ||
        live.snapshot.row!==s.row || live.snapshot.session_id!==s.session_id ||
        live.snapshot.daemon_id!==s.daemon_id || live.snapshot.revision!==s.revision ||
        JSON.stringify(live.current)!==JSON.stringify(data.current) ||
        JSON.stringify(live.result)!==JSON.stringify(result))return reply.code(404).send()
      const {workspace_id,revision,daemon_id,session_id,row,requirement_ref,environment,snapshot_id,versions}=s
      return {userId:user,snapshot:{workspace_id,revision,daemon_id,session_id,row,requirement_ref,environment,snapshot_id,
        checked_at:(s as typeof s & {checked_at?:string}).checked_at,
        versions:versions.map(({repository_id,expected_branch,branch,commit_sha,worktree,state,source})=>
          ({repository_id,expected_branch,branch,commit_sha,worktree,state,source}))},report}
    }
    return [...s.versions.map(v=>({source:'resource',id:s.snapshot_id+'/'+v.repository_id,
      summary:[v.repository_id,v.branch,v.commit_sha,v.worktree].join(' · ')})),report.evidence]
  })
}

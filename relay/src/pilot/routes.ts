import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {isAppReviewDemoDaemon} from '../config/app-review-demo.js'
import {personalTiming} from '../board/personal-timing.js'
import type {FastifyInstance,FastifyRequest} from 'fastify'
import type pg from 'pg'
import {verifyAccessTokenWithRevocation} from '../auth.js'
import {authorize} from '../session-progress/history.js'
import {boardTiming} from '../team/board-timing.js'
import {allowed,enrolled,grant,grantSnapshot} from './policy.js'

export async function actor(req:FastifyRequest,pool:pg.Pool){
 const header=req.headers.authorization
 if(!header?.startsWith('Bearer '))return null
 return (await verifyAccessTokenWithRevocation(header.slice(7),pool))?.userId??null
}
type Policy=ReturnType<typeof grantSnapshot>
export type PersonalBoardScope={hosts:string[],sources:string[],revision:string}
// Only an original server-side result may anchor a later read. No client key
// can grant access, and every invocation checks both the policy and ownership.
const anchors=new WeakMap<PersonalBoardScope,string>()
function boardPolicy(g:Policy){
 return process.env.POCKETCTL_PILOT_REMOTE_READ==='1' && process.env.POCKETCTL_PILOT_LOCAL!=='1' &&
   !!g.revision && g.allow.includes('board.read') && g.hosts.length>0
}
function boardRange(g:Policy,owned:string[]):PersonalBoardScope|null {
 if(!boardPolicy(g))return null
 const hosts=owned.filter(h=>h.trim() && !isAppReviewDemoDaemon(h) && g.hosts.includes(h))
 const sources=['terminal','daemon'].filter(s=>g.sources.includes(s))
 return hosts.length && sources.length ? {hosts,sources,revision:g.revision} : null
}
function boardKey(user:number,g:Policy,range:PersonalBoardScope){
 return createHash('sha256').update(JSON.stringify([user,g,range])).digest('hex')
}
export async function personalBoardScope(pool:pg.Pool,user:number,previous?:PersonalBoardScope):Promise<PersonalBoardScope|null>{
 const g=grantSnapshot(user)
 if(!boardPolicy(g))return null
 const {rows}=await pool.query(`SELECT daemon_id FROM daemons WHERE user_id=$1
   AND daemon_id=ANY($2::text[]) ORDER BY daemon_id`,[user,g.hosts])
 const range=boardRange(g,rows.map(r=>String(r.daemon_id)))
 if(!range || !isDeepStrictEqual(g,grantSnapshot(user)))return null
 const key=boardKey(user,g,range)
 if(previous!==undefined && (anchors.get(previous)!==key || !isDeepStrictEqual(previous,range)))return null
 anchors.set(range,key)
 return range
}

const emptyScope=(user:number)=>({userId:user,personal:false,teams:[],hosts:[],allow:[],revision:'',
 personalBoard:false,personalBoardKey:'',personalBoardExpiresAt:0})
async function scope(pool:pg.Pool,user:number){
 const g=grantSnapshot(user)
 if(!g.revision)return emptyScope(user)
 const hosts=(await pool.query('SELECT daemon_id FROM daemons WHERE user_id=$1 ORDER BY daemon_id',[user])).rows.map(r=>String(r.daemon_id))
 const personal=hosts.length>0 && hosts.every(h=>g.hosts.includes(h)) &&
   !(await pool.query(`SELECT 1 FROM sessions WHERE user_id=$1 AND (daemon_id IS NULL OR NOT (daemon_id=ANY($2::text[]))
   OR NOT (coalesce(source,'')=ANY($3::text[]))) AND archived_at IS NULL AND NOT is_subagent LIMIT 1`,[user,g.hosts,g.sources])).rowCount
 const teams=g.teams.length?(await pool.query(`SELECT t.team_id FROM collaboration_teams t JOIN collaboration_team_memberships m USING(team_id)
 JOIN users u ON u.id=m.user_id WHERE m.user_id=$1 AND u.team_enabled AND t.state='active' AND m.state='active'
 AND t.team_id::text=ANY($2::text[]) AND NOT EXISTS(SELECT FROM team_agent_offers o WHERE o.team_id=t.team_id AND NOT(o.daemon_id=ANY($3::text[]))) ORDER BY t.team_id`,[user,g.teams,g.hosts])).rows.map(r=>({id:r.team_id,stats:g.allow.includes('team.stats')})):[]
 if(!isDeepStrictEqual(g,grantSnapshot(user)))return emptyScope(user)
 const range=boardRange(g,hosts)
 return {userId:user,personal,teams,revision:g.revision,hosts:hosts.filter(h=>g.hosts.includes(h)),allow:g.allow,
   personalBoard:!!range,personalBoardKey:range?boardKey(user,g,range):'',personalBoardExpiresAt:range?g.expires:0}
}
export function registerPilot(app:FastifyInstance,pool:pg.Pool){
 app.addHook('preHandler',async(req,reply)=>{
  const path=req.routeOptions.url??''
  const read=/^\/api\/(sessions\/:id\/(around|changes|view\/[^/]+|read-progress)|session-results|session-returns\/:ref)$/.test(path)
  const approval=path==='/api/attention-inbox/v1/items/:itemId/actions'
  if(!read&&!approval)return
  const user=await actor(req,pool)
  if(!user)return reply.code(401).send({error:'unauthorized'})
  if(approval&&!enrolled(user))return
  const deny=()=>reply.code(404).send({error:'unavailable'})
  if(!enrolled(user))return deny()
  let id=(req.params as {id?:string}).id
  if(approval) id=(await pool.query('SELECT session_id FROM attention_items WHERE item_id::text=$1 AND user_id=$2',[(req.params as any).itemId,user])).rows[0]?.session_id
  if(id){
   const b=await authorize(pool,user,id)
   if(!b || b.managed_by_team || !allowed(user,approval?'approval':'continuity.read',b.daemon_id,b.source))return deny()
  }else if(approval || !(await scope(pool,user)).personal || !grant(user).allow.includes('continuity.read'))return deny()
 })
 app.get('/api/pilot/board/:session/timing',async(req,reply)=>{
   reply.header('Cache-Control','private, no-store')
   const user=await actor(req,pool)
   const {session} = req.params as {session:string}
   const {daemon_id:host,row}=req.query as {daemon_id:string,row:string}
   if(!user||typeof host!=='string'||!host||typeof row!=='string'||!(/^[1-9][0-9]{0,18}$/).test(row))return reply.code(404).send()
   const initial=grantSnapshot(user)
   const remote=process.env.POCKETCTL_PILOT_REMOTE_READ==='1'
   async function visible(uid:number){
     const s=await authorize(pool,uid,session,host)
     return s && (!remote || (boardPolicy(initial) && ['terminal','daemon'].includes(s.source))) &&
       !s.managed_by_team && String(s.id)===row && s.daemon_id===host && s.session_id===session &&
       allowed(uid,'board.read',host,s.source) && isDeepStrictEqual(initial,grantSnapshot(uid))
   }
   try{
     if(!initial.revision || (!remote && !(await scope(pool,user)).personal) || !await visible(user))return reply.code(404).send()
     const meter=await personalTiming(pool,user,host,session,row)
     if(!await visible(user))return reply.code(404).send()
     return meter
   }catch{return reply.code(404).send()}
 })
 app.get('/api/pilot/capabilities',async(req,reply)=>{
  reply.header('Cache-Control','private, no-store')
  const user=await actor(req,pool)
  if(!user)return reply.code(401).send()
  if(!enrolled(user))return emptyScope(user)
  return scope(pool,user)
 })
 app.get('/api/team/teams/:team/tasks/:task/board-timing',async(req,reply)=>{
  reply.header('Cache-Control','private, no-store')
  const user=await actor(req,pool)
  const {team,task}=req.params as {team:string;task:string}
  if(!user||!grant(user).allow.includes('board.read')||!grant(user).teams.includes(team))return reply.code(404).send()
  try{return await boardTiming(pool,user,team,task,async(u,t,h)=>grant(u).teams.includes(t)&&allowed(u,'board.read',h))}
  catch{return reply.code(404).send()}
 })
}

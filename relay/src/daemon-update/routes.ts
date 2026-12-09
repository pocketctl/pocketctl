import type pg from 'pg'
import type {FastifyInstance, FastifyRequest} from 'fastify'
import { latestJob, newer, requestJob, stableTag, UpdateRejected } from './jobs.js'

let cache: {expires:number,tag:string|null} | undefined
let pending: Promise<string|null> | undefined
function latestStable() {
  if (cache && Date.now() < cache.expires) return Promise.resolve(cache.tag)
  return pending ??= fetch('https://api.github.com/repos/pocketctl/pocketctl/releases/latest', {
    headers: {Accept:'application/vnd.github+json'}, signal: AbortSignal.timeout(3500)
  }).then(async res => {
    if (!res.ok) return null
    const r = await res.json() as {tag_name?:string, draft?:boolean, prerelease?:boolean}
    return r.tag_name && stableTag.test(r.tag_name) && !r.draft && !r.prerelease ? r.tag_name : null
  }).catch(() => null).then(tag => {
    cache = {tag,expires:Date.now()+(tag ? 300_000 : 30_000)}
    return tag
  }).finally(() => {pending=undefined})
}

type Live = {version:string,supported:boolean,instance:string}
export function registerDaemonUpdateRoutes(app: FastifyInstance, options: {
  pool:pg.Pool, auth:(token:string)=>Promise<{userId:number}|null>,
  live:(host:string,owner:number)=>Live|undefined, dispatch:(host:string,owner:number)=>void,
  latest?:()=>Promise<string|null>
}) {
  const path = '/api/daemons/:daemonId/update'
  const {pool,live} = options
  async function owner(req:FastifyRequest) {
    const bearer=req.headers.authorization
    const payload=bearer?.startsWith('Bearer ') && await options.auth(bearer.slice(7))
    return payload ? payload.userId : null
  }
  app.get<{Params:{daemonId:string}}>(path,async(req,reply)=>{
    reply.header('Cache-Control','no-store')
    const user=await owner(req)
    if (!user) return reply.code(401).send({error:'unauthorized'})
    const host=req.params.daemonId
    if (!(await pool.query('SELECT 1 FROM daemons WHERE user_id=$1 AND daemon_id=$2',[user,host])).rowCount)
      return reply.code(404).send({error:'host_not_found'})
    const conn=live(host,user)
    const job=await latestJob(pool,host,user)
    const latest=conn?.supported && (!job || job.finished) ? await (options.latest ?? latestStable)() : null
    return {online:!!conn,supported:!!conn?.supported,current_version:conn?.version ?? null,latest_version:latest,
      update_available:!!latest && !!conn && newer(conn.version,latest),job}
  })
  app.post<{Params:{daemonId:string},Body:{request_id:string,target_version:string}}>(path,async(req,reply)=>{
    const user=await owner(req)
    if (!user) return reply.code(401).send({error:'unauthorized'})
    const host=req.params.daemonId
    try {
      const job=await requestJob(pool,host,user,req.body?.request_id,req.body?.target_version,()=>live(host,user),options.latest ?? latestStable)
      if (!job.finished) options.dispatch(host,user)
      return {job}
    } catch (e) {
      if (e instanceof UpdateRejected) return reply.code(e.code).send({error:e.message})
      throw e
    }
  })
}

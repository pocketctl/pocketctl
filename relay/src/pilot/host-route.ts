import type {FastifyInstance} from 'fastify'
import type pg from 'pg'
import {actor} from './routes.js'
import {decimal} from '../session-progress/history.js'
import type {HostReader} from './remote-host.js'
export function registerHostChecks(app:FastifyInstance,pool:pg.Pool,read:HostReader){
  app.post('/api/pilot/host-check',{bodyLimit:1024},async(req,reply)=>{
    reply.header('Cache-Control','private, no-store')
    try{
      const user=await actor(req,pool), p=req.body as Parameters<HostReader>[2]
      if(!user||!decimal(p.row)||typeof p.daemon_id!=='string'||typeof p.session_id!=='string'||
        Object.keys(p).sort().join()!=='daemon_id,row,session_id')throw Error()
      const proof=await read(pool,user,p)
      if(!proof.current()||await actor(req,pool)!==user||!proof.current())throw Error()
      return {request_id:proof.request_id,role:proof.observation.role,revision:proof.revision,
        version:proof.snapshot?.version??null,count:proof.snapshot?.files.length??0}
    }catch{return reply.code(404).send({error:'unavailable'})}
  })
}

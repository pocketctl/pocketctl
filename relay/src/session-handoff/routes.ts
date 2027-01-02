import {tracedCatalog} from './catalog-trace.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Action, Identity } from './types.js'
import { publicRecord, type HandoffService } from './service.js'

// Integration supplies the current revocation-aware authenticator and the actual runtime ports.
export function registerHandoffRoutes(app: FastifyInstance, service: HandoffService,
  authenticate: (request: FastifyRequest)=>Promise<number|null>) {
  for(const op of ['catalog','submit','check'] as const){
    app.post('/api/session-handoffs/'+op,{bodyLimit:256*1024},async(req,reply)=>{
      reply.header('Cache-Control','no-store')
      const user=await authenticate(req)
      if(!user || !Number.isSafeInteger(user) || user<1) return reply.code(401).send({error:'denied'})
      const body=req.body as {source?:Identity,request_id?:string}
      const source=body?.source
      if(!source || typeof source.daemon_id!=='string'||!source.daemon_id ||
         typeof source.session_id!=='string'||!source.session_id ||
         (op!=='catalog' && (typeof body.request_id!=='string'||!body.request_id)))
        return reply.code(400).send({error:'invalid_request'})
      try {
        if(op==='catalog') return await tracedCatalog(()=>service.catalog(user,{daemon_id:source.daemon_id,session_id:source.session_id}))
        if(op==='check') return publicRecord(await service.check(user,source,body.request_id!))
        return publicRecord(await service.submitHttp(user,req.body as Action))
      } catch(error){
        const reason=error instanceof Error ? error.message : ''
        if(reason==='denied')return reply.code(403).send({error:reason})
        if(reason==='changed')return reply.code(409).send({error:reason})
        return reply.code(503).send({error:'unconfirmed'})
      }
    })
  }
}

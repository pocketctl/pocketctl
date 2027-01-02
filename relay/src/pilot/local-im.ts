import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { verifyAccessTokenWithRevocation } from '../auth.js'
import { attentionInboxConfig } from '../attention-inbox/config.js'
import { IMRepository } from '../agent-integration/im-repository.js'
import { DurableIM } from '../agent-integration/durable-im.js'
import { relayProjection } from '../agent-integration/im-relay.js'
import { registerPersonalIM } from '../agent-integration/routes.js'
import type { Notice } from '../agent-integration/im.js'
import { allowed, grant } from './policy.js'
import { actor } from './routes.js'

export const localPilot = () => process.env.NODE_ENV === 'development' &&
  process.env.RELAY_HOST === '127.0.0.1' && process.env.POCKETCTL_PILOT_LOCAL === '1'

// Local-only Feishu stand-in. There is deliberately no network transport here.
export function registerLocalIM(app:FastifyInstance,pool:pg.Pool,ready=()=>true) {
  if (!localPilot()) return
  const tenant = 'local-pilot'
  const repo = new IMRepository(pool,tenant)
  const receiver = new Map<string, Notice>()
  const enabled = async (id:number) => grant(id).allow.includes('im.subscribe')
  const projection = relayProjection(attentionInboxConfig(process.env),async (_,s)=>
    allowed(s.userId,'im.subscribe',s.daemonId,'daemon') ? grant(s.userId).revision : null)
  const im = new DurableIM(repo,{
    ...projection, enabled,
    async exchange(code,_state,user) {
      if(code !== 'local-test') return null
      return {tenant,openId:'local-'+user}
    },
    async receive(notice,key) {
      const id=Number(notice.recipient.replace(/^local-/,''))
      if(!grant(id).allow.includes('im.subscribe'))return 'failed'
      receiver.set(key,notice)
      if(receiver.size>256)receiver.delete(receiver.keys().next().value!)
      return 'delivered'
    }
  })
  registerPersonalIM(app,im,token=>verifyAccessTokenWithRevocation(token,pool))
  app.get('/api/pilot/im-status/:session',async(req,reply)=>{
    reply.header('Cache-Control','no-store')
    const id=await actor(req,pool)
    if(!id || !await enabled(id))return reply.code(404).send()
    const sessionId=(req.params as {session:string}).session
    const r=await pool.query('SELECT id::text AS row,daemon_id FROM sessions WHERE session_id=$1 AND user_id=$2',[sessionId,id])
    if(!r.rowCount) return reply.code(404).send()
    const {row,daemon_id:daemonId}=r.rows[0]
    const scope={userId:id,sessionId,daemonId,row}
    const status=await repo.transaction(id,async db=>{
      const version=await projection.grant(db,scope)
      if(!version)return null
      const bound=await db.query(`SELECT s.generation FROM pilot_im_bindings b LEFT JOIN pilot_im_scopes s
        ON s.tenant=b.tenant AND s.user_id=b.user_id AND s.session_row=$3 AND s.daemon_id=$4 AND s.session_id=$5
        WHERE b.tenant=$1 AND b.user_id=$2`,[tenant,id,row,daemonId,sessionId])
      return !bound.rowCount?'unbound':bound.rows[0].generation===version?'subscribed':'bound'
    })
    if(!status)return reply.code(404).send()
    return {row,daemonId,sessionId,status}
  })
  app.get('/api/pilot/local-inbox',async(req,reply)=>{
    reply.header('Cache-Control','no-store')
    const id=await actor(req,pool)
    if(!id || !await enabled(id))return reply.code(404).send()
    const messages=[]
    for(const m of receiver.values()){
      if(m.recipient==='local-'+id && await im.open(id,m.href.split('/').pop()!))
        messages.push({kind:m.kind,href:m.href})
    }
    return messages
  })
  let busy=false
  const tick=async()=>{
    if(busy || !ready())return
    busy=true
    try{
      await repo.expire()
      const {rows}=await pool.query(`SELECT s.*,x.item FROM pilot_im_scopes s JOIN LATERAL (
        SELECT item_id::text AS item FROM attention_items i WHERE i.user_id=s.user_id AND i.daemon_id=s.daemon_id
          AND i.session_id=s.session_id AND i.state IN ('open','result_unknown')
        UNION ALL SELECT 'turn:'||e.id::text FROM events e WHERE e.session_id=s.session_id AND e.user_id=s.user_id
          AND e.event_type='turn_status' AND e.id=(SELECT max(last.id) FROM events last WHERE last.session_id=s.session_id
          AND last.event_type IN ('turn_status','user_text'))
      ) x ON TRUE WHERE s.tenant=$1 LIMIT 64`,[tenant])
      for (const row of rows){
        const scope={userId:row.user_id,daemonId:row.daemon_id,sessionId:row.session_id,row:row.session_row}
        if(!await enabled(scope.userId))continue
        const target=await repo.transaction(scope.userId,db=>projection.latest(db,scope,row.item))
        if(target) await im.notify(target)
      }
    } catch { app.log.warn('pilot IM tick unavailable') }
    finally { busy=false }
  }
  const timer=setInterval(tick,5000)
  timer.unref()
  app.addHook('onClose',async()=>{clearInterval(timer)})
}

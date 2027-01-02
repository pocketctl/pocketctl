import type {ReviewChallenges} from './review-challenge.js'
import {createHmac} from 'node:crypto'
import type {Pool} from 'pg'
import type {PersonalOptions, RuntimeProof} from '../session-handoff/personal.js'
import type {Identity} from '../session-handoff/types.js'
import {advanceReviewDispatch} from '../agent-integration/dispatch-journal.js'
import {allowed,grant} from './policy.js'
import {reviewTrace} from './review-trace.js'
import {binding} from './remote-host.js'
import {observationKey} from './observation.js'
import type {ReviewTransport} from './remote-lookup.js'

export const deliveryType='pilot_review_delivery_v2'
export function remoteEnabled(){
 return process.env.POCKETCTL_PILOT_REMOTE_READ==='1' &&
   process.env.POCKETCTL_PILOT_REMOTE_DISPATCH==='1' && process.env.POCKETCTL_PILOT_LOCAL!=='1'
}
export type DeliveryTransport=ReviewTransport & {
 reviewChallenges:ReviewChallenges
 deliverReview(user:number,host:string,connection:string,frame:object):void
}
function enabled(user:number,host:string,source:string){
 return remoteEnabled()&&['handoff','review.dispatch','host.inspect','review'].every(c=>allowed(user,c,host,source))
}
export function remoteInspector(pool:Pool,t:ReviewTransport):PersonalOptions['inspect']{
 return async(user,origin,hosts)=>{
  if(!enabled(user,origin.daemon_id,'terminal'))return []
  const {rows}=await pool.query(`SELECT daemon_id,session_id,id::text AS row FROM sessions
   WHERE user_id=$1 AND daemon_id=ANY($2::text[]) AND
   ((id=$3 AND daemon_id=$4 AND session_id=$5) OR
    (daemon_id<>$4 AND status='idle' AND source='daemon'))
   ORDER BY (id=$3) DESC,id DESC LIMIT 12`,[user,hosts,origin.row,origin.daemon_id,origin.session_id])
  const all:RuntimeProof[]=[]
  for(const row of rows){
   const src=row.row===origin.row
   if(!enabled(user,row.daemon_id,src?'terminal':'daemon'))continue
   try{
    const p=await t.readPilotHost(pool,user,row)
    const o=p.observation
    if((!src&&(!p.empty||!p.challenge))||!p.link||!p.current()||!o.idle||o.role!==(src?'source':'review')||src!==!!p.snapshot)continue
    all.push({daemon_id:o.host,cwd:o.cwd,agent:'codex',workspace:o.workspace,generation:o.generation,
      remote:{connection:p.connection,version:p.snapshot?.version??''},exists:true,authorized:true,
      isolated:false,sandbox:o.sandbox,canWrite:src,canElevate:false,
      session:{session_id:o.session,row:row.row,idle:true,writesStopped:false}})
   }catch{continue}
  }
  return all
 }
}
export function remoteDelivery(pool:Pool,t:DeliveryTransport):NonNullable<PersonalOptions['dispatch']>{
 return async(user,command,ctx)=>{
  const {target,source,pins}=ctx
  const body=command.content,id=command.request_id
  if(!target||ctx.mode!=='review'||ctx.fileVersion||typeof body!=='string'||typeof id!=='string'||
     command.msg_id!==id||command.session_id!==target.session_id||command.daemon_id!==target.daemon_id||
     target.daemon_id===source.daemon_id||!pins?.origin?.remote?.version||!pins.destination?.remote)return false
  const live=()=>enabled(user,source.daemon_id,'terminal')&&enabled(user,target.daemon_id,'daemon')&&grant(user).revision===ctx.revision
  if(!live())return false
  const {rows:[row]}=await pool.query(`SELECT record FROM session_handoffs WHERE user_id=$1 AND request_id=$2
    AND runtime_binding IS NULL AND source_row=$3 AND record->>'phase'='waiting'`,[user,id,source.row])
  if(!row)return false
  const rec=row.record
  const endpoints=[source,target]
  const sample=async(p:Identity)=>t.readPilotHost(pool,user,p)
  const [a,b]=await Promise.all(endpoints.map(sample))
  if(!b.challenge||!a.link||!b.link||!a.snapshot||b.snapshot||!a.current()||!b.current())return false
  const version=a.snapshot.version
  const peer=(p:Identity,x:typeof a)=>({...p,connection:x.connection,generation:x.observation.generation,proof:observationKey(x.observation)})
  const expires=Date.now()+3900
  const pin={user,request_id:id,version,expires,preview_sha256:rec.preview_sha256,grant:ctx.revision,source:peer(source,a),target:peer(target,b)}
  if(pins.origin.remote.version!==version||pins.origin.remote.connection!==a.connection||
    pins.destination.remote.connection!==b.connection||pins.origin.generation!==a.observation.generation||
    pins.destination.generation!==b.observation.generation)return false
  const active=()=>live()&&a.current()&&b.current()
  const snapshot=(x:typeof a,y:typeof b)=>({
    enabled:live()&&x.current()&&y.current(),capability:'review.dispatch' as const,user,grant:ctx.revision,
    request_id:id,version:x.snapshot?.version??'',body,empty:y.empty===true,
    source:{...peer(source,x),observation:x.observation},
    target:{...peer(target,y),observation:y.observation}})
  if(!await advanceReviewDispatch(pool,'issue',pin,snapshot(a,b),active))return false
  const payload=JSON.stringify({pin,link:b.link})
  const key=Buffer.from(binding(user,target).Key,'hex')
  const mac=createHmac('sha256',key).update(['delivery',id,payload].join('\n')).digest('hex')
  const send=(frame:object)=>t.deliverReview(user,target.daemon_id,b.connection,frame)
  return t.reviewChallenges.start({id,source:a.connection,target:b.connection,key,payload,expires,current:active,
    issue:()=>send({type:deliveryType,session_id:target.session_id,request_id:id,content:body,pilot_probe:payload,pilot_mac:mac}),
    consume:async()=>{
      const [x,y]=await consumeSamples(()=>sample(source),()=>sample(target),()=>active()&&Date.now()<expires)
      const current=()=>active()&&x.current()&&y.current()&&x.link===a.link&&y.link===b.link&&y.challenge
      return current()&&await advanceReviewDispatch(pool,'consume',pin,snapshot(x,y),current)&&current()
    },reply:send})
 }
}

// An idle projection can update xmin during a signed probe. Only repeat
// the read pair, never the challenge, journal transition or delivery.
export async function consumeSamples<T extends {current():boolean}>(
  source:()=>Promise<T>,target:()=>Promise<T>,active:()=>boolean,
):Promise<[T,T]> {
  const start=performance.now()
  const pair=await Promise.allSettled([source(),target()])
  const [a,b]=pair
  if(a.status==='fulfilled' && b.status==='fulfilled')return [a.value,b.value]
  for(const result of pair){
    if(result.status==='fulfilled'){
      if(!result.value.current())throw Error('expired')
    }else if(!(result.reason instanceof Error)||result.reason.message!=='row_changed'){
      throw result.reason
    }
  }
  if(!active())throw Error('denied')
  reviewTrace('consume.resample',start,Error('row_changed'))
  return Promise.all([source(),target()])
}

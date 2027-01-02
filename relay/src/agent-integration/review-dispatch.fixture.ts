import {randomUUID,createHash} from 'node:crypto'
import {observationKey,type Observation} from '../pilot/observation.js'
import type {Entry} from '../session-handoff/service.js'
import type {DispatchLive,DispatchPin} from './review-dispatch.js'

export function dispatchSample(now=Date.now()){
  function peer(source:boolean){
    const id={daemon_id:randomUUID(),session_id:randomUUID(),row:source?'11':'12',revision:randomUUID()}
    const observation:Observation={host:id.daemon_id,session:id.session_id,generation:randomUUID(),started:new Date(now-5000).toISOString(),
      workspace:randomUUID(),cwd:'/sample',idle:true,mutable:false,role:source?'source':'review',
      sandbox:source?'workspace-write':'read-only',approval:'never',source:source?'terminal':'daemon'}
    const base={...id,connection:randomUUID(),generation:observation.generation}
    return {id,pin:{...base,proof:observationKey(observation)},live:{...base,observation}}
  }
  const a=peer(true),b=peer(false),body='删减后的说明\n'
  const shared={user:1,grant:randomUUID(),request_id:randomUUID(),version:'a'.repeat(64)}
  const pin:DispatchPin={...shared,source:a.pin,target:b.pin,expires:now+20000,
    preview_sha256:createHash('sha256').update(body).digest('hex')}
  const record:Entry={request_id:pin.request_id,source:a.id,target:b.id,mode:'review',operation:'deliver',phase:'waiting',
    policy:pin.grant,daemon_id:b.id.daemon_id,runtime:b.id.revision,confirmed_at:new Date(now).toISOString(),
    preview_sha256:pin.preview_sha256,submission:'e'.repeat(64),refs:[{origin:'event',section:'goal',event_id:'1'}]}
  const live:DispatchLive={...shared,enabled:true,capability:'review.dispatch',body,empty:true,source:a.live,target:b.live}
  return {pin,record,live,now}
}

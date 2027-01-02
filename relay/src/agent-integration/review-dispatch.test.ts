import {test,expect} from 'vitest'
import {observationKey} from '../pilot/observation.js'
import {dispatchSample} from './review-dispatch.fixture.js'
import {verifyReviewDispatch} from './review-dispatch.js'

test('only the confirmed cross-host preview on two current registrations',()=>{
  const {pin,record,live,now}=dispatchSample()
  verifyReviewDispatch(pin,record,live,now)
  for(const end of ['source','target'] as const){
    for(const key of ['row','revision','session_id','daemon_id','generation','connection'] as const){
      const other=structuredClone(live)
      other[end][key]='99'
      expect(()=>verifyReviewDispatch(pin,record,other,now)).toThrow()
    }
    for(const change of [{mutable:true},{idle:false},{role:'execute'},{generation:'old'},{workspace:'other'}]){
      const other=structuredClone(live)
      Object.assign(other[end].observation,change)
      expect(()=>verifyReviewDispatch(pin,record,other,now)).toThrow()
    }
  }
  for(const change of [{approval:'on-request'},{sandbox:'workspace-write'},{mutable:true}]){
    const other=structuredClone(live)
    Object.assign(other.target.observation,change)
    const p=structuredClone(pin)
    p.target.proof=observationKey(other.target.observation)
    expect(()=>verifyReviewDispatch(p,record,other,now)).toThrow()
  }
})

test('read-only grants, replayed receipts, stale versions and altered previews cannot issue',()=>{
  const {pin,record,live,now}=dispatchSample()
  for(const change of [{enabled:false},{enabled:undefined},{capability:'host.inspect'},{capability:'review'},
    {grant:'new'},{user:2},{request_id:'old'},{body:live.body.trim()},{version:'f'.repeat(64)},{empty:false}]){
    expect(()=>verifyReviewDispatch(pin,record,Object.assign(structuredClone(live),change),now)).toThrow()
  }
  for(const change of [{phase:'accepted'},{phase:'result_unknown'},{evidence:'native_ack'},{received_turn_id:'old'},
    {operation:'create'},{mode:'execute'},{submission:undefined},{refs:[{origin:'manual'}]},{refs:[]},
    {refs:[{origin:'event',section:'done',event_id:'1'}]}]){
    expect(()=>verifyReviewDispatch(pin,Object.assign(structuredClone(record),change),live,now)).toThrow()
  }
  for(const expires of [now,now-1,now+30001,NaN])
    expect(()=>verifyReviewDispatch({...pin,expires},record,live,now)).toThrow('dispatch_expired')
})

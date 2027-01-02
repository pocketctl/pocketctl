import {expect,test,vi} from 'vitest'
import type {Observation} from '../pilot/host.js'
import {fileVersion,projectReviewFiles} from './review-files.js'
import {remoteObservationKey as observationKey,sampleRemoteReview,type RemoteBinding,type RemoteReader,observationTTL} from './remote-review.js'

function fixture() {
  const endpoint=(row:string)=>({row,session_id:'s'+row,daemon_id:'d'+row,revision:'rev'+row})
  const source=endpoint('1'),target=endpoint('2')
  const r={source,target,request_id:'delivery',daemon_id:'d2',runtime:'rev2',mode:'review',operation:'deliver',
    phase:'accepted',evidence:'native_ack',confirmed_at:new Date().toISOString(),preview_sha256:'a'.repeat(64),
    refs:[{origin:'event',section:'done',event_id:'3'}]}
  const observations:Record<string,Observation>={
    d1:{role:'source',generation:'p',host:'d1',session:'s1',source:'terminal',cwd:'/demo',
      workspace:'one',started:'2026-12-01',sandbox:'workspace-write',approval:'on-request',mutable:false,idle:true},
    d2:{role:'review',generation:'q',host:'d2',session:'s2',source:'daemon',cwd:'/review',
      workspace:'two',started:'2026-12-02',sandbox:'read-only',approval:'never',mutable:false,idle:true},
  }
  const binding:RemoteBinding={userId:1,grant:'g',request_id:r.request_id,preview_sha256:r.preview_sha256,
    source:{...source,source:'terminal',generation:'p',connection:'ws1',proof:observationKey(observations.d1)},
    target:{...target,source:'daemon',generation:'q',connection:'ws2',proof:observationKey(observations.d2)},
    file_version:null,file_pin:null}
  const reader:RemoteReader={binding:async()=>binding,inspect:async(peer,correlation)=>({
    peer,correlation,observation:observations[peer.daemon_id]})}
  return {r,observations,binding,reader,read:()=>sampleRemoteReview(1,r,reader)}
}

test('fresh server request per endpoint, no replay across reads or sockets',async()=>{
  const f=fixture()
  const inspect=f.reader.inspect
  const replay=new Map<string,Awaited<ReturnType<typeof inspect>>>()
  f.reader.inspect=async(...args)=>{
    const response=await inspect(...args)
    replay.set(response.peer.daemon_id,response)
    return response
  }
  expect((await f.read()).auth.reviewer).toBe('q')
  expect(replay.get('d1')!.correlation.request_id).not.toBe(replay.get('d2')!.correlation.request_id)
  f.reader.inspect=async peer=>replay.get(peer.daemon_id)!
  await expect(f.read()).rejects.toThrow('remote_correlation')
  for(const patch of [{userId:2},{daemon_id:'other'},{connection:'replaced'}]){
    f.reader.inspect=async(...args)=>({...await inspect(...args),peer:{...args[0],...patch}})
    await expect(f.read()).rejects.toThrow('remote_correlation')
  }
})

test('mismatched requests, runtime rebuild, incomplete proofs and escalation fail closed',async()=>{
  for(const end of ['source','target'] as const){
    for(const key of ['row','session_id','revision','generation','daemon_id','proof','connection'] as const){
      const f=fixture()
      f.binding[end][key]=''
      await expect(f.read()).rejects.toThrow('remote_identity')
    }
  }
  for(const patch of [{approval:'on-request'},{mutable:true},{sandbox:'workspace-write'},{role:'execute'},
    {workspace:'one'},{host:'d1'},{session:'s1'},{generation:'new'},{started:''},{cwd:''}]){
    const f=fixture()
    Object.assign(f.observations.d2,patch)
    f.binding.target.proof=observationKey(f.observations.d2)
    await expect(f.read()).rejects.toThrow(/remote_runtime|remote_isolation/)
  }
  for(const patch of [{userId:2},{preview_sha256:'b'.repeat(64)},{request_id:'other'}]){
    const f=fixture()
    Object.assign(f.binding,patch)
    await expect(f.read()).rejects.toThrow('remote_identity')
  }
})

test('missing response expires, grant revoked during read and missing file pin are never material fallback',async()=>{
  const f=fixture()
  f.reader.inspect=()=>new Promise(()=>{})
  vi.useFakeTimers()
  try {
    const pending=expect(f.read()).rejects.toThrow('remote_timeout')
    await vi.advanceTimersByTimeAsync(observationTTL)
    await pending
  }finally{vi.useRealTimers()}
  const g=fixture()
  let n=0
  g.reader.binding=async()=>++n===1?g.binding:null
  await expect(g.read()).rejects.toThrow('remote_revoked')
  const h=fixture()
  h.binding.file_version='a'.repeat(64)
  await expect(h.read()).rejects.toThrow('remote_pin')
})

test('only the source may supply a fresh manifest, changed bytes retain historical status',async()=>{
  const f=fixture()
  const manifest=(value:string)=>{
    const data={directory:'e'.repeat(64),head:'f'.repeat(40),files:[
      {path:'draft.ts',op:'add' as const,bytes:1,sha256:value.repeat(64)}]}
    return {...data,version:fileVersion(data)}
  }
  const original=manifest('1')
  f.binding.file_pin={original,source:f.r.source,target:f.r.target,request_id:f.r.request_id,
    preview_sha256:f.r.preview_sha256,userId:1,grant:'g',primary:'p',reviewer:'q'}
  f.binding.file_version=original.version
  await expect(f.read()).rejects.toThrow('remote_snapshot')
  const inspect=f.reader.inspect
  f.reader.inspect=async(...args)=>({...await inspect(...args),snapshot:args[1].operation==='observe-files'?manifest('2'):undefined})
  const sample=await f.read()
  expect(projectReviewFiles(sample.auth,{pin:f.binding.file_pin,current:sample.current,
    received_sha256:f.r.preview_sha256},f.r.preview_sha256)).toMatchObject({status:'stale',trustedPassed:false})
})

test('replacement registration during observation invalidates the pair without implying revocation',async()=>{
  for(const end of ['source','target'] as const){
    const f=fixture()
    let reads=0,probes=0
    const inspect=f.reader.inspect
    f.reader.inspect=async(...args)=>{probes++;return inspect(...args)}
    f.reader.binding=async()=>{
      if(++reads===2)f.binding[end].connection='new-registration'
      return f.binding
    }
    await expect(f.read()).rejects.toThrow('remote_changed')
    expect(probes).toBe(2)
    expect((await f.read()).binding[end].connection).toBe('new-registration')
    expect(probes).toBe(4)
  }
})

import {expect,it,vi} from 'vitest'
import {remoteBoardLinks} from './remote-lookup.js'
import {sampleRemoteReview} from '../agent-integration/remote-review.js'

vi.mock('./policy.js',()=>({allowed:()=>true,grantSnapshot:()=>({revision:'v',allow:['board.read']})}))
vi.mock('../agent-integration/remote-review.js',()=>({sampleRemoteReview:vi.fn(),observationTTL:1500}))

vi.mock('./remote-host.js',()=>({bindingBatch:()=>Object.assign(({daemon_id}:{daemon_id:string})=>({
  Source:daemon_id==='a'?'terminal':'daemon',Generation:daemon_id
}),{boardEndpoints:()=>[{},{}]})}))
const online=['a','b'].map((daemon_id,i)=>({daemon_id,registration_id:'link',
  session_id:i?'t':'s',row:String(7+i),source:i?'daemon':'terminal'}))
it('Board only exposes the pinned pair, never asks for a decision or returns a private record',async()=>{
  const source={row:'7',session_id:'s',daemon_id:'a',revision:'p'}
  const target={row:'8',session_id:'t',daemon_id:'b',revision:'q'}
  const record={request_id:'id',source:{...source,private:true},target,runtime:'q',daemon_id:'b',
    operation:'deliver',phase:'accepted',mode:'review',confirmed_at:new Date().toISOString(),
    evidence:'native_echo',received_turn_id:'turn',preview_sha256:'a'.repeat(64),refs:[{origin:'event',event_id:'1'}]}
  const query=vi.fn(async()=>({rows:[{record,request_id:'id',state:'confirmed'}]}))
  const db=vi.fn(async(sql:string)=>sql.includes('registration_id')?{rows:online}:query())
  const transport={pilotConnection:vi.fn(()=>'link'),readPilotHost:vi.fn()}
  const read=(rev='v')=>remoteBoardLinks({query:db} as never,transport,1,rev)
  const sample={auth:{grant:'v'},expires:Date.now()+1500,binding:{
    source:{...source,source:'terminal',generation:'a',connection:'link'},target:{...target,source:'daemon',generation:'b',connection:'link'},file_pin:null}}
  vi.mocked(sampleRemoteReview).mockResolvedValue(sample as never)
  expect(await read('old')).toEqual([])
  expect(query).not.toHaveBeenCalled()
  expect(await read()).toEqual([{userId:1,request_id:'id',source,target,revision:'v',mode:'review',
    phase:'accepted',review_scope:'material_only',native_received:true,opinion:'confirmed'}])
  transport.pilotConnection.mockReturnValueOnce('reconnected')
  expect(await read()).toEqual([])
  vi.mocked(sampleRemoteReview).mockRejectedValueOnce(Error('revoked'))
  expect(await read()).toEqual([])
  for(const side of online){
    db.mockImplementationOnce(async()=>query()).mockResolvedValueOnce({rows:online.map(p=>p===side?{...p,registration_id:'new'}:p)})
    expect(await read()).toEqual([])
  }
  sample.expires=0
  expect(await read()).toEqual([])
  expect(query).toHaveBeenCalledTimes(6)
})

it.each([3,8])('leaves one live slot for review with %i links on one connection', async count=>{
  const source={row:'7',session_id:'s',daemon_id:'a',revision:'p'}
  const target={row:'8',session_id:'t',daemon_id:'b',revision:'q'}
  const rows=Array.from({length:count},(_,i)=>({request_id:String(i),record:{
    source,target,request_id:String(i),runtime:'q',daemon_id:'b',operation:'deliver',phase:'accepted',
    mode:'review',confirmed_at:new Date().toISOString(),evidence:'native_echo',received_turn_id:'turn',
    preview_sha256:'a'.repeat(64),refs:[{origin:'event',event_id:'1'}]}}))
  let active=1,peak=1
  vi.mocked(sampleRemoteReview).mockImplementation(async()=>{
    if(active>=2)throw Error('busy')
    peak=Math.max(peak,++active)
    await new Promise(resolve=>setTimeout(resolve,3))
    active--
    return {auth:{grant:'v'},expires:Date.now()+1500,binding:{
      source:{...source,source:'terminal',generation:'a',connection:'link'},target:{...target,source:'daemon',generation:'b',connection:'link'},file_pin:null}} as never
  })
  const links=await remoteBoardLinks({query:async(sql:string)=>({rows:sql.includes('registration_id')?online:rows})} as never,
    {pilotConnection:()=> 'link',readPilotHost:vi.fn()},1,'v')
  expect(links.map(l=>l.request_id)).toEqual(rows.map(r=>r.request_id))
  expect(peak).toBe(2)
})

it.each([1,3,8,9])('reports unavailable or truncated coverage without reusing an old proof (%i)',async count=>{
  const source={row:'7',session_id:'s',daemon_id:'a',revision:'p'}
  const target={row:'8',session_id:'t',daemon_id:'b',revision:'q'}
  const rows=Array.from({length:count},(_,i)=>({request_id:String(i),record:{
    source,target,request_id:String(i),runtime:'q',daemon_id:'b',operation:'deliver',phase:'accepted',
    mode:'review',confirmed_at:new Date().toISOString(),evidence:'native_echo',received_turn_id:'turn',
    preview_sha256:'a'.repeat(64),refs:[{origin:'event',event_id:'1'}]}}))
  const sample=vi.mocked(sampleRemoteReview).mockReset().mockImplementation(async(_,record)=>{
    if(count<9 && record.request_id==='0')throw Error('offline')
    return {auth:{grant:'v'},expires:Date.now()+1500,binding:{
      source:{...source,source:'terminal',generation:'a',connection:'link'},target:{...target,source:'daemon',generation:'b',connection:'link'},file_pin:null}} as never
  })
  const partial=vi.fn()
  const links=await remoteBoardLinks({query:async(sql:string)=>({rows:sql.includes('registration_id')?online:rows})} as never,
    {pilotConnection:()=> 'link',readPilotHost:vi.fn()},1,'v',partial)
  expect(sample).toHaveBeenCalledTimes(Math.min(count,8))
  expect(partial).toHaveBeenCalledOnce()
  expect(links.map(l=>l.request_id)).toEqual(rows.slice(count<9?1:0,8).map(r=>r.request_id))
})

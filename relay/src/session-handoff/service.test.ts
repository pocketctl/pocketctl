import { test,expect,vi } from 'vitest'
import { HandoffService,type Ports } from './service.js'
import type { Action } from './types.js'

function fixture(){
  const source={daemon_id:'d',session_id:'s',row:'1',revision:'2'}
  const target={...source,session_id:'t',row:'2'}
  const a:Extract<Action,{operation:'deliver'}>={source,target,operation:'deliver',confirmed:true,mode:'execute',cross_host:false,
    request_id:'send-0001',stopped_or_isolated:true,content:'文'.repeat(800),selected:[{section:'goal',event_id:'12'}]}
  const base={userId:1,personal:true,control:true,observer:false,readOnlySandbox:false,
    modes:['execute','review'] as ('execute'|'review')[],cwd:'/work',title:'A',agent:'codex'}
  const snapshot={source:{...base,...source},targets:[{...base,...target}],handoff:true,
    materials:[{section:'goal' as const,event_id:'12',request_id:'original',turn_id:'turn',text:'private draft'}],
    create:[{...base,id:'grant',daemon_id:'d'}]}
  const rows:Awaited<ReturnType<Ports['history']>>=[]
  const receipt={request_id:a.request_id,turn_id:"t1",msg_id:a.request_id,daemon_id:'d',session_id:'t',type:'user_message_receipt',receipt_version:2,status:'accepted',evidence:'native_ack'}
  const send=vi.fn(async()=>receipt)
  const ports:Ports={
    read:async()=>snapshot,history:async()=>rows,claim:async(_,r)=>{
      if(rows.some(x=>x.request_id===r.request_id || ['waiting','result_unknown'].includes(x.phase)))return false
      rows.push(r);return true
    },save:async(_,r,n)=>{rows[rows.indexOf(r)]=n;return n},
    directory:async()=>true,create:async(_,g,m,id)=>({type:'session_created',daemon_id:'d',session_id:'t',request_id:id}),
    send,lookup:async()=>receipt
  }
  return {a,snapshot,send,receipt,rows,ports,service:new HandoffService(ports)}
}
test('only the edited text is sent once, without source privileges',async()=>{
  const {service,a,rows,send}=fixture()
  const both=await Promise.allSettled([service.submit(1,a),service.submit(1,a)])
  expect(both.filter(x=>x.status==='fulfilled')).toHaveLength(1)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(1,expect.anything(),{type:'user_message',session_id:'t',daemon_id:'d',
    content:a.content,request_id:a.request_id,msg_id:a.request_id,input_mode:'new_turn'}, {source:a.source,target:a.target,mode:'execute',revision:''})
  expect(rows[0]).toMatchObject({phase:'accepted',refs:[{request_id:'original',event_id:'12',turn_id:'turn'}]})
  expect(JSON.stringify(rows)).not.toContain('文')
})
test.each([{userId:2},{observer:true},{personal:false},{control:false},{revision:'3'},{row:'9'}])('revocation or stale target %j',async delta=>{
  const {snapshot,service,a,send}=fixture()
  Object.assign(snapshot.targets[0],delta)
  await expect(service.submit(1,a)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})
test.each([{turn_id:''},{request_id:''},{evidence:'write_unconfirmed'},{receipt_version:1},{session_id:'other'},{msg_id:'other'},{daemon_id:'other'},
  {type:'user_message_ack'},{reason:'evidence_conflict'},{request_id:'old'}])('weak or unrelated evidence %j',async delta=>{
  const {a,snapshot,service,send,receipt}=fixture()
  send.mockResolvedValueOnce({...receipt,...delta})
  expect((await service.submit(1,a)).phase).toMatch(/waiting|result_unknown/)
  await expect(service.submit(1,{...a,request_id:'send-0002'})).rejects.toThrow()
  snapshot.handoff=false
  await service.check(1,a.source,a.request_id)
  expect(send).toHaveBeenCalledTimes(1)
})
test('recovery after lost response, never resend',async()=>{
  const {a,service,send}=fixture()
  send.mockRejectedValueOnce(Error('timeout'))
  expect((await service.submit(1,a)).phase).toBe('result_unknown')
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('accepted')
  expect(send).toHaveBeenCalledTimes(1)
})
test('no inherited scope, overlong text, unsafe writing or missing directory',async()=>{
  const {a,service,ports,send}=fixture()
  for(const delta of [{mode:'review' as const},{content:'x'.repeat(32001)},{stopped_or_isolated:false}]){
    await expect(service.submit(1,{...a,...delta})).rejects.toThrow()
  }
  ports.directory=async()=>false
  expect((await service.submit(1,a)).reason).toBe('directory')
  expect(send).not.toHaveBeenCalled()
})
test('creation does not send, delivery has a separate ID',async()=>{
  const {a,service,send}=fixture()
  const r=await service.submit(1,{source:a.source,mode:a.mode,cross_host:false,request_id:'create-001',operation:'create',grant:'grant'})
  expect(r.phase).toBe('created')
  expect(send).not.toHaveBeenCalled()
  expect((await service.submit(1,{...a,create_request_id:r.request_id})).phase).toBe('accepted')
})
test('cross-host review requires explicit consent and a read-only runtime',async()=>{
  const {a,snapshot,service,send,receipt}=fixture()
  a.mode='review'
  a.target.daemon_id=snapshot.targets[0].daemon_id='remote'
  snapshot.targets[0].readOnlySandbox=true
  await expect(service.submit(1,a)).rejects.toThrow()
  send.mockResolvedValueOnce({...receipt,daemon_id:'remote'})
  expect((await service.submit(1,{...a,cross_host:true})).phase).toBe('accepted')
})

test('local API uses authenticated identity, checks the same ID and does not re-dispatch',async()=>{
  const {default:Fastify}=await import('fastify')
  const {registerHandoffRoutes}=await import('./routes.js')
  const {service,a,send}=fixture()
  const app=Fastify()
  registerHandoffRoutes(app,service,async req=>req.headers.authorization==='fixture'?1:null)
  const request=(op:string,payload:object,authorization='fixture')=>app.inject({method:'POST',url:'/api/session-handoffs/'+op,headers:{authorization},payload})
  try{
    expect((await request('submit',a,'invalid')).statusCode).toBe(401)
    expect((await request('catalog',{source:a.source,userId:999})).json().targets).toHaveLength(1)
    send.mockRejectedValueOnce(Error('timeout'))
    expect((await request('submit',{...a,userId:999})).json().phase).toBe('result_unknown')
    const retry=await request('submit',{...a,userId:999})
    expect(retry.json().phase).toBe('result_unknown')
    expect(retry.json()).not.toHaveProperty('submission')
    expect((await request('submit',{...a,userId:999,content:'modified'})).statusCode).toBe(409)
    expect((await request('submit',a)).statusCode).toBe(409)
    const receipt=await request('check',{source:a.source,request_id:a.request_id})
    expect(receipt.headers['cache-control']).toBe('no-store')
    expect(receipt.json().phase).toBe('accepted')
    expect(send).toHaveBeenCalledTimes(1)
  } finally {await app.close()}
},30000)

test('manual execution has a distinct material identifier and confirmation, never a fake event',async()=>{
  const {a,service}=fixture()
  const r=await service.submit(1,{...a,selected:[{section:'next'}]})
  expect(r.refs[0]).toMatchObject({origin:'manual',material_id:expect.any(String)})
  expect(r.refs[0]).not.toHaveProperty('event_id')
  expect(r.confirmed_at).toBeTruthy()
  expect(r.preview_sha256).toHaveLength(64)
})
test('manual or unlocatable review never claims or sends',async()=>{
  const {a,service,snapshot,rows,send}=fixture()
  snapshot.targets[0].readOnlySandbox=true
  for(const event_id of [undefined,'','0','9223372036854775808','native-key','13']){
    await expect(service.submit(1,{...a,mode:'review',selected:[{section:'goal',event_id}]})).rejects.toThrow()
  }
  expect(rows).toHaveLength(0)
  expect(send).not.toHaveBeenCalled()
})
test('late changes at claim invalidate the preview before send',async()=>{
  const {a,service,snapshot,ports,send}=fixture()
  const claim=ports.claim
  ports.claim=async(u,r)=>{snapshot.targets[0].revision='4';return claim(u,r)}
  expect((await service.submit(1,a)).reason).toBe('changed')
  expect(send).not.toHaveBeenCalled()
})

test('review cannot recover text removed from the final preview',async()=>{
  const {confirmedReviewText}=await import('./review.js')
  const {readFileSync}=await import('node:fs')
  const r=JSON.parse(readFileSync(new URL('./review.example.json',import.meta.url),'utf8'))
  const echo={...r.target,msg_id:r.request_id,turn_id:'T4',text:'Review only the public change'}
  expect(await confirmedReviewText(r,echo)).toBe(echo.text)
  for(const delta of [{text:'Deleted draft'},{turn_id:'T2'},{row:'44'},{msg_id:'A7'}])
    await expect(confirmedReviewText(r,{...echo,...delta})).rejects.toThrow()
})

test('confirmed creation survives a rejected material delivery, recheck never sends again',async()=>{
  const {service,a,rows,send,receipt}=fixture()
  const created=await service.submit(1,{source:a.source,mode:a.mode,cross_host:false,
    request_id:'create-02',operation:'create',grant:'grant'})
  expect(created.phase).toBe('created')
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce({...receipt,status:'rejected',evidence:'not_written'})
  const rejected=await service.submit(1,{...a,create_request_id:created.request_id})
  expect(rejected).toMatchObject({phase:'failed',reason:'rejected',create_request_id:'create-02'})
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('failed')
  expect(rows.map(r=>r.phase)).toEqual(['created','failed'])
  expect(send).toHaveBeenCalledTimes(1)
})

test('unconfirmed submission waits and only lookup may recover the original input',async()=>{
  const {a,service,send,receipt,ports}=fixture()
  send.mockResolvedValueOnce({...receipt,type:'handoff_submitted'})
  expect((await service.submit(1,a)).phase).toBe('waiting')
  ports.lookup=async()=>({...receipt,request_id:'different'})
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('result_unknown')
  ports.lookup=async()=>({...receipt,request_id:a.request_id})
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('accepted')
  expect(send).toHaveBeenCalledTimes(1)
})

test('creation and delivery both check the original grant against the observed workspace',async()=>{
  const {a,snapshot,service,send}=fixture()
  Object.assign(snapshot.create[0],{binding:'original'})
  Object.assign(snapshot.targets[0],{binding:'original'})
  const r=await service.submit(1,{source:a.source,operation:'create',mode:'execute',cross_host:false,grant:'grant',request_id:'create-311'})
  expect(r.phase).toBe('created')
  expect((await service.catalog(1,a.source)).history[0]).not.toHaveProperty('binding')
  Object.assign(snapshot.targets[0],{binding:'replacement'})
  await expect(service.submit(1,{...a,create_request_id:r.request_id})).rejects.toThrow('changed')
  expect(send).not.toHaveBeenCalled()
})
test.each(['missing','permission','directory'])('creation cannot authorize delivery after %s change',async change=>{
  const {a,snapshot,service,send}=fixture()
  Object.assign(snapshot.create[0],{binding:'original'})
  if(change!=='missing')Object.assign(snapshot.targets[0],{binding:change==='permission'?'original':'replaced'})
  if(change==='permission')snapshot.targets[0].modes=['review']
  const r=await service.submit(1,{source:a.source,operation:'create',mode:'execute',cross_host:false,grant:'grant',request_id:'create-312'})
  expect(r.phase).toBe(change==='missing'?'result_unknown':'failed')
  expect(send).not.toHaveBeenCalled()
})
test('definitive creation failure does not permit delivery',async()=>{
  const {a,service,send,ports}=fixture()
  ports.create=async()=>({type:'session_create_failed',daemon_id:'d',request_id:'create-313',status:'definitive_failure'})
  const r=await service.submit(1,{source:a.source,operation:'create',mode:'execute',cross_host:false,grant:'grant',request_id:'create-313'})
  expect(r.phase).toBe('failed')
  await expect(service.submit(1,{...a,create_request_id:r.request_id})).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

test('dispatch pins are server-only and bound to the selected creation grant',async()=>{
  const {a,snapshot,service,ports}=fixture()
  const origin={generation:'source-only',workspace:'source-inode'}
  const destination={generation:'home-only',workspace:'target-inode'}
  Object.assign(snapshot.source,{pin:origin})
  Object.assign(snapshot.create[0],{pin:destination})
  Object.assign(snapshot.targets[0],{pin:destination})
  const create=vi.fn(ports.create)
  ports.create=create
  const before=await service.catalog(1,a.source)
  expect(JSON.stringify(before)).not.toMatch(/-only|-inode/)
  await service.submit(1,{source:a.source,operation:'create',mode:'execute',cross_host:false,grant:'grant',request_id:'create-317'})
  expect(create.mock.calls[0][4]).toMatchObject({grantId:'grant',pins:{origin,destination}})
  expect(JSON.stringify(await service.catalog(1,a.source))).not.toMatch(/-only|-inode/)
})

test('duplicate event references are rejected before review and cannot strand a review note',async()=>{
  const {a,snapshot,service,send}=fixture()
  snapshot.targets[0].readOnlySandbox=true
  await expect(service.submit(1,{...a,mode:'review',selected:[a.selected[0],a.selected[0]]})).rejects.toThrow('changed')
  expect(send).not.toHaveBeenCalled()
})

test.each(['policy','identity','denied'])('pending creation fails on explicit %s change and stays failed',async reason=>{
  const {ports,service,a,snapshot,send}=fixture()
  Object.assign(snapshot,{policyRevision:'first'})
  Object.assign(snapshot.create[0],{binding:'original'})
  const create=vi.fn(ports.create)
  ports.create=create
  const id='create-pending'
  const first=await service.submit(1,{operation:'create',request_id:id,source:a.source,
    mode:'execute',grant:'grant',cross_host:false})
  expect(first.phase).toBe('result_unknown')
  ports.lookup=async()=>({type:'session_created',daemon_id:'d',session_id:'t',request_id:id})
  const target=snapshot.targets[0]
  if(reason==='policy')Object.assign(snapshot,{policyRevision:'second'})
  if(reason==='identity'){
    Object.assign(target,{binding:'original'})
    snapshot.targets=[{...target,row:'9'}]
    // The original authorized row is still visible, but lookup points to a replacement.
    snapshot.targets.push({...target})
  }
  if(reason==='denied')Object.assign(target,{creationConflict:true})
  const failure=await service.check(1,a.source,id)
  expect(failure).toMatchObject({phase:'failed',reason:'changed'})
  Object.assign(snapshot,{policyRevision:'first'})
  Object.assign(target,{binding:'original',creationConflict:false})
  snapshot.targets=[target]
  expect((await service.check(1,a.source,id)).phase).toBe('failed')
  expect(create).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

test('creation is a single continuation, never a permanent constraint on an existing target',async()=>{
  const {service,a,snapshot,send,receipt}=fixture()
  Object.assign(snapshot,{policyRevision:'first'})
  for(const dest of [snapshot.create[0],snapshot.targets[0]])Object.assign(dest,{binding:'old'})
  const create={source:a.source,mode:a.mode,cross_host:false,operation:'create' as const,
    grant:'grant',request_id:'create-reauth'}
  const created=await service.submit(1,create)
  const linked={...a,create_request_id:created.request_id}
  snapshot.targets[0].revision='changed'
  await expect(service.submit(1,{...linked,target:{...a.target,revision:'changed'}})).rejects.toThrow('changed')
  snapshot.targets[0].revision=a.target.revision
  expect((await service.submitHttp(1,linked)).phase).toBe('accepted')
  expect((await service.submitHttp(1,linked)).phase).toBe('accepted')
  await expect(service.submit(1,{...linked,request_id:'again-0001'})).rejects.toThrow('changed')
  snapshot.handoff=false
  await expect(service.submitHttp(1,linked)).rejects.toThrow()
  snapshot.handoff=true
  Object.assign(snapshot,{policyRevision:'renewed'})
  Object.assign(snapshot.source,{revision:'renewed'})
  Object.assign(snapshot.targets[0],{revision:'renewed',binding:'new'})
  await expect(service.submitHttp(1,linked)).rejects.toThrow()
  await expect(service.submitHttp(1,create)).rejects.toThrow()
  const fresh=await service.catalog(1,a.source)
  const request_id='again-0002'
  Object.assign(receipt,{request_id,msg_id:request_id})
  const action={...a,request_id,source:fresh.source,target:fresh.targets[0]}
  await expect(service.submit(1,{...action,create_request_id:created.request_id})).rejects.toThrow()
  expect((await service.submit(1,action)).phase).toBe('accepted')
  expect(send).toHaveBeenCalledTimes(2)
})

test('legacy completed answer is execution-only without native proof',async()=>{
  const {service,snapshot,a,send}=fixture()
  Object.assign(snapshot.materials[0],{section:'done'})
  snapshot.targets[0].readOnlySandbox=true
  const page=await service.catalog(1,a.source)
  expect(page.materials[0].reviewable).toBe(false)
  const action={...a,selected:[{section:'done' as const,event_id:'12',reviewable:true}]}
  await expect(service.submit(1,{...action,mode:'review'})).rejects.toThrow('denied')
  expect(send).not.toHaveBeenCalled()
  expect((await service.submit(1,action)).phase).toBe('accepted')
})

test.each(['create','deliver'] as const)('%s distinguishes a preflight interruption from losing the response',async operation=>{
  const {service,ports,a,send}=fixture()
  const action=operation==='create'?{source:a.source,operation,grant:'grant',request_id:'r4-create',mode:a.mode,cross_host:false}:a
  const create=vi.fn(ports.create)
  ports.create=create
  ports.directory=async()=>{throw Error('offline before dispatch')}
  const failed=await service.submit(1,action)
  expect(failed).toMatchObject({phase:'failed',reason:'directory'})
  expect(create).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect((await service.check(1,a.source,action.request_id)).phase).toBe('failed')
})

test('creation response lost after dispatch. Repeated checks never create or deliver',async()=>{
  const {service,a,ports,send}=fixture()
  const action={source:a.source,operation:'create' as const,grant:'grant',request_id:'r4-create',mode:a.mode,cross_host:false}
  const create=vi.fn(async()=>{throw Error('lost response')})
  ports.create=create
  ports.lookup=async()=>({type:'session_create_pending',daemon_id:'d',request_id:action.request_id})
  expect((await service.submitHttp(1,action)).phase).toBe('result_unknown')
  expect((await service.submitHttp(1,action)).phase).toBe('result_unknown')
  for(let i=0;i<3;i++)expect((await service.check(1,a.source,action.request_id)).phase).toBe('waiting')
  ports.lookup=async()=>({type:'session_created',daemon_id:'d',session_id:'t',request_id:action.request_id})
  expect(await service.check(1,a.source,action.request_id)).toMatchObject({phase:'created',target:a.target})
  expect(create).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

test('definite rejection survives the loss of target visibility after sending',async()=>{
  const {service,a,send,receipt,snapshot}=fixture()
  send.mockImplementationOnce(async()=>{
    snapshot.targets=[]
    return {...receipt,status:'rejected',evidence:'not_written'}
  })
  expect(await service.submit(1,a)).toMatchObject({phase:'failed',reason:'rejected'})
})

test('an echo label alone cannot prove the native input, even on v2',async()=>{
  const {service,a,ports,send,receipt}=fixture()
  const echo={...receipt,evidence:'native_echo'}
  send.mockResolvedValueOnce(echo)
  expect((await service.submit(1,a)).phase).toBe('result_unknown')
  ports.lookup=async()=>({...echo,verifiedEcho:true})
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('accepted')
  expect(send).toHaveBeenCalledTimes(1)
})

test.each(['busy','revoked','directory','generation'] as const)(
  'after creation %s invalidates delivery without recreating or consuming an old preview',
  async change=>{
    const {service,ports,snapshot,send,a,rows}=fixture()
    const create=vi.fn(ports.create)
    ports.create=create
    const id='r4-a-creation'
    Object.assign(snapshot.create[0],{binding:'original'})
    Object.assign(snapshot.targets[0],{binding:'original'})
    const result=await service.submit(1,{operation:'create',source:a.source,request_id:id,
      grant:'grant',mode:'execute',cross_host:false})
    expect(result.phase).toBe('created')
    const delivery={...a,create_request_id:id}
    const target=snapshot.targets[0]
    if(change==='busy')target.modes=[]
    if(change==='revoked')snapshot.handoff=false
    if(change==='directory')Object.assign(target,{binding:'replacement'})
    if(change==='generation')target.revision='new-runtime'
    await expect(service.submitHttp(1,delivery)).rejects.toThrow()
    expect((await service.check(1,a.source,id)).phase).toBe('created')
    expect(rows.map(r=>r.phase)).toEqual(['created'])
    expect(create).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })

test('after creation a lost delivery cannot be replaced, even with another target or changed text',async()=>{
  const {service,ports,send,a,rows,snapshot}=fixture()
  const create=vi.fn(ports.create)
  ports.create=create
  const id='r4-a-unknown'
  await service.submit(1,{operation:'create',source:a.source,request_id:id,
    grant:'grant',mode:'execute',cross_host:false})
  send.mockRejectedValueOnce(Error('disconnected'))
  const delivery={...a,create_request_id:id}
  expect((await service.submitHttp(1,delivery)).phase).toBe('result_unknown')
  expect((await service.submitHttp(1,delivery)).phase).toBe('result_unknown')
  await expect(service.submitHttp(1,{...delivery,content:'changed'})).rejects.toThrow()
  const target={...snapshot.targets[0],row:'3',session_id:'another'}
  snapshot.targets.push(target)
  await expect(service.submitHttp(1,{...a,target,request_id:'r4-a-replace'})).rejects.toThrow()
  await expect(service.submitHttp(2,delivery)).rejects.toThrow()
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('accepted')
  expect((await service.check(1,a.source,a.request_id)).phase).toBe('accepted')
  expect(rows.map(r=>r.phase)).toEqual(['created','accepted'])
  expect(send).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(1)
})

test('file intent, eligible completed answer, envelope and version travel together', async()=>{
  const {a,service,snapshot,send,rows}=fixture()
  const {reviewFileMarker}=await import('./types.js')
  const version='a'.repeat(64)
  const packet={...a,mode:'review' as const,selected:[{section:'done' as const,event_id:'12'}],
    file_review:{version},content:'review'+reviewFileMarker+JSON.stringify({version})}
  snapshot.targets[0].readOnlySandbox=true
  Object.assign(snapshot.materials[0],{section:'done',proof:{final_sha256:'b'.repeat(64)}})
  await expect(service.submit(1,packet)).rejects.toThrow('denied')
  Object.assign(snapshot,{fileReview:true})
  expect((await service.catalog(1,a.source)).file_review).toBe(true)
  const {file_review:_,...without}=packet
  for(const bad of [without,{...packet,content:'review'},{...packet,content:packet.content.slice(6)},
    {...packet,file_review:{version:'b'.repeat(64)}},{...packet,selected:a.selected},
    {...packet,mode:'execute' as const},{...packet,content:packet.content+reviewFileMarker}]){
    await expect(service.submit(1,bad)).rejects.toThrow()
  }
  expect(rows).toHaveLength(0)
  expect(send).not.toHaveBeenCalled()
  expect((await service.submit(1,packet)).phase).toBe('accepted')
  expect(send).toHaveBeenCalledWith(1,expect.anything(),expect.objectContaining({content:packet.content}),
    expect.objectContaining({fileVersion:version}))
})

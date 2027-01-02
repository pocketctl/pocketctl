import { realpath, stat } from 'node:fs/promises'
import { test, expect } from 'vitest'
import { permittedModes,verifyLocalDirectories,type RuntimeProof } from './personal.js'

const row={status:'running',session_id:'source',row:'1',daemon_id:'host',agent_type:'codex',cwd:'/repo',
  epoch:'1',modified:'1',source:'terminal',control_mode:'managed',capabilities:[],title:'test'}
const proof:RuntimeProof={daemon_id:'host',cwd:'/repo',agent:'codex',generation:'fresh',workspace:'tree',
  exists:true,authorized:true,isolated:true,sandbox:'workspace-write',canWrite:true,canElevate:false}
test('review needs read-only runtime without write or elevation',()=>{
  const review={...proof,sandbox:'read-only' as const,canWrite:false}
  expect(permittedModes(row,undefined,review)).toEqual(['review'])
  for(const change of [{canWrite:true},{canElevate:true},{authorized:false},{generation:''},{exists:false}])
    expect(permittedModes(row,undefined,{...review,...change})).toEqual([])
})
test('active writer requires verified isolation even for another path',()=>{
  expect(permittedModes(row,proof,{...proof,cwd:'/alias'})).toEqual([])
  expect(permittedModes(row,proof,{...proof,workspace:'second',isolated:false})).toEqual([])
  expect(permittedModes(row,proof,{...proof,workspace:'second'})).toEqual(['execute'])
})
test('local proof binds authorized host, canonical directory and filesystem identity',async()=>{
  const cwd=await realpath(process.cwd())
  const s=await stat(cwd,{bigint:true})
  const local={...proof,cwd,workspace:'host:'+s.dev+':'+s.ino}
  expect(await verifyLocalDirectories('host',[local,{...local,workspace:'replaced'},
    {...local,daemon_id:'remote'},{...local,cwd:cwd+'/missing-test-dir'},{...local,authorized:false}])).toEqual([local])
})

test('review creates an independent read-only target without approval escalation or prompt',async()=>{
  const {personalPorts}=await import('./personal.js')
  const sent:unknown[]=[]
  const {create}=personalPorts({
    pool:{} as import('pg').Pool,
    grant:()=>({revision:'1',hosts:[],sources:[],allow:[]}),inspect:async()=>[],
    router:{
      registerClient(){},unregisterClient(){},isTeamDaemonOnline:()=>true,
      async handleClientMessage(_,command){sent.push(command)}
    }
  })
  const r=await create(1,{id:'grant',daemon_id:'host',cwd:'/repo',agent:'codex',
    modes:['review'],readOnlySandbox:true},'review','create-review',{source:{...row,revision:'1'},mode:'review',revision:'1'})
  expect(r.type).toBe('session_create_pending')
  expect(sent).toEqual([{type:'session_create',agent:'codex',daemon_id:'host',cwd:'/repo',request_id:'create-review',
    permission:{agent:'codex',preset:'custom',approval_policy:'never',sandbox_mode:'read-only'}}])
})

test('trusted dispatch receives separate identities, never an ACK; revoked generation blocks creation',async()=>{
  const {personalPorts}=await import('./personal.js')
  const sent:unknown[]=[]
  let revision='v1'
  const ports=personalPorts({
    pool:{} as import('pg').Pool,router:{registerClient(){throw Error('unexpected fallback')},unregisterClient(){},
      isTeamDaemonOnline:()=>true,async handleClientMessage(){}},
    grant:()=>({revision,hosts:['host'],sources:['terminal','daemon'],allow:['handoff','message','resume']}),
    inspect:async()=>[],dispatch:async(user,command,context)=>{sent.push({user,command,context});return true}
  })
  const source={daemon_id:'host',session_id:'s',row:'1',revision:'preview'}
  const context={source,mode:'execute' as const,revision}
  const g={id:'grant',daemon_id:'host',cwd:'/repo',agent:'codex',modes:['execute' as const],readOnlySandbox:false}
  expect((await ports.create(1,g,'execute','create-314',context)).type).toBe('session_create_pending')
  expect(sent).toEqual([{user:1,context,command:{type:'session_create',daemon_id:'host',cwd:'/repo',agent:'codex',
    permission:{agent:'codex',preset:'custom',approval_policy:'on-request',sandbox_mode:'workspace-write'},request_id:'create-314'}}])
  revision='v2'
  expect((await ports.create(1,g,'execute','create-315',context)).dispatched).toBe(false)
  expect(sent).toHaveLength(1)
})

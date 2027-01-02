import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowed, canSend, grant } from './policy.js'

const policy={daemonId:'one',agentType:'codex',controlMode:'managed',capabilities:[],status:'running',source:'daemon'}
const msg={type:'user_message',session_id:'s'}
let file:string
function configure(...allow:string[]){
  writeFileSync(file,JSON.stringify({7:{expires:Date.now()+60000,revision:'2',hosts:['one'],sources:['daemon'],teams:[],allow}}))
}
beforeEach(()=>{
  file=join(mkdtempSync(join(tmpdir(),'grant-')),'policy.json')
  vi.stubEnv('POCKETCTL_PILOT_USERS','7,8')
  vi.stubEnv('POCKETCTL_PILOT_FILE',file)
})
afterEach(()=>vi.unstubAllEnvs())
it('denies a missing or revoked live policy even with a warm runtime row',()=>{
  expect(canSend(7,msg,policy)).toBe(false)
  configure('message')
  expect(canSend(7,msg,policy)).toBe(true)
  configure('continuity.read')
  expect(allowed(7,'continuity.read','one','daemon')).toBe(true)
  expect(canSend(7,msg,policy)).toBe(false)
  writeFileSync(file,'{')
  expect(grant(7).hosts).toEqual([])
  expect(canSend(9,msg,policy)).toBe(true)
})
it('never takes identity, source or mode from the request',()=>{
  configure('message')
  for(const change of [{daemonId:'two'},{source:'observer'},{controlMode:null},{isSubagent:true},{personalReadOnly:true},{syncStoppedAt:new Date()}]){
    expect(canSend(7,{...msg,daemon_id:'one',source:'daemon',control_mode:'managed'},{...policy,...change})).toBe(false)
  }
  expect(canSend(8,{...msg,user_id:7},policy)).toBe(false)
  expect(canSend(7,msg,null,'one')).toBe(false)
})
it('separates approval, invoke, resume, creation and automation',()=>{
  configure('message')
  expect(canSend(7,{...msg,type:'approval_response'},policy)).toBe(false)
  expect(canSend(7,{...msg,invocation_id:'skill:ci'},policy)).toBe(false)
  expect(canSend(7,msg,{...policy,status:'completed'})).toBe(false)
  expect(canSend(7,{type:'session_create'},null,'one')).toBe(false)
  configure('approval')
  expect(allowed(7,'automatic','one','daemon')).toBe(false)
  expect(canSend(7,{...msg,type:'approval_response'},policy)).toBe(true)
})

it('keeps command discovery readable without granting invocation or terminal writes',()=>{
  configure('continuity.read')
  expect(canSend(7,{type:'list_commands',session_id:'s'},policy)).toBe(true)
  expect(canSend(7,{type:'invoke_command',session_id:'s'},policy)).toBe(false)
  configure('message')
  expect(canSend(7,msg,{...policy,source:'terminal'})).toBe(false)
  expect(canSend(7,msg,{...policy,status:'error'})).toBe(false)
})

it('distinguishes a queue lookup from steering, enqueueing, recovery and changes',()=>{
  const check=(action:string)=>canSend(7,{type:'message_queue',session_id:'s',action},policy)
  configure('continuity.read')
  expect(check('read')).toBe(true)
  for(const action of ['steer','enqueue','cancel','reorder','resume'])expect(check(action)).toBe(false)
  configure('message')
  expect(check('enqueue')).toBe(true)
  expect(check('resume')).toBe(false)
})

it('requires a live, bounded Unix millisecond expiry even for a configured account',()=>{
  const now=Date.now()
  const clock=vi.spyOn(Date,'now').mockReturnValue(now)
  try{
    for(const expires of [undefined,null,'123',true,now+0.5,now-1,now,now+3600001,Number.MAX_SAFE_INTEGER+1]){
      writeFileSync(file,JSON.stringify({7:{revision:'2',expires,hosts:['one'],sources:['daemon'],allow:['message']}}))
      expect.soft(canSend(7,msg,policy),String(expires)).toBe(false)
    }
    writeFileSync(file,JSON.stringify({7:{revision:'2',expires:now+3600000,allow:['review']}}))
    expect(grant(7).allow).toEqual(['review'])
    clock.mockReturnValue(now+3600000)
    expect(grant(7).allow).toEqual([])
    expect(canSend(9,msg,policy)).toBe(true)
  }finally{clock.mockRestore()}
})

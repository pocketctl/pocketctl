import {afterEach,expect,it,vi} from 'vitest'
import {consumeSamples,remoteEnabled,remoteDelivery} from './remote-delivery.js'
import {grant} from './policy.js'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
afterEach(()=>vi.unstubAllEnvs())
it('read authority cannot grant commands or delivery, even with local mode',()=>{
 const dir=mkdtempSync(join(tmpdir(),'scope-'))
 try{
 const f=join(dir,'policy')
 writeFileSync(f,JSON.stringify({1:{expires:Date.now()+60000,allow:['message','resume','handoff','host.inspect','review.dispatch'],revision:'rev'}}))
 vi.stubEnv('POCKETCTL_PILOT_FILE',f).stubEnv('POCKETCTL_PILOT_USERS','1').stubEnv('POCKETCTL_PILOT_REMOTE_READ','1')
 vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','0')
 expect(grant(1).allow).toEqual(['host.inspect'])
 vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','1').stubEnv('POCKETCTL_PILOT_LOCAL','0')
 expect(remoteEnabled()).toBe(true)
 expect(grant(1).allow).toEqual(['handoff','host.inspect','review.dispatch'])
 vi.stubEnv('POCKETCTL_PILOT_LOCAL','1')
 expect(remoteEnabled()).toBe(false)
 }finally{rmSync(dir,{recursive:true})}
})
it('no unpinned review, creation or execution may reach the wire',async()=>{
 const deliverReview=vi.fn()
 const issue=remoteDelivery({} as never,{deliverReview} as never)
 for(const mode of ['review','execute'])for(const target of [undefined,{}]){
  expect(await issue(1,{}, {mode,target} as never)).toBe(false)
 }
 expect(deliverReview).not.toHaveBeenCalled()
})
it('provisions only the exact operator approved empty reviewer without resume privilege',async()=>{
 const {canSend}=await import('./policy.js')
 const dir=mkdtempSync(join(tmpdir(),'prepare-'))
 try{
 const f=join(dir,'policy'),id='12345678-1234-1234-1234-123456789abc'
 const command={type:'session_create',agent:'codex',cwd:'/fixture',daemon_id:'d',request_id:id}
 const g={expires:Date.now()+60000,hosts:['d'],sources:['daemon'],allow:['review','review.prepare'],revision:'r1',prepare:{host:'d',cwd:'/fixture',request:id}}
 writeFileSync(f,JSON.stringify({1:g}))
 vi.stubEnv('POCKETCTL_PILOT_FILE',f).stubEnv('POCKETCTL_PILOT_USERS','1').stubEnv('POCKETCTL_PILOT_REMOTE_READ','1')
 vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','1')
 expect(canSend(1,command,null,'d')).toBe(true)
 for(const extra of [{prompt:'run'},{permission:{}},{cwd:'/else'},{request_id:'other'},{type:'session_resume'}])
   expect(canSend(1,{...command,...extra},null,'d')).toBe(false)
 for(const cap of ['handoff','review.dispatch','message','approval']){
   writeFileSync(f,JSON.stringify({1:{...g,allow:[...g.allow,cap]}}))
   expect.soft(canSend(1,command,null,'d'),cap).toBe(false)
   expect.soft(grant(1).allow).not.toContain('review.dispatch')
 }
 const delivery={...g,allow:['review','host.inspect','handoff','review.dispatch']}
 writeFileSync(f,JSON.stringify({1:delivery}))
 expect(canSend(1,command,null,'d')).toBe(false)
 expect.soft(grant(1).allow).not.toContain('review.dispatch')
 writeFileSync(f,JSON.stringify({1:{...delivery,prepare:undefined}}))
 expect(grant(1).allow).toContain('review.dispatch')
 expect(canSend(1,command,null,'d')).toBe(false)
 }finally{rmSync(dir,{recursive:true})}
})

it('discards both samples on projection churn and never retries the second pair',async()=>{
 const fresh={current:()=>true}
 const a=vi.fn().mockResolvedValueOnce({current:()=>true}).mockResolvedValue(fresh)
 const b=vi.fn().mockRejectedValueOnce(Error('row_changed')).mockResolvedValue(fresh)
 const pair=await consumeSamples(a,b,()=>true)
 expect(pair[0]).toBe(fresh)
 expect(pair[1]).toBe(fresh)
 const churn=vi.fn().mockRejectedValue(Error('row_changed'))
 await expect(consumeSamples(a,churn,()=>true)).rejects.toThrow('row_changed')
 expect(churn).toHaveBeenCalledTimes(2)
})
it.each(['denied','changed','expired','disconnected','busy','unavailable'])('does not resample after %s',async reason=>{
 const a=vi.fn().mockRejectedValue(Error('row_changed'))
 await expect(consumeSamples(a,async()=>{throw Error(reason)},()=>true)).rejects.toThrow(reason)
 expect(a).toHaveBeenCalledTimes(1)
})
it('checks the original lease before reading again',async()=>{
 const a=vi.fn().mockRejectedValue(Error('row_changed'))
 await expect(consumeSamples(a,async()=>({current:()=>true}),()=>false)).rejects.toThrow('denied')
 await expect(consumeSamples(a,async()=>({current:()=>false}),()=>true)).rejects.toThrow('expired')
 expect(a).toHaveBeenCalledTimes(2)
})

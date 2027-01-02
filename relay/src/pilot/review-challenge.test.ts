import {createHmac} from 'node:crypto'
import {expect,it,vi} from 'vitest'
import {ReviewChallenges} from './review-challenge.js'

it.each(['ok','revoked','source','target','expired','changed'])('one current challenge only: %s',async mode=>{
 const gate=new ReviewChallenges(),key=Buffer.alloc(32,5),nonce='a'.repeat(64)
 const mac=(tag:string)=>createHmac('sha256',key).update([tag,'r','body',nonce].join('\n')).digest('hex')
 const packet={request_id:'r',pilot_probe:nonce,pilot_mac:mac('consume')}
 let live=true
 const reply=vi.fn(),consume=vi.fn(async()=>{
   if(mode==='revoked')live=false
   if(mode==='source'||mode==='target')gate.disconnect(mode)
   return mode!=='changed'
 })
 const args={id:'r',key,payload:'body',expires:Date.now()+(mode==='expired'?-1:900),source:'source',target:'target',
    reply,issue:vi.fn(),current:()=>live,consume}
 const sent=gate.start(args)
 expect(await gate.start(args)).toBe(false)
 gate.receive('other',packet)
 gate.receive('target',{...packet,pilot_mac:mac('permit')})
 expect(consume).not.toHaveBeenCalled()
 for(let i=0;i<2;i++)gate.receive('target',packet)
 expect(await sent).toBe(mode!=='expired')
 gate.receive('target',packet)
 expect(consume).toHaveBeenCalledTimes(mode==='expired'?0:1)
 expect(reply).toHaveBeenCalledTimes(mode==='ok'?1:0)
 if(mode==='ok')expect(reply.mock.calls[0][0].pilot_mac).toBe(mac('permit'))
})

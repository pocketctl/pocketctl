import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {writeFileSync,mkdtempSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHmac,randomBytes} from 'node:crypto'
import {HostChecks, resultType} from './remote-host.js'

vi.mock('../session-progress/history.js',()=>({
  decimal:(s:unknown)=>typeof s==='string'&&/^[1-9]\d*$/.test(s),
  authorize:async()=>({session_id:'s',id:4,source:'terminal',agent_type:'codex'})
}))
const endpoint={daemon_id:'h',session_id:'s',row:'4'}
const key=randomBytes(32)
let host:HostChecks, peer:any, dir:string,version:string
const db:any={query:async()=>({rows:[{ver:version,cwd:'/authorized'}]})}
const inspect=()=>host.inspect(db,1,endpoint,peer)
function signed(data:any){
 const payload=JSON.stringify({observation:{host:'h',session:'s',generation:'g',cwd:'/authorized',source:'terminal',
 workspace:'w',started:'2026-01-01T00:00:00Z',role:'source',idle:true,sandbox:'workspace-write',approval:'on-request',mutable:false},files:null})
 return {type:resultType,request_id:data.request_id,pilot_probe:payload,pilot_mac:createHmac('sha256',key)
 .update(['response',data.request_id,data.pilot_probe,payload].join('\n')).digest('hex')}
}
function bind(ttl=60000,expires:unknown=Date.now()+ttl){
 writeFileSync(join(dir,'bindings'),JSON.stringify([{User:'1',Host:'h',Session:'s',Row:'4',Revision:'r',Generation:'g',Source:'terminal',Enrollment:'',Key:key.toString('hex'),Expires:expires}]),{mode:0o600})
}
beforeEach(()=>{
 dir=realpathSync(mkdtempSync(join(tmpdir(),'probe.')))
 version='1'
 host=new HostChecks()
 vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ','1')
 vi.stubEnv('POCKETCTL_PILOT_LOCAL','0')
 vi.stubEnv('POCKETCTL_PILOT_USERS','1')
 vi.stubEnv('POCKETCTL_PILOT_REMOTE_BINDINGS',join(dir,'bindings'))
 vi.stubEnv('POCKETCTL_PILOT_FILE',join(dir,'grant'))
 writeFileSync(join(dir,'grant'),JSON.stringify({1:{expires:Date.now()+60000,revision:'r',allow:['review','host.inspect'],hosts:['h'],sources:['terminal']}}))
 bind()
 peer={connection:'reg',current:()=>true,send:(d:any)=>host.receive('reg',signed(d))}
})
afterEach(()=>vi.unstubAllEnvs())
describe('authenticated host check',()=>{
 it('requires an enrolled host and exact endpoint, live capability and a bounded grant',async()=>{
  await expect(inspect()).resolves.toMatchObject({revision:'r'})
  await expect(host.inspect(db,2,endpoint,peer)).rejects.toThrow()
  for(const p of [{row:'5'},{daemon_id:'wrong'},{session_id:'old'}])await expect(host.inspect(db,1,{...endpoint,...p},peer)).rejects.toThrow()
  bind(-1);await expect(inspect()).rejects.toThrow()
  bind();vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ','0');await expect(inspect()).rejects.toThrow()
 })
 it('cannot reuse an old response or edit the signed observation',async()=>{
  let old:any
  peer.send=(d:any)=>{old=signed(d);host.receive('reg',old)}
  await inspect()
  peer.send=(d:any)=>host.receive('reg',{...old,request_id:d.request_id})
  await expect(inspect()).rejects.toThrow()
  peer.send=(d:any)=>host.receive('reg',{...signed(d),pilot_probe:'{}'})
  await expect(inspect()).rejects.toThrow()
 })
 it.each(['disconnect','denied','replaced','disabled','expired','row'])('rejects %s during sampling',async reason=>{
  peer.send=(d:any)=>{
   if(reason==='disconnect'){host.receive('other',signed(d));host.disconnect('reg');return}
   if(reason==='denied')writeFileSync(join(dir,'grant'),'{}')
   if(reason==='disabled')vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ','0')
   if(reason==='replaced')peer.current=()=>false
   if(reason==='expired')bind(-10)
   if(reason==='row')version='2'
   host.receive('reg',signed(d))
  }
  await expect(inspect()).rejects.toThrow()
 })
})

it('accepts only a binding with a positive lifetime of at most one hour in Unix milliseconds',async()=>{
 const {binding}=await import('./remote-host.js')
 const now=Date.now()
 const clock=vi.spyOn(Date,'now').mockReturnValue(now)
 try{
  bind(3600000)
  expect(binding(1,endpoint).Expires).toBe(now+3600000)
  for(const ttl of [3600001,0,-1,1.5]){
   bind(ttl)
   expect(()=>binding(1,endpoint)).toThrow()
  }
  for(const invalid of [null,String(now+60000),true,NaN]){
   bind(0,invalid)
   expect(()=>binding(1,endpoint)).toThrow()
  }
 }finally{clock.mockRestore()}
})

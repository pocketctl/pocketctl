import {nativeAliasUnitResult} from './fixtures/native-alias-unit.js'
import { describe, test, expect, vi } from 'vitest'
import { Router } from '../router.js'
import { classifyDaemonEvent } from '../ingress/event-policy.js'
function socket(): any { return {readyState:1,sent:[] as any[],send(raw:string){this.sent.push(JSON.parse(raw))}} }
function fixture(control?: any){
 const query=vi.fn(async(sql:string,params:any[]=[])=>nativeAliasUnitResult(sql,params)??({rows:sql.includes('WITH owned_session')&&params[0]==='s'&&params[1]===7?[{daemon_id:'d',agent_type:'codex',control_mode:'managed',source:'daemon',status:'idle',capabilities:[]}]:[]}))
 const pool:any={query};pool.connect=vi.fn(async()=>({query,release:vi.fn()}))
 const router=new Router(control ? {control,query:pool,worker:pool,ingest:pool} : pool),r=router as any,a=socket(),b=socket(),d=socket()
 router.registerClient(a,7);router.registerClient(b,7);r.daemons.set('d',{ws:d,userId:7});r.sessionToDaemon.set('s','d')
 return {router,r,a,b,d,query}
}
describe('Codex invocation routing',()=>{
 test('catalog uses one owned query even when control connections time out, but commands stay fenced', async () => {
  const timeout = new Error('Connection terminated due to connection timeout')
  const control = {query:vi.fn().mockRejectedValue(timeout),connect:vi.fn().mockRejectedValue(timeout)}
  const {router,a,b,d,query} = fixture(control)
  const warning = vi.spyOn(console,'warn').mockImplementation(()=>{})
  try {
   const read = {type:'list_invocations',session_id:'s',request_id:'catalog'}
   await router.handleClientMessage(a,read)
   expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('WITH owned_session'),['s',7])
   expect(control.query).not.toHaveBeenCalled()
   expect(control.connect).not.toHaveBeenCalled()
   expect(d.sent).toHaveLength(1)
   router.handleDaemonMessage('d',{type:'invocation_result',session_id:'s',request_id:d.sent[0].request_id,invocation:{kind:'catalog',commands:[]}})
   expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',request_id:'catalog',invocation:{kind:'catalog'}})
   expect(b.sent).toEqual([])
   await router.handleClientMessage(a,{...read,type:'invoke_command',request_id:'apply',content:'/compact'})
   expect(control.query).toHaveBeenCalled()
   expect(d.sent).toHaveLength(1)
   expect(a.sent.at(-1)).toMatchObject({request_id:'apply',code:'invocation_timeout',retryable:false})
   expect(warning).toHaveBeenCalledWith('[router] session operation failed',expect.objectContaining({pool_timeout:'connect'}))
  } finally {
   warning.mockRestore()
   router.unregisterClient(a)
   router.unregisterClient(b)
  }
 })
 test('catalog keeps observer and stopped-session restrictions on the query path',async()=>{
  const {router,a,d,query}=fixture()
  for(const policy of [{agent_type:'codex-desktop'},{agent_type:'codex',sync_stopped_at:new Date()}]){
   query.mockResolvedValueOnce({rows:[{daemon_id:'d',...policy}],rowCount:1})
   await router.handleClientMessage(a,{type:'list_invocations',session_id:'s',request_id:'read'})
   expect(a.sent.at(-1)).toMatchObject({request_id:'read',code:policy.agent_type==='codex'?'invocations_unsupported':'observer_read_only'})
  }
  expect(d.sent).toHaveLength(0)
 })
 test('isolates colliding tab IDs and deduplicates same-client retries',async()=>{
  const {router,r,a,b,d}=fixture();const msg={type:'invoke_command',session_id:'s',request_id:'same',content:'/pwd'}
  for(const client of [a,b,a])await router.handleClientMessage(client,msg)
  expect(d.sent).toHaveLength(2);expect(d.sent[0].request_id).not.toBe(d.sent[1].request_id)
  router.handleDaemonMessage('d',{type:'invocation_result',session_id:'s',request_id:d.sent[0].request_id,invocation:{kind:'text',text:'/repo'}})
  expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',request_id:'same'});expect(b.sent).toHaveLength(0)
  await router.handleClientMessage(a,msg);expect(d.sent).toHaveLength(2);expect(a.sent).toHaveLength(2)
  await router.handleClientMessage(a,{...msg,content:'/compact'});expect(a.sent.at(-1).error).toBe('request_id_conflict')
  router.unregisterClient(a);router.unregisterClient(b);expect(r.invocationRequests.size).toBe(0)
 })
 test('preserves the originating UUID for an opted-in history receipt',async()=>{
  const {router,a,d}=fixture()
  const origin='AABBCCDD-1234-5678-ABCD-ABCDEFFEDCBA'
  const msg={type:'invoke_command',session_id:'s',request_id:origin,content:'/permissions read-only',record_command_receipt:true}
  await router.handleClientMessage(a,msg)
  await router.handleClientMessage(a,msg)
  expect(d.sent).toHaveLength(1)
  expect(d.sent[0]).toMatchObject({command_receipt_id:origin})
  expect(d.sent[0].request_id).not.toBe(origin)
  await router.handleClientMessage(a,{...msg,record_command_receipt:false})
  expect(a.sent.at(-1)?.error).toBe('request_id_conflict')
  router.unregisterClient(a)
 })
 test('rejects unowned sessions and never routes offline requests elsewhere',async()=>{
  const {router,r,a,d}=fixture()
  await router.handleClientMessage(a,{type:'list_invocations',session_id:'other',request_id:'1'});expect(d.sent).toHaveLength(0)
  r.daemons.delete('d');await router.handleClientMessage(a,{type:'invoke_command',session_id:'s',request_id:'2',content:'/review'});expect(d.sent).toHaveLength(0)
  expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',request_id:'2',code:'daemon_unreachable'})
 })
 test('rejects fork sources outside the selected owned host',async()=>{
  const {router,a,d}=fixture()
  await router.handleClientMessage(a,{type:'session_create',request_id:'fork-1',daemon_id:'d',agent:'codex',cwd:'/repo',fork_from:'foreign'})
  expect(d.sent).toHaveLength(0);expect(a.sent.at(-1)).toMatchObject({type:'session_create_failed',reason:'invalid_fork_source'})
 })
 test('does not persist native directory and export payloads',()=>{expect(classifyDaemonEvent({type:'invocation_result',session_id:'s'}).durable).toBe(false)})
})

describe('Codex quota private reads',()=>{
 test('correlates read results only to the requesting owner and rejects foreign sessions',async()=>{
  const {router,a,b,d}=fixture()
  await router.handleClientMessage(a,{type:'read_codex_rate_limits',session_id:'s',request_id:'quota-read'})
  expect(d.sent[0]?.request_id).not.toBe('quota-read')
  router.handleDaemonMessage('d',{type:'invocation_result',session_id:'s',request_id:d.sent[0]?.request_id,invocation:{kind:'codex_rate_limits',buckets:[]}})
  expect(a.sent.at(-1)).toMatchObject({request_id:'quota-read',invocation:{kind:'codex_rate_limits'}})
  expect(b.sent).toHaveLength(0)
  await router.handleClientMessage(b,{type:'read_codex_rate_limits',session_id:'foreign',request_id:'denied'})
  expect(b.sent.at(-1)).toMatchObject({type:'invocation_result',error:'session not found or not owned'})
  expect(d.sent).toHaveLength(1)
  router.unregisterClient(a);router.unregisterClient(b)
 })
 test('never persists quota invalidations as history',()=>{
  expect(classifyDaemonEvent({type:'codex_rate_limits_changed',session_id:'s',resync:true}).durable).toBe(false)
 })
 test('broadcasts only a sanitized invalidation to the owner, never account payloads',async()=>{
  const {router,r,a,b}=fixture(); const foreign=socket();router.registerClient(foreign,8)
  vi.spyOn(r,'authorizeEphemeralTitleSession').mockResolvedValue(true)
  router.handleDaemonMessage('d',{type:'codex_rate_limits_changed',session_id:'s',resync:true,secret:'account'})
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(a.sent.at(-1)).toEqual({type:'codex_rate_limits_changed',session_id:'s',daemon_id:'d',resync:true})
  expect(b.sent.at(-1)).toEqual(a.sent.at(-1));expect(foreign.sent).toHaveLength(0)
  router.unregisterClient(a);router.unregisterClient(b);router.unregisterClient(foreign)
 })
})

describe('ZCode host quota private reads',()=>{
 test('reads without a session and returns only to the owner tab with canonical host identity',async()=>{
  const {router,r,a,b,d}=fixture()
  await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'host-quota',url:'https://attacker.invalid'})
  expect(d.sent).toHaveLength(1)
  expect(d.sent[0]).toEqual({type:'read_zcode_quota',request_id:expect.any(String)})
  expect(d.sent[0].request_id).not.toBe('host-quota')
  router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,daemon_id:'forged',invocation:{kind:'zcode_quota'}})
  expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',request_id:'host-quota',daemon_id:'d',invocation:{kind:'zcode_quota'}})
  expect(b.sent).toHaveLength(0)
  await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'host-quota'})
  expect(d.sent).toHaveLength(1)
  router.unregisterClient(a);router.unregisterClient(b);expect(r.invocationRequests.size).toBe(0)
 })
 test.each([
  ['unsupported', true, true],
  ['unsupported', undefined, undefined],
  ['unsupported', 'true', undefined],
  ['ok', true, undefined],
 ])('forwards the binding hint only for a protected login (%s, %s)',async(status, binding, expected)=>{
  const {router,a,d}=fixture()
  await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'quota'})
  router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,
    invocation:{kind:'zcode_quota',status,binding_required:binding}})
  expect(a.sent.at(-1)?.invocation.binding_required).toBe(expected)
  router.unregisterClient(a)
 })
 test('rejects foreign hosts and client supplied session references',async()=>{
  const {router,r,a,d}=fixture();const foreign=socket();router.registerClient(foreign,8)
  for(const msg of [{type:'read_zcode_quota',daemon_id:'d',request_id:'foreign'},{type:'read_zcode_quota',daemon_id:'d',session_id:'s',request_id:'session'}]){
   await router.handleClientMessage(msg.request_id==='foreign'?foreign:a,msg)
  }
  expect(d.sent).toHaveLength(0);expect(foreign.sent.at(-1)).toMatchObject({type:'invocation_result',error:'forbidden'})
  expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',error:'invalid_request'})
  r.daemons.delete('d');await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'offline'})
  expect(a.sent.at(-1)).toMatchObject({type:'invocation_result',error:'daemon_unreachable'})
  router.unregisterClient(a);router.unregisterClient(foreign)
 })
 test('drops results from another daemon connection',async()=>{
  const {router,r,a,d}=fixture();await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'origin'})
  const pending=d.sent[0]?.request_id
  r.daemons.set('other',{ws:socket(),userId:7})
  router.handleDaemonMessage('other',{type:'invocation_result',request_id:pending,invocation:{kind:'zcode_quota'}})
  expect(a.sent).toHaveLength(0)
  r.daemons.set('d',{ws:socket(),userId:7});router.handleDaemonMessage('d',{type:'invocation_result',request_id:pending,invocation:{kind:'zcode_quota'}})
  expect(a.sent).toHaveLength(0);router.unregisterClient(a)
 })
})

describe('Codex host quota private reads',()=>{
 test('allows an owner to read an allowlisted home without a session and strips credit/account identifiers',async()=>{
  const {router,a,b,d}=fixture(),home='codex-home-aaaaaaaaaaaaaaaaaaaaaaaa'
  await router.handleClientMessage(a,{type:'read_codex_host_rate_limits',daemon_id:'d',codex_home_id:home,request_id:'host',url:'https://invalid.example'})
  expect(d.sent[0]).toEqual({type:'read_codex_host_rate_limits',codex_home_id:home,request_id:expect.any(String)})
  router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,invocation:{kind:'codex_rate_limits',scope_id:'scope',observed_at:'2026-10-31T00:00:00Z',status:'ok',plan_type:'pro',exhausted:false,usage_notice:{remaining_percent:25,duration_minutes:10080,resets_at:null,private:'secret-notice'},accountId:'secret-account',buckets:[{id:'codex',name:'Codex',plan_type:'pro',exhausted:false,windows:[{remaining_percent:70,duration_minutes:10080,resets_at:null}]}],reset_credits:{available_count:2,credits:[{id:'secret-credit',card_ref:'b'.repeat(64),expires_at:null}]}}})
  const reply=a.sent.at(-1);expect(reply).toMatchObject({daemon_id:'d',request_id:'host',invocation:{plan_type:'pro',usage_notice:{remaining_percent:25,duration_minutes:10080,resets_at:null},reset_credits:{available_count:2,credits:[{card_ref:'b'.repeat(64),expires_at:null}]}}});expect(JSON.stringify(reply)).not.toMatch(/secret-credit|secret-account|secret-notice/);expect(b.sent).toHaveLength(0)
  router.unregisterClient(a);router.unregisterClient(b)
 })
 test('rejects other owners, arbitrary home paths and session references',async()=>{
  const {router,a,d}=fixture(),foreign=socket();router.registerClient(foreign,8)
  await router.handleClientMessage(foreign,{type:'read_codex_host_rate_limits',daemon_id:'d',request_id:'foreign'});expect(foreign.sent.at(-1)).toMatchObject({error:'forbidden'})
  for(const extras of [{codex_home_id:'/tmp/credential'},{session_id:'s'}]){await router.handleClientMessage(a,{type:'read_codex_host_rate_limits',daemon_id:'d',request_id:'invalid',...extras});expect(a.sent.at(-1)).toMatchObject({error:'invalid_request'})}
  expect(d.sent).toHaveLength(0);router.unregisterClient(a);router.unregisterClient(foreign)
 })
 test('host invalidations contain only scope and reach only the owner',async()=>{
  const {router,a,b}=fixture(),foreign=socket();router.registerClient(foreign,8)
  router.handleDaemonMessage('d',{type:'codex_rate_limits_changed',codex_home_id:'home',resync:true,accountId:'secret'})
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(a.sent.at(-1)).toEqual({type:'codex_rate_limits_changed',codex_home_id:'home',daemon_id:'d',resync:true});expect(b.sent.at(-1)).toEqual(a.sent.at(-1));expect(foreign.sent).toHaveLength(0)
  router.unregisterClient(a);router.unregisterClient(b);router.unregisterClient(foreign)
 })
})

describe('quota reset owner commands',()=>{
 test('requires owner, binds account scope and strips upstream secrets',async()=>{
  const {router,a,b,d}=fixture();const foreign=socket();router.registerClient(foreign,8)
  const command={type:'consume_zcode_reset_credit',daemon_id:'d',request_id:'reset',quota_scope_id:'a'.repeat(32),idempotency_key:'operation-00000001',reset_type:'WEEK',url:'https://attacker.invalid'}
  await router.handleClientMessage(foreign,command);expect(foreign.sent.at(-1)).toMatchObject({error:'forbidden'})
  await router.handleClientMessage(a,command);expect(d.sent).toHaveLength(1);expect(d.sent[0]).not.toHaveProperty('url')
  router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,invocation:{kind:'quota_reset',scope_id:'a'.repeat(32),outcome:'reset',token:'secret'}})
  expect(a.sent.at(-1)).toMatchObject({request_id:'reset',daemon_id:'d',invocation:{kind:'quota_reset',outcome:'reset'}});expect(JSON.stringify(a.sent)).not.toContain('secret');expect(b.sent).toHaveLength(0)
  await router.handleClientMessage(a,{...command,reset_type:'FIVE_HOUR'});expect(a.sent.at(-1)).toMatchObject({error:'request_id_conflict'})
  router.unregisterClient(a);router.unregisterClient(b);router.unregisterClient(foreign)
 })
 test('routes a selected Codex credit only with its original reference',async()=>{
  const {router,a,d}=fixture()
  const cmd={type:'consume_selected_codex_reset_credit',daemon_id:'d',request_id:'selected',quota_scope_id:'a'.repeat(32),idempotency_key:'operation-00000001'}
  await router.handleClientMessage(a,cmd)
  expect(a.sent.at(-1)).toMatchObject({error:'invalid_request'})
  expect(d.sent).toHaveLength(0)
  await router.handleClientMessage(a,{...cmd,card_ref:'b'.repeat(64)})
  expect(d.sent[0]).toMatchObject({type:cmd.type,card_ref:'b'.repeat(64)})
  await router.handleClientMessage(a,{...cmd,card_ref:'c'.repeat(64)})
  expect(a.sent.at(-1)).toMatchObject({error:'request_id_conflict'})
  expect(d.sent).toHaveLength(1)
  router.unregisterClient(a)
 })
 test('rejects session references, invalid keys and arbitrary home paths',async()=>{
  const {router,a,d}=fixture()
  for(const extra of [{session_id:'s'},{idempotency_key:''},{quota_scope_id:'bad'},{codex_home_id:'/tmp/other'}]){
   await router.handleClientMessage(a,{type:'consume_codex_reset_credit',daemon_id:'d',request_id:'reset',quota_scope_id:'b'.repeat(32),idempotency_key:'operation-00000001',...extra})
   expect(a.sent.at(-1)).toMatchObject({error:'invalid_request'})
  }
  expect(d.sent).toHaveLength(0);router.unregisterClient(a)
 })
})

describe('private reset history', () => {
  const scope = 'a'.repeat(32)
  const request = { type: 'read_codex_reset_history', daemon_id: 'd', request_id: 'h', quota_scope_id: scope, codex_home_id: 'codex-home-'+'b'.repeat(24) }
  test('only sends the selected home and scope, strips provider data and replies to one tab', async () => {
    const {router,a,b,d} = fixture()
    await router.handleClientMessage(a,{...request,token:'secret',cursor:'invalid',url:'invalid'})
    expect(d.sent[0]).toEqual({type: request.type,request_id:expect.any(String),codex_home_id:request.codex_home_id,quota_scope_id:scope})
    const event = {kind:'used',occurred_at:1780000000}
    router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,invocation:{
      kind:'codex_reset_history',scope_id:scope,events:[{...event,id:'private'}],next_cursor:'private'
    }})
    expect(a.sent.at(-1)?.invocation).toEqual({kind:'codex_reset_history',scope_id:scope,events:[event]})
    expect(b.sent).toHaveLength(0)
    router.unregisterClient(a)
  })
  test('rejects other owners, sessions and malformed scope or home',async()=>{
    const {router,a,d}=fixture(), foreign=socket()
    router.registerClient(foreign,8)
    await router.handleClientMessage(foreign,request)
    expect(foreign.sent.at(-1)?.error).toBe('forbidden')
    for (const bad of [{quota_scope_id:''},{codex_home_id:'../'},{session_id:'s'}]) {
      await router.handleClientMessage(a,{...request,...bad})
      expect(a.sent.at(-1)?.error).toBe('invalid_request')
    }
    expect(d.sent).toHaveLength(0)
    router.unregisterClient(foreign)
  })
  test.each([
    {scope_id:'b'.repeat(32),events:[]},
    {scope_id:scope,events:[{kind:'unknown',occurred_at:1780000000}]},
    {scope_id:scope,events:[{kind:'granted',occurred_at:1780000000000}]},
  ])('drops mismatched scope and invalid history rows',async bad=>{
    const {router,a,d}=fixture()
    await router.handleClientMessage(a,request)
    router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,
      invocation:{kind:'codex_reset_history',...bad}})
    expect(a.sent.at(-1)?.invocation).toBeNull()
    router.unregisterClient(a)
  })
  test('only forwards the ZCode last-use projection',async()=>{
    const {router,a,d}=fixture()
    await router.handleClientMessage(a,{type:'read_zcode_quota',daemon_id:'d',request_id:'q'})
    const row={kind:'WEEK',occurred_at:1780000000}
    router.handleDaemonMessage('d',{type:'invocation_result',request_id:d.sent[0].request_id,invocation:{kind:'zcode_quota',reset_cards:{status:'ok',cards:[],recent_uses:[{...row,secret:true}]}}})
    expect(a.sent.at(-1)?.invocation.reset_cards.recent_uses).toEqual([row])
    router.unregisterClient(a)
  })
})

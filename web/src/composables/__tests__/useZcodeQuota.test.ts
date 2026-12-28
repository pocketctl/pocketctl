import { mount } from '@vue/test-utils'
import { defineComponent, ref, nextTick } from 'vue'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { useZcodeQuota, parseZcodeQuota } from '../useZcodeQuota'
import ZcodeQuota from '../../components/session/ZcodeQuota.vue'
import { useLocale } from '../useLocale'
const wire=vi.hoisted(()=>({handlers:new Set<(e:any)=>void>(),send:vi.fn(),connected:null as any,daemons:null as any,user:null as any}))
vi.mock('../useWebSocket',()=>({useWebSocket:()=>({connected:wire.connected,daemons:wire.daemons,send:wire.send,onEvent:(fn:any)=>{wire.handlers.add(fn);return()=>wire.handlers.delete(fn)}})}))
vi.mock('../useAuth',()=>({useAuth:()=>({user:wire.user})}))
vi.mock('../useEnv',()=>({getRelayWs:()=> 'ws://fixture'}))
let state:any,wrapper:any
const options=ref({daemonId:'d',online:true})
const payload=()=>({kind:'zcode_quota',scope_id:'account-a',observed_at:new Date().toISOString(),status:'ok',level:'max',windows:[{id:'five_hour',remaining_percent:15,resets_at:null},{id:'week',remaining_percent:52,resets_at:null}]})
function start(){wrapper=mount(defineComponent({setup(){state=useZcodeQuota(options);return()=>null}}))}
function emit(e:any){for(const fn of wire.handlers)fn(e)}
function reply(value:unknown=payload()){const req=wire.send.mock.calls.at(-1)![0];emit({type:'invocation_result',daemon_id:req.daemon_id,request_id:req.request_id,invocation:value})}
beforeEach(()=>{vi.useFakeTimers();wire.handlers.clear();wire.connected=ref(true);wire.daemons=ref(new Map());wire.user=ref({id:7});wire.send.mockReset().mockReturnValue(true);options.value={daemonId:'d',online:true};Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});useLocale().setLocale('zh')})
afterEach(()=>{wrapper?.unmount();vi.useRealTimers()})
test('queries a host without session and preserves separate real windows',async()=>{start();expect(wire.send.mock.calls[0][0]).toMatchObject({type:'read_zcode_quota',daemon_id:'d'});expect(wire.send.mock.calls[0][0].session_id).toBeUndefined();reply();expect(state.snapshot.value.windows.map((w:any)=>w.remaining_percent)).toEqual([15,52]);await vi.advanceTimersByTimeAsync(60000);expect(wire.send).toHaveBeenCalledTimes(2)})
test('requires canonical host, drops late replies after identity change',async()=>{start();const req=wire.send.mock.calls[0][0];emit({type:'invocation_result',request_id:req.request_id,daemon_id:'other',invocation:payload()});expect(state.snapshot.value).toBeNull();options.value={daemonId:'other',online:true};await nextTick();emit({type:'invocation_result',request_id:req.request_id,daemon_id:'d',invocation:payload()});expect(state.snapshot.value).toBeNull();reply();wire.user.value={id:8};await nextTick();expect(state.snapshot.value).toBeNull()})
test('keeps old values visibly stale on failure and offline, clears them on account change',async()=>{start();reply();state.refresh();let req=wire.send.mock.calls.at(-1)![0];emit({type:'invocation_result',daemon_id:'d',request_id:req.request_id,error:'quota_unavailable'});expect(state.snapshot.value.windows[0].remaining_percent).toBe(15);expect(state.stale.value).toBe(true);state.refresh();req=wire.send.mock.calls.at(-1)![0];emit({type:'invocation_result',daemon_id:'d',request_id:req.request_id,error:'quota_account_changed'});expect(state.snapshot.value).toBeNull();wire.connected.value=false;await nextTick();const calls=wire.send.mock.calls.length;await vi.advanceTimersByTimeAsync(60000);expect(wire.send).toHaveBeenCalledTimes(calls)})
test('pauses hidden reads and ignores successful replies after timeout',async()=>{start();await vi.advanceTimersByTimeAsync(22000);reply();expect(state.snapshot.value).toBeNull();Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});await vi.advanceTimersByTimeAsync(60000);expect(wire.send).toHaveBeenCalledTimes(1)})
test('accepts partial data and rejects invalid ranges or duplicated windows',()=>{const p=payload();p.windows[1].remaining_percent=null as any;expect(parseZcodeQuota(p)?.windows[1].remaining_percent).toBeNull();p.windows[0].remaining_percent=101;expect(parseZcodeQuota(p)).toBeNull();p.windows[0].remaining_percent=0;p.windows[1].id='five_hour';expect(parseZcodeQuota(p)).toBeNull()})
test('renders both windows in entry and details, returns focus on close',async()=>{wrapper=mount(ZcodeQuota,{attachTo:document.body,props:{daemonId:'d',hostname:'Mac',variant:'agent'}});reply();await nextTick();const button=wrapper.get('.zcode-quota-entry');expect(button.text()).toContain('15%');expect(button.text()).toContain('52%');(button.element as HTMLElement).focus();await button.trigger('click');await nextTick();const dialog=document.querySelector('[role="dialog"]')!;expect(dialog.textContent).toContain('每周额度');expect(dialog.textContent).toContain('智谱官方额度');dialog.querySelector<HTMLButtonElement>('header button')!.click();await nextTick();expect(document.activeElement).toBe(button.element)})
test('reset-card expiry invalidates availability before the next polling interval',async()=>{
 start();const p:any=payload();p.reset_supported=true;p.reset_cards={status:'ok',cards:[{reset_type:'FIVE_HOUR',available_count:1,expires_at:[Math.floor(Date.now()/1000)+2]},{reset_type:'WEEK',available_count:0,expires_at:[]}]};reply(p);expect(state.stale.value).toBe(false);await vi.advanceTimersByTimeAsync(3000);expect(state.stale.value).toBe(true)
})
test('locks old card counts during the forced post-redemption reread',async()=>{
 const expires = Math.floor(Date.now()/1000) + 86400
 localStorage.clear();const p:any=payload();p.scope_id='d'.repeat(32);p.reset_supported=true;p.reset_cards={status:'ok',cards:[{reset_type:'FIVE_HOUR',available_count:0,expires_at:[]},{reset_type:'WEEK',available_count:3,expires_at:[expires,expires,expires]}]}
 wrapper=mount(ZcodeQuota,{attachTo:document.body,props:{daemonId:'d',hostname:'Mac',variant:'agent'}});reply(p);await nextTick();await wrapper.get('.zcode-quota-entry').trigger('click');reply(p);await nextTick()
 document.querySelector<HTMLButtonElement>('.reset-use')!.click();await nextTick();document.querySelector<HTMLButtonElement>('.reset-confirm footer .primary')!.click();await nextTick()
 const operation=wire.send.mock.calls.at(-1)![0];expect(operation.type).toBe('consume_zcode_reset_credit')
 emit({type:'invocation_result',daemon_id:'d',request_id:operation.request_id,invocation:{kind:'quota_reset',scope_id:p.scope_id,outcome:'reset'}});await nextTick()
 expect(wire.send.mock.calls.at(-1)![0].type).toBe('read_zcode_quota');expect(document.querySelector<HTMLButtonElement>('.reset-use')!.disabled).toBe(true)
 p.reset_cards.cards[1].available_count=2;p.reset_cards.cards[1].expires_at=[expires,expires];reply(p);await nextTick()
 expect(document.querySelector<HTMLButtonElement>('.reset-use')!.disabled).toBe(false);expect(document.querySelector('.reset-total')!.textContent).toContain('2')
})

test('distinguishes a protected login awaiting a key from other unsupported plans', async () => {
  wrapper = mount(ZcodeQuota, {attachTo:document.body, props:{daemonId:'d', hostname:'Mac', variant:'agent'}})
  const pending = {...payload(), status:'unsupported', binding_required:true, level:'', windows:[
    {id:'five_hour',remaining_percent:null,resets_at:null}, {id:'week',remaining_percent:null,resets_at:null}
  ]}
  reply(pending)
  await nextTick()
  expect(wrapper.text()).toContain('pocketctl agent zcode quota bind')
  await wrapper.get('.zcode-quota-entry').trigger('click')
  reply(pending)
  await nextTick()
  const guide = document.querySelector<HTMLDetailsElement>('[role="dialog"] .zcode-quota-guide')!
  expect(guide.open).toBe(true)
  expect(guide.textContent).toContain('pocketctl agent zcode quota status')
  expect(guide.textContent).toContain('重置卡')
  expect(guide.querySelector('input')).toBeNull()
  expect(parseZcodeQuota({...pending, binding_required:false})?.binding_required).toBe(false)
})

test('last use can be empty or unavailable independently of zero inventory',()=>{
  const cards = ['WEEK','FIVE_HOUR'].map(reset_type=>({reset_type,available_count:0,expires_at:[]}))
  const parse=(recent_uses:unknown)=>parseZcodeQuota({...payload(),reset_cards:{status:'ok',cards,recent_uses}})?.reset_cards
  const row={kind:'WEEK',occurred_at:1780000000}
  expect(parse([{...row,id:'private'}])?.recent_uses).toEqual([row])
  expect(parse([])?.recent_uses).toEqual([])
  expect(parse([row,row])?.recent_uses).toBeUndefined()
  expect(parse(undefined)?.cards).toEqual(cards)
})

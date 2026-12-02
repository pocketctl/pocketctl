import { mount } from '@vue/test-utils'
import { ref, nextTick } from 'vue'
import { beforeEach, test, expect, vi } from 'vitest'
import CodexQuota from '../CodexQuota.vue'
import { useLocale } from '../../../composables/useLocale'
const fixture=vi.hoisted(()=>({snapshot:null as any,stale:null as any,refresh:vi.fn(),send:vi.fn(), handlers:new Set<(event:any)=>void>()}))
vi.mock('../../../composables/useCodexQuota',()=>({useCodexQuota:()=>({snapshot:fixture.snapshot,loading:ref(false),failed:ref(false),online:ref(true),stale:fixture.stale,refresh:fixture.refresh})}))
vi.mock('../../../composables/useWebSocket',()=>({useWebSocket:()=>({send:fixture.send,onEvent:(handler:(event:any)=>void)=>{fixture.handlers.add(handler);return ()=>fixture.handlers.delete(handler)}})}))
vi.mock('../../../composables/useAuth',()=>({useAuth:()=>({user:ref({id:7})})}))
vi.mock('../../../composables/useEnv',()=>({getRelayWs:()=> 'ws://fixture'}))
const window=(duration:number,remaining=8)=>({remaining_percent:remaining,duration_minutes:duration,resets_at:null})
const snapshot=(plan='pro',count:number|null=0,windows=[window(10080)])=>({kind:'codex_rate_limits',scope_id:'account',status:'ok',plan_type:plan,exhausted:false,observed_at:'2026-10-31T01:00:00Z',buckets:[{id:'codex',name:'Codex',exhausted:false,windows}],reset_credits:count===null?null:{available_count:count,credits:null}})
beforeEach(()=>{useLocale().setLocale('en');fixture.snapshot=ref(snapshot());fixture.stale=ref(false);fixture.refresh.mockClear()})
function start(variant:'agent'|'session'='agent'){return mount(CodexQuota,{attachTo:document.body,props:{sessionId:'s',daemonId:'d',hostname:'Mac',variant}})}
test('opens real duration windows and restores focus on close',async()=>{
 fixture.snapshot.value=snapshot('plus',0,[window(300)])
 const wrapper=start();const button=wrapper.get('.codex-quota-entry');(button.element as HTMLElement).focus();await button.trigger('click');await nextTick()
 const dialog=document.querySelector('[role="dialog"]')!;expect(dialog.textContent).toContain('5-hour limit');expect(dialog.textContent).toContain('8%')
 ;(dialog.querySelector('header button') as HTMLElement).click();await nextTick();expect(document.activeElement).toBe(button.element);wrapper.unmount()
})
test('Pro weekly-only data never invents a five-hour limit and zero cards disappear completely',async()=>{
 const wrapper=start();expect(wrapper.text()).toContain('Pro');expect(wrapper.text()).not.toContain('Reset credits')
 await wrapper.get('button').trigger('click');const dialog=document.querySelector('[role="dialog"]')!;expect(dialog.textContent).toContain('Weekly limit');expect(dialog.textContent).not.toMatch(/5-hour|reset credit/i);expect(dialog.querySelector('h2')?.textContent).toBe('Codex usage limits');wrapper.unmount()
})
test('unknown cards remain unknown, while a capped detail list does not replace the authoritative count',async()=>{
 fixture.snapshot.value=snapshot('pro',null);const wrapper=start();await wrapper.get('button').trigger('click')
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Reset credit information is unavailable')
 fixture.snapshot.value={...snapshot('pro',3),reset_credits:{available_count:3,credits:[{expires_at:null}]}};await nextTick()
 const dialog=document.querySelector('[role="dialog"]')!;expect(dialog.textContent).toContain('3 credits');expect(dialog.textContent).toContain('details for 1 credits');expect(dialog.querySelector<HTMLButtonElement>('.codex-credit button')?.disabled).toBe(true);wrapper.unmount()
})
test('session mode takes no conversation space and exposes only menu metadata and presentation',async()=>{
 const wrapper=start('session');expect(wrapper.find('.codex-quota-entry').exists()).toBe(false);expect(wrapper.text()).toBe('')
 const api=wrapper.vm as unknown as {show():void;title:string;summary:string};expect(api.title).toBe('Codex usage limits');expect(api.summary).not.toMatch(/reset/i);api.show();await nextTick();expect(document.querySelector('[role="dialog"]')).not.toBeNull();wrapper.unmount()
})
test('a missing Plus five-hour window stays unknown instead of being treated as unrestricted',async()=>{
 fixture.snapshot.value=snapshot('plus',0);const wrapper=start();await wrapper.get('button').trigger('click')
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('5-hour limit');expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Unknown');wrapper.unmount()
})
test('session notice requires the CLI policy signal, clears after recovery and hides stale data',async()=>{
 const wrapper=start('session');expect(wrapper.find('.codex-quota-session-notice').exists()).toBe(false)
 fixture.snapshot.value={...snapshot(),usage_notice:window(10080,8)};await nextTick()
 const notice=wrapper.get('.codex-quota-session-notice');expect(notice.text()).toContain('Weekly limit · 8% left');expect(notice.text()).not.toMatch(/reset/i)
 await notice.trigger('click');expect(document.querySelector('[role="dialog"]')).not.toBeNull()
 fixture.stale.value=true;await nextTick();expect(wrapper.find('.codex-quota-session-notice').exists()).toBe(false)
 fixture.stale.value=false;fixture.snapshot.value=snapshot();await nextTick();expect(wrapper.find('.codex-quota-session-notice').exists()).toBe(false);wrapper.unmount()
})
test('a rounded zero CLI notice uses less than one percent without claiming a hard stop',async()=>{
 fixture.snapshot.value={...snapshot(),usage_notice:window(10080,0)};const wrapper=start('session')
 expect(wrapper.get('.codex-quota-session-notice').text()).toContain('<1% left')
 fixture.snapshot.value={...fixture.snapshot.value,exhausted:true};await nextTick();expect(wrapper.find('.codex-quota-session-notice').exists()).toBe(false);wrapper.unmount()
})

test('confirms only the selected credit and refreshes the weekly balance after redemption', async()=>{
 const scope='a'.repeat(32), refs=['b'.repeat(64),'c'.repeat(64)]
 fixture.send.mockReset().mockReturnValue(true)
 fixture.snapshot.value={...snapshot(),scope_id:scope,reset_supported:true,reset_credits:{available_count:2,credits:refs.map(card_ref=>({card_ref,expires_at:null}))}}
 const wrapper=start()
 try {
  await wrapper.get('button').trigger('click')
  const buttons=document.querySelectorAll<HTMLButtonElement>('.codex-credit button')
  expect(buttons).toHaveLength(2)
  buttons[1]!.click();await nextTick()
  const dialog=()=>document.querySelector<HTMLElement>('[role="alertdialog"]')!
  expect(dialog().textContent).toContain('2')
  dialog().querySelector<HTMLButtonElement>('footer button')!.click();await nextTick()
  expect(fixture.send.mock.calls.filter(([m])=>m.type.includes('consume'))).toHaveLength(0)
  buttons[1]!.click();await nextTick()
  dialog().querySelector<HTMLButtonElement>('footer .primary')!.click();await nextTick()
  const calls=fixture.send.mock.calls.filter(([m])=>m.type.includes('consume'))
  expect(calls).toHaveLength(1)
  const cmd=calls[0]![0]
  expect(cmd).toMatchObject({type:'consume_selected_codex_reset_credit',card_ref:refs[1]})
  fixture.refresh.mockImplementationOnce(()=>{
   fixture.snapshot.value={...snapshot('pro',1,[window(10080,100)]),scope_id:scope,reset_supported:true,reset_credits:{available_count:1,credits:[{card_ref:refs[0],expires_at:null}]}}
  })
  for(const handler of fixture.handlers)handler({type:'invocation_result',request_id:cmd.request_id,daemon_id:'d',invocation:{kind:'quota_reset',scope_id:scope,outcome:'reset'}})
  await nextTick()
  expect(fixture.refresh).toHaveBeenCalledWith(true)
  expect(document.querySelector('.quota-window-heading')?.textContent).toContain('100%')
  expect(document.querySelectorAll('.codex-credit button')).toHaveLength(1)
 } finally { wrapper.unmount();localStorage.clear() }
})

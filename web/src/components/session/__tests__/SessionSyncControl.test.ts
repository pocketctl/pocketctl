import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { applyQuotaPayload } from '../../../composables/useQuota'
import SessionSyncControl from '../SessionSyncControl.vue'
import zh from '../../../i18n/zh.json'
import en from '../../../i18n/en.json'

const ws = vi.hoisted(()=>({
  send:vi.fn((_message:any)=>true), push:vi.fn(),
  handlers:new Map<string,(message:any)=>void>(),
}))
vi.mock('../../../composables/useWebSocket',()=>({useWebSocket:()=>({
  send:ws.send, onEvent:(type:string,cb:(m:any)=>void)=>{
    ws.handlers.set(type,cb)
    return ()=>ws.handlers.delete(type)
  },
})}))
vi.mock('vue-router',()=>({useRouter:()=>({push:ws.push,resolve:()=>({href:'/session/remote'})})}))
vi.mock('../../../composables/useLocale',()=>({useLocale:()=>({t:(key:string)=>key})}))

const quota=(used:number,reserved=0,limit:number|null=2)=>applyQuotaPayload({resources:{
  bound_hosts:{used:1,limit:2},concurrent_sessions:{used,reserved,limit,over_limit:false},
}})
const item={session_id:'a',daemon_id:'d1',title:'local',kind:'terminal',online:true,status:'idle',can_stop:true,agent_type:'codex'}
const reply=async (payload:any)=>{
  const m:any=ws.send.mock.calls.at(-1)?.[0]
  ws.handlers.get(m.type+'_result')?.({...m,ok:true,...payload})
  await nextTick()
}
const dialog=()=>document.querySelector('dialog')!
const click=async (selector:string)=>{dialog().querySelector<HTMLButtonElement>(selector)!.click();await nextTick()}
beforeEach(()=>{
  quota(1,1)
  ws.send.mockClear()
  Object.assign(HTMLDialogElement.prototype,{
    showModal(this:HTMLDialogElement){this.open=true},close(this:HTMLDialogElement){this.open=false;this.dispatchEvent(new Event('close'))},
  })
})
afterEach(()=>{vi.restoreAllMocks();document.body.innerHTML=''})
test('counts holds, confirms a local stop, waits for acknowledgement, retries and never auto creates',async()=>{
  const w=mount(SessionSyncControl)
  expect(w.get('.sync-control').text()).toContain('2/2')
  await w.get('button').trigger('click')
  await reply({items:[item,{kind:'reserved'}]})
  expect(dialog().querySelectorAll('article')).toHaveLength(2)
  expect(dialog().querySelectorAll('.danger')).toHaveLength(1)
  await click('.danger')
  expect(dialog().textContent).toContain('sync.warning')
  await click('.destructive')
  expect(dialog().querySelector('button.destructive')?.hasAttribute('disabled')).toBe(true)
  ws.handlers.get('session_sync_stop_result')?.({ok:true,request_id:'unrelated'})
  await reply({ok:false})
  expect(dialog().textContent).toContain('sync.failed')
  expect(w.text()).toContain('2/2')
  await click('.destructive')
  quota(1)
  await reply({ok:true})
  await reply({items:[{...item,session_id:'remote',can_stop:false,kind:'remote'}]})
  expect(dialog().textContent).toContain('sync.success')
  expect(dialog().textContent).toContain('sync.remoteHint')
  expect(w.emitted('new')).toBeUndefined()
  await click('.primary')
  expect(w.emitted('new')).toHaveLength(1)
  expect(ws.handlers.size).toBe(0)
  w.unmount()
})
test('refreshes a settled reservation even when the total stays full', async () => {
  const w = mount(SessionSyncControl)
  await w.get('button').trigger('click')
  await reply({ items: [item, {kind:'reserved'}] })
  const count = ws.send.mock.calls.length
  quota(2, 0)
  await nextTick()
  expect(ws.send).toHaveBeenCalledTimes(count + 1)
  await reply({ items: [item, {...item, session_id:'b'}] })
  expect(dialog().querySelectorAll('.danger')).toHaveLength(2)
  w.unmount()
})

test('keeps the form mounted when inspecting a remote session or returning to the draft',async()=>{
  const open=vi.spyOn(window,'open').mockReturnValue(null)
  const w=mount(SessionSyncControl,{props:{origin:'form'}})
  await w.get('button').trigger('click')
  await reply({items:[{...item,kind:'remote',can_stop:false},{...item,kind:'team',can_stop:false,session_id:'t'}]})
  expect(dialog().querySelectorAll('.danger')).toHaveLength(0)
  await click('.actions button')
  expect(open).toHaveBeenCalled()
  expect(ws.push).not.toHaveBeenCalled()
  await click('.primary')
  expect(w.emitted('new')).toBeUndefined()
  w.unmount()
})
test('zero usage, offline and unlimited cases, complete English labels',async()=>{
  quota(0)
  const w=mount(SessionSyncControl)
  expect(w.text()).toContain('sync.idle')
  await w.get('button').trigger('click')
  await reply({items:[]})
  expect(dialog().textContent).toContain('sync.empty')
  quota(1)
  await nextTick()
  await reply({items:[{...item,online:false,can_stop:false}]})
  expect(dialog().textContent).toContain('sync.offlineHint')
  expect(dialog().querySelector('.danger')).toBeNull()
  quota(8,0,null)
  await nextTick()
  expect(w.get('.sync-control').text()).toContain('8/')
  w.unmount()
  const keys=(catalog:Record<string,string>)=>Object.keys(catalog).filter(key=>key.startsWith('sync.')).sort()
  expect(keys(zh).length).toBeGreaterThan(40)
  expect(keys(zh)).toEqual(keys(en))
  for(const key of keys(en)) expect((en as Record<string,string>)[key]).toMatch(/[a-z]/i)
})
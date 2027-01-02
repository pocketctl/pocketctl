import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { expect, test, vi } from 'vitest'
import { handoffKey } from '../../services/sessionHandoff'
import { useMobileHandoff } from '../useMobileHandoff'
import MobileSessionCard from '../../components/MobileSessionCard.vue'

test('more opens the row menu even in reorder mode without opening or dragging the session', async () => {
  const row = {session_id:'s',daemon_id:'host',status:'idle'}
  const w=mount(MobileSessionCard,{props:{session:row,effectiveStatus:'idle',relativeTime:'',expanded:false,reorderable:true}})
  await w.get('.mobile-card-more').trigger('click')
  expect(w.emitted('long-press')).toEqual([[row]])
  expect(w.emitted('open')).toBeUndefined()
  expect(w.emitted('drop')).toBeUndefined()
  w.unmount()
})

test('binds an exact mobile origin and drops it on scope or row changes', () => {
  const row=reactive({session_id:'s',daemon_id:'host',row:'1',revision:1,archived_at:'',__pendingDelete:false})
  const client=reactive({scope:'one',available:()=>true})
  let api!: ReturnType<typeof useMobileHandoff>
  const w=mount({setup(){ api=useMobileHandoff(id=>id===row.session_id?row:undefined);return ()=>null }},
    {global:{provide:{[handoffKey as symbol]:client}}})
  const close=vi.fn()
  for(const change of [{daemon_id:'other'},{session_id:'other'},{archived_at:'today'},{__pendingDelete:true},{row:'2'}]){
    api.open({...row,...change},close)
  }
  expect(close).not.toHaveBeenCalled()
  for(const invalidate of [()=>row.revision++,()=>client.scope='two',()=>row.__pendingDelete=true]){
    api.open(row,close)
    expect(api.origin.value).toEqual({session_id:'s',daemon_id:'host'})
    invalidate()
    expect(api.origin.value).toBeNull()
  }
  row.__pendingDelete=false
  expect(api.origin.value).toBeNull()
  w.unmount()
})

test('remote inspection cannot grant handoff and refreshed access never reopens a closed draft',async()=>{
  const {pilotKey}=await import('../usePilot')
  const {ref}=await import('vue')
  const row=reactive({session_id:'s',daemon_id:'h',row:'4',revision:1,__cached:false})
  const client=reactive({scope:'one',available:()=>true})
  const grant={hosts:['h'],allow:['host.inspect','review'],revision:'v1'}
  const pilot={current:ref(grant),failure:ref<string|null>(null)}
  let api!:ReturnType<typeof useMobileHandoff>
  const w=mount({setup(){api=useMobileHandoff(()=>row);return ()=>null}},
    {global:{provide:{[handoffKey as symbol]:client,[pilotKey as symbol]:pilot}}})
  const dismiss=vi.fn()
  api.open(row,dismiss)
  expect(dismiss).not.toHaveBeenCalled()
  expect(api.notice(row)).toMatch(/not enabled|未启用/)
  pilot.current.value={...grant,allow:['handoff']}
  api.open(row,dismiss)
  expect(api.origin.value?.session_id).toBe('s')
  pilot.failure.value='unavailable'
  expect(api.origin.value).toBeNull()
  expect(api.notice(row)).toMatch(/unavailable|暂时/)
  pilot.failure.value=null
  expect(api.origin.value).toBeNull()
  api.open(row,dismiss)
  pilot.current.value={...grant,allow:['handoff'],hosts:['other']}
  expect(api.origin.value).toBeNull()
  expect(api.notice(row)).toMatch(/not granted|没有交接授权/)
  pilot.current.value={...grant,allow:['handoff.read']}
  expect(api.notice(row)).toMatch(/history only|仅可/)
  api.open(row,dismiss)
  row.__cached=true
  expect(api.origin.value).toBeNull()
  expect(api.eligible(row)).toBe(false)
  row.__cached=false
  client.scope=''
  expect(api.eligible(row)).toBe(false)
  w.unmount()
})

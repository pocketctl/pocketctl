import { afterEach, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { pilotKey } from '../composables/usePilot'
import { handoffKey } from '../services/sessionHandoff'
import PilotReviews from './PilotReviews.vue'

vi.mock('../composables/usePilot',()=>({pilotKey:Symbol()}))
vi.mock('../composables/useEnv',()=>({getRelayOrigin:()=>''}))
vi.mock('../composables/useAuth',()=>({useAuth:()=>({accessToken:{value:'synthetic'}})}))
vi.mock('vue-router',()=>({useRouter:()=>({push:vi.fn()})}))

const origin={daemon_id:'local-a',session_id:'source'}
const source={...origin,row:'8',revision:'original'}
const target={daemon_id:'local-b',session_id:'review',row:'7',revision:'reader'}
const entry={source,target,request_id:'original',operation:'deliver',mode:'review',phase:'accepted'}
const page={source,history:[entry]}
const note={target,turn_id:'turn',native_event_id:'native',event_id:'47',text:'fixture',version:'version',reviewer:'reader'}
function setup(catalog:ReturnType<typeof vi.fn>,locale:'zh'|'en'='zh'){
  const identity=ref('first')
  const client={get scope(){return identity.value},available:()=>!!identity.value,catalog,submit:vi.fn(),check:vi.fn()}
  const fetch=vi.fn().mockImplementation(async()=>Response.json({request_id:'original',source_row:'8',state:'confirmed',note}))
  vi.stubGlobal('fetch',fetch)
  const w=mount(PilotReviews,{props:{origin,locale},global:{provide:{
    [pilotKey]:{identity,has:()=>!!identity.value},[handoffKey]:client
  }}})
  return {identity,w,fetch,client}
}
afterEach(()=>vi.unstubAllGlobals())

test.each(['zh','en'] as const)('Board return catalog 503 shows a read-only recovery action (%s)',async locale=>{
  const catalog=vi.fn().mockRejectedValueOnce(Error('unconfirmed')).mockResolvedValueOnce(page)
  const {w,fetch,client}=setup(catalog,locale)
  await flushPromises()
  expect(w.get('[role=status]').text()).toContain(locale==='zh'?'无法读取交接记录':'Cannot load handoff history')
  expect(fetch).not.toHaveBeenCalled()
  const retry=w.get('button')
  await Promise.all([retry.trigger('click'),retry.trigger('click')])
  await flushPromises()
  expect(catalog.mock.calls).toEqual([[origin],[origin]])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][0]).toBe('/api/pilot/reviews/original')
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({row:'8'})
  expect(w.get('blockquote').text()).toBe('fixture')
  expect(w.text()).toContain(locale==='zh'?'不代表采纳':'not adoption')
  expect(client.submit).not.toHaveBeenCalled()
  expect(client.check).not.toHaveBeenCalled()
  w.unmount()
})

test('no timer retry after refusal, no former entries after revocation',async()=>{
  vi.useFakeTimers({toFake:['setTimeout']})
  try{
    const catalog=vi.fn().mockRejectedValue(Error('denied'))
    const {identity,w}=setup(catalog)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(2000)
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(w.text()).toContain('无法核实')
    identity.value=''
    await flushPromises()
    expect(w.text()).toBe('')
    w.unmount()
  }finally{vi.useRealTimers()}
})

test('same source rerender is inert and an account or host change invalidates in-flight reads',async()=>{
  let finish!:(value:typeof page)=>void
  const catalog=vi.fn().mockReturnValueOnce(new Promise(r=>{finish=r}))
    .mockResolvedValue({source:{...source,daemon_id:'other'},history:[]})
  const {identity,w,fetch}=setup(catalog)
  await flushPromises()
  await w.setProps({origin:{...origin}})
  expect(catalog).toHaveBeenCalledTimes(1)
  identity.value='second'
  await w.setProps({origin:{...origin,daemon_id:'other'}})
  await flushPromises()
  finish(page)
  await flushPromises()
  expect(catalog.mock.calls).toEqual([[origin],[{...origin,daemon_id:'other'}]])
  expect(fetch).not.toHaveBeenCalled()
  expect(w.text()).toBe('')
  w.unmount()
})

test('a mismatched catalog or review recipient cannot display another session’s feedback',async()=>{
  const catalog=vi.fn().mockResolvedValueOnce({...page,source:{...source,daemon_id:'wrong'}}).mockResolvedValue(page)
  const {w,fetch}=setup(catalog)
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(Response.json({request_id:'original',source_row:'8',state:'confirmed',
    note:{...note,target:{...target,row:'9'}}}))
  await w.get('button').trigger('click')
  await flushPromises()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(w.find('blockquote').exists()).toBe(false)
  w.unmount()
})

test('reconnect reads the original review again and never restores feedback from the old connection',async()=>{
  const catalog=vi.fn().mockResolvedValue(page)
  const {identity,w,fetch}=setup(catalog)
  await flushPromises()
  expect(w.get('blockquote').text()).toBe('fixture')
  identity.value=''
  await flushPromises()
  expect(w.text()).toBe('')
  catalog.mockRejectedValueOnce(Error('unconfirmed'))
  identity.value='reconnected'
  await flushPromises()
  expect(w.find('blockquote').exists()).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
  await w.get('button').trigger('click')
  await flushPromises()
  expect(catalog).toHaveBeenCalledTimes(3)
  expect(fetch.mock.calls.map(([url,options])=>[url,JSON.parse(options.body)])).toEqual([
    ['/api/pilot/reviews/original',{row:'8'}],['/api/pilot/reviews/original',{row:'8'}]
  ])
  expect(w.get('blockquote').text()).toBe('fixture')
  w.unmount()
})

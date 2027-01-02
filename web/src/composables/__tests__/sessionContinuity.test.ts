import {afterEach, expect, test, vi} from 'vitest'
import {flushPromises, mount} from '@vue/test-utils'
import {defineComponent, h, ref} from 'vue'
import {organizationRequest} from '../../services/sessionOrganization'
import {useSessionContinuity} from '../useSessionContinuity'

vi.mock('../../services/sessionOrganization',()=>({organizationRequest:vi.fn()}))
const api=vi.mocked(organizationRequest)
let wrapper: ReturnType<typeof mount>
const snapshot={session_id:'s',daemon_id:'d',row:'7',latest:'60',through:'60',ref:'ref',read:null,
  messages:[{id:'41',key:'first'}]}
function setup(visible=()=>true,replay=()=>60,catchUp=vi.fn(()=>true),following=ref(true),showOrigin=vi.fn()) {
  let session!:ReturnType<typeof useSessionContinuity>
  wrapper=mount(defineComponent({setup(){
    const container=ref<HTMLElement|null>(null)
    session=useSessionContinuity({owner:()=>({scope:'u',session:'s',host:'d'}),authorized:()=>true,
      visible,replay,catchUp,prepareUnread:async()=>{},showOrigin,inset:()=>0,
      container,following,groups:ref({})})
    return ()=>h('div',{ref:container})
  }}))
  Object.defineProperty(wrapper.element,'clientHeight',{value:500})
  return session
}
afterEach(()=>{wrapper?.unmount();vi.unstubAllGlobals();vi.useRealTimers();api.mockReset()})

test.each(['off-page','modal','window'])('P1-07 %s keeps A across checkpoint and leave without reading the underlying page',async mode=>{
  vi.useFakeTimers()
  const key='pt-reading:'+JSON.stringify(['u','d','s','7'])
  const anchor={key:'far',offset:-20,following:false,groups:{plan:true}}
  localStorage.setItem(key,JSON.stringify(anchor))
  try {
    api.mockResolvedValue(snapshot)
    const c=setup(()=>mode==='off-page')
    await flushPromises()
    const row=document.createElement('div')
    row.dataset.readingKey='latest'
    row.getBoundingClientRect=()=>new DOMRect(0,12,320,100)
    wrapper.element.getBoundingClientRect=()=>new DOMRect(0,0,320,500)
    wrapper.element.appendChild(row)
    if(mode==='window')c.windowPosition({key:'remote',offset:-9})
    const expected=mode==='window'?{...anchor,key:'remote',offset:-9}:anchor
    await vi.advanceTimersByTimeAsync(31000)
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected)
    c.finish()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected)
    expect(api.mock.calls.some(([p])=>p.endsWith('/read-progress'))).toBe(false)
  } finally {localStorage.removeItem(key)}
})
test('P1-01 follows bounded scan without sending any read',async()=>{
  vi.useFakeTimers()
  api.mockImplementation(async path=>path.endsWith('/open')?{...snapshot,read:'20',scanning:true,messages:[]}: {...snapshot,read:'20'})
  const c=setup()
  await flushPromises()
  await vi.advanceTimersByTimeAsync(1500)
  expect(c.first.value?.key).toBe('first')
  expect(api.mock.calls.some(([p])=>p.endsWith('/read-progress'))).toBe(false)
})
test('P1-07 first CLI visit has candidates but no asserted unread position',async()=>{
  api.mockResolvedValue(snapshot)
  const c=setup()
  await flushPromises()
  expect(c.view.value?.messages[0].key).toBe('first')
  expect(c.first.value).toBeUndefined()
})
test.each(['https','lan','throws'])('P1-08 %s retries one visit and checkpoints the same view',async mode=>{
  if(mode!=='https') vi.stubGlobal('crypto',{randomUUID:mode==='lan'?undefined:()=>{throw Error('not supported')}})
  api.mockRejectedValueOnce(Error('offline')).mockResolvedValue(snapshot)
  const c=setup()
  await flushPromises()
  expect(c.syncFailed.value).toBe(true)
  await c.start()
  const calls=api.mock.calls.map(([p,i])=>[p,JSON.parse(String(i?.body))] as const)
  expect(calls.map(([p])=>p.split('/').pop())).toEqual(['open','open','checkpoint'])
  expect(calls[0][1].visit).toMatch(/^[a-f0-9-]{36}$/)
  expect(new Set(calls.map(([,b])=>b.visit)).size).toBe(1)
  expect(c.view.value?.ref).toBe('ref')
})

test.each(['immediate','delayed'])('P1-07 restores the same first unread when returned %s',async mode=>{
  vi.useFakeTimers()
  localStorage.removeItem('pt-reading:'+JSON.stringify(['u','d','s','7']))
  api.mockImplementation(async path=>path.endsWith('/open') && mode==='delayed'?
    {...snapshot,read:'20',scanning:true,messages:[]} : {...snapshot,read:'20'})
  const c=setup()
  const row=document.createElement('div')
  row.dataset.readingKey='first'
  row.getBoundingClientRect=()=>new DOMRect(0,400,320,20)
  wrapper.element.getBoundingClientRect=()=>new DOMRect(0,0,320,500)
  wrapper.element.appendChild(row)
  await flushPromises()
  await vi.advanceTimersByTimeAsync(1500)
  expect(c.first.value?.key).toBe('first')
  expect(wrapper.element.scrollTop).toBe(364)
  expect(api.mock.calls.some(([p])=>p.endsWith('/read-progress'))).toBe(false)
})

test('P1-07 does not replace an explicit evidence view when an unread scan finishes',async()=>{
  vi.useFakeTimers()
  localStorage.removeItem('pt-reading:'+JSON.stringify(['u','d','s','7']))
  let normal=true
  api.mockImplementation(async path=>path.endsWith('/open')?
    {...snapshot,read:'20',scanning:true,messages:[]}:{...snapshot,read:'20'})
  const c=setup(()=>normal)
  const row=document.createElement('div')
  row.dataset.readingKey='first'
  row.getBoundingClientRect=()=>new DOMRect(0,400,320,20)
  wrapper.element.getBoundingClientRect=()=>new DOMRect(0,0,320,500)
  wrapper.element.appendChild(row)
  await flushPromises()
  normal=false
  await vi.advanceTimersByTimeAsync(1500)
  expect(c.first.value?.key).toBe('first')
  expect(wrapper.element.scrollTop).toBe(0)
  normal=true
  await c.status()
  expect(wrapper.element.scrollTop).toBe(0)
})

test('P2-02 repeats catchup only when the cursor or offered range is different',async()=>{
  let cursor=60, latest='70'
  const catchUp=vi.fn(()=>true)
  api.mockImplementation(async()=>({...snapshot,latest}))
  const c=setup(()=>true,()=>cursor,catchUp)
  await flushPromises()
  await c.status()
  await c.status()
  expect(catchUp).toHaveBeenCalledTimes(1)
  cursor=61
  await c.status()
  expect(catchUp).toHaveBeenCalledTimes(2)
  latest='71'
  await c.status()
  expect(catchUp).toHaveBeenCalledTimes(3)
})

test('restores message after cached pixels and late layout, releases on user intent',async()=>{
  const storage='pt-reading:'+JSON.stringify(['u','d','s','7'])
  localStorage.setItem(storage,JSON.stringify({key:'target',offset:42,following:false}))
  try{
    api.mockResolvedValue(snapshot)
    const c=setup()
    const parent=wrapper.element
    const row=document.createElement('div')
    row.dataset.readingKey='target'
    let y=420
    row.getBoundingClientRect=()=>new DOMRect(0,y-parent.scrollTop,320,80)
    parent.appendChild(row)
    await flushPromises()
    expect(parent.scrollTop).toBe(378)
    parent.scrollTop=425
    y+=155
    parent.prepend(document.createElement('section'))
    await new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))
    expect(parent.scrollTop).toBe(533)
    c.gesture({isTrusted:true} as Event)
    parent.scrollTop=11
    parent.prepend(document.createElement('section'))
    await new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))
    expect(parent.scrollTop).toBe(11)
  } finally {localStorage.removeItem(storage)}
})

test('P1-01 opening an authorized off-page anchor stops following live events',async()=>{
  const key='pt-reading:'+JSON.stringify(['u','d','s','7'])
  localStorage.setItem(key,JSON.stringify({key:'history',following:false,offset:36}))
  try{
    api.mockResolvedValue(snapshot)
    const following=ref(true),origin=vi.fn()
    setup(undefined,undefined,undefined,following,origin)
    await flushPromises()
    expect(origin).toHaveBeenCalledWith('native_event_id=history&row=7',36)
    expect(following.value).toBe(false)
    expect(api.mock.calls.some(([path])=>path.endsWith('/read-progress'))).toBe(false)
  }finally{localStorage.removeItem(key)}
})

test('a floating jump to latest wins over a pending initial landing without marking read',async()=>{
  vi.useFakeTimers()
  localStorage.removeItem('pt-reading:'+JSON.stringify(['u','d','s','7']))
  api.mockImplementation(async path=>path.endsWith('/open')?
    {...snapshot,read:'20',scanning:true,messages:[]} : {...snapshot,read:'20'})
  const session=setup()
  const row=document.createElement('div')
  row.dataset.readingKey='first'
  row.getBoundingClientRect=()=>new DOMRect(0,400,320,20)
  wrapper.element.getBoundingClientRect=()=>new DOMRect(0,0,320,500)
  wrapper.element.appendChild(row)
  await flushPromises()
  // The button is outside .chat-messages. It never bubbles through the reading surface.
  session.cancelLanding()
  wrapper.element.scrollTop=1800
  await vi.advanceTimersByTimeAsync(1500)
  expect(session.first.value?.key).toBe('first')
  expect(wrapper.element.scrollTop).toBe(1800)
  expect(api.mock.calls.some(([p])=>p.endsWith('/read-progress'))).toBe(false)
})

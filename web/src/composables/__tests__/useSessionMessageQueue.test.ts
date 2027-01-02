import { effectScope, nextTick, ref } from 'vue'
import { afterEach, expect, test, vi } from 'vitest'
import { useSessionMessageQueue } from '../useSessionMessageQueue'

function setup() {
  const scope = effectScope()
  const account = ref('a')
  const online = ref(true)
  const draft = ref('follow up')
  const send = vi.fn((_message: Record<string, unknown>) => true)
  const queue = scope.run(() => useSessionMessageQueue(ref('s'), account, ref(true), online, draft, send))!
  const last = () => send.mock.calls.at(-1)![0]
  const receive = (msg: object) => queue.receive({session_id:'s', ...msg})
  const snapshot = (version: number, request_id?: unknown) => receive({request_id, version, items:[]})
  return { scope, queue, account, online, draft, send, last, receive, snapshot }
}

afterEach(() => vi.useRealTimers())

test('a failed refresh requires a current snapshot and ignores replies from the previous account', async () => {
  const { scope, queue, account, last, receive, snapshot } = setup()
  try {
    const prior = last().request_id
    account.value = 'b'
    await nextTick()
    snapshot(42, prior)
    expect(queue.ready.value).toBe(false)
    snapshot(7, last().request_id)
    queue.refresh()
    receive({request_id:last().request_id, error:'queue_result_unknown'})
    queue.refresh()
    const retry = last().request_id
    receive({request_id:retry, version:8})
    snapshot(6, retry)
    expect(queue.error.value).toBe('session.queue.read_failed')
    snapshot(7, retry)
    expect(queue.error.value).toBe('')
    queue.refresh()
    const lost = last().request_id
    snapshot(8)
    receive({request_id:lost, error:'queue_unavailable'})
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})

test('an unknown submission queries the original ID and never clears a newer draft on a read or broadcast', async () => {
  vi.useFakeTimers()
  const { scope, queue, draft, last, receive, snapshot } = setup()
  try {
    snapshot(1, last().request_id)
    queue.refresh()
    const read = last().request_id
    queue.submit('enqueue', {content:draft.value})
    const submission = last()
    receive({request_id:submission.request_id, error:'queue_result_unknown'})
    snapshot(2, read)
    snapshot(2)
    expect(queue.error.value).toBe('session.queue.checking')
    expect(draft.value).toBe('follow up')
    draft.value = 'new draft'
    await vi.advanceTimersByTimeAsync(5000)
    expect(last()).toMatchObject({action:'read',lookup_item_id:submission.item_id})
    snapshot(2, submission.request_id)
    expect(queue.error.value).toBe('')
    expect(queue.pending.value).toBeUndefined()
    expect(draft.value).toBe('new draft')
  } finally { scope.stop() }
})

test('rejected submissions, edit errors and transport failures are distinct and can be refreshed', () => {
  const { scope, queue, draft, last, receive, snapshot, send } = setup()
  try {
    receive({request_id:last().request_id,queue_lookup_v1:true,version:1,items:[]})
    queue.submit('steer', {content:draft.value})
    receive({request_id:last().request_id, error:'queue_limit'})
    snapshot(2)
    expect(queue.error.value).toBe('session.queue.submit_failed')
    expect(draft.value).toBe('follow up')
    queue.refresh()
    snapshot(2, last().request_id)
    expect(queue.error.value).toBe('')
    queue.submit('cancel', {item_id:'old'})
    receive({request_id:last().request_id, error:'already_started'})
    expect(queue.error.value).toBe('session.queue.failed')
    send.mockReturnValueOnce(false)
    queue.refresh()
    expect(queue.error.value).toBe('session.queue.read_failed')
    snapshot(3)
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})

test('a reconnect reads back an interrupted edit without repeating it', async () => {
  const { scope, queue, online, last, send, snapshot } = setup()
  try {
    snapshot(1)
    queue.submit('cancel', {item_id:'old'})
    online.value = false
    await nextTick()
    online.value = true
    await nextTick()
    expect(last().action).toBe('read')
    snapshot(2, last().request_id)
    expect(send.mock.calls.map(([msg]) => msg.action)).toEqual(['read','cancel','read'])
    expect(queue.ready.value).toBe(true)
    expect(queue.error.value).toBe('')
  } finally { scope.stop() }
})

test('C01–C04 cold lookup keeps command, item and dispatch distinct and never replays content',async()=>{
  const scope=effectScope(), sent:Record<string,unknown>[]=[]
  const pending=ref([{kind:'steer' as const,item:'i',request:'command',turn:'t1',text:'private',version:'v'}])
  const settle=vi.fn(),dispatch=vi.fn()
  const queue=scope.run(()=>useSessionMessageQueue(ref('s'),ref('host'),ref(true),ref(true),ref(''),m=>{
    sent.push(m)
    return true
  },{pending,settle,dispatch,host:()=> 'h',target:()=> 't1'}))!
  try {
    for (const lookup of [undefined,{item_id:'other',status:'seen'},{item_id:'i',status:'unknown'}]) {
      queue.receive({session_id:'s',request_id:sent.at(-1)!.request_id,version:4,items:[],lookup})
      expect(settle).not.toHaveBeenCalled()
      expect(queue.canResume.value).toBe(false)
      queue.refresh()
    }
    queue.receive({session_id:'s',request_id:sent.at(-1)!.request_id,version:5,items:[],
      lookup:{item_id:'i',status:'seen',request_id:'dispatch'}})
    expect(settle).toHaveBeenCalledWith('command','accepted')
    expect(dispatch).toHaveBeenCalledWith('dispatch')
    expect(sent.every(m=>m.action==='read' && m.lookup_item_id==='i' && !m.content)).toBe(true)
  } finally {scope.stop()}
})

test('C05/F05 pending execution cannot resume even if an edit is attempted programmatically',()=>{
  const {scope,queue,receive,send}=setup()
  try {
    receive({items:[{id:'i',state:'unknown'}],version:5,blocked:'execution_unresolved'})
    expect(queue.submit('resume')).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
  } finally {scope.stop()}
})

test('C02 only a correlated read in this connection permits exact steering, legacy Relay remains enqueue-only', async()=>{
  const {scope,online,queue,receive,last,send}=setup()
  try {
    const first=last().request_id
    const state={items:[],version:5,queue_lookup_v1:true}
    receive(state)
    receive({...state,request_id:'other'})
    expect(queue.canSteer.value).toBe(false)
    receive({...state,request_id:first})
    expect(queue.canSteer.value).toBe(true)
    online.value=false
    expect(queue.canSteer.value).toBe(false)
    await nextTick()
    online.value=true
    await nextTick()
    receive({...state,request_id:first})
    receive({items:[],version:6,request_id:last().request_id})
    expect(queue.submit('steer',{content:'do not steer'})).toBe(false)
    expect(send.mock.calls.some(([m])=>m.action==='steer')).toBe(false)
    expect(queue.submit('enqueue',{content:'next'})).toBe(true)
  } finally {scope.stop()}
})

test('C02 same-tick control loss discards old read and issues one new query even if readiness ends true',async()=>{
  const {scope,online,queue,receive,last,send}=setup()
  try {
    const old=last().request_id
    online.value=false
    online.value=true
    await nextTick()
    expect(send).toHaveBeenCalledTimes(2)
    const current=last().request_id
    expect(current).not.toBe(old)
    const state={items:[],version:155,queue_lookup_v1:true}
    receive(state)
    receive({...state,request_id:old})
    expect(queue.canSteer.value).toBe(false)
    receive({...state,request_id:current})
    expect(queue.canSteer.value).toBe(true)
  } finally {scope.stop()}
})

test('a stop receipt prevents older queue snapshots from re-enabling mutations', async () => {
  const { scope, queue, account, last, receive, snapshot } = setup()
  try {
    snapshot(5, last().request_id)
    expect(queue.ready.value).toBe(true)
    expect(queue.observeStopVersion(7)).toBe(true)
    queue.refresh()
    const read = last().request_id
    snapshot(6)
    expect(queue.ready.value).toBe(false)
    expect(queue.submit('resume')).toBe(false)
    expect(queue.version.value).toBe(5)
    receive({request_id:read, version:7, blocked:'stopped', items:[
      {id:'a',content:'first',state:'pending'}, {id:'b',content:'second',state:'pending'},
    ]})
    expect(queue.blocked.value).toBe('stopped')
    expect(queue.visible.value).toHaveLength(2)
    expect(queue.canResume.value).toBe(true)
    snapshot(8)
    expect(queue.observeStopVersion(7)).toBe(false)
    expect(queue.blocked.value).toBe('')
    account.value = 'next'
    await nextTick()
    snapshot(1, last().request_id)
    expect(queue.ready.value).toBe(true)
  } finally { scope.stop() }
})

test('P1-10 recovery requires a correlated queue read on this connection',async()=>{
  const {scope,queue,online,last,receive}=setup()
  try {
    await nextTick()
    const request=last().request_id
    receive({version:1,items:[]})
    expect(queue.recoveryVerified?.value).toBe(false)
    receive({version:1,items:[],request_id:request,queue_lookup_v1:true})
    expect(queue.recoveryVerified?.value).toBe(true)
    receive({version:2,items:[],blocked:'execution_unresolved'})
    expect(queue.recoveryVerified?.value).toBe(false)
    online.value=false
    online.value=true
    await nextTick()
    receive({version:3,items:[],request_id:request,queue_lookup_v1:true})
    expect(queue.recoveryVerified?.value).toBe(false)
  } finally {scope.stop()}
})

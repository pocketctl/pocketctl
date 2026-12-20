import { createHash } from 'node:crypto'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const api = vi.hoisted(() => ({
  appendTeamMessage: vi.fn(), findTeamMessage: vi.fn(), controlTeamRun: vi.fn(), createTeamRun: vi.fn(), getTeamCapabilities: vi.fn(),
  getTeamContext: vi.fn(), getTeamSession: vi.fn(), getTeamTask: vi.fn(), listTeamEvents: vi.fn(),
  markTeamRead: vi.fn(), listTeamCalls: vi.fn(), listTeamRuns: vi.fn(), setTeamSessionAgentBinding: vi.fn(), supplementTeamRun: vi.fn(),
}))
const outboxFixture=vi.hoisted(()=>({data:new Map<string,any>()}))
const ws = vi.hoisted(() => ({ subscribe: vi.fn(), unsubscribe: vi.fn(), handlers: new Map<string, (message: any) => void>() }))

vi.mock('../../services/teamClient', async () => ({ ...await vi.importActual<any>('../../services/teamClient'), ...api }))
vi.mock('../useAuth',()=>({useAuth:()=>({user:{value:{id:7}}})}))
vi.mock('../../services/teamOutbox',async()=>{const actual=await vi.importActual<any>('../../services/teamOutbox');const data=outboxFixture.data;return {...actual,teamOutbox:{list:async(scope:string)=>[...data.values()].filter((p:any)=>p.scope===scope),put:async(p:any)=>{data.set(p.key,JSON.parse(JSON.stringify(p)))},remove:async(k:string)=>{data.delete(k)},blockScope:async(scope:string)=>{for(const row of data.values())if(row.scope===scope&&row.state==='queued')row.state='failed'}}}})
vi.mock('../useWebSocket', () => ({
  useWebSocket: () => ({
    connect: vi.fn(), connected: { value: true }, subscribeTeamSession: ws.subscribe, unsubscribeTeamSession: ws.unsubscribe,
    onEvent: (type: string, handler: (message: any) => void) => { ws.handlers.set(type, handler); return () => ws.handlers.delete(type) },
  }),
}))

import { useTeamSession } from '../useTeamSession'
import { clearTeamDrafts } from '../useTeamDraft'
import { getRelayOrigin } from '../useEnv'
import { TeamApiError } from '../../services/teamClient'
import { teamOutbox } from '../../services/teamOutbox'

function session(id: string) {
  return {
    id, team_id: 'ctm_1', creator_user_id: 7, task_id: null, title: id, state: 'active', revision: 1,
    latest_event_seq: 0, current_context_version: 1, participants: [], agent_bindings: [], created_at: '', updated_at: '',
  }
}

function run(id: string, sessionID: string, revision: number, state: 'running' | 'completed' = 'running') {
  return {
    id, team_session_id: sessionID, initiator_user_id: 7, coordinator_offer_id: 'offer-1', context_version: 1,
    state, stop_requested: false, budget: { max_calls: 12, max_concurrent_calls: 2, max_duration_seconds: 1800 },
    calls_used: revision, next_step: revision + 1, processed_call_step: revision - 1, revision,
    waiting_question: null, terminal_reason: state === 'completed' ? 'coordinator_completed' : null,
    started_at: '', deadline_at: '2099-01-01T00:00:00Z', finished_at: state === 'completed' ? '' : null,
    created_at: '', updated_at: '',
  }
}

describe('useTeamSession run recovery', () => {
  const roomID = 'css_1'
  const member = () => ({ ...session(roomID), latest_event_seq: 5000, current_user_role: 'owner',
    participants: [{ id: 'm1', user_id: 7, state: 'active', revision: 1 }] })
  const event = (seq: number) => ({
    id: 'e' + seq, team_session_id: roomID, event_seq: seq, kind: 'member_message', target_mode: 'discussion',
    content: 'message ' + seq, history_token: String(seq).padStart(32, '0'),
  })
  const page = (after: number, count: number, high = 5000, floor = 0) => {
    const through = Math.min(after + count, high)
    return {
      events: Array.from({ length: through - after }, (_, i) => event(after + i + 1)),
      next_cursor: through < high ? through : null, completed_through: through,
      shared_high_water: high, retained_after_seq: floor, reset_required: false,
    }
  }
  function mountBackfill() {
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref(roomID)); return () => h('div') } }))
    return { state, wrapper }
  }

  test('subscribes and sends at the verified tail, then reconciles WS, HTTP and a higher subscription watermark without skipping gaps', async () => {
    api.getTeamSession.mockResolvedValue(member())
    api.getTeamCapabilities.mockResolvedValue({ reads_enabled: true, collaboration: true, writes_enabled: true })
    api.listTeamRuns.mockResolvedValue([])
    let release!: () => void
    const prefix = new Promise<void>(resolve => { release = resolve })
    let receipt!: (result: unknown) => void
    api.appendTeamMessage.mockImplementation(() => new Promise(resolve => { receipt = resolve }))
    api.listTeamEvents.mockImplementation(async (_room, after, limit) => {
      if (after === 0) await prefix
      return page(after, limit, after >= 5000 ? 5002 : 5000)
    })
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(api.listTeamEvents.mock.calls).toEqual([[roomID, 4960, 40], [roomID, 0, 100]])
      expect(state.events.value).toHaveLength(40)
      expect(state.loading.value).toBe(true)
      expect(state.canSend.value).toBe(true)
      expect(ws.subscribe.mock.calls).toEqual([[roomID]])
      state.draft.value = 'early message'
      expect(await state.sendMessage({ targetMode: 'discussion' })).toBe(true)
      await flushPromises()
      expect(state.pendingMessages.value[0].state).toBe('sending')
      const own = { ...event(5001), request_id: state.pendingMessages.value[0].request_id, author_user_id: 7 }
      const deliver = ws.handlers.get('team_collaboration_event')!
      deliver({ team_session_id: roomID, event: own })
      deliver({ team_session_id: roomID, event: event(4999) })
      receipt({ event: own })
      ws.handlers.get('team_collaboration_subscription')!({ team_session_id: roomID, subscribed: true, shared_high_water: 5002 })
      await flushPromises()
      expect(state.events.value).toHaveLength(41)
      expect(state.pendingMessages.value).toEqual([])
      expect(outboxFixture.data.size).toBe(0)
      expect(state.contiguousEventSeq.value).toBe(0)
      await state.markRead()
      expect(api.markTeamRead).not.toHaveBeenCalled()
      release()
      await flushPromises()
      expect(state.events.value.map(row => row.event_seq)).toEqual(Array.from({ length: 5002 }, (_, i) => i + 1))
      expect(api.listTeamEvents).toHaveBeenLastCalledWith(roomID, 5001, 100)
      expect(api.listTeamEvents).toHaveBeenCalledTimes(52)
      expect(state.contiguousEventSeq.value).toBe(5002)
      expect(state.loading.value).toBe(false)
      expect(api.appendTeamMessage).toHaveBeenCalledTimes(1)
      expect(ws.subscribe).toHaveBeenCalledTimes(1)
      await state.markRead()
      expect(api.markTeamRead).toHaveBeenCalledWith(roomID, 5002)
    } finally { wrapper.unmount() }
  })

  test.each(['foreign room', 'expired rows', 'missing floor', 'reset', 'inactive member'])('rejects early delivery for %s', async mismatch => {
    const snapshot = member()
    if (mismatch === 'inactive member') snapshot.participants[0].state = 'removed'
    api.getTeamSession.mockResolvedValue(snapshot)
    api.listTeamRuns.mockResolvedValue([])
    const tail = page(4960, 40)
    if (mismatch === 'foreign room') tail.events[0].team_session_id = 'other'
    if (mismatch === 'expired rows') tail.retained_after_seq = 4980
    if (mismatch === 'missing floor') Reflect.deleteProperty(tail, 'retained_after_seq')
    if (mismatch === 'reset') tail.reset_required = true
    api.listTeamEvents.mockResolvedValueOnce(tail).mockImplementation(() => new Promise(() => {}))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(ws.subscribe).not.toHaveBeenCalled()
      expect(state.canSend.value).toBe(false)
      expect(state.contiguousEventSeq.value).toBe(0)
      expect(state.events.value).toEqual([])
    } finally { wrapper.unmount() }
  })

  test.each(['viewer', 'paused', 'writes disabled'])('keeps %s outbox read-only while catching up', async mode => {
    const snapshot = member()
    if (mode === 'viewer') snapshot.current_user_role = 'viewer'
    if (mode === 'paused') snapshot.state = 'paused'
    api.getTeamSession.mockResolvedValue(snapshot)
    api.getTeamCapabilities.mockResolvedValue({ collaboration: true, writes_enabled: mode !== 'writes disabled' })
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamEvents.mockResolvedValueOnce(page(4960, 40)).mockImplementation(() => new Promise(() => {}))
    const scope = JSON.stringify([getRelayOrigin(), 7, 'ctm_1', roomID])
    outboxFixture.data.set('queued', { key: 'queued', scope, request_id: 'saved', session_id: roomID, state: 'queued' })
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(state.pendingMessages.value[0].request_id).toBe('saved')
      expect(state.canSend.value).toBe(false)
      expect(api.appendTeamMessage).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  test('respects the tail retention floor, ignores expired replays and clears the room on a revocation during backfill', async () => {
    api.getTeamSession.mockResolvedValue(member())
    api.listTeamRuns.mockResolvedValue([])
    let release!: (body: unknown) => void
    api.listTeamEvents.mockResolvedValueOnce(page(4960, 40, 5000, 4500)).mockImplementation(() => new Promise(resolve => { release = resolve }))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(api.listTeamEvents).toHaveBeenLastCalledWith(roomID, 4500, 100)
      expect(state.contiguousEventSeq.value).toBe(4500)
      const deliver = ws.handlers.get('team_collaboration_event')!
      deliver({ team_session_id: roomID, event: event(4499) })
      expect(state.events.value[0].event_seq).toBe(4961)
      expect(state.canSend.value).toBe(true)
      ws.handlers.get('team_collaboration_access_revoked')!({ team_session_id: roomID })
      release(page(4500, 100, 5000, 4500))
      deliver({ team_session_id: roomID, event: event(5001) })
      await flushPromises()
      expect(state.canSend.value).toBe(false)
      expect(state.session.value).toBeNull()
      expect(state.events.value).toEqual([])
      expect(state.contiguousEventSeq.value).toBe(0)
      expect(ws.unsubscribe).toHaveBeenCalledWith(roomID)
    } finally { wrapper.unmount() }
  })

  test('an explicit membership removal during a metadata reload blocks the active tail and late prefix', async () => {
    api.getTeamSession.mockResolvedValue(member())
    api.getTeamCapabilities.mockResolvedValue({ reads_enabled: true, collaboration: true, writes_enabled: true })
    api.listTeamRuns.mockResolvedValue([])
    let finish!: (value: unknown) => void
    api.listTeamEvents.mockResolvedValueOnce(page(4960, 40)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(state.canSend.value).toBe(true)
      expect(state.events.value).toHaveLength(40)
      const removed = member()
      removed.participants[0].state = 'removed'
      api.getTeamSession.mockResolvedValueOnce({ ...removed, revision: 2 })
      await state.reloadSession()
      expect(state.canSend.value).toBe(false)
      expect(state.events.value).toEqual([])
      expect(ws.unsubscribe).toHaveBeenCalledWith(roomID)
      finish(page(0, 100))
      await flushPromises()
      expect(state.events.value).toEqual([])
      expect(state.contiguousEventSeq.value).toBe(0)
      expect(api.listTeamEvents).toHaveBeenCalledTimes(2)
    } finally { wrapper.unmount() }
  })

  test('an agent binding response started at the tail cannot restore the session after revocation', async () => {
    api.getTeamSession.mockResolvedValue(member())
    api.getTeamCapabilities.mockResolvedValue({ reads_enabled: true, collaboration: true, writes_enabled: true })
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamEvents.mockResolvedValueOnce(page(4960, 40)).mockImplementationOnce(() => new Promise(() => {}))
    let finish!: (value: unknown) => void
    api.setTeamSessionAgentBinding.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      const update = state.withdrawAgent('offer')
      ws.handlers.get('team_collaboration_access_revoked')!({ team_session_id: roomID })
      finish({ ...member(), revision: 2 })
      expect(await update).toBe(false)
      expect(state.session.value).toBeNull()
      expect(state.events.value).toEqual([])
      expect(state.canSend.value).toBe(false)
    } finally { wrapper.unmount() }
  })

  test('a late IndexedDB snapshot cannot resend a request already acknowledged by the verified tail', async () => {
    const scope = JSON.stringify([getRelayOrigin(), 7, 'ctm_1', roomID])
    const queued = { key: 'seen', scope, request_id: 'known', session_id: roomID, author_user_id: 7, state: 'queued' }
    outboxFixture.data.set(queued.key, queued)
    let finish!: (rows: any[]) => void
    const list = vi.spyOn(teamOutbox, 'list').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const tail = page(4960, 40)
    Object.assign(tail.events[0], { author_user_id: 7, request_id: queued.request_id })
    api.getTeamSession.mockResolvedValue(member())
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamEvents.mockResolvedValueOnce(tail).mockImplementation(() => new Promise(() => {}))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(ws.subscribe).toHaveBeenCalledWith(roomID)
      expect(state.canSend.value).toBe(false)
      finish([queued])
      await flushPromises()
      expect(state.canSend.value).toBe(true)
      expect(state.pendingMessages.value).toEqual([])
      expect(outboxFixture.data.size).toBe(0)
      expect(api.appendTeamMessage).not.toHaveBeenCalled()
    } finally { list.mockRestore(); wrapper.unmount() }
  })

  test('a retention reset during catch-up preserves later live events exactly once and never restores expired content', async () => {
    api.getTeamSession.mockResolvedValue(member())
    api.listTeamRuns.mockResolvedValue([])
    let release!: (value: unknown) => void
    api.listTeamEvents.mockResolvedValueOnce(page(4960, 40))
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce(page(4950, 100, 5001, 4850))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      const deliver = ws.handlers.get('team_collaboration_event')!
      deliver({ team_session_id: roomID, event: event(5001) })
      release({ ...page(4850, 100, 5000, 4850), reset_required: true })
      await flushPromises()
      deliver({ team_session_id: roomID, event: event(4850) })
      expect(state.contiguousEventSeq.value).toBe(5001)
      expect(state.events.value.map(row => row.event_seq)).toEqual(Array.from({ length: 151 }, (_, i) => 4851 + i))
      expect(ws.subscribe).toHaveBeenCalledTimes(1)
    } finally { wrapper.unmount() }
  })

  test('reads discussion while Context is stalled and resumes a previously authorized room at the shared cursor', async () => {
    const room=ref('css_1')
    let finishContext!: (value:any)=>void
    api.getTeamContext.mockImplementationOnce(()=>new Promise(resolve=>{finishContext=resolve}))
    api.listTeamRuns.mockResolvedValue([])
    api.getTeamSession.mockImplementation(async(id:string)=>({...session(id), latest_event_seq:3,
      current_user_role:'owner',participants:[{id:'member-'+id,user_id:7,state:'active',revision:1}]}))
    const event=(id:string,seq:number)=>({id:id+'-'+seq,team_session_id:id,event_seq:seq,kind:'member_message',content:'entry '+seq,history_token:String(seq).padStart(32,'0')})
    api.listTeamEvents.mockImplementation(async(id:string,after:number)=>({events:after===0?[event(id,1),event(id,2),event(id,3)]:[],
      next_cursor:null,shared_high_water:3,completed_through:3,reset_required:false,retained_after_seq:0}))
    let state!:ReturnType<typeof useTeamSession>
    const wrapper=mount(defineComponent({setup(){state=useTeamSession(ref('ctm_1'),room);return()=>h('div')}}))
    await flushPromises()
    expect(state.events.value.map(e=>e.event_seq)).toEqual([1,2,3])
    finishContext(null)
    await flushPromises()
    room.value='css_2';await flushPromises()
    let confirm!: (value:any)=>void
    api.listTeamEvents.mockImplementationOnce(()=>new Promise(resolve=>{confirm=resolve}))
    room.value='css_1';await flushPromises()
    expect(api.listTeamEvents).toHaveBeenLastCalledWith('css_1',3,100,0)
    expect(state.events.value).toEqual([])
    confirm({window_version:createHash('sha256').update([2,3].map(n=>String(n).padStart(32,'0')).join('')).digest('hex'),events:[event('css_1',4)],next_cursor:null,shared_high_water:4,completed_through:4,retained_after_seq:1,reset_required:false})
    await flushPromises()
    await vi.waitFor(() => expect(state.events.value.map(e=>e.event_seq)).toEqual([2,3,4]))
    ws.handlers.get('team_collaboration_access_revoked')?.({team_session_id:'css_1'})
    expect(state.events.value).toEqual([])
    wrapper.unmount()
  })

  test('publishes the newest group discussion while the prefix is pending and discards it on navigation', async () => {
    const room = ref('css_1')
    api.getTeamSession.mockImplementation(async (id: string) => ({...session(id), latest_event_seq: id === 'css_1' ? 240 : 1}))
    api.listTeamRuns.mockResolvedValue([])
    const row = (id: string, seq: number) => ({id:id + '-' + seq, team_session_id:id, event_seq:seq, content:'body '+seq, kind:'member_message'})
    const page = (id: string, seq: number) => ({events:[row(id, seq)],next_cursor:null,shared_high_water:seq,completed_through:seq,retained_after_seq:0,reset_required:false})
    let finish!: (value:unknown) => void
    api.listTeamEvents.mockImplementation((id: string, after: number) => {
      if (id === 'css_1' && after === 0) return new Promise(resolve => { finish = resolve })
      return Promise.resolve(page(id,id === 'css_1' ? 240 : 1))
    })
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state=useTeamSession(ref('ctm_1'),room); return ()=>h('div') } }))
    try {
      await flushPromises()
      expect(api.listTeamEvents).toHaveBeenCalledWith('css_1',200,40)
      expect(state.events.value.map(e=>e.event_seq)).toEqual([240])
      expect(state.contiguousEventSeq.value).toBe(0)
      room.value = 'css_2'
      await flushPromises()
      finish(page('css_1',239))
      await flushPromises()
      expect(state.events.value.map(e=>e.id)).toEqual(['css_2-1'])
      expect(state.contiguousEventSeq.value).toBe(1)
    } finally { wrapper.unmount() }
  })

  test('restores live group delivery after an initial history failure and reconnect', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamEvents.mockRejectedValueOnce(new TeamApiError(503, {error:{message:'temporary history failure'}}))
    api.listTeamEvents.mockResolvedValue({events:[],next_cursor:null})
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({setup(){state=useTeamSession(ref('ctm_1'),ref('css_1'));return()=>h('div')}}))
    try {
      await flushPromises()
      expect(state.error.value).toContain('temporary history failure')
      ws.handlers.get('connection_restored')?.({})
      await flushPromises()
      ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',event:{id:'returned-live',event_seq:1,kind:'member_message',content:'arrived'}})
      expect(state.events.value.map(event=>event.id)).toEqual(['returned-live'])
    } finally { wrapper.unmount() }
  })

  test('still loads authorized history when local storage is unavailable, without falsely acknowledging a send', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamEvents.mockResolvedValue({ events: [{ id: 'history', event_seq: 1, kind: 'member_message', content: 'stored on server' }], next_cursor: null })
    const list = vi.spyOn(teamOutbox, 'list').mockRejectedValue(new Error('storage unavailable'))
    const put = vi.spyOn(teamOutbox, 'put').mockRejectedValue(new Error('storage unavailable'))
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    try {
      await flushPromises()
      expect(state.session.value?.id).toBe('css_1')
      expect(state.events.value.map(event => event.id)).toEqual(['history'])
      state.draft.value = 'keep this draft'
      expect(await state.sendMessage({ targetMode: 'discussion' })).toBe(false)
      expect(state.draft.value).toBe('keep this draft')
      expect(state.error.value).toBe('storage unavailable')
      expect(api.appendTeamMessage).not.toHaveBeenCalled()
    } finally { wrapper.unmount(); list.mockRestore(); put.mockRestore() }
  })
  test('restores a persisted outbox before a failed initial network load, then authorizes before sending online', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const scope = JSON.stringify([getRelayOrigin(), 7, 'ctm_1', 'css_1'])
    outboxFixture.data.set('queued', { key: 'queued', scope, request_id: 'stable-offline', session_id: 'css_1', author_user_id: 7, content: 'queued before reload', target_mode: 'discussion', target_offer_ids: [], reference_event_id: null, created_at: '2026-10-17T00:00:00Z', state: 'queued' })
    api.getTeamSession.mockRejectedValue(new TeamApiError(0, { error: { message: 'offline', retryable: true } }))
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    await flushPromises()
    expect(state.pendingMessages.value.map(row => row.request_id)).toEqual(['stable-offline'])
    expect(state.session.value).toBeNull()
    expect(api.appendTeamMessage).not.toHaveBeenCalled()
    api.getTeamSession.mockImplementation(async (id: string) => session(id))
    api.appendTeamMessage.mockResolvedValue({ event: { id: 'confirmed', event_seq: 1, kind: 'member_message', request_id: 'stable-offline', author_user_id: 7 }, call_ids: [] })
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(state.session.value?.id).toBe('css_1')
    expect(api.appendTeamMessage).toHaveBeenCalledTimes(1)
    expect(api.appendTeamMessage).toHaveBeenCalledWith('css_1', expect.objectContaining({ requestID: 'stable-offline' }))
    expect(state.pendingMessages.value).toHaveLength(0)
    wrapper.unmount()
  })
  test('retains authorized history when a rolled-back Relay refuses subscriptions', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper=mount(defineComponent({setup(){state=useTeamSession(ref('ctm_1'),ref('css_1'));return()=>h('div')}}))
    await flushPromises()
    api.getTeamCapabilities.mockResolvedValue({collaboration:false,writes_enabled:false,reads_enabled:true})
    ws.handlers.get('team_collaboration_subscription_error')?.({team_session_id:'css_1',error:'not_found'})
    await flushPromises()
    expect(state.session.value?.id).toBe('css_1')
    expect(state.canSend.value).toBe(false)
    wrapper.unmount()
  })
  beforeEach(() => {
    vi.useFakeTimers()
    clearTeamDrafts()
    ws.handlers.clear()
    outboxFixture.data.clear()
    api.getTeamCapabilities.mockResolvedValue({ schema_version: 1, contract_version: 'team-collaboration.v1', collaboration: true, autorun: true, memory_bridge: false, writes_enabled: true })
    api.getTeamContext.mockImplementation(async (sessionID: string, version?: number) => ({
      id: `ctx-${sessionID}-${version ?? 1}`, team_session_id: sessionID, version: version ?? 1, revision: 1,
      goal: `goal-${sessionID}`, consensus: [], open_questions: [], references: [], content_hash: '', created_by_user_id: 7, created_at: '',
    }))
    api.getTeamSession.mockImplementation(async (id: string) => session(id))
    api.listTeamCalls.mockResolvedValue([])
    api.listTeamEvents.mockReset().mockResolvedValue({ events: [], next_cursor: null })
  })

  afterEach(() => {
    clearTeamDrafts()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  const offline = (message: string) => new TeamApiError(0, {
    error: { code: 'network_error', message, retryable: true },
  })

  test('an unchanged calls snapshot clears its own outage after reconnect, not a history failure', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      state.draft.value = 'keep this text'
      api.listTeamCalls.mockRejectedValueOnce(offline('calls offline'))
      await state.refreshCalls()
      expect(state.error.value).toBe('calls offline')
      api.listTeamEvents.mockRejectedValueOnce(offline('history offline'))
      ws.handlers.get('connection_restored')?.({})
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1500)
      expect(state.error.value).toBe('history offline')
      ws.handlers.get('team_collaboration_subscription')?.({ team_session_id: roomID, subscribed: true })
      await flushPromises()
      expect(state.error.value).toBe('')
      expect(state.draft.value).toBe('keep this text')
    } finally { wrapper.unmount() }
  })

  test('refreshes failed metadata on reconnect and never clears an operation error with a poll', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      api.getTeamSession.mockRejectedValueOnce(offline('metadata offline'))
      await vi.advanceTimersByTimeAsync(5000)
      expect(state.error.value).toBe('metadata offline')
      ws.handlers.get('connection_restored')?.({})
      await vi.advanceTimersByTimeAsync(0)
      expect(state.error.value).toBe('')
      api.appendTeamMessage.mockRejectedValueOnce(new TeamApiError(409, { error: { code: 'failed', message: 'send rejected' } }))
      state.draft.value = 'do not retry'
      await state.sendMessage({ targetMode: 'discussion' })
      await flushPromises()
      api.listTeamCalls.mockRejectedValueOnce(offline('another outage'))
      await state.refreshCalls()
      await vi.advanceTimersByTimeAsync(8000)
      expect(state.error.value).toBe('send rejected')
      expect(api.appendTeamMessage).toHaveBeenCalledTimes(1)
    } finally { wrapper.unmount() }
  })

  test('retrying a restored send clears its lookup failure and leaves other failed messages intact', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const scope = JSON.stringify([getRelayOrigin(), 7, 'ctm_1', roomID])
    const row = { scope, session_id: roomID, author_user_id: 7, target_mode: 'discussion', target_offer_ids: [] }
    outboxFixture.data.set('a', { ...row, key: 'a', request_id: 'a', content: 'first', state: 'sending' })
    outboxFixture.data.set('b', { ...row, key: 'b', request_id: 'b', content: 'second', state: 'failed', error: 'second rejected' })
    api.findTeamMessage.mockRejectedValueOnce(new TeamApiError(404, { error: { message: 'message not found' } }))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      expect(api.findTeamMessage).toHaveBeenCalledWith(roomID, 'a')
      expect(state.error.value).toBe('message not found')
      expect(api.appendTeamMessage).not.toHaveBeenCalled()
      for (const [request, seq] of [['a', 1], ['b', 2]] as const) {
        api.appendTeamMessage.mockResolvedValueOnce({ event: { ...event(seq), request_id: request, author_user_id: 7 } })
        await state.retryMessage(request)
        expect(api.appendTeamMessage).toHaveBeenLastCalledWith(roomID, expect.objectContaining({ requestID: request }))
        expect(state.error.value).toBe(request === 'a' ? 'second rejected' : '')
      }
      expect(api.appendTeamMessage).toHaveBeenCalledTimes(2)
      expect(state.pendingMessages.value).toEqual([])
      expect(outboxFixture.data.size).toBe(0)
      expect(state.events.value.map(e => e.request_id)).toEqual(['a', 'b'])
    } finally { wrapper.unmount() }
  })

  test('a matching socket receipt clears only the send error, even if a lookup fails later', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.appendTeamMessage.mockRejectedValueOnce(offline('send offline'))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      state.draft.value = 'pending'
      await state.sendMessage({ targetMode: 'discussion' })
      await flushPromises()
      const request = state.pendingMessages.value[0].request_id
      api.listTeamCalls.mockRejectedValueOnce(offline('calls offline'))
      await state.refreshCalls()
      let rejectLookup!: (reason: Error) => void
      api.findTeamMessage.mockImplementationOnce(() => new Promise((_, reject) => { rejectLookup = reject }))
      const lookup = state.reconcileMessage(request)
      await flushPromises()
      const deliver = ws.handlers.get('team_collaboration_event')!
      deliver({ team_session_id: roomID, event: { ...event(1), request_id: request, author_user_id: 9 } })
      expect(state.error.value).toBe('send offline')
      deliver({ team_session_id: roomID, event: { ...event(2), request_id: request, author_user_id: 7 } })
      expect(state.error.value).toBe('calls offline')
      rejectLookup(new TeamApiError(404, { error: { message: 'message not found' } }))
      await lookup
      expect(state.error.value).toBe('calls offline')
      expect(state.pendingMessages.value).toEqual([])
      expect(outboxFixture.data.size).toBe(0)
    } finally { wrapper.unmount() }
  })

  test('a confirmed lookup preserves a newer operation error and does not send again', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.appendTeamMessage.mockRejectedValueOnce(offline('lost receipt'))
    const { state, wrapper } = mountBackfill()
    try {
      await flushPromises()
      state.draft.value = 'already delivered'
      await state.sendMessage({ targetMode: 'discussion' })
      await flushPromises()
      const request = state.pendingMessages.value[0].request_id
      expect(state.error.value).toBe('lost receipt')
      state.error.value = 'copy failed'
      api.findTeamMessage.mockResolvedValueOnce({ event: { ...event(1), request_id: request, author_user_id: 7 } })
      expect(await state.reconcileMessage(request)).toBe(true)
      expect(api.appendTeamMessage).toHaveBeenCalledTimes(1)
      expect(state.error.value).toBe('copy failed')
      state.error.value = ''
      expect(state.error.value).toBe('')
    } finally { wrapper.unmount() }
  })

  test('restores text, routing and quote after reauthorization and clears them after durable enqueue', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const snapshot = { ...session(roomID), agent_bindings: [{ offer_id: 'o', state: 'active', availability: 'online' }] }
    api.getTeamSession.mockResolvedValue(snapshot)
    const mention = { kind: 'agent' as const, id: 'o', token: '@Code', start: 0 }
    const first = mountBackfill()
    await flushPromises()
    first.state.draft.value = '@Code still editing'
    first.state.mentions.value = [mention]
    first.state.referenceID.value = 'e1'
    first.wrapper.unmount()
    let allow!: () => void
    api.getTeamSession.mockImplementationOnce(() => new Promise(resolve => { allow = () => resolve(snapshot) }))
    const second = mountBackfill()
    await flushPromises()
    expect(second.state.draft.value).toBe('')
    allow()
    await flushPromises()
    expect(second.state.draft.value).toBe('@Code still editing')
    expect(second.state.mentions.value).toEqual([mention])
    expect(second.state.referenceID.value).toBe('e1')
    expect(api.appendTeamMessage).not.toHaveBeenCalled()
    api.appendTeamMessage.mockResolvedValueOnce({ event: event(1) })
    expect(await second.state.sendMessage({ targetMode: 'offers', targetOfferIDs: ['o'], referenceEventID: 'e1' })).toBe(true)
    await flushPromises()
    second.wrapper.unmount()
    const third = mountBackfill()
    await flushPromises()
    expect(third.state.draft.value).toBe('')
    expect(third.state.mentions.value).toEqual([])
    expect(third.state.referenceID.value).toBeNull()
    third.wrapper.unmount()
  })

  test('deletes a saved draft when the next visit is denied before the room loads', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const first = mountBackfill()
    await flushPromises()
    first.state.draft.value = 'former member'
    first.wrapper.unmount()
    api.getTeamSession.mockRejectedValueOnce(new TeamApiError(403, { error: { code: 'team_access_denied' } }))
    const denied = mountBackfill()
    await flushPromises()
    expect(denied.state.accessRevoked.value).toBe(true)
    expect(denied.state.draft.value).toBe('')
    denied.wrapper.unmount()
    const restored = mountBackfill()
    await flushPromises()
    expect(restored.state.draft.value).toBe('')
    restored.wrapper.unmount()
  })

  test('backs off stable subscribed snapshots and wakes on an event or a lost subscription', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({setup(){state=useTeamSession(ref('ctm_1'),ref('css_1')); return () => h('div')}}))
    try {
      await flushPromises()
      const subscription = ws.handlers.get('team_collaboration_subscription')!
      subscription({team_session_id:'css_1',subscribed:true})
      await vi.advanceTimersByTimeAsync(10_000)
      expect(state.idlePolling.value).toBe(true)
      api.getTeamSession.mockClear()
      api.listTeamCalls.mockClear()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.getTeamSession.mock.calls.length).toBe(4)
      expect(api.listTeamCalls.mock.calls.length).toBeLessThanOrEqual(4)
      ws.handlers.get('team_collaboration_event')!({team_session_id:'css_1',event:{
        id:'live',team_session_id:'css_1',event_seq:1,kind:'status',content:'waiting_owner',call_id:'call-1',
      }})
      await vi.advanceTimersByTimeAsync(1_500)
      expect(state.idlePolling.value).toBe(false)
      expect(api.listTeamCalls.mock.calls.length).toBeGreaterThanOrEqual(4)
      subscription({team_session_id:'css_1',subscribed:false})
      api.getTeamSession.mockClear()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(api.getTeamSession.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(state.idlePolling.value).toBe(false)
    } finally { wrapper.unmount() }
  })

  test('refreshes remote session state and Context without a discussion event', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    await flushPromises()
    api.getTeamSession.mockResolvedValue({ ...session('css_1'), revision: 2, state: 'archived', current_context_version: 2 })
    api.getTeamContext.mockResolvedValue({ version: 2, goal: 'Updated goal' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.session.value?.state).toBe('archived')
    expect(state.context.value?.version).toBe(2)
    expect(state.canSend.value).toBe(false)
    wrapper.unmount()
  })

  test('discards metadata responses after navigation and revocation', async () => {
    api.listTeamRuns.mockResolvedValue([])
    const sessionID = ref('css_1')
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), sessionID); return () => h('div') } }))
    await flushPromises()
    let resolveOld!: (value: any) => void
    api.getTeamSession.mockImplementation((id: string) => id === 'css_1' ? new Promise(resolve => { resolveOld = resolve }) : Promise.resolve(session(id)))
    await vi.advanceTimersByTimeAsync(5000)
    sessionID.value = 'css_2'
    await flushPromises()
    resolveOld({ ...session('css_1'), state: 'archived' })
    await flushPromises()
    expect(state.session.value?.id).toBe('css_2')
    let resolveRevoked!: (value: any) => void
    api.getTeamSession.mockImplementation(() => new Promise(resolve => { resolveRevoked = resolve }))
    await vi.advanceTimersByTimeAsync(5000)
    ws.handlers.get('team_collaboration_access_revoked')?.({ team_session_id: 'css_2' })
    resolveRevoked(session('css_2')); await flushPromises()
    expect(state.session.value).toBeNull()
    const requests = api.getTeamSession.mock.calls.length
    await vi.advanceTimersByTimeAsync(10000)
    expect(api.getTeamSession).toHaveBeenCalledTimes(requests)
    wrapper.unmount()
  })

  test('sends offline discussion while keeping Agent dispatch, paused sessions and revoked access gated', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.appendTeamMessage.mockResolvedValue({ event: { id: 'discussion', event_seq: 1, kind: 'member_message' }, call_ids: [] })
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    await flushPromises()
    state.draft.value = 'Offline discussion'
    expect(await state.sendMessage({ targetMode: 'all' })).toBe(false)
    expect(api.appendTeamMessage).not.toHaveBeenCalled()
    expect(state.draft.value).toBe('Offline discussion')
    expect(await state.sendMessage({ targetMode: 'discussion' })).toBe(true)
    await flushPromises()
    expect(api.appendTeamMessage).toHaveBeenCalledWith('css_1',expect.objectContaining({content:'Offline discussion',targetMode:'discussion',requestID:expect.any(String)}))
    expect(state.draft.value).toBe('')
    state.session.value!.state = 'paused'
    state.draft.value = 'Keep draft'
    expect(await state.sendMessage({ targetMode: 'discussion' })).toBe(false)
    state.session.value!.state = 'active'
    ws.handlers.get('team_collaboration_access_revoked')?.({ team_session_id: 'css_1' })
    expect(await state.sendMessage({ targetMode: 'discussion' })).toBe(false)
    expect(api.appendTeamMessage).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  test('discards a late call response on navigation and clears calls on revocation', async () => {
    const teamID = ref('ctm_1'), sessionID = ref('css_1')
    let resolveOld!: (value: any[]) => void
    api.listTeamRuns.mockResolvedValue([])
    api.listTeamCalls.mockImplementation((id: string) => id === 'css_1'
      ? new Promise(resolve => { resolveOld = resolve })
      : Promise.resolve([{ id: 'new', event_id: 'e2', state: 'accepted' }]))
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(teamID, sessionID); return () => h('div') } }))
    await flushPromises()
    sessionID.value = 'css_2'
    await flushPromises()
    expect(state.calls.value[0]?.id).toBe('new')
    resolveOld([{ id: 'stale' }]); await flushPromises()
    expect(state.calls.value[0]?.id).toBe('new')
    ws.handlers.get('team_collaboration_access_revoked')?.({ team_session_id: 'css_2' })
    const count = api.listTeamCalls.mock.calls.length
    await vi.advanceTimersByTimeAsync(3000)
    expect(state.calls.value).toEqual([])
    expect(api.listTeamCalls).toHaveBeenCalledTimes(count)
    wrapper.unmount()
  })

  test('waits for the next regular check when a legacy page cannot fill a gap, even during a stream', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({setup() {state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div')}}))
    const row = (seq:number) => ({id:'e'+seq,event_seq:seq,team_session_id:'css_1',kind:'member_message',target_mode:'discussion'})
    try {
      await flushPromises()
      ws.handlers.get('team_collaboration_subscription')?.({team_session_id:'css_1',subscribed:true})
      await flushPromises()
      api.listTeamEvents.mockClear()
      api.listTeamEvents.mockImplementation(async () => {
        if (api.listTeamEvents.mock.calls.length > 4) throw new Error('unbounded gap replay')
        return {events:[],next_cursor:null}
      })
      for (let i=2; i<=10; i++) {
        ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',event:row(i)})
        await flushPromises()
      }
      expect(api.listTeamEvents).toHaveBeenCalledTimes(1)
      expect(state.contiguousEventSeq.value).toBe(0)
      api.listTeamEvents.mockResolvedValueOnce({events:[row(1)],next_cursor:null})
      await vi.advanceTimersByTimeAsync(5000)
      expect(api.listTeamEvents).toHaveBeenCalledTimes(2)
      expect(state.contiguousEventSeq.value).toBe(10)
      expect(state.events.value.map(event => event.event_seq)).toEqual([1,2,3,4,5,6,7,8,9,10])
    } finally { wrapper.unmount() }
  })

  test('coalesces observed read positions, retries failures and drops delayed writes on revocation', async () => {
    api.getTeamCapabilities.mockResolvedValueOnce({reads_enabled:true, collaboration:true, writes_enabled:true})
    api.listTeamRuns.mockResolvedValue([])
    api.markTeamRead.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({})
    api.listTeamEvents.mockResolvedValueOnce({events:[{id:'e1',event_seq:1,team_session_id:'css_1'}],next_cursor:null})
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({setup() {state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div')}}))
    const emit = (seq: number) => ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',
      event:{id:'e'+seq,event_seq:seq,team_session_id:'css_1',kind:'member_message',target_mode:'discussion'}})
    try {
      await flushPromises()
      await expect(state.markRead()).rejects.toThrow('offline')
      const retry = state.markRead()
      await vi.advanceTimersByTimeAsync(200)
      await retry
      await state.markRead()
      expect(api.markTeamRead.mock.calls).toEqual([['css_1',1],['css_1',1]])
      emit(2)
      const burst = state.markRead()
      for (let seq=3; seq<=20; seq++) { emit(seq); void state.markRead() }
      emit(21) // reader scrolled away before this one
      await vi.advanceTimersByTimeAsync(200)
      await burst
      expect(api.markTeamRead.mock.calls).toEqual([['css_1',1],['css_1',1],['css_1',20]])
      const canceled = state.markRead()
      ws.handlers.get('team_collaboration_access_revoked')?.({team_session_id:'css_1'})
      await vi.advanceTimersByTimeAsync(200)
      await canceled
      expect(api.markTeamRead).toHaveBeenCalledTimes(3)
    } finally { wrapper.unmount() }
  })

  test('keeps idle snapshots stable, polls active calls and wakes on a new call or reconnect', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let row = { id:'call', state:'completed', event_id:'e1', native_session_id:'' }
    api.listTeamCalls.mockImplementation(async () => [{...row}])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({setup() {state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div')}}))
    try {
      await flushPromises()
      const calls = state.calls.value, session = state.session.value
      expect(api.getTeamSession).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(7999)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(1)
      expect(state.session.value).toBe(session)
      await vi.advanceTimersByTimeAsync(1)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(2)
      expect(state.calls.value).toBe(calls)
      row = {...row, state:'accepted'}
      const event = {id:'e1', team_session_id:'css_1', kind:'status', call_id:'call', event_seq:1, content:'thinking'}
      const emit = (value: typeof event) => ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',event:value})
      emit(event)
      const events = state.events.value
      emit({...event})
      expect(state.events.value).toBe(events)
      emit({...event, content:'corrected'})
      expect(state.events.value[0].content).toBe('corrected')
      await vi.advanceTimersByTimeAsync(1500)
      expect(state.calls.value[0].state).toBe('accepted')
      row = {...row, native_session_id:'native'}
      await vi.advanceTimersByTimeAsync(1500)
      expect(state.calls.value[0].native_session_id).toBe('native')
      row = {...row, state:'completed'}
      await vi.advanceTimersByTimeAsync(1500)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(2000)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(5)
      ws.handlers.get('connection_restored')?.({})
      await vi.advanceTimersByTimeAsync(1)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(6)
    } finally { wrapper.unmount() }
  })

  test('coalesces a burst during a slow call read and drops the wake on revocation', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let finish!: (value: unknown[]) => void
    api.listTeamCalls.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = mount(defineComponent({setup() {useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div')}}))
    try {
      await flushPromises()
      for (let i=1; i<=20; i++) ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',
        event:{id:'e'+i,event_seq:i,team_session_id:'css_1',call_id:'c',kind:'agent_message',content:'fragment'}})
      await vi.advanceTimersByTimeAsync(2000)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(1)
      finish([]); await flushPromises()
      await vi.advanceTimersByTimeAsync(1)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(2)
      ws.handlers.get('connection_restored')?.({})
      ws.handlers.get('team_collaboration_access_revoked')?.({team_session_id:'css_1'})
      await vi.advanceTimersByTimeAsync(16000)
      expect(api.listTeamCalls).toHaveBeenCalledTimes(2)
    } finally { wrapper.unmount() }
  })

  test('does not repeatedly reload a session for an owner-hidden native ID when calls are unchanged', async () => {
    api.listTeamRuns.mockResolvedValue([])
    api.getTeamSession.mockImplementation(async (id: string) => ({ ...session(id), agent_bindings: [{
      id: 'binding-foreign', offer_id: 'foreign', owner_user_id: 8, daemon_id: 'd2', provider: 'codex', state: 'active', revision: 1, native_session_id: null, availability: 'online',
    }] }))
    api.listTeamCalls.mockResolvedValue([{ id: 'call-foreign', offer_id: 'foreign', state: 'completed' }])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    await flushPromises()
    const requests = api.getTeamSession.mock.calls.length
    await vi.advanceTimersByTimeAsync(4500)
    expect(api.getTeamSession).toHaveBeenCalledTimes(requests)
    expect(state.calls.value[0].id).toBe('call-foreign')
    wrapper.unmount()
  })

  test('reconciles WebSocket changes, polling completion, and session switches without stale overwrite', async () => {
    const teamID = ref('ctm_1')
    const sessionID = ref('css_1')
    const runs = new Map<string, any[]>([
      ['css_1', [run('crn_1', 'css_1', 1)]],
      ['css_2', [run('crn_2', 'css_2', 1)]],
    ])
    api.listTeamRuns.mockImplementation(async (id: string) => runs.get(id) ?? [])
    let state!: ReturnType<typeof useTeamSession>
    const Host = defineComponent({
      setup() { state = useTeamSession(teamID, sessionID); return () => h('div') },
    })
    const wrapper = mount(Host)
    await flushPromises()
    expect(state.latestRun.value?.id).toBe('crn_1')

    runs.set('css_1', [run('crn_1', 'css_1', 2)])
    ws.handlers.get('team_collaboration_event')?.({
      team_session_id: 'css_1', event: { id: 'e1', event_seq: 1, kind: 'run', content: 'changed' },
    })
    await flushPromises()
    expect(state.latestRun.value?.revision).toBe(2)

    sessionID.value = 'css_2'
    await flushPromises()
    expect(state.latestRun.value?.id).toBe('crn_2')

    runs.set('css_2', [run('crn_2', 'css_2', 2, 'completed')])
    await vi.advanceTimersByTimeAsync(1_500)
    await flushPromises()
    expect(state.latestRun.value?.state).toBe('completed')
    const callsAfterCompletion = api.listTeamRuns.mock.calls.length
    await vi.advanceTimersByTimeAsync(3_000)
    expect(api.listTeamRuns).toHaveBeenCalledTimes(callsAfterCompletion)

    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(api.listTeamRuns).toHaveBeenCalledTimes(callsAfterCompletion)
  })
  test('keeps streamed text and status live without reloading runs and coalesces run changes in flight', async () => {
    api.listTeamRuns.mockResolvedValue([])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'), ref('css_1')); return () => h('div') } }))
    await flushPromises()
    let seq = 0
    const emit = (kind: string) => ws.handlers.get('team_collaboration_event')?.({
      team_session_id: 'css_1', event: { id: 'e'+(++seq), event_seq: seq, kind, content: 'delta' },
    })
    for (let i=0; i<20; i++) emit(i%2 ? 'agent_message' : 'status')
    expect(state.events.value).toHaveLength(20)
    expect(api.listTeamRuns).toHaveBeenCalledTimes(1)
    let release!: (value:any[])=>void
    api.listTeamRuns.mockImplementationOnce(() => new Promise(resolve => {release = resolve}))
      .mockResolvedValue([{...run('run','css_1',3),state:'cancelled',stop_requested:true}])
    for (let i=0; i<20; i++) emit('run')
    await vi.advanceTimersByTimeAsync(2000)
    expect(api.listTeamRuns).toHaveBeenCalledTimes(2)
    release([run('run','css_1',2)])
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    expect(state.latestRun.value?.state).toBe('cancelled')
    await vi.advanceTimersByTimeAsync(6000)
    expect(api.listTeamRuns).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })

  test('recovers supplemental input and a missed run event on catch-up, even from a stopped poll', async () => {
    const waiting = {...run('run','css_1',1),state:'waiting_input'}
    api.listTeamRuns.mockResolvedValueOnce([waiting]).mockResolvedValueOnce([run('run','css_1',2)])
      .mockResolvedValue([run('run','css_1',3,'completed')])
    let state!: ReturnType<typeof useTeamSession>
    const wrapper = mount(defineComponent({ setup() { state = useTeamSession(ref('ctm_1'),ref('css_1')); return () => h('div') } }))
    await flushPromises()
    ws.handlers.get('team_collaboration_event')?.({team_session_id:'css_1',event:{id:'input',kind:'member_message',event_seq:1}})
    await flushPromises()
    expect(state.latestRun.value?.revision).toBe(2)
    api.listTeamEvents.mockResolvedValueOnce({events:[{id:'done',event_seq:2,kind:'run'}],next_cursor:null})
    ws.handlers.get('team_collaboration_subscription')?.({team_session_id:'css_1',subscribed:true})
    await flushPromises()
    await vi.advanceTimersByTimeAsync(500)
    expect(state.latestRun.value?.state).toBe('completed')
    wrapper.unmount()
  })
  test('protects control results from a slow read, discards a stale pause, and cancels pending work on revocation', async () => {
    const room = ref('a')
    let state!: ReturnType<typeof useTeamSession>, release!: (value:any) => void
    api.listTeamRuns.mockImplementation(async id => [run('run-'+id,id,1)])
    const wrapper = mount(defineComponent({setup(){state=useTeamSession(ref('ctm_1'),room);return()=>h('div')}}))
    await flushPromises()
    api.listTeamRuns.mockImplementationOnce(() => new Promise(resolve => {release=resolve}))
    const pending = state.refreshRuns()
    api.controlTeamRun.mockResolvedValueOnce({...run('run-a','a',2),state:'paused'})
    await state.controlRun('pause')
    release([run('run-a','a',1)])
    await pending
    expect(state.latestRun.value?.state).toBe('paused')
    api.controlTeamRun.mockImplementationOnce(() => new Promise(resolve => {release=resolve}))
    const late = state.controlRun('resume')
    room.value = 'b'
    await flushPromises()
    release(run('run-a','a',3))
    expect(await late).toBe(false)
    expect(state.latestRun.value?.id).toBe('run-b')
    api.listTeamRuns.mockImplementationOnce(() => new Promise(resolve => {release=resolve}))
    const read = state.refreshRuns()
    ws.handlers.get('team_collaboration_event')?.({team_session_id:'b',event:{id:'run',kind:'run',event_seq:1}})
    ws.handlers.get('team_collaboration_access_revoked')?.({team_session_id:'b'})
    const count = api.listTeamRuns.mock.calls.length
    release([run('run-b','b',2)])
    await read
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.latestRun.value).toBeNull()
    expect(api.listTeamRuns).toHaveBeenCalledTimes(count)
    wrapper.unmount()
  })
})

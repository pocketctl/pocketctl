import { createHash } from 'node:crypto'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const api = vi.hoisted(() => ({
  appendTeamMessage: vi.fn(), controlTeamRun: vi.fn(), createTeamRun: vi.fn(), getTeamCapabilities: vi.fn(),
  getTeamContext: vi.fn(), getTeamSession: vi.fn(), getTeamTask: vi.fn(), listTeamEvents: vi.fn(),
  listTeamCalls: vi.fn(), listTeamRuns: vi.fn(), setTeamSessionAgentBinding: vi.fn(), supplementTeamRun: vi.fn(),
}))
const outboxFixture=vi.hoisted(()=>({data:new Map<string,any>()}))
const ws = vi.hoisted(() => ({ handlers: new Map<string, (message: any) => void>() }))

vi.mock('../../services/teamClient', async () => ({ ...await vi.importActual<any>('../../services/teamClient'), ...api }))
vi.mock('../useAuth',()=>({useAuth:()=>({user:{value:{id:7}}})}))
vi.mock('../../services/teamOutbox',async()=>{const actual=await vi.importActual<any>('../../services/teamOutbox');const data=outboxFixture.data;return {...actual,teamOutbox:{list:async(scope:string)=>[...data.values()].filter((p:any)=>p.scope===scope),put:async(p:any)=>{data.set(p.key,JSON.parse(JSON.stringify(p)))},remove:async(k:string)=>{data.delete(k)},blockScope:async(scope:string)=>{for(const row of data.values())if(row.scope===scope&&row.state==='queued')row.state='failed'}}}})
vi.mock('../useWebSocket', () => ({
  useWebSocket: () => ({
    connect: vi.fn(), connected: { value: true }, subscribeTeamSession: vi.fn(), unsubscribeTeamSession: vi.fn(),
    onEvent: (type: string, handler: (message: any) => void) => { ws.handlers.set(type, handler); return () => ws.handlers.delete(type) },
  }),
}))

import { useTeamSession } from '../useTeamSession'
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
    ws.handlers.clear()
    outboxFixture.data.clear()
    api.getTeamCapabilities.mockResolvedValue({ schema_version: 1, contract_version: 'team-collaboration.v1', collaboration: true, autorun: true, memory_bridge: false, writes_enabled: true })
    api.getTeamContext.mockImplementation(async (sessionID: string, version?: number) => ({
      id: `ctx-${sessionID}-${version ?? 1}`, team_session_id: sessionID, version: version ?? 1, revision: 1,
      goal: `goal-${sessionID}`, consensus: [], open_questions: [], references: [], content_hash: '', created_by_user_id: 7, created_at: '',
    }))
    api.getTeamSession.mockImplementation(async (id: string) => session(id))
    api.listTeamCalls.mockResolvedValue([])
    api.listTeamEvents.mockResolvedValue({ events: [], next_cursor: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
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
})

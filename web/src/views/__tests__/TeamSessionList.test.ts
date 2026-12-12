import { useLocale } from '../../composables/useLocale'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

enableAutoUnmount(afterEach)
afterEach(() => vi.useRealTimers())

const api = vi.hoisted(() => ({ getTeamSessionDefaults: vi.fn(), updateTeamSession:vi.fn(),getTeamSession:vi.fn(),getTeamContext:vi.fn(async()=>null),createTeamContext:vi.fn(async()=>({})),listTeamTasks:vi.fn(async()=>[]),listTeamMembers:vi.fn(async()=>[]),listTeamAgentCandidates: vi.fn(), listTeams: vi.fn(), listTeamAgentOffers: vi.fn(), listTeamSessions: vi.fn(), createTeamSession: vi.fn() }))
vi.mock('../../services/teamClient', async original => ({ ...await original<typeof import('../../services/teamClient')>(), ...api }))
import { TeamApiError } from '../../services/teamClient'

vi.mock('../../composables/useAuth', async()=>{const {ref}=await import('vue');return {useAuth:()=>({user:ref({id:7}),accessToken:ref('token')})}})
let writesEnabled = true
vi.mock('../../composables/useTeamAccess', async()=>{const {ref}=await import('vue');return {useTeamAccess:()=>({capabilities:ref({writes_enabled:writesEnabled})})}})

const events = vi.hoisted(() => new Map<string, (data: unknown) => void>())
vi.mock('../../composables/useWebSocket', () => ({
  useWebSocket: () => ({
    onEvent: (name:string, cb:(data:unknown)=>void) => {
      events.set(name,cb)
      return () => events.delete(name)
    },
  }),
}))
const changed = (id = 'css_1') => events.get('team_collaboration_session_changed')?.({ team_session_id:id })

const session = {
  id: 'css_1', team_id: 'ctm_1', creator_user_id: 7, task_id: null, title: 'Joint review', state: 'active', revision: 1,
  latest_event_seq: 3, current_context_version: 1, created_at: '', updated_at: '2026-09-25T00:00:00Z',
  participants: [{ id: 'p1', user_id: 7, state: 'active', revision: 1 }],
  agent_bindings: [{ id: 'b1', offer_id: 'offer-1', owner_user_id: 7, daemon_id: 'd1', provider: 'codex', state: 'active', revision: 1, native_session_id: null, availability: 'online' }],
}

async function render() {
  const View = (await import('../TeamSessionListView.vue')).default
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/team/:teamId/sessions', name: 'team-sessions', component: View },
    { path: '/team/:teamId/session/:id', name: 'team-session', component: { template: '<div />' } },
    { path: '/sessions', component: { template: '<div />' } },
  ] })
  await router.push('/team/ctm_1/sessions'); await router.isReady()
  const wrapper = mount(View, { global: { plugins: [router], stubs: {Teleport:true} } })
  await flushPromises()
  return { wrapper, router }
}

beforeEach(() => {
  useLocale().setLocale('zh')
  writesEnabled = true
  vi.clearAllMocks()
  api.listTeamAgentOffers.mockReset()
  api.listTeams.mockResolvedValue([{ id: 'ctm_1', name: 'Alpha' }, { id: 'ctm_2', name: 'Beta' }])
  api.listTeamAgentCandidates.mockResolvedValue([{daemon_id:'d1',hostname:'Host One',online:true},{daemon_id:'d2',hostname:'Host Two',online:true}])
  api.listTeamAgentOffers.mockResolvedValue([{ id: 'offer-1', state:'active', daemon_id: 'd1', provider: 'codex', managed_callable: true, online:true, availability: 'online' }, {id:'offer-2',state:'active',daemon_id:'d2',provider:'claude-code',managed_callable:false,online:true,availability:'unmanaged'}])
  api.getTeamSessionDefaults.mockResolvedValue({ auto_reply: false, round_budget: 3 })
  api.listTeamSessions.mockResolvedValue([session])
  api.createTeamSession.mockResolvedValue(session)
  api.getTeamSession.mockResolvedValue(session)
  api.getTeamContext.mockResolvedValue(null)
  api.createTeamContext.mockResolvedValue({})
})

describe('team session list', () => {
  test('revalidates team membership before polling again when a visible room is revoked', async () => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    expect(wrapper.text()).toContain('Joint review')
    api.listTeams.mockResolvedValue([{id:'ctm_2',name:'Beta'}])
    vi.clearAllMocks()
    events.get('team_collaboration_access_revoked')?.({team_session_id:'css_1'})
    await flushPromises()
    expect(wrapper.text()).not.toContain('Joint review')
    expect(wrapper.text()).not.toContain('Alpha')
    expect(wrapper.get('[data-testid="team-session-browser"] .new-button').attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(31_000)
    expect(api.listTeamSessions).not.toHaveBeenCalled()
    expect(api.listTeamAgentOffers).not.toHaveBeenCalled()
    expect(api.listTeamAgentCandidates).not.toHaveBeenCalled()
    api.listTeams.mockResolvedValue([{id:'ctm_1',name:'Alpha'}])
    await wrapper.get('[data-testid="team-session-browser"] [role="alert"] button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Joint review')
  })

  test('keeps other sessions when only one room was revoked, ignoring a stale result', async () => {
    vi.useFakeTimers()
    const other = {...session,id:'css_2',title:'Still authorized'}
    api.listTeamSessions.mockResolvedValue([session,other])
    const { wrapper } = await render()
    let receive!: (value:unknown[]) => void
    api.listTeamSessions.mockImplementationOnce(() => new Promise(resolve => { receive=resolve }))
    changed()
    await vi.advanceTimersByTimeAsync(100)
    api.listTeamSessions.mockResolvedValue([other])
    events.get('team_collaboration_access_revoked')?.({team_session_id:'css_1'})
    await flushPromises()
    receive([session,other])
    await flushPromises()
    expect(wrapper.text()).toContain('Still authorized')
    expect(wrapper.text()).not.toContain('Joint review')
    vi.clearAllMocks()
    await vi.advanceTimersByTimeAsync(5_100)
    expect(api.listTeamSessions).toHaveBeenCalledOnce()
    expect(api.listTeamAgentOffers).toHaveBeenCalledOnce()
  })

  test.each(['listTeamAgentOffers','listTeamSessions'] as const)('stops both timers after %s denies access without a socket event', async endpoint => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    api[endpoint].mockRejectedValueOnce(new TeamApiError(404,{error:{code:'team_not_found'}}))
    await vi.advanceTimersByTimeAsync(5_500)
    expect(wrapper.text()).not.toContain('Joint review')
    vi.clearAllMocks()
    changed()
    await vi.advanceTimersByTimeAsync(31_000)
    expect(api.listTeamSessions).not.toHaveBeenCalled()
    expect(api.listTeamAgentOffers).not.toHaveBeenCalled()
  })

  test('bounds list loads during sustained streaming, refreshes the tail and cancels on unmount', async () => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    expect(api.listTeamSessions).toHaveBeenCalledTimes(1)
    changed('other-team')
    await vi.advanceTimersByTimeAsync(100)
    expect(api.listTeamSessions).toHaveBeenCalledTimes(1)
    for (let n=0;n<20;n++) {
      changed()
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(api.listTeamSessions).toHaveBeenCalledTimes(3)
    api.listTeamSessions.mockResolvedValue([{...session,title:'Latest reply'}])
    await vi.advanceTimersByTimeAsync(400)
    expect(wrapper.text()).toContain('Latest reply')
    expect(api.listTeamSessions).toHaveBeenCalledTimes(4)
    changed()
    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(6000)
    expect(api.listTeamSessions).toHaveBeenCalledTimes(4)
  })

  test('coalesces presence and event refreshes behind one slow read, even after errors', async () => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    let fail!: (e:Error)=>void
    api.listTeamSessions.mockImplementationOnce(() => new Promise((_,reject)=>{fail=reject}))
    changed()
    await vi.advanceTimersByTimeAsync(5001)
    expect(api.listTeamSessions).toHaveBeenCalledTimes(2)
    changed(); changed()
    fail(new Error('offline'))
    await vi.advanceTimersByTimeAsync(200)
    expect(api.listTeamSessions).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })

  test('a new room is discovered by the fallback even if the host directory fails', async () => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    changed('new-room')
    api.listTeamSessions.mockResolvedValue([session, {...session,id:'new-room',title:'New room'}])
    api.listTeamAgentOffers.mockRejectedValueOnce(new Error('hosts unavailable'))
    await vi.advanceTimersByTimeAsync(5100)
    expect(api.listTeamSessions).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('New room')
    wrapper.unmount()
  })

  test('does not apply a late list response from the previous team', async () => {
    vi.useFakeTimers()
    const { wrapper, router } = await render()
    let complete!: (rows:unknown[])=>void
    api.listTeamSessions.mockImplementationOnce(() => new Promise(resolve=>{complete=resolve}))
    changed()
    await vi.advanceTimersByTimeAsync(100)
    api.listTeamSessions.mockResolvedValue([{...session,team_id:'ctm_2',id:'other',title:'New team'}])
    await router.push('/team/ctm_2/sessions')
    await flushPromises()
    complete([session])
    await flushPromises()
    expect(wrapper.text()).toContain('New team')
    expect(wrapper.text()).not.toContain('Joint review')
    wrapper.unmount()
  })

  test('refreshes shared host presence without personal daemon events or a page reload', async () => {
    vi.useFakeTimers()
    const { wrapper } = await render()
    expect(wrapper.get('.presence').text()).toContain('2 / 2')
    // d2 belongs to another member: personal daemon events are not available.
    api.listTeamAgentOffers.mockResolvedValue([
      { id: 'offer-1', state: 'active', daemon_id: 'd1', provider: 'codex', online: true },
      { id: 'offer-2', state: 'active', daemon_id: 'd2', provider: 'claude-code', online: false },
    ])
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(wrapper.get('.presence').text()).toContain('1 / 2')
    await wrapper.get('.host-trigger').trigger('click')
    const remote = wrapper.findAll('.host-filter-option').find(button => button.text().includes('Host Two'))!
    expect(remote.find('.dot').classes()).toContain('offline')
    api.listTeamAgentOffers.mockResolvedValue([
      { id: 'offer-1', state: 'active', daemon_id: 'd1', provider: 'codex', online: true },
      { id: 'offer-2', state: 'active', daemon_id: 'd2', provider: 'claude-code', online: true },
    ])
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(wrapper.get('.presence').text()).toContain('2 / 2')
    expect(wrapper.get('nav').text()).toContain('Joint review')
    wrapper.unmount()
    const requests = api.listTeamAgentOffers.mock.calls.length
    await vi.advanceTimersByTimeAsync(15000)
    expect(api.listTeamAgentOffers).toHaveBeenCalledTimes(requests)
  })

  test('ignores an old team presence response after switching teams', async () => {
    vi.useFakeTimers()
    const { wrapper, router } = await render()
    let finishOld!: (offers: any[]) => void
    api.listTeamAgentOffers.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(finishOld).toBeTypeOf('function')
    api.listTeamAgentOffers.mockResolvedValue([{ id: 'new', state: 'active', daemon_id: 'new-host', online: false }])
    await router.push('/team/ctm_2/sessions')
    await flushPromises()
    expect(wrapper.get('.presence').text()).toContain('0 / 1')
    finishOld([{ id: 'stale', state: 'active', daemon_id: 'old-host', online: true }])
    await flushPromises()
    expect(wrapper.get('.presence').text()).toContain('0 / 1')
    wrapper.unmount()
  })

  test('archives using the current revision after bindings changed outside the sidebar', async () => {
    const current = { ...session, revision: 4 }
    api.getTeamSession.mockResolvedValue(current)
    api.updateTeamSession.mockResolvedValue({ ...current, state: 'archived', revision: 5 })
    const { wrapper } = await render()
    await wrapper.get('.row-more').trigger('click')
    await wrapper.findAll('[role="menuitem"]').find(button => button.text() === '归档会话')!.trigger('click')
    await wrapper.findAll('button').find(button => button.text() === '确认归档')!.trigger('click')
    await flushPromises()
    expect(api.getTeamSession).toHaveBeenCalledWith(session.id)
    expect(api.updateTeamSession).toHaveBeenCalledWith(current, { state: 'archived' })
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.findComponent({ name: 'TeamSessionBrowser' }).emitted('updated')?.[0]?.[0]).toMatchObject({ state: 'archived', revision: 5 })
    wrapper.unmount()
  })

  test('keeps copy available to readers without exposing creator write actions', async () => {
    writesEnabled = false
    const { wrapper } = await render()
    await wrapper.get('.row-more').trigger('click')
    expect(wrapper.get('[role="menu"]').text()).toContain('复制会话 ID')
    expect(wrapper.get('[role="menu"]').text()).not.toContain('重命名')
    expect(wrapper.get('[role="menu"]').text()).not.toContain('归档会话')
    wrapper.unmount()
  })
  test('requires daemon and provider to match the same binding when filtering', async () => {
    const { wrapper } = await render()
    api.listTeamSessions.mockResolvedValue([session, {...session,id:'css_2',title:'Cross binding',agent_bindings:[{...session.agent_bindings[0],provider:'claude-code'},{...session.agent_bindings[0],id:'b2',daemon_id:'d2',provider:'codex'}]}])
    // Reload through a fresh mount so the fixture contains both combinations.
    wrapper.unmount()
    const {wrapper: filtered} = await render()
    await filtered.get('.host-trigger').trigger('click')
    await filtered.findAll('.filter-menu button').find(button=>button.text().includes('Host One'))!.trigger('click')
    await filtered.findAll('.filter-trigger')[1].trigger('click')
    await filtered.findAll('[role="menuitemradio"]').find(button=>button.text().includes('Codex'))!.trigger('click')
    expect(filtered.text()).toContain('Joint review')
    expect(filtered.text()).not.toContain('Cross binding')
    expect(api.listTeamSessions).toHaveBeenCalledWith('ctm_1')

  })

  test('creates with selected callable offers and opens the independent route', async () => {
    const { wrapper, router } = await render()
    await wrapper.get('button[aria-label="新建共享会话"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="team-session-title"]').setValue('Joint review')
    await wrapper.get('[data-testid="team-session-goal"]').setValue('Review our next steps')
    await wrapper.get('.offer-choice input:not(:disabled)').setValue(true)
    await wrapper.get('[data-testid="team-session-create"]').trigger('submit')
    await flushPromises()
    expect(api.createTeamSession).toHaveBeenCalledWith('ctm_1', { title: 'Joint review', offerIDs: ['offer-1'], taskID: undefined,participantUserIDs:[7],agentConfigs:{},requestID:expect.any(String),settings:{auto_reply:false,round_budget:3,remember_reply:true} })
    expect(router.currentRoute.value.name).toBe('team-session')
  })
  test('retries unfinished Context setup without creating a duplicate session', async () => {
    api.createTeamContext.mockRejectedValueOnce(new Error('temporary failure'))
    const {wrapper,router}=await render()
    await wrapper.get('button[aria-label="新建共享会话"]').trigger('click');await flushPromises()
    await wrapper.get('[data-testid="team-session-title"]').setValue('Recover setup')
    await wrapper.get('[data-testid="team-session-goal"]').setValue('Shared goal')
    await wrapper.get('.offer-choice input:not(:disabled)').setValue(true)
    await wrapper.get('[data-testid="team-session-create"]').trigger('submit');await flushPromises()
    expect(wrapper.text()).toContain('重试剩余设置')
    expect(router.currentRoute.value.name).toBe('team-sessions')
    await wrapper.get('[data-testid="team-session-create"]').trigger('submit');await flushPromises()
    expect(api.createTeamSession).toHaveBeenCalledTimes(1)
    expect(api.getTeamContext).toHaveBeenCalledWith('css_1')
    expect(api.createTeamContext).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.name).toBe('team-session')
  })

})

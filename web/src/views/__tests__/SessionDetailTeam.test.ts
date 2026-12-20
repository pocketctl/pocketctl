import { useLocale } from '../../composables/useLocale'
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { computed, ref } from 'vue'
import { useWebSocket } from '../../composables/useWebSocket'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import View from '../TeamSessionDetail.vue'
import { useAuth } from '../../composables/useAuth'
import { TeamApiError } from '../../services/teamClient'

import { setScopedReadingPosition } from '../../composables/useScopedSessionState'

// Compile the view during module collection, outside the first test's timeout.
// Always unmount, including when an assertion fails or a test times out.
enableAutoUnmount(afterEach)

const sendMessage = vi.hoisted(() => vi.fn())
const extraEvents: any[] = []
const activeCalls = new Map<string, {id: string; accepted_at: string | null; waiting_owner: boolean}>()
const accessRevoked = ref(false)
const idlePolling = ref(false)
const sessionLoading = ref(false)
const calls = ref<any[]>([])
const teamCapabilities = ref({ writes_enabled: true, private_interactions_v2: true })
const teamSession = {
  id: 'css_1', team_id: 'ctm_1', creator_user_id: 7, task_id: null, title: 'Review', state: 'active', revision: 2,
  latest_event_seq: 2, current_context_version: 1, created_at: '', updated_at: '',
  participants: [{ id: 'p1', user_id: 7, state: 'active', revision: 1 }],
  agent_bindings: [
    { id: 'b1', offer_id: 'offer-1', owner_user_id: 7, daemon_id: 'd1', provider: 'codex', state: 'active', revision: 1, native_session_id: 'native-1', availability: 'online' },
    { id: 'b2', offer_id: 'offer-2', owner_user_id: 8, daemon_id: 'd2', provider: 'claude-code', state: 'active', revision: 1, native_session_id: 'native-2', availability: 'online' },
  ],
} as const
const events = [
  { id: 'e1', team_session_id: 'css_1', event_seq: 1, kind: 'member_message', author_user_id: 7, author_offer_id: null, target_mode: 'all', target_offer_ids: ['offer-1'], reference: null, context_version: 1, call_id: null, content: 'Please review', created_at: '2026-09-25T00:00:00Z' },
  { id: 'e2', team_session_id: 'css_1', event_seq: 2, kind: 'agent_message', author_user_id: null, author_offer_id: 'offer-1', target_mode: null, target_offer_ids: [], reference: null, context_version: 1, call_id: 'call-1', content: 'Reviewed', created_at: '2026-09-25T00:01:00Z' },
] as const

vi.mock('../../composables/useAuth', async () => {
  const { ref } = await import('vue')
  const auth = { user: ref({ id: 7 }), accessToken: ref('token') }
  return { useAuth: () => auth }
})
vi.mock('../../composables/useTeamSession', () => ({ useTeamSession: () => {
  const session = ref<any>({ ...teamSession, agent_bindings: teamSession.agent_bindings.map(item => ({ ...item, active_call: activeCalls.get(item.offer_id) })) })
  return {
    accessRevoked, idlePolling,
    latestRun: ref(null), runContext: ref(null), runBusy: ref(false), runError: ref(''), autorunEnabled: ref(false),
    pendingMessages:ref([]),retryMessage:vi.fn(),reconcileMessage:vi.fn(),markRead:vi.fn(async()=>{}),
    session, calls, events: ref([...events, ...extraEvents].map(event => ({ ...event }))), context: ref(null), draft: ref(''), mentions: ref([]), referenceID: ref(null), loading: sessionLoading, sending: ref(false), error: ref(''),
    readOnlyReason: computed(() => ''), canSend: computed(() => true), sendMessage,
  }
} }))
vi.mock('../../composables/useTeamAccess', () => ({useTeamAccess: () => ({capabilities: teamCapabilities})}))
type InteractionFixture = { items: any[]; shared_approvals?: any[]; approval_groups_v1?: boolean; more_approvals?: boolean; sync_cursor?: string; next_before?: string; removed_item_ids?: string[]; removed_event_ids?: string[]; reset_required?: boolean }
const api = vi.hoisted(() => ({ listTeamInteractions:vi.fn<(...args: Parameters<typeof import('../../services/teamClient').listTeamInteractions>) => Promise<InteractionFixture>>(),actTeamInteraction:vi.fn(), getTeamContext:vi.fn(), listTeamAgentCandidates: vi.fn(async()=>[]), listTeams: vi.fn(), listTeamMembers: vi.fn(), listTeamAgentOffers: vi.fn(), listTeamSessions: vi.fn(), updateTeamSession: vi.fn() }))
vi.mock('../../services/teamClient', async original => ({ ...await original<typeof import('../../services/teamClient')>(), ...api }))
vi.mock('../../services/teamDeliveryClient', async original => ({
  ...await original<typeof import('../../services/teamDeliveryClient')>(),
  getSessionDeliveryCards: vi.fn(async () => ({team_id:'ctm_1',team_session_id:'css_1',items:[],next_cursor:null})),
}))

async function render(attachTo?: HTMLElement, query = '') {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/team/:teamId/session/:id', name: 'team-session', component: View },
    { path: '/team/:teamId/sessions', name: 'team-sessions', component: { template: '<div />' } },
    { path: '/sessions', component: { template: '<div />' } },
    { path: '/session/:id', component: { template: '<div />' } },
  ] })
  await router.push('/team/ctm_1/session/css_1' + query); await router.isReady()
  const wrapper = mount({ template: '<RouterView />' }, { attachTo, global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

beforeEach(() => {
  accessRevoked.value = false
  useLocale().setLocale('zh')
  idlePolling.value = false
  activeCalls.clear()
  extraEvents.length = 0; calls.value = []; sessionLoading.value = false
  useAuth().accessToken.value = 'token'
  useWebSocket().connected.value = false
  teamCapabilities.value.private_interactions_v2 = true
  api.listTeamInteractions.mockResolvedValue({ items: [] })
  vi.clearAllMocks(); sendMessage.mockResolvedValue(true)
  api.listTeams.mockResolvedValue([{ id: 'ctm_1', name: 'Alpha' }])
  api.listTeamMembers.mockResolvedValue([{ id: 'm1', team_id: 'ctm_1', user_id: 7, display_label: 'Me', state: 'active', revision: 1, joined_at: '', ended_at: null }])
  api.listTeamAgentOffers.mockResolvedValue(teamSession.agent_bindings.map(binding => ({ id: binding.offer_id, provider: binding.provider, owner_user_id: binding.owner_user_id, host_display_name: binding.offer_id === 'offer-1' ? 'Build Mac' : 'mini.local', managed_callable: true })))
  api.listTeamSessions.mockResolvedValue([teamSession])
})
afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers() })

describe('team session detail', () => {
  test('replaces the conversation, identifiers and composer on loss of room access', async () => {
    const { wrapper } = await render()
    const main = () => wrapper.get('main')
    expect(main().text()).toContain('Review')
    accessRevoked.value = true
    await flushPromises()
    expect(main().text()).toContain('你已无权访问此共享会话')
    expect(main().text()).not.toContain('Review')
    expect(main().text()).not.toContain('Alpha')
    expect(main().find('.session-id-box').exists()).toBe(false)
    expect(main().find('.session-filter-notice').exists()).toBe(false)
    expect(main().find('[data-testid="team-session-send"]').exists()).toBe(false)
    expect(main().get('a').text()).toContain('返回会话列表')
  })

  test('leaving idle mode does not restart a revoked delivery poll', async () => {
    vi.useFakeTimers()
    useWebSocket().connected.value = true
    const {getSessionDeliveryCards} = await import('../../services/teamDeliveryClient')
    idlePolling.value = true
    const {wrapper} = await render()
    try {
      await vi.advanceTimersByTimeAsync(1)
      expect(getSessionDeliveryCards).toHaveBeenCalled()
      window.dispatchEvent(new CustomEvent('team-delivery-cache-revoked', {detail:{}}))
      vi.mocked(getSessionDeliveryCards).mockClear()
      idlePolling.value = false
      await vi.advanceTimersByTimeAsync(16_000)
      expect(getSessionDeliveryCards).not.toHaveBeenCalled()
    } finally { wrapper.unmount(); vi.useRealTimers() }
  })

  test('backs off idle empty deltas, list, presence and delivery cards, then wakes for work', async () => {
    vi.useFakeTimers()
    useWebSocket().connected.value = true
    const {getSessionDeliveryCards} = await import('../../services/teamDeliveryClient')
    api.listTeamInteractions.mockResolvedValue({items:[],sync_cursor:'live',shared_approvals:[]})
    idlePolling.value = true
    const {wrapper} = await render()
    try {
      await vi.advanceTimersByTimeAsync(1)
      vi.clearAllMocks()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.listTeamInteractions.mock.calls.length).toBe(6)
      expect(api.listTeamAgentOffers.mock.calls.length).toBe(4)
      expect(api.listTeamSessions.mock.calls.length).toBe(4)
      expect(vi.mocked(getSessionDeliveryCards).mock.calls.length).toBe(4)
      idlePolling.value = false
      await vi.advanceTimersByTimeAsync(2_100)
      expect(api.listTeamInteractions.mock.calls.length).toBeGreaterThanOrEqual(8)
      expect(vi.mocked(getSessionDeliveryCards).mock.calls.length).toBeGreaterThan(4)
    } finally { wrapper.unmount() }
  })

  test('shows separate current activities and restores each accepted call’s wall clock', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-09-25T00:02:10Z'))
    activeCalls.set('offer-1', {id:'call-1', accepted_at:'2026-09-25T00:01:02Z', waiting_owner:false})
    activeCalls.set('offer-2', {id:'call-2', accepted_at:null, waiting_owner:true})
    extraEvents.push({...events[1], id:'tool', event_seq:3, kind:'status', content:'reading_files'})
    const {wrapper} = await render()
    const rows = wrapper.findAll('.running-agent')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('正在读取文件')
    expect(rows[0].get('time').text()).toBe('1m 8s')
    expect(rows[1].text()).toContain('等待 Agent 所有者确认')
    expect(rows[1].find('time').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(rows[0].get('time').text()).toBe('1m 10s')
  })

  test('a terminal event retires only its own running agent before the next snapshot', async () => {
    activeCalls.set('offer-1', {id:'call-1', accepted_at:null, waiting_owner:false})
    activeCalls.set('offer-2', {id:'call-2', accepted_at:null, waiting_owner:true})
    extraEvents.push({...events[1], id:'end', event_seq:3, kind:'status', content:'completed'})
    const {wrapper} = await render()
    expect(wrapper.findAll('.running-agent')).toHaveLength(1)
    expect(wrapper.get('.running-agent').text()).toContain('Claude')
  })

  test('shows one pending approval history read and removes the footer after the final page', async () => {
    api.listTeamInteractions.mockResolvedValue({ items: [], more_approvals: true })
    const { wrapper } = await render()
    let finish!: () => void
    api.listTeamInteractions.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ items: [], more_approvals: false })
    }))
    const button = wrapper.get('.messages .approval-history-footer button')
    expect(button.text()).toBe('查看更多审批记录')
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    expect(button.text()).toBe('正在加载审批记录…')
    await button.trigger('click')
    expect(api.listTeamInteractions).toHaveBeenCalledTimes(2)
    finish()
    await flushPromises()
    expect(wrapper.find('.approval-history-footer').exists()).toBe(false)
  })

  test('toggles fullscreen on the existing timeline and lets the mention list handle Escape first', async () => {
    const { wrapper, router } = await render(document.body)
    const toggle = wrapper.get('.session-fullscreen-toggle')
    const composer = wrapper.get<HTMLTextAreaElement>('textarea')
    const stream = wrapper.get('.messages').element
    await toggle.trigger('click')
    expect(toggle.attributes('aria-pressed')).toBe('true')
    await composer.setValue('讨论 @')
    expect(wrapper.find('.mention-menu').exists()).toBe(true)
    await composer.trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('.mention-menu').exists()).toBe(false)
    expect(toggle.attributes('aria-pressed')).toBe('true')
    await composer.trigger('keydown', { key: 'Escape' })
    expect(toggle.attributes('aria-pressed')).toBe('false')
    expect(wrapper.get('.messages').element).toBe(stream)
    expect(composer.element.value).toBe('讨论 @')
    await toggle.trigger('click')
    await router.push('/team/ctm_1/session/css_other')
    await flushPromises()
    expect(toggle.attributes('aria-pressed')).toBe('false')
  })

  test('references the complete streamed Agent reply without mixing calls or authors', async () => {
    extraEvents.push(
      { ...events[1], id: 'chunk-2', event_seq: 3, content: ' completely' },
      { ...events[1], id: 'other-author', event_seq: 4, author_offer_id: 'offer-2', content: 'SECRET_OTHER_AUTHOR' },
      { ...events[1], id: 'other-call', event_seq: 5, call_id: 'call-2', content: 'OTHER_CALL' },
      { ...events[0], id: 'reply-stream', event_seq: 6, content: 'Reply', reference: { event_id: 'e2', event_seq: 2 } },
      { ...events[0], id: 'reply-later-chunk', event_seq: 7, content: 'Reply', reference: { event_id: 'chunk-2', event_seq: 3 } },
    )
    const { wrapper } = await render()
    for (const id of ['reply-stream', 'reply-later-chunk']) {
      expect(wrapper.find(`#team-event-${id} .reference`).text()).toBe('Codex · Me · Build Mac · Reviewed completely')
    }
    wrapper.unmount()
  })
  test('merges shared statuses by call and shows the final receipt on both prompt and reply', async () => {
    const status = { ...events[1], kind: 'status', content: 'waiting_owner' }
    extraEvents.push(
      { ...status, id: 'wait-1', event_seq: 3 },
      { ...events[1], id: 'chunk', event_seq: 4, content: ' again' },
      { ...status, id: 'wait-2', event_seq: 5, created_at: '2026-10-16T01:54:32Z' },
      { ...status, id: 'other', call_id: 'second-call', event_seq: 6 },
      { ...status, id: 'done', event_seq: 7, content: 'completed', prompt_event_id: 'e1', created_at: '2026-10-16T01:56:07Z' },
    )
    const { wrapper } = await render()
    expect(wrapper.get('#team-event-wait-1 .system-event').text()).toContain('×2')
    expect(wrapper.get('#team-event-wait-1 .system-event time').attributes('datetime')).toBe('2026-10-16T01:54:32Z')
    expect(wrapper.find('#team-event-wait-2').exists()).toBe(false)
    expect(wrapper.find('#team-event-other').exists()).toBe(true)
    for (const id of ['e1', 'e2']) {
      expect(wrapper.get('#team-event-' + id).findAll('time').some(el => el.attributes('datetime') === '2026-10-16T01:56:07Z' && el.text().includes('回复完成'))).toBe(true)
    }
    expect(wrapper.get('.people-strip').text()).not.toContain('Context v')
  })
  test('groups Claude approvals by call and shows automatic history only for a confirmed allowance', async () => {
    const waiting = { ...events[1], kind:'status', content:'waiting_owner', author_offer_id:'offer-2' }
    extraEvents.push({...waiting,id:'w1',event_seq:3},{...waiting,id:'w2',event_seq:4},{...waiting,id:'w3',call_id:'other',event_seq:5})
    const result = {approval_groups_v1:true,items:[],shared_approvals:[
      {event_id:'w2',call_id:'call-1',provider:'claude-code',state:'submitting'},
      {event_id:'w1',call_id:'call-1',provider:'claude-code',state:'allowed',automatic:true},
      {event_id:'w3',call_id:'other',provider:'claude-code',state:'pending'}
    ]}
    api.listTeamInteractions.mockResolvedValue(result)
    const {wrapper} = await render()
    const cards = wrapper.findAll('.call-card')
    expect(cards).toHaveLength(2)
    const history = wrapper.get('.call-card .approval-history')
    expect(history.get('summary').text()).toContain('已审批 · 1')
    expect(history.element.hasAttribute('open')).toBe(false)
    expect(history.text()).toContain('自动同意')
    expect(wrapper.get('#team-event-w1 .call-card').text()).toContain('提交中')
    expect(wrapper.get('#team-event-w3 .call-card').text()).toContain('待审批 1 项')
    expect(wrapper.find('.call-card button').exists()).toBe(false)
  })
  test('anchors private decisions to the exact call, preserving shared notices, original actions and legacy items', async () => {
    const approval = {item_id:'private-1', call_id:'call-1', revision:4, state:'open', provider:'codex',
      kind:'approval', session:{id:'original-native'}, title:'Owner approval', summary:'', context:{command:'check-one'}, allowed_actions:[{id:'once'}, {id:'reject'}]}
    const second = {...approval, item_id:'second', call_id:'call-2', context:{command:'second-command'}}
    const legacy = {...approval, item_id:'legacy', call_id:undefined, context:{command:'legacy-command'}, state:'expired'}
    const wait = {...events[1], kind:'status', content:'waiting_owner'}
    extraEvents.push({...wait, id:'waiting', event_seq:3}, {...wait, id:'again', event_seq:4},
      {...wait, id:'another-wait', call_id:'other-call', event_seq:5})
    calls.value = [{id:'call-2',event_id:'e1',offer_id:'offer-2',state:'accepted',outcome:'waiting_owner'}]
    api.listTeamInteractions.mockResolvedValue({ items:[approval,second,legacy] })
    useWebSocket().connected.value = true
    const { wrapper } = await render()
    expect(wrapper.findAll('.private-approval')).toHaveLength(3)
    const card = wrapper.get('#team-event-waiting .private-approval')
    expect(card.text()).toContain('check-one')
    expect(card.get('a').attributes('href')).toBe('/session/original-native?team=ctm_1&return_team_session=css_1')
    expect(wrapper.get('#team-event-e1 .private-approval').text()).toContain('second-command')
    expect(wrapper.find('#team-event-another-wait .private-approval').exists()).toBe(false)
    expect(wrapper.get('.messages > .approval-history summary').text()).toContain('已过期')
    expect(wrapper.text()).not.toContain('legacy-command')
    expect(wrapper.find('.messages > .private-approval button').exists()).toBe(false)
    expect(wrapper.find('#team-event-e1 button[aria-label="消息操作"]').exists()).toBe(true)
    expect(wrapper.find('#team-event-e2 button[aria-label="消息操作"]').exists()).toBe(true)
    expect(wrapper.find('.event.status .event-actions').exists()).toBe(false)
    await wrapper.get('#team-event-waiting .system-event').trigger('contextmenu')
    expect(document.querySelector('.post-options')).toBeNull()
    api.actTeamInteraction.mockRejectedValueOnce(new Error('offline'))
    await card.get('.primary').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('offline')
    const first = api.actTeamInteraction.mock.calls[0].slice(0,5)
    expect(first).toEqual(['css_1','private-1',expect.any(String),4,'once'])
    api.listTeamInteractions.mockResolvedValue({ items:[{...approval,state:'resolved',revision:5},second,legacy] })
    await card.get('.primary').trigger('click')
    await flushPromises()
    expect(api.actTeamInteraction.mock.calls[1].slice(0,5)).toEqual(first)
    expect(wrapper.get('#team-event-waiting details summary').text()).toContain('已处理')
    expect(wrapper.find('#team-event-waiting .private-approval button').exists()).toBe(false)
    api.listTeamInteractions.mockResolvedValue({ items:[] })
    await wrapper.get('#team-event-e1 .private-approval button:last-child').trigger('click')
    await flushPromises()
    expect(api.actTeamInteraction.mock.calls[2].slice(0,5)).toEqual(['css_1','second',expect.any(String),4,'reject'])
    expect(wrapper.find('.private-approval').exists()).toBe(false)
    expect(wrapper.get('#team-event-waiting').text()).toContain('等待 Agent 所有者确认')
    useWebSocket().connected.value = false
  })
  const ownerItem = { item_id: 'mine', event_id: 'e1', call_id: 'call-1', revision: 1, provider: 'codex',
    state: 'open', title: 'Owner approval', context: { command: 'private owner command' }, allowed_actions: [{ id: 'once' }] }
  const sharedItem = { event_id: 'e2', call_id: 'call-2', provider: 'claude-code', state: 'pending' }

  test.each(['owner','member'])('the %s running strip clears only the matching settled wait, even with a stale call snapshot', async role => {
    activeCalls.set('offer-1', {id:'call-1', accepted_at:'2026-09-25T00:01:02Z', waiting_owner:true})
    activeCalls.set('offer-2', {id:'call-2', accepted_at:null, waiting_owner:true})
    extraEvents.push({...events[1], id:'wait', call_id:'call-1', event_seq:3, kind:'status', content:'waiting_owner'})
    const outcome = {event_id:'wait', call_id:'call-1', provider:'claude-code', state:'allowed', shared_state:'allowed'}
    api.listTeamInteractions.mockResolvedValue({approval_groups_v1:true,
      items:role==='owner' ? [{...ownerItem,...outcome}] : [],
      shared_approvals:role==='owner' ? [] : [outcome]})
    const {wrapper} = await render()
    const rows = wrapper.findAll('.running-agent')
    expect(rows[0].text()).toContain('执行中')
    expect(rows[0].find('time').exists()).toBe(true)
    expect(rows[1].text()).toContain('等待 Agent 所有者确认')
  })

  test.each(['pending','unknown','submitting','newer wait','other call'])(
    'a %s cannot be hidden by an earlier or unrelated receipt', async state => {
      activeCalls.set('offer-1', {id:'call-1', accepted_at:null, waiting_owner:false})
      extraEvents.push(...['earlier','latest'].map((id,i) => ({...events[1],id,call_id:'call-1',event_seq:3+i,kind:'status',content:'waiting_owner'})))
      const latest = {...sharedItem,event_id:'latest',call_id:'call-1',state:'allowed'}
      const cards = state==='newer wait' ? [{...latest,event_id:'earlier'}]
        : state==='other call' ? [{...latest,call_id:'call-2'}]
        : [latest,{...latest,event_id:'earlier',state}]
      api.listTeamInteractions.mockResolvedValue({items:[],approval_groups_v1:true,shared_approvals:cards})
      const {wrapper} = await render()
      expect(wrapper.get('.running-agent').text()).toContain('等待 Agent 所有者确认')
    })


  test('pages older approvals once and applies subsequent changes against the live cursor', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const list = api.listTeamInteractions
    list.mockResolvedValueOnce({items: [ownerItem], sync_cursor: 'live-1', next_before: 'older-1'})
    const {wrapper} = await render()
    list.mockResolvedValueOnce({items: [{...ownerItem, item_id: 'older-copy'}], shared_approvals: [sharedItem], sync_cursor: 'page-snapshot'})
    await wrapper.get('.approval-history-footer button').trigger('click')
    await flushPromises()
    expect(list.mock.lastCall?.slice(2)).toEqual([100, {before: 'older-1'}])
    expect(wrapper.findAll('.team-approval')).toHaveLength(2)
    expect(wrapper.find('.approval-history-footer').exists()).toBe(false)

    list.mockResolvedValueOnce({items: [], sync_cursor: 'live-2'})
    await vi.advanceTimersByTimeAsync(2000)
    expect(list.mock.lastCall?.slice(2)).toEqual([100, {after: 'live-1'}])
    expect(wrapper.findAll('.team-approval')).toHaveLength(2)

    list.mockResolvedValueOnce({items: [{...ownerItem, item_id: 'second', event_id: sharedItem.event_id}],
      removed_item_ids: [ownerItem.item_id], sync_cursor: 'live-3'})
    await vi.advanceTimersByTimeAsync(2000)
    expect(list.mock.lastCall?.slice(2)).toEqual([100, {after: 'live-2'}])
    expect(wrapper.findAll('.private-approval')).toHaveLength(1)
    expect(wrapper.find('.shared-approval').exists()).toBe(false)
  })

  test('drops owner details when a live event becomes public or disappears', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const list = api.listTeamInteractions
    list.mockResolvedValueOnce({items: [ownerItem, {...ownerItem, item_id: 'other', event_id: 'e2'}], sync_cursor: 'head'})
    const {wrapper} = await render()
    expect(wrapper.findAll('.private-approval')).toHaveLength(2)
    list.mockResolvedValueOnce({items: [], removed_event_ids: ['e1'], shared_approvals: [sharedItem], sync_cursor: 'next'})
    await vi.advanceTimersByTimeAsync(2000)
    expect(wrapper.find('.private-approval').exists()).toBe(false)
    expect(wrapper.findAll('.shared-approval')).toHaveLength(1)
    expect(wrapper.html()).not.toContain('private owner command')
  })

  test('clears an invalidated cursor before fetching the new authorized snapshot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const list = api.listTeamInteractions
    list.mockResolvedValueOnce({items: [ownerItem], sync_cursor: 'previous'})
    const {wrapper} = await render()
    list.mockResolvedValueOnce({items: [], reset_required: true})
    list.mockRejectedValueOnce(new TeamApiError(503, {error: {code: 'unavailable'}}))
    await vi.advanceTimersByTimeAsync(2000)
    expect(list.mock.lastCall?.slice(2)).toEqual([100])
    expect(wrapper.find('.private-approval').exists()).toBe(false)
    list.mockResolvedValueOnce({items: [], shared_approvals: [sharedItem], sync_cursor: 'new'})
    await vi.advanceTimersByTimeAsync(2000)
    expect(wrapper.find('.shared-approval').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('private owner command')
  })

  test('an open batch review drops private details when a live delta removes the item', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useWebSocket().connected.value = true
    const first = {...ownerItem, provider: 'claude-code', kind: 'approval', shared_state: 'pending'}
    const second = {...first, item_id: 'keep', event_id: 'keep-event', context: {command: 'still visible'}}
    api.listTeamInteractions.mockResolvedValueOnce({items: [first,second], approval_groups_v1: true, sync_cursor: 'open'})
    const {wrapper} = await render()
    await wrapper.get('.call-card .actions button').trigger('click')
    expect(wrapper.get('.call-card dialog').text()).toContain('private owner command')
    api.listTeamInteractions.mockResolvedValueOnce({items: [], removed_item_ids: [first.item_id], sync_cursor: 'removed'})
    await vi.advanceTimersByTimeAsync(2000)
    const review = wrapper.get('dialog')
    expect(review.text()).toContain('still visible')
    expect(review.text()).not.toContain('private owner command')
    expect(review.findAll('.review-row details')).toHaveLength(1)
  })

  test('displays one public status per approval and anchors through merged notices without exposing private fields', async () => {
    const wait = { ...events[1], kind: 'status', content: 'waiting_owner' }
    extraEvents.push({ ...wait, id: 'wait-a', event_seq: 3 }, { ...wait, id: 'wait-b', event_seq: 4 })
    api.listTeamInteractions.mockResolvedValue({ items: [], shared_approvals: [
      { ...sharedItem, call_id: 'call-1', event_id: 'wait-a', state: 'allowed' },
      { ...sharedItem, call_id: 'call-1', event_id: 'wait-b', state: 'pending',
        title: 'PRIVATE_TITLE', context: { command: 'PRIVATE_COMMAND' }, session: { id: 'PRIVATE_NATIVE' }, allowed_actions: [{ id: 'once' }] },
      { ...sharedItem, call_id: 'call-1', event_id: 'not-loaded', state: 'rejected' },
    ] })
    const { wrapper } = await render()
    const cards = [wrapper.get('#team-event-wait-a details .shared-approval'), wrapper.get('#team-event-wait-b .shared-approval')]
    expect(cards.map(card => card.get('[role="status"]').text())).toEqual(['已允许本次操作', '等待所有者审批'])
    expect(cards[1].get('strong').text()).toBe('Claude Code 审批')
    expect(wrapper.get('.messages > details .shared-approval').text()).toContain('已拒绝')
    expect(wrapper.findAll('.shared-approval button,.shared-approval a,.private-approval')).toHaveLength(0)
    expect(wrapper.html()).not.toContain('PRIVATE_')
    useLocale().setLocale('en')
    await flushPromises()
    expect(cards[1].text()).toContain('Awaiting owner approval')
  })

  test('orders mixed approved requests by creation and keeps a newer pending request below their folded reasons', async () => {
    const wait = { ...events[1], kind:'status', content:'waiting_owner' }
    extraEvents.push(...['w1','w2','w3'].map((id,i) => ({...wait,id,event_seq:3+i,created_at:`2026-10-16T02:00:0${i}Z`})))
    api.listTeamInteractions.mockResolvedValue({items:[
      {...ownerItem,event_id:'w3',item_id:'open'},
      {...ownerItem,event_id:'w2',item_id:'done',shared_state:'allowed',context:{command:'RAW',input:{description:'检查文档'}}},
    ],shared_approvals:[{...sharedItem,event_id:'w1',call_id:'call-1',state:'rejected'}]})
    const {wrapper} = await render()
    const history = wrapper.get('#team-event-w1 details')
    expect(history.attributes('open')).toBeUndefined()
    expect(history.get('summary').text()).toContain('×2')
    expect(history.findAll('[role="status"]').map(x=>x.text())).toEqual(['已拒绝本次操作','已允许本次操作'])
    expect(history.text()).toContain('检查文档')
    expect(history.text()).not.toContain('RAW')
    expect(wrapper.get('#team-event-w3 .private-approval').text()).toContain('private owner command')
  })

  test('uses owner receipt details for every terminal state and hides actions', async () => {
    const states = ['allowed', 'rejected', 'timed_out', 'expired', 'resolved', 'unknown', 'submitting']
    api.listTeamInteractions.mockResolvedValue({ items: states.map((state, index) =>
      ({ ...ownerItem, event_id: index === 0 ? 'e2' : 'missing', item_id: String(index), shared_state: state })) })
    const { wrapper } = await render()
    const labels = wrapper.findAll('.private-approval [role="status"]').map(el => el.text())
    expect(labels).toEqual(['已允许本次操作', '已拒绝本次操作', '已超时', '已过期', '已处理', '审批结果待确认', '提交中'])
    expect(wrapper.findAll('.private-approval button')).toHaveLength(0)
    expect(wrapper.findAll('.messages > .private-approval')).toHaveLength(2)
    const history = wrapper.get('.messages > details')
    expect(history.attributes('open')).toBeUndefined()
    expect(history.findAll('.private-approval')).toHaveLength(4)
  })

  test('preserves both cards on a transient read failure and enables decisions only after fresh state arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useWebSocket().connected.value = true
    const grants = { items: [ownerItem], shared_approvals: [sharedItem] }
    api.listTeamInteractions.mockResolvedValue(grants)
    const { wrapper } = await render()
    const owner = wrapper.get('.private-approval')
    const shared = wrapper.get('.shared-approval')
    api.listTeamInteractions.mockRejectedValueOnce(new TeamApiError(503, { error: { code: 'unavailable' } }))
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(owner.text()).toContain('private owner command')
    expect(owner.get('[role="status"]').text()).toBe('审批状态待刷新')
    expect(shared.get('[role="status"]').text()).toBe('审批状态待刷新')
    expect(owner.get('button').attributes('disabled')).toBeDefined()
    await owner.get('button').trigger('click')
    expect(api.actTeamInteraction).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(owner.get('button').attributes('disabled')).toBeUndefined()
    expect(shared.text()).toContain('等待所有者审批')
  })

  test.each([[401, 'invalid_token'], [403, 'team_access_denied'], [404, 'team_not_found'], [503, 'team_feature_disabled']] as const)(
    'removes both cards after authoritative %s %s, even if an older action later completes', async (status, code) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      useWebSocket().connected.value = true
      api.listTeamInteractions.mockResolvedValue({ items: [ownerItem], shared_approvals: [sharedItem] })
      const { wrapper } = await render()
      let finish!: () => void
      api.actTeamInteraction.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
      await wrapper.get('.private-approval button').trigger('click')
      api.listTeamInteractions.mockRejectedValueOnce(new TeamApiError(status, { error: { code } }))
      await vi.advanceTimersByTimeAsync(2000)
      await flushPromises()
      expect(wrapper.find('.team-approval').exists()).toBe(false)
      finish()
      await flushPromises()
      expect(api.listTeamInteractions).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).not.toContain('private owner command')
    })

  test.each(['capability', 'logout', 'scope', 'membership', 'mutation denial'])('invalidates earlier poll after %s', async change => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useWebSocket().connected.value = true
    const grants = { items: [ownerItem], shared_approvals: [sharedItem] }
    api.listTeamInteractions.mockResolvedValue(grants)
    const { wrapper, router } = await render()
    let finish!: (value: typeof grants) => void
    api.listTeamInteractions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(2000)
    if (change === 'capability') teamCapabilities.value.private_interactions_v2 = false
    if (change === 'logout') useAuth().accessToken.value = ''
    if (change === 'scope') await router.push('/team/ctm_1/session/css_other')
    if (change === 'membership') wrapper.findComponent({ name: 'TeamSessionBrowser' }).vm.$emit('updated', {
      ...teamSession, participants: [{ ...teamSession.participants[0], state: 'removed' }],
    })
    if (change === 'mutation denial') {
      api.actTeamInteraction.mockRejectedValueOnce(new TeamApiError(403, { error: { code: 'team_access_denied' } }))
      await wrapper.get('.private-approval button').trigger('click')
    }
    await flushPromises()
    expect(wrapper.find('.team-approval').exists()).toBe(false)
    finish(grants)
    await flushPromises()
    expect(wrapper.find('.team-approval').exists()).toBe(false)
  })

  test('previews Claude hook and channel approvals without displaying the full tool input', async () => {
    const requests = [
      { tool:'Edit', input:{ file_path:'src/hello.ts', old_string:'PRIVATE_EDIT_BODY', new_string:'PRIVATE_NEW_BODY' } },
      { tool:'Read', input:{ file_path:'docs/report.md', offset:20 } },
      { tool:'Bash', input:'npm test -- approval' },
      { tool:'Bash', input:{ command:'git status', env:{ token:'PRIVATE_TOKEN' } } },
      { description:'Apply patch', files:['lib/one.ts','lib/two.ts'] },
      { tool:'Tool', input:'x'.repeat(1400) + 'PRIVATE_SUFFIX' },
      { tool:'Opaque', input:{ nested:{token:'PRIVATE_NESTED'} } },
      { tool:'mcp__reader__webReader', input:'{"description":"核对来源","input":"PRIVATE_INPUT","output":"PRIVATE_OUTPUT"}' },
    ]
    api.listTeamInteractions.mockResolvedValue({items:requests.map((context, index) => ({
      item_id:'claude-'+index, revision:1, provider:'claude-code', kind:'approval', state:'open',
      title:'Claude Code approval', summary:'Personal session title', context, allowed_actions:[{id:'once'}],
    }))})
    const { wrapper } = await render()
    const previews = wrapper.findAll('.private-approval pre').map(el=>el.element.textContent)
    expect(previews.slice(0,5)).toEqual([
      'Edit\nsrc/hello.ts','Read\ndocs/report.md','Bash\nnpm test -- approval',
      'Bash\ngit status','Apply patch\nlib/one.ts\nlib/two.ts',
    ])
    expect(previews[5]).toHaveLength(1200)
    expect(previews[5]).toMatch(/…$/)
    expect(previews[6]).toBe('Opaque')
    expect(previews[7]).toBe('核对来源')
    expect(wrapper.text()).not.toContain('PRIVATE_')
    expect(wrapper.text()).not.toContain('Personal session title')
  })
  test('skips private polling when unsupported and keeps the authorized native route', async () => {
    teamCapabilities.value.private_interactions_v2 = false
    calls.value = [{id:'call-1',event_id:'e1',offer_id:'offer-1',native_session_id:'older-native',state:'accepted',outcome:'waiting_owner'}]
    const { wrapper, router } = await render()
    expect(api.listTeamInteractions).not.toHaveBeenCalled()
    await wrapper.get('#team-event-e1 .call-status a').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/session/older-native')
    expect(router.currentRoute.value.query).toEqual({team:'ctm_1',return_team_session:'css_1'})
  })
  test('keeps the actively read group message when cold backfill finishes', async () => {
    sessionLoading.value = true
    const { wrapper } = await render()
    const pane = wrapper.get('.messages')
    const stream = pane.element as HTMLElement
    Object.defineProperties(stream, {scrollHeight:{value:3200},clientHeight:{value:600}})
    setScopedReadingPosition({type:'team',teamId:'ctm_1'},'css_1',55)
    stream.scrollTop = 640
    await pane.trigger('wheel', {deltaY:-200})
    await pane.trigger('scroll')
    sessionLoading.value = false
    await flushPromises()
    expect(stream.scrollTop).toBe(640)
    wrapper.unmount()
  })
  test.each([['', 240], ['?from_native=1', 3200]] as const)('restores the reading position or opens the newest message after loading %s', async (query, expected) => {
    sessionLoading.value = true
    const { wrapper } = await render(undefined, query)
    const stream = wrapper.get('.messages').element as HTMLElement
    Object.defineProperty(stream, 'scrollHeight', { value: 3200 })
    setScopedReadingPosition({ type: 'team', teamId: 'ctm_1' }, 'css_1', 240)
    sessionLoading.value = false
    await flushPromises()
    expect(stream.scrollTop).toBe(expected)
  })
  test('merges repeated activities and animates only the latest activity of a call', async () => {
    for (const [i, content] of ['thinking', 'reading_files', 'thinking'].entries()) {
      extraEvents.push({ ...events[1], id: 'activity-' + i, event_seq: i + 3, kind: 'status', content })
    }
    const { wrapper } = await render()
    const rows = wrapper.findAll('.status .system-event > span:first-of-type').map(row => row.text())
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/Codex.*正在思考/)
    expect(rows[1]).toMatch(/Codex.*读取文件/)
    expect(wrapper.get('.active-activity').text()).toContain('×2')
  })
  test('shows the conclusion and settles the last grouped tool hint with its latest time', async () => {
    const tool = {...events[1], kind:'status', content:'using_tool'}
    extraEvents.push({...tool, id:'tool-1', event_seq:3}, {...tool, id:'tool-2', event_seq:4, created_at:'2026-10-16T02:00:04Z'},
      {...events[1], id:'trace', event_seq:5, content:'{"tool":"webReader","input":"PRIVATE_INPUT","output":"PRIVATE_OUTPUT"}'},
      {...events[1], id:'answer', event_seq:6, content:'已核实结论。'},
      {...tool, id:'done', event_seq:7, content:'completed'},
      {...events[0], id:'quote', event_seq:8, content:'查看结论', reference:{event_id:'answer',event_seq:6}})
    const {wrapper} = await render()
    const hint = wrapper.get('#team-event-tool-1 .system-event')
    expect(hint.text()).toMatch(/工具调用.*已完成.*×2/)
    expect(hint.get('time').attributes('datetime')).toBe('2026-10-16T02:00:04Z')
    expect(wrapper.find('.active-activity').exists()).toBe(false)
    expect(wrapper.get('.agent_message .md-prose').text()).toContain('已核实结论。')
    expect(wrapper.get('#team-event-quote .reference').text()).toContain('已核实结论。')
    expect(wrapper.get('.messages').text()).not.toMatch(/PRIVATE_|webReader/)
  })

  test('renders historical references with the original author and text, including unavailable history', async () => {
    extraEvents.push(
      { ...events[0], id: 'reply', event_seq: 3, content: 'Reply body', reference: { event_id: 'e1', event_seq: 1 } },
      { ...events[0], id: 'missing-reply', event_seq: 4, content: 'Older reply', reference: { event_id: 'missing', event_seq: 0 } },
    )
    const { wrapper } = await render()
    expect(wrapper.find('#team-event-reply .reference').text()).toBe('Me · Please review')
    expect(wrapper.find('#team-event-missing-reply .reference').text()).toBe('引用的消息尚未加载')
    expect(wrapper.find('.title-copy').text()).toContain('Alpha ·')
    wrapper.unmount()
  })

  test.each([
    ['start_fail', 'Agent 启动失败，请主机所有者检查运行环境'],
    ['codex_project_skills_invalid', '项目技能目录检查失败，请主机所有者检查技能文件及链接'],
  ])('explains %s without exposing host paths', async (outcome, expected) => {
    calls.value = [{ id: 'call-1', event_id: 'e1', offer_id: 'offer-1', state: 'failed', outcome }]
    const { wrapper } = await render()
    expect(wrapper.text()).toContain(expected)
  })

  test('immediately updates the open detail after sidebar archive and ignores other sessions', async () => {
    const { wrapper } = await render()
    const browser = wrapper.findComponent({ name: 'TeamSessionBrowser' })
    browser.vm.$emit('updated', { ...teamSession, id: 'css_other', state: 'archived' })
    await flushPromises()
    expect(wrapper.text()).toContain('群聊')
    browser.vm.$emit('updated', { ...teamSession, state: 'archived', revision: 3 })
    await flushPromises()
    expect(wrapper.text()).toContain('已归档')
    wrapper.unmount()
  })

  test('explains unsupported shared Memory injection without displaying runtime details', async () => {
    calls.value = [{ id: 'call-1', event_id: 'e1', offer_id: 'offer-1', state: 'failed', outcome: 'memory_adapter_unsupported' }]
    const { wrapper } = await render()
    expect(wrapper.text()).toContain('当前 Agent 不支持共享 Memory 注入')
    expect(wrapper.text()).not.toContain('unsupported_adapter')
  })
  test('renders interleaved streaming chunks as one reply per call', async () => {
    extraEvents.push(
      { ...events[1], id: 'other', event_seq: 3, call_id: 'call-2', author_offer_id: 'offer-2', content: 'Other' },
      { ...events[1], id: 'chunk', event_seq: 4, content: ' completely' },
    )
    const { wrapper } = await render()
    expect(wrapper.findAll('article.agent_message')).toHaveLength(2)
    expect(wrapper.findAll('article.agent_message')[0].text()).toContain('Reviewed completely')
  })

  test('shows manual unknown and failed calls without exposing another owner native session', async () => {
    calls.value = [
      { id: 'call-1', event_id: 'e1', offer_id: 'offer-1', state: 'uncertain', outcome: 'daemon_disconnected' },
      { id: 'call-2', event_id: 'e1', offer_id: 'offer-2', state: 'failed', outcome: 'failed' },
    ]
    const { wrapper } = await render()
    expect(wrapper.text()).toContain('结果未知')
    expect(wrapper.text()).toContain('执行失败')
    expect(wrapper.text()).toContain('请勿重复发送')
    expect(wrapper.html()).not.toContain('/session/native-2')
  })
  test('copies the full ID and shows success in both the header and its open action list', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const { wrapper } = await render(document.body)
    await wrapper.get('.session-more-trigger').trigger('click')
    const copy = document.querySelectorAll<HTMLButtonElement>('.workspace-action-list .action-item')
    copy[copy.length - 1].click()
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('css_1')
    expect(copy[copy.length - 1].textContent).toContain('已复制')
    expect(wrapper.get('.session-id-box button').attributes('title')).toBe('已复制')
    writeText.mockRestore()
  })
  test('omits the owner only for the creator viewing a group of their own agents', async () => {
    extraEvents.push({ ...events[1], id: 'other-reply', event_seq: 3, author_offer_id: 'offer-2' })
    const { wrapper } = await render()
    const browser = wrapper.findComponent({ name: 'TeamSessionBrowser' })
    const update = async (creator: number, bindings: object[]) => {
      browser.vm.$emit('updated', { ...teamSession, creator_user_id: creator, agent_bindings: bindings })
      await flushPromises()
    }
    const [mine, other] = teamSession.agent_bindings
    const author = () => wrapper.get('#team-event-e2 .event-meta > span').text()
    await update(7, [mine, { ...other, state: 'revoked' }])
    expect(author()).toBe('Codex · Build Mac')
    expect(wrapper.get('.agent-chip').text()).toBe('Codex · Build Mac')
    const input = wrapper.get<HTMLTextAreaElement>('textarea')
    await input.setValue('@Build')
    await wrapper.get('[data-kind=agent]').trigger('click')
    expect(input.element.value).toBe('@Codex · Build Mac ')
    const otherAuthor = () => wrapper.get('#team-event-other-reply .event-meta > span').text()
    expect(otherAuthor()).toBe('Claude Code · 成员 8 · mini.local')
    await update(8, [other])
    expect(otherAuthor()).toBe('Claude Code · 成员 8 · mini.local')
    await update(7, [mine, { ...other, availability: 'offline' }])
    expect(author()).toBe('Codex · Me · Build Mac')
    await update(7, [])
    expect(author()).toBe('Codex · Me · Build Mac')
  })

  test('sends a targeted reply through the shared-session event path', async () => {
    const { wrapper } = await render()
    const composer = wrapper.get<HTMLTextAreaElement>('[data-testid="team-session-composer"]')
    await composer.setValue('@')
    expect(wrapper.get('#team-event-e2 .event-meta > span').text()).toBe('Codex · Me · Build Mac')
    expect(wrapper.findAll('[data-kind=agent]').map(row => row.text())).toEqual([
      expect.stringContaining('Codex · Me · Build Mac'), expect.stringContaining('mini.local'),
    ])
    await composer.setValue('@Build')
    await wrapper.get('[role="option"]').trigger('click')
    expect(composer.element.value).toBe('@Codex · Me · Build Mac ')
    await wrapper.get('.event-actions button[aria-label="消息操作"]').trigger('click')
    const quote=Array.from(document.querySelectorAll<HTMLButtonElement>('.post-options button')).find(button=>button.textContent?.trim()==='引用')
    expect(quote).toBeDefined()
    quote!.click()
    await flushPromises()
    await wrapper.get('[data-testid="team-session-composer"]').setValue(wrapper.get<HTMLTextAreaElement>('textarea').element.value + 'Follow up')
    await wrapper.get('[data-testid="team-session-send"]').trigger('click')
    expect(sendMessage).toHaveBeenCalledWith({ targetMode: 'offers', targetOfferIDs: ['offer-1'], referenceEventID: 'e1' })
    await flushPromises()
    await wrapper.get('[data-testid="team-session-composer"]').setValue('普通群聊')
    await wrapper.get('[data-testid="team-session-send"]').trigger('click')
    expect(sendMessage).toHaveBeenLastCalledWith({targetMode:'discussion',targetOfferIDs:[],referenceEventID:null})
  })

  test('only exposes native sessions owned by the current user', async () => {
    const { wrapper } = await render()
    await wrapper.findAll('.people-strip button').find(button => button.text().includes('位参与者'))!.trigger('click')
    const links = Array.from(document.querySelectorAll('[data-testid="team-session-participants"] a'))
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toContain('/session/native-1')
    expect(wrapper.text()).not.toContain('native-2')
  })

  test('focuses side panels, closes them with Escape, and restores opener focus', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const { wrapper } = await render(host)
    const opener = wrapper.get<HTMLButtonElement>('.materials-button')
    opener.element.focus()
    await opener.trigger('click')
    await flushPromises()
    const panel = new DOMWrapper(document.querySelector('.workspace-action-list')!)
    expect(document.activeElement).toBe(panel.get('header button').element)
    await panel.trigger('keydown', { key: 'Escape' })
    expect(document.querySelector('[data-testid="team-context-panel"]')).toBeNull()
    expect(document.activeElement).toBe(opener.element)
  })
  test('opens the exact historical Context version as read-only', async()=>{
    api.getTeamContext.mockResolvedValue({version:1,revision:1,goal:'Historical goal',consensus:[],open_questions:[],references:[]})
    const {wrapper}=await render()
    await wrapper.findAll('.context-receipt').find(button=>button.text()==='Context v1')!.trigger('click');await flushPromises()
    expect(api.getTeamContext).toHaveBeenCalledWith('css_1',1)
    const panel = new DOMWrapper(document.querySelector('[data-testid="team-context-panel"]')!)
    expect(panel.text()).toContain('Historical goal')
    expect(panel.find('.context-editor').exists()).toBe(false)
  })

})

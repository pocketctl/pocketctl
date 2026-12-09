import { useLocale } from '../../composables/useLocale'
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { computed, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import View from '../TeamSessionDetail.vue'

// Compile the view during module collection, outside the first test's timeout.
// Always unmount, including when an assertion fails or a test times out.
enableAutoUnmount(afterEach)

const sendMessage = vi.hoisted(() => vi.fn())
const extraEvents: any[] = []
const calls = ref<any[]>([])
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

vi.mock('../../composables/useAuth', () => ({ useAuth: () => ({ user: ref({ id: 7 }), accessToken: ref('token') }) }))
vi.mock('../../composables/useTeamSession', () => ({ useTeamSession: () => {
  const session = ref<any>({ ...teamSession, agent_bindings: teamSession.agent_bindings.map(item => ({ ...item })) })
  return {
    pendingMessages:ref([]),retryMessage:vi.fn(),reconcileMessage:vi.fn(),markRead:vi.fn(async()=>{}),
    session, calls, events: ref([...events, ...extraEvents].map(event => ({ ...event }))), context: ref(null), draft: ref(''), loading: ref(false), sending: ref(false), error: ref(''),
    readOnlyReason: computed(() => ''), canSend: computed(() => true), sendMessage,
  }
} }))
vi.mock('../../composables/useTeamAccess', async()=>{const {ref}=await import('vue');return {useTeamAccess:()=>({capabilities:ref({writes_enabled:true})})}})
const api = vi.hoisted(() => ({ listTeamInteractions:vi.fn(async()=>({items:[]})),actTeamInteraction:vi.fn(), getTeamContext:vi.fn(), listTeamAgentCandidates: vi.fn(async()=>[]), listTeams: vi.fn(), listTeamMembers: vi.fn(), listTeamAgentOffers: vi.fn(), listTeamSessions: vi.fn(), updateTeamSession: vi.fn() }))
vi.mock('../../services/teamClient', async original => ({ ...await original<typeof import('../../services/teamClient')>(), ...api }))
vi.mock('../../services/teamDeliveryClient', async original => ({
  ...await original<typeof import('../../services/teamDeliveryClient')>(),
  getSessionDeliveryCards: vi.fn(async () => ({team_id:'ctm_1',team_session_id:'css_1',items:[],next_cursor:null})),
}))

async function render(attachTo?: HTMLElement) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/team/:teamId/session/:id', name: 'team-session', component: View },
    { path: '/team/:teamId/sessions', name: 'team-sessions', component: { template: '<div />' } },
    { path: '/sessions', component: { template: '<div />' } },
    { path: '/session/:id', component: { template: '<div />' } },
  ] })
  await router.push('/team/ctm_1/session/css_1'); await router.isReady()
  const wrapper = mount(View, { attachTo, global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

beforeEach(() => {
  useLocale().setLocale('zh')
  extraEvents.length = 0; calls.value = []
  vi.clearAllMocks(); sendMessage.mockResolvedValue(true)
  api.listTeams.mockResolvedValue([{ id: 'ctm_1', name: 'Alpha' }])
  api.listTeamMembers.mockResolvedValue([{ id: 'm1', team_id: 'ctm_1', user_id: 7, display_label: 'Me', state: 'active', revision: 1, joined_at: '', ended_at: null }])
  api.listTeamAgentOffers.mockResolvedValue(teamSession.agent_bindings.map(binding => ({ id: binding.offer_id, provider: binding.provider, daemon_id: binding.daemon_id, managed_callable: true })))
  api.listTeamSessions.mockResolvedValue([teamSession])
})
afterEach(() => { document.body.innerHTML = '' })

describe('team session detail', () => {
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
      expect(wrapper.find(`#team-event-${id} .reference`).text()).toBe('Codex · Reviewed completely')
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
  test('sends a targeted reply through the shared-session event path', async () => {
    const { wrapper } = await render()
    await wrapper.get('[data-testid="team-session-composer"]').setValue('@d1')
    await wrapper.get('[role="option"]').trigger('click')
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

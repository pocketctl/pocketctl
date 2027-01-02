import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { reactive, ref } from 'vue'
import SessionDetail from '../SessionDetail.vue'
import * as organization from '../../services/sessionOrganization'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (message: any) => void>(),
  route: null as any,
  push: vi.fn(), replace: vi.fn(), send: vi.fn(() => true),
}))
vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(), useRoute: () => mocks.route, useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }))
vi.mock('../../composables/useWebSocket', () => ({
  useWebSocket: () => ({
    connected: ref(true), reconnecting: ref(false), connect: vi.fn(), send: mocks.send,
    sendUserMessage: vi.fn(() => true),
    onEvent: (type: string, handler: (message: any) => void) => {
      if (typeof type === 'string') mocks.handlers.set(type, handler)
      return vi.fn()
    },
  }),
}))
vi.mock('../../composables/useLocale', () => ({ useLocale: () => ({ t: (key: string) => key, locale: ref('zh') }) }))
vi.mock('../../composables/useResponsiveLayout', () => ({ useResponsiveLayout: () => ({ isMobile: ref(false) }) }))
vi.mock('../../composables/useSessionRename', () => ({ useSessionRename: () => ({
  renamingId: ref(''), renameInput: ref(''), startRename: vi.fn(), commitRename: vi.fn(), cancelRename: vi.fn(),
}) }))

const sessions = [
  { session_id: 's1', daemon_id: 'h1', hostname: 'MacBook', daemon_online: true, title: 'Current session', agent_type: 'codex', status: 'completed' },
  { session_id: 's2', daemon_id: 'h2', hostname: 'Server', daemon_online: false, title: 'Remote session', agent_type: 'claude-code', status: 'completed' },
]
let wrapper: ReturnType<typeof shallowMount>
async function openPage(query: Record<string, string> = {}) {
  mocks.route = reactive({ params: { id: 's1' }, query })
  wrapper = shallowMount(SessionDetail, { attachTo: document.body })
  mocks.handlers.get('session_list')!({ sessions: sessions.map(s => ({ ...s })) })
  mocks.handlers.get('daemon_list')!({ daemons: [
    { daemon_id: 'h1', hostname: 'MacBook', online: true },
    { daemon_id: 'h2', hostname: 'Server', online: false },
    { daemon_id: 'h3', hostname: 'Empty host', online: true },
  ] })
  await flushPromises()
}
async function chooseHost(id: string) {
  await wrapper.get('.host-filter-trigger').trigger('click')
  await wrapper.get(`[data-host-filter="${id}"]`).trigger('click')
}
beforeEach(() => {
  mocks.handlers.clear()
  vi.clearAllMocks()
  // Most cases exercise the WebSocket fallback while project organization is unavailable.
  vi.spyOn(organization, 'listProjects').mockRejectedValue(new Error('no organization fixture'))
  vi.spyOn(organization, 'markSessionSeen').mockResolvedValue({ seen: true })
  vi.spyOn(organization, 'getSessionSummary').mockRejectedValue(new Error('no summary fixture'))
})
afterEach(() => { wrapper?.unmount(); vi.restoreAllMocks() })

describe('SessionDetail host filtering', () => {
  test('H01 H02 paged search can open remote rows, stale completions cannot replace a newer query', async()=>{
    let finish!: (page:any)=>void
    const old=new Promise<any>(resolve=>{finish=resolve})
    const page=(id:string)=>({sessions:[{...sessions[0],session_id:id,title:id}],has_more:false,next_cursor:null,revision:0,order_mode:'activity' as const})
    vi.spyOn(organization,'listOrganizedSessions').mockImplementation(opts=>opts.q==='slow' ? old : Promise.resolve(page('remote-31')))
    vi.spyOn(organization,'organizationRequest').mockResolvedValue({session_ids:[]})
    await openPage()
    await wrapper.get('.session-search-toggle').trigger('click')
    await wrapper.get('.session-browser-search input').setValue('slow')
    await new Promise(resolve=>setTimeout(resolve,270))
    await wrapper.get('.session-browser-search input').setValue('remote-31')
    await new Promise(resolve=>setTimeout(resolve,270))
    finish(page('remote-6'));await flushPromises()
    expect(wrapper.find('[data-session-row="remote-6"]').exists()).toBe(false)
    await wrapper.get('[data-session-row="remote-31"]').trigger('click')
    expect(mocks.push).toHaveBeenCalledWith('/session/remote-31')
  })
  test('keeps host scope available when the personal account has only one host', async () => {
    await openPage()
    mocks.handlers.get('session_list')!({ sessions: [sessions[0]] })
    mocks.handlers.get('daemon_list')!({ daemons: [{ daemon_id: 'h1', hostname: 'MacBook', daemon_online: true }] })
    await flushPromises()
    await chooseHost('h1')
    expect(wrapper.get('.host-filter-trigger').text()).toContain('MacBook')
    await chooseHost('')
    expect(wrapper.find('.host-filter-trigger').exists()).toBe(true)
    expect(wrapper.get('.host-filter-trigger').text()).toContain('session.host_filter_all')
  })
  test('searches titles while retaining the current conversation and draft route', async () => {
    await openPage()
    const initialReplayCount = mocks.send.mock.calls.filter((args: any[]) => args[0]?.type === 'replay').length
    await wrapper.get('.session-search-toggle').trigger('click')
    await wrapper.get('.session-browser-search input').setValue('REMOTE')
    expect(wrapper.findAll('.session-list-item')).toHaveLength(1)
    expect(wrapper.get('.session-list').text()).toContain('Remote session')
    expect(wrapper.get('.session-toolbar-host').text()).toContain('MacBook')
    expect(wrapper.find('.session-filter-notice').exists()).toBe(true)
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.send.mock.calls.filter((args: any[]) => args[0]?.type === 'replay')).toHaveLength(initialReplayCount)
    await wrapper.get('.session-filter-notice button').trigger('click')
    expect(wrapper.get('.session-browser-search input').element).toHaveProperty('value', '')
    expect(wrapper.find('.session-filter-notice').exists()).toBe(false)
  })
  test('uses Relay host connectivity and keeps live updates across session refreshes', async () => {
    await openPage()
    mocks.handlers.get('daemon_list')!({ daemons: [
      { daemon_id: 'h1', hostname: 'MacBook', daemon_online: true },
      { daemon_id: 'h2', hostname: 'Server', daemon_online: false },
      { daemon_id: 'h3', hostname: 'Empty host', status: 'online' },
    ] })
    await wrapper.get('.host-filter-trigger').trigger('click')
    const online = (id: string) => wrapper.get(`[data-host-filter="${id}"] .status-dot`).classes().includes('online')
    expect(online('h1')).toBe(true)
    expect(online('h2')).toBe(false)
    expect(online('h3')).toBe(true)
    mocks.handlers.get('daemon_status')!({ daemon_id: 'h1', status: 'offline' })
    mocks.handlers.get('daemon_status')!({ daemon_id: 'h2', status: 'online' })
    await flushPromises()
    expect(online('h1')).toBe(false)
    expect(online('h2')).toBe(true)
    mocks.handlers.get('session_list')!({ sessions: sessions.map(s => ({ ...s, daemon_online: s.daemon_id === 'h1' })) })
    await flushPromises()
    expect(online('h1')).toBe(false)
    expect(online('h2')).toBe(true)
    mocks.handlers.get('daemon_list')!({ daemons: [
      { daemon_id: 'h1', hostname: 'MacBook', daemon_online: true },
      { daemon_id: 'h2', hostname: 'Server', daemon_online: false },
    ] })
    await flushPromises()
    expect(online('h1')).toBe(true)
    expect(online('h2')).toBe(false)
  })

  test('filters the list without changing the current host, connectivity, or replay', async () => {
    await openPage()
    expect(wrapper.findAll('.session-list-item')).toHaveLength(2)
    const replayCount = () => mocks.send.mock.calls.filter((args: any[]) => args[0]?.type === 'replay').length
    const initialReplayCount = replayCount()
    await chooseHost('h2')
    expect(wrapper.findAll('.session-list-item')).toHaveLength(1)
    expect(wrapper.get('.session-list').text()).toContain('Remote session')
    expect(wrapper.get('.session-toolbar-host').text()).toContain('MacBook')
    expect(wrapper.find('.banner-warning').exists()).toBe(false)
    const notice = wrapper.get('.session-filter-notice')
    expect(notice.text()).toContain('session.host_filter_retained')
    expect(notice.element.previousElementSibling).toBe(wrapper.get('.chat-toolbar').element)
    expect(notice.element.parentElement).toBe(wrapper.get('.chat-area').element)
    expect(wrapper.get('.chat-messages').element.contains(notice.element)).toBe(false)
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(replayCount()).toBe(initialReplayCount)
    await wrapper.get('.session-filter-notice button').trigger('click')
    expect(wrapper.get('.session-list').text()).toContain('Current session')
    expect(wrapper.find('.session-filter-notice').exists()).toBe(false)
  })

  test('keeps all hosts selected after updates and preserves all-host scope when opening another session', async () => {
    await openPage({ host: 'h1' })
    expect(wrapper.findAll('.session-list-item')).toHaveLength(1)
    await chooseHost('')
    mocks.handlers.get('session_list')!({ sessions: [...sessions] })
    mocks.route.params.id = 's2'
    await flushPromises()
    expect(wrapper.findAll('.session-list-item')).toHaveLength(2)
    expect(wrapper.get('.host-filter-trigger').text()).toContain('session.host_filter_all')
    expect(wrapper.get('.session-toolbar-host').text()).toContain('Server')
    expect(wrapper.find('.banner-warning').exists()).toBe(true)
    expect(wrapper.findAll('.banner-warning[role=status]')).toHaveLength(1)
    expect(wrapper.find('.chat-messages .banner-warning').exists()).toBe(false)
  })

  test('combines agent scope, resets unavailable agents, and exposes hosts with no sessions', async () => {
    await openPage()
    await wrapper.get('.agent-filter-popover .agent-filter-trigger').trigger('click')
    await wrapper.get('[data-agent-filter="codex"]').trigger('click')
    expect(wrapper.findAll('.session-list-item')).toHaveLength(1)
    await chooseHost('h2')
    expect(wrapper.get('.session-list').text()).toContain('Remote session')
    expect(wrapper.get('.agent-filter-popover .agent-filter-trigger').text()).toContain('session.agent_filter_all')
    await chooseHost('h3')
    expect(wrapper.findAll('.session-list-item')).toHaveLength(0)
    expect(wrapper.get('.session-list .host-filter-empty').text()).toContain('session.host_filter_empty')
    await wrapper.get('.session-list .host-filter-empty button').trigger('click')
    expect(wrapper.findAll('.session-list-item')).toHaveLength(2)
  })

  test('searches names and IDs, closes with Escape/outside click, and keeps menus mutually exclusive', async () => {
    await openPage()
    await wrapper.get('.host-filter-trigger').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('.host-filter-search').element)
    await wrapper.get('.host-filter-search').setValue('SERVER')
    expect(wrapper.findAll('[data-host-filter]')).toHaveLength(1)
    await wrapper.get('.host-filter-search').setValue('h3')
    expect(wrapper.get('[data-host-filter]').text()).toContain('Empty host')
    await wrapper.get('.host-filter-search').setValue('missing')
    expect(wrapper.findAll('[data-host-filter]')).toHaveLength(0)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('.host-filter-menu').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('.host-filter-trigger').element)
    await wrapper.get('.host-filter-trigger').trigger('click')
    await wrapper.get('.agent-filter-popover .agent-filter-trigger').trigger('click')
    expect(wrapper.find('.host-filter-menu').exists()).toBe(false)
    await wrapper.get('.host-filter-trigger').trigger('click')
    expect(wrapper.find('.agent-filter-popover .agent-filter-menu').exists()).toBe(false)
    document.body.click()
    await flushPromises()
    expect(wrapper.find('.host-filter-menu').exists()).toBe(false)
  })
})


describe('personal session sidebar in-progress group', () => {
  const state = (session_id: string, status: string, project_id: string | null = null) => ({
    ...sessions[0], session_id, title: session_id, project_id, status,
  })
  const row = (id: string) => wrapper.get(`[data-session-row="${id}"]`)
  const ids = () => wrapper.findAll('.session-list-item').map(element => element.attributes('data-session-row'))

  test('retains the row under the pointer and keyboard focus across a completion and opens the original ID', async () => {
    await openPage()
    const active = ['A', 'B', 'C'].map(id => state(id, 'running'))
    const emit = (rows: typeof active) => mocks.handlers.get('session_list')!({ sessions: rows })
    emit(active)
    await flushPromises()
    expect(ids()).toEqual(['A', 'B', 'C'])
    expect(wrapper.get('.progress-section-label').text()).toContain('3')
    await row('B').trigger('pointerover', { pointerType: 'mouse' })
    const done = state('A', 'completed')
    emit([state('C', 'retry'), active[1], done])
    await flushPromises()
    expect(ids()).toEqual(['A', 'B', 'C'])
    expect(row('A').text()).toContain('session.status.completed')
    await row('B').trigger('click')
    expect(mocks.push).toHaveBeenLastCalledWith('/session/B')
    expect(ids()).toEqual(['B', 'C', 'A'])
    emit([active[0], active[2], active[1]])
    await flushPromises()
    expect(ids()).toEqual(['B', 'C', 'A'])
    const keyboardTarget = row('C').element as HTMLElement
    keyboardTarget.focus()
    emit([active[2], active[0], state('B', 'idle')])
    await flushPromises()
    expect(ids()).toEqual(['B', 'C', 'A'])
    await row('C').trigger('keydown', { key: 'Enter' })
    expect(mocks.push).toHaveBeenLastCalledWith('/session/C')
    expect(ids()).toEqual(['C', 'A', 'B'])
    mocks.handlers.get('session_list')!({ daemon_id: 'h2', sessions: [], has_more: true })
    await flushPromises()
    expect(ids()).toEqual(['C', 'A', 'B'])
    const old = row('A')
    mocks.handlers.get('session_deleted')!({ session_id: 'A' })
    await old.trigger('click')
    expect(mocks.push).toHaveBeenLastCalledWith('/session/C')
    expect(ids()).not.toContain('A')
  })

  test('includes collapsed and later-page sessions once and restores manual order after completion', async () => {
    const lower = state('first', 'completed', 'p')
    const later = { ...state('later', 'waiting_question', 'p'), pinned: true }
    const project = { id: 'p', name: 'Project', count: 2, revision: 0, sort_position: 0, order_mode: 'manual' as const }
    vi.spyOn(organization, 'listProjects').mockResolvedValue({ projects: [project], archived_count: 0, ungrouped_count: 0,
      project_order_revision: 0, ungrouped_revision: 0, ungrouped_order_mode: 'manual' })
    vi.spyOn(organization, 'listOrganizedSessions').mockImplementation(async options => ({
      sessions: options.bucket === 'p' ? options.cursor ? [later] : [lower] : [],
      has_more: options.bucket === 'p' && !options.cursor, next_cursor: options.bucket === 'p' && !options.cursor ? 'page-2' : null,
      revision: 0, order_mode: 'manual',
    }))
    await openPage()
    mocks.handlers.get('session_list')!({ sessions: [lower, later] })
    await flushPromises()
    expect(ids()).toEqual(['later', 'first'])
    expect(row('later').attributes('draggable')).toBe('false')
    expect(row('later').find('session-pin-badge-stub').exists()).toBe(true)
    expect(row('later').element.compareDocumentPosition(wrapper.get('[data-list-entry="projectsLabel-projects"]').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await wrapper.get('.project-toggle').trigger('click')
    expect(ids()).toEqual(['later'])
    await wrapper.get('.project-toggle').trigger('click')
    await wrapper.get('[data-project-load-more="p"]').trigger('click')
    expect(ids()).toEqual(['later', 'first'])
    mocks.handlers.get('session_status')!({ session_id: 'later', status: 'completed' })
    await flushPromises()
    expect(ids()).toEqual(['first', 'later'])
    expect(row('later').classes()).toContain('in-project')
    expect(row('later').attributes('draggable')).toBe('true')
    expect(wrapper.find('.progress-section-label').exists()).toBe(false)
  })
})

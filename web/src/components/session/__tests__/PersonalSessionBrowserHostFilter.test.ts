import { useLocale } from '../../../composables/useLocale'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import PersonalSessionBrowser from '../PersonalSessionBrowser.vue'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (message: any) => void>(),
  send: vi.fn(() => true),
  listProjects: vi.fn(),
  listOrganizedSessions: vi.fn(),
}))
vi.mock('../../../composables/useAuth', () => ({
  useAuth: () => ({ user: ref({ id: 8801 }) }),
}))
vi.mock('../../../composables/useSessionBrowserFilters', async () => {
  const { reactive } = await import('vue')
  return { useSessionBrowserFilters: () => reactive({ host: '', agent: '', query: '', archived: false, searchOpen: false }) }
})
vi.mock('../../../composables/useWebSocket', () => ({
  useWebSocket: () => ({ connect: vi.fn(), send: mocks.send,
    onEvent: (name: string, handler: (message: any) => void) => {
      mocks.handlers.set(name, handler)
      return vi.fn()
    },
  }),
}))
vi.mock('../../../services/teamClient', () => ({ listTeams: vi.fn(async () => []) }))
vi.mock('../../../services/sessionOrganization', () => ({
  listProjects: mocks.listProjects, listOrganizedSessions: mocks.listOrganizedSessions,
}))

const sessions = [
  ...Array.from({ length: 34 }, (_, i) => ({ session_id: `mac-${i}`, title: `Mac ${i}`, daemon_id: 'mac', hostname: 'Mac', agent_type: 'claude-code', status: 'completed' })),
  { session_id: 'remote-1', title: 'Remote session', daemon_id: 'remote', hostname: 'Remote', daemon_online: false, agent_type: 'codex', status: 'completed' },
]
let wrapper: ReturnType<typeof shallowMount>
beforeEach(() => {
  useLocale().setLocale('zh')
  mocks.handlers.clear()
  vi.clearAllMocks()
  mocks.listProjects.mockImplementation(async (host?: string) => ({ projects: [], ungrouped_count: host === 'remote' ? 1 : 34, archived_count: 0, project_order_revision: 0 }))
  mocks.listOrganizedSessions.mockImplementation(async ({ daemonId }: { daemonId?: string }) => ({
    sessions: sessions.filter(s => !daemonId || s.daemon_id === daemonId).slice(0, 30), next_cursor: null, revision: 0,
  }))
})
afterEach(() => wrapper?.unmount())
async function openPage(snapshot: any[] = sessions) {
  wrapper = shallowMount(PersonalSessionBrowser, {
    attachTo: document.body,
    global: { stubs: { RouterLink: { name: 'RouterLink', props: ['to'], template: '<a><slot /></a>' } } },
  })
  mocks.handlers.get('daemon_list')!({ daemons: [{ daemon_id: 'mac', hostname: 'Mac', daemon_online: true }] })
  mocks.handlers.get('session_list')!({ sessions: snapshot })
  await flushPromises()
}
async function selectHost(id: string) {
  await wrapper.get('.host-trigger').trigger('click')
  await wrapper.get(`[data-host-filter="${id}"]`).trigger('click')
  await flushPromises()
}

test('does not publish a zero count while the first personal snapshot is pending', async () => {
  wrapper = shallowMount(PersonalSessionBrowser)
  expect(wrapper.get('header small').text()).not.toMatch(/^0 个会话/)
  expect(wrapper.find('.archive span').exists()).toBe(false)
  mocks.handlers.get('session_list')!({daemon_id:'mac', sessions: []})
  await flushPromises()
  expect(wrapper.get('header small').text()).not.toMatch(/^0 个会话/)
  mocks.handlers.get('session_list')!({sessions: []})
  await flushPromises()
  expect(wrapper.get('.archive span').text()).toBe('0')
  expect(wrapper.get('header small').text()).toMatch(/^0 个会话/)
})

test('retains the personal host selector with one host and reports full counts beyond the first page', async () => {
  await openPage(sessions.filter(s => s.daemon_id === 'mac'))
  expect(wrapper.get('header small').text()).toContain('34')
  await wrapper.get('.host-trigger').trigger('click')
  expect(wrapper.get('[data-host-filter="mac"] .filter-count').text()).toBe('34')
  expect(wrapper.get('[data-host-filter=""] .filter-count').text()).toBe('34')
  expect(wrapper.get('[data-host-filter="mac"] .dot').classes()).toContain('online')
  await wrapper.get('[data-host-filter="mac"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('.host-trigger').text()).toContain('Mac')
  expect(mocks.listProjects).toHaveBeenLastCalledWith('mac')
  expect(mocks.listOrganizedSessions).toHaveBeenLastCalledWith(expect.objectContaining({ daemonId: 'mac' }))
  expect(wrapper.findComponent({ name: 'RouterLink' }).props('to')).toEqual({ path: '/session/mac-0', query: { host: 'mac' } })
})

test('keeps offline personal session hosts and all-host counts while filtering and resets unavailable agents', async () => {
  await openPage()
  await wrapper.get('.agent-filter-popover .filter-trigger').trigger('click')
  await wrapper.findAll('[role="menuitemradio"]').find(el => el.text().includes('Claude Code'))!.trigger('click')
  await selectHost('remote')
  expect(wrapper.get('header small').text()).toContain('1 个会话')
  expect(wrapper.get('.agent-filter-popover .filter-trigger').text()).toContain(useLocale().t('session.agent_filter_all'))
  expect(wrapper.get('nav').text()).toContain('Remote session')
  expect(wrapper.get('nav').text()).not.toContain('Mac 0')
  await wrapper.get('.host-trigger').trigger('click')
  expect(wrapper.get('[data-host-filter=""] .filter-count').text()).toBe('35')
  expect(wrapper.get('[data-host-filter="mac"] .filter-count').text()).toBe('34')
  expect(wrapper.get('[data-host-filter="remote"] .filter-count').text()).toBe('1')
  expect(wrapper.get('[data-host-filter="remote"] .dot').classes()).not.toContain('online')
  mocks.handlers.get('daemon_status')!({ daemon_id: 'remote', status: 'online' })
  await flushPromises()
  expect(wrapper.get('[data-host-filter="remote"] .dot').classes()).toContain('online')
  await wrapper.get('[data-host-filter=""]').trigger('click')
  await flushPromises()
  expect(mocks.listProjects).toHaveBeenLastCalledWith(undefined)
  expect(wrapper.get('header small').text()).toContain('35 个会话')
})

test('searches host names and IDs, resets search on reopen, focuses search, and closes with Escape or outside click', async () => {
  await openPage()
  await wrapper.get('.host-trigger').trigger('click')
  expect(document.activeElement).toBe(wrapper.get('.host-filter-search').element)
  await wrapper.get('.host-filter-search').setValue(' REMOTE ')
  expect(wrapper.findAll('[data-host-filter]')).toHaveLength(1)
  await wrapper.get('.host-filter-search').setValue('missing')
  expect(wrapper.findAll('[data-host-filter]')).toHaveLength(0)
  expect(wrapper.find('.host-filter-empty').exists()).toBe(true)
  await wrapper.get('.host-filter-search').trigger('keydown', { key: 'Escape' })
  expect(wrapper.find('.host-filter-menu').exists()).toBe(false)
  expect(document.activeElement).toBe(wrapper.get('.host-trigger').element)
  await wrapper.get('.host-trigger').trigger('click')
  expect(wrapper.get('.host-filter-search').element).toHaveProperty('value', '')
  expect(wrapper.findAll('[data-host-filter]')).toHaveLength(3)
  document.body.click()
  await flushPromises()
  expect(wrapper.find('.host-filter-menu').exists()).toBe(false)
})

test('shows personal work beyond project pages and holds a focused target until its row action ends', async () => {
  const make = (id: string, status: string) => ({
    ...sessions[0], session_id: id, title: id, status, project_id: 'p', created_at: '2026-01-01',
  })
  const [a, b, c] = ['stable-a', 'stable-b', 'stable-c'].map(id => make(id, 'running'))
  const idle = make('ordinary', 'completed')
  mocks.listProjects.mockResolvedValue({ projects: [{ id: 'p', name: 'Project', count: 4 }], ungrouped_count: 0 })
  mocks.listOrganizedSessions.mockImplementation(async ({ bucket }) => ({
    sessions: bucket === 'p' ? [a, b, idle] : [], next_cursor: bucket === 'p' ? 'page2' : null,
  }))
  await openPage([a, b, c, idle])
  const active = () => wrapper.findAll('[data-in-progress]').map(row => row.attributes('data-session-row'))
  expect(active()).toEqual([a.session_id, b.session_id, c.session_id])
  expect(wrapper.findAll('[data-session-row="stable-c"]')).toHaveLength(1)
  const second = wrapper.get('[data-session-row="stable-b"]')
  await second.get('a').trigger('focusin')
  mocks.handlers.get('session_status')!({ session_id: a.session_id, status: 'completed' })
  await flushPromises()
  expect(active()).toEqual([a.session_id, b.session_id, c.session_id])
  expect(wrapper.get('[data-session-row="stable-a"]').text()).toContain(useLocale().t('session.status.completed'))
  expect(wrapper.get('[data-session-row="stable-b"]').element).toBe(second.element)
  await second.get('a').trigger('focusout')
  expect(active()).toEqual([b.session_id, c.session_id])
  expect(wrapper.get('[data-session-row="stable-a"]').attributes('data-in-progress')).toBeUndefined()
  mocks.handlers.get('session_status')!({ session_id: a.session_id, status: 'waiting_approval' })
  await flushPromises()
  expect(active()).toEqual([b.session_id, c.session_id, a.session_id])
  mocks.handlers.get('connection_restored')!({})
  mocks.handlers.get('session_list')!({ daemon_id: 'mac', sessions: [] })
  await flushPromises()
  expect(active()).toEqual([b.session_id, c.session_id, a.session_id])
  mocks.handlers.get('session_list')!({ sessions: [idle, c, b] })
  await flushPromises()
  expect(active()).toEqual([b.session_id, c.session_id])
  expect(wrapper.find('[data-session-row="stable-a"]').exists()).toBe(false)
})

test('guards row actions after loss of access and excludes archived, shared and subagent rows', async () => {
  const row = { ...sessions[0], session_id: 'guard-row', status: 'running' }
  const other = { ...row, session_id: 'archive-me' }
  const hidden = [
    { ...row, session_id: 'child', is_subagent: true },
    { ...row, session_id: 'team', team_session_id: 'team-123' },
    { ...row, session_id: 'shared', share_id: 'share' },
    { ...row, session_id: 'archived', archived_at: '2026-01-02' },
  ]
  mocks.listOrganizedSessions.mockResolvedValue({ sessions: [row, other, ...hidden], next_cursor: null })
  await openPage([row, other, ...hidden])
  const actions = wrapper.get('[data-session-row="guard-row"]').getComponent({ name: 'SessionActions' })
  const canAct = actions.props('canAct') as (id: string) => boolean
  expect(canAct(row.session_id)).toBe(true)
  expect(wrapper.findAll('[data-in-progress]')).toHaveLength(2)
  actions.vm.$emit('menu-state', row.session_id)
  mocks.handlers.get('error')!({ operation: 'replay', session_id: row.session_id, code: 'FORBIDDEN' })
  expect(canAct(row.session_id)).toBe(false)
  mocks.handlers.get('session_organization_changed')!({ session_id: other.session_id, archived: true })
  await flushPromises()
  expect(wrapper.findAll('[data-session-row]')).toHaveLength(0)
  expect(wrapper.find('.progress-heading').exists()).toBe(false)
})

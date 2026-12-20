import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import { nextTick } from 'vue'
import { quotaStatus } from '../../composables/useQuota'
import TeamQuotaControls from './TeamQuotaControls.vue'

const api = vi.hoisted(() => ({ cancelQueuedCall: vi.fn(), teamQueueUsage: vi.fn() }))
vi.mock('../../services/teamClient', () => api)
vi.mock('../../composables/useLocale', () => ({ useLocale: () => ({ t: (key: string) => key }) }))
const render = () =>
  mount(TeamQuotaControls, {
    global: { stubs: { SessionSyncControl: true, teleport: true } },
    props: {
      session: 'room',
      user: 8,
      writable: true,
      agentLabel: (id: string) => id,
      team: { id: 'team', name: 'My Team', revision: 3, agent_limit: 2 },
      offers: [
        { id: 'mine', owner_user_id: 8, state: 'active', availability: 'offline' },
        { id: 'other', owner_user_id: 9, state: 'active', availability: 'online' },
      ],
      calls: [
        { id: 'one', offer_id: 'mine', state: 'pending', queue_reason: 'quota_chats', can_cancel: true },
        { id: 'two', offer_id: 'other', state: 'pending', queue_reason: 'queued', can_cancel: false },
      ],
    } as any,
  })
afterEach(() => {
  quotaStatus.value = null
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
test('a hidden wait reason exposes neither usage nor cancellation', async () => {
  const wrapper = render()
  const tasks = wrapper.findAll('.task')
  expect(tasks[1].text()).toContain('quota.queued')
  expect(tasks[1].findAll('button')).toHaveLength(0)
  vi.stubGlobal('confirm', () => true)
  await tasks[0].get('.muted').trigger('click')
  await flushPromises()
  expect(api.cancelQueuedCall).toHaveBeenCalledWith('room', 'one')
  expect(wrapper.emitted('cancelled')).toHaveLength(1)
  wrapper.unmount()
})
test('creator sees active chats, offline agents count and only owned agents can be removed', async () => {
  api.teamQueueUsage.mockResolvedValueOnce({ items: [{ title: 'Other room' }], limit: 1 })
  const wrapper = render()
  await wrapper.get('.task button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Other room')
  await wrapper.get('header button').trigger('click')
  await wrapper.get('.quota-strip button').trigger('click')
  expect(wrapper.text()).toContain('quota.full')
  expect(wrapper.get('footer button').attributes('disabled')).toBeDefined()
  expect(wrapper.findAll('.entry button')).toHaveLength(1)
  quotaStatus.value = { policy_version: 1, policy_revision: '20' } as any
  await nextTick()
  quotaStatus.value = { policy_version: 1, policy_revision: '21' } as any
  await nextTick()
  expect(wrapper.emitted('refresh')).toHaveLength(3)
  wrapper.unmount()
})

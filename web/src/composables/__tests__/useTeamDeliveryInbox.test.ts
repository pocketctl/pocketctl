import { flushPromises, mount } from '@vue/test-utils'
import { ref, shallowRef } from 'vue'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { TeamApiError } from '../../services/teamClient'
import { deliveryCacheScope } from '../../services/teamDeliveryCache'
import { useTeamDeliveryInbox } from '../useTeamDeliveryInbox'

const api = vi.hoisted(() => ({ listDeliveryInbox: vi.fn() }))
const user = ref<{ id: number } | null>({ id: 1 })
const accessToken = ref('fixture')
const origin = ref('')
const connected = ref(true)
const ws = shallowRef({})
vi.mock('../../services/teamDeliveryClient', () => api)
vi.mock('../useAuth', () => ({ useAuth: () => ({ user, accessToken }) }))
vi.mock('../useEnv', () => ({ getRelayOrigin: () => origin.value }))
vi.mock('../useWebSocket', () => ({ useWebSocket: () => ({ ws, connected }) }))

const item = { item_id: 'reminder', team_id: 'team', task_id: 'task', team_session_id: 'room', title: 'protected' }
const other = { ...item, item_id: 'other', team_id: 'another', task_id: 'different', team_session_id: 'other' }
const mounted = new Set<ReturnType<typeof mount>>()
function subscribe(enabled = ref(true)) {
  let inbox!: ReturnType<typeof useTeamDeliveryInbox>
  const wrapper = mount({ setup() { inbox = useTeamDeliveryInbox(() => enabled.value); return () => null } })
  mounted.add(wrapper)
  return { ...inbox, unmount() { wrapper.unmount(); mounted.delete(wrapper) } }
}
function holdNextRead() {
  let resolve!: (result: unknown) => void
  let reject!: (reason: unknown) => void
  api.listDeliveryInbox.mockReturnValueOnce(new Promise((ok, fail) => { resolve = ok; reject = fail }))
  return { resolve, reject }
}

beforeEach(() => {
  user.value = { id: 1 }
  accessToken.value = 'fixture'
  origin.value = ''
  connected.value = true
  api.listDeliveryInbox.mockReset().mockResolvedValue({ items: [item] })
})
afterEach(() => {
  for (const wrapper of mounted) wrapper.unmount()
  mounted.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

test('global consumers share one read, one timer and one focus listener until the last consumer leaves', async () => {
  vi.useFakeTimers()
  const first = holdNextRead()
  const shell = subscribe()
  const view = subscribe()
  await flushPromises()
  const waiting = [shell.refresh(), view.refresh()]
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(1)
  first.resolve({ items: [item] })
  await Promise.all(waiting)
  const entry = subscribe()
  await flushPromises()
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(1)
  expect(view.items.value).toEqual([item])
  expect(entry.items.value).toEqual([item])
  shell.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(5)
  view.unmount()
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(6)
  entry.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('team-delivery-changed'))
  await view.refresh()
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(6)
})

test('daemon scopes never read or retain global reminders and rejoining uses the active snapshot', async () => {
  const enabled = ref(false)
  const scoped = subscribe(enabled)
  const shell = subscribe()
  await flushPromises()
  expect(scoped.items.value).toEqual([])
  expect(scoped.available.value).toBe(false)
  enabled.value = true
  await flushPromises()
  expect(scoped.items.value).toEqual([item])
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(1)
  enabled.value = false
  expect(scoped.items.value).toEqual([])
  scoped.revokeTeam('team')
  expect(shell.items.value).toEqual([item])
  expect(shell.available.value).toBe(true)
})

test('hidden tabs back off, visible tabs check immediately and focus joins that read', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  subscribe()
  subscribe()
  await flushPromises()
  visibility.mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(59_999)
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(2)
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(4)
})

test('a burst of delivery changes during a slow poll coalesces into one fresh follow-up', async () => {
  const first = holdNextRead()
  const shell = subscribe()
  const view = subscribe()
  await flushPromises()
  for (let i = 0; i < 8; i++) window.dispatchEvent(new Event('team-delivery-changed'))
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(1)
  first.resolve({ items: [other] })
  await flushPromises()
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(2)
  expect(shell.items.value).toEqual([item])
  expect(view.items.value).toEqual([item])
})

test('detail revocation clears every consumer and rejects the earlier list even while refresh fails', async () => {
  const shell = subscribe()
  const view = subscribe()
  await flushPromises()
  expect(view.items.value).toEqual([item])
  const first = holdNextRead()
  const pending = shell.refresh()
  api.listDeliveryInbox.mockRejectedValueOnce(new Error('offline'))
  view.revokeTeam('team')
  expect(shell.items.value).toEqual([])
  first.resolve({ items: [item] })
  await pending
  await flushPromises()
  expect(view.items.value).toEqual([])
  expect(shell.items.value).toEqual([])
  expect(shell.error.value).toBeTruthy()
})

test.each([{ task: 'task' }, { team: 'team' }, { session: 'room' }])('scoped cache revocation %j drops only matching reminders and fences an old read', async filter => {
  api.listDeliveryInbox.mockResolvedValue({ items: [item, other] })
  const view = subscribe()
  await flushPromises()
  const old = holdNextRead()
  const pending = view.refresh()
  const revoke = (detail: object) => window.dispatchEvent(new CustomEvent('team-delivery-cache-revoked', { detail }))
  revoke({ ...filter, scope: deliveryCacheScope(2, '') })
  revoke({ ...filter, filesOnly: true })
  expect(view.items.value).toEqual([item, other])
  revoke({ ...filter, scope: deliveryCacheScope(1, '') })
  expect(view.items.value).toEqual([other])
  old.resolve({ items: [item, other] })
  await pending
  expect(view.items.value).toEqual([other])
})

test.each(['account', 'token', 'relay', 'socket', 'connection', 'offline'])('invalidates stale reads and errors across a %s change', async change => {
  const shell = subscribe()
  const view = subscribe()
  await flushPromises()
  const old = holdNextRead()
  const pending = shell.refresh()
  api.listDeliveryInbox.mockResolvedValue({ items: [other] })
  if (change === 'account') user.value = { id: 2 }
  else if (change === 'token') accessToken.value = 'replacement'
  else if (change === 'relay') origin.value = 'https://different.invalid'
  else if (change === 'socket') ws.value = {}
  else if (change === 'connection') connected.value = false
  else window.dispatchEvent(new Event('offline'))
  expect(shell.items.value).toEqual([])
  expect(view.available.value).toBe(false)
  if (change === 'connection') connected.value = true
  if (change === 'offline') window.dispatchEvent(new Event('online'))
  await flushPromises()
  expect(shell.items.value).toEqual([other])
  expect(api.listDeliveryInbox).toHaveBeenCalledTimes(3)
  old.reject(new TeamApiError(403, {}))
  await pending
  expect(view.items.value).toEqual([other])
  expect(view.error.value).toBe('')
})

test('logout, rapid relogin and last unmount discard late success even with the same token and account', async () => {
  const old = holdNextRead()
  const view = subscribe()
  await flushPromises()
  accessToken.value = ''
  accessToken.value = 'fixture'
  await flushPromises()
  old.resolve({ items: [other] })
  await flushPromises()
  expect(view.items.value).toEqual([item])
  const pending = holdNextRead()
  const work = view.refresh()
  view.unmount()
  const fresh = subscribe()
  pending.resolve({ items: [other] })
  await work
  await flushPromises()
  expect(fresh.items.value).toEqual([item])
  expect(view.items.value).toEqual([])
})

test.each([401, 403, 404])('a %i response hides all shared reminders while a network failure retains the last snapshot', async status => {
  const shell = subscribe()
  const view = subscribe()
  await flushPromises()
  api.listDeliveryInbox.mockRejectedValueOnce(new Error('offline'))
  await shell.refresh()
  expect(view.error.value).toBeTruthy()
  expect(view.items.value).toEqual([item])
  api.listDeliveryInbox.mockRejectedValueOnce(new TeamApiError(status, {}))
  await view.refresh()
  expect(shell.error.value).toBe('')
  expect(shell.items.value).toEqual([])
  expect(view.available.value).toBe(false)
})

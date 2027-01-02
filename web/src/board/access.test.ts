import { afterEach, expect, it, vi } from 'vitest'
import { createApp, ref } from 'vue'
import { installPilot } from '../composables/usePilot'
import { boardSource, type Grant } from './source'

const user = ref({ id: 1 })
const accessToken = ref('local')
vi.mock('../composables/useAuth', () => ({ useAuth: () => ({ user, accessToken }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({}) }))
vi.mock('../services/sessionOrganization', () => ({
  organizationRequest: () => request(),
  listProjects: async () => ({ projects: [] }),
  listOrganizedSessions: async () => ({ sessions: [] }),
  getSessionSummary: async () => ({ user_id: 1, daemon_id: 'a', session_id: 'main', id: '4' }),
}))
vi.mock('../services/attentionInboxClient', () => ({ listAttentionInbox: async () => null }))
const grant: Grant = {
  userId: 1,
  revision: 'one',
  allow: ['board.read', 'handoff.read'],
  personal: true,
  hosts: ['a', 'b'],
  teams: [],
}
const request = vi.fn(async () => grant)
let unmount: () => void
afterEach(() => {
  unmount?.()
  vi.useRealTimers()
  request.mockReset()
  user.value = { id: 1 }
  accessToken.value = 'local'
})
async function mount() {
  vi.useFakeTimers()
  const connected = ref(true)
  let pilot!: ReturnType<typeof installPilot>
  const app = createApp({
    setup() {
      pilot = installPilot(connected)
      return () => null
    },
  })
  app.mount(document.createElement('div'))
  unmount = () => app.unmount()
  await vi.advanceTimersByTimeAsync(0)
  const source = boardSource(
    async () => {
      const g = await pilot.refresh()
      return g?.allow.includes('board.read') ? g : null
    },
    () => user.value.id,
  )
  return { pilot, connected, source }
}
function block() {
  let release!: (g: Grant) => void
  request.mockReturnValueOnce(
    new Promise<Grant>((resolve) => {
      release = resolve
    }),
  )
  return release
}
it('focus and interval during expansion cannot turn a successful scope into a 403', async () => {
  const { source } = await mount()
  const release = block()
  const result = expect(source.read('expanded')).resolves.toMatchObject({ personal: [] })
  window.dispatchEvent(new Event('focus'))
  vi.advanceTimersByTime(10000)
  release(grant)
  await result
  expect(request).toHaveBeenCalledTimes(3) // initial, overlapping refresh, independent final check
})
it('ordering does not remount or deny the board, including origin navigation', async () => {
  const { pilot, source } = await mount()
  const before = pilot.identity.value
  const reordered = { ...grant, hosts: ['b', 'a'], allow: [...grant.allow].reverse() }
  request.mockResolvedValueOnce(reordered)
  await pilot.refresh()
  expect(pilot.identity.value).toBe(before)
  const api = boardSource(vi.fn().mockResolvedValueOnce(grant).mockResolvedValueOnce(reordered), () => 1)
  await expect(api.session('main', undefined, 'a', '4')).resolves.toBe(true)
  request.mockResolvedValueOnce(grant).mockResolvedValueOnce(reordered)
  await expect(source.read()).resolves.toMatchObject({ personal: [] })
})
it('no personal or team coverage is a real refusal before listing', async () => {
  const api = boardSource(
    async () => ({ ...grant, personal: false }),
    () => 1,
  )
  await expect(api.read()).rejects.toMatchObject({ status: 403, code: 'board_scope' })
})
it.each([new TypeError('offline'), new DOMException('timeout', 'TimeoutError'), { status: 503 }])(
  'uncertain access clears previous data without claiming a denial',
  async (error) => {
    const { pilot, source } = await mount()
    request.mockRejectedValueOnce(error)
    await expect(source.read()).rejects.toMatchObject({ status: 503 })
    expect(pilot.current.value).toBeNull()
    expect(pilot.identity.value).toBe('')
  },
)
it('a real 403 clears scope, and a later read must freshly verify access', async () => {
  const { pilot, source } = await mount()
  request.mockRejectedValueOnce({ status: 403 })
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
  expect(pilot.current.value).toBeNull()
  await expect(source.read()).resolves.toMatchObject({ personal: [] })
})
it.each(['token', 'user', 'disconnect'])(
  'late reply after %s cannot restore the old scope',
  async (change) => {
    const { pilot, connected, source } = await mount()
    const release = block()
    const result = expect(source.read()).rejects.toBeDefined()
    request.mockResolvedValueOnce({ ...grant, userId: change === 'user' ? 2 : 1, revision: 'new' })
    if (change === 'token') accessToken.value = 'new'
    if (change === 'user') user.value = { id: 2 }
    if (change === 'disconnect') connected.value = false
    release(grant)
    await result
    expect(pilot.current.value?.revision).toBe(change === 'disconnect' ? undefined : 'new')
  },
)
it.each([
  { hosts: ['b'] },
  { revision: 'two' },
  { teams: [{ id: 'team', stats: false }] },
  { allow: ['board.read'] },
])('changed scope at final check rejects the snapshot', async (change) => {
  const { source } = await mount()
  request.mockResolvedValueOnce(grant).mockResolvedValueOnce({ ...grant, ...change })
  await expect(source.read()).rejects.toBeDefined()
})
it('team ordering is irrelevant but stats remain attached to their own team', async () => {
  const { pilot } = await mount()
  const teams = [
    { id: 'first', stats: true },
    { id: 'second', stats: false },
  ]
  request.mockResolvedValueOnce({ ...grant, teams })
  await pilot.refresh()
  const id = pilot.identity.value
  request.mockResolvedValueOnce({ ...grant, teams: [{ stats: false, id: 'second' }, teams[0]] })
  await pilot.refresh()
  expect(pilot.identity.value).toBe(id)
  request.mockResolvedValueOnce({ ...grant, teams: teams.map((t) => ({ ...t, stats: !t.stats })) })
  await pilot.refresh()
  expect(pilot.identity.value).not.toBe(id)
})
it('lost scope in the background clears capability and does not restore from cache', async () => {
  const { pilot } = await mount()
  request.mockRejectedValueOnce(new Error('timeout'))
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(0)
  expect(pilot.has('board.read')).toBe(false)
  expect(pilot.failure.value).toBe('unavailable')
  request.mockResolvedValueOnce({ ...grant, allow: [], revision: '', hosts: [], personal: false })
  await pilot.refresh()
  expect(pilot.failure.value).toBe('denied')
  expect(pilot.identity.value).toBe('')
})

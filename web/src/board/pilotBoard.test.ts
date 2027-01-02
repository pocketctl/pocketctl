import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, provide, ref } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { installPilot, pilotKey } from '../composables/usePilot'
import PilotView from '../views/PilotView.vue'

const locale = ref('zh')
vi.mock('../composables/useLocale', () => ({ useLocale: () => ({ locale, t: (k: string) => k }) }))
vi.mock('../composables/useAuth', () => ({
  useAuth: () => ({ user: ref({ id: 1 }), accessToken: ref('fixture') }),
}))
vi.mock('../workspace/WorkspaceLite.vue', () => ({ default: { render: () => null } }))
vi.mock('../services/attentionInboxClient', () => ({ listAttentionInbox: async () => null }))
vi.mock('../services/sessionOrganization', () => ({
  organizationRequest: (url: string) => read(url),
  listProjects: async () => ({ projects: [] }),
  listOrganizedSessions: () => list(),
  getSessionSummary: async (id: string) => sessions.find((s) => s.session_id === id),
}))
const sessions = ['main', 'review'].map((session_id, i) => ({
  user_id: 1,
  session_id,
  daemon_id: 'host',
  id: String(i + 4),
  board_row: String(i + 4),
  agent_type: 'codex',
  status: 'idle',
  title: 'private-' + session_id,
}))
const list = vi.fn(async () => ({ sessions }))
const scope = {
  userId: 1,
  allow: ['board.read', 'handoff.read'],
  revision: 'r',
  hosts: ['host', 'second'],
  teams: [],
  personal: true,
}
const point = (i: number) => ({
  session_id: sessions[i].session_id,
  daemon_id: sessions[i].daemon_id,
  row: sessions[i].id,
})
const link = {
  userId: 1,
  source: point(0),
  target: point(1),
  request_id: 'delivery',
  mode: 'review',
  phase: 'accepted',
  revision: 'r',
  review_scope: 'files',
  file_status: 'current',
  native_received: true,
  opinion: 'confirmed',
}
let covered = true
let expires = 0
let hosts = scope.hosts
let onPage: (() => Promise<void>) | undefined
function partial() {
  covered = false
  expires = Date.now() + 5000
  sessions[1].daemon_id = 'second'
}
let extraTarget = false
const read = vi.fn(async (url: string): Promise<unknown> => {
  if (url.endsWith('/capabilities'))
    return {
      ...scope,
      hosts,
      personal: covered,
      ...(expires
        ? { personalBoard: true, personalBoardKey: hosts.join(), personalBoardExpiresAt: expires }
        : {}),
    }
  if (url.endsWith('/board/personal')) {
    const rows = sessions
      .filter((s) => hosts.includes(s.daemon_id))
      .map((s) => ({ ...s, source: 'terminal' }))
    await onPage?.()
    return { userId: 1, revision: 'r', sessions: rows, has_more: false }
  }
  if (url.endsWith('/links?coverage=1'))
    return extraTarget
      ? { partial: true, links: [link, { ...link, target: point(2), request_id: 'delivery-extra' }] }
      : [
          { ...link, target: point(1) },
          { ...link, target: point(1) },
        ]
  if (url.includes('/timing?')) {
    const i = url.includes('/main/') ? 0 : url.includes('/extra/') ? 2 : 1
    return {
      ...point(i),
      userId: 1,
      samples: 1,
      partial: true,
      turns: i
        ? []
        : [
            {
              usage: {
                samples: 1,
                tokens: { input: 70, output: 20, cacheRead: 10, cacheCreate: 0, total: 100 },
              },
              turn_id: 'logical-main',
              event_id: '9007199254740993',
              native_event_id: 'key-main',
              source_turn_id: 'native-main',
              state: 'completed',
              start: null,
              end: null,
            },
          ],
      waits: [],
      tools: i ? null : 1,
      tool_refs: i ? null : [{ event_id: '48', outcome: 'unknown' }],
      tokens: { total: i === 2 ? 11 : i ? 7 : 100 },
    }
  }
  throw Error('unexpected read')
})
let stop: () => void
afterEach(() => {
  stop?.()
  vi.useRealTimers()
  read.mockReset()
  list.mockClear()
  covered = true
  extraTarget = false
  expires = 0
  hosts = scope.hosts
  sessions[1].daemon_id = 'host'
  onPage = undefined
  sessions.splice(2)
})
async function show(lang = 'zh') {
  locale.value = lang
  vi.useFakeTimers()
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/board', component: PilotView },
      { path: '/session/:id', component: { render: () => null } },
    ],
  })
  await router.push('/board')
  const root = document.createElement('div')
  const app = createApp({
    setup() {
      const pilot = installPilot(ref(true))
      provide(pilotKey, pilot)
      return () => h(RouterView)
    },
  })
  app.use(router)
  app.mount(root)
  stop = () => app.unmount()
  const settle = () => vi.advanceTimersByTimeAsync(0)
  await settle()
  const click = async (selector: string) => {
    const button = root.querySelector<HTMLButtonElement>(selector)
    expect(button, selector).not.toBeNull()
    button!.click()
    await settle()
  }
  return { root, router, click, settle }
}
it.each(['zh', 'en'])('explains incomplete scope without listing resources in %s', async (lang) => {
  covered = false
  const { root, click } = await show(lang)
  expect(root.textContent).toContain(lang === 'zh' ? '授权范围不足' : 'Insufficient access')
  expect(root.textContent).not.toMatch(/private-|second|delivery/)
  expect(list).not.toHaveBeenCalled()
  covered = true
  await click('header button')
  expect(root.textContent).toContain('private-main')
})
it('keeps linked reviews and separate usage across refresh and both session returns, then clears on denial', async () => {
  const { root, router, click, settle } = await show()
  for (const [button, i] of [
    ['.review-link button', 1],
    ['.links button', 0],
  ] as const) {
    await click('header button')
    const summaries = root.querySelectorAll('.summary')
    expect(summaries[0].textContent).toContain('Token 100')
    expect(summaries[1].textContent).toContain('Token 7')
    for (let n = 0; n < 3; n++) await click('.summary')
    expect(root.querySelectorAll('[data-review-request="delivery"]')).toHaveLength(1)
    expect(root.querySelector('.detail')?.textContent).toContain('意见已读')
    await click(button)
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/session/' + sessions[i].session_id))
    expect(router.currentRoute.value.query).toEqual({ daemon_id: sessions[i].daemon_id, row: sessions[i].id })
    router.back()
    await settle()
  }
  read.mockRejectedValueOnce({ status: 403 })
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(root.textContent).not.toMatch(/private-|delivery|Token 100/)
  expect(root.querySelector('.board')).toBeNull()
})
it('a timeout during refresh removes the previous linked review and a fresh read restores it', async () => {
  const { root, click, settle } = await show()
  await click('.summary')
  expect(root.textContent).toContain('delivery')
  read.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
  await click('header button')
  expect(root.textContent).not.toMatch(/private-|delivery|Token 100|无权限或功能未开放/)
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(root.textContent).toContain('private-main')
})
it.each(['zh', 'en'])(
  'separates root and tool rows from review delivery in %s after reconnect',
  async (lang) => {
    const { root, click, settle } = await show(lang)
    for (const attempt of [0, 1]) {
      if (attempt) {
        window.dispatchEvent(new Event('offline'))
        await settle()
        expect(root.textContent).not.toMatch(/native-main|key-main|delivery|private-main/)
        window.dispatchEvent(new Event('online'))
        await settle()
      } else await click('.summary')
      const detail = root.querySelector('.detail')!
      const text = detail.textContent!
      for (const key of ['logical-main', 'native-main', 'key-main', '9007199254740993', 'delivery'])
        expect(text).toContain(key)
      expect(text).toMatch(/业务请求号未知|Business request ID unknown/)
      expect(text).toMatch(/48 · (工具结果未知|Unknown tool outcomes)/)
      expect(text).toMatch(/未表明采纳|adoption unverified/)
      expect(detail.querySelectorAll('.review-link')).toHaveLength(1)
    }
  },
)
it('an unenrolled account cannot mount a Board or fetch private lists', async () => {
  read.mockResolvedValueOnce({ userId: 1, allow: [], hosts: [], teams: [], revision: '', personal: false })
  const { root } = await show()
  expect(root.querySelector('.board')).toBeNull()
  expect(root.textContent).not.toMatch(/private-|delivery|key-main/)
  expect(list).not.toHaveBeenCalled()
})
it.each(['zh', 'en'])(
  'shows the latest independent turn on expansion and clears it on expiry in %s',
  async (lang) => {
    const { root, click, settle } = await show(lang)
    await click('.summary')
    for (const event of ['focus', 'online']) {
      const turn = root.querySelector<HTMLDetailsElement>('.turn-evidence')!
      expect(turn.open).toBe(true)
      expect(turn.textContent).toContain('9007199254740993')
      expect(turn.textContent).toMatch(/(本轮观测增量|Observed turn increments) 100 Token/)
      expect(turn.textContent).toMatch(/(缓存读取|Cache read) 10 Token/)
      expect(turn.querySelector('[data-review-request]')).toBeNull()
      window.dispatchEvent(new Event(event))
      await settle()
    }
    root.querySelectorAll<HTMLButtonElement>('.summary')[1].click()
    await settle()
    expect(root.querySelector('.detail')?.textContent).toMatch(/复核目标会话|Review target session/)
    expect(root.querySelector('.turn-evidence')).toBeNull()
    await click('.summary')
    read.mockRejectedValue({ status: 403 })
    await vi.advanceTimersByTimeAsync(10000)
    expect(root.querySelector('.turn-evidence')).toBeNull()
    await vi.advanceTimersByTimeAsync(20000)
    expect(root.textContent).not.toMatch(/native-main|key-main|delivery|private-main/)
  },
)

it('retains both scoped targets on one host without moving main evidence after refresh', async () => {
  extraTarget = true
  sessions.push({ ...sessions[1], id: '6', board_row: '6', session_id: 'extra', title: 'private-extra' })
  const { root, click } = await show()
  await click('.summary')
  for (const pass of [1, 2]) {
    if (pass === 2) await click('header button')
    expect(root.querySelectorAll('[data-review-request]')).toHaveLength(2)
    expect(root.querySelectorAll('.turn-evidence')).toHaveLength(1)
    expect(root.querySelector('.turn-evidence')?.textContent).toContain('native-main')
    const summaries = Array.from(root.querySelectorAll('.summary'), (x) => x.textContent)
    expect(summaries.find((x) => x?.includes('private-extra'))).toContain('Token 11')
    expect(summaries.find((x) => x?.includes('private-review'))).toContain('Token 7')
  }
})

it('reads scoped metering and opens only exact visible endpoints, clearing on one-sided loss and expiry', async () => {
  partial()
  const { root, router, click, settle } = await show()
  for (const [button, i] of [
    ['.review-link button', 1],
    ['.links button', 0],
  ] as const) {
    expect(root.textContent).toContain('已授权工作 · 2')
    expect(root.textContent).toContain('待办数量未知')
    await click('.summary')
    expect(root.textContent).toMatch(/Token 100/)
    expect(root.textContent).toMatch(/Token 7/)
    expect(root.textContent).toContain('意见已读')
    await click(button)
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/session/' + sessions[i].session_id))
    expect(router.currentRoute.value.query).toEqual({ daemon_id: sessions[i].daemon_id, row: sessions[i].id })
    router.back()
    await settle()
  }
  hosts = ['host']
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(root.textContent).toContain('private-main')
  expect(root.textContent).not.toMatch(/private-review|delivery|Token 7/)
  await vi.advanceTimersByTimeAsync(5001)
  expect(root.textContent).not.toMatch(/private-|Token 100|delivery/)
  expect(list).not.toHaveBeenCalled()
})

it('drops a late limited page after revocation', async () => {
  partial()
  const { root, settle } = await show('en')
  expect(root.textContent).toContain('Authorized work')
  let release!: () => void
  onPage = () =>
    new Promise<void>((resolve) => {
      release = resolve
    })
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(root.textContent).not.toMatch(/private-/)
  expires = 0
  onPage = undefined
  window.dispatchEvent(new Event('focus'))
  await settle()
  release()
  await settle()
  expect(root.textContent).not.toMatch(/private-|delivery|Token 100/)
  expect(list).not.toHaveBeenCalled()
})

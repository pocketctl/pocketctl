import { describe, test, expect, vi, beforeEach } from 'vitest'
// Short the offline grace window (read by the Router constructor).
process.env.DAEMON_OFFLINE_GRACE_MS = '20'

import { generateTitle } from '../title.js'

// Mock the GLM-backed title generator so the test exercises router dispatch,
// not the network. Hoisted above the Router import by vitest.
vi.mock('../title.js', () => ({
  generateTitle: vi.fn(),
}))

import { Router } from '../router.js'
import { initialPolicy } from '../quota-policy.js'

// Minimal pool: hasDefaultTitle → true (default placeholder), updateTitleIfDefault → updated.
function createMockPool(): any {
  const pool: any = {
    query: vi.fn((sql: string, params: unknown[] = []) => {
      let result: any = { rows: [], rowCount: 0 }
      if (sql.includes('SELECT plan, whitelist') && params[0] === 1) {
        return { rows: [{ plan: 'free', whitelist: false, version: 1, revision: 1, policy: initialPolicy() }], rowCount: 1 }
      }
      if (sql.includes('RETURNING daemon_id')) {
        result = { rows: [{ daemon_id: 'd1' }], rowCount: 1 }
      } else if (sql.includes('session_allowed')) {
        // Daemon-session ownership probe: treat every session as owned.
        result = { rows: [{ session_exists: true, session_allowed: true }], rowCount: 1 }
      } else if (sql.includes('SELECT 1 FROM sessions')) {
        result = { rows: [{ '?column?': 1 }], rowCount: 1 }
      } else if (sql.includes('UPDATE sessions')) {
        result = { rows: [], rowCount: 1 }
      }
      return Promise.resolve(result)
    }),
  }
  pool.connect = vi.fn(async () => ({ query: pool.query, release: vi.fn() }))
  return pool
}

function createMockWs(): any {
  const sent: any[] = []
  return {
    readyState: 1,
    send: vi.fn((data: string) => { sent.push(JSON.parse(data)) }),
    close: vi.fn(),
    _sent: sent,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

// P1 fix: session_title_update used to filter by subscribedSessions.has(sid),
// but the list view never subscribes — so it never received title updates.
// Now it broadcasts to all of the owner's online clients (sameUser), matching
// session_created/discovered. These tests pin that behaviour.
describe('Router - session_title_update broadcasts to unsubscribed same-user clients (P1)', () => {
  beforeEach(() => {
    vi.mocked(generateTitle).mockReset()
  })

  test.each(['deleted', 'alias', 'missing', 'foreign'])('native title denial is opaque and scoped to the sending registration (%s)', async reason => {
    const pool = createMockPool()
    const router = new Router(pool)
    const host = createMockWs(), client = createMockWs()
    await router.registerDaemon(host, { type:'register', daemon_id:'d1', hostname:'h', agents:[] }, 1)
    router.registerClient(client, 1)
    const original = pool.query.getMockImplementation()
    pool.query.mockImplementation((sql:string) => sql.includes('session_allowed')
      ? Promise.resolve({ rows:[{ session_retired: reason === 'deleted' || reason === 'alias' ? reason : null,
        session_exists: reason === 'foreign', session_allowed: false }], rowCount:1 }) : original(sql))
    const title = {type:'session_title_update', session_id:'s', title:'private', title_source:'codex', title_updated_at:'2026-09-08T10:00:00Z', seq:1, title_attempt:'1234567890abcdefghij'}
    router.handleDaemonMessage('d1', title)
    await vi.waitFor(() => expect(host._sent.filter((event:any)=>event.type==='session_title_deferred')).toEqual([
      {type:'session_title_deferred', session_id:'s', request_id:title.title_attempt}
    ]))
    expect(client._sent.find((event:any)=>event.type==='session_title_update')).toBeUndefined()
    expect(pool.query.mock.calls.some(([sql]:string[])=>/UPDATE sessions SET title/.test(sql))).toBe(false)
    pool.query.mockImplementation(original)
    if (reason === 'missing') {
      router.handleDaemonMessage('d1', {...title,seq:2})
      await vi.waitFor(() => expect(client._sent.find((event:any)=>event.type==='session_title_update')).toBeDefined())
      expect(client._sent.find((event:any)=>event.type==='session_title_update')).not.toHaveProperty('title_attempt')
    }
  })

  test.each(['codex', 'claude-code', 'claude-code-manual'])('native %s titles broadcast without calling the provider', async (source) => {
    const pool = createMockPool()
    const router = new Router(pool)
    await router.registerDaemon(createMockWs(), { type: 'register', daemon_id: 'd1', hostname: 'h', agents: [] }, 1)
    const clientWs = createMockWs()
    router.registerClient(clientWs, 1)
    router.handleDaemonMessage('d1', { type: 'session_title_update', session_id: 'sess-1', title: 'Native name', title_source: source, title_updated_at: '2026-09-08T10:00:00Z', seq: 1 })
    await vi.waitFor(() => expect(clientWs._sent).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'session_title_update', title: 'Native name' })])))
    expect(generateTitle).not.toHaveBeenCalled()
  })

  test('generate_title_request 成功 → 未订阅的同用户 client 收到 session_title_update', async () => {
    vi.mocked(generateTitle).mockResolvedValue('AI标题')
    const router = new Router(createMockPool())

    const daemonWs = createMockWs()
    await router.registerDaemon(daemonWs, { type: 'register', daemon_id: 'd1', hostname: 'h', agents: [] }, 1)
    const clientWs = createMockWs()
    router.registerClient(clientWs, 1) // same userId=1, NOT subscribed to sess-1

    router.handleDaemonMessage('d1', {
      type: 'generate_title_request',
      session_id: 'sess-1',
      user_message: 'u',
      assistant_message: 'a',
      seq: 1,
    })

    // generateTitle + DB checks are async (chained .then); let them settle.
    await new Promise((r) => setTimeout(r, 100))

    const evt = clientWs._sent.find((m: any) => m.type === 'session_title_update')
    expect(evt).toBeDefined()
    expect(evt.title).toBe('AI标题')
    expect(evt.session_id).toBe('sess-1')
  })

  test('generate_title_request ACKs before a slow best-effort title hook settles', async () => {
    const title = deferred<string>()
    vi.mocked(generateTitle).mockReturnValue(title.promise)
    const router = new Router(createMockPool())
    const daemonWs = createMockWs()
    await router.registerDaemon(daemonWs, {
      type: 'register', daemon_id: 'd1', hostname: 'h', agents: [], started_at: 17,
    }, 1)
    const clientWs = createMockWs()
    router.registerClient(clientWs, 1)

    router.handleDaemonMessage('d1', {
      type: 'generate_title_request',
      session_id: 'sess-1',
      user_message: 'u',
      assistant_message: 'a',
      seq: 1,
    })
    await Promise.resolve()
    daemonWs._sent.length = 0
    router.handleDaemonMessage('d1', { type: 'ping' })

    expect(daemonWs._sent.find((message: any) => message.type === 'event_ack')?.up_to_seq).toBe(1)
    expect(clientWs._sent.find((message: any) => message.type === 'session_title_update')).toBeUndefined()

    title.resolve('后台标题')
    await vi.waitFor(() => {
      expect(clientWs._sent).toContainEqual(expect.objectContaining({
        type: 'session_title_update', session_id: 'sess-1', title: '后台标题',
      }))
    })
  })

  test('不同用户的 client 收不到 title 更新（sameUser 隔离）', async () => {
    vi.mocked(generateTitle).mockResolvedValue('AI标题')
    const router = new Router(createMockPool())

    const daemonWs = createMockWs()
    await router.registerDaemon(daemonWs, { type: 'register', daemon_id: 'd1', hostname: 'h', agents: [] }, 1)
    const otherClientWs = createMockWs()
    router.registerClient(otherClientWs, 2) // different userId=2

    router.handleDaemonMessage('d1', {
      type: 'generate_title_request',
      session_id: 'sess-1',
      user_message: 'u',
      assistant_message: 'a',
      seq: 1,
    })

    await new Promise((r) => setTimeout(r, 100))

    const evt = otherClientWs._sent.find((m: any) => m.type === 'session_title_update')
    expect(evt).toBeUndefined()
  })

  test('generateTitle 失败（返回空串）→ 不下发、不写库（commit 1 的语义）', async () => {
    vi.mocked(generateTitle).mockResolvedValue('')
    const pool = createMockPool()
    const router = new Router(pool)

    const daemonWs = createMockWs()
    await router.registerDaemon(daemonWs, { type: 'register', daemon_id: 'd1', hostname: 'h', agents: [] }, 1)
    const clientWs = createMockWs()
    router.registerClient(clientWs, 1)

    router.handleDaemonMessage('d1', {
      type: 'generate_title_request',
      session_id: 'sess-1',
      user_message: 'u',
      assistant_message: 'a',
      seq: 1,
    })

    await new Promise((r) => setTimeout(r, 100))

    expect(clientWs._sent.find((m: any) => m.type === 'session_title_update')).toBeUndefined()
    // 失败时不应该走 updateTitleIfDefault（不会有 title LIKE 'Terminal Session-%' 的 UPDATE）
    const titleUpdate = pool.query.mock.calls.find((c: any) =>
      typeof c[0] === 'string' && c[0].includes('UPDATE sessions') && c[0].includes('Terminal Session-%'))
    expect(titleUpdate).toBeUndefined()
  })
})

import 'fake-indexeddb/auto'
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

// --- localStorage mock（useAuth / useWebSocket 顶层都读 localStorage）---
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((k: string) => store[k] ?? null),
    setItem: vi.fn((k: string, v: string) => { store[k] = v }),
    removeItem: vi.fn((k: string) => { delete store[k] }),
    clear: vi.fn(() => { store = {} }),
  }
})()
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, configurable: true })

// --- useAuth mock（isTokenExpired 等其余导出保留真实实现）---
const { mockAccessToken, mockRefresh, mockLogout, mockUser } = await vi.hoisted(async () => ({
  mockAccessToken: { value: '' },
  mockRefresh: vi.fn(),
  mockLogout: vi.fn(),
  mockUser: (await import('vue')).ref<{ id: number } | null>(null),
}))
vi.mock('../useAuth', async () => {
  const actual = await vi.importActual<any>('../useAuth')
  return { ...actual, useAuth: () => ({ user: mockUser, accessToken: mockAccessToken, doRefreshToken: mockRefresh, logout: mockLogout }) }
})

// --- WebSocket mock：记录每次实例化的 url，暴露 onclose 供测试触发 ---
let capturedUrls: string[] = []
let lastWs: any
class FakeWS {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  url: string
  readyState = 0
  onopen: any
  onclose: any
  onmessage: any
  onerror: any
  constructor(url: string) {
    this.url = url
    capturedUrls.push(url)
    lastWs = this
  }
  close = vi.fn()
  send() {}
}

function makeToken(payload: object): string {
  return `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${btoa(JSON.stringify(payload))}.sig`
}

beforeEach(() => {
  localStorageMock.clear()
  mockAccessToken.value = ''
  mockUser.value = null
  mockRefresh.mockReset()
  mockLogout.mockReset()
  capturedUrls = []
  lastWs = null
  ;(globalThis as any).WebSocket = FakeWS
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ticket: `ticket-${capturedUrls.length + 1}`, expires_in: 60 }),
  }) as any)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

test('a throwing listener cannot block revocation or deletion, replay a dispatch, or expose payloads', async () => {
  mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
  vi.resetModules()
  const { useWebSocket, deliverReconciledSessionDeletion } = await import('../useWebSocket')
  const socket = useWebSocket()
  await socket.connect()
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  admit(lastWs)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const failed = vi.fn(() => { throw new Error('private message') })
  const received = vi.fn()
  const revoked = vi.fn()
  socket.onEvent(failed)
  socket.onEvent(received)
  socket.onEvent('team_collaboration_access_revoked', revoked)
  const messages = [
    { type: 'auth_ok' },
    { type: 'team_collaboration_subscription', team_session_id: 'room', subscribed: true },
    { type: 'team_collaboration_access_revoked', team_session_id: 'room' },
    { type: 'session_deleted', session_id: 'live' },
    { type: 'session_access_revoked', session_id: 'revoked' },
    { type: 'error', session_id: 'denied', code: 'session_access_denied' },
  ]
  for (const message of messages) lastWs.onmessage({ data: JSON.stringify(message) })
  deliverReconciledSessionDeletion('reconciled')
  expect(received.mock.calls.map(([message]) => message)).toEqual([
    ...messages, { type: 'session_deleted', session_id: 'reconciled', reason: 'deletion_reconciliation' },
  ])
  expect(revoked).toHaveBeenCalledTimes(1)
  expect(failed).toHaveBeenCalledTimes(messages.length + 1)
  expect(warn.mock.calls).toEqual([['A session notification listener failed']])
})

function admit(socket: FakeWS) {
  socket.onmessage({ data: JSON.stringify({ type: 'daemon_list', daemons: [] }) })
}

test('a 4029 after upgrade never starts replay, enables writes or emits a false restoration', async () => {
  vi.useFakeTimers()
  mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
  vi.resetModules()
  const socket = (await import('../useWebSocket')).useWebSocket()
  const restored = vi.fn()
  socket.onEvent('connection_restored', restored)
  await socket.connect()
  const denied = lastWs
  const sent = vi.spyOn(denied, 'send')
  socket.send({ type: 'replay', session_id: 'A', req_id: 123 })
  denied.readyState = FakeWS.OPEN
  denied.onopen()
  expect(socket.connected.value).toBe(false)
  expect(socket.send({ type: 'user_message' })).toBe(false)
  expect(sent.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual(['list_daemons'])
  denied.readyState = FakeWS.CLOSED
  denied.onclose({ code: 4029 })
  await vi.advanceTimersByTimeAsync(1000)
  const accepted = lastWs
  const frames = vi.spyOn(accepted, 'send')
  accepted.readyState = FakeWS.OPEN
  accepted.onopen()
  admit(denied)
  expect(socket.connected.value).toBe(false)
  admit(accepted)
  admit(accepted)
  expect(socket.connected.value).toBe(true)
  expect(frames.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual(['list_daemons', 'set_locale', 'replay'])
  expect(restored).not.toHaveBeenCalled()
  accepted.readyState = FakeWS.CLOSED
  accepted.onclose({ code: 1006 })
  await vi.advanceTimersByTimeAsync(1000)
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  expect(restored).not.toHaveBeenCalled()
  admit(lastWs)
  expect(restored).toHaveBeenCalledTimes(1)
})

test('retries a temporary ticket failure during reconnect until the Relay returns', async () => {
  vi.useFakeTimers()
  mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
  vi.resetModules()
  const socket = (await import('../useWebSocket')).useWebSocket()
  await socket.connect()
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  admit(lastWs)
  vi.mocked(globalThis.fetch).mockResolvedValueOnce({ ok: false, status: 502 } as Response)
  lastWs.readyState = FakeWS.CLOSED
  lastWs.onclose({ code: 1006 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(capturedUrls).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(capturedUrls).toHaveLength(2)
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  admit(lastWs)
  expect(socket.connected.value).toBe(true)
})

describe('useWebSocket — connect 前确保 token 新鲜', () => {
  test('account switching closes the previous socket and clears its daemon state', async () => {
    mockUser.value = { id: 1 }
    mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    vi.resetModules()
    const socket = (await import('../useWebSocket')).useWebSocket()
    await socket.connect()
    const previous = lastWs
    previous.readyState = FakeWS.OPEN
    previous.onopen()
    previous.onmessage({ data: JSON.stringify({ type: 'daemon_list', daemons: [{ daemon_id: 'owner-one', status: 'online' }] }) })
    expect(socket.daemons.value.has('owner-one')).toBe(true)
    mockUser.value = null
    expect(previous.close).toHaveBeenCalledOnce()
    expect(previous.onmessage).toBeNull()
    expect(previous.onclose).toBeNull()
    expect(socket.connected.value).toBe(false)
    expect(socket.daemons.value.size).toBe(0)
    expect(socket.send({ type: 'list_sessions' })).toBe(false)
    mockUser.value = { id: 2 }
    mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 7200 })
    await socket.connect()
    expect(lastWs).not.toBe(previous)
    expect(capturedUrls).toHaveLength(2)
  })

  test('an old account ticket finishing after a switch cannot open a socket', async () => {
    mockUser.value = { id: 1 }
    mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    let resolveTicket!: (value: any) => void
    vi.mocked(globalThis.fetch).mockImplementationOnce(() => new Promise(resolve => { resolveTicket = resolve }))
    vi.resetModules()
    const socket = (await import('../useWebSocket')).useWebSocket()
    const previousConnect = socket.connect()
    await Promise.resolve()
    mockUser.value = { id: 2 }
    await socket.connect()
    expect(capturedUrls).toHaveLength(1)
    resolveTicket({ ok: true, json: async () => ({ ticket: 'previous-owner-ticket' }) })
    await previousConnect
    expect(capturedUrls).toHaveLength(1)
    expect(capturedUrls[0]).not.toContain('previous-owner-ticket')
  })

  test('access token 已过期时，connect 先刷新再用新 token 建连', async () => {
    const expired = makeToken({ exp: Math.floor(Date.now() / 1000) - 100 })
    const fresh = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    mockAccessToken.value = expired
    localStorageMock.setItem('pocketctl_relay_url', 'wss://relay.test/ws')
    mockRefresh.mockImplementation(async () => {
      mockAccessToken.value = fresh
      return true
    })

    vi.resetModules()
    const { useWebSocket } = await import('../useWebSocket')
    await useWebSocket().connect()

    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(capturedUrls).toHaveLength(1)
    expect(capturedUrls[0]).toContain('ticket=ticket-1')
    expect(capturedUrls[0]).not.toContain(encodeURIComponent(fresh))
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://relay.test/api/auth/ws-ticket',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: `Bearer ${fresh}` },
      }),
    )
  })

  test('access token 仍有效时，connect 不刷新，直接用当前 token', async () => {
    const fresh = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    mockAccessToken.value = fresh
    localStorageMock.setItem('pocketctl_relay_url', 'wss://relay.test/ws')

    vi.resetModules()
    const { useWebSocket } = await import('../useWebSocket')
    await useWebSocket().connect()

    expect(mockRefresh).not.toHaveBeenCalled()
    expect(capturedUrls[0]).toContain('ticket=ticket-1')
    expect(capturedUrls[0]).not.toContain(encodeURIComponent(fresh))
  })
})

describe('useWebSocket — onclose 4001 刷新重连', () => {
	test('重连成功时只发一次 connection_restored 供页面补拉快照', async () => {
		const initial = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
		const fresh = makeToken({ exp: Math.floor(Date.now() / 1000) + 7200 })
		mockAccessToken.value = initial
		localStorageMock.setItem('pocketctl_relay_url', 'wss://relay.test/ws')
		mockRefresh.mockImplementation(async () => {
			mockAccessToken.value = fresh
			return true
		})

		vi.resetModules()
		const { useWebSocket } = await import('../useWebSocket')
		const restored = vi.fn()
		const socket = useWebSocket()
		socket.onEvent('connection_restored', restored)
		await socket.connect()
		lastWs.readyState = FakeWS.OPEN
		lastWs.onopen()
		admit(lastWs)
		expect(restored).not.toHaveBeenCalled()

		lastWs.onclose({ code: 4001, reason: 'invalid token' })
		await new Promise((r) => setTimeout(r, 50))
		lastWs.readyState = FakeWS.OPEN
		lastWs.onopen()
		admit(lastWs)

		expect(restored).toHaveBeenCalledTimes(1)
	})

	test('relay 返回 4001(invalid token) 时刷新 token 并用新 token 重连', async () => {
    const initial = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    const fresh = makeToken({ exp: Math.floor(Date.now() / 1000) + 7200 })
    mockAccessToken.value = initial
    localStorageMock.setItem('pocketctl_relay_url', 'wss://relay.test/ws')
    mockRefresh.mockImplementation(async () => {
      mockAccessToken.value = fresh
      return true
    })

    vi.resetModules()
    const { useWebSocket } = await import('../useWebSocket')
    await useWebSocket().connect()
    expect(capturedUrls).toHaveLength(1)

    mockRefresh.mockClear()
    // 模拟 relay 因 token 无效关闭连接（close code 4001）
    lastWs.onclose({ code: 4001, reason: 'invalid token' })
    await new Promise((r) => setTimeout(r, 50)) // 等 refresh + 重连落地

    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(capturedUrls.length).toBeGreaterThanOrEqual(2)
    expect(capturedUrls[capturedUrls.length - 1]).toContain('ticket=ticket-2')
    expect(capturedUrls[capturedUrls.length - 1]).not.toContain(encodeURIComponent(fresh))
  })

  test('refresh 失败时登出，不再重连', async () => {
    mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    localStorageMock.setItem('pocketctl_relay_url', 'wss://relay.test/ws')
    mockRefresh.mockResolvedValue(false)

    vi.resetModules()
    const { useWebSocket } = await import('../useWebSocket')
    await useWebSocket().connect()
    const firstCount = capturedUrls.length

    lastWs.onclose({ code: 4001, reason: 'invalid token' })
    await new Promise((r) => setTimeout(r, 50))

    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(mockLogout).toHaveBeenCalledTimes(1)
    expect(capturedUrls.length).toBe(firstCount) // refresh 失败，不重连
  })
})


test('concurrent callers share authentication and one connecting socket', async () => {
  let release!: (value: boolean) => void
  mockRefresh.mockImplementation(() => new Promise<boolean>(resolve => { release = resolve }))
  vi.resetModules()
  const { useWebSocket } = await import('../useWebSocket')
  const socket = useWebSocket()
  const first = socket.connect()
  const second = socket.connect()
  expect(mockRefresh).toHaveBeenCalledTimes(1)
  release(true)
  await Promise.all([first, second])
  expect(capturedUrls).toHaveLength(1)
  await socket.connect()
  expect(capturedUrls).toHaveLength(1)
})

test('D04 revocation fences pending drafts, without removing another relay or account', async () => {
  vi.resetModules()
  mockUser.value = {id:7}
  mockAccessToken.value = makeToken({ exp:Math.floor(Date.now()/1000)+3600 })
  const {useWebSocket} = await import('../useWebSocket')
  const {personalReadCache} = await import('../../services/personalReadCache')
  const {draftScope,draftStore} = await import('../../services/sessionDraftStore')
  const login = (user:number,path='/ws') => {
    const http = 'https://example.test', ws = 'wss://example.test'+path
    personalReadCache.activate({origin:http+'|'+ws,user}, async () => ({
      key:btoa('1'.repeat(32)),key_id:'grant',user_id:user,expires_at:Date.now()+600000,
    }))
    return draftScope(http,ws,user,'host','revoked')
  }
  try {
    const edit = {version:'v1',text:'unsent'}
    await draftStore.edit(login(9),'',edit)
    await draftStore.edit(login(7,'/different'),'',edit)
    const id = login(7)
    await draftStore.edit(id,'',edit)
    await useWebSocket().connect()
    lastWs.onmessage({data:JSON.stringify({type:'error',code:'temporary_offline',session_id:'revoked'})})
    expect((await draftStore.read(id)).edit?.text).toBe('unsent')
    // Replayed native errors are timeline events, not authorization decisions.
    for (const fields of [{resync:true}, {event_id:'event'}, {message_id:'message'}, {payload:{event_id:'wrapped'}}]) {
      lastWs.onmessage({data:JSON.stringify({type:'error',code:'session_access_denied',session_id:'revoked',...fields})})
    }
    expect((await draftStore.read(id)).edit?.text).toBe('unsent')
    lastWs.onmessage({data:JSON.stringify({type:'session_access_revoked',session_id:'revoked'})})
    await vi.waitFor(async () => { await expect(draftStore.read(id)).rejects.toThrow('session removed') })
    expect((await draftStore.read(login(9))).edit?.text).toBe('unsent')
    expect((await draftStore.read(login(7,'/different'))).edit?.text).toBe('unsent')
  } finally {
    personalReadCache.invalidate()
  }
})

test('burst cooldown avoids wasted tickets and releases one buffered replay only on admission', async () => {
  vi.useFakeTimers()
  mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
  vi.resetModules()
  const socket = (await import('../useWebSocket')).useWebSocket()
  await socket.connect()
  const denied = lastWs
  denied.readyState = FakeWS.OPEN
  denied.onopen()
  socket.send({ type: 'replay', session_id: 'A', req_id: 123 })
  denied.onmessage({ data: JSON.stringify({ type: 'disconnect', reason: 'burst_rate_limit', retryable: true, retry_after_ms: 9543 }) })
  denied.readyState = FakeWS.CLOSED
  denied.onclose({ code: 4029, reason: 'burst rate limit exceeded' })
  await vi.advanceTimersByTimeAsync(9542)
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  expect(socket.connected.value).toBe(false)
  expect(socket.send({ type: 'user_message' })).toBe(false)
  await vi.advanceTimersByTimeAsync(251)
  expect(globalThis.fetch).toHaveBeenCalledTimes(2)
  expect(capturedUrls[0]).toContain('burst_retry=1')
  const frames = vi.spyOn(lastWs, 'send')
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  expect(socket.connected.value).toBe(false)
  admit(lastWs)
  expect(frames.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual(['list_daemons', 'set_locale', 'replay'])
})

test.each([[1006, 9543], [4029, -10], [4029, 1e12], [4029, '9543']])(
  'rejects mismatched close code or invalid burst hints (%s, %s)', async (code, delay) => {
    vi.useFakeTimers()
    mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
    vi.resetModules()
    const socket = (await import('../useWebSocket')).useWebSocket()
    await socket.connect()
    lastWs.readyState = FakeWS.OPEN
    lastWs.onopen()
    lastWs.onmessage({ data: JSON.stringify({ type: 'disconnect', reason: 'burst_rate_limit', retryable: true, retry_after_ms: delay }) })
    lastWs.readyState = FakeWS.CLOSED
    lastWs.onclose({ code, reason: 'burst rate limit exceeded' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(capturedUrls).toHaveLength(2)
  },
)

test('old account cooldown cannot reconnect or flush its pending replay after account switching', async () => {
  vi.useFakeTimers()
  mockUser.value = { id: 1 }
  mockAccessToken.value = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
  vi.resetModules()
  const socket = (await import('../useWebSocket')).useWebSocket()
  await socket.connect()
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  socket.send({ type: 'replay', session_id: 'A' })
  lastWs.onmessage({ data: JSON.stringify({ type: 'disconnect', reason: 'burst_rate_limit', retryable: true, retry_after_ms: 9543 }) })
  lastWs.readyState = FakeWS.CLOSED
  lastWs.onclose({ code: 4029, reason: 'burst rate limit exceeded' })
  mockUser.value = { id: 2 }
  await vi.advanceTimersByTimeAsync(11000)
  expect(capturedUrls).toHaveLength(1)
  await socket.connect()
  const frames = vi.spyOn(lastWs, 'send')
  lastWs.readyState = FakeWS.OPEN
  lastWs.onopen()
  admit(lastWs)
  expect(frames.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual(['list_daemons', 'set_locale'])
})

import { describe, expect, test, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { Router } from '../router.js'

function socket() {
  const sent: any[] = []
  return {
    OPEN: 1,
    readyState: 1,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    close: vi.fn(),
    sent,
  } as any
}

function attachDaemon(router: Router, ws: any) {
  ;(router as any).daemons.set('daemon-a', {
    ws, daemonId: 'daemon-a', hostname: 'host-a', agents: [], userId: 7,
    registrationId: 'registration-a', startedAt: 11, lastHeartbeatAt: Date.now(),
  })
  ;(router as any).daemonSeq.set('daemon-a', {
    startedAt: 11, persistedHigh: 0, pending: new Set(), effects: new Map(),
    draining: false, inflight: new Set(), baselineSet: false, accepting: true,
  })
}

describe('session history read router control plane', () => {
  test('a prior subscription is not sufficient to receive another owner’s live content', () => {
    const router = new Router({ query: vi.fn() } as any)
    const previous = socket(), current = socket()
    router.registerClient(previous, 7)
    router.registerClient(current, 8)
    for (const ws of [previous, current]) (router as any).clients.get(ws).subscribedSessions.add('target')
    const payload = { type: 'agent_text', session_id: 'target', text: 'private' }
    try {
      for (const userId of [null, 8]) router.deliverMaterializedEvent({
        userId, audience: 'session', sessionId: 'target', type: 'agent_text', payload,
        eventId: 1, requestId: null, ordinal: 0, deliveryKey: 'event:1:session:-:0',
      })
      expect(previous.sent).toEqual([])
      expect(current.sent).toEqual([payload])
    } finally { router.stop() }
  })

  test.each(['replay', 'replay_subagent', 'replay_task_snapshot', 'get_session_meta'])(
    '%s cannot skip the owner lookup through a malformed session ID', async type => {
      const pool = { query: vi.fn() }
      const router = new Router(pool as any)
      const ws = socket()
      router.registerClient(ws, 7)
      try {
        for (const session_id of [undefined, '', false, 0, ['target']]) {
          await router.handleClientMessage(ws, { type, session_id, agent_id: 'child' })
          expect(ws.sent.pop()).toMatchObject({ type: 'error' })
        }
        expect(pool.query).not.toHaveBeenCalled()
      } finally { router.stop() }
    },
  )

  test('a replaced daemon connection cannot receive the in-flight result', async () => {
    const ws = socket(), next = socket()
    const broker = { read: vi.fn(async () => {
      attachDaemon(router, next)
      return { type: 'session_history_read_result', messages: [{ content: 'private' }] }
    }) }
    const router = new Router({ query: vi.fn() } as any, { sessionHistoryReadBroker: broker as any })
    attachDaemon(router, ws)
    try {
      router.handleDaemonMessage('daemon-a', {
        type: 'session_history_read', request_id: 'r1',
        source_session_id: 'source-a', target_session_id: 'target-b',
      }, ws, 11)
      await vi.waitFor(() => expect(broker.read).toHaveBeenCalledOnce())
      expect(ws.sent).toEqual([])
      expect(next.sent).toEqual([])
    } finally { router.stop() }
  })

  test('a stale route cannot forward a session metadata request to a different account', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [{ daemon_id: 'daemon-a', agent_type: 'codex' }] })) }
    const router = new Router(pool as any)
    const daemon = socket(), client = socket()
    attachDaemon(router, daemon)
    router.registerClient(client, 8)
    try {
      await router.handleClientMessage(client, { type: 'get_session_meta', session_id: 'target' })
      expect(daemon.sent).toEqual([])
      expect(client.sent.at(-1)).toMatchObject({ type: 'error' })
    } finally { router.stop() }
  })

  test('production wiring is explicitly feature-gated', () => {
    const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
    expect(source).toContain("process.env.SESSION_HISTORY_MCP === 'on'")
    expect(source).toContain('createSessionHistoryReadBroker({')
  })

  test('derives account and daemon identity from the authenticated socket', async () => {
    const ws = socket()
    const broker = {
      read: vi.fn(async () => ({
        type: 'session_history_read_result', source_session_id: 'source-a',
        target_session_id: 'target-b', messages: [], has_more: false,
        large_session: false, snapshot_through_event_id: '0', synced_through_at: null,
        possibly_incomplete: false, untrusted_content: true,
      })),
    }
    const router = new Router({ query: vi.fn() } as any, { sessionHistoryReadBroker: broker as any })
    attachDaemon(router, ws)

    router.handleDaemonMessage('daemon-a', {
      type: 'session_history_read', request_id: 'request-1',
      source_session_id: 'source-a', target_session_id: 'target-b',
      user_id: 999,
    }, ws, 11)
    await vi.waitFor(() => expect(ws.sent).toHaveLength(1))

    expect(broker.read).not.toHaveBeenCalled()
    expect(ws.sent[0]).toEqual({
      type: 'session_history_read_error', request_id: 'request-1', code: 'invalid_request',
    })
    router.stop()
  })

  test('routes a valid request without persisting it as an event', async () => {
    const ws = socket()
    const pool = { query: vi.fn() }
    const broker = {
      read: vi.fn(async (identity: any) => ({
        type: 'session_history_read_result', source_session_id: 'source-a',
        target_session_id: 'target-b', messages: [], has_more: false,
        large_session: false, snapshot_through_event_id: '0', synced_through_at: null,
        possibly_incomplete: false, untrusted_content: true, identity,
      })),
    }
    const router = new Router(pool as any, { sessionHistoryReadBroker: broker as any })
    attachDaemon(router, ws)

    router.handleDaemonMessage('daemon-a', {
      type: 'session_history_read', request_id: 'request-2',
      source_session_id: 'source-a', target_session_id: 'target-b',
    }, ws, 11)
    await vi.waitFor(() => expect(ws.sent).toHaveLength(1))

    expect(broker.read).toHaveBeenCalledWith(
      { userId: 7, daemonId: 'daemon-a' },
      { sourceSessionId: 'source-a', targetSessionId: 'target-b' },
    )
    expect(pool.query).not.toHaveBeenCalled()
    expect(ws.sent[0]).toMatchObject({
      type: 'session_history_read_result', request_id: 'request-2',
      identity: { userId: 7, daemonId: 'daemon-a' },
    })
    router.stop()
  })

  test('answers feature_disabled when Relay has no read broker', async () => {
    const ws = socket()
    const router = new Router({ query: vi.fn() } as any)
    attachDaemon(router, ws)
    router.handleDaemonMessage('daemon-a', {
      type: 'session_history_read', request_id: 'request-3',
      source_session_id: 'source-a', target_session_id: 'target-b',
    }, ws, 11)
    await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
    expect(ws.sent[0]).toEqual({
      type: 'session_history_read_error', request_id: 'request-3', code: 'feature_disabled',
    })
    router.stop()
  })
})

import { initialPolicy } from '../quota-policy.js'
import {nativeAliasUnitResult} from './fixtures/native-alias-unit.js'
import { describe, expect, test, vi } from 'vitest'
import { Router } from '../router.js'
import {
  RealtimeOutboxConsumer,
  type RealtimeOutboxClaim,
  type RealtimeOutboxRow,
} from '../materialization/realtime-outbox.js'

function ws(): any {
  const sent: any[] = []
  return {
    readyState: 1,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    close: vi.fn(), terminate: vi.fn(), _sent: sent,
  }
}

function pool(): any {
  const calls: Array<{ sql: string; params: any[] }> = []
  const value: any = {
    _calls: calls,
    query: vi.fn(async (sql: string, params: any[] = []) => {
      const native=nativeAliasUnitResult(sql,params);if(native)return native
      calls.push({ sql, params })
      if (sql.includes('SELECT plan, whitelist')) return {rows:[{plan:'free',whitelist:false,version:1,policy:initialPolicy()}]}
      if(sql.includes('session_allowed'))return {rows:[{session_exists:true,session_allowed:true,session_retired:false}],rowCount:1}
      if (/SELECT 1 FROM deleted_sessions/i.test(sql)) return { rows: [], rowCount: 0 }
      if (/SELECT 1 FROM sessions/i.test(sql)) return { rows: [{ ok: 1 }], rowCount: 1 }
      if (/SELECT daemon_id FROM sessions/i.test(sql)) return { rows: [{ daemon_id: 'd1' }], rowCount: 1 }
      if (/INSERT INTO events/i.test(sql)) return { rows: [{ id: 1 }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    }),
  }
  value.connect = vi.fn(async () => ({ query: value.query, release: vi.fn() }))
  return value
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('OpenCode interaction router', () => {
  test('routes owned interaction operations only to the session daemon', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const client = ws()
    router.registerClient(client, 7)
    ;(router as any).sessionToDaemon.set('ses_1', 'd1')
    daemon._sent.length = 0

    await router.handleClientMessage(client, { type: 'set_session_agent', session_id: 'ses_1', agent_name: 'build' })
    await router.handleClientMessage(client, { type: 'set_session_model', session_id: 'ses_1', model: 'openai/gpt-5', request_id: 'model_1' })
    await router.handleClientMessage(client, { type: 'question_response', session_id: 'ses_1', request_id: 'que_1', answers: [['A']] })
    await router.handleClientMessage(client, { type: 'approval_response', session_id: 'ses_1', request_id: 'per_1', action: 'always' })

    expect(daemon._sent).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'set_session_agent', session_id: 'ses_1', agent_name: 'build' }),
      expect.objectContaining({ type: 'set_session_model', session_id: 'ses_1', model: 'openai/gpt-5', request_id: 'model_1' }),
      expect.objectContaining({ type: 'question_response', request_id: 'que_1', answers: [['A']] }),
      expect.objectContaining({ type: 'approval_response', request_id: 'per_1', action: 'always' }),
    ]))
  })

  test('routes DSH model effort and native permission preset without dropping fields', async () => {
    const router = new Router(pool())
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['dsh'] }, 7)
    const client = ws()
    router.registerClient(client, 7)
    ;(router as any).sessionToDaemon.set('dsh-session', 'd1')
    const selection = { type:'set_session_model', session_id:'dsh-session', model:'deepseek-account/deepseek-flash', effort:'off', request_id:'dsh-model' }
    const permission = { type:'set_permission_config', session_id:'dsh-session', permission:{agent:'dsh',preset:'read-only'} }
    await router.handleClientMessage(client, selection)
    await router.handleClientMessage(client, permission)
    expect(daemon._sent).toEqual(expect.arrayContaining([expect.objectContaining(selection),expect.objectContaining(permission)]))
  })

  test('persists confirmed agent change and broadcasts to subscribed clients', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const client = ws()
    router.registerClient(client, 7)
    ;(router as any).clients.get(client).subscribedSessions.add('ses_1')

    router.handleDaemonMessage('d1', { type: 'session_agent_changed', session_id: 'ses_1', current_agent: 'build', seq: 9 })
    await tick()

    expect(db._calls.some((call: any) => /UPDATE sessions SET active_agent/i.test(call.sql) && call.params[0] === 'build')).toBe(true)
    expect(db._calls.some((call: any) => /INSERT INTO events/i.test(call.sql) && call.params.includes('session_agent_changed'))).toBe(true)
    expect(client._sent).toContainEqual(expect.objectContaining({ type: 'session_agent_changed', current_agent: 'build' }))
  })

  test('preserves full asked and remote resolved payloads across relay', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const client = ws()
    router.registerClient(client, 7)
    ;(router as any).clients.get(client).subscribedSessions.add('ses_1')

    const asked = {
      type: 'approval_request', session_id: 'ses_1', request_id: 'per_1', permission_name: 'bash',
      patterns: ['git *'], always: ['git status'], metadata: { command: 'git status' }, permission_version: 'legacy', seq: 10,
    }
    const permissionResolved = { type: 'approval_resolved', session_id: 'ses_1', request_id: 'per_1', action: 'always', approved: true, reason: 'resolved_elsewhere', seq: 11 }
    const questionResolved = { type: 'question_resolved', session_id: 'ses_1', request_id: 'que_1', answers: [['A'], ['B', 'custom']], rejected: false, reason: 'resolved_elsewhere', seq: 12 }
    router.handleDaemonMessage('d1', asked)
    router.handleDaemonMessage('d1', permissionResolved)
    router.handleDaemonMessage('d1', questionResolved)
    await tick()

    expect(client._sent).toEqual(expect.arrayContaining([asked, permissionResolved, questionResolved]))
    const persisted = db._calls.filter((call: any) => /INSERT INTO events/i.test(call.sql))
    expect(persisted.some((call: any) => call.params.includes('approval_request') && call.params.some((value: any) => typeof value === 'string' && value.includes('git status')))).toBe(true)
    expect(persisted.some((call: any) => call.params.includes('approval_resolved') && call.params.some((value: any) => typeof value === 'string' && value.includes('always')))).toBe(true)
    expect(persisted.some((call: any) => call.params.includes('question_resolved') && call.params.some((value: any) => typeof value === 'string' && value.includes('custom')))).toBe(true)
  })

  test('persists and broadcasts managed control claims from session discovery', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const client = ws()
    router.registerClient(client, 7)

    router.handleDaemonMessage('d1', {
      type: 'session_discovered', session_id: 'ses_managed', agent: 'opencode', cwd: '/repo', status: 'idle',
      control_mode: 'managed', capabilities: ['shared_runtime', 'terminal_coapproval', 'questions'], seq: 20,
    })
    await tick()

    const upsert = db._calls.find((call: any) => /INSERT INTO sessions/i.test(call.sql))
    expect(upsert?.sql).toMatch(/control_mode, capabilities/)
    expect(upsert?.params).toEqual(expect.arrayContaining(['managed', JSON.stringify(['shared_runtime', 'terminal_coapproval', 'questions'])]))
    expect(client._sent).toContainEqual(expect.objectContaining({
      type: 'session_discovered', session_id: 'ses_managed', control_mode: 'managed',
      capabilities: ['shared_runtime', 'terminal_coapproval', 'questions'],
    }))
  })

  test('directs resolved_elsewhere to the submitter and broadcasts the final resolution to all devices', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const first = ws()
    const second = ws()
    router.registerClient(first, 7)
    router.registerClient(second, 7)
    ;(router as any).sessionToDaemon.set('ses_1', 'd1')
    ;(router as any).clients.get(first).subscribedSessions.add('ses_1')
    ;(router as any).clients.get(second).subscribedSessions.add('ses_1')

    await router.handleClientMessage(first, { type: 'approval_response', session_id: 'ses_1', request_id: 'per_1', action: 'once' })
    await router.handleClientMessage(second, { type: 'approval_response', session_id: 'ses_1', request_id: 'per_1', action: 'always' })
    first._sent.length = 0
    second._sent.length = 0

    const idempotent = {
      type: 'interaction_result', session_id: 'ses_1', request_id: 'per_1', operation: 'approval_response',
      status: 'resolved_elsewhere', reason: 'resolved_elsewhere', seq: 30,
    }
    router.handleDaemonMessage('d1', idempotent)
    await tick()

    expect(first._sent).toContainEqual(idempotent)
    expect(second._sent).not.toContainEqual(idempotent)

    const resolution = {
      type: 'approval_resolved', session_id: 'ses_1', request_id: 'per_1', action: 'once', approved: true, seq: 31,
    }
    router.handleDaemonMessage('d1', resolution)
    await tick()
    expect(first._sent).toContainEqual(resolution)
    expect(second._sent).toContainEqual(resolution)
  })

  test('recovers durable interaction feedback to one same-owner client after origin state is lost', async () => {
    const router = new Router(pool())
    const owner = ws()
    const otherOwner = ws()
    router.registerClient(owner, 7)
    router.registerClient(otherOwner, 8)
    const payload = {
      type: 'interaction_result', session_id: 'ses_1', request_id: 'per_1',
      operation: 'approval_response', status: 'ok',
    }

    expect(await router.deliverMaterializedEvent({
      inboxId: 11, daemonId: 'd1', eventId: null, userId: 7,
      audience: 'interaction-origin', sessionId: 'ses_1', requestId: 'per_1',
      ordinal: 0, deliveryKey: 'inbox:11:interaction-origin:per_1:0',
      type: 'interaction_result', payload,
    })).toBe(true)

    expect(owner._sent).toContainEqual(payload)
    expect(otherOwner._sent).not.toContainEqual(payload)
  })

  test('does not claim durable interaction feedback delivered without an eligible owner', async () => {
    const router = new Router(pool())
    const otherOwner = ws()
    router.registerClient(otherOwner, 8)

    expect(await router.deliverMaterializedEvent({
      inboxId: 12, daemonId: 'd1', eventId: null, userId: 7,
      audience: 'interaction-origin', sessionId: 'ses_1', requestId: 'per_1',
      ordinal: 0, deliveryKey: 'inbox:12:interaction-origin:per_1:0',
      type: 'interaction_result',
      payload: { type: 'interaction_result', operation: 'approval_response' },
    })).toBe(false)
    expect(otherOwner._sent).toHaveLength(0)
  })

  test('a stale origin cannot receive or acknowledge another owner’s pending receipt', () => {
    const router = new Router(pool())
    const stale = ws()
    router.registerClient(stale, 7)
    ;(router as any).trackInteractionClient('ses_1', 'per_1', 'approval_response', stale)
    router.unregisterClient(stale)
    router.registerClient(stale, 8)
    try {
      expect(router.deliverMaterializedEvent({
        inboxId: 13, daemonId: 'd1', eventId: null, userId: 7,
        audience: 'interaction-origin', sessionId: 'ses_1', requestId: 'per_1',
        ordinal: 0, deliveryKey: 'inbox:13:interaction-origin:per_1:0',
        type: 'interaction_result',
        payload: { type: 'interaction_result', operation: 'approval_response' },
      })).toBe(false)
      expect(stale._sent).toEqual([])
    } finally { router.stop() }
  })

  test('internal queue dispatch is not an online recipient or a reconnect', async () => {
    const connected: Array<number | null> = []
    const router = new Router(pool(), { onClientConnected: userId => connected.push(userId) })
    const receipt = {
      inboxId: 12, daemonId: 'd1', eventId: null, userId: 7,
      audience: 'interaction-origin' as const, sessionId: 'ses_1', requestId: 'per_1',
      ordinal: 0, deliveryKey: 'inbox:12:interaction-origin:per_1:0',
      type: 'interaction_result',
      payload: { type: 'interaction_result', operation: 'approval_response' },
    }
    router.startMessageQueue()
    const dispatch = (router as any).messageQueue.dispatch(7, 'ses_1', { content: 'test', request_id: 'queue-1' })
    try {
      expect(router.deliverMaterializedEvent(receipt)).toBe(false)
      expect(connected).toEqual([])
      const client = ws()
      router.registerClient(client, 7)
      router.registerClient(client, 7)
      expect(connected).toEqual([7])
      expect(router.deliverMaterializedEvent(receipt)).toBe(true)
      expect(client._sent).toEqual([receipt.payload])
    } finally {
      await dispatch
      router.stop()
    }
  })

  test('skips quota reads for offline owners, closed sockets and internal queue dispatch', async () => {
    const db = pool()
    const router = new Router(db)
    const offline = ws(), virtual = ws(), other = ws()
    offline.readyState = 3
    router.registerClient(offline, 7)
    router.registerClient(virtual, 7, 'queue')
    router.registerClient(other, 8)
    try {
      const before = db._calls.length
      await router.broadcastQuotaStatus(7)
      expect(db._calls.length).toBe(before)
      expect([...offline._sent, ...virtual._sent, ...other._sent]).toEqual([])
    } finally { router.stop() }
  })

  test('an initial quota refresh targets one connection and cannot overwrite a newer snapshot or cross accounts', async () => {
    const db = pool()
    const router = new Router(db)
    const first = ws(), second = ws()
    router.registerClient(first, 7)
    router.registerClient(second, 7)
    const slowRefresh = () => {
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      db.query.mockImplementationOnce(async () => {
        await pending
        return { rows: [{ plan: 'pro', whitelist: false, version: 1, policy: initialPolicy() }] }
      })
      const result = router.broadcastQuotaStatus(7, first)
      return async () => { release(); await result }
    }
    try {
      await router.broadcastQuotaStatus(7, second)
      expect(first._sent).toHaveLength(0)
      expect(second._sent).toHaveLength(1)
      const finish = slowRefresh()
      await router.broadcastQuotaStatus(7)
      await finish()
      expect(first._sent).toHaveLength(1)
      expect(second._sent).toHaveLength(2)
      const afterSwitch = slowRefresh()
      router.unregisterClient(first)
      router.registerClient(first, 8)
      await afterSwitch()
      expect(first._sent).toHaveLength(1)
    } finally { router.stop() }
  })

  test('refreshes each connected quota once per claim and sends every subscribed payload', async () => {
    const db = pool()
    const router = new Router(db)
    const owner = ws(), second = ws(), other = ws(), virtual = ws()
    router.registerClient(owner, 7)
    router.registerClient(second, 7)
    router.registerClient(other, 8)
    router.registerClient(virtual, 7, 'queue')
    ;(router as any).clients.get(owner).subscribedSessions.add('s7')
    const rows = Array.from({ length: 100 }, (_, i): RealtimeOutboxRow => ({
      outboxId: i + 1, inboxId: i + 1, daemonId: 'd1', eventId: i + 1,
      userId: i < 98 ? 7 : i === 98 ? 8 : 9, audience: 'session', sessionId: i < 98 ? 's7' : 'other',
      requestId: null, ordinal: 0, deliveryKey: 'event:' + i, type: 'session_status',
      payload: { type: 'session_status', status: 'running', seq: i },
    }))
    const consumer = new RealtimeOutboxConsumer({
      repository: { claimUndelivered: async () => ({ rows, markDelivered: vi.fn(), commit: vi.fn(), rollback: vi.fn() }) },
      prepareBatch: batch => router.prepareDurableDeliveries(batch),
      deliver: row => router.deliverMaterializedEvent(row),
    })
    try {
      await consumer.runOnce()
      expect(owner._sent.filter((m: any) => m.type === 'session_status').map((m: any) => m.seq))
        .toEqual(Array.from({ length: 98 }, (_, i) => i))
      await consumer.runOnce()
      for (const client of [owner, second, other]) {
        expect(client._sent.filter((m: any) => m.type === 'quota_status')).toHaveLength(2)
      }
      expect(virtual._sent).toHaveLength(0)
      expect(db._calls.filter((q: any) => q.sql.includes('SELECT plan, whitelist')).map((q: any) => q.params[0]))
        .toEqual([7, 8, 7, 8])
    } finally { router.stop() }
  })

  test('retries durable quota refresh before marking delivery and does not duplicate business payload', async () => {
    const router = new Router(pool())
    const owner = ws()
    router.registerClient(owner, 7)
    ;(router as any).clients.get(owner).subscribedSessions.add('ses_1')
    const quota = vi.spyOn(router, 'broadcastQuotaStatus')
      .mockRejectedValueOnce(new Error('quota database unavailable'))
      .mockImplementationOnce(async (userId) => {
        ;(router as any).broadcastToUser(userId, { type: 'quota_status', remaining: 1 })
      })
    const delivery: RealtimeOutboxRow = {
      outboxId: 91,
      inboxId: 51,
      daemonId: 'd1',
      eventId: 301,
      userId: 7,
      audience: 'session',
      sessionId: 'ses_1',
      requestId: null,
      ordinal: 0,
      deliveryKey: 'event:301:session:-:0',
      type: 'session_status',
      payload: { type: 'session_status', session_id: 'ses_1', status: 'completed' },
    }
    const makeClaim = (): RealtimeOutboxClaim => ({
      rows: [delivery],
      markDelivered: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
    })
    const first = makeClaim()
    const second = makeClaim()
    const repository = {
      claimUndelivered: vi.fn()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second),
    }
    const consumer = new RealtimeOutboxConsumer({
      repository,
      prepareBatch: rows => router.prepareDurableDeliveries(rows),
      deliver: row => router.deliverMaterializedEvent(row),
    })

    await expect(consumer.runOnce()).rejects.toThrow('quota database unavailable')
    expect(first.markDelivered).not.toHaveBeenCalled()
    expect(owner._sent).toHaveLength(0)
    await consumer.runOnce()

    expect(second.markDelivered).toHaveBeenCalledWith([91])
    expect(owner._sent.filter((message: any) => message.type === 'session_status')).toHaveLength(1)
    expect(owner._sent.filter((message: any) => message.type === 'quota_status')).toHaveLength(1)
    expect(quota).toHaveBeenCalledTimes(2)
  })

  test('refreshes persisted control state from session metadata', async () => {
    const db = pool()
    const router = new Router(db)
    const daemon = ws()
    await router.registerDaemon(daemon, { type: 'register', daemon_id: 'd1', hostname: 'host', agents: ['opencode'] }, 7)
    const client = ws()
    router.registerClient(client, 7)
    ;(router as any).clients.get(client).subscribedSessions.add('ses_1')

    const metadata = {
      type: 'session_meta', session_id: 'ses_1', control_mode: 'managed',
      capabilities: ['shared_runtime', 'terminal_coapproval', 'questions'], seq: 40,
    }
    router.handleDaemonMessage('d1', metadata)
    await tick()

    expect(db._calls.some((call: any) => /UPDATE sessions SET control_mode/i.test(call.sql) && call.params[0] === 'managed')).toBe(true)
    expect(client._sent).toContainEqual(metadata)
  })
})

test('inventory refresh preserves live registration/cursors and broadcasts DSH additions and removals', async()=>{
 const db=pool(),router=new Router(db),daemon=ws(),client=ws()
 await router.registerDaemon(daemon,{type:'register',daemon_id:'d1',started_at:123,agents:['codex']},1)
 router.registerClient(client,1)
 const before=(router as any).daemons.get('d1'), cursor=(router as any).daemonSeq.get('d1')
 const start=db._calls.length
 const message={type:'register',daemon_id:'d1',started_at:123,agents:['dsh'],agent_manageable:{dsh:false},
   capabilities:['team_collaboration_dispatch_v1','team_collaboration_context_v1','team_collaboration_dsh_v1','unknown']}
 expect(await router.refreshDaemonAgents(daemon,message,1)).toBe(true)
 expect((router as any).daemons.get('d1')).toBe(before)
 expect((router as any).daemonSeq.get('d1')).toBe(cursor)
 expect(before.collaborationCapabilities).toContain('team_collaboration_dsh_v1')
 expect(before.collaborationCapabilities).not.toContain('unknown')
 expect(client._sent).toContainEqual(expect.objectContaining({type:'daemon_status',agents:[{type:'dsh',version:'',latest:'',manageable:false}]}))
 expect(db._calls.slice(start).find((call:any)=>/UPDATE daemons SET agents/.test(call.sql))).toMatchObject({params:expect.arrayContaining([before.registrationId])})
 expect(await router.refreshDaemonAgents(ws(),message,1)).toBe(false)
 expect(await router.refreshDaemonAgents(daemon,{...message,started_at:456},1)).toBe(false)
 expect(await router.refreshDaemonAgents(daemon,message,2)).toBe(false)
 expect(await router.refreshDaemonAgents(daemon,{...message,agents:[],capabilities:[]},1)).toBe(true)
 expect(client._sent.at(-1)).toMatchObject({type:'daemon_status',agents:[]})
})

test('inventory refresh cannot bypass an expired authentication lease', async () => {
  const db = pool(), router = new Router(db), daemon = ws()
  const message = { type: 'register', daemon_id: 'd1', started_at: 123, agents: ['dsh'] }
  await router.registerDaemon(daemon, message, 1)
  ;(router as any).daemons.get('d1').tokenJti = 'expired-lease'
  vi.spyOn((router as any).authLeases, 'isUsable').mockReturnValue(false)
  const start = db._calls.length
  expect(await router.refreshDaemonAgents(daemon, message, 1)).toBe(false)
  expect(db._calls.slice(start).some((call: any) => /UPDATE daemons SET agents/.test(call.sql))).toBe(false)
})

test('registration and refresh retain delivery capability only while explicitly advertised', async () => {
  const db = pool(), router = new Router(db), daemon = ws()
  const message = { type: 'register', daemon_id: 'delivery-daemon', started_at: 123, agents: ['codex'],
    capabilities: ['team_collaboration_dispatch_v1', 'team_task_delivery_v1', 'team_task_delivery_v1', 'team_task_steps_v1', 'unknown'] }
  await router.registerDaemon(daemon, message, 7)
  const registered = (router as any).daemons.get('delivery-daemon')
  expect(registered.collaborationCapabilities).toEqual(['team_collaboration_dispatch_v1', 'team_task_delivery_v1', 'team_task_steps_v1'])
  expect(db._calls.some((call: any) => /INSERT INTO daemons/.test(call.sql)
    && call.params.includes(JSON.stringify(registered.collaborationCapabilities)))).toBe(true)
  expect(await router.refreshDaemonAgents(daemon, { ...message, capabilities: ['team_collaboration_dispatch_v1'] }, 7)).toBe(true)
  expect(registered.collaborationCapabilities).not.toContain('team_task_delivery_v1')
  expect(registered.collaborationCapabilities).not.toContain('team_task_steps_v1')
  expect(await router.refreshDaemonAgents(daemon, message, 7)).toBe(true)
  expect(registered.collaborationCapabilities).toEqual(['team_collaboration_dispatch_v1', 'team_task_delivery_v1', 'team_task_steps_v1'])
  const updates = db._calls.filter((call: any) => /UPDATE daemons SET agents/.test(call.sql))
  expect(updates.at(-1).params).toContain(JSON.stringify(registered.collaborationCapabilities))
})

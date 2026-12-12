import { describe, expect, test, vi } from 'vitest'

import { Router } from '../router.js'

function socket() {
  const sent: unknown[] = []
  return {
    OPEN: 1,
    readyState: 1,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    close: vi.fn(),
    sent,
  } as any
}

describe('Team collaboration WebSocket subscriptions', () => {
  test('rejects forged internal dispatch before ownership lookup or native routing', async () => {
    const pool = { query: vi.fn() }
    const router = new Router(pool as any)
    const ws = socket()
    router.registerClient(ws, 7)
    try {
      for (const msg of [
        { type: 'collaboration_session_create' },
        { type: 'collaboration_user_message', session_id: 'owned' },
        { type: 'session_create', collaboration: { owner_user_id: 7 } },
        { type: 'user_message', session_id: 'owned', team_context: {} },
        { type: 'set_model', session_id: 'owned', config_hash: 'forged' },
      ]) {
        await router.handleClientMessage(ws, { ...msg, request_id: 'forgery' })
        expect(ws.sent.at(-1)).toMatchObject({ code: 'team_internal_command_forbidden' })
      }
      expect(pool.query).not.toHaveBeenCalled()
    } finally { router.stop() }
  })
  test('authorizes subscriptions, broadcasts only to participants, and revokes immediately', async () => {
    const authorizer = { canSubscribe: vi.fn(async (userId: number) => userId === 7) }
    const router = new Router({ query: vi.fn() } as any, { teamSubscriptionAuthorizer: authorizer })
    const allowed = socket()
    const denied = socket()
    router.registerClient(allowed, 7)
    router.registerClient(denied, 8)

    await router.handleClientMessage(allowed, { type: 'team_collaboration_subscribe', team_session_id: 'css_1' })
    await router.handleClientMessage(denied, { type: 'team_collaboration_subscribe', team_session_id: 'css_1' })
    expect(allowed.sent[0]).toMatchObject({ type: 'team_collaboration_subscription', subscribed: true })
    expect(denied.sent[0]).toMatchObject({ type: 'team_collaboration_subscription_error', error: 'not_found' })

    await router.broadcastTeamEvent('css_1', [7], { event_seq: 4 })
    expect(allowed.sent[2]).toMatchObject({ type: 'team_collaboration_event', event: { event_seq: 4 } })
    expect(denied.sent).toHaveLength(1)

    router.revokeTeamSubscription('css_1', 7)
    expect(allowed.sent[3]).toEqual({ type: 'team_collaboration_access_revoked', team_session_id: 'css_1' })
    router.stop()
  })

  test('revalidates existing subscriptions after membership changes', async () => {
    let active = true
    const router = new Router({ query: vi.fn() } as any, {
      teamSubscriptionAuthorizer: { canSubscribe: vi.fn(async () => active) },
    })
    const ws = socket()
    router.registerClient(ws, 9)
    await router.handleClientMessage(ws, { type: 'team_collaboration_subscribe', team_session_id: 'css_2' })
    active = false
    await router.revalidateTeamSubscriptions()
    expect(ws.sent.at(-1)).toEqual({ type: 'team_collaboration_access_revoked', team_session_id: 'css_2' })
    router.stop()
  })

  test('does not push an event to a previously subscribed account after access is revoked', async () => {
    let active = true
    const router = new Router({ query: vi.fn() } as any, { teamSubscriptionAuthorizer: { canSubscribe: async () => active } })
    const ws = socket()
    router.registerClient(ws, 7)
    try {
      await router.handleClientMessage(ws, { type: 'team_collaboration_subscribe', team_session_id: 'css_1' })
      active = false
      await router.broadcastTeamEvent('css_1', [7], { content: 'Must stay private' })
      expect(ws.sent).toEqual([
        expect.objectContaining({ type: 'team_collaboration_subscription', subscribed: true }),
        { type: 'team_collaboration_access_revoked', team_session_id: 'css_1' },
      ])
    } finally { router.stop() }
  })

  test('a queued event with an older audience cannot revoke a newly authorized participant', async () => {
    let blocked = false
    let release!: (allowed: boolean) => void
    const router = new Router({ query: vi.fn() } as any, { teamSubscriptionAuthorizer: {
      canSubscribe: async userId => blocked && userId === 7 ? new Promise<boolean>(resolve => { release = resolve }) : true,
    } })
    const original = socket(), newcomer = socket()
    try {
      router.registerClient(original, 7)
      await router.handleClientMessage(original, { type: 'team_collaboration_subscribe', team_session_id: 'css_1' })
      blocked = true
      const event = router.broadcastTeamEvent('css_1', [7], { event_seq: 1 })
      await Promise.resolve()
      router.registerClient(newcomer, 8)
      await router.handleClientMessage(newcomer, { type: 'team_collaboration_subscribe', team_session_id: 'css_1' })
      blocked = false; release(true); await event
      expect(newcomer.sent).toEqual([expect.objectContaining({ type: 'team_collaboration_subscription', subscribed: true })])
      await router.broadcastTeamEvent('css_1', [7, 8], { event_seq: 2 })
      expect(newcomer.sent.at(-1)).toMatchObject({ type: 'team_collaboration_event', event: { event_seq: 2 } })
    } finally { router.stop() }
  })
  test('authorizes one journal batch for all devices, scopes rooms, and checks fresh rights on every send', async () => {
    const allowed = new Map([['a', new Set([7])], ['b', new Set([8])]])
    const authorizer = { canSubscribe: vi.fn(async () => true), authorizedParticipants: vi.fn(async () => allowed) }
    const router = new Router({ query: vi.fn() } as any, { teamSubscriptionAuthorizer: authorizer })
    const one = socket(), other = socket(), two = socket()
    const events = ['a', 'b', 'a'].map((team_session_id, i) => ({team_session_id, event_seq: i + 1})) as any
    try {
      router.registerClient(one, 7)
      router.registerClient(other, 7)
      router.registerClient(two, 8)
      for (const ws of [one, two]) {
        for (const id of ['a','b']) await router.handleClientMessage(ws, { type: 'team_collaboration_subscribe', team_session_id:id })
        ws.sent.length = 0
      }
      await router.broadcastTeamEvents(events, {} as any)
      expect(authorizer.authorizedParticipants).toHaveBeenCalledTimes(1)
      expect(authorizer.authorizedParticipants).toHaveBeenCalledWith(['a','b'], [7,8], expect.anything())
      expect(one.sent.filter((x:any) => x.event).map((x:any) => x.event.event_seq)).toEqual([1,3])
      expect(two.sent.filter((x:any) => x.event).map((x:any) => x.event.event_seq)).toEqual([2])
      expect(other.sent).toEqual(Array(2).fill({ type:'team_collaboration_session_changed', team_session_id:'a' }))
      expect(one.sent.filter((x:any) => x.type.endsWith('revoked'))).toHaveLength(1)
      allowed.clear()
      await router.revalidateTeamSubscriptions()
      expect(authorizer.authorizedParticipants).toHaveBeenCalledTimes(2)
      expect(one.sent.at(-1)).toEqual({type:'team_collaboration_access_revoked',team_session_id:'a'})
      expect(two.sent.at(-1)).toEqual({type:'team_collaboration_access_revoked',team_session_id:'b'})
      await router.broadcastTeamEvents(events, {} as any)
      expect(authorizer.authorizedParticipants).toHaveBeenCalledTimes(3)
      expect(other.sent).toHaveLength(2)
    } finally { router.stop() }
  })

  test('an authorization outage cannot deliver or acknowledge a journal batch, and retries keep their order', async () => {
    const authorizer = { canSubscribe: async () => true, authorizedParticipants: vi.fn()
      .mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValue(new Map([['a', new Set([7])]])) }
    const router = new Router({ query: vi.fn() } as any, {teamSubscriptionAuthorizer: authorizer})
    const ws = socket(), events = [{team_session_id:'a', event_seq:1}] as any
    try {
      router.registerClient(ws,7)
      await router.handleClientMessage(ws, {type:'team_collaboration_subscribe',team_session_id:'a'})
      await expect(router.broadcastTeamEvents(events, {} as any)).rejects.toThrow('temporarily unavailable')
      expect(ws.sent).toHaveLength(1)
      await router.broadcastTeamEvents(events, {} as any)
      expect(ws.sent.at(-1)).toMatchObject({type:'team_collaboration_event',event:{event_seq:1}})
    } finally { router.stop() }
  })
  test('disconnect and unsubscribe during authorization cannot leak a detail frame', async () => {
    let resolve!: (value:Map<string,Set<number>>)=>void
    const authorizer = {canSubscribe:async()=>true, authorizedParticipants:() => new Promise<Map<string,Set<number>>>(done=>{resolve=done})}
    const router=new Router({query:vi.fn()} as any,{teamSubscriptionAuthorizer:authorizer})
    const left=socket(),closed=socket()
    try {
      for (const ws of [left,closed]) {
        router.registerClient(ws,7)
        await router.handleClientMessage(ws,{type:'team_collaboration_subscribe',team_session_id:'a'})
      }
      const sending=router.broadcastTeamEvents([{team_session_id:'a',event_seq:1}] as any,{} as any)
      await Promise.resolve()
      await router.handleClientMessage(left,{type:'team_collaboration_unsubscribe',team_session_id:'a'})
      router.unregisterClient(closed)
      resolve(new Map([['a',new Set([7])]]))
      await sending
      expect(left.sent.at(-1)).toMatchObject({type:'team_collaboration_session_changed'})
      expect(left.sent.some((x:any)=>x.event)).toBe(false)
      expect(closed.sent).toHaveLength(1)
    } finally {router.stop()}
  })

  test('wakes recovery on inline and durable native receipts only', async () => {
    const wake=vi.fn()
    const router=new Router({query:vi.fn()} as any,{onPrivateResolution:wake})
    const delivery={audience:'session' as const,userId:7,sessionId:'native',requestId:'id',eventId:1,ordinal:1,deliveryKey:'key',payload:{}}
    try {
      router.deliverMaterializedEvent({...delivery,type:'agent_text'})
      expect(wake).not.toHaveBeenCalled()
      router.deliverMaterializedEvent({...delivery,type:'approval_resolved'})
      await router.deliverDurableMaterializedEvent({...delivery,inboxId:1,type:'question_resolved'})
      expect(wake).toHaveBeenCalledTimes(2)
    } finally {router.stop()}
  })
})

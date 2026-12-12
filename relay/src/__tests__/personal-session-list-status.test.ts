import { expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import type pg from 'pg'
import { Router } from '../router.js'
import * as db from '../db.js'

function browser(router: Router, user: number) {
  const messages: any[] = []
  const socket = {
    readyState: 1,
    send(raw: string) { messages.push(JSON.parse(raw)) },
    close() {},
  } as unknown as WebSocket
  router.registerClient(socket, user)
  return { socket, messages }
}

it('only projects status metadata for listed, owned sessions and reconciles a concurrent snapshot', async () => {
  const router = new Router({ query: vi.fn(async () => ({ rows: [] })) } as unknown as pg.Pool)
  const owner = browser(router, 7), legacy = browser(router, 7), other = browser(router, 8)
  const rows = () => [{session_id:'A',status:'idle'}]
  const list = vi.spyOn(db, 'listSessionsByUser').mockImplementation(async () => rows())
  const status = (id: string, userId: number, payload = {}) => router.deliverMaterializedEvent({
    inboxId:1, eventId:2, daemonId:'d', userId, sessionId:id, requestId:null,
    audience:'session', ordinal:0, deliveryKey:'test', type:'session_status',
    payload:{type:'session_status',session_id:id,status:'busy',detail:'private',...payload},
  })
  try {
    await router.handleClientMessage(owner.socket, {type:'list_sessions',watch_status:true})
    await router.handleClientMessage(legacy.socket, {type:'list_sessions'})
    await router.handleClientMessage(other.socket, {type:'list_sessions',watch_status:true})
    await vi.waitFor(() => expect(owner.messages.some(m => m.type === 'session_list')).toBe(true))
    // The WebSocket handler re-registers on each frame, including after the list arrives.
    router.registerClient(owner.socket, 7)
    status('A',7);status('hidden',7);status('A',7,{resync:true})
    expect(owner.messages.filter(m => m.type === 'session_status')).toEqual([{type:'session_status',session_id:'A',daemon_id:'d',status:'busy'}])
    expect([...other.messages,...legacy.messages].filter(m => m.type === 'session_status')).toEqual([])
    let finish!: (value: ReturnType<typeof rows>) => void
    list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await router.handleClientMessage(owner.socket,{type:'list_sessions',watch_status:true})
    // Opening a detail link also sends list_daemons and replay while list_sessions is pending.
    router.registerClient(owner.socket, 7)
    status('A',7,{status:'completed'});finish(rows())
    await vi.waitFor(() => expect(owner.messages.at(-1)?.sessions?.[0].status).toBe('completed'))
  } finally { list.mockRestore() }
})

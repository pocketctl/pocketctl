import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { initDB, lockSessionMaterializationFence, renameOwnedDaemonSession } from '../db.js'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { Router } from '../router.js'
import { readOwnedSessionRename, readSessionCreateResult, readSessionMetadata } from '../session-create-result.js'
import { claimQuotaReservationSession, reserveConcurrentSession } from '../quota.js'

function socket() {
  const messages: Record<string, unknown>[] = []
  return { readyState: 1, send: (raw: string) => messages.push(JSON.parse(raw)), messages, close: vi.fn() } as any
}

const integration = process.env.RUN_POSTGRES_INTEGRATION === '1' && process.env.TEST_DATABASE_URL
describe.skipIf(!integration)('personal create recovery on PostgreSQL', () => {
  let pool: pg.Pool, userId: number, daemonId: string
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
    const db = (await pool.query('SELECT current_database() AS name')).rows[0].name
    if (!db.includes('test')) throw new Error('Dedicated test database required')
    await initDB(pool)
    userId = (await pool.query("INSERT INTO users(email,password_hash) VALUES ($1,'x') RETURNING id", [randomUUID()+'@test.invalid'])).rows[0].id
    daemonId = randomUUID()
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,status) VALUES ($1,$2,'test','online')", [daemonId,userId])
  }, 120_000)
  afterAll(async () => { await pool?.end() })

  async function create() {
    const requestId = randomUUID(), sessionId = 'tmp-'+randomUUID()
    const read = { userId, daemonId, requestId, projectId: null }
    const grant = await reserveConcurrentSession(pool, {
      ...read, commandHash: 'hash', operation: 'create', agentType: 'codex', cwd: '/repo', limit: null,
    })
    if (!grant.allowed || !grant.reservationId) throw new Error('missing create grant')
    return { read, sessionId, binding: { ...read, reservationId: grant.reservationId, operation: 'create' as const, sessionId },
      input: { userId, daemonId, sessionId, inboxId: 0, eventType: 'session_created', receivedAt: new Date(),
        payload: { type: 'session_created', request_id: requestId, session_id: sessionId }, } }
  }

  test('retakes the alias fence, resumes step 1 under contention and returns a renamed canonical session', async () => {
    const { read, input, sessionId, binding } = await create()
    const materialized = await new EventMaterializer({ pool }).materialize(input, undefined, { deferEffects: true })
    // Simulate the pre-upgrade crash immediately after the original claim.
    await claimQuotaReservationSession(pool, binding)
    await pool.query('UPDATE events SET effect_step=1 WHERE id=$1', [materialized.eventId])
    expect((await readSessionCreateResult(pool, read))?.type).toBe('session_create_pending')
    const blocker = await pool.connect()
    let applied: Promise<void> | undefined
    try {
      await blocker.query('BEGIN')
      await lockSessionMaterializationFence(blocker, sessionId)
      applied = materialized.applyEffects!()
      // Force at least one bounded lock timeout before releasing the same fence.
      await new Promise(resolve => setTimeout(resolve, 650))
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
    await applied
    await materialized.finalizeEffect!()
    const realId = randomUUID()
    await renameOwnedDaemonSession(pool, { oldSessionId: sessionId, newSessionId: realId, userId, daemonId })
    expect(await readSessionCreateResult(pool, read)).toMatchObject({type:'session_created',session_id:realId})
    expect(await readSessionCreateResult(pool, {...read,daemonId:randomUUID()})).toMatchObject({type:'session_create_failed'})
    expect(await readSessionCreateResult(pool, {...read,projectId:randomUUID()})).toMatchObject({type:'session_create_failed'})
    expect(await readSessionCreateResult(pool, {...read,userId:userId+1})).toBeNull()
    // A historical claimed grant plus the exact owned event survives rename.
    await pool.query("UPDATE quota_reservations SET state='uncertain',settlement_reason='grant_timeout' WHERE id=$1",[binding.reservationId])
    await pool.query("UPDATE events SET effect_status='pending',effect_step=1 WHERE id=$1",[materialized.eventId])
    expect(await readSessionCreateResult(pool, read)).toMatchObject({type:'session_created',session_id:realId})
    const replay = await new EventMaterializer({pool}).materialize(input)
    expect(replay.deliveries[0].payload.session_id).toBe(realId)
    expect((await pool.query('SELECT state,session_id FROM quota_reservations WHERE id=$1',[binding.reservationId])).rows[0])
      .toEqual({state:'settled',session_id:sessionId})
    expect((await pool.query('SELECT effect_status FROM events WHERE id=$1',[materialized.eventId])).rows[0].effect_status).toBe('completed')
  }, 30_000)

  test('does not finalize ambiguous daemon replies and recovers the definitive reason', async () => {
    const { read } = await create()
    const engine = new EventMaterializer({pool})
    const failed = (reason:string) => engine.materialize({inboxId:0,userId,daemonId,sessionId:null,eventType:'session_create_failed',
      payload:{type:'session_create_failed',reason,request_id:read.requestId}})
    for (const reason of ['duplicate_request','native_session_create_uncertain']) {
      expect((await failed(reason)).deliveries[0].type).toBe('session_create_pending')
    }
    expect((await pool.query('SELECT state FROM quota_reservations WHERE user_id=$1 AND request_id=$2',[userId,read.requestId])).rows[0].state).toBe('pending')
    await failed('cwd_in_use')
    expect(await readSessionCreateResult(pool,read)).toMatchObject({type:'session_create_failed',reason:'cwd_in_use'})
    await pool.query('UPDATE quota_reservations SET command_hash=NULL,create_failure_reason=NULL WHERE user_id=$1 AND request_id=$2',[userId,read.requestId])
    expect(await readSessionCreateResult(pool,read)).toMatchObject({type:'session_create_failed',reason:'cwd_in_use'})
  })

  test.each([false,true])('prolonged lock contention and a missed UUID rename on reload, sequenced=%s', async sequenced => {
    const router = new Router(pool), daemon = socket(), client = socket()
    await router.registerDaemon(daemon, {type:'register',daemon_id:daemonId,hostname:'host',agents:[],supports_quota_grant:true}, userId)
    router.registerClient(client, userId)
    const requestId = randomUUID(), provisional = randomUUID(), canonical = randomUUID()
    await router.handleClientMessage(client, {type:'session_create',request_id:requestId,daemon_id:daemonId,agent:'codex',prompt:'launch once'})
    const blocker = await pool.connect()
    try {
      await blocker.query('BEGIN')
      if (sequenced) {
        // Interpose the competing transaction after the canonical event
        // commits, precisely in the ordered legacy path's deferral window.
        const engine = (router as any).materializer as EventMaterializer
        const materialize = engine.materialize.bind(engine)
        vi.spyOn(engine,'materialize').mockImplementationOnce(async (...args) => {
          const result = await materialize(...args)
          await lockSessionMaterializationFence(blocker,provisional)
          return result
        })
      } else {
        await lockSessionMaterializationFence(blocker, provisional)
      }
      router.handleDaemonMessage(daemonId, {type:'session_created',request_id:requestId,session_id:provisional,...(sequenced ? {seq:1} : {})})
      if (sequenced) {
        await vi.waitFor(() => expect((router as any).daemonSeq.get(daemonId)?.lockRetry).toBeTruthy(), {timeout:15000})
        expect((await pool.query('SELECT session_id FROM quota_reservations WHERE user_id=$1 AND request_id=$2',[userId,requestId])).rows[0].session_id)
          .toBe(provisional)
      } else {
        await new Promise(resolve => setTimeout(resolve, 2400))
      }
      expect(client.messages.filter((m:any) => m.type === 'session_created')).toHaveLength(0)
    } finally {
      await blocker.query('ROLLBACK'); blocker.release()
    }
    await vi.waitFor(() => expect(client.messages).toContainEqual(expect.objectContaining({
      type:'session_created',request_id:requestId,session_id:provisional,
    })), {timeout:15000})
    expect((await pool.query('SELECT state,session_id FROM quota_reservations WHERE user_id=$1 AND request_id=$2',[userId,requestId])).rows[0])
      .toEqual({state:'settled',session_id:provisional})
    await renameOwnedDaemonSession(pool,{oldSessionId:provisional,newSessionId:canonical,userId,daemonId})
    const restarted = new Router(pool), reconnected = socket()
    restarted.registerClient(reconnected,userId)
    await restarted.handleClientMessage(reconnected,{type:'replay',session_id:provisional})
    expect(reconnected.messages.at(-1)).toMatchObject({type:'session_id_changed',old_session_id:provisional,session_id:canonical,daemon_id:daemonId})
    const metadata = async (id: string) => (await pool.query('SELECT session_id FROM sessions WHERE session_id=$1 AND user_id=$2',[id,userId])).rows[0]
    expect((await readSessionMetadata(pool,userId,provisional,metadata))?.session_id).toBe(canonical)
    expect(await readOwnedSessionRename(pool,userId+1,provisional)).toBeUndefined()
    await pool.query("UPDATE sessions SET content_state='deleting' WHERE session_id=$1",[canonical])
    expect(await readOwnedSessionRename(pool,userId,provisional)).toBeUndefined()
    expect(await readSessionCreateResult(pool,{userId,daemonId,requestId,projectId:null}))
      .toMatchObject({type:'session_create_failed',reason:'session_unavailable'})
    expect(daemon.messages.filter((m:any)=>m.type==='session_create')).toHaveLength(1)
  }, 30_000)

  test('two clients, reconnect, changed prompt and old receipt never forward another create', async () => {
    const daemon=socket(), first=socket(), second=socket()
    const router = new Router(pool)
    await router.registerDaemon(daemon,{type:'register',daemon_id:daemonId,hostname:'test',agents:[],supports_quota_grant:true},userId)
    router.registerClient(first,userId);router.registerClient(second,userId)
    const request_id=randomUUID(), command={type:'session_create',request_id,daemon_id:daemonId,agent:'codex',cwd:'/repo',prompt:'one'}
    await Promise.all([router.handleClientMessage(first,command),router.handleClientMessage(second,command)])
    expect(daemon.messages.filter((m:any)=>m.type==='session_create')).toHaveLength(1)
    await router.handleClientMessage(first,{...command,prompt:'different'})
    expect(first.messages.at(-1)).toMatchObject({type:'session_create_failed',reason:'quota_reservation_binding_conflict'})
    const restarted=new Router(pool), third=socket()
    restarted.registerClient(third,userId)
    await restarted.handleClientMessage(third,{type:'session_create_status',request_id,daemon_id:daemonId})
    expect(third.messages.at(-1)).toMatchObject({type:'session_create_pending'})
    await pool.query("UPDATE quota_reservations SET state='settled',settlement_reason='session_create_failed',create_failure_reason='cwd_in_use',settled_at=NOW()-interval '2 days' WHERE user_id=$1 AND request_id=$2",[userId,request_id])
    await create() // runs opportunistic quota GC
    await restarted.handleClientMessage(third,command)
    expect(third.messages.at(-1)).toMatchObject({type:'session_create_failed',reason:'cwd_in_use'})
    expect(daemon.messages.filter((m:any)=>m.type==='session_create')).toHaveLength(1)
  }, 30_000)
})

import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { deleteSession, initDB, renameOwnedDaemonSession } from '../db.js'
import { initApprovalLifecycleSchema } from '../attention-inbox/approval-lifecycle.js'
import { DetailInteractionRouter } from '../attention-inbox/interaction-routing.js'
import { attentionInboxConfig } from '../attention-inbox/config.js'
import { createAttentionProjectionWorker } from '../attention-inbox/projection-worker.js'
import { AttentionInboxRepository } from '../attention-inbox/repository.js'
import { AttentionRecoveryRepository } from '../attention-inbox/recovery-repository.js'
import { registerAttentionInboxRoutes } from '../attention-inbox/routes.js'
import { AttentionInboxService } from '../attention-inbox/service.js'
import { Router } from '../router.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const integrationEnabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')
const describeWithDatabase = integrationEnabled ? describe : describe.skip

describeWithDatabase('Attention Inbox PostgreSQL transaction boundaries', () => {
  let pool: pg.Pool
  let repository: AttentionInboxRepository
  let userId: number
  let sessionId: string

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8 })
    const database = await pool.query<{ database_name: string }>('SELECT current_database() AS database_name')
    if (!/test/i.test(database.rows[0]?.database_name ?? '')) {
      throw new Error('Refusing PostgreSQL integration test against non-test database')
    }
    await initDB(pool)
    repository = new AttentionInboxRepository(pool, 'integration-cursor-secret')
  }, 30_000)

  afterAll(async () => { await pool?.end() })

  beforeEach(async () => {
    sessionId = randomUUID()
    await pool.query(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email='attention-inbox@example.test')`)
    await pool.query(`DELETE FROM daemons WHERE daemon_id = 'attention-daemon'`)
    await pool.query(`DELETE FROM users WHERE email = 'attention-inbox@example.test'`)
    const user = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash) VALUES ('attention-inbox@example.test', '') RETURNING id`,
    )
    userId = user.rows[0].id
    await pool.query(
      `INSERT INTO daemons (daemon_id, user_id, hostname, status)
       VALUES ('attention-daemon', $1, 'test-host', 'online')`,
      [userId],
    )
    await pool.query(
      `INSERT INTO sessions (
         session_id, daemon_id, user_id, agent_type, control_mode, capabilities, status, title
       ) VALUES (
         $2, 'attention-daemon', $1, 'codex', 'managed',
         '["terminal_coapproval","questions"]'::jsonb, 'waiting_approval', 'Release'
       )`,
      [userId, sessionId],
    )
    await pool.query(
      `UPDATE attention_projection_cursor
       SET last_event_id = COALESCE((SELECT MAX(id) FROM events), 0)
       WHERE projector_name = 'attention-inbox-v1'`,
    )
  })

  async function insertRequest(requestId: string): Promise<void> {
    await pool.query(
      `INSERT INTO events (session_id, event_type, payload)
       VALUES ($2, 'approval_request', $1::jsonb)`,
      [JSON.stringify({
        type: 'approval_request', session_id: sessionId, request_id: requestId,
        available_decisions: ['accept', 'decline'], command: 'git status',
      }), sessionId],
    )
  }

  function daemonSocket(): any {
    const sent: Record<string, unknown>[] = []
    return {
      readyState: 1,
      send(raw: string) { sent.push(JSON.parse(raw)) },
      close() {},
      terminate() {},
      _sent: sent,
    }
  }

  function httpApp(router: Router, mode: 'on'|'observe'|'off' = 'on'): FastifyInstance {
    const app = Fastify()
    const service = new AttentionInboxService({
      mode, repository, router, requestHashSecret: 'integration-request-secret',
    })
    router.setDetailInteractions(new DetailInteractionRouter(pool, mode, service))
    registerAttentionInboxRoutes(app, {
      pool,
      config: attentionInboxConfig({ ATTENTION_INBOX_V1: mode }),
      repository,
      recoveryRepository: new AttentionRecoveryRepository(pool),
      service,
      verifyAccessToken: async (token) => token === 'valid' ? { userId } : null,
    })
    return app
  }

  async function resolveRequest(requestId: string, action = 'once'): Promise<void> {
    await pool.query(
      `INSERT INTO events (session_id, event_type, payload)
       VALUES ($2, 'approval_resolved', $1::jsonb)`,
      [JSON.stringify({ request_id: requestId, action, approved: action !== 'reject' }), sessionId],
    )
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
  }

  async function question(requestId: string) {
    await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES($1,'question_request',$2)`,
      [sessionId, { request_id:requestId, questions:[{ options:['A','B'] }], auto_resolution_ms:60_000 }])
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    return (await repository.listItems({userId,daemonId:null,states:['open'],cursor:null,limit:10})).items[0]
  }

  function socketPair(router: Router) {
    const client = daemonSocket(), daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', { ws:daemon, daemonId:'attention-daemon', userId })
    router.registerClient(client,userId)
    return {client,daemon}
  }

  const headers = {authorization:'Bearer valid'}
  const lookup = (requestId: string) => '/api/attention-inbox/v1/items/lookup?session_id='+sessionId+'&kind=approval&request_id='+requestId

  const rounds = process.env.POCKETCTL_REPEAT_INTERACTIONS === '1' ? 10 : 1
  describe.each(Array.from({ length: rounds }, (_, i) => i + 1))('stage one interactions, round %i', () => {
    test('E01 E03 detail and Inbox share a single versioned opposite-action claim, only the winner is delivered', async () => {
      const router=new Router(pool), app=httpApp(router)
      const {client,daemon}=socketPair(router)
      try {
        await insertRequest('race')
        const msg={type:'approval_response',session_id:sessionId,request_id:'race',action:'reject'}
        const url=lookup('race')
        expect((await app.inject({url})).statusCode).toBe(401)
        expect((await app.inject({url,headers})).json()).toEqual({route:'syncing'})
        await router.handleClientMessage(client,msg)
        expect(client._sent.at(-1)).toMatchObject({code:'interaction_syncing'})
        await createAttentionProjectionWorker({pool,repository}).runOnce()
        const response=await app.inject({url,headers})
        expect(response.json()).toMatchObject({route:'actions',item:{request_id:'race',state:'open'}})
        const {item_id,revision}=response.json().item
        await router.handleClientMessage(client,msg)
        expect(client._sent.at(-1)).toMatchObject({code:'stale_revision'})
        expect(daemon._sent).toHaveLength(0)
        const action={url:'/api/attention-inbox/v1/items/'+item_id+'/actions',method:'POST' as const,
          headers:{...headers,'idempotency-key':randomUUID()},payload:{action_id:'once',expected_revision:revision}}
        const detail={...msg,item_id,expected_revision:revision,idempotency_key:randomUUID()}
        const [http]=await Promise.all([app.inject(action),router.handleClientMessage(client,detail)])
        expect(http.statusCode).toBe(202)
        expect(http.json().final).toBe(false)
        expect(daemon._sent).toHaveLength(1)
        const winner=daemon._sent[0].action
        const same={...action,headers:{...headers,'idempotency-key':winner==='once'?action.headers['idempotency-key']:detail.idempotency_key},
          payload:{...action.payload,action_id:winner}}
        expect((await app.inject(same)).json().outcome).toBe('already_submitted')
        expect((await app.inject({...same,payload:{...same.payload,action_id:winner==='once'?'reject':'once'}})).json().error.code).toBe('idempotency_key_reused')
        await resolveRequest('race','reject')
        expect((await app.inject({url,headers})).json().item).toMatchObject({state:'resolved',resolution:{action:'reject'},allowed_actions:[]})
        expect(daemon._sent).toHaveLength(1)
        await pool.query('UPDATE sessions SET sync_stopped_at=now() WHERE session_id=$1',[sessionId])
        expect((await app.inject({url,headers})).statusCode).toBe(404)
      } finally { router.stop();await app.close() }
    })

    test.each(['local','remote','local-commit','remote-commit'])('E02 %s socket wrote then failed, timeout never reopens and a late native decision wins',async path=>{
      const router=new Router(pool), receiver=new Router(pool)
      const target=path.startsWith('local') ? router : receiver
      const socket=socketPair(target).daemon
      let failedCommit=false
      if (path.endsWith('-commit')) {
        // Keep the real fenced transaction, then abort COMMIT after the socket
        // write. The cross-node outbox consumption must have committed earlier.
        ;(target as any).controlPool = {
          query:pool.query.bind(pool),
          async connect() {
            const client=await pool.connect()
            return {
              release:()=>client.release(),
              query(sql:string,params?:unknown[]) {
                if (!failedCommit && sql==='COMMIT' && socket._sent.length) {
                  failedCommit=true
                  throw new Error('injected commit failure')
                }
                return client.query(sql,params)
              },
            }
          },
        }
      } else {
        const send=socket.send.bind(socket)
        socket.send=(raw:string)=>{send(raw);throw new Error('connection lost after write')}
      }
      try {
        const item=await question('q')
        const service=new AttentionInboxService({mode:'on',repository,router})
        const request={userId,itemId:item.itemId,idempotencyKey:randomUUID(),request:{expectedRevision:item.revision,actionId:'answer' as const,answers:[['A']]}}
        await pool.query("UPDATE daemons SET last_heartbeat=now() WHERE daemon_id='attention-daemon'")
        expect(await service.submitAction(request)).toMatchObject({outcome:'submitted',final:false})
        if (path.startsWith('remote')) {
          await receiver.drainTeamPrivateCommands().catch(()=>undefined)
          await receiver.drainTeamPrivateCommands()
        }
        expect(socket._sent).toHaveLength(1)
        expect(failedCommit).toBe(path.endsWith('-commit'))
        expect((await service.submitAction(request)).outcome).toBe('already_submitted')
        await pool.query("UPDATE attention_items SET submission_deadline_at=now()-interval '1s',expires_at=now()-interval '1s' WHERE item_id=$1",[item.itemId])
        await repository.runMaintenance()
        await repository.runMaintenance()
        const unknown=await repository.getItem(userId,item.itemId)
        expect(unknown?.state).toBe('result_unknown')
        expect((await service.submitAction({...request,idempotencyKey:randomUUID(),request:{...request.request,expectedRevision:unknown!.revision}})).outcome).toBe('error')
        expect(socket._sent).toHaveLength(1)
        await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'question_resolved',$2)",[sessionId,{request_id:'q',reason:'resolved_elsewhere'}])
        await createAttentionProjectionWorker({pool,repository}).runOnce()
        expect(await repository.getItem(userId,item.itemId)).toMatchObject({state:'resolved',resolution:{source:'daemon',reason:'resolved_elsewhere'}})
      } finally {router.stop();receiver.stop()}
    })

    test.each(['expiry','key','source','deadline','revocation','registration'])('E04 %s invalidates a queued question before delivery',async change=>{
      const router=new Router(pool), receiver=new Router(pool)
      const {daemon}=socketPair(receiver)
      try {
        const item=await question('queued')
        const service=new AttentionInboxService({mode:'on',repository,router})
        await pool.query("UPDATE daemons SET last_heartbeat=now() WHERE daemon_id='attention-daemon'")
        expect(await service.submitAction({userId,itemId:item.itemId,idempotencyKey:randomUUID(),
          request:{expectedRevision:item.revision,actionId:'reject'}})).toMatchObject({outcome:'submitted'})
        if(change==='source') await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'question_resolved',$2)",[sessionId,{request_id:'queued'}])
        else if(change==='registration') await pool.query("UPDATE daemons SET registration_id='replacement' WHERE daemon_id='attention-daemon'")
        else if(change==='revocation') await pool.query('UPDATE sessions SET sync_stopped_at=now() WHERE session_id=$1',[sessionId])
        else await pool.query(`UPDATE attention_items SET ${change==='expiry'?'expires_at=now()':change==='deadline'?'submission_deadline_at=now()':'submission_key=gen_random_uuid()'} WHERE item_id=$1`,[item.itemId])
        expect(await receiver.drainTeamPrivateCommands()).toBe(1)
        expect(daemon._sent).toHaveLength(0)
      } finally {router.stop();receiver.stop()}
    })

    test('E04 expired question cannot be claimed without maintenance, including after local claim and before send',async()=>{
      const router=new Router(pool)
      const {daemon}=socketPair(router)
      try {
        const item=await question('expired')
        const expire=()=>pool.query('UPDATE attention_items SET expires_at=now() WHERE item_id=$1',[item.itemId])
        const service=new AttentionInboxService({mode:'on',repository,router:{
          async submitAttentionInboxInteraction(owner,command) {await expire();return router.submitAttentionInboxInteraction(owner,command)}
        }})
        const request={userId,itemId:item.itemId,idempotencyKey:randomUUID(),request:{expectedRevision:item.revision,actionId:'reject' as const}}
        expect((await service.submitAction(request)).outcome).toBe('error')
        const current=await repository.getItem(userId,item.itemId)
        expect((await service.submitAction({...request,idempotencyKey:randomUUID(),request:{...request.request,expectedRevision:current!.revision}}))).toMatchObject({outcome:'error',code:'action_not_allowed'})
        expect(daemon._sent).toHaveLength(0)
      } finally {router.stop()}
    })

    test.each(['off','observe'] as const)('E05 E06 %s preserves legacy pending-only replies and matches out-of-order private failures',async mode=>{
      const router=new Router(pool), app=httpApp(router,mode)
      const {client,daemon}=socketPair(router), second=daemonSocket()
      router.registerClient(second,userId)
      try {
        await insertRequest('legacy')
        await createAttentionProjectionWorker({pool,repository}).runOnce()
        const url=lookup('legacy')
        expect((await app.inject({url,headers})).json()).toEqual({route:'detail'})
        const msg={type:'approval_response',session_id:sessionId,request_id:'legacy',action:'reject',interaction_attempt_id:'forged'}
        const clientAttempt = randomUUID()
        await router.handleClientMessage(client,msg)
        await router.handleClientMessage(second,{ ...msg, interaction_attempt_id:clientAttempt })
        const ids=daemon._sent.map((m:any)=>m.interaction_attempt_id)
        expect(new Set(ids).size).toBe(2)
        expect(ids).not.toContain('forged')
        expect(ids).not.toContain(clientAttempt)
        const fail=(attempt?:string)=>router.deliverMaterializedEvent({sessionId,requestId:'legacy',type:'error',userId,
          audience:'interaction-origin',payload:{type:'error',operation:msg.type,interaction_attempt_id:attempt}} as any)
        client._sent.length=second._sent.length=0
        fail(ids[1]); fail(); fail(ids[1])
        expect(client._sent).toHaveLength(0)
        expect(second._sent).toHaveLength(1)
        expect(second._sent[0]).toMatchObject({ interaction_attempt_id:clientAttempt })
        fail(ids[0])
        expect(client._sent).toHaveLength(1)
        expect(client._sent[0].interaction_attempt_id).not.toBe('forged')
        await resolveRequest('legacy')
        const staleAttempt = randomUUID()
        await router.handleClientMessage(client,{ ...msg, interaction_attempt_id: staleAttempt })
        expect(daemon._sent).toHaveLength(2)
        expect(client._sent.at(-1)).toMatchObject({type:'error', operation: msg.type, interaction_attempt_id: staleAttempt})
      } finally {router.stop();await app.close()}
    })


    test('E05 on preserves an unprojected personal Claude Hook approval with native pending evidence',async()=>{
      await pool.query("UPDATE sessions SET agent_type='claude-code',capabilities='[\"remote_approval\"]' WHERE session_id=$1",[sessionId])
      await insertRequest('hook')
      const router=new Router(pool), app=httpApp(router)
      const {client,daemon}=socketPair(router)
      try {
        expect((await app.inject({url:lookup('hook'),headers})).json()).toEqual({route:'detail'})
        await router.handleClientMessage(client,{type:'approval_response',session_id:sessionId,request_id:'hook',approved:false})
        expect(daemon._sent).toEqual([expect.objectContaining({approved:false,interaction_attempt_id:expect.any(String)})])
      } finally {router.stop();await app.close()}
    })

    test('E06 private item hidden from exact lookup, list, metadata and action, including its owner',async()=>{
      await insertRequest('private')
      await createAttentionProjectionWorker({pool,repository}).runOnce()
      const row=(await pool.query(`UPDATE attention_items SET context='{"team_native_request":true,"command":"PRIVATE"}'
        WHERE session_id=$1 RETURNING item_id,revision`,[sessionId])).rows[0]
      const router=new Router(pool), app=httpApp(router)
      const {client,daemon}=socketPair(router)
      try {
        expect((await app.inject({url:lookup('private'),headers})).statusCode).toBe(404)
        const list=(await app.inject({url:'/api/attention-inbox/v1/items',headers})).json()
        expect(list).toMatchObject({items:[],counts:{actionable:0}})
        const url='/api/attention-inbox/v1/items/'+row.item_id
        expect((await app.inject({url,method:'PATCH',headers,payload:{operation:'mark_seen',expected_revision:Number(row.revision)}})).statusCode).toBe(404)
        expect((await app.inject({url:url+'/actions',method:'POST',headers:{...headers,'idempotency-key':randomUUID()},
          payload:{action_id:'once',expected_revision:Number(row.revision)}})).statusCode).toBe(404)
        await router.handleClientMessage(client,{type:'approval_response',session_id:sessionId,request_id:'private',action:'once'})
        expect(daemon._sent).toHaveLength(0)
      } finally {router.stop();await app.close()}
    })

  })

  test('two projector instances claim one cursor batch without duplicate items', async () => {
    await insertRequest('projection-race')
    const first = createAttentionProjectionWorker({ pool, repository })
    const second = createAttentionProjectionWorker({ pool, repository })
    const counts = await Promise.all([first.runOnce(), second.runOnce()])
    expect(counts.sort((a, b) => a - b)).toEqual([0, 1])
    const items = await pool.query(
      `SELECT request_id FROM attention_items WHERE user_id = $1 AND request_id = 'projection-race'`,
      [userId],
    )
    expect(items.rows).toEqual([{ request_id: 'projection-race' }])
  })

  test('two REST claims send only one winner and preserve the submitting row', async () => {
    await insertRequest('action-race')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items WHERE user_id = $1 AND request_id = 'action-race'`,
      [userId],
    )
    const input = {
      userId, itemId: row.rows[0].item_id, requestHash: 'same-content',
      request: { expectedRevision: Number(row.rows[0].revision), actionId: 'once' as const },
    }
    const claims = await Promise.all([
      repository.claimAction({ ...input, idempotencyKey: '11111111-1111-4111-8111-111111111111' }),
      repository.claimAction({ ...input, idempotencyKey: '22222222-2222-4222-8222-222222222222' }),
    ])
    expect(claims.map((claim) => claim.outcome).sort()).toEqual(['already_submitting', 'claimed'])
    expect((await pool.query(
      `SELECT state FROM attention_items WHERE item_id = $1`, [input.itemId],
    )).rows[0].state).toBe('submitting')
  })

  test('send-failure restore cannot overwrite an authoritative terminal resolution', async () => {
    await insertRequest('resolve-race')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items WHERE user_id = $1 AND request_id = 'resolve-race'`,
      [userId],
    )
    const key = '33333333-3333-4333-8333-333333333333'
    expect((await repository.claimAction({
      userId, itemId: row.rows[0].item_id, idempotencyKey: key, requestHash: 'content',
      request: { expectedRevision: Number(row.rows[0].revision), actionId: 'once' },
    })).outcome).toBe('claimed')

    const resolvedEvent = await pool.query<{ id: string }>(
      `INSERT INTO events (session_id, event_type, payload)
       VALUES ($2, 'approval_resolved', $1::jsonb)
       RETURNING id`,
      [JSON.stringify({ request_id: 'resolve-race', action: 'once', approved: true }), sessionId],
    )

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await repository.applyProjection(client, {
        operation: 'resolve',
        identity: {
          userId, daemonId: 'attention-daemon', sessionId,
          requestId: 'resolve-race', kind: 'approval',
        },
        resolutionEventId: Number(resolvedEvent.rows[0].id),
        resolution: { source: 'daemon', action: 'once', approved: true },
      })
      await client.query('COMMIT')
    } finally {
      client.release()
    }
    await repository.restoreSubmission({
      userId, itemId: row.rows[0].item_id, idempotencyKey: key, errorCode: 'daemon_unreachable',
    })
    expect((await pool.query(
      `SELECT state, last_error_code FROM attention_items WHERE item_id = $1`, [row.rows[0].item_id],
    )).rows[0]).toEqual({ state: 'resolved', last_error_code: null })
    expect((await pool.query(
      `SELECT status FROM attention_action_receipts WHERE item_id = $1 AND idempotency_key = $2`,
      [row.rows[0].item_id, key],
    )).rows[0].status).toBe('accepted')

    expect((await repository.claimAction({
      userId, itemId: row.rows[0].item_id, idempotencyKey: key, requestHash: 'content',
      request: { expectedRevision: Number(row.rows[0].revision), actionId: 'once' },
    })).outcome).toBe('resolved_elsewhere')
  })

  test('maintenance marks timed-out submissions unknown and removes old terminal rows', async () => {
    await insertRequest('maintenance')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items WHERE user_id = $1 AND request_id = 'maintenance'`,
      [userId],
    )
    const itemId = row.rows[0].item_id
    const key = '44444444-4444-4444-8444-444444444444'
    expect((await repository.claimAction({
      userId, itemId, idempotencyKey: key, requestHash: 'maintenance-content',
      request: { expectedRevision: Number(row.rows[0].revision), actionId: 'once' },
    })).outcome).toBe('claimed')
    await pool.query(
      `UPDATE attention_items SET submission_deadline_at = NOW() - INTERVAL '1 second' WHERE item_id = $1`,
      [itemId],
    )

    expect(await repository.runMaintenance()).toBe(1)
    expect((await pool.query(
      `SELECT state, last_error_code FROM attention_items WHERE item_id = $1`, [itemId],
    )).rows[0]).toEqual({ state: 'result_unknown', last_error_code: 'result_unknown' })
    expect((await pool.query(
      `SELECT status FROM attention_action_receipts WHERE item_id = $1 AND idempotency_key = $2`,
      [itemId, key],
    )).rows[0].status).toBe('result_unknown')
    const current = await pool.query('SELECT revision FROM attention_items WHERE item_id=$1',[itemId])
    expect((await repository.claimAction({
      userId, itemId, idempotencyKey: randomUUID(), requestHash: 'second-after-timeout',
      request: { expectedRevision: Number(current.rows[0].revision), actionId: 'once' },
    })).outcome).not.toBe('claimed')

    await pool.query(
      `UPDATE attention_items
       SET state = 'resolved', handled_at = NOW() - INTERVAL '31 days'
       WHERE item_id = $1`,
      [itemId],
    )
    expect(await repository.runMaintenance()).toBe(1)
    expect((await pool.query(
      `SELECT item_id FROM attention_items WHERE item_id = $1`, [itemId],
    )).rowCount).toBe(0)
  })

  test.each([
    ["status='exited'", 'session_exited'],
    ["archived_at=NOW()", 'session_archived'],
  ])('invalidates every outstanding approval on %s and keeps the daemon decision authoritative', async (transition, reason) => {
    const worker = createAttentionProjectionWorker({ pool, repository })
    for (const state of ['open','snoozed','submitting','result_unknown','decided']) await insertRequest(state)
    await resolveRequest('decided')
    await worker.runOnce()
    await pool.query(`UPDATE attention_items SET state=request_id WHERE session_id=$1 AND request_id IN ('snoozed','submitting','result_unknown')`, [sessionId])
    await pool.query(`UPDATE sessions SET ${transition} WHERE session_id=$1`, [sessionId])

    const snapshot = await repository.listItems({ userId, daemonId: null, states: ['expired'], cursor: null, limit: 50 })
    expect(snapshot.counts.actionable).toBe(0)
    expect(snapshot.items).toHaveLength(4)
    for (const item of snapshot.items) {
      expect(item).toMatchObject({ state: 'expired', allowedActions: [], resolution: { source: 'session_lifecycle', reason } })
      expect(item.handledAt).not.toBeNull()
      expect((await repository.claimAction({ userId, itemId: item.itemId, idempotencyKey: randomUUID(),
        requestHash: 'stale', request: { expectedRevision: 1, actionId: 'once' } })).outcome).toBe('resolved_elsewhere')
    }
    // Projection can lag across a rapid exit/archive and restart/restore.
    await insertRequest('before-resume')
    await pool.query("UPDATE sessions SET status='idle',archived_at=NULL WHERE session_id=$1", [sessionId])
    await insertRequest('open')
    await insertRequest('new-request')
    await resolveRequest('submitting', 'reject')
    await worker.runOnce()
    const all = await repository.listItems({ userId, daemonId: null, states: ['expired','resolved','open'], cursor: null, limit: 50 })
    expect(all.items.filter(i => i.state === 'open').map(i => i.requestId)).toEqual(['new-request'])
    expect(all.items.find(i => i.requestId === 'before-resume')).toMatchObject({ state:'expired', resolution:{reason} })
    expect(all.items.find(i => i.requestId === 'decided')?.resolution?.action).toBe('once')
    expect(all.items.find(i => i.requestId === 'submitting')?.resolution?.action).toBe('reject')
  })

  test('keeps an approval during disconnection and expires it when its renamed session is archived', async () => {
    await insertRequest('renamed-session')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    await pool.query("UPDATE sessions SET status='disconnected' WHERE session_id=$1", [sessionId])
    const snapshot = () => repository.listItems({ userId, daemonId:null, states:['open','expired'], cursor:null, limit:10 })
    expect((await snapshot()).counts.actionable).toBe(1)
    const newSessionId = randomUUID()
    await renameOwnedDaemonSession(pool, {oldSessionId:sessionId, newSessionId, daemonId:'attention-daemon', userId})
    await pool.query('UPDATE sessions SET archived_at=NOW() WHERE session_id=$1', [newSessionId])
    expect((await snapshot()).items[0]).toMatchObject({state:'expired', resolution:{reason:'session_archived'}})
    await deleteSession(pool, newSessionId)
    expect((await snapshot()).items).toEqual([])
  })

  test('repairs legacy unknown and orphan approvals idempotently', async () => {
    await insertRequest('legacy')
    await insertRequest('orphan')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    await pool.query("UPDATE sessions SET status='exited' WHERE session_id=$1", [sessionId])
    await pool.query(`UPDATE attention_items SET state='result_unknown', resolution=NULL,
      session_id=CASE WHEN request_id='orphan' THEN $2 ELSE session_id END WHERE session_id=$1`, [sessionId, randomUUID()])
    await initApprovalLifecycleSchema(pool)
    const snapshot = () => pool.query('SELECT request_id,state,revision,resolution FROM attention_items WHERE user_id=$1', [userId])
    const first = (await snapshot()).rows
    expect(first).toEqual([expect.objectContaining({ request_id:'legacy', state:'expired', resolution:{source:'session_lifecycle',reason:'session_exited'} })])
    await initApprovalLifecycleSchema(pool)
    expect((await snapshot()).rows).toEqual(first)
  })

  test('archive between claim and send blocks both immediate and queued approval delivery', async () => {
    await insertRequest('racing-archive')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const item = (await repository.listItems({ userId, daemonId:null, states:['open'], cursor:null, limit:10 })).items[0]
    const router = new Router(pool)
    const daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', { ws:daemon, daemonId:'attention-daemon', userId })
    const service = new AttentionInboxService({ mode:'on', repository, router: {
      async submitAttentionInboxInteraction(owner, command) {
        await pool.query(`INSERT INTO team_private_command_outbox(owner_user_id,daemon_id,session_id,request_id,command)
          VALUES ($1,'attention-daemon',$2,$3,$4)`, [owner, sessionId, item.requestId, command])
        await pool.query('UPDATE sessions SET archived_at=NOW() WHERE session_id=$1', [sessionId])
        await pool.query('UPDATE sessions SET archived_at=NULL WHERE session_id=$1', [sessionId])
        return router.submitAttentionInboxInteraction(owner, command)
      },
    } })
    try {
      const result = await service.submitAction({ userId, itemId:item.itemId, idempotencyKey:randomUUID(),
        request:{expectedRevision:item.revision,actionId:'once'} })
      expect(result).toMatchObject({ outcome:'resolved_elsewhere', final:true, item:{state:'expired'} })
      await router.drainTeamPrivateCommands()
      expect((await pool.query('SELECT state FROM team_private_command_outbox WHERE session_id=$1', [sessionId])).rows[0].state).toBe('expired')
      expect(daemon._sent).toEqual([])
    } finally { router.stop() }
  })

  test('deleting a session removes its approval, receipts, and live client entry', async () => {
    await insertRequest('delete-me')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const item = (await repository.listItems({ userId, daemonId:null, states:['open'], cursor:null, limit:10 })).items[0]
    const claim = { userId, itemId:item.itemId, idempotencyKey:randomUUID(), requestHash:'delete',
      request:{expectedRevision:item.revision,actionId:'once' as const} }
    expect((await repository.claimAction(claim)).outcome).toBe('claimed')
    const listener = await pool.connect()
    const messages: unknown[] = []
    const collect = (notice: pg.Notification) => messages.push(JSON.parse(notice.payload!))
    listener.on('notification', collect)
    try {
      await listener.query('LISTEN pocketctl_attention')
      await deleteSession(pool, sessionId)
      await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({
        user_id:userId, item_id:item.itemId, operation:'removed', reason:'session_deleted',
      })))
      expect(await repository.getItem(userId,item.itemId)).toBeNull()
      expect((await repository.claimAction(claim)).outcome).toBe('not_found')
      expect((await pool.query('SELECT 1 FROM attention_action_receipts WHERE item_id=$1',[item.itemId])).rowCount).toBe(0)
    } finally {
      await listener.query('UNLISTEN pocketctl_attention')
      listener.off('notification', collect)
      listener.release()
    }
  })

  test('HTTP action reaches the owned daemon once and converges from its authoritative resolution', async () => {
    await insertRequest('http-first')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const router = new Router(pool)
    const daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', {
      ws: daemon, daemonId: 'attention-daemon', userId,
    })
    const app = httpApp(router)
    try {
      const snapshot = await app.inject({
        method: 'GET', url: '/api/attention-inbox/v1/items',
        headers: { authorization: 'Bearer valid' },
      })
      expect(snapshot.statusCode).toBe(200)
      const item = snapshot.json().items.find((candidate: any) => candidate.request_id === 'http-first')
      expect(item).toEqual(expect.objectContaining({ state: 'open', provider: 'codex' }))

      const key = '55555555-5555-4555-8555-555555555555'
      const request = {
        method: 'POST' as const,
        url: `/api/attention-inbox/v1/items/${item.item_id}/actions`,
        headers: { authorization: 'Bearer valid', 'idempotency-key': key },
        payload: { expected_revision: item.revision, action_id: 'once' },
      }
      const submitted = await app.inject(request)
      expect(submitted.statusCode).toBe(202)
      expect(submitted.json()).toEqual(expect.objectContaining({
        outcome: 'submitted', final: false,
        item: expect.objectContaining({ state: 'submitting' }),
      }))
      expect(daemon._sent).toEqual([{
        type: 'approval_response', session_id: sessionId, interaction_attempt_id: expect.any(String),
        request_id: 'http-first', action: 'once',
      }])

      await resolveRequest('http-first')
      const resolved = await app.inject({
        method: 'GET', url: '/api/attention-inbox/v1/items?states=resolved',
        headers: { authorization: 'Bearer valid' },
      })
      expect(resolved.json().items).toEqual([
        expect.objectContaining({ request_id: 'http-first', state: 'resolved' }),
      ])

      const replay = await app.inject(request)
      expect(replay.statusCode).toBe(200)
      expect(replay.json()).toEqual(expect.objectContaining({
        outcome: 'resolved_elsewhere', final: true,
      }))
      expect(daemon._sent).toHaveLength(1)
    } finally {
      await app.close()
    }
  })

  test('observer HTTP action returns observer_read_only, preserves open state, and sends nothing', async () => {
    await insertRequest('observer-http')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    await pool.query(
      `UPDATE sessions
       SET agent_type = 'codex-desktop', source = 'observer',
           control_mode = 'legacy_read_only', capabilities = '["history_sync"]'::jsonb
       WHERE session_id = $1`, [sessionId],
    )
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items
       WHERE user_id = $1 AND request_id = 'observer-http'`,
      [userId],
    )
    const router = new Router(pool)
    const daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', {
      ws: daemon, daemonId: 'attention-daemon', userId,
    })
    const app = httpApp(router)
    const key = '99999999-9999-4999-8999-999999999999'
    const request = {
      method: 'POST' as const,
      url: `/api/attention-inbox/v1/items/${row.rows[0].item_id}/actions`,
      headers: { authorization: 'Bearer valid', 'idempotency-key': key },
      payload: { expected_revision: Number(row.rows[0].revision), action_id: 'once' },
    }
    try {
      const rejected = await app.inject(request)
      expect(rejected.statusCode).toBe(409)
      expect(rejected.json()).toEqual({
        error: {
          code: 'observer_read_only', message: 'Observer session is read-only', retryable: false,
        },
      })
      expect(daemon._sent).toEqual([])
      expect((await pool.query(
        `SELECT state, last_error_code FROM attention_items WHERE item_id = $1`,
        [row.rows[0].item_id],
      )).rows[0]).toEqual({ state: 'open', last_error_code: null })

      const replay = await app.inject(request)
      expect(replay.statusCode).toBe(409)
      expect(replay.json().error.code).toBe('observer_read_only')
      expect(daemon._sent).toEqual([])
    } finally {
      await app.close()
    }
  })

  test('terminal-first resolution wins before HTTP submission and emits no daemon command', async () => {
    await insertRequest('terminal-first')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    await resolveRequest('terminal-first', 'reject')
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items
       WHERE user_id = $1 AND request_id = 'terminal-first'`,
      [userId],
    )
    const router = new Router(pool)
    const daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', {
      ws: daemon, daemonId: 'attention-daemon', userId,
    })
    const app = httpApp(router)
    try {
      const response = await app.inject({
        method: 'POST', url: `/api/attention-inbox/v1/items/${row.rows[0].item_id}/actions`,
        headers: {
          authorization: 'Bearer valid',
          'idempotency-key': '66666666-6666-4666-8666-666666666666',
        },
        payload: { expected_revision: Number(row.rows[0].revision), action_id: 'once' },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual(expect.objectContaining({
        outcome: 'resolved_elsewhere', final: true,
        item: expect.objectContaining({ state: 'resolved' }),
      }))
      expect(daemon._sent).toEqual([])
    } finally {
      await app.close()
    }
  })

  test('offline HTTP submission restores open state and a later terminal resolution still wins', async () => {
    // Shared presence is now consulted when the socket belongs to another Relay.
    await pool.query(`UPDATE daemons SET status='offline' WHERE daemon_id='attention-daemon'`)
    await insertRequest('offline-terminal')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const row = await pool.query(
      `SELECT item_id, revision FROM attention_items
       WHERE user_id = $1 AND request_id = 'offline-terminal'`,
      [userId],
    )
    const app = httpApp(new Router(pool))
    try {
      const response = await app.inject({
        method: 'POST', url: `/api/attention-inbox/v1/items/${row.rows[0].item_id}/actions`,
        headers: {
          authorization: 'Bearer valid',
          'idempotency-key': '77777777-7777-4777-8777-777777777777',
        },
        payload: { expected_revision: Number(row.rows[0].revision), action_id: 'once' },
      })
      expect(response.statusCode).toBe(503)
      expect(response.json()).toEqual(expect.objectContaining({
        error: expect.objectContaining({ code: 'daemon_unreachable', retryable: true }),
      }))
      expect((await pool.query(
        `SELECT state FROM attention_items WHERE item_id = $1`, [row.rows[0].item_id],
      )).rows[0].state).toBe('open')

      await resolveRequest('offline-terminal', 'reject')
      expect((await pool.query(
        `SELECT state, resolution->>'action' AS action
         FROM attention_items WHERE item_id = $1`,
        [row.rows[0].item_id],
      )).rows[0]).toEqual({ state: 'resolved', action: 'reject' })
    } finally {
      await app.close()
    }
  })

  test('managed OpenCode request uses the same bounded HTTP-to-daemon contract', async () => {
    await pool.query(
      `UPDATE sessions
       SET agent_type = 'opencode', control_mode = 'managed'
       WHERE session_id = $1`, [sessionId],
    )
    await insertRequest('opencode-http')
    await createAttentionProjectionWorker({ pool, repository }).runOnce()
    const router = new Router(pool)
    const daemon = daemonSocket()
    ;(router as any).daemons.set('attention-daemon', {
      ws: daemon, daemonId: 'attention-daemon', userId,
    })
    const app = httpApp(router)
    try {
      const snapshot = await app.inject({
        method: 'GET', url: '/api/attention-inbox/v1/items',
        headers: { authorization: 'Bearer valid' },
      })
      const item = snapshot.json().items.find((candidate: any) => candidate.request_id === 'opencode-http')
      expect(item).toEqual(expect.objectContaining({
        provider: 'opencode', state: 'open',
        allowed_actions: [
          expect.objectContaining({ id: 'once' }),
          expect.objectContaining({ id: 'reject' }),
        ],
      }))

      const response = await app.inject({
        method: 'POST', url: `/api/attention-inbox/v1/items/${item.item_id}/actions`,
        headers: {
          authorization: 'Bearer valid',
          'idempotency-key': '88888888-8888-4888-8888-888888888888',
        },
        payload: { expected_revision: item.revision, action_id: 'once' },
      })
      expect(response.statusCode).toBe(202)
      expect(daemon._sent).toEqual([{
        type: 'approval_response', session_id: sessionId, interaction_attempt_id: expect.any(String),
        request_id: 'opencode-http', action: 'once',
      }])
    } finally {
      await app.close()
    }
  })

  test('recovery projection is generation-bound, deduplicated, and resolved by a current online generation', async () => {
    const recoveryRepository = new AttentionRecoveryRepository(pool)
    await pool.query(
      `UPDATE daemons
       SET status = 'offline', registration_id = 'recovery-generation-1', last_heartbeat = NULL
       WHERE daemon_id = 'attention-daemon' AND user_id = $1`,
      [userId],
    )

    const created = await recoveryRepository.recordConfirmedOffline({
      userId, daemonId: 'attention-daemon', registrationGeneration: 'recovery-generation-1',
      daemonDisplayName: 'test-host',
    })
    expect(created.outcome).toBe('created')
    expect((created as any).item.lastSeenAt).toBeInstanceOf(Date)
    await expect(recoveryRepository.recordConfirmedOffline({
      userId, daemonId: 'attention-daemon', registrationGeneration: 'stale-generation',
      daemonDisplayName: 'test-host',
    })).resolves.toEqual({ outcome: 'noop' })
    expect((await pool.query(
      `SELECT COUNT(*)::int AS count FROM attention_recovery_items WHERE user_id = $1`, [userId],
    )).rows[0].count).toBe(1)

    await pool.query(
      `UPDATE daemons SET status = 'online', registration_id = 'recovery-generation-2'
       WHERE daemon_id = 'attention-daemon' AND user_id = $1`,
      [userId],
    )
    await expect(recoveryRepository.recordConfirmedOnline({
      userId, daemonId: 'attention-daemon', registrationGeneration: 'recovery-generation-2',
    })).resolves.toEqual({ resolved: 1, quickResolved: 1 })
    expect((await pool.query(
      `SELECT state, resolution->>'source' AS source
       FROM attention_recovery_items WHERE user_id = $1`, [userId],
    )).rows[0]).toEqual({ state: 'resolved', source: 'daemon_online' })
  })
})

import { fixtureEvents } from '../__tests__/history-fixture.js'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { createServer, connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { initDB } from '../db.js'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { createAttentionProjectionWorker } from './projection-worker.js'
import { AttentionInboxRepository } from './repository.js'
import { lockPendingInboxInteraction, presentedStateSQL } from './approval-lifecycle.js'
import Fastify from 'fastify'
import { Router } from '../router.js'
import { AttentionInboxService } from './service.js'
import { attentionInboxConfig } from './config.js'
import { registerAttentionInboxRoutes } from './routes.js'
import { AttentionRecoveryRepository } from './recovery-repository.js'
import { DetailInteractionRouter, lookupInteraction } from './interaction-routing.js'
import type { AttentionInteractionCommand } from './types.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const integration = databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip
integration('R1 P0-01 managed Codex ingress through dispatch', () => {
  const pool = new pg.Pool({ connectionString: databaseUrl })
  const repo = new AttentionInboxRepository(pool)
  const host = randomUUID()
  let uid: number
  beforeAll(async () => {
    await assertDurableIngressTestDatabase(pool, databaseUrl!)
    await initDB(pool)
    uid = (
      await pool.query("INSERT INTO users(email,password_hash) VALUES ($1,'') RETURNING id", [
        host + '@example.test',
      ])
    ).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,status) VALUES ($1,$2,'host','online')", [
      host,
      uid,
    ])
    await pool.query(
      "UPDATE attention_projection_cursor SET last_event_id=coalesce((select max(id) from events),0) WHERE projector_name='attention-inbox-v1'",
    )
  }, 30000)
  afterAll(async () => {
    if (uid) await pool.query('DELETE FROM users WHERE id=$1', [uid])
    await pool.end()
  })
  async function fixture(kind: 'approval' | 'question') {
    const sid = randomUUID()
    await pool.query(
      `INSERT INTO sessions(session_id,user_id,daemon_id,agent_type,control_mode,capabilities,status)
      VALUES ($1,$2,$3,'codex','managed','["terminal_coapproval","questions"]','busy')`,
      [sid, uid, host],
    )
    async function event(type: string, data: Record<string, unknown>) {
      const payload = { type, session_id: sid, event_id: randomUUID(), ...data }
      return (
        await pool.query(fixtureEvents + ' VALUES($1,$2,$3) RETURNING id', [
          sid,
          type,
          payload,
        ])
      ).rows[0].id
    }
    const turn = (turn_id: string, turn_status: string) => event('turn_status', { turn_id, turn_status })
    async function request(request_id: string, turn_id: string, kindOverride=kind, approvalRef?:string) {
      const kind=kindOverride
      const eventKey = request_id.startsWith('codex:') ? kind + '_request:' + request_id : randomUUID()
      const id = await event(kind + '_request', {
        request_id,
        turn_id,
        event_id: eventKey,
        ...(approvalRef ? {approval_ref: approvalRef} : {}),
        ...(kind === 'approval'
          ? { command: 'git status', available_decisions: ['accept', 'decline'] }
          : { questions: [{ options: ['A', 'B'] }] }),
      })
      await createAttentionProjectionWorker({ pool, repository: repo }).runOnce()
      const row = (
        await pool.query('SELECT item_id,revision FROM attention_items WHERE source_event_id=$1', [id])
      ).rows[0]
      const key = randomUUID()
      const actionId = kind === 'approval' ? ('once' as const) : ('answer' as const)
      const claim = (idempotencyKey = key) =>
        repo.claimAction({
          userId: uid,
          personal: true,
          itemId: row.item_id,
          idempotencyKey,
          requestHash: 'test',
          request: { expectedRevision: Number(row.revision), actionId },
        })
      const command: AttentionInteractionCommand = {
        ...(kind === 'approval'
          ? { type: 'approval_response' as const, action: 'once' as const }
          : { type: 'question_response' as const, answers: [['A']] }),
        session_id: sid,
        request_id,
        claim: { key, itemId: row.item_id, personal: true },
      }
      const eligible = () => lockPendingInboxInteraction(pool, uid, host, command)
      const routes = () =>
        Promise.all(
          (['off', 'observe', 'on'] as const).map(
            async (mode) =>
              (
                await lookupInteraction(pool, mode, uid, {
                  sessionId: sid,
                  daemonId: host,
                  requestId: request_id,
                  kind,
                  turnId: turn_id,
                })
              )?.route,
          ),
        )
      const state = async () =>
        (
          await pool.query(
            'SELECT ' +
              presentedStateSQL +
              ' AS projected FROM attention_items i JOIN sessions s USING(session_id) WHERE i.item_id=$1',
            [row.item_id],
          )
        ).rows[0].projected
      return { id, key, claim, eligible, routes, state, row, eventKey, command }
    }
    await turn('T3', 'running')
    return { request, turn, sid, event }
  }
  test('broker reattachment preserves Later, not decision authority', async () => {
    const f = await fixture('approval')
    const ref = 'a'.repeat(64)
    const old = await f.request('codex:1:old', 'T3', 'approval', ref)
    const until = new Date(Date.now()+3600000).toISOString()
    const metadata = {userId:uid, itemId:old.row.item_id, expectedRevision:Number(old.row.revision)}
    expect((await repo.mutateMetadata({...metadata,operation:'snooze',snoozedUntil:until})).outcome).toBe('updated')
    const current = await f.request('codex:2:fresh', 'T3', 'approval', ref)
    expect(await old.state()).toBe('result_unknown')
    expect(await old.eligible()).toBe(false)
    expect(await old.routes()).toEqual(['syncing','syncing','syncing'])
    expect(await current.state()).toBe('snoozed')
    expect((await repo.mutateMetadata({...metadata,itemId:current.row.item_id,operation:'restore',snoozedUntil:null})).outcome).toBe('updated')
    current.row.revision++
    old.row.revision++
    const [before,after] = await Promise.all([old.claim(),current.claim()])
    expect(before.outcome).toBe('action_not_allowed')
    expect(after.outcome).toBe('claimed')
    const again = await f.request('codex:3:again', 'T3', 'approval', ref)
    expect(await current.eligible()).toBe(false)
    expect(await again.state()).toBe('result_unknown')
    expect((await again.claim()).outcome).toBe('action_not_allowed')
    const distinct = await f.request('codex:3:other', 'T3', 'approval', 'b'.repeat(64))
    expect((await distinct.claim()).outcome).toBe('claimed')
  })
  for (const kind of ['approval', 'question'] as const) {
    for (const terminal of ['completed', 'failed', 'interrupted', 'abandoned', 'interrupt_requested']) {
      test(kind + ' after ' + terminal + ' and a new turn', async () => {
        const f = await fixture(kind)
        const old = await f.request(kind === 'approval' ? 'A7' : 'Q1', 'T3')
        expect(await old.state()).toBe('open')
        expect(await old.routes()).toEqual(['detail', 'detail', 'actions'])
        await f.turn('T3', terminal)
        await f.turn('T4', 'running')
        const next = await f.request('Q7', 'T4')
        const state = await old.state(),
          routes = await old.routes()
        const claimed = (await old.claim()).outcome,
          eligible = await old.eligible()
        expect({ state, routes, claimed, eligible }).toEqual({
          state: 'result_unknown',
          routes: ['syncing', 'syncing', 'syncing'],
          claimed: 'action_not_allowed',
          eligible: false,
        })
        const outcomes = await Promise.all([next.claim(), next.claim(randomUUID())])
        expect(outcomes.map((o) => o.outcome).sort()).toEqual(['already_submitting', 'claimed'])
      })
    }
    test(kind + ' loses eligibility between claim and dispatch', async () => {
      const f = await fixture(kind)
      const item = await f.request('A7', 'T3')
      expect((await item.claim()).outcome).toBe('claimed')
      expect(await item.eligible()).toBe(true)
      await f.turn('T3', 'completed')
      await f.turn('T4', 'running')
      expect(await item.eligible()).toBe(false)
      expect(await item.state()).toBe('submitting')
    })
  }
  for (const kind of ['approval', 'question'] as const) {
    test(kind + ' requires an independent, exact revalidation after an ordinary transition', async () => {
      const f = await fixture(kind)
      const requestId = 'codex:1:4cda620bb7a9f183853e7fe1'
      const item = await f.request(requestId, 'T3')
      await f.turn('T3', 'completed')
      expect(await item.state()).toBe('result_unknown')
      await f.turn('T4', 'running')
      const proof = {
        request_id: requestId,
        source_event_id: item.eventKey,
        previous_turn_id: 'T3',
        turn_id: 'T4',
      }
      for (const conflict of [
        { request_id: 'other' },
        { source_event_id: 'wrong' },
        { previous_turn_id: 'T1' },
        { turn_id: 'T5' },
        { agent_id: 'child' },
        { resync: true },
      ]) {
        await f.event(kind + '_revalidated', { ...proof, ...conflict })
        expect(await item.state()).toBe('result_unknown')
      }
      await f.event(kind + '_revalidated', proof)
      expect(await item.routes()).toEqual(['detail', 'detail', 'actions'])
      const lookup = { sessionId: f.sid, daemonId: host, requestId, kind, turnId: 'T3', eventKey: item.eventKey }
      expect(await lookupInteraction(pool, 'on', uid, lookup)).toMatchObject({
        route: 'actions',
        item: {
          sourceEventId: item.id,
          sourceEventKey: item.eventKey,
          requestTurnId: 'T3',
          requestVerified: true,
          verifiedForTurn: 'T4',
        },
      })
      expect(await lookupInteraction(pool, 'off', uid, lookup)).toMatchObject({
        route: 'detail',
        request_verified: true,
        verified_for_turn: 'T4',
        source_event_id: item.id,
        request_turn_id: 'T3',
      })
      expect((await item.claim()).outcome).toBe('claimed')
      expect(await item.eligible()).toBe(true)
      await f.turn('T4', 'completed')
      expect(await item.eligible()).toBe(false)
      await f.turn('T5', 'running')
      expect(await item.eligible()).toBe(false)
    })
    test(kind + ' late, incomplete or reused identities never adopt another request', async () => {
      const f = await fixture(kind)
      const prior = await f.request('old', 'T3')
      await f.turn('T4', 'running') // terminal was lost
      expect(await prior.state()).toBe('result_unknown')
      const late = await f.request('late', 'T3')
      const missing = await f.request('missing', '')
      for (const item of [late, missing]) {
        expect(await item.routes()).toEqual(['syncing', 'syncing', 'syncing'])
        expect((await item.claim()).outcome).toBe('action_not_allowed')
      }
      const current = await f.request('new', 'T4')
      await f.event('turn_status', { turn_id: 'T4', turn_status: 'failed', agent_id: 'child' })
      expect(await current.state()).toBe('open')
      await f.event(kind + '_request', {
        request_id: 'new',
        turn_id: 'T4',
        ...(kind === 'approval'
          ? { command: 'git log', available_decisions: ['accept', 'decline'] }
          : { questions: [{ options: ['B', 'C'] }] }),
      })
      await createAttentionProjectionWorker({ pool, repository: repo }).runOnce()
      expect((await repo.getItem(uid, current.row.item_id))?.sourceEventId).toBe(current.id)
      expect(await current.routes()).toEqual(['syncing', 'syncing', 'syncing'])
      expect((await current.claim()).outcome).toBe('action_not_allowed')
    })

    for (const mode of ['off', 'observe', 'on'] as const) {
      test(kind + ' ' + mode + ' open dialog, change turn, raw WS and HTTP never send old request', async () => {
        const f = await fixture(kind)
        const old = await f.request('old', 'T3')
        const router = new Router(pool)
        const service = new AttentionInboxService({
          mode,
          repository: repo,
          router,
          requestHashSecret: 'test-only',
        })
        router.setDetailInteractions(new DetailInteractionRouter(pool, mode, service))
        const app = Fastify()
        registerAttentionInboxRoutes(app, {
          pool,
          config: attentionInboxConfig({ ATTENTION_INBOX_V1: mode }),
          repository: repo,
          recoveryRepository: new AttentionRecoveryRepository(pool),
          service,
          verifyAccessToken: async () => ({ userId: uid }),
        })
        const sent: Record<string, unknown>[] = []
        const socket = () => ({ readyState: 1, send: (_raw: string) => {}, close() {}, terminate() {} })
        const daemon = {
          ...socket(),
          send(raw: string) {
            sent.push(JSON.parse(raw))
          },
        }
        const client = socket()
        ;(router as any).daemons.set(host, { daemonId: host, ws: daemon, userId: uid })
        router.registerClient(client as any, uid)
        const headers = { authorization: 'Bearer test-token' }
        const lookup = async (request: string, turn: string, key: string) =>
          (
            await app.inject({
              url:
                '/api/attention-inbox/v1/items/lookup?' +
                new URLSearchParams({
                  session_id: f.sid,
                  daemon_id: host,
                  kind,
                  request_id: request,
                  request_turn_id: turn,
                  request_event_key: key,
                }),
              headers,
            })
          ).json()
        try {
          const opened = await lookup('old', 'T3', old.eventKey)
          expect(opened.route).toBe(mode === 'on' ? 'actions' : 'detail')
          expect(opened.item ?? opened).toMatchObject({
            source_event_id: old.id,
            source_event_key: old.eventKey,
            request_turn_id: 'T3',
            request_verified: false,
          })
          expect(await lookup('old', 'T3', 'bad-key')).toHaveProperty('error')
          await f.turn('T3', 'completed')
          await f.turn('T4', 'running')
          const current = await f.request('Q7', 'T4')
          const command = (request: string, turn: string, item: typeof old) => ({
            session_id: f.sid,
            daemon_id: host,
            request_id: request,
            request_turn_id: turn,
            request_event_key: item.eventKey,
            type: kind === 'approval' ? 'approval_response' : 'question_response',
            ...(kind === 'approval' ? { action: 'once', approved: true } : { answers: [['A']] }),
            expected_revision: Number(item.row.revision),
            item_id: item.row.item_id,
            idempotency_key: randomUUID(),
          })
          expect(await lookup('old', 'T3', old.eventKey)).toEqual({ route: 'syncing' })
          await router.handleClientMessage(client as any, command('old', 'T3', old))
          expect(sent).toHaveLength(0)
          if (mode === 'on') {
            const blocked = await app.inject({
              method: 'POST',
              headers: { ...headers, 'idempotency-key': randomUUID() },
              url: '/api/attention-inbox/v1/items/' + old.row.item_id + '/actions',
              payload: {
                expected_revision: Number(old.row.revision),
                ...(kind === 'approval' ? { action_id: 'once' } : { action_id: 'answer', answers: [['A']] }),
              },
            })
            expect(blocked.statusCode).toBe(409)
            expect(blocked.json().error.current_item).toMatchObject({
              state: 'result_unknown',
              allowed_actions: [],
            })
          }
          expect(
            (await pool.query('SELECT 1 FROM attention_action_receipts WHERE item_id=$1', [old.row.item_id]))
              .rows,
          ).toHaveLength(0)
          await router.handleClientMessage(client as any, command('Q7', 'T4', current))
          expect(sent).toMatchObject([{ request_id: 'Q7', type: kind + '_response' }])
          await f.turn('T4', 'completed')
          await f.turn('T5', 'running')
          await router.handleClientMessage(client as any, command('Q7', 'T4', current))
          expect(sent).toHaveLength(1)
          await f.event(kind + '_resolved', {
            request_id: 'Q7',
            turn_id: 'T4',
            source_event_id: current.eventKey,
          })
          await createAttentionProjectionWorker({ pool, repository: repo }).runOnce()
          expect(await current.state()).toBe('resolved')
          expect(await old.state()).toBe('result_unknown')
        } finally {
          await app.close()
          router.stop()
        }
      })
    }
  }
  test('P1-05 I02 K03 5200 later records, Q1 only, Q2 becomes unknown after turnover', async () => {
    process.env.JWT_SECRET ||= 'turn-fence-isolated-test-token-secret'
    const { signAccessToken } = await import('../auth.js')
    const { registerSessionOrganizationRoutes } = await import('../session-organization/routes.js')
    const f = await fixture('question')
    const router = new Router(pool)
    const app = Fastify()
    const service = new AttentionInboxService({
      mode: 'on',
      repository: repo,
      router,
      requestHashSecret: 'test-only',
    })
    router.setDetailInteractions(new DetailInteractionRouter(pool, 'on', service))
    const oldMode = process.env.ATTENTION_INBOX_V1
    process.env.ATTENTION_INBOX_V1 = 'on'
    try {
      registerSessionOrganizationRoutes(app, { pool, broadcast: () => {} })
      const token = await signAccessToken(uid, host + '@example.test')
      const headers = { authorization: 'Bearer ' + token }
      registerAttentionInboxRoutes(app, {
        pool,
        config: attentionInboxConfig(),
        repository: repo,
        recoveryRepository: new AttentionRecoveryRepository(pool),
        service,
        verifyAccessToken: async (supplied) => (supplied === token ? { userId: uid } : null),
      })
      const sent: Record<string, unknown>[] = []
      const ws = {
        readyState: 1,
        send(raw: string) {
          sent.push(JSON.parse(raw))
        },
        close() {},
        terminate() {},
      }
      ;(router as any).daemons.set(host, { daemonId: host, ws, userId: uid })

      const q1 = await f.request('Q1', 'T3')
      const q2 = await f.request('Q2', 'T3')
      const inserted = await pool.query(
        fixtureEvents + `
        SELECT $1::text,'agent_text',jsonb_build_object('type','agent_text','session_id',$1::text,
          'event_id','later-'||n,'turn_id','T3','text','fixture '||n)
        FROM generate_series(1,5200) n`,
        [f.sid],
      )
      expect(inserted.rowCount).toBe(5200)
      const worker = createAttentionProjectionWorker({ pool, repository: repo, batchSize: 500 })
      let projected = 0
      for (let page = 0; page < 12; page++) {
        const count = await worker.runOnce()
        projected += count
        if (!count) break
      }
      expect(projected).toBe(5200)
      const base = '/api/sessions/' + f.sid
      const items = '/api/attention-inbox/v1/items'
      const visit = (
        await app.inject({ method: 'POST', url: base + '/view/open', headers, payload: { visit: randomUUID() } })
      ).json()
      expect(visit.ref).toBeTruthy()
      const get = async (url: string) => {
        const response = await app.inject({ url, headers })
        expect(response.statusCode).toBe(200)
        return response.json()
      }
      const pending = async () => (await get(base + '/changes?live=1&ref=' + visit.ref)).pending
      const original = async (request_id: string, source: typeof q1) =>
        get(
          base +
            '/around?' +
            new URLSearchParams({
              daemon_id: host,
              event_id: source.id,
              native_event_id: source.eventKey,
              request_id,
              turn_id: 'T3',
            }),
        )
      const lookup = async (request_id: string, source: typeof q1) =>
        get(
          items +
            '/lookup?' +
            new URLSearchParams({
              session_id: f.sid,
              daemon_id: host,
              kind: 'question',
              request_id,
              request_event_key: source.eventKey,
              request_turn_id: 'T3',
            }),
        )
      const claims = async () =>
        (
          await pool.query('SELECT item_id,action_id FROM attention_action_receipts WHERE item_id IN ($1,$2)', [
            q1.row.item_id,
            q2.row.item_id,
          ])
        ).rows
      const active = await pending()
      expect(active).toHaveLength(2)
      expect(active).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            state: 'open',
            id: q1.id,
            key: q1.eventKey,
            item_id: q1.row.item_id,
            request_id: 'Q1',
            turn_id: 'T3',
          }),
        ]),
      )
      const initial = await original('Q1', q1)
      expect(initial.target).toBe(q1.id)
      expect(initial.events.length).toBeLessThan(100)
      expect(initial.events.find((e: { id: string }) => e.id === q1.id)).toMatchObject({
        request_id: 'Q1',
        turn_id: 'T3',
        native_event_id: q1.eventKey,
      })
      const opened = await lookup('Q1', q1)
      expect(opened).toMatchObject({
        route: 'actions',
        item: {
          item_id: q1.row.item_id,
          source_event_id: q1.id,
          source_event_key: q1.eventKey,
          revision: Number(initial.revision),
          request_id: 'Q1',
          request_turn_id: 'T3',
        },
      })
      expect(await claims()).toEqual([])
      let revision = opened.item.revision
      for (const operation of ['snooze', 'restore']) {
        const response = await app.inject({
          method: 'PATCH',
          url: items + '/' + q1.row.item_id,
          headers,
          payload: {
            operation,
            expected_revision: revision,
            ...(operation === 'snooze' ? { snoozed_until: new Date(Date.now() + 1800000).toISOString() } : {}),
          },
        })
        expect(response.statusCode).toBe(200)
        const state = operation === 'snooze' ? 'snoozed' : 'open'
        const next = response.json().item
        expect(next.revision).toBeGreaterThan(revision)
        revision = next.revision
        expect((await lookup('Q1', q1)).item).toMatchObject({ state, revision })
        expect(await original('Q1', q1)).toMatchObject({target:q1.id,state,revision:String(revision),
          interaction:{id:q1.id,kind:'question',request_id:'Q1',key:q1.eventKey,turn_id:'T3',
            item_id:q1.row.item_id,revision:String(revision),state}})
        expect(await pending()).toEqual(
          expect.arrayContaining([expect.objectContaining({ state, id: q1.id, revision: String(revision) })]),
        )
        expect(await claims()).toEqual([])
      }
      const answer = async (itemId: string, expected_revision: number) =>
        app.inject({
          method: 'POST',
          url: items + '/' + itemId + '/actions',
          headers: { ...headers, 'idempotency-key': randomUUID() },
          payload: { action_id: 'answer', answers: [['A']], expected_revision },
        })
      expect((await answer(q1.row.item_id, opened.item.revision)).statusCode).toBe(409)
      expect(sent).toHaveLength(0)
      expect((await answer(q1.row.item_id, revision)).statusCode).toBe(202)
      expect(sent).toMatchObject([
        { type: 'question_response', session_id: f.sid, request_id: 'Q1', answers: [['A']] },
      ])
      expect(await original('Q1', q1)).toMatchObject({ target: q1.id, state: 'submitting' })
      await f.turn('T3', 'completed')
      await f.turn('T4', 'running')
      expect(await original('Q1', q1)).toMatchObject({ target: q1.id, state: 'submitting' })
      expect(await original('Q2', q2)).toMatchObject({ target: q2.id, state: 'result_unknown' })
      expect(await lookup('Q2', q2)).toEqual({ route: 'syncing' })
      expect((await answer(q2.row.item_id, Number(q2.row.revision))).statusCode).toBe(409)
      await f.event('question_resolved', { request_id: 'Q1', turn_id: 'T3', source_event_id: q1.eventKey })
      await worker.runOnce()
      expect(await original('Q1', q1)).toMatchObject({ target: q1.id, state: 'resolved' })
      expect(await pending()).toMatchObject([{ state: 'result_unknown', request_id: 'Q2', id: q2.id }])
      expect(await claims()).toEqual([{ item_id: q1.row.item_id, action_id: 'answer' }])
      expect(sent).toHaveLength(1)
    } finally {
      if (oldMode === undefined) delete process.env.ATTENTION_INBOX_V1
      else process.env.ATTENTION_INBOX_V1 = oldMode
      router.stop()
      await app.close()
    }
  }, 60000)
  test('V62105 C preflight: protocol peer holds Q2 until a separate client link is closed',async()=>{
    process.env.JWT_SECRET ||= 'turn-fence-isolated-test-token-secret'
    const { signAccessToken } = await import('../auth.js')
    const mode=process.env.ATTENTION_INBOX_V1
    process.env.ATTENTION_INBOX_V1='on'
    const router=new Router(pool)
    const app=Fastify()
    const workers=createAttentionProjectionWorker({pool,repository:repo})
    const f=await fixture('approval')
    const gates: Record<string,unknown>[]=[]
    const timeline:string[]=[]
    // This is the protocol substitute boundary. Keep the actual router's
    // claim and final dispatch fence and withhold native delivery of this frame.
    const native={readyState:1,send(raw:string){gates.push(JSON.parse(raw));timeline.push('dispatch_enqueued')},
      close(){},terminate(){}}
    ;(router as any).daemons.set(host,{daemonId:host,ws:native,userId:uid})
    const peers=new Set<ReturnType<typeof connect>>()
    let online=true
    const gateway=createServer(client=>{
      if(!online){client.destroy();return}
      const remote=connect({host:'127.0.0.1',port:(app.server.address() as {port:number}).port})
      peers.add(client);peers.add(remote)
      const destroy=()=>{peers.delete(client);peers.delete(remote);client.destroy();remote.destroy()}
      client.on('error',destroy).on('close',destroy)
      remote.on('error',destroy).on('close',destroy)
      client.pipe(remote).pipe(client)
    })
    try {
      const a1=await f.request('A1','T3'), q2=await f.request('Q2','T3','question')
      const service=new AttentionInboxService({mode:'on',repository:repo,router,requestHashSecret:'fixture'})
      registerAttentionInboxRoutes(app,{
        pool,config:attentionInboxConfig(),repository:repo,service,
        recoveryRepository:new AttentionRecoveryRepository(pool),
        verifyAccessToken:async token=>token===access?{userId:uid}:null,
      })
      const access=await signAccessToken(uid,host+'@example.test')
      const direct=await app.listen({host:'127.0.0.1',port:0})
      await new Promise<void>(resolve=>gateway.listen(0,'127.0.0.1',resolve))
      const mobile='http://127.0.0.1:'+(gateway.address() as {port:number}).port
      const base='/api/attention-inbox/v1/items'
      const headers={authorization:'Bearer '+access,'content-type':'application/json'}
      const list=async(addr:string)=>(await (await fetch(addr+base+'?states=open,snoozed,submitting,resolved',{headers})).json()).items
      const lookup=async(requestId:string,kind:string,eventKey:string)=>{
        const query=new URLSearchParams({session_id:f.sid,daemon_id:host,request_id:requestId,kind,
          request_event_key:eventKey,request_turn_id:'T3'})
        return (await (await fetch(mobile+base+'/lookup?'+query,{headers})).json()).item
      }
      expect(await lookup('A1','approval',a1.eventKey)).toMatchObject({item_id:a1.row.item_id,state:'open'})
      expect(await lookup('Q2','question',q2.eventKey)).toMatchObject({item_id:q2.row.item_id,state:'open'})
      timeline.push('two_verified_open')
      const later=await fetch(mobile+base+'/'+a1.row.item_id,{method:'PATCH',headers,body:JSON.stringify({
        operation:'snooze',expected_revision:Number(a1.row.revision),snoozed_until:new Date(Date.now()+1_800_000).toISOString()
      })})
      expect(later.status).toBe(200)
      const op=randomUUID()
      const submit=()=>fetch(mobile+base+'/'+q2.row.item_id+'/actions',{method:'POST',
        headers:{...headers,'idempotency-key':op},body:JSON.stringify({action_id:'answer',expected_revision:Number(q2.row.revision),answers:[['A']]})})
      const accepted=await submit()
      expect(accepted.status).toBe(202)
      const reply=await accepted.json()
      expect(reply).toMatchObject({final:false,item:{state:'submitting'}})
      timeline.push('client_saw_awaiting_confirmation')
      expect(gates).toMatchObject([{request_id:'Q2',session_id:f.sid,type:'question_response'}])
      online=false
      for(const socket of peers)socket.destroy()
      await expect(list(mobile)).rejects.toThrow()
      timeline.push('client_both_directions_closed')
      expect(await q2.state()).toBe('submitting')
      const receipt=await f.event('question_resolved',{request_id:'Q2',turn_id:'T3',source_event_id:q2.eventKey})
      await workers.runOnce()
      expect(await q2.state()).toBe('resolved')
      expect(await a1.state()).toBe('snoozed')
      expect(await list(direct)).toEqual(expect.arrayContaining([
        expect.objectContaining({item_id:q2.row.item_id,state:'resolved'}),
        expect.objectContaining({item_id:a1.row.item_id,state:'snoozed'})
      ]))
      await expect(list(mobile)).rejects.toThrow()
      timeline.push('receipt_queryable_while_client_offline')
      online=true
      expect(await list(mobile)).toEqual(expect.arrayContaining([
        expect.objectContaining({item_id:q2.row.item_id,state:'resolved'}),
        expect.objectContaining({item_id:a1.row.item_id,state:'snoozed'})
      ]))
      await (await submit()).text()
      const records=(await pool.query('SELECT item_id,action_id FROM attention_action_receipts WHERE item_id IN($1,$2)',
        [a1.row.item_id,q2.row.item_id])).rows
      expect(records).toEqual([{item_id:q2.row.item_id,action_id:'answer'}])
      expect(gates).toHaveLength(1)
      timeline.push('reconnect_and_no_duplicate')
      console.log('C protocol only',JSON.stringify({session:f.sid,host,turn:'T3',A1:a1.id,Q2:q2.id,
        operation:op,relayReceipt:reply.receipt_id,sourceReceipt:receipt,timeline}))
    } finally {
      for(const socket of peers)socket.destroy()
      if(gateway.listening)await new Promise<void>(resolve=>gateway.close(()=>resolve()))
      router.stop()
      await app.close()
      if(mode===undefined) delete process.env.ATTENTION_INBOX_V1
      else process.env.ATTENTION_INBOX_V1=mode
    }
  },30000)
  test('dispatch revalidates a fresh snapshot after waiting for locks', async () => {
    const f = await fixture('approval')
    const item = await f.request('locked', 'T3')
    expect((await item.claim()).outcome).toBe('claimed')
    const blocker = await pool.connect(),
      sender = await pool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT 1 FROM attention_items WHERE item_id=$1 FOR UPDATE', [item.row.item_id])
      await sender.query('BEGIN')
      const { pid } = (await sender.query('SELECT pg_backend_pid() pid')).rows[0]
      const pending = lockPendingInboxInteraction(sender, uid, host, item.command)
      await expect
        .poll(async () => (await pool.query('SELECT cardinality(pg_blocking_pids($1)) n', [pid])).rows[0].n)
        .toBeGreaterThan(0)
      await f.turn('T3', 'completed')
      await f.turn('T4', 'running')
      await blocker.query('COMMIT')
      expect(await pending).toBe(false)
    } finally {
      await blocker.query('ROLLBACK')
      await sender.query('ROLLBACK')
      blocker.release()
      sender.release()
    }
  })
  test('late receipt for a different source cannot finish an earlier submission', async () => {
    const f = await fixture('approval')
    const item = await f.request('A7', 'T3')
    expect((await item.claim()).outcome).toBe('claimed')
    await f.turn('T3', 'completed')
    await f.turn('T4', 'running')
    await f.event('approval_resolved', {
      request_id: 'A7',
      turn_id: 'T4',
      source_event_id: 'another',
      action: 'once',
    })
    await createAttentionProjectionWorker({ pool, repository: repo }).runOnce()
    expect(await item.state()).toBe('submitting')
    await f.event('approval_resolved', {
      request_id: 'A7',
      turn_id: 'T3',
      source_event_id: item.eventKey,
      action: 'reject',
    })
    await createAttentionProjectionWorker({ pool, repository: repo }).runOnce()
    const result = await repo.getItem(uid, item.row.item_id)
    expect(result).toMatchObject({ state: 'resolved', resolution: { action: 'reject' } })
  })
})

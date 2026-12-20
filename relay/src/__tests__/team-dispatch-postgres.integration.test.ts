import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { initDB, lockSessionMaterializationFence, upsertSession } from '../db.js'
import { handleSessionRegistrationMessage } from '../extensions/grant-service.js'
import { TeamDispatchRepository } from '../team/dispatch-repository.js'
import { TeamDispatchService } from '../team/dispatch-service.js'
import { createTeamEventProjector } from '../team/event-projector.js'
import { TeamContextDeliveryService } from '../team/context-delivery.js'
import { TeamContextService } from '../team/context-service.js'
import { TeamRepository } from '../team/repository.js'
import { TeamSessionService } from '../team/session-service.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const enabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')
const describeWithDatabase = enabled ? describe : describe.skip

describeWithDatabase('Team dispatch state machine (PostgreSQL)', () => {
  let pool: pg.Pool

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    const database = decodeURIComponent(url.pathname.slice(1))
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
      || !/test/i.test(database) || decodeURIComponent(url.username) !== database) {
      throw new Error('Refusing Team dispatch integration test outside the isolated test database')
    }
    pool = new pg.Pool({ connectionString: databaseUrl })
    const identity = await pool.query<{ database: string; user: string; superuser: boolean }>(`
      SELECT current_database() AS database, current_user AS "user",
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser
    `)
    if (identity.rows[0]?.database !== database || identity.rows[0]?.user !== database || identity.rows[0]?.superuser) {
      throw new Error('Unexpected Team dispatch test database identity')
    }
    await initDB(pool)
  }, 30_000)

  afterAll(async () => {
    if (pool) {
      await pool.query(`TRUNCATE users, daemons RESTART IDENTITY CASCADE`)
      await pool.end()
    }
  })

  beforeEach(async () => { await pool.query(`TRUNCATE users, daemons RESTART IDENTITY CASCADE`) })

  test('Codex registration waits for discovery to commit before acknowledging the same owned thread', async () => {
    const owner = (await pool.query(
      "INSERT INTO users (email, password_hash) VALUES ('register@test.invalid', 'x') RETURNING id",
    )).rows[0].id
    const daemonId = 'register-daemon'
    const sessionId = 'codex-discovery-registration'
    await pool.query(
      "INSERT INTO daemons (daemon_id, user_id, hostname) VALUES ($1, $2, 'fixture')",
      [daemonId, owner],
    )
    const discovery = await pool.connect()
    const replies: Record<string, unknown>[] = []
    try {
      await discovery.query('BEGIN')
      const pid = (await discovery.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await lockSessionMaterializationFence(discovery, sessionId)
      await upsertSession(
        discovery as unknown as pg.Pool, sessionId, daemonId, 'codex', '/fixture', 'idle',
        'Original thread', 'terminal', undefined, owner, undefined, 'managed',
      )
      let finished = false
      const registration = handleSessionRegistrationMessage(
        { pool }, { userId: owner, daemonId },
        { type: 'session_registration', session_id: sessionId, request_id: 'team-register-call' },
        msg => replies.push(JSON.parse(msg)),
      ).finally(() => { finished = true })
      // Release discovery only after PostgreSQL sees the registration waiting.
      const waitForContention = async () => {
        while (!finished) {
          const blocked = await pool.query(
            'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid],
          )
          if (blocked.rowCount) return
          await new Promise(resolve => setTimeout(resolve, 5))
        }
      }
      await Promise.race([registration, waitForContention()])
      expect(replies).toEqual([])
      await discovery.query('COMMIT')
      await registration
      expect(replies).toEqual([{
        type: 'session_registration_ack', request_id: 'team-register-call', session_id: sessionId, status: 'ready',
      }])
      const repeat = async (userId: number, host: string) => {
        const result: Record<string, unknown>[] = []
        await handleSessionRegistrationMessage(
          { pool }, { userId, daemonId: host },
          { type: 'session_registration', session_id: sessionId, request_id: 'repeat' },
          msg => result.push(JSON.parse(msg)),
        )
        return result[0]
      }
      expect(await repeat(owner, daemonId)).toMatchObject({ type: 'session_registration_ack', status: 'ready' })
      expect(await repeat(owner + 1, daemonId)).toMatchObject({ type: 'session_registration_error', code: 'forbidden' })
      expect(await repeat(owner, 'another-daemon')).toMatchObject({ type: 'session_registration_error', code: 'forbidden' })
      const rows = await pool.query(
        'SELECT user_id, daemon_id, agent_type, control_mode, title, status, source FROM sessions WHERE session_id = $1',
        [sessionId],
      )
      expect(rows.rows).toEqual([{
        user_id: owner, daemon_id: daemonId, agent_type: 'codex', control_mode: 'managed',
        title: 'Original thread', status: 'idle', source: 'terminal',
      }])
    } finally {
      await discovery.query('ROLLBACK')
      discovery.release()
    }
  })

  test('an unreleased discovery fence returns a correlated busy response without creating a session', async () => {
    const sessionId = 'codex-still-discovering'
    const discovery = await pool.connect()
    const replies: Record<string, unknown>[] = []
    try {
      await discovery.query('BEGIN')
      await lockSessionMaterializationFence(discovery, sessionId)
      await handleSessionRegistrationMessage(
        { pool }, { userId: 1, daemonId: 'register-daemon' },
        { type: 'session_registration', session_id: sessionId, request_id: 'blocked-call' },
        msg => replies.push(JSON.parse(msg)),
      )
      expect(replies).toEqual([{
        type: 'session_registration_error', request_id: 'blocked-call', code: 'registration_busy',
      }])
      const rows = await pool.query('SELECT 1 FROM sessions WHERE session_id = $1', [sessionId])
      expect(rows.rows).toHaveLength(0)
    } finally {
      await discovery.query('ROLLBACK')
      discovery.release()
    }
  })

  test('bootstrap recovers after PostgreSQL aborts a schema transaction with deadlock', async () => {
    let attempts = 0
    const wrapper = { connect: async () => {
      const client = await pool.connect(), first = ++attempts === 1
      return { release: () => client.release(), query: (sql: string, args?:unknown[]) =>
        first && sql.includes('pg_advisory_xact_lock')
          ? client.query("DO $$ BEGIN RAISE EXCEPTION 'bootstrap test conflict' USING ERRCODE='40P01'; END $$")
          : client.query(sql,args) }
    } }
    await initDB(wrapper as unknown as pg.Pool)
    expect(attempts).toBe(2)
    expect((await pool.query("SELECT to_regclass('attention_items') AS name")).rows[0].name).toBe('attention_items')
  })

  test.each(['blocked', 'failed', 'uncertain'] as const)('can prepare stop SQL for %s', async state => {
    await expect(new TeamDispatchRepository(pool).stop('ccl_nonexistent', state, 'probe')).resolves.toBeUndefined()
  })

  test.each(['codex', 'claude-code', 'dsh'] as const)('%s claims once, serializes a binding, and projects only allowlisted events', async provider => {
    const user = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash, team_enabled) VALUES ('dispatch.owner@example.test', 'x',true) RETURNING id`,
    )
    const ownerUserId = user.rows[0].id
    const teams = new TeamRepository(pool)
    const created = await teams.createTeam({ actorUserId: ownerUserId, name: 'Dispatch team', requestId: 'dispatch-team' })
    await pool.query(
      `INSERT INTO daemons (daemon_id, hostname, agents, status, user_id, collaboration_capabilities)
       VALUES ('dispatch-daemon', 'dispatch-host', $2::jsonb,
               'online', $1, '["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_codex_context_idle_v1","team_collaboration_reconcile_v1","team_collaboration_dsh_v1"]'::jsonb)`,
      [ownerUserId, JSON.stringify([{ type: provider, manageable: true }])],
    )
    const offer = await teams.addAgentOffer({
      teamId: created.team.id, actorUserId: ownerUserId, daemonId: 'dispatch-daemon', provider,
      runtimeProfileId: null, expectedRevision: 1, requestId: 'dispatch-offer',
    })
    const sessions = new TeamSessionService(pool)
    const shared = await sessions.createSession({
      teamId: created.team.id, actorUserId: ownerUserId, title: 'Dispatch session', taskId: null, roundBudget: 8,
      offerIds: [offer.id], requestId: 'dispatch-session',
    })
    const contexts = new TeamContextService(pool)
    const context = await contexts.create({
      sessionId: shared.id, actorUserId: ownerUserId, expectedRevision: 0, requestId: 'context-v1',
      goal: 'Produce a safe recommendation', consensus: ['Use explicit capability checks'],
      openQuestions: ['Which provider completes first?'], references: [],
    })
    expect(context.context).toMatchObject({ version: 1, revision: 1, goal: 'Produce a safe recommendation' })
    expect(await contexts.get(shared.id, ownerUserId)).toMatchObject({ id: context.context.id, content_hash: context.context.content_hash })
    await expect(contexts.create({
      sessionId: shared.id, actorUserId: ownerUserId, expectedRevision: 0, requestId: 'stale-context',
      goal: 'Overwrite', consensus: [], openQuestions: [], references: [],
    })).rejects.toMatchObject({ code: 'context_revision_conflict', currentRevision: 1 })
    const firstMessage = await sessions.appendMessage({
      sessionId: shared.id, actorUserId: ownerUserId, requestId: 'dispatch-message-1', content: 'Investigate',
      targetMode: 'all', targetOfferIds: [], referenceEventId: null,
    })
    const repository = new TeamDispatchRepository(pool)
    const first = await repository.claim(firstMessage.call_ids[0])
    expect(first).toMatchObject({
      provider, nativeSessionId: null,
      authorization: { owner_user_id: ownerUserId, daemon_id: 'dispatch-daemon', operation: 'create' },
    })
    const deliveries = new TeamContextDeliveryService(pool)
    const delivery = await deliveries.prepare(first!.callId)
    expect(delivery).toMatchObject({ context_version: 1, content_hash: context.context.content_hash, truncated: false })
    expect(delivery.stable_text).toContain('Goal: Produce a safe recommendation')
    expect(delivery.stable_text).toContain('Consensus: Use explicit capability checks')
    await deliveries.markDispatched(first!.callId)
    expect(await deliveries.recordReceipt({
      callId: first!.callId, daemonId: 'dispatch-daemon', ownerUserId,
      contextVersion: 1, contentHash: delivery.content_hash, payloadHash: delivery.payload_hash,
      accepted: true, outcome: null,
    })).toBe(true)
    expect((await pool.query(`SELECT state FROM collaboration_context_deliveries WHERE call_id = $1`, [first!.callId])).rows[0].state).toBe('accepted')
    expect(await repository.claim(firstMessage.call_ids[0])).toBeNull()
    const nativeSessionId = 'native-team-session'
    const queries: string[] = []
    let connections = 0
    let removeBindingBeforeLock = false
    const tracedPool = {
      query: (sql: string, params: unknown[]) => {
        queries.push(sql)
        return pool.query(sql, params)
      },
      connect: async () => {
        connections++
        if (removeBindingBeforeLock) {
          await pool.query('UPDATE collaboration_calls SET native_session_id = NULL WHERE call_id = $1', [first!.callId])
        }
        const client = await pool.connect()
        return {
          release: () => client.release(),
          query: (sql: string, params?: unknown[]) => {
            queries.push(sql)
            return client.query(sql, params)
          },
        }
      },
    } as unknown as pg.Pool
    const notifications: unknown[] = []
    const project = createTeamEventProjector(new TeamDispatchService(tracedPool, { send: () => false }, {
      event: (_session, _participants, event) => notifications.push(event),
    }))
    const progress = (seq: number, userId = ownerUserId, daemonId = 'dispatch-daemon', sessionId = nativeSessionId) => project({
      inboxId: seq, userId, daemonId, daemonGeneration: 100, sessionId, eventType: 'agent_text',
      payload: { type: 'agent_text', session_id: sessionId, seq, text: 'Shared progress' },
    })
    await progress(6)
    expect(connections).toBe(0)
    expect(queries.splice(0)).toEqual([expect.stringMatching(/SELECT EXISTS/i)])
    expect(notifications).toEqual([])

    expect(await repository.bindNativeSession(first!.callId, 'dispatch-daemon', ownerUserId, 'native-team-session')).toBe(true)
    // The next root event sees the committed binding while the call is dispatched.
    await progress(7)
    expect(connections).toBe(1)
    const hitQueries = queries.splice(0)
    expect(hitQueries.slice(0, 3)).toEqual([
      expect.stringMatching(/SELECT EXISTS/i), 'BEGIN', expect.stringMatching(/FOR UPDATE OF call/),
    ])
    expect(hitQueries).toContainEqual(expect.stringMatching(/INSERT INTO collaboration_events/))
    expect(hitQueries.at(-1)).toBe('COMMIT')
    expect(notifications).toEqual([expect.objectContaining({ kind: 'agent_message', call_id: first!.callId })])

    await progress(8, ownerUserId + 1)
    await progress(9, ownerUserId, 'other-daemon')
    await progress(10, ownerUserId, 'other-session')
    expect(connections).toBe(1)
    expect(queries.splice(0)).toEqual(Array(3).fill(expect.stringMatching(/SELECT EXISTS/i)))

    // Change committed state between the nonlocking probe and the row lock.
    removeBindingBeforeLock = true
    try {
      await progress(11)
      expect(connections).toBe(2)
      expect(queries.splice(0)).toEqual([
        expect.stringMatching(/SELECT EXISTS/i), 'BEGIN', expect.stringMatching(/FOR UPDATE OF call/), 'COMMIT',
      ])
      expect(notifications).toHaveLength(1)
    } finally {
      removeBindingBeforeLock = false
      await repository.bindNativeSession(first!.callId, 'dispatch-daemon', ownerUserId, nativeSessionId)
    }

    expect(await repository.markReceiptTimedOut(first!.callId)).toBe(true)
    expect(await repository.markReceiptTimedOut(first!.callId)).toBe(false)
    await project({
      inboxId: 12, userId: ownerUserId, daemonId: 'dispatch-daemon', daemonGeneration: 100,
      sessionId: nativeSessionId, eventType: 'collaboration_dispatch_receipt',
      payload: {
        type: 'collaboration_dispatch_receipt', session_id: nativeSessionId, seq: 12,
        collaboration: first!.authorization, status: 'accepted',
      },
    })
    expect(queries.splice(0)).not.toContainEqual(expect.stringMatching(/SELECT EXISTS/i))
    // The receipt may be processed by a standalone Worker while the sending
    // Relay still owns an in-memory timer. Database state must win.
    expect(await repository.markReceiptTimedOut(first!.callId)).toBe(false)
    expect((await pool.query(`SELECT state FROM collaboration_calls WHERE call_id = $1`, [first!.callId])).rows[0].state).toBe('accepted')

    const secondMessage = await sessions.appendMessage({
      sessionId: shared.id, actorUserId: ownerUserId, requestId: 'dispatch-message-2', content: 'Overlap',
      targetMode: 'all', targetOfferIds: [], referenceEventId: null,
    })
    expect(await repository.claim(secondMessage.call_ids[0])).toBeNull()
    expect((await pool.query(`SELECT state, outcome FROM collaboration_calls WHERE call_id = $1`, [secondMessage.call_ids[0]])).rows[0])
      .toMatchObject({ state: 'blocked', outcome: 'native_session_busy' })

    const projected = await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'agent_text', session_id: 'native-team-session', seq: 10, text: 'Shared answer',
    })
    expect(projected?.event).toMatchObject({ kind: 'agent_message', content: 'Shared answer', author_offer_id: offer.id })
    const activity = await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'tool_call', session_id: 'native-team-session', seq: 11, text: 'private tool input',
    })
    expect(activity?.event).toMatchObject({ kind: 'status', content: 'using_tool', author_offer_id: offer.id })
    expect(JSON.stringify(activity)).not.toContain('private tool input')
    expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'tool_call', session_id: 'native-team-session', seq: 110, tool: 'another private tool',
    })).toMatchObject({event: {kind: 'status', content: 'using_tool'}})
    expect((await pool.query('SELECT state, outcome FROM collaboration_calls WHERE call_id=$1', [first!.callId])).rows[0])
      .toMatchObject({ state: 'accepted', outcome: null })
    expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'agent_text', session_id: 'native-team-session', seq: 10, text: 'Shared answer',
    })).toBeNull()
    const read = await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'tool_call', session_id: 'native-team-session', seq: 111, tool: 'Read', input: { file_path: '/secret' },
    })
    expect(read?.event.content).toBe('reading_files')
    expect(JSON.stringify(read)).not.toContain('/secret')
    const activityFrame = (seq: number, type = 'agent_reasoning', tool?: string) =>
      repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
        type, tool, session_id: 'native-team-session', seq, text: 'never shared',
      }, 100)
    const before = (await sessions.getSession(shared.id, ownerUserId)).latest_event_seq
    expect(await activityFrame(112, 'tool_call', 'Read')).toBeNull()
    const thinking = await Promise.all([activityFrame(113), activityFrame(114)])
    expect(thinking.filter(Boolean)).toHaveLength(1)
    expect(await activityFrame(115)).toBeNull()
    expect((await activityFrame(116, 'tool_call', 'Edit'))?.event.content).toBe('editing_files')
    // A replay after a status change cannot resurrect a coalesced activity.
    expect(await activityFrame(115)).toBeNull()
    expect((await activityFrame(117))?.event.content).toBe('thinking')
    expect((await activityFrame(118, 'agent_text'))?.event.kind).toBe('agent_message')
    expect((await activityFrame(119))?.event.content).toBe('thinking')
    const delta = await sessions.listEvents(shared.id, ownerUserId, before, 100)
    expect(delta.events.map(e => e.event_seq)).toEqual([1,2,3,4,5].map(i => before+i))
    expect((await pool.query('SELECT count(*)::int n FROM team_event_journal WHERE team_session_id=$1', [shared.id])).rows[0].n).toBe(before+5)
    const waiting = await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'interactive_prompt', session_id: 'native-team-session', seq: 13, input: { prompt: 'private folder /secret' },
    })
    expect(waiting?.event.content).toBe('waiting_owner')
    const acceptedAt = (await pool.query('SELECT accepted_at FROM collaboration_calls WHERE call_id=$1', [first!.callId])).rows[0].accepted_at
    const binding = (await sessions.getSession(shared.id, ownerUserId)).agent_bindings.find(binding => binding.offer_id === offer.id)
    expect(binding?.active_call).toEqual({ id: first!.callId, accepted_at: acceptedAt.toISOString(), waiting_owner: true })
    const summaries = await sessions.listCalls(shared.id, ownerUserId)
    expect(summaries.find(call => call.id === first!.callId)).toMatchObject({ state: 'accepted', outcome: 'waiting_owner' })
    expect(JSON.stringify(summaries)).not.toContain('native-team-session')
    expect(JSON.stringify(summaries)).not.toContain('/secret')
    await expect(sessions.listCalls(shared.id, ownerUserId + 99999)).rejects.toBeDefined()
    const terminal = await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'turn_status', session_id: 'native-team-session', seq: 12, turn_status: 'completed',
    })
    expect((await sessions.getSession(shared.id, ownerUserId)).agent_bindings.some(binding => binding.active_call)).toBe(false)
    const promptId = summaries.find(call => call.id === first!.callId)!.event_id
    expect(terminal?.event).toMatchObject({ kind: 'status', content: 'completed', prompt_event_id: promptId })
    const history = await sessions.listEvents(shared.id, ownerUserId, 0, 100)
    expect(history.events.find(event => event.id === terminal!.event.id)?.prompt_event_id).toBe(promptId)
    expect((await pool.query(`SELECT state FROM collaboration_calls WHERE call_id = $1`, [first!.callId])).rows[0].state).toBe('completed')
    if (provider === 'codex') {
      await pool.query(`UPDATE daemons SET collaboration_capabilities=(collaboration_capabilities - 'team_codex_context_idle_v1') || '["team_codex_context_fresh_v1"]'::jsonb WHERE daemon_id='dispatch-daemon'`)
      const msg = await sessions.appendMessage({sessionId: shared.id, actorUserId: ownerUserId, requestId:'fresh-team-thread', content:'Continue on the frozen history', targetMode:'all', targetOfferIds:[], referenceEventId:null})
      const fresh=await repository.claim(msg.call_ids[0])
      expect(fresh).toMatchObject({nativeSessionId:null,authorization:{operation:'create',codex_fresh_thread:true,previous_native_session_id:'native-team-session'}})
      expect((await deliveries.prepare(fresh!.callId)).stable_text).toContain('Shared answer')
      expect(await repository.bindNativeSession(fresh!.callId,'dispatch-daemon',ownerUserId,'fresh-native','wrong-native')).toBe(false)
      expect(await repository.bindNativeSession(fresh!.callId,'dispatch-daemon',ownerUserId,'fresh-native','native-team-session')).toBe(true)
      expect(await repository.bindNativeSession(first!.callId,'dispatch-daemon',ownerUserId,'native-team-session')).toBe(true)
      expect((await pool.query('SELECT native_session_id FROM collaboration_session_agent_bindings WHERE binding_id=$1',[fresh!.authorization.binding_id])).rows[0].native_session_id).toBe('fresh-native')
      return
    }
    const continuation = await sessions.appendMessage({
      sessionId: shared.id, actorUserId: ownerUserId, requestId: 'dispatch-after-reconnect', content: 'Continue',
      targetMode: 'all', targetOfferIds: [], referenceEventId: null,
    })
    // A continuation now checks the actual native owner within the claim transaction.
    await upsertSession(pool,'native-team-session','dispatch-daemon',provider,'/fixture','idle',
      'Team task','daemon',undefined,ownerUserId,undefined,'managed')
    const next = await repository.claim(continuation.call_ids[0])
    expect(next?.nativeSessionId).toBe('native-team-session')
    expect(await activityFrame(115)).toBeNull()
    // Spool replay belongs to the original call even when a continuation is
    // now active. It must neither copy the old answer nor finish the new call.
    expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'agent_text', session_id: 'native-team-session', seq: 10, text: 'Shared answer',
    })).toBeNull()
    expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
      type: 'turn_status', session_id: 'native-team-session', seq: 12, turn_status: 'completed',
    })).toBeNull()
    expect((await pool.query(`SELECT state FROM collaboration_calls WHERE call_id = $1`, [next!.callId])).rows[0].state).toBe('dispatched')
    expect((await pool.query(`SELECT count(*)::int AS n FROM collaboration_events WHERE call_id = $1`, [next!.callId])).rows[0].n).toBe(0)
    if (provider === 'dsh') {
      // A new process can reuse seq=10/12 without losing its real answer or
      // completion. Native history remains deduplicated under new sequences.
      const answer = { type: 'agent_text', session_id: 'native-team-session', seq: 10, event_id: 'dsh:reply:2', text: 'Restarted answer' }
      const finished = { type: 'turn_status', session_id: 'native-team-session', seq: 12, event_id: 'turn:dsh:2:completed', turn_status: 'completed' }
      expect((await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, answer, 200))?.event.call_id).toBe(next!.callId)
      expect((await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, finished, 200))?.event.call_id).toBe(next!.callId)
      const message = await sessions.appendMessage({
        sessionId: shared.id, actorUserId: ownerUserId, requestId: 'dsh-next-generation', content: 'After restart',
        targetMode: 'all', targetOfferIds: [], referenceEventId: null,
      })
      const resumed = await repository.claim(message.call_ids[0])
      expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, { ...answer, seq: 50 }, 300)).toBeNull()
      expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, { ...finished, seq: 51 }, 300)).toBeNull()
      expect((await pool.query(`SELECT state FROM collaboration_calls WHERE call_id = $1`, [resumed!.callId])).rows[0].state).toBe('dispatched')
      // Transport-only events use the trusted generation, not just the seq.
      expect((await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, {
        type: 'interactive_prompt', session_id: 'native-team-session', seq: 13,
      }, 300))?.event.content).toBe('waiting_owner')
      await repository.stop(resumed!.callId, 'failed', 'test_cleanup')
      const unavailable = await sessions.appendMessage({
        sessionId: shared.id, actorUserId: ownerUserId, requestId: 'dsh-host-offline', content: 'Offline',
        targetMode: 'all', targetOfferIds: [], referenceEventId: null,
      })
      await pool.query(`UPDATE daemons SET collaboration_capabilities = '["team_collaboration_dispatch_v1","team_collaboration_context_v1"]'::jsonb WHERE daemon_id = 'dispatch-daemon'`)
      expect(await repository.claim(unavailable.call_ids[0])).toBeNull()
      expect((await pool.query(`SELECT state, outcome FROM collaboration_calls WHERE call_id = $1`, [unavailable.call_ids[0]])).rows[0])
        .toMatchObject({ state: 'blocked', outcome: 'agent_unavailable' })
    } else {
      // A pre-upgrade event used daemon:seq. Its durable ingress generation
      // distinguishes replay from a new process reusing that sequence.
      await pool.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,received_at)
        VALUES($1,'dispatch-daemon',100,12,'legacy-completed','native-team-session','turn_status',0,'{}',NOW()-INTERVAL '1 minute')`, [ownerUserId])
      const finished = { type: 'turn_status', session_id: 'native-team-session', seq: 12, turn_status: 'completed' }
      expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, finished, 100)).toBeNull()
      expect((await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, finished, 200))?.event.call_id).toBe(next!.callId)
      const message = await sessions.appendMessage({
        sessionId: shared.id, actorUserId: ownerUserId, requestId: 'third-generation', content: 'Continue after restart',
        targetMode: 'all', targetOfferIds: [], referenceEventId: null,
      })
      const third = await repository.claim(message.call_ids[0])
      expect(await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, finished, 200)).toBeNull()
      expect((await pool.query('SELECT state FROM collaboration_calls WHERE call_id=$1', [third!.callId])).rows[0].state).toBe('dispatched')
      expect((await repository.projectDaemonEvent('dispatch-daemon', ownerUserId, finished, 300))?.event.call_id).toBe(third!.callId)
    }
    // Actual PostgreSQL parameter inference, not a mocked query result.
    for (const state of ['blocked', 'failed', 'uncertain'] as const) {
      await pool.query(`UPDATE collaboration_calls SET state = 'dispatched', finished_at = NULL WHERE call_id = $1`, [first!.callId])
      await repository.stop(first!.callId, state, 'acceptance_stop')
      const stopped = (await pool.query(`SELECT state, outcome, finished_at FROM collaboration_calls WHERE call_id = $1`, [first!.callId])).rows[0]
      expect(stopped).toMatchObject({ state, outcome: 'acceptance_stop' })
      expect(stopped.finished_at !== null).toBe(state !== 'uncertain')
    }
    await pool.query(`UPDATE collaboration_calls SET state = 'failed', outcome = 'private runtime /secret' WHERE call_id = $1`, [first!.callId])
    await pool.query(`UPDATE collaboration_context_deliveries SET state = 'failed', outcome = 'team_memory_context_unsupported_adapter' WHERE call_id = $1`, [first!.callId])
    const unsupported = await sessions.listCalls(shared.id, ownerUserId)
    expect(unsupported.find(call => call.id === first!.callId)).toMatchObject({ state: 'failed', outcome: 'memory_adapter_unsupported' })
    expect(JSON.stringify(unsupported)).not.toContain('/secret')
    await pool.query(`UPDATE collaboration_context_deliveries SET outcome = 'private context /secret' WHERE call_id = $1`, [first!.callId])
    expect((await sessions.listCalls(shared.id, ownerUserId)).find(call => call.id === first!.callId)?.outcome).toBeNull()
    for (const outcome of ['start_fail', 'codex_project_skills_invalid']) {
      await pool.query(`UPDATE collaboration_calls SET outcome = $2 WHERE call_id = $1`, [first!.callId, outcome])
      const visible = await sessions.listCalls(shared.id, ownerUserId)
      expect(visible.find(call => call.id === first!.callId)?.outcome).toBe(outcome)
      expect(JSON.stringify(visible)).not.toContain('/secret')
    }
    const contextV2 = await contexts.create({
      sessionId: shared.id, actorUserId: ownerUserId, expectedRevision: 1, requestId: 'context-v2',
      goal: 'Produce the final recommendation', consensus: ['The first call completed'], openQuestions: [],
      references: [{
        source_kind: 'team_event', source_id: firstMessage.event.id,
        source_version: String(firstMessage.event.event_seq), owner_scope_id: null, installation_id: null,
      }],
    })
    expect(contextV2.context.version).toBe(2)
    expect((await pool.query(
      `SELECT context_version, context_snapshot_hash FROM collaboration_calls WHERE call_id = $1`, [first!.callId],
    )).rows[0]).toMatchObject({ context_version: '1', context_snapshot_hash: context.context.content_hash })
  })
})

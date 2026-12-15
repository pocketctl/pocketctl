import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { getSessionAllEvents, initDB, reconcileSubagent } from '../db.js'
import { Router } from '../router.js'
import { withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { createSessionHistoryReadBroker } from '../session-history-read.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const enabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')
const describeWithDatabase = enabled ? describe : describe.skip

describeWithDatabase('session history PostgreSQL authorization', () => {
  let pool: pg.Pool
  let userA: number
  let userB: number

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl })
    const current = await pool.query<{ name: string }>('SELECT current_database() AS name')
    if (!/test/i.test(current.rows[0]?.name ?? '')) {
      throw new Error('Refusing session history integration test against a non-test database')
    }
    await initDB(pool)
  }, 30_000)

  afterAll(async () => { await pool?.end() })

  beforeEach(async () => {
    await pool.query('TRUNCATE users, daemons, sessions, events, subagents, deleted_sessions, session_history_read_audit RESTART IDENTITY CASCADE')
    const users = await pool.query<{ id: number; email: string }>(`
      INSERT INTO users (email, password_hash)
      VALUES ('history-a@test.invalid', 'x'), ('history-b@test.invalid', 'x')
      RETURNING id, email
    `)
    userA = users.rows.find((row) => row.email === 'history-a@test.invalid')!.id
    userB = users.rows.find((row) => row.email === 'history-b@test.invalid')!.id
    await pool.query(`
      INSERT INTO daemons (daemon_id, hostname, status, user_id) VALUES
        ('history-daemon-a', 'a', 'online', $1),
        ('history-daemon-b', 'b', 'offline', $1),
        ('history-daemon-other', 'other', 'offline', $2)
    `, [userA, userB])
    await pool.query(`
      INSERT INTO sessions (session_id, daemon_id, agent_type, status, user_id) VALUES
        ('history-source-a', 'history-daemon-a', 'codex', 'running', $1),
        ('history-target-b', 'history-daemon-b', 'claude-code', 'exited', $1),
        ('history-target-other', 'history-daemon-other', 'codex', 'exited', $2)
    `, [userA, userB])
    await pool.query(`
      INSERT INTO events (session_id, event_type, payload) VALUES
        ('history-target-b', 'user_text', '{"text":"question"}'),
        ('history-target-b', 'agent_reasoning', '{"text":"hidden"}'),
        ('history-target-b', 'agent_text', '{"text":"answer"}'),
        ('history-target-other', 'agent_text', '{"text":"other account"}')
    `)
  })

  test('hot history requires the caller’s own session, including empty and legacy histories', async () => {
    const read = (id: string) => withSessionHistoryScope({ userId: userA }, () => getSessionAllEvents(pool, id))
    await expect(getSessionAllEvents(pool, 'history-target-b')).rejects.toThrow('authenticated history scope required')
    await expect(read('history-target-other')).rejects.toThrow('not accessible')
    await pool.query("DELETE FROM events WHERE session_id='history-target-other'")
    await expect(read('history-target-other')).rejects.toThrow('not accessible')
    await expect(read('history-target-b')).resolves.toHaveLength(3)
    await expect(read('history-source-a')).resolves.toEqual([])
    await expect(withSessionHistoryScope({ userId: userA, authorize: async () => false },
      () => getSessionAllEvents(pool, 'history-target-b'))).rejects.toThrow('not accessible')
  })

  test('MCP requires an owned source on the authenticated daemon and an owned target', async () => {
    const broker = createSessionHistoryReadBroker({ pool, cursorSecret: 'integration-secret' })
    const identity = { userId: userA, daemonId: 'history-daemon-a' }
    const read = (sourceSessionId: string, targetSessionId: string) =>
      broker.read(identity, { sourceSessionId, targetSessionId })
    const denied = { type: 'session_history_read_error', code: 'not_found_or_not_owned' }
    await expect(read('history-target-other', 'history-target-b')).resolves.toEqual(denied)
    await expect(read('history-target-b', 'history-source-a')).resolves.toEqual(denied)
    await expect(read('history-source-a', 'missing')).resolves.toEqual(denied)
    await pool.query("UPDATE sessions SET content_state='deleting' WHERE session_id='history-target-b'")
    await expect(read('history-source-a', 'history-target-b')).resolves.toEqual(denied)
  })

  test('a discovery cannot attach another account’s session and a stale link cannot authorize child replay', async () => {
    const parent = 'history-source-a', foreign = 'history-target-other'
    await reconcileSubagent(pool, { parentSessionId: parent, rootSessionId: parent, agentId: foreign, kind: 'zcode_subagent' })
    expect((await pool.query('SELECT parent_session_id FROM sessions WHERE session_id=$1', [foreign])).rows[0].parent_session_id).toBeNull()
    // Simulate a legacy relation and a legitimate independent child.
    await pool.query('UPDATE sessions SET is_subagent=true, parent_session_id=$1 WHERE session_id IN ($2,$3)',
      [parent, foreign, 'history-target-b'])
    const router = new Router(pool)
    const receive = (agentId: string, direction: string) => new Promise<any[]>((resolve, reject) => {
      const frames: any[] = []
      const timer = setTimeout(() => reject(new Error('replay did not settle')), 2500)
      const ws = { readyState: 1, send(raw: string) {
        const frame = JSON.parse(raw)
        frames.push(frame)
        if (frame.type === 'replay_end' || frame.type === 'error') {
          clearTimeout(timer)
          resolve(frames)
        }
      } } as any
      router.registerClient(ws, userA)
      void router.handleClientMessage(ws, { type: 'replay_subagent', session_id: parent,
        agent_id: agentId, direction, limit: 10, last_seq: 0 }).catch(reject)
    })
    try {
      for (const direction of ['forward', 'backward']) {
        const denied = await receive(foreign, direction)
        expect(denied.some(frame => frame.type === 'replay_batch')).toBe(false)
        expect(JSON.stringify(denied)).not.toContain('other account')
        expect(JSON.stringify(await receive('history-target-b', direction))).toContain('answer')
      }
    } finally {
      router.stop()
    }
  })

  test.each(['history-daemon-a', 'history-daemon-b'])('MCP denies stale daemon ownership on %s, including empty targets', async daemon => {
    await pool.query('UPDATE daemons SET user_id=$1 WHERE daemon_id=$2', [userB, daemon])
    const broker = createSessionHistoryReadBroker({ pool, cursorSecret: 'integration-secret' })
    const read = () => broker.read({ userId: userA, daemonId: 'history-daemon-a' },
      { sourceSessionId: 'history-source-a', targetSessionId: 'history-target-b' })
    const denied = { type: 'session_history_read_error', code: 'not_found_or_not_owned' }
    await expect(read()).resolves.toEqual(denied)
    await pool.query("DELETE FROM events WHERE session_id='history-target-b'")
    await expect(read()).resolves.toEqual(denied)
  })

  test('a signed cursor does not keep access after source revocation', async () => {
    await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES
      ('history-target-b','agent_text',jsonb_build_object('text',repeat('x',512)))`)
    const broker = createSessionHistoryReadBroker({ pool, cursorSecret: 'integration-secret', pageMaxBytes: 256 })
    const read = (cursor?: string) => broker.read({ userId: userA, daemonId: 'history-daemon-a' },
      { sourceSessionId: 'history-source-a', targetSessionId: 'history-target-b', cursor })
    const first = await read()
    if (first.type !== 'session_history_read_result' || !first.next_cursor) throw new Error('missing cursor')
    await pool.query("INSERT INTO deleted_sessions(session_id) VALUES('history-source-a')")
    await expect(read(first.next_cursor)).resolves.toEqual({ type: 'session_history_read_error', code: 'not_found_or_not_owned' })
  })

  test('reads an offline target on another host, denies another account, and audits metadata only', async () => {
    const broker = createSessionHistoryReadBroker({ pool, cursorSecret: 'integration-secret' })
    const allowed = await broker.read(
      { userId: userA, daemonId: 'history-daemon-a' },
      { sourceSessionId: 'history-source-a', targetSessionId: 'history-target-b' },
    )
    expect(allowed.type).toBe('session_history_read_result')
    if (allowed.type === 'session_history_read_result') {
      expect(allowed.messages.map((message) => message.content)).toEqual(['question', 'answer'])
      expect(allowed.possibly_incomplete).toBe(false)
      expect(JSON.stringify(allowed)).not.toContain('hidden')
    }

    await expect(broker.read(
      { userId: userA, daemonId: 'history-daemon-a' },
      { sourceSessionId: 'history-source-a', targetSessionId: 'history-target-other' },
    )).resolves.toEqual({ type: 'session_history_read_error', code: 'not_found_or_not_owned' })

    const audits = await pool.query(`
      SELECT outcome, source_session_id, target_session_id, message_count, response_bytes
      FROM session_history_read_audit ORDER BY id
    `)
    expect(audits.rows).toEqual([
      expect.objectContaining({ outcome: 'allowed', source_session_id: 'history-source-a', target_session_id: 'history-target-b', message_count: 2 }),
      expect.objectContaining({ outcome: 'denied', source_session_id: 'history-source-a', target_session_id: 'history-target-other', message_count: 0 }),
    ])
    expect(JSON.stringify(audits.rows)).not.toContain('question')
    expect(JSON.stringify(audits.rows)).not.toContain('answer')
  })
})

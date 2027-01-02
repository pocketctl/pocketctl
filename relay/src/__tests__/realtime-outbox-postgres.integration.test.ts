import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { initDB } from '../db.js'
import {
  RealtimeOutboxConsumer,
  RealtimeOutboxRepository,
  RealtimeOutboxWriter,
} from '../materialization/realtime-outbox.js'
import { Router } from '../router.js'

function ws(): any {
  const sent: unknown[] = []
  return {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
    close: () => undefined,
    terminate: () => undefined,
    _sent: sent,
  }
}

const databaseUrl = process.env.TEST_DATABASE_URL
const integrationEnabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')
const describeWithDatabase = integrationEnabled ? describe : describe.skip

describeWithDatabase('realtime outbox PostgreSQL integration', () => {
  let pool: pg.Pool

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 })
    const database = await pool.query<{ database_name: string }>('SELECT current_database() AS database_name')
    if (!/test/i.test(database.rows[0]?.database_name ?? '')) {
      throw new Error('Refusing PostgreSQL integration test against non-test database')
    }
    await initDB(pool)
  }, 30_000)

  afterAll(async () => {
    await pool?.end()
  })

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE realtime_outbox, event_inbox_receipt, event_inbox, daemon_ack_checkpoint RESTART IDENTITY CASCADE',
    )
  })

  async function seedReceipts(n: number) {
    const users = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash) VALUES
        ('outbox-away@example.test',''), ('outbox-here@example.test','')
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
       RETURNING id`,
    )
    const [away, here] = users.rows.map(user => user.id)
    await pool.query(
      `WITH inputs AS (
         INSERT INTO event_inbox (user_id, daemon_id, daemon_generation, seq, dedup_key, session_id,
           event_type, priority_class, payload, status, completed_at)
         SELECT CASE WHEN i <= $1 THEN $2::int ELSE $3::int END, 'daemon', 1, i, 'delivery-'||i,
           CASE WHEN i <= $1 THEN 'away' ELSE 'here' END,
           CASE WHEN i <= $1 THEN 'interaction_result' ELSE 'agent_text' END, 0, '{}', 2, NOW()
         FROM generate_series(1,$1::int+1) i RETURNING *
       )
       INSERT INTO realtime_outbox
         (inbox_id,delivery_key,user_id,session_id,event_type,audience,request_id,payload)
       SELECT inbox_id,dedup_key,user_id,session_id,event_type,
         CASE WHEN seq <= $1 THEN 'interaction-origin' ELSE 'session' END,'r'||seq,
         jsonb_build_object('type',event_type,'session_id',session_id,'request_id','r'||seq,
           'operation',CASE WHEN seq%2=0 THEN 'interactive_response' ELSE 'approval_response' END)
       FROM inputs ORDER BY seq`, [n, away, here],
    )
    return { away, here }
  }

  test('a broken LISTEN releases its slot and successful polling restores one listener', async () => {
    const name = 'outbox-test-' + crypto.randomUUID()
    const db = new pg.Pool({connectionString: databaseUrl, application_name: name, max:2})
    const listener = async () => (await pool.query(
      "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND query='LISTEN pocketctl_realtime' AND state='idle'", [name])).rows
    const repo = new RealtimeOutboxRepository(db)
    const wake = vi.fn()
    const stop = await repo.subscribe(wake)
    try {
      const [first] = await listener()
      await pool.query('SELECT pg_terminate_backend($1)',[first.pid])
      await vi.waitFor(()=>expect(db.totalCount).toBe(0))
      const claim = await repo.claimUndelivered()
      await claim.commit()
      await vi.waitFor(async()=>expect(await listener()).toHaveLength(1))
      expect((await listener())[0].pid).not.toBe(first.pid)
      await pool.query("NOTIFY pocketctl_realtime")
      await vi.waitFor(()=>expect(wake).toHaveBeenCalledOnce())
    } finally {
      await stop()
      await db.end()
    }
  })

  test('query outage retains receipts, reconnect drains only to the current owner once',async()=>{
    const {away,here}=await seedReceipts(1)
    const before=async()=> (await pool.query('SELECT delivery_key FROM realtime_outbox WHERE delivered_at IS NULL ORDER BY outbox_id')).rows.map(r=>r.delivery_key)
    const blocked=new pg.Pool({connectionString:databaseUrl,max:1,connectionTimeoutMillis:120})
    const held=await blocked.connect()
    const router=new Router(pool,{onClientConnected:id=>consumer.wakeOwner(id)})
    const consumer=new RealtimeOutboxConsumer({repository:new RealtimeOutboxRepository(blocked),
      deliver:row=>router.deliverDurableMaterializedEvent(row)})
    const revoked=ws(),other=ws(),owner=ws()
    let released=false
    try {
      router.registerClient(revoked,away)
      router.registerClient(other,here)
      ;(router as any).clients.get(other).subscribedSessions.add('here')
      await expect(consumer.runOnce()).rejects.toThrow(/timeout/)
      expect(await before()).toEqual(['delivery-1','delivery-2'])
      router.unregisterClient(revoked)
      held.release()
      released=true
      await consumer.runOnce()
      expect(await before()).toEqual(['delivery-1'])
      router.registerClient(owner,away)
      await consumer.runOnce()
      await consumer.runOnce()
      expect(await before()).toEqual([])
      expect(revoked._sent).toEqual([])
      expect(owner._sent).toEqual([expect.objectContaining({request_id:'r1'})])
      expect(other._sent).toEqual([expect.objectContaining({request_id:'r2'})])
      console.info('[outbox-recovery] delivery-1 r1 reconnect once, delivery-2 r2 online once, revoked 0, pending 2 -> 1 -> 0')
    } finally {
      if(!released)held.release()
      router.stop()
      await blocked.end()
    }
  })

  test.each([99, 100, 101, 1_000])('an offline prefix of %i cannot starve another user and is replayed in order', async n => {
    const { away, here } = await seedReceipts(n)
    const online = ws()
    const returning = ws()
    const router = new Router(pool, { onClientConnected: userId => consumer.wakeOwner(userId) })
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      deliver: delivery => router.deliverDurableMaterializedEvent(delivery),
    })
    try {
      router.registerClient(online, here)
      ;(router as any).clients.get(online).subscribedSessions.add('here')
      await consumer.runOnce()
      await consumer.runOnce()
      expect(online._sent).toEqual([expect.objectContaining({ type: 'agent_text' })])
      const pending = await pool.query(`SELECT COUNT(*)::int AS n FROM realtime_outbox WHERE delivered_at IS NULL`)
      expect(pending.rows[0].n).toBe(n)
      router.registerClient(returning, away)
      for (let i = 0; i < n; i += 100) await consumer.runOnce()
      expect(returning._sent.map((d: any) => d.request_id)).toEqual(Array.from({ length: n }, (_, i) => 'r' + (i + 1)))
      expect(online._sent).toHaveLength(1)
      expect((await pool.query('SELECT 1 FROM realtime_outbox WHERE delivered_at IS NULL')).rowCount).toBe(0)
    } finally {
      router.stop()
    }
  })

  test('a concurrent consumer cannot overtake a locked owner but can deliver unrelated work', async () => {
    await seedReceipts(101)
    const repository = new RealtimeOutboxRepository(pool)
    const first = await repository.claimUndelivered(100)
    try {
      const second = await repository.claimUndelivered(100)
      try {
        expect(second.rows.map(d => d.sessionId)).toEqual(['here'])
      } finally {
        await second.rollback()
      }
    } finally {
      await first.rollback()
    }
    const replay = await repository.claimUndelivered(1)
    try {
      expect(replay.rows[0].requestId).toBe('r1')
    } finally {
      await replay.rollback()
    }
  })

  test('a locked owner cannot starve another session and recovers in order on the same consumer', async () => {
    await seedReceipts(1_000)
    const repository = new RealtimeOutboxRepository(pool)
    const first = await repository.claimUndelivered(100)
    const sent: string[] = []
    const consumer = new RealtimeOutboxConsumer({
      repository,
      deliver: delivery => { sent.push(delivery.requestId!) },
    })
    try {
      await consumer.runOnce()
      await consumer.runOnce()
      expect(sent).toEqual(['r1001'])
    } finally { await first.rollback() }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.advanceTimersByTime(500)
      await consumer.runOnce()
      expect(sent.slice(1)).toEqual(Array.from({ length: 100 }, (_, i) => 'r' + (i + 1)))
    } finally { vi.useRealTimers() }
  })

  test('an aborted batch does not put a missed receipt on cooldown', async () => {
    await seedReceipts(1)
    const sent: string[] = []
    let crash = true
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      deliver: d => {
        if (crash && d.audience === 'interaction-origin') return false
        if (crash) throw new Error('interrupted')
        sent.push(d.requestId!)
      },
    })
    await expect(consumer.runOnce()).rejects.toThrow('interrupted')
    crash = false
    await consumer.runOnce()
    expect(sent).toEqual(['r1', 'r2'])
  })

  test('a small claim does not lock owners beyond the batch when PostgreSQL sorts before limiting', async () => {
    const { here } = await seedReceipts(1)
    await pool.query(`UPDATE realtime_outbox SET audience='interaction-origin',
      event_type='interaction_result', payload='{"operation":"approval_response"}'
      WHERE user_id=$1`, [here])
    // Exercise the sequential scan + sort plan even on an empty test database.
    const sorted = new pg.Pool({
      connectionString: databaseUrl,
      options: '-c enable_indexscan=off -c enable_bitmapscan=off',
    })
    try {
      const repository = new RealtimeOutboxRepository(sorted)
      const first = await repository.claimUndelivered(1)
      try {
        const other = await repository.claimUndelivered(1)
        try {
          expect(other.rows.map(d => d.userId)).toEqual([here])
        } finally { await other.rollback() }
      } finally { await first.rollback() }
    } finally { await sorted.end() }
  })

  test('cooldown skips only ordinary receipts and expires without an online hint', async () => {
    await seedReceipts(3)
    await pool.query(`UPDATE realtime_outbox SET payload = payload || '{"operation":"mcp_elicitation_response"}'
      WHERE request_id='r3'`)
    const ids: string[] = []
    let available = false
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      batchSize: 1,
      deliver: d => {
        ids.push(d.requestId!)
        return available || d.payload.operation === 'mcp_elicitation_response' || d.audience === 'session'
      },
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await consumer.runOnce()
      await consumer.runOnce()
      await consumer.runOnce()
      expect(ids).toEqual(['r1', 'r3', 'r4'])
      available = true
      vi.advanceTimersByTime(30_000)
      await consumer.runOnce()
      expect(ids).toEqual(['r1', 'r3', 'r4', 'r1'])
    } finally { vi.useRealTimers() }
  })

  test('a text backlog does not require looking up every inbox row for one batch', async () => {
    await pool.query(`WITH inputs AS (
      INSERT INTO event_inbox (daemon_id, daemon_generation, seq, dedup_key, session_id,
        event_type, priority_class, payload, status, completed_at)
      SELECT 'd', 1, i, 'text-'||i, 'chat', 'agent_text', 1, '{}', 2, NOW()
      FROM generate_series(1, 10000) i RETURNING inbox_id, dedup_key
    ) INSERT INTO realtime_outbox (inbox_id, delivery_key, session_id, event_type, audience, payload)
      SELECT inbox_id, dedup_key, 'chat', 'agent_text', 'session', '{}' FROM inputs`)
    await pool.query('ANALYZE event_inbox; ANALYZE realtime_outbox; ANALYZE deleted_sessions')
    const client = await pool.connect()
    let blocks = 0
    // Profile the actual parameterized claim inside its transaction. Include
    // both hot and cold buffers, without requiring a specific plan or CPU.
    const measured = new RealtimeOutboxRepository({
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (params) {
            const result = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, params)
            const plan = result.rows[0]['QUERY PLAN'][0].Plan
            blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
          }
          return client.query(sql, params)
        },
        release: () => client.release(),
      }),
    } as unknown as pg.Pool)
    const claim = await measured.claimUndelivered(100)
    try {
      expect(claim.rows).toHaveLength(100)
      expect(blocks).toBeGreaterThan(0)
      expect(blocks).toBeLessThan(4_000)
    } finally { await claim.rollback() }
  })

  test('deleted inbox and outbox sessions neither deliver nor block the next receipt', async () => {
    await seedReceipts(3)
    await pool.query(`INSERT INTO deleted_sessions(session_id) VALUES ('outbox-tombstone')`)
    try {
      await pool.query(`UPDATE event_inbox SET session_id='outbox-tombstone' WHERE seq=1`)
      await pool.query(`UPDATE realtime_outbox SET session_id='outbox-tombstone' WHERE request_id='r2'`)
      const claim = await new RealtimeOutboxRepository(pool).claimUndelivered(100)
      try {
        expect(claim.rows.map(d => d.requestId)).toEqual(['r3', 'r4'])
      } finally { await claim.rollback() }
    } finally {
      await pool.query(`DELETE FROM deleted_sessions WHERE session_id='outbox-tombstone'`)
    }
  })

  test('commits inbox completion and distinct deliveries atomically without synthetic event ids', async () => {
    const inbox = await pool.query<{ inbox_id: string }>(
      `INSERT INTO event_inbox
         (daemon_id, daemon_generation, seq, dedup_key, session_id, event_type, priority_class, payload, status, attempts, claimed_at, claimed_by)
       VALUES ('daemon-1', 1, 1, 'outbox-1', 'session-1', 'interaction_result', 0, '{}'::jsonb, 1, 1, NOW(), 'worker-1')
       RETURNING inbox_id`,
    )
    const inboxId = Number(inbox.rows[0].inbox_id)
    const writer = new RealtimeOutboxWriter(pool)
    const delivery = {
      inboxId,
      daemonId: 'daemon-1',
      eventId: null,
      userId: null,
      audience: 'interaction-origin' as const,
      sessionId: 'session-1',
      requestId: 'request-1',
      ordinal: 0,
      deliveryKey: `inbox:${inboxId}:interaction-origin:request-1:0`,
      type: 'interaction_result',
      payload: { type: 'interaction_result', session_id: 'session-1', request_id: 'request-1' },
    }

    await writer.complete(inboxId, null, [delivery, delivery], 'worker-1', 1)

    const state = await pool.query(
      `SELECT i.status, i.materialized_event_id, COUNT(o.outbox_id)::int AS deliveries,
              MIN(o.event_id) AS event_id, MIN(o.delivery_key) AS delivery_key
       FROM event_inbox i LEFT JOIN realtime_outbox o USING (inbox_id)
       WHERE i.inbox_id = $1 GROUP BY i.inbox_id`,
      [inboxId],
    )
    expect(state.rows[0]).toMatchObject({
      status: 2,
      materialized_event_id: null,
      deliveries: 1,
      event_id: null,
      delivery_key: `inbox:${inboxId}:interaction-origin:request-1:0`,
    })
  })

  test('crash-after-send rollback leaves the delivery available for catch-up polling', async () => {
    const inbox = await pool.query<{ inbox_id: string }>(
      `INSERT INTO event_inbox
         (daemon_id, daemon_generation, seq, dedup_key, session_id, event_type, priority_class, payload, status, completed_at)
       VALUES ('daemon-1', 1, 1, 'outbox-2', 'session-1', 'agent_text', 0, '{}'::jsonb, 2, NOW())
       RETURNING inbox_id`,
    )
    const inboxId = Number(inbox.rows[0].inbox_id)
    await pool.query(
      `INSERT INTO realtime_outbox
         (inbox_id, delivery_key, event_id, user_id, session_id, event_type, audience, request_id, payload)
       VALUES ($1, 'event:41:session:-:0', NULL, NULL, 'session-1', 'agent_text', 'session', NULL,
               '{"type":"agent_text","session_id":"session-1","text":"hello"}'::jsonb)`,
      [inboxId],
    )
    const sent: string[] = []
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      deliver: (delivery) => {
        sent.push(delivery.deliveryKey)
        if (sent.length === 1) throw new Error('crash')
      },
    })

    await expect(consumer.runOnce()).rejects.toThrow('crash')
    await consumer.runOnce()

    expect(sent).toEqual(['event:41:session:-:0', 'event:41:session:-:0'])
    const delivered = await pool.query(`SELECT delivered_at IS NOT NULL AS delivered FROM realtime_outbox`)
    expect(delivered.rows).toEqual([{ delivered: true }])
  })

  test('a restarted Router delivers interaction feedback only to the durable owner', async () => {
    const user = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('outbox-owner-restart@example.test', '')
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
       RETURNING id`,
    )
    const userId = user.rows[0].id
    const inbox = await pool.query<{ inbox_id: string }>(
      `INSERT INTO event_inbox
         (user_id, daemon_id, daemon_generation, seq, dedup_key, session_id, event_type,
          priority_class, payload, status, completed_at)
       VALUES ($1, 'daemon-1', 1, 1, 'interaction-restart', 'session-1',
               'interaction_result', 0, '{}'::jsonb, 2, NOW())
       RETURNING inbox_id`,
      [userId],
    )
    await pool.query(
      `INSERT INTO realtime_outbox
         (inbox_id, delivery_key, event_id, user_id, session_id, event_type,
          audience, request_id, payload)
       VALUES ($1, 'inbox:restart:interaction-origin:request-1:0', NULL, $2,
               'session-1', 'interaction_result', 'interaction-origin', 'request-1',
               '{"type":"interaction_result","session_id":"session-1",
                 "request_id":"request-1","operation":"approval_response"}')`,
      [Number(inbox.rows[0].inbox_id), userId],
    )
    // This fresh Router has no process-local origin map, exactly as after a
    // crash/restart. The durable user id is the recovery/isolation authority.
    const restarted = new Router(pool)
    const owner = ws()
    const otherOwner = ws()
    restarted.registerClient(owner, userId)
    restarted.registerClient(otherOwner, userId + 1)
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      deliver: (delivery) => restarted.deliverDurableMaterializedEvent(delivery),
    })

    await consumer.runOnce()

    expect(owner._sent).toHaveLength(1)
    expect(otherOwner._sent).toHaveLength(0)
    const state = await pool.query(`SELECT delivered_at IS NOT NULL AS delivered FROM realtime_outbox`)
    expect(state.rows).toEqual([{ delivered: true }])
    restarted.stop()
  })

  test('a restarted Router leaves interaction feedback pending until its owner reconnects', async () => {
    const user = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('outbox-owner-disconnected@example.test', '')
       ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
       RETURNING id`,
    )
    const userId = user.rows[0].id
    const inbox = await pool.query<{ inbox_id: string }>(
      `INSERT INTO event_inbox
         (user_id, daemon_id, daemon_generation, seq, dedup_key, session_id, event_type,
          priority_class, payload, status, completed_at)
       VALUES ($1, 'daemon-1', 1, 1, 'interaction-disconnected', 'session-1',
               'interaction_result', 0, '{}'::jsonb, 2, NOW())
       RETURNING inbox_id`,
      [userId],
    )
    await pool.query(
      `INSERT INTO realtime_outbox
         (inbox_id, delivery_key, event_id, user_id, session_id, event_type,
          audience, request_id, payload)
       VALUES ($1, 'inbox:disconnected:interaction-origin:request-1:0', NULL, $2,
               'session-1', 'interaction_result', 'interaction-origin', 'request-1',
               '{"type":"interaction_result","operation":"approval_response"}')`,
      [Number(inbox.rows[0].inbox_id), userId],
    )
    const restarted = new Router(pool)
    restarted.registerClient(ws(), userId + 1)
    const consumer = new RealtimeOutboxConsumer({
      repository: new RealtimeOutboxRepository(pool),
      deliver: (delivery) => restarted.deliverDurableMaterializedEvent(delivery),
    })

    await consumer.runOnce()

    const state = await pool.query(`SELECT delivered_at IS NULL AS pending FROM realtime_outbox`)
    expect(state.rows).toEqual([{ pending: true }])
    restarted.stop()
  })
})

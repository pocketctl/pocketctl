import pg from 'pg';
import { workerBatchSize, workerLiveHandoffs } from '../metrics.js'
import { INBOX_MAX_ATTEMPTS } from '../ingress/types.js'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { initDB } from '../db.js';
import { InboxRepository } from '../ingress/inbox-repository.js';
import { createInboxWorker } from '../inbox-worker.js';
import { EventMaterializer } from '../materialization/event-materializer.js';
import { RealtimeOutboxWriter } from '../materialization/realtime-outbox.js';
import { createPostgresExtensionJournalSink } from '../extensions/journal.js';
import { assertDurableIngressTestDatabase, resetDurableIngressTestDatabase } from './durable-ingress-test-db.js';
const url = process.env.TEST_DATABASE_URL;
const suite = url && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip;
suite('contiguous worker batching', () => {
  let pool: pg.Pool;
  let userId: number;
  let queryCount = 0;
  let countQueries = false;
  let measured: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 8 });
    await assertDurableIngressTestDatabase(pool, url!);
    await initDB(pool);
    measured = new Proxy(pool, { get(target, key) {
        if (key === 'query')
          return (...args: any[]) => { if (countQueries)
            queryCount++; return (target.query as any)(...args); };
        if (key === 'connect')
          return async () => {
            const client = await target.connect();
            return new Proxy(client, { get(c, k) {
                if (k === 'query')
                  return (...args: any[]) => { if (countQueries)
                    queryCount++; return (c.query as any)(...args); };
                const value = Reflect.get(c, k);
                return typeof value === 'function' ? value.bind(c) : value;
              } });
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
  }, 30000);
  afterAll(async () => { await pool?.end(); });
  beforeEach(async () => {
    countQueries = false;
    await resetDurableIngressTestDatabase(pool, url!);
    userId = (await pool.query(`INSERT INTO users(email,password_hash) VALUES('replay-batch@example.test','') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO daemons(daemon_id,user_id) VALUES('replay-batch',$1)`, [userId]);
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd) VALUES('replay-session','replay-batch',$1,'codex','idle','/synthetic')`, [userId]);
  });
  async function seed(count: number, mutate?: (i: number, payload: Record<string, unknown>) => void) {
    const repository = new InboxRepository(measured);
    await repository.persistBatch(Array.from({ length: count }, (_, i) => {
      const payload: Record<string, unknown> = { type: 'tool_result', session_id: 'replay-session', event_id: `history:${i}`, seq: i + 1, resync: true, output: `synthetic ${i}` };
      mutate?.(i, payload);
      return { userId, daemonId: 'replay-batch', registrationId: 'fixture', daemonGeneration: 1, seq: i + 1, dedupKey: `history:${i}`, sessionId: String(payload.session_id), eventType: String(payload.type), priority: 'replay' as const, payload, materializationContext: { agentType: '', cwd: '', hostname: 'isolated', reservationId: null }, receivedAt: new Date() };
    }));
    return repository;
  }
  function worker(repository: InboxRepository, materializer = new EventMaterializer({ pool: measured, extensionJournalSink: createPostgresExtensionJournalSink() })) {
    return createInboxWorker({ repository, materializer, outboxWriter: new RealtimeOutboxWriter(measured), workerId: 'batch-worker', shardCount: 1, shardIndex: 0, maxDrainPasses: 300 });
  }
  async function liveFixture(count: number) {
    const repository = new InboxRepository(pool)
    const teamEventProjector = vi.fn(async () => {})
    const materializer = new EventMaterializer({ pool, teamEventProjector,
      extensionJournalSink: createPostgresExtensionJournalSink() })
    const outbox = new RealtimeOutboxWriter(pool)
    const projected = vi.spyOn(materializer, 'materialize')
    const acquired = vi.spyOn(repository, 'claimBatch')
    const preview = vi.spyOn(repository, 'readLiveFollowers')
    const handoff = vi.spyOn(repository, 'claimLiveSuccessor')
    const historical = vi.spyOn(materializer, 'materializeReplayBatch')
    const worker = createInboxWorker({ repository, materializer, outboxWriter: outbox, workerId: 'live-worker',
      shardCount: 1, shardIndex: 0, maxDrainPasses: 1 })
    const ack = await repository.persistBatch(Array.from({ length: count }, (_, index) => {
      const seq = index + 1
      const payload = { type: 'agent_text', session_id: 'replay-session', seq, event_id: 'live:' + seq,
        previous_event_id: 'live:' + index, text: '猫', streaming: true, chunk_seq: index,
        byte_offset: index * 3, turn_id: 'turn', stream_id: 'stream', revision: seq,
        memory_source: { version: 1, producer: 'codex', session_id: 'replay-session', turn_id: 'turn',
          event_id: 'live:' + seq, sequence: String(seq), invocation_id: 'turn', source_role: 'assistant',
          skill_state: 'unknown', lineage_complete: false, derived_from_event_ids: [],
          source_path: 'readonly_observation', source_gap_reason: 'native_metadata_unavailable' } }
      return { userId, daemonId: 'replay-batch', registrationId: 'fixture', daemonGeneration: 1,
        seq, dedupKey: 'live:' + seq, sessionId: payload.session_id, eventType: payload.type,
        priority: 'live' as const, payload, materializationContext: { agentType: '', cwd: '', hostname: 'test', reservationId: null },
        receivedAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000) }
    }))
    expect([...ack.values()][0].ackSeq).toBe(count)
    return { repository, materializer, outbox, projected, acquired, historical, worker, teamEventProjector, preview, handoff }
  }
  test('a normal first chunk and eight live continuations each retain their event, journal and outbox identity', async () => {
    const f = await liveFixture(10)
    await pool.query("UPDATE sessions SET activity_epoch=0,activity_verified=false,last_activity_at=NULL WHERE session_id='replay-session'")
    await f.worker.runOnce()
    expect(f.projected).toHaveBeenCalledTimes(1)
    await f.worker.runOnce()
    expect(f.projected).toHaveBeenCalledTimes(9)
    await f.worker.runOnce()
    expect(f.acquired).toHaveBeenCalledTimes(3)
    expect(f.preview).toHaveBeenCalledTimes(2)
    expect(f.handoff).toHaveBeenCalledTimes(7)
    expect(f.historical).not.toHaveBeenCalled()
    expect(f.teamEventProjector).toHaveBeenCalledTimes(10)
    const rows = (await pool.query(`SELECT i.seq, i.attempts, i.status, e.event_hash, e.user_id, e.effect_status,
        e.payload->>'event_id' AS stable_id, e.payload->'memory_source' AS source, o.delivery_key, o.event_id, e.id
      FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id
      JOIN realtime_outbox o USING(inbox_id) ORDER BY o.outbox_id`)).rows
    expect(rows).toHaveLength(10)
    rows.forEach((row, i) => {
      expect(row).toMatchObject({ attempts: 1, status: 2, stable_id: 'live:' + (i + 1),
        user_id: userId, effect_status: 'completed', event_id: row.id })
      expect(row.source).toMatchObject({ event_id: row.stable_id, sequence: String(i + 1) })
      expect(row.event_hash).toBeTruthy()
      expect(row.delivery_key).toBeTruthy()
    })
    expect(new Set(rows.map(row => row.event_hash)).size).toBe(10)
    const activity = (await pool.query("SELECT activity_epoch::int,last_activity_at FROM sessions WHERE session_id='replay-session'")).rows[0]
    expect(activity).toEqual({ activity_epoch: 10, last_activity_at: new Date(Date.UTC(2026, 0, 1) + 10000) })
    expect(Number((await pool.query('SELECT count(*) FROM extension_source_outbox')).rows[0].count)).toBe(10)
  })
  test('keeps distinct managed-dispatch source and transport IDs and sequences on a handoff', async () => {
    const f = await liveFixture(3)
    await pool.query(`UPDATE event_inbox SET payload=jsonb_set(payload,'{memory_source}',
      ((payload->'memory_source') - 'source_gap_reason') ||
      jsonb_build_object('source_path','managed_dispatch','accepted_input_event_id','input:root',
        'invocation_id','output:root','parent_invocation_id','input:root','skill_state','non_skill',
        'lineage_complete',true,'derived_from_event_ids',jsonb_build_array('input:root'),
        'event_id','native:'||lpad(to_hex(seq),64,'0'),'sequence','1'))`)
    const hits = (await workerLiveHandoffs.get()).values[0].value
    const histogram = vi.spyOn(workerBatchSize, 'observe')
    try {
      await f.worker.runOnce()
      await f.worker.runOnce()
      expect(histogram.mock.calls).toEqual([[1], [1]])
    } finally { histogram.mockRestore() }
    expect((await workerLiveHandoffs.get()).values[0].value - hits).toBe(1)
    const rows = (await pool.query("SELECT payload->>'event_id' AS transport,payload->'memory_source' AS source FROM events ORDER BY id")).rows
    expect(rows).toHaveLength(3)
    rows.forEach((r, index) => expect(r).toMatchObject({ transport: 'live:' + (index + 1),
      source: { event_id: 'native:' + (index + 1).toString(16).padStart(64,'0'), sequence: '1',
        accepted_input_event_id: 'input:root', lineage_complete: true, derived_from_event_ids: ['input:root'] } }))
  })

  test.each(['preview', 'claim'] as const)('an optional %s SQL failure on the final attempt preserves predecessor delivery', async stage => {
    const f = await liveFixture(4)
    await f.worker.runOnce()
    await pool.query('UPDATE event_inbox SET attempts=$1 WHERE seq=2', [INBOX_MAX_ATTEMPTS - 1])
    const fault = async (client: pg.PoolClient): Promise<never> => {
      await client.query('SELECT 1/0')
      throw Error('fault injection expected SQL error')
    }
    if (stage === 'preview') f.preview.mockImplementationOnce(fault)
    else f.handoff.mockImplementationOnce(async (client, candidate, owner) => {
      await InboxRepository.prototype.claimLiveSuccessor.call(f.repository, client, candidate, owner)
      return fault(client)
    })
    const hits = (await workerLiveHandoffs.get()).values[0].value
    await f.worker.runOnce()
    expect((await workerLiveHandoffs.get()).values[0].value).toBe(hits)
    expect(f.teamEventProjector).toHaveBeenCalledTimes(2)
    expect(f.projected).toHaveBeenCalledTimes(2)
    expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r => [r.status,r.attempts]))
      .toEqual([[2,1],[2,INBOX_MAX_ATTEMPTS],[0,0],[0,0]])
    expect((await pool.query('SELECT seq FROM event_inbox JOIN realtime_outbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r => Number(r.seq))).toEqual([1,2])
  })

  test('an unacknowledged COMMIT leaves the committed successor fenced until lease recovery', async () => {
    const f = await liveFixture(4)
    await f.worker.runOnce()
    const connect = vi.fn(async () => {
      const client = await pool.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, values?: unknown[]) => {
          const result = await target.query(sql, values)
          if (sql === 'COMMIT') throw Object.assign(Error('lost commit reply'), { code: '08006' })
          return result
        }
        return key === 'release' ? target.release.bind(target) : Reflect.get(target, key)
      } })
    })
    const uncertain = new RealtimeOutboxWriter({ connect } as unknown as pg.Pool)
    const completion = vi.spyOn(f.outbox, 'complete').mockImplementationOnce(uncertain.complete.bind(uncertain))
    await f.worker.runOnce()
    expect(connect).toHaveBeenCalledTimes(1)
    expect(completion).toHaveBeenCalledTimes(1)
    expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r => [r.status,r.attempts]))
      .toEqual([[2,1],[2,1],[1,1],[0,0]])
    await f.worker.runOnce()
    expect(f.projected).toHaveBeenCalledTimes(2)
    await pool.query("UPDATE event_inbox SET claimed_at=now()-interval '1 hour' WHERE seq=3")
    await f.repository.resetStaleClaims()
    await f.worker.runOnce()
    expect((await pool.query('SELECT seq FROM event_inbox JOIN realtime_outbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r => Number(r.seq))).toEqual([1,2,3,4])
  })

  test('a locked successor leaves its predecessor free to commit and preserves suffix order', async () => {
    const f = await liveFixture(5)
    await f.worker.runOnce()
    const locker = await pool.connect()
    let timer: ReturnType<typeof setTimeout> | undefined
    let run: Promise<unknown> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT inbox_id FROM event_inbox WHERE seq=3 FOR UPDATE')
      run = f.worker.runOnce()
      await Promise.race([run, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('predecessor waiting on locked successor')), 2000)
      })])
      expect(f.handoff).toHaveBeenCalledTimes(1)
      expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r => [r.status,r.attempts]))
        .toEqual([[2,1],[2,1],[0,0],[0,0],[0,0]])
      expect((await pool.query('SELECT seq::int FROM event_inbox JOIN realtime_outbox USING(inbox_id) ORDER BY outbox_id')).rows)
        .toEqual([{seq:1},{seq:2}])
    } finally {
      clearTimeout(timer)
      await locker.query('ROLLBACK')
      locker.release()
      await run
    }
    await f.worker.runOnce()
    expect((await pool.query('SELECT seq::int FROM event_inbox JOIN realtime_outbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r => r.seq))
      .toEqual([1,2,3,4,5])
  })

  test.each(['tool_result', 'agent_text', 'context'] as const)('preview excludes a large %s and its suffix before transfer', async kind => {
    const f = await liveFixture(5)
    if (kind === 'context') {
      await pool.query("UPDATE event_inbox SET materialization_context=jsonb_set(materialization_context,'{cwd}',to_jsonb(repeat('x',131072))) WHERE seq=3")
    } else {
      await pool.query(`UPDATE event_inbox SET event_type=$1::text, payload=payload || jsonb_build_object(
        'type',$1::text,'text',repeat('x',131072)) WHERE seq=3`, [kind])
    }
    const sizes = (await pool.query(`SELECT pg_column_size(${kind === 'context' ? 'materialization_context' : 'payload'}) AS stored,
      octet_length(${kind === 'context' ? 'materialization_context' : 'payload'}::text) AS logical FROM event_inbox WHERE seq=3`)).rows[0]
    expect(sizes.stored).toBeLessThan(8192)
    expect(sizes.logical).toBeGreaterThan(131072)
    await f.worker.runOnce()
    let returnedRows: unknown[] | undefined
    f.preview.mockImplementationOnce(async (client, row, limit) => {
      const observed = new Proxy(client, { get(target, key) {
        if (key === 'query') return async (sql: string, values: unknown[]) => {
          const result = await target.query(sql, values)
          returnedRows = result.rows
          return result
        }
        return Reflect.get(target, key)
      } })
      return InboxRepository.prototype.readLiveFollowers.call(f.repository, observed, row, limit)
    })
    await f.worker.runOnce()
    expect(returnedRows).toEqual([])
    expect(f.handoff).not.toHaveBeenCalled()
    for (let i=0; i<3; i++) await f.worker.runOnce()
    expect((await pool.query('SELECT seq::int FROM event_inbox JOIN realtime_outbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r => r.seq))
      .toEqual([1,2,3,4,5])
  })

  test('a delayed stream head blocks the preview even while later children are ready', async () => {
    const f = await liveFixture(5)
    await pool.query("UPDATE event_inbox SET available_at=now()+interval '1 hour' WHERE seq=3")
    await f.worker.runOnce()
    await f.worker.runOnce()
    expect(f.projected).toHaveBeenCalledTimes(2)
    expect(f.handoff).not.toHaveBeenCalled()
    expect((await pool.query('SELECT attempts FROM event_inbox ORDER BY seq')).rows.map(r => r.attempts))
      .toEqual([1,1,0,0,0])
  })
  test('a retryable middle failure leaves all later attempts untouched', async () => {
    const f = await liveFixture(6)
    const normal = EventMaterializer.prototype.materialize.bind(f.materializer)
    f.projected.mockImplementation((input, ...args) => {
      if (input.payload.seq === 4) throw Error('synthetic materialization failure')
      return normal(input, ...args)
    })
    await f.worker.runOnce()
    await f.worker.runOnce()
    const state = () => pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq').then(r => r.rows.map(x => [x.status,x.attempts]))
    expect(await state()).toEqual([[2,1],[2,1],[2,1],[0,1],[0,0],[0,0]])
    await f.worker.runOnce()
    expect(f.projected).toHaveBeenCalledTimes(4)
    f.projected.mockImplementation(normal)
    await pool.query('UPDATE event_inbox SET available_at=now() WHERE seq=4')
    await f.worker.runOnce()
    expect(await state()).toEqual([[2,1],[2,1],[2,1],[2,2],[2,1],[2,1]])
  })
  test('a lost completion fence prevents successor claims and outbox delivery', async () => {
    const f = await liveFixture(4)
    await f.worker.runOnce()
    const complete = f.outbox.complete.bind(f.outbox)
    vi.spyOn(f.outbox, 'complete').mockImplementation(async (...args) => {
      await pool.query("UPDATE event_inbox SET claimed_by='new-owner',attempts=attempts+1 WHERE inbox_id=$1", [args[0]])
      return complete(...args)
    })
    await f.worker.runOnce()
    expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r => [r.status,r.attempts]))
      .toEqual([[2,1],[1,2],[0,0],[0,0]])
    expect(Number((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count)).toBe(1)
  })

  test('persists 128 history facts, journal and ordered outbox without per-row transaction overhead', async () => {
    const repository = await seed(128);
    queryCount = 0;
    countQueries = true;
    await worker(repository).runOnce();
    countQueries = false;
    const rows = (await pool.query(`SELECT i.seq,i.status,e.payload->>'output' AS output,e.effect_status,o.outbox_id FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id JOIN realtime_outbox o USING(inbox_id) ORDER BY i.seq`)).rows;
    expect(rows).toHaveLength(128);
    expect(rows.every((r, i) => Number(r.seq) === i + 1 && r.status === 2 && r.effect_status === 'completed' && r.output === `synthetic ${i}`)).toBe(true);
    expect(rows.map(r => Number(r.outbox_id))).toEqual([...rows.map(r => Number(r.outbox_id))].sort((a, b) => a - b));
    expect(Number((await pool.query('SELECT count(*) FROM extension_source_outbox')).rows[0].count)).toBe(128);
    expect(queryCount).toBeLessThan(220);
  });
  test('does not bypass an intervening live event or usage effect', async () => {
    const repository = await seed(80, (i, payload) => {
      if (i === 20) {
        payload.resync = false;
        payload.type = 'agent_text';
        payload.text = 'live boundary';
      }
      if (i === 40) {
        payload.type = 'agent_text';
        payload.usage = { input_tokens: 10, output_tokens: 5 };
      }
    });
    await worker(repository).runOnce();
    const rows = (await pool.query(`SELECT i.seq,i.status,e.payload->>'type' AS type FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id ORDER BY e.id`)).rows;
    expect(rows.map(r => Number(r.seq))).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
    expect(rows.every(r => r.status === 2)).toBe(true);
    expect(rows[20].type).toBe('agent_text');
    expect(rows[40].type).toBe('agent_text');
    expect(Number((await pool.query(`SELECT tok_input FROM sessions WHERE session_id='replay-session'`)).rows[0].tok_input)).toBe(10);
  });
  test('a journal failure rolls the prefix back and ordinary retries lose no facts', async () => {
    const repository = await seed(64);
    const actual = createPostgresExtensionJournalSink();
    let calls = 0;
    const materializer = new EventMaterializer({ pool: measured, extensionJournalSink: { async appendCanonicalEvent(client, input) {
          if (++calls === 3)
            throw new Error('synthetic journal fault');
          return actual.appendCanonicalEvent(client, input);
        } } });
    await worker(repository, materializer).runOnce();
    for (const table of ['events', 'event_inbox', 'realtime_outbox', 'extension_source_outbox']) {
      expect(Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(64);
    }
    expect(Number((await pool.query('SELECT count(*) FROM event_inbox WHERE status<>2')).rows[0].count)).toBe(0);
  });
  test('outbox failure rolls back canonical writes and retries one delivery for every receipt', async () => {
    const repository = await seed(64);
    const outbox = new RealtimeOutboxWriter(measured);
    const completeReplayBatch = outbox.completeReplayBatch.bind(outbox);
    let fail = true;
    outbox.completeReplayBatch = async (...args) => { if (fail) {
      fail = false;
      throw new Error('synthetic failure before atomic completion');
    } return completeReplayBatch(...args); };
    await createInboxWorker({ repository, materializer: new EventMaterializer({ pool: measured }), outboxWriter: outbox, workerId: 'crash-worker', shardCount: 1, shardIndex: 0, maxDrainPasses: 100 }).runOnce();
    expect(Number((await pool.query('SELECT count(*) FROM events')).rows[0].count)).toBe(64);
    expect(Number((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count)).toBe(64);
    expect(Number((await pool.query('SELECT count(*) FROM event_inbox WHERE status<>2')).rows[0].count)).toBe(0);
  });
  test('old pending effect ledgers fall back instead of being marked completed by the shortcut', async () => {
    const repository = await seed(64);
    await pool.query(`INSERT INTO events(session_id,event_type,payload,event_hash,user_id,effect_status,effect_step)
   SELECT 'replay-session','tool_result',payload,substring(md5('replay-session:tool_result:event:history:0'),1,16),$1,'pending',2 FROM event_inbox WHERE seq=1`, [userId]);
    let ordinary = 0;
    const materializer = new EventMaterializer({ pool: measured });
    const materialize = materializer.materialize.bind(materializer);
    materializer.materialize = async (...args) => { ordinary++; return materialize(...args); };
    await worker(repository, materializer).runOnce();
    expect(ordinary).toBeGreaterThan(0);
    expect(Number((await pool.query(`SELECT effect_step FROM events WHERE event_hash=substring(md5('replay-session:tool_result:event:history:0'),1,16)`)).rows[0].effect_step)).toBe(2);
    expect(Number((await pool.query('SELECT count(*) FROM event_inbox WHERE status<>2')).rows[0].count)).toBe(0);
  });
  test('foreign ownership produces no canonical event, journal or delivery', async () => {
    const repository = await seed(16);
    const other = (await pool.query(`INSERT INTO users(email,password_hash) VALUES('other@example.test','') RETURNING id`)).rows[0].id;
    await pool.query(`UPDATE sessions SET user_id=$1 WHERE session_id='replay-session'`, [other]);
    await worker(repository).runOnce();
    for (const table of ['events', 'realtime_outbox', 'extension_source_outbox']) {
      expect(Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(0);
    }
    expect(Number((await pool.query(`SELECT count(*) FROM event_inbox WHERE status=3 AND last_error='session_ownership_violation'`)).rows[0].count)).toBe(16);
  });
  test('session boundaries keep global daemon ordering intact', async () => {
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd) VALUES('other-session','replay-batch',$1,'codex','idle','/synthetic')`, [userId]);
    const repository = await seed(64, (i, payload) => { if (i === 16)
      payload.session_id = 'other-session'; });
    await worker(repository).runOnce();
    expect((await pool.query(`SELECT i.seq FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id ORDER BY e.id`)).rows.map(r => Number(r.seq))).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  });
  test('repeated fallback does not spend pending followers retry budgets', async () => {
    const repository = await seed(64);
    await pool.query(`INSERT INTO events(session_id,event_type,payload,event_hash,user_id,effect_status,effect_step)
      SELECT 'replay-session','tool_result',payload,substring(md5('replay-session:tool_result:event:history:31'),1,16),$1,'pending',2 FROM event_inbox WHERE seq=32`, [userId]);
    const materializer = new EventMaterializer({ pool: measured });
    const ordinary = materializer.materialize.bind(materializer);
    let fail = true;
    materializer.materialize = async (...args) => {
      if (args[0].payload.seq === 13 && fail) {
        fail = false;
        throw new Error('first real processing transient failure');
      }
      return ordinary(...args);
    };
    await worker(repository, materializer).runOnce();
    const pending = (await pool.query('SELECT status,attempts FROM event_inbox WHERE seq=13')).rows[0];
    expect(pending).toEqual({ status: 0, attempts: 1 });
    expect((await pool.query('SELECT attempts FROM event_inbox WHERE seq=14')).rows[0].attempts).toBe(0);
    await pool.query('UPDATE event_inbox SET available_at=NOW() WHERE status=0');
    await worker(repository, materializer).runOnce();
    expect(Number((await pool.query('SELECT count(*) FROM event_inbox WHERE status<>2')).rows[0].count)).toBe(0);
    expect(Number((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count)).toBe(64);
  });
  test('batch journals honor the same app review demo exclusion', async () => {
    await pool.query(`WITH removed AS (DELETE FROM sessions WHERE session_id='replay-session' RETURNING daemon_id,user_id,agent_type,status,cwd)
      INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd)
      SELECT 'app-review-demo-history',daemon_id,user_id,agent_type,status,cwd FROM removed`);
    const repository = await seed(64, (_, payload) => { payload.session_id = 'app-review-demo-history'; });
    await worker(repository).runOnce();
    expect(Number((await pool.query('SELECT count(*) FROM events')).rows[0].count)).toBe(64);
    expect(Number((await pool.query('SELECT count(*) FROM extension_source_outbox')).rows[0].count)).toBe(0);
  });
  test.each(['stale_head', 'delayed_follower'])('%s aborts without speculative claims or partial canonical writes', async (fault) => {
    const repository = await seed(8);
    const [head] = await repository.claimBatch({ workerId: 'fence-worker', limit: 32, shardCount: 1, shardIndex: 0 });
    const tail = await repository.readReplayPrefix(head);
    if (fault === 'stale_head') {
      await pool.query(`UPDATE event_inbox SET attempts=attempts+1,claimed_by='new-worker' WHERE inbox_id=$1`, [head.inboxId]);
    } else {
      await pool.query(`UPDATE event_inbox SET available_at=NOW()+INTERVAL '1 hour' WHERE inbox_id=$1`, [tail[0].inboxId]);
    }
    const prefix = [head, ...tail];
    const materializer = new EventMaterializer({ pool: measured });
    let completed = false;
    await expect(materializer.materializeReplayBatch(prefix.map(row => ({
      ...row, context: row.materializationContext,
    })), async () => {}, {
      workerId: 'fence-worker', fences: prefix,
      complete: async () => { completed = true; },
    })).rejects.toHaveProperty('name', 'LostClaimError');
    expect(completed).toBe(false);
    expect(Number((await pool.query('SELECT count(*) FROM events')).rows[0].count)).toBe(0);
    expect(Number((await pool.query('SELECT sum(attempts) FROM event_inbox WHERE status=0')).rows[0].sum)).toBe(0);
  });
  test('duplicate immutable IDs retain one canonical identity and one delivery per receipt', async () => {
    const repository = await seed(64, (_, payload) => { payload.event_id = 'same-immutable-event'; payload.output = 'same canonical body'; });
    await worker(repository).runOnce();
    expect(Number((await pool.query('SELECT count(*) FROM events')).rows[0].count)).toBe(1);
    expect(Number((await pool.query('SELECT count(*) FROM extension_source_outbox')).rows[0].count)).toBe(1);
    expect(Number((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count)).toBe(64);
    expect(Number((await pool.query('SELECT count(*) FROM event_inbox WHERE status<>2')).rows[0].count)).toBe(0);
  });
  test('a deleted session cannot be recreated by a read prefix', async () => {
    const repository = await seed(8);
    const [head] = await repository.claimBatch({ workerId: 'delete-worker', limit: 32, shardCount: 1, shardIndex: 0 });
    const prefix = [head, ...await repository.readReplayPrefix(head)];
    await pool.query(`INSERT INTO deleted_sessions(session_id) VALUES('replay-session')`);
    const materializer = new EventMaterializer({ pool: measured });
    await expect(materializer.materializeReplayBatch(prefix.map(row => ({ ...row, context: row.materializationContext })), async () => {}, {
      workerId: 'delete-worker', fences: prefix,
      complete: async () => { throw new Error('must not complete deleted content'); },
    })).rejects.toHaveProperty('name', 'DeletedDaemonSessionError');
    for (const table of ['events', 'extension_source_outbox', 'realtime_outbox']) {
      expect(Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count)).toBe(0);
    }
  });
  test('large histories stay within the byte cap and preserve every sequence', async () => {
    const repository = await seed(64, (_, payload) => { payload.output = 'x'.repeat(64 * 1024); });
    const materializer = new EventMaterializer({ pool: measured });
    const original = materializer.materializeReplayBatch.bind(materializer);
    const sizes: number[] = [];
    materializer.materializeReplayBatch = async (inputs, ...rest) => {
      const size = inputs.reduce((sum, input) => sum + Buffer.byteLength(JSON.stringify(input.payload)), 0);
      sizes.push(size);
      return original(inputs, ...rest);
    };
    await worker(repository, materializer).runOnce();
    expect(sizes.length).toBeGreaterThan(2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(512 * 1024);
    expect((await pool.query('SELECT i.seq FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id ORDER BY e.id')).rows.map(r => Number(r.seq))).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  });
});

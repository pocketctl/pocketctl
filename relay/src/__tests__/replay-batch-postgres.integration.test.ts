import { observedTool } from './fixtures/observed-tool.js'
import pg from 'pg';
import * as platformActivity from '../platform-statistics/facts.js'
import { ensurePlatformStatisticsSchema } from '../platform-statistics/schema.js'
import { createTeamEventProjector, fenceDaemonWithoutTeamOffers, fenceLiveTextTeamProjection } from '../team/event-projector.js'
import { TeamDispatchRepository } from '../team/dispatch-repository.js'
import { initTeamNativeCallHistory } from '../team/native-call-history-schema.js'
import { TeamDispatchService } from '../team/dispatch-service.js'
import { RELAY_EVENT_CAPTURE_FUNCTION, RELAY_SOURCE_CAPTURE_SQL } from '../shared-source/capture-contract.js'
import { RELAY_SOURCE_HEADER_SQL } from '../shared-source/header-contract.js'
import { liveBatchQueueSeconds } from '../worker-observability.js'
import { workerBatchSize, workerLiveHandoffs } from '../metrics.js'
import { INBOX_MAX_ATTEMPTS } from '../ingress/types.js'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { initDB, lockSessionMaterializationFence } from '../db.js';
import { InboxRepository } from '../ingress/inbox-repository.js';
import { createInboxWorker } from '../inbox-worker.js';
import { EventMaterializer } from '../materialization/event-materializer.js';
import { RealtimeOutboxConsumer, RealtimeOutboxRepository, RealtimeOutboxWriter } from '../materialization/realtime-outbox.js';
import { createPostgresExtensionJournalSink } from '../extensions/journal.js';
import { assertDurableIngressTestDatabase, resetDurableIngressTestDatabase } from './durable-ingress-test-db.js';
const url = process.env.TEST_DATABASE_URL;
const suite = url && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip;
suite('contiguous worker batching', () => {
  let pool: pg.Pool;
  let userId: number;
  let queryCount = 0;
  let countQueries = false;
  let commits = 0;
  let fetchedRows = 0;
  async function counted(queryable: Pick<pg.Pool, 'query'>, args: any[]) {
    const result = await (queryable.query as any)(...args)
    if (countQueries) {
      queryCount++
      if (args[0] === 'COMMIT') commits++
      fetchedRows += result.rows?.length ?? 0
    }
    return result
  }
  let measured: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 8 });
    await assertDurableIngressTestDatabase(pool, url!);
    await initDB(pool);
    measured = new Proxy(pool, { get(target, key) {
        if (key === 'query')
          return (...args: any[]) => counted(target, args);
        if (key === 'connect')
          return async () => {
            const client = await target.connect();
            return new Proxy(client, { get(c, k) {
                if (k === 'query')
                  return (...args: any[]) => counted(c, args);
                const value = Reflect.get(c, k);
                return typeof value === 'function' ? value.bind(c) : value;
              } });
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
  }, 30000);
  afterAll(async () => { await pool?.end(); });
  async function resetFixture() {
    countQueries = false;
    await resetDurableIngressTestDatabase(pool, url!);
    userId = (await pool.query(`INSERT INTO users(email,password_hash) VALUES('replay-batch@example.test','') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO daemons(daemon_id,user_id) VALUES('replay-batch',$1)`, [userId]);
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd) VALUES('replay-session','replay-batch',$1,'codex','idle','/synthetic')`, [userId]);
  }
  beforeEach(resetFixture);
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
  async function liveFixture(count: number, builtin = false, sharedHeaders = false,
    makeTool?: (seq: number) => ReturnType<typeof observedTool>) {
    const repository = new InboxRepository(measured)
    const teamEventProjector = vi.fn(builtin
      ? createTeamEventProjector(new TeamDispatchService(measured, { send: () => false }))
      : async () => {})
    const materializer = new EventMaterializer({ pool: measured, teamEventProjector,
      fenceLiveTextTeamProjection: builtin ? fenceLiveTextTeamProjection : undefined,
      extensionJournalSink: createPostgresExtensionJournalSink({sharedHeaders}) })
    const outbox = new RealtimeOutboxWriter(measured)
    const projected = vi.spyOn(materializer, 'materialize')
    const acquired = vi.spyOn(repository, 'claimBatch')
    const preview = vi.spyOn(repository, 'readLiveFollowers')
    const handoff = vi.spyOn(repository, 'claimLiveSuccessor')
    const historical = vi.spyOn(materializer, 'materializeReplayBatch')
    const worker = createInboxWorker({ repository, materializer, outboxWriter: outbox, workerId: 'live-worker',
      shardCount: 1, shardIndex: 0, maxDrainPasses: 1 })
    const ack = await repository.persistBatch(Array.from({ length: count }, (_, index) => {
      const seq = index + 1
      const payload = makeTool ? makeTool(seq) : { type: 'agent_text', session_id: 'replay-session', seq, event_id: 'live:' + seq,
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
  async function toolFixture(count: number) {
    await pool.query(`UPDATE sessions SET agent_type='codex-desktop',source='observer',control_mode='legacy_read_only',
      activity_epoch=0,activity_verified=false,last_activity_at=NULL WHERE session_id='replay-session'`)
    return liveFixture(count, true, true, observedTool)
  }

  test('Desktop tool bursts use one commit for eight observations with identical durable results', async () => {
    for (const sql of RELAY_SOURCE_HEADER_SQL.slice(1,-1)) await pool.query(sql)
    await installCaptureFixture()
    async function run(mode: 'on' | 'off') {
      vi.stubEnv('RELAY_LIVE_TEXT_BATCH', mode)
      await pool.query('TRUNCATE live_capture_test.memory_source_work')
      const f = await toolFixture(8)
      await seedTeamCall('unrelated-session', 'accepted')
      queryCount = commits = 0
      countQueries = true
      const started = performance.now()
      try {
        for (let i = 0; i < 8; i++) {
          await f.worker.runOnce()
          if (!(await pool.query('SELECT 1 FROM event_inbox WHERE status<>2 LIMIT 1')).rowCount) break
        }
      } finally { countQueries = false }
      const cost = { commits, sql:queryCount, ms:Math.round(performance.now() - started) }
      const rows = (await pool.query(`SELECT i.seq::int,i.status,i.attempts,r.seq::int receipt,
          e.id,e.event_type,e.payload,e.event_hash,e.effect_status,e.effect_step,e.source_sequence,
          e.source_classification,e.canonical_payload_hash,o.delivery_key,o.payload delivered,j.payload published
        FROM event_inbox i JOIN event_inbox_receipt r USING(inbox_id) JOIN events e ON e.id=i.materialized_event_id
        JOIN realtime_outbox o USING(inbox_id) JOIN extension_source_outbox j ON j.source_id='event:'||e.id
        ORDER BY o.outbox_id`)).rows
      expect(rows.map(r => r.payload)).toEqual(Array.from({length:8},(_,i) => observedTool(i+1)))
      expect(rows.every(r => r.receipt===r.seq && r.status===2 && r.attempts===1 && r.effect_status==='completed'
        && r.effect_step===1 && r.canonical_payload_hash && r.source_sequence)).toBe(true)
      const capture = (await pool.query(`SELECT revision::int,event_append_revision::int FROM live_capture_test.memory_source_work
        WHERE source_kind='relay_event' AND root_key=$1`,[userId + ':replay-session'])).rows
      expect(capture).toEqual([{revision:8,event_append_revision:8}])
      const session = (await pool.query('SELECT last_activity_at,last_business_activity_at,activity_verified,activity_epoch FROM sessions')).rows
      return { cost, rows, session }
    }
    try {
      const single = await run('off')
      await resetFixture()
      const batch = await run('on')
      console.info('Desktop tool observations', {single:single.cost, batch:batch.cost})
      expect(batch.rows).toEqual(single.rows)
      expect(batch.session).toEqual(single.session)
      expect(batch.cost.commits).toBe(1)
      expect(batch.cost.sql).toBeLessThan(single.cost.sql)
    } finally { vi.unstubAllEnvs() }
  })

  test.each(['managed','team','duplicate','usage','other child','delayed'])(
    'Desktop tool bursts stop at a %s boundary and preserve the untouched suffix', async boundary => {
      for (const sql of RELAY_SOURCE_HEADER_SQL.slice(1,-1)) await pool.query(sql)
      const f = await toolFixture(5)
      if (boundary==='managed') await pool.query("UPDATE sessions SET agent_type='codex',source='daemon',control_mode='managed'")
      if (boundary==='team') await seedTeamCall('replay-session', 'accepted')
      if (boundary==='duplicate') await pool.query("UPDATE event_inbox SET payload=jsonb_set((SELECT payload FROM event_inbox WHERE seq=1),'{seq}','3') WHERE seq=3")
      if (boundary==='usage') await pool.query(`UPDATE event_inbox SET payload=payload||'{"usage":{"input_tokens":10}}' WHERE seq=3`)
      if (boundary==='other child') await pool.query(`UPDATE event_inbox SET payload=payload||'{"agent_id":"sibling"}' WHERE seq=3`)
      if (boundary==='delayed') await pool.query("UPDATE event_inbox SET available_at=now()+interval '1 hour' WHERE seq=3")
      await f.worker.runOnce()
      const prefix = ['managed','team','duplicate'].includes(boundary) ? 1 : 2
      const rows = (await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows
      expect(rows).toEqual(Array.from({length:5},(_,i) => i < prefix ? {status:2,attempts:1} : {status:0,attempts:0}))
      expect((await pool.query('SELECT payload FROM events ORDER BY id')).rows.map(r => r.payload))
        .toEqual(Array.from({length:prefix},(_,i) => observedTool(i+1)))
      expect((await pool.query('SELECT count(*)::int n FROM realtime_outbox')).rows[0].n).toBe(prefix)
      if (boundary==='team') expect(f.teamEventProjector).toHaveBeenCalledTimes(1)
    })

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
  async function installCaptureFixture() {
    // Isolate the actual statement capture + dirty revision functions from
    // other suites. Only the work table columns used by the functions are needed.
    const { APPEND_DIRTY_FUNCTION } = await import(new URL('../../../memory/src/migrations/shared-db/work-contract.ts', import.meta.url).href)
    await pool.query(`DROP SCHEMA IF EXISTS live_capture_test CASCADE;
      CREATE SCHEMA live_capture_test;
      CREATE TABLE live_capture_test.memory_source_work(
        source_kind text, root_key text, revision bigint, event_append_revision bigint, processed_revision bigint DEFAULT 0,
        dirty_since timestamptz, updated_at timestamptz, available_at timestamptz, lease_token uuid, dead_at timestamptz,
        attempt int DEFAULT 0,last_error_code text, PRIMARY KEY(source_kind,root_key));
      ALTER TABLE events ADD COLUMN IF NOT EXISTS source_body_change_revision bigint NOT NULL DEFAULT 0`)
    const eligibility = RELAY_SOURCE_CAPTURE_SQL.find(sql => sql.includes('CREATE OR REPLACE FUNCTION shared.memory_event_capture_eligible'))!
    for (const sql of [eligibility, APPEND_DIRTY_FUNCTION, RELAY_EVENT_CAPTURE_FUNCTION]) {
      await pool.query(sql.replaceAll(/\bshared\b/g, 'live_capture_test'))
    }
    await pool.query(`CREATE TRIGGER live_capture_insert AFTER INSERT ON events REFERENCING NEW TABLE AS capture_new
        FOR EACH STATEMENT EXECUTE FUNCTION live_capture_test.capture_memory_relay_events();
      CREATE TRIGGER live_capture_update AFTER UPDATE ON events REFERENCING OLD TABLE AS capture_old NEW TABLE AS capture_new
        FOR EACH STATEMENT EXECUTE FUNCTION live_capture_test.capture_memory_relay_events()`)
  }
  test('eight verified live continuations retain source, ledger, statistics and delivery in one commit with Team enabled', async () => {
    vi.stubEnv('PLATFORM_STATS_ENABLED', 'true')
    try {
      await ensurePlatformStatisticsSchema(pool, process.env, {migrate:true})
      for (const sql of RELAY_SOURCE_HEADER_SQL.slice(1,-1)) await pool.query(sql)
      await installCaptureFixture()
      async function run(batch: 'on' | 'off') {
        vi.stubEnv('RELAY_LIVE_TEXT_BATCH', batch)
        await pool.query('TRUNCATE live_capture_test.memory_source_work')
        const f = await liveFixture(9, true, true)
        await seedTeamCall('unrelated-native-session', 'accepted')
        await pool.query(`UPDATE event_inbox SET received_at='2026-01-01 15:59:59+00'::timestamptz
          + (ARRAY[1,2,0,4,2,3,5,5,6])[seq] * interval '400 milliseconds'`)
        await pool.query(`UPDATE event_inbox SET payload=jsonb_set(payload,'{text}',to_jsonb('   '::text)) WHERE seq=6`)
        await pool.query("UPDATE sessions SET activity_epoch=0,activity_verified=false,last_activity_at='2026-01-01 15:59:59.5+00'")
        await f.worker.runOnce()
        queryCount = commits = fetchedRows = 0
        countQueries = true
        const observeWait = vi.spyOn(liveBatchQueueSeconds, 'observe')
        const started = performance.now()
        try {
          await f.worker.runOnce()
          expect(observeWait).toHaveBeenCalledTimes(batch === 'on' ? 8 : 0)
        } finally { observeWait.mockRestore() }
        countQueries = false
        const cost = { sql: queryCount, commits, fetchedRows, ms: Math.round(performance.now() - started) }
        const rows = (await pool.query(`SELECT i.seq::int,i.status,i.attempts,r.seq::int receipt,
          e.id,e.effect_step,e.effect_status,e.payload,e.event_hash,e.logical_source_session_id,e.source_classification,
          e.canonical_payload_hash,e.source_sequence,o.delivery_key,o.payload AS delivered
          FROM event_inbox i JOIN event_inbox_receipt r USING(inbox_id)
          JOIN events e ON e.id=i.materialized_event_id JOIN realtime_outbox o USING(inbox_id)
          ORDER BY o.outbox_id`)).rows
        const capture = await pool.query(`SELECT revision::int,event_append_revision::int FROM live_capture_test.memory_source_work
          WHERE source_kind='relay_event' AND root_key=$1`, [userId + ':replay-session'])
        expect(capture.rows).toEqual([{revision:9,event_append_revision:9}])
        expect(rows).toHaveLength(9)
        expect(rows.every(r => r.seq === r.receipt && r.effect_step === 1 && r.status === 2 && r.attempts === 1
          && r.effect_status === 'completed' && r.canonical_payload_hash !== null && r.source_sequence !== null)).toBe(true)
        const hours = await pool.query(`SELECT occurred_at FROM platform_statistics_facts
          WHERE user_id=$1 AND session_id='replay-session' AND kind='session' ORDER BY occurred_at`, [userId])
        expect(hours.rows.map(row => row.occurred_at.toISOString())).toEqual([
          '2026-01-01T15:59:59.000Z', '2026-01-01T16:00:00.600Z',
        ])
        const session = (await pool.query('SELECT last_activity_at,last_business_activity_at,activity_verified,activity_epoch FROM sessions')).rows
        const journal = (await pool.query('SELECT source_id,session_id,occurred_at,payload FROM extension_source_outbox ORDER BY source_id')).rows
        const postCommitProjections = f.teamEventProjector.mock.calls.length
        return { cost, rows, session, journal, postCommitProjections }
      }
      const baseline = await run('off')
      await resetFixture()
      // Hold the rest of the optimized transaction fixed while exercising the
      // original per-member statistics statements against the real database.
      const originalStats = vi.spyOn(platformActivity, 'recordLiveTextActivity').mockImplementation(
        async (client, _userId, _sessionId, inputs, ids) => {
          for (const [index, input] of inputs.entries()) {
            await platformActivity.recordMaterializedActivity(client, input, ids[index])
          }
        })
      const separateStats = await run('on').finally(() => originalStats.mockRestore())
      await resetFixture()
      const candidate = await run('on')
      expect(separateStats.rows).toEqual(baseline.rows)
      expect(separateStats.cost.commits).toBe(1)
      expect(candidate.cost.sql).toBeLessThan(separateStats.cost.sql)
      expect(candidate.rows).toEqual(baseline.rows)
      expect(candidate.session).toEqual(baseline.session)
      expect(candidate.journal).toEqual(baseline.journal)
      expect(baseline.postCommitProjections).toBe(9)
      expect(candidate.postCommitProjections).toBe(1)
      expect(candidate.cost.commits).toBe(1)
      expect(baseline.cost.commits).toBe(16)
      expect(candidate.cost.sql).toBeLessThan(baseline.cost.sql)
      console.info('[isolated live continuations]', { single: baseline.cost, batchWithSingleStats: separateStats.cost, batch: candidate.cost })
    } finally {
      vi.unstubAllEnvs()
      countQueries = false
      await pool.query('DROP SCHEMA IF EXISTS live_capture_test CASCADE')
    }
  })
  test.each([true, false])('lifecycle restoration follows the first business member when discovery is ahead=%s', async discoveryAhead => {
    async function run(mode: 'off' | 'on') {
      vi.stubEnv('RELAY_LIVE_TEXT_BATCH', mode)
      const f = await liveFixture(3, true)
      await f.worker.runOnce()
      // Discovery can move last_activity_at past the business watermark.
      // An inactivity archive must resume on the first later business event.
      await pool.query(`UPDATE sessions SET activity_epoch=40, activity_verified=true,
        last_activity_at=$1, last_business_activity_at='2026-01-01 00:00:01+00',
        content_state='cold', archive_reason='inactivity', archived_at='2026-01-01 00:00:01+00'
        WHERE session_id='replay-session'`, [discoveryAhead ? '2026-01-01 00:00:10+00' : '2026-01-01 00:00:01+00'])
      await pool.query(`UPDATE event_inbox SET received_at='2026-01-01 00:00:01+00'::timestamptz
        + (2*(seq-1))*interval '1 second' WHERE seq>1`)
      await f.worker.runOnce()
      const session = (await pool.query(`SELECT activity_epoch::int,content_state,archive_reason,
        last_activity_at,last_business_activity_at,organization_revision FROM sessions`)).rows
      const resume = (await pool.query(`SELECT j.activity_epoch::int,r.activity_at,r.reason_code
        FROM session_lifecycle_jobs j JOIN session_lifecycle_results r USING(operation_id)
        WHERE j.action='resume'`)).rows
      expect(f.teamEventProjector).toHaveBeenCalledTimes(mode === 'on' ? 1 : 3)
      return { session, resume }
    }
    try {
      const reference = await run('off')
      expect(reference.session[0]).toMatchObject({ activity_epoch: 42, content_state: 'mixed', archive_reason: null })
      expect(reference.resume).toHaveLength(1)
      expect(reference.resume[0].activity_epoch).toBe(41)
      await resetFixture()
      expect(await run('on')).toEqual(reference)
    } finally { vi.unstubAllEnvs() }
  })
  async function insertTeamOffer(client: Pick<pg.Pool, 'query'>) {
    await client.query(`INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider)
      VALUES ('offer','team',$1,'replay-batch','codex')`, [userId])
  }
  async function seedTeamCall(nativeId: string | null, state: string) {
    await pool.query("INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES('team','fixture',$1)", [userId])
    await insertTeamOffer(pool)
    await pool.query(`INSERT INTO collaboration_sessions(team_session_id,team_id,creator_user_id,title,latest_event_seq)
      VALUES ('team-session','team',$1,'fixture',1)`, [userId])
    await pool.query(`INSERT INTO collaboration_session_agent_bindings(binding_id,team_session_id,offer_id,owner_user_id)
      VALUES ('binding','team-session','offer',$1)`, [userId])
    await pool.query(`INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content)
      VALUES ('request','team-session',1,'member_message','fixture')`)
    await pool.query(`INSERT INTO collaboration_calls(call_id,team_session_id,event_id,offer_id,binding_id,
        native_session_id,state,operation,code_workspace)
      VALUES ('call','team-session','request','offer','binding',$1,$2,'create','{}')`, [nativeId, state])
  }
  test('a code workspace call still projects each member in order with its original Relay event id', async () => {
    await seedTeamCall(null, 'dispatched')
    const repo = new TeamDispatchRepository(pool)
    expect(await repo.bindNativeSession('call', 'replay-batch', userId, 'replay-session')).toBe(true)
    expect((await pool.query("SELECT native_session_id FROM collaboration_session_agent_bindings WHERE binding_id='binding'")).rows[0].native_session_id).toBeNull()
    const f = await liveFixture(9, true)
    await f.worker.runOnce()
    await f.worker.runOnce()
    expect(f.teamEventProjector).toHaveBeenCalledTimes(9)
    const projected = (await pool.query(`SELECT i.seq::int, t.event_seq::int AS team_seq
      FROM collaboration_events t JOIN event_inbox i ON i.materialized_event_id=t.native_source_event_id
      WHERE t.kind='agent_message' AND t.call_id='call' ORDER BY t.event_seq`)).rows
    expect(projected).toEqual(Array.from({length: 9}, (_, i) => ({seq: i+1, team_seq: i+2})))
  })
  test('historical native ids survive removing or rebinding the call, including a retained pre-migration id', async () => {
    await seedTeamCall('preexisting', 'completed')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Recreate the old schema in this transaction and exercise the actual upgrade twice.
      await client.query(`ALTER TABLE collaboration_calls DROP CONSTRAINT team_call_native_history_fk;
        DROP TRIGGER team_call_native_history_v1 ON collaboration_calls;
        DROP TABLE team_call_native_history`)
      await initTeamNativeCallHistory(client)
      await initTeamNativeCallHistory(client)
      await client.query("UPDATE collaboration_calls SET native_session_id='replay-session', previous_native_session_id='fresh-handoff'")
      await client.query('DELETE FROM collaboration_calls')
      for (const sid of ['preexisting', 'fresh-handoff', 'replay-session', 'ordinary']) {
        await lockSessionMaterializationFence(client, sid)
        expect(await fenceLiveTextTeamProjection(client, 'replay-batch', sid)).toBe(sid === 'ordinary')
      }
    } finally { await client.query('ROLLBACK'); client.release() }
  })
  test('a batch fences bind-on-insert and direct call reassignment, without blocking unrelated sessions', async () => {
    await seedTeamCall(null, 'dispatched')
    await pool.query(`INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content)
      VALUES ('second-request','team-session',2,'member_message','another call')`)
    const batch = await pool.connect(), writer = await pool.connect()
    try {
      await batch.query('BEGIN')
      await lockSessionMaterializationFence(batch, 'replay-session')
      expect(await fenceLiveTextTeamProjection(batch, 'replay-batch', 'replay-session')).toBe(true)
      await writer.query("UPDATE collaboration_calls SET native_session_id='unrelated'")
      for (const sql of [
        "UPDATE collaboration_calls SET native_session_id='replay-session'",
        `INSERT INTO collaboration_calls(call_id,team_session_id,event_id,offer_id,native_session_id)
          VALUES ('another','team-session','second-request','offer','replay-session')`,
        'ALTER TABLE collaboration_calls DISABLE TRIGGER team_call_native_history_v1',
      ]) {
        await writer.query('BEGIN')
        await writer.query("SET LOCAL lock_timeout='100ms'")
        await expect(writer.query(sql)).rejects.toMatchObject({code:'55P03'})
        await writer.query('ROLLBACK')
      }
      await batch.query('COMMIT')
      await writer.query('BEGIN')
      await writer.query("UPDATE collaboration_calls SET native_session_id='replay-session'")
      await batch.query('BEGIN')
      // Force the contrary lock order: the worker can only see the new positive
      // after acquiring the fence in a fresh READ COMMITTED statement.
      const acquired = lockSessionMaterializationFence(batch, 'replay-session')
      await writer.query('COMMIT')
      await acquired
      expect(await fenceLiveTextTeamProjection(batch, 'replay-batch', 'replay-session')).toBe(false)
    } finally {
      await batch.query('ROLLBACK'); batch.release()
      await writer.query('ROLLBACK'); writer.release()
    }
  })
  test('an older or disabled session guard cannot authorize skipping Team, even before a direct bind', async () => {
    await seedTeamCall(null, 'dispatched')
    const client = await pool.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await lockSessionMaterializationFence(client, 'replay-session')
      expect(await fenceLiveTextTeamProjection(client, 'replay-batch', 'replay-session')).toBe(false)
      await client.query('ROLLBACK')
      await client.query('BEGIN')
      await client.query('ALTER TABLE collaboration_calls DISABLE TRIGGER team_call_native_history_v1')
      await lockSessionMaterializationFence(client, 'replay-session')
      expect(await fenceLiveTextTeamProjection(client, 'replay-batch', 'replay-session')).toBe(false)
      await expect(client.query("UPDATE collaboration_calls SET native_session_id='replay-session'")).rejects.toMatchObject({code:'23503'})
    } finally { await client.query('ROLLBACK'); client.release() }
  })
  test('a concurrent or existing Team offer preserves the single-event post-commit projection', async () => {
    const f = await liveFixture(5, true)
    await pool.query("INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES('team','fixture',$1)", [userId])
    await f.worker.runOnce()
    const other = await pool.connect()
    try {
      await other.query('BEGIN')
      await insertTeamOffer(other)
      await f.worker.runOnce()
      expect(f.teamEventProjector).toHaveBeenCalledTimes(5)
      await other.query('COMMIT')
      await other.query('BEGIN')
      expect(await fenceDaemonWithoutTeamOffers(other, 'replay-batch')).toBe(false)
    } finally { await other.query('ROLLBACK'); other.release() }
  })
  test('a proven no-offer daemon prevents concurrent Team binding until it commits', async () => {
    await pool.query("INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES('team','fixture',$1)", [userId])
    const batch = await pool.connect(), writer = await pool.connect()
    try {
      await batch.query('BEGIN')
      expect(await fenceDaemonWithoutTeamOffers(batch, 'replay-batch')).toBe(true)
      await writer.query('BEGIN')
      await writer.query("SET LOCAL lock_timeout='100ms'")
      await expect(insertTeamOffer(writer)).rejects.toMatchObject({code:'55P03'})
      await writer.query('ROLLBACK')
      await batch.query('COMMIT')
      await batch.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      expect(await fenceDaemonWithoutTeamOffers(batch, 'replay-batch')).toBe(false)
      await batch.query('COMMIT')
      await insertTeamOffer(writer)
    } finally { await batch.query('ROLLBACK'); batch.release(); writer.release() }
  })
  test('a named foreign key on a different offer column cannot authorize a live batch', async () => {
    await liveFixture(3, true)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`ALTER TABLE team_agent_offers DROP CONSTRAINT team_agent_offers_daemon_id_history_fk,
        ADD CONSTRAINT team_agent_offers_daemon_id_history_fk FOREIGN KEY (runtime_profile_id)
        REFERENCES team_daemon_identities(daemon_id)`)
      expect(await fenceDaemonWithoutTeamOffers(client, 'replay-batch')).toBe(false)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
  test('an already materialized identity repairs its original delivery and never advances activity twice', async () => {
    const f = await liveFixture(5, true)
    await pool.query("UPDATE sessions SET activity_epoch=0,activity_verified=false,last_activity_at=NULL")
    await f.worker.runOnce()
    const old = (await pool.query('SELECT inbox_id,payload,received_at FROM event_inbox WHERE seq=3')).rows[0]
    const stored = await f.materializer.materialize({ inboxId:Number(old.inbox_id), eventType:'agent_text',
      daemonId:'replay-batch',daemonGeneration:1,sessionId:'replay-session',userId,
      payload:{...old.payload,seq:700},receivedAt:old.received_at })
    const batch = vi.spyOn(f.outbox, 'completeLiveBatch')
    await f.worker.runOnce()
    expect(batch).not.toHaveBeenCalled()
    expect((await pool.query(`SELECT i.seq::int,e.id,e.payload->>'seq' AS canonical_seq,o.payload->>'seq' AS delivery_seq
      FROM event_inbox i JOIN events e ON e.id=i.materialized_event_id JOIN realtime_outbox o USING(inbox_id)
      ORDER BY o.outbox_id`)).rows).toMatchObject([
      {seq:1},{seq:2},{seq:3,id:String(stored.eventId),canonical_seq:'700',delivery_seq:'3'},{seq:4},{seq:5},
    ])
    // Arrival 3 was materialized before 2. Repairing 3 cannot add an epoch.
    expect((await pool.query('SELECT activity_epoch::int FROM sessions')).rows[0].activity_epoch).toBe(4)
  })
  test('the actual head lease must survive the prefix preview', async () => {
    const f = await liveFixture(5, true)
    await f.worker.runOnce()
    const preview = f.repository.previewLiveFollowers.bind(f.repository)
    vi.spyOn(f.repository, 'previewLiveFollowers').mockImplementationOnce(async (head, limit) => {
      const tail = await preview(head, limit)
      await pool.query("UPDATE event_inbox SET attempts=attempts+1,claimed_by='other' WHERE inbox_id=$1", [head.inboxId])
      return tail
    })
    await f.worker.runOnce()
    expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r=>[r.status,r.attempts]))
      .toEqual([[2,1],[1,2],[0,0],[0,0],[0,0]])
    expect(f.projected).toHaveBeenCalledTimes(1)
    expect((await pool.query('SELECT count(*)::int n FROM events')).rows[0].n).toBe(1)
  })
  test('a lost bulk commit acknowledgment never reruns completed members', async () => {
    const f = await liveFixture(5, true)
    await f.worker.runOnce()
    const batch = f.materializer.materializeLiveBatch.bind(f.materializer)
    vi.spyOn(f.materializer, 'materializeLiveBatch').mockImplementationOnce(async (...args) => {
      await batch(...args)
      throw Object.assign(Error('lost commit acknowledgment'), {code:'08006'})
    })
    await f.worker.runOnce()
    expect(f.teamEventProjector).toHaveBeenCalledTimes(1)
    expect(f.projected).toHaveBeenCalledTimes(1)
    expect((await pool.query('SELECT seq::int FROM realtime_outbox JOIN event_inbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r=>r.seq))
      .toEqual([1,2,3,4,5])
  })
  test('delivery success subset commits with one SQL update; a count mismatch rolls it back', async () => {
    const f = await liveFixture(5, true)
    await f.worker.runOnce()
    await f.worker.runOnce()
    const repository = new RealtimeOutboxRepository(measured)
    const first = await repository.claimUndelivered()
    await expect(first.markDelivered([first.rows[0].outboxId,-1])).rejects.toThrow('outbox claim lost')
    await first.rollback()
    const sent: number[] = []
    const consumer = new RealtimeOutboxConsumer({ repository, deliver: row => {
      sent.push(row.outboxId)
      return row.outboxId % 2 === 1
    } })
    queryCount = 0; countQueries = true
    try { await consumer.runOnce() } finally { countQueries = false }
    expect(queryCount).toBe(4) // BEGIN, claim, mark subset, COMMIT.
    expect(sent).toEqual([1,2,3,4,5])
    expect((await pool.query('SELECT outbox_id::int FROM realtime_outbox WHERE delivered_at IS NULL ORDER BY outbox_id')).rows.map(r=>r.outbox_id))
      .toEqual([2,4])
  })
  test('bulk completion failure rolls back all members before the ordered head fallback', async () => {
    const f = await liveFixture(6, true)
    await f.worker.runOnce()
    const finish = f.outbox.completeLiveBatch.bind(f.outbox)
    const bulk = vi.spyOn(f.outbox, 'completeLiveBatch').mockImplementationOnce(async (...args) => {
      await finish(...args)
      throw Error('injected failure after outbox enqueue')
    })
    f.projected.mockImplementation(async (input, ...args) => {
      if (input.payload.seq === 4) throw Error('injected member failure')
      return EventMaterializer.prototype.materialize.call(f.materializer, input, ...args)
    })
    await f.worker.runOnce()
    expect(bulk).toHaveBeenCalledOnce()
    expect((await pool.query('SELECT status,attempts FROM event_inbox ORDER BY seq')).rows.map(r => [r.status,r.attempts]))
      .toEqual([[2,1],[2,1],[2,1],[0,1],[0,0],[0,0]])
    for (const table of ['events','realtime_outbox','extension_source_outbox']) {
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(3)
    }
    f.projected.mockRestore()
    await pool.query('UPDATE event_inbox SET available_at=now() WHERE seq=4')
    await f.worker.runOnce()
    expect((await pool.query('SELECT seq::int FROM realtime_outbox JOIN event_inbox USING(inbox_id) ORDER BY outbox_id')).rows.map(r=>r.seq))
      .toEqual([1,2,3,4,5,6])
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
    const fault = async (client: Pick<pg.PoolClient, 'query'>): Promise<never> => {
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

import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import pg from 'pg'
import { personalTiming, projectTurns } from './personal-timing.js'

test('replay, interrupted, unfinished and contradictory lifecycle edges', () => {
  const edge = (n: number, state: string) => ({
    event_id: String(n),
    turn_id: 'T',
    at: new Date(n * 1000),
    state,
  })
  const start = edge(1, 'running'),
    end = edge(3, 'completed')
  expect(projectTurns([start, start, end, edge(4, 'completed')])).toEqual([
    {
      turn_id: 'T',
      event_id: '3',
      state: 'completed',
      start: start.at.toISOString(),
      end: end.at.toISOString(),
    },
  ])
  expect(projectTurns([start])[0].end).toBeNull()
  expect(projectTurns([end])[0].start).toBeNull()
  expect(projectTurns([start, end, edge(4, 'failed')])[0].state).toBe('unknown')
  expect(projectTurns([start, edge(3, 'interrupted')])[0].state).toBe('interrupted')
})

const hash = (s: string) => createHash('sha256').update(s).digest()
const turn = 'turn:v1:codex:' + hash('sample-main||native|native-1').toString('base64url')
const statusKey = (state: string) =>
  'turn:' + hash(turn).subarray(0, 12).toString('base64url') + ':status:' + state
test('only a consistent native root and its own status key can locate a turn', () => {
  const end = {
    turn_id: turn,
    state: 'completed',
    source_turn_id: 'native-1',
    native_event_id: statusKey('completed'),
    event_id: '9007199254740993',
    at: new Date(1000),
  }
  expect(projectTurns([end], 'sample-main')[0]).toMatchObject({
    event_id: end.event_id,
    source_turn_id: 'native-1',
    native_event_id: end.native_event_id,
  })
  for (const patch of [
    { source_turn_id: 'different' },
    { native_event_id: statusKey('failed') },
    { source_turn_id: 'secret/body' },
  ]) {
    expect(projectTurns([{ ...end, ...patch }], 'sample-main')[0]).not.toHaveProperty('source_turn_id')
  }
  expect(projectTurns([end], 'another')[0]).not.toHaveProperty('native_event_id')
  expect(
    projectTurns([end, { ...end, event_id: '3', source_turn_id: 'different' }], 'sample-main')[0].state,
  ).toBe('unknown')
})
const round5 = process.env.BOARD_R5_PG
const round43 = process.env.BOARD_R43_PG
const url =
  round5 || round43 || process.env.BOARD_R42_PG || process.env.BOARD_R41_PG || process.env.BOARD_R4_PG
test.skipIf(!url)(
  'personal counters are scoped, repeatable, bounded and revoked',
  async () => {
    const u = new URL(url!)
    if (
      u.hostname !== '127.0.0.1' ||
      u.port !==
        (round5
          ? '59333'
          : round43
            ? '59303'
            : process.env.BOARD_R42_PG
              ? '59262'
              : process.env.BOARD_R41_PG
                ? '59244'
                : '59210') ||
      u.pathname !== '/pocketctl_durable_ingress_test' ||
      u.search
    )
      throw Error('dedicated test database required')
    const pool = new pg.Pool({ connectionString: url, max: 1 })
    try {
      if ((await pool.query("select to_regclass('public.users') as existing")).rows[0].existing)
        throw Error('fresh db required')
      const { initDB } = await import('../db.js')
      await initDB(pool)
      await pool.query(`INSERT INTO users(email,password_hash) VALUES('r4-b@test.invalid','x'),('r4-b2@test.invalid','x');
 INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES('r4-b','B','online',1);
 INSERT INTO sessions(id,session_id,daemon_id,user_id,title,source,status) VALUES(4,'sample-main','r4-b',1,'test','daemon','running');
 INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload,created_at)
 SELECT 'sample-main',1,'sample-main','turn_status',jsonb_build_object('actor_scope','root','turn_id',turn,'turn_status',state),to_timestamp(1800000000+second)
 FROM (VALUES ('a','running',0),('b','running',10),('a','completed',20),('b','completed',30),('b','completed',31)) v(turn,state,second);
 INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,total,quality,attribution_revoked)
 SELECT 1,'r4-b','sample-main',k,k,'codex','loopback',now(),now(),'source',80,20,10,100,q,revoked
 FROM (VALUES ('one','normalized',false),('two','normalized',true),('three','legacy_unverified',false)) v(k,q,revoked);
 INSERT INTO usage_call_facts(owner_user_id,daemon_id,runtime,source_session,invocation_id,tool_kind,tool_name,occurred_at,received_at,outcome,has_start,quality,start_identity)
 VALUES(1,'r4-b','codex','sample-main','query','builtin','git',now(),now(),'success',true,'normalized','query-start');
 INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
 VALUES('sample-main',1,'sample-main','tool_call','{"event_id":"query-start","actor_scope":"root","call_meta":{"invocation_id":"query"}}');
 INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,source_event_type,created_at,resolved_at)
 VALUES(gen_random_uuid(),1,'r4-b','sample-main','r4-b-item','codex','approval','resolved','approval_request',now()-interval '5 seconds',now())`)
      const read = (user = 1, host = 'r4-b', id = 'sample-main', row = '4') =>
        personalTiming(pool, user, host, id, row)
      if (round5 || round43 || process.env.BOARD_R42_PG) {
        expect(process.env.PERSONAL_USAGE_WRITE).toBe('true')
        expect(process.env.TOKEN_USAGE_FACTS_WRITE).toBe('true')
        expect(process.env.RELAY_DURABLE_INGRESS).toBe('on')
        expect(
          (await pool.query('SELECT write_enabled FROM usage_analytics_state WHERE singleton')).rows[0]
            ?.write_enabled,
        ).toBe(true)
        // Exercise the real writer on a distinct synthetic session. No row in
        // either projection is constructed by this part of the test.
        const { EventMaterializer } = await import('../materialization/event-materializer.js')
        await pool.query(`INSERT INTO sessions(id,session_id,daemon_id,user_id,title,source,status)
          VALUES(6,'sample-review','r4-b',1,'review','daemon','running')`)
        const writer = new EventMaterializer({ pool, writeTokenUsageFacts: true })
        const receivedAt = new Date()
        const base = {
          inboxId: 0,
          userId: 1,
          daemonId: 'r4-b',
          sessionId: 'sample-review',
          receivedAt,
          context: { agentType: 'codex' },
        }
        const payload = {
          event_id: 'review-use',
          session_id: base.sessionId,
          agent: 'codex',
          text: 'sample',
          usage: {
            input_tokens: 80,
            output_tokens: 20,
            cache_read_tokens: 10,
            cache_create_tokens: 0,
            total_tokens: 100,
          },
          usage_meta: {
            version: 1,
            provider: 'fixture',
            source_usage_id: 'review-only',
            revision: 1,
            request_id: 'provider-one',
            mode: 'delta',
            model: 'synthetic',
            agent_type: 'codex',
            occurred_at: receivedAt.toISOString(),
            input_semantics: 'includes_cache',
          },
        }
        for (let i = 0; i < 2; i++) await writer.materialize({ ...base, eventType: 'agent_text', payload })
        for (const eventType of ['tool_call', 'tool_result']) {
          await writer.materialize({
            ...base,
            eventType,
            payload: {
              event_id: 'review-' + eventType,
              session_id: base.sessionId,
              call_id: 'lookup',
              tool: 'read',
              call_meta: {
                version: 1,
                invocation_id: 'lookup',
                tool_kind: 'builtin',
                tool_name: 'read',
                revision: eventType === 'tool_call' ? 0 : 1,
                outcome: eventType === 'tool_call' ? 'unknown' : 'failure',
                occurred_at: receivedAt.toISOString(),
              },
            },
          })
        }
        await writer.materialize({
          ...base,
          eventType: 'tool_call',
          payload: {
            event_id: 'child-call',
            session_id: base.sessionId,
            agent_id: 'sub',
            actor_scope: 'subagent',
            is_subagent: true,
            tool: 'read',
            call_meta: {
              version: 1,
              invocation_id: 'child',
              tool_kind: 'builtin',
              tool_name: 'read',
              revision: 0,
              occurred_at: receivedAt.toISOString(),
            },
          },
        })
        expect(await read(1, 'r4-b', 'sample-review', '6')).toMatchObject({
          tokens: { total: 100, input: 70, output: 20, cacheRead: 10, cacheCreate: 0 },
          samples: 1,
          tools: 1,
          tool_outcomes: { failure: 1 },
          usage_reason: null,
        })
        // Distinct turns share one host and may arrive in reverse order.
        const review = () => read(1, 'r4-b', 'sample-review', '6')
        for (const [native, input, output] of [
          ['second', 83, 210],
          ['first', 74, 85],
        ] as const) {
          const logical = 'turn:v1:codex:' + hash('sample-review||native|' + native).toString('base64url')
          const identity = {
            turn_id: logical,
            source_turn_id: native,
            turn_origin: 'native',
            turn_confidence: 'native',
            actor_scope: 'root',
          }
          const status = {
            ...identity,
            turn_status: 'completed',
            event_id: 'turn:' + hash(logical).subarray(0, 12).toString('base64url') + ':status:completed',
          }
          await pool.query(
            `INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
            VALUES('sample-review',1,'sample-review','turn_status',$1)`,
            [status],
          )
          const { request_id: _unused, ...metadata } = payload.usage_meta
          const usage = {
            ...payload,
            ...identity,
            event_id: 'use-' + native,
            usage: {
              ...payload.usage,
              input_tokens: input,
              output_tokens: output,
              cache_read_tokens: 0,
              total_tokens: input + output,
            },
            usage_meta: { ...metadata, source_usage_id: 'logical-' + native },
          }
          for (let i = 0; i < 2; i++)
            await writer.materialize({ ...base, eventType: 'agent_text', payload: usage })
        }
        const observed = await review()
        expect(observed.turns).toMatchObject([
          {
            source_turn_id: 'first',
            usage: {
              samples: 1,
              tokens: { total: 159, input: 74, output: 85, cacheRead: 0, cacheCreate: 0 },
            },
          },
          { source_turn_id: 'second', usage: { samples: 1, tokens: { total: 293, input: 83, output: 210 } } },
        ])
        expect(observed.tokens.total).toBe(552) // includes the earlier unassigned 100
        expect(await review()).toEqual(observed)
        await pool.query(
          "UPDATE events SET payload=payload || '{\"source_turn_id\":\"wrong\"}'::jsonb WHERE payload->>'event_id'='use-first'",
        )
        expect((await review()).turns[0]).not.toHaveProperty('usage')
        await pool.query(
          'UPDATE usage_source_metadata SET metadata=metadata || \'{"mode":"cumulative"}\'::jsonb WHERE logical_usage_id=\'logical-second\'',
        )
        expect((await review()).turns[1]).not.toHaveProperty('usage')
      }
      await pool.query(
        `UPDATE events SET payload=payload || jsonb_build_object(
        'turn_id',$1::text,'source_turn_id','native-1','turn_origin','native','turn_confidence','native',
        'event_id',CASE WHEN payload->>'turn_status'='completed' THEN $2::text ELSE $3::text END)
        WHERE session_id='sample-main' AND payload->>'turn_id'='a'`,
        [turn, statusKey('completed'), statusKey('running')],
      )
      const first = await read()
      expect(first.turns.find((t) => t.turn_id === turn)).toMatchObject({
        source_turn_id: 'native-1',
        native_event_id: statusKey('completed'),
      })
      expect(first.turns.find((t) => t.turn_id === 'b')).not.toHaveProperty('native_event_id')
      const startRow = (
        await pool.query(
          "SELECT id::text FROM events WHERE session_id='sample-main' AND payload->>'event_id'='query-start'",
        )
      ).rows[0].id
      expect(first.tool_refs).toEqual([{ event_id: startRow, outcome: 'success' }])
      // A tool result is not itself proof of the initiating actor.
      await pool.query("UPDATE usage_call_facts SET start_identity='missing' WHERE invocation_id='query'")
      expect(await read()).toMatchObject({ tools: null, tool_refs: null })
      await pool.query("UPDATE usage_call_facts SET start_identity='query-start' WHERE invocation_id='query'")
      expect(first).toMatchObject({
        tools: 1,
        samples: 1,
        tokens: { total: 100, input: 80, output: 20, cacheRead: 10, cacheCreate: null },
        usage_reason: 'partial',
        partial: true,
        truncated: false,
      })
      expect(first.turns).toHaveLength(2)
      expect(first.turns.reduce((a, t) => a + Date.parse(t.end!) - Date.parse(t.start!), 0)).toBe(40000)
      expect(first.waits).toHaveLength(1)
      expect(await read()).toEqual(first)
      for (const args of [[2], [1, 'x'], [1, 'r4-b', 'other'], [1, 'r4-b', 'sample-main', '5']] as const)
        await expect(read(args[0], args[1], args[2], args[3])).rejects.toThrow('unavailable')
      await pool.query("UPDATE usage_token_projection SET total=3,input=NULL WHERE logical_usage_id='one'")
      expect((await read()).tokens).toMatchObject({ total: 3, input: null })
      await pool.query(
        `UPDATE usage_token_projection SET total=9007199254740993,output=0 WHERE logical_usage_id='one'`,
      )
      expect(await read()).toMatchObject({
        tokens: { total: null, input: null, output: 0 },
        tokens_exact: { total: '9007199254740993' },
      })
      await pool.query(
        `UPDATE usage_token_projection SET child_agent_id='child' WHERE logical_usage_id='one'`,
      )
      expect(await read()).toMatchObject({
        samples: 0,
        usage_reason: 'unattributed',
        tokens: { total: null },
      })
      await pool.query(
        `UPDATE usage_token_projection SET attribution_revoked=true WHERE logical_usage_id='three'`,
      )
      expect(await read()).toMatchObject({ samples: 0, usage_reason: 'missing' })
      await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,quality)
 SELECT 1,'r4-b','sample-main','k'||n,'f'||n,'codex','test',now(),now(),'source',1,0,0,0,1,'normalized' FROM generate_series(1,501) n ON CONFLICT DO NOTHING;
 INSERT INTO usage_source_metadata(fact_key,owner_user_id,daemon_id,logical_usage_id,source_session,metadata,received_at)
 VALUES('f501',1,'r4-b','k501','sample-main','{"mode":"cumulative"}',now());
 INSERT INTO usage_call_facts(owner_user_id,daemon_id,runtime,source_session,invocation_id,tool_kind,tool_name,occurred_at,received_at,outcome,has_start,quality,start_identity)
 SELECT 1,'r4-b','codex','sample-main','c'||n,'builtin','git',now(),now(),'failure',n<500,'source','start-'||n FROM generate_series(1,500) n;
 INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
 SELECT 'sample-main',1,'sample-main','tool_call',jsonb_build_object('event_id','start-'||n,'actor_scope','root','call_meta',jsonb_build_object('invocation_id','c'||n)) FROM generate_series(1,500) n;
 INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,source_event_type,created_at,resolved_at)
 SELECT gen_random_uuid(),1,'r4-b','sample-main','wait'||n,'codex','approval','resolved','approval_request',now()-interval '1 second',now() FROM generate_series(1,99) n;
 INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
 SELECT 'sample-main',1,'sample-main','turn_status',jsonb_build_object('actor_scope','root','turn_id',n,'turn_status','running') FROM generate_series(1,195) n`)
      const full = await read()
      expect(full).toMatchObject({
        samples: 500,
        tools: 500,
        tool_outcomes: { failure: 499, success: 1, unknown: 0 },
        tokens: { total: 500 },
        truncated: false,
      })
      expect(full.tool_refs).toHaveLength(8)
      expect(full.waits).toHaveLength(100)
      await pool.query(`UPDATE usage_source_metadata SET metadata='{"mode":"delta"}' WHERE fact_key='f501';
 UPDATE usage_call_facts SET has_start=true WHERE invocation_id='c500';
 INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,source_event_type,created_at,resolved_at)
 VALUES(gen_random_uuid(),1,'r4-b','sample-main','overflow','codex','approval','resolved','approval_request',now()-interval '1 second',now())`)
      expect(await read()).toMatchObject({
        limits: { tokens: true, tools: true, turns: false, waits: true },
        samples: 500,
        tools: 500,
        usage_reason: 'truncated',
      })
      await pool.query(`INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
 SELECT 'sample-main',1,'sample-main','turn_status',jsonb_build_object('actor_scope','root','turn_id',n,'turn_status','running') FROM generate_series(196,196) n`)
      expect((await read()).limits.turns).toBe(true)
      await pool.query(
        "INSERT INTO session_usage_revocations(source_session,scope_owner,requested_by,include_facts) VALUES ('sample-main',1,1,true)",
      )
      await expect(read()).rejects.toThrow('unavailable')
    } finally {
      await pool.end()
    }
  },
  90000,
)

test('unordered terminal replays choose the first terminal by numeric relay id', () => {
  const edge = (id: number, state: string) => ({
    turn_id: 't',
    event_id: String(id),
    at: new Date(id * 1000),
    state,
  })
  expect(projectTurns([edge(10, 'completed'), edge(9, 'completed'), edge(8, 'running')])[0].event_id).toBe(
    '9',
  )
})

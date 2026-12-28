import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { initDB, renameOwnedDaemonSession, deleteSession } from '../db.js'
import { MessageQueueService } from '../session-message-queue/service.js'
import { QUEUE_EVENT_PAGE } from '../session-message-queue/events.js'
import { initMessageQueueSchema, migrateQueueEventIndex } from '../session-message-queue/schema.js'
import { type QueueItem } from '../session-message-queue/state.js'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { Router } from '../router.js'

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1' && process.env.TEST_DATABASE_URL
const suite = enabled ? describe : describe.skip
suite('personal message queue PostgreSQL', () => {
  let pool: pg.Pool, userId: number
  let online: boolean, sent: QueueItem[], service: MessageQueueService
  const makeService = (dispatch = async (_user: number, _session: string, item: QueueItem) => { sent.push(item); return undefined as string | undefined }) =>
    new MessageQueueService(pool, () => online, dispatch, () => {})
  const command = (action: string, extra = {}) => service.command(userId, 'queue-session', { action, ...extra })
  const enqueue = (id: string) => command('enqueue', { item_id: id, content: `task ${id}` })
  const event = async (type: string, payload: object) => {
    await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3)', ['queue-session', type, payload])
  }
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
    const db = await pool.query('SELECT current_database() AS name')
    if (!/test/i.test(db.rows[0].name)) throw Error('test database required')
    await initDB(pool)
  }, 30000)
  afterAll(async () => {
    // Quota broadcasts started by the router can outlive the dispatch callback.
    if (pool) {
      await vi.waitFor(() => expect(pool.idleCount).toBe(pool.totalCount), {timeout:5000})
      await pool.end()
    }
  })
  beforeEach(async () => {
    await pool.query('TRUNCATE session_aliases, deleted_sessions, users, daemons, sessions, events RESTART IDENTITY CASCADE')
    userId = (await pool.query("INSERT INTO users(email,password_hash) VALUES('queue@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES('queue-daemon','test','online',$1)", [userId])
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,agent_type,cwd,source,status,user_id,control_mode,capabilities)
      VALUES('queue-session','queue-daemon','codex','/repo','daemon','idle',$1,'managed','["message_queue_v1","message_acceptance_receipt"]')`, [userId])
    online = true; sent = []; service = makeService()
  })
  test('C01 C02 C03 private lookup and exact steer identity survive cancellation and switching turns',async()=>{
    await pool.query(`UPDATE sessions SET status='running',capabilities=capabilities || '["message_steer_v1","input_receipt_v2"]'::jsonb`)
    await event('turn_status',{turn_id:'T1',turn_status:'running'})
    const draft = { item_id:'stable',content:'urgent',expected_turn_id:'T1' }
    const get=async(id:string)=>(await command('read',{lookup_item_id:id}) as any).lookup
    await expect(command('steer',{...draft,expected_turn_id:'T2'})).rejects.toThrow()
    await command('steer',draft)
    expect(await get('stable')).toEqual({item_id:'stable',status:'present',request_id:sent[0].request_id})
    await event('queue_dispatch_started',{request_id:sent[0].request_id,msg_id:sent[0].request_id,turn_id:'T2',receipt_version:2})
    expect((await command('read')).items).toHaveLength(1)
    await event('queue_dispatch_started',{request_id:sent[0].request_id,msg_id:sent[0].request_id,turn_id:'T1',receipt_version:2})
    await event('turn_status',{turn_id:'T2',turn_status:'running'})
    expect(await get('stable')).toEqual({item_id:'stable',status:'seen',request_id:sent[0].request_id})
    await command('steer',draft)
    await expect(command('steer',{...draft,expected_turn_id:'T2'})).rejects.toThrow('request_id_conflict')
    await expect(command('enqueue',{item_id:draft.item_id,content:draft.content})).rejects.toThrow('request_id_conflict')
    const q=await enqueue('cancel')
    await command('cancel',{item_id:'cancel',version:q.version})
    expect(await get('cancel')).toEqual({item_id:'cancel',status:'seen'})
    expect(await get('never')).toEqual({item_id:'never',status:'unknown'})
    expect(sent).toHaveLength(1)
  })
  test('owner and runtime capability authorize every queue operation', async () => {
    await expect(service.command(userId + 1, 'queue-session', { action: 'read' })).rejects.toThrow('queue_unavailable')
    for (const agent of ['zcode-managed', 'codex-desktop', 'unknown']) {
      await pool.query('UPDATE sessions SET agent_type=$1', [agent])
      await expect(enqueue(agent)).rejects.toThrow('queue_unavailable')
    }
    await pool.query("UPDATE sessions SET agent_type='codex',capabilities='[]'")
    await expect(enqueue('a')).rejects.toThrow('queue_unavailable')
  })
  test('unchanged busy queues, repeated reads and duplicate commands do not write or broadcast', async () => {
    const changed = vi.fn()
    service = new MessageQueueService(pool, () => online, async () => undefined, changed)
    await pool.query("UPDATE sessions SET status='running'")
    const state = await enqueue('once')
    const snapshot = async () => (await pool.query('SELECT xmin::text, updated_at, state FROM session_message_queues')).rows
    const before = await snapshot()
    expect(changed).toHaveBeenCalledOnce()
    await event('agent_text', { text: 'irrelevant' })
    await service.tick()
    expect(await command('read')).toEqual(state)
    expect(await enqueue('once')).toEqual(state)
    expect(await snapshot()).toEqual(before)
    expect(changed).toHaveBeenCalledOnce()
  })

  test('hold skips history for missing, empty and populated queues, without advancing the cursor', async () => {
    const changed = vi.fn()
    service = new MessageQueueService(pool, () => online, async () => undefined, changed)
    await service.hold(userId, 'queue-session')
    expect((await pool.query('SELECT 1 FROM session_message_queues')).rows).toHaveLength(0)
    const empty = await command('read')
    await event('turn_status', { turn_id: 'active', turn_status: 'running' })
    const snapshot = async () => (await pool.query('SELECT state FROM session_message_queues')).rows[0].state
    await service.hold(userId, 'queue-session')
    expect(await snapshot()).toEqual(empty)
    const queued = await enqueue('pending')
    await event('turn_status', { turn_id: 'active', turn_status: 'completed' })
    changed.mockClear()
    await service.hold(userId + 1, 'queue-session')
    expect(await snapshot()).toEqual(queued)
    await service.hold(userId, 'queue-session')
    await service.hold(userId, 'queue-session')
    expect(changed).toHaveBeenCalledOnce()
    expect(await snapshot()).toEqual({ ...queued, manual_hold:true, blocked: 'stopped', version: queued.version + 1 })
    await service.tick()
    expect(sent).toEqual([])
    expect(await command('read')).toMatchObject({ busy: false, blocked: 'stopped' })
  })

  test.each(['same page', 'next page', 'after read', 'after next dispatch', 'steer'])(
    'R1 a settled request with contradictory evidence fences later dispatches • %s', async mode => {
      await pool.query(`UPDATE sessions SET capabilities=capabilities || '["input_receipt_v2","message_steer_v1"]'::jsonb`)
      if (mode === 'steer') {
        await pool.query("UPDATE sessions SET status='running'")
        await event('turn_status', {turn_id: 'T1', turn_status: 'running'})
        await command('steer', {item_id: 'a', content: 'adjust', expected_turn_id: 'T1'})
      } else await enqueue('a')
      await enqueue('b')
      await enqueue('c')
      await service.tick()
      const proof = (index: number, turn_id: string) => ({
        request_id: sent[index].request_id, msg_id: sent[index].request_id, turn_id, receipt_version: 2,
      })
      const a = proof(0, 'T1')
      await event('queue_dispatch_started', a)
      if (mode === 'next page') await pool.query(`INSERT INTO events(session_id,event_type,payload)
        SELECT 'queue-session','session_status','{"status":"idle"}' FROM generate_series(1,498)`)
      await event('turn_status', {turn_id:'T1', turn_status:'completed'})
      await pool.query("UPDATE sessions SET status='idle'")
      if (mode === 'after read') {
        expect((await command('read')).items.map(i => i.id)).toEqual(['b','c'])
        service = makeService()
      }
      if (mode === 'after next dispatch') await service.tick()
      for (let i = 0; i < 2; i++) await event('user_message_receipt', {
        ...a, status:'unknown', reason:'evidence_conflict', original_status:'rejected',
      })
      if (mode === 'after next dispatch') {
        await event('queue_dispatch_started', proof(1,'T2'))
        await event('turn_status', {turn_id:'T2',turn_status:'completed'})
      }
      await service.tick()
      const state = await command('read', {lookup_item_id:'a'})
      expect(sent.map(i => i.id)).toEqual(mode === 'after next dispatch' ? ['a','b'] : ['a'])
      expect(state.blocked).toBe('execution_unresolved')
      expect(state.lookup).toMatchObject({status:'seen',request_id:a.request_id})
      await expect(command('resume', {version:state.version})).rejects.toThrow('execution_unresolved')
      expect(state.items.every(i => i.state === 'pending')).toBe(true)
    })

  test.each(['tick', 'read', 'hold'])('R2 an unbound legacy queue never adopts the current host • %s', async mode => {
    await enqueue('old')
    await pool.query("UPDATE session_message_queues SET state=state-'owner_daemon_id'-'intents'")
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES('new-host','test','online',$1)", [userId])
    await pool.query("UPDATE sessions SET daemon_id='new-host'")
    if (mode === 'hold') await service.hold(userId,'queue-session','new-host')
    if (mode === 'read') await command('read')
    await service.tick()
    const read = await command('read')
    expect(sent).toHaveLength(0)
    expect(read.owner_daemon_id).toBeUndefined()
    expect(read.blocked).toBeTruthy()
    await expect(command('resume',{version:read.version})).rejects.toThrow('queue_unavailable')
    await expect(enqueue('later')).rejects.toThrow('queue_unavailable')
    await pool.query(`UPDATE sessions SET status='running',capabilities=capabilities || '["message_steer_v1"]'::jsonb`)
    await event('turn_status',{turn_id:'live',turn_status:'running'})
    const current = await command('read')
    await expect(command('steer',{item_id:'old',version:current.version})).rejects.toThrow('queue_unavailable')
    expect(sent).toHaveLength(0)
    await command('cancel',{item_id:'old',version:current.version})
    await event('turn_status',{turn_id:'live',turn_status:'completed'})
    await pool.query("UPDATE sessions SET status='idle'")
    expect((await enqueue('fresh')).owner_daemon_id).toBe('new-host')
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['fresh'])
  })

  test.each([
    [0,'completed'], [15,'completed'], [16,'completed'], [501,'completed'],
    [16,'failed'], [16,'missing'], [16,'contradictory'],
  ] as const)('R3 exact proof after %i unrelated root turns • %s', async (count, outcome) => {
    await pool.query(`UPDATE sessions SET capabilities=capabilities || '["input_receipt_v2"]'::jsonb`)
    const finish = (turn_status: string, extra = {}) => event('turn_status', {turn_id:'T1',turn_status,...extra})
    await finish('completed') // Outside the dispatch window.
    await enqueue('a')
    await enqueue('b')
    await service.tick()
    const request_id = sent[0].request_id
    await finish('completed',{actor_scope:'subagent'})
    await finish('completed',{resync:true})
    if (outcome === 'contradictory') await finish('failed')
    await finish(outcome === 'failed' ? 'failed' : 'completed')
    await pool.query(`INSERT INTO events(session_id,event_type,payload)
      SELECT 'queue-session','turn_status',jsonb_build_object('turn_id','other-'||i,'turn_status','completed')
      FROM generate_series(1,$1::int) i`, [count])
    await command('read')
    if (outcome === 'missing') {
      await pool.query(`DELETE FROM events WHERE session_id='queue-session' AND id>1 AND payload->>'turn_id'='T1'
        AND NOT payload ? 'actor_scope' AND NOT payload ? 'resync'`)
    }
    service = makeService()
    await event('queue_dispatch_started',{request_id,msg_id:request_id,turn_id:'T1',receipt_version:2})
    await service.tick()
    await service.tick()
    const state = await command('read')
    if (outcome === 'completed') {
      expect(sent.map(i=>i.id)).toEqual(['a','b'])
      expect(state.items.map(i=>i.id)).toEqual(['b'])
    } else {
      expect(sent.map(i=>i.id)).toEqual(['a'])
      expect(state.blocked).toBe(outcome === 'failed' ? 'failed' : 'execution_unresolved')
      if (outcome !== 'failed') {
        await expect(command('resume',{version:state.version})).rejects.toThrow('execution_unresolved')
        await finish('completed')
        await service.tick()
        expect(sent.map(i=>i.id)).toEqual(outcome === 'missing' ? ['a','b'] : ['a'])
      }
    }
  })

  test('A01 old host cannot enqueue or dispatch retained work after rebinding', async () => {
    const draft = {item_id:'one',content:'same'}
    await expect(command('enqueue', {...draft,daemon_id:'stale-host'})).rejects.toThrow('queue_unavailable')
    await command('enqueue', {...draft,daemon_id:'queue-daemon'})
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES('new-host','test','online',$1)", [userId])
    await pool.query("UPDATE sessions SET daemon_id='new-host' WHERE session_id='queue-session'")
    await service.tick()
    expect(sent).toHaveLength(0)
    const state = await command('read',{daemon_id:'new-host'})
    expect(state.blocked).toBe('daemon_changed')
    expect(state.items[0].state).toBe('pending')
    await expect(command('resume',{version:state.version,daemon_id:'new-host'})).rejects.toThrow('queue_unavailable')
  })
  test('A03 wrong host legacy stop and retry are rejected before mutating retained work', async () => {
    await pool.query("UPDATE sessions SET status='running'")
    const {version} = await enqueue('queued')
    const socket=()=>({readyState:1,send:vi.fn(),close:vi.fn()})
    const router = new Router(pool), client = socket()
    try {
      router.registerClient(client as any,userId)
      router.startMessageQueue()
      for (const command of [{type:'session_interrupt'}, {type:'user_message',retry_of_turn_id:'T1',msg_id:'r',content:'test'},
          {type:'session_interrupt',daemon_id:'queue-daemon',team_context:{}}]) {
        await router.handleClientMessage(client as any, {session_id:'queue-session',daemon_id:'other-host',...command})
      }
      expect((await pool.query("SELECT state FROM session_message_queues")).rows[0].state).toMatchObject({blocked:'',version})
    } finally {
      router.stop()
    }
  })
  test('hold serializes with the first uncommitted enqueue', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('queue-session',742))")
      await client.query("INSERT INTO session_message_queues(session_id,user_id,state) VALUES('queue-session',$1,$2)",
        [userId, { version: 1, items: [{ id: 'first', state: 'pending' }], blocked: '', cursor: '0', busy: false, seen: {} }])
      const stop = service.hold(userId, 'queue-session')
      await client.query('COMMIT')
      await stop
      expect(await command('read')).toMatchObject({ blocked: 'stopped', version: 2 })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  test('a long text tail does not advance the queue past an uncommitted event', async () => {
    await pool.query("UPDATE sessions SET status='running'")
    await event('session_status', { status: 'running' })
    const first = (await pool.query('SELECT id::text FROM events')).rows[0].id
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      await writer.query(`INSERT INTO events(session_id,event_type,payload) VALUES
        ('queue-session','turn_status','{"turn_id":"pending","turn_status":"running"}')`)
      await pool.query(`INSERT INTO events(session_id,event_type,payload)
        SELECT 'queue-session','agent_text','{}' FROM generate_series(1,24510)`)
      expect(await command('read')).toMatchObject({ cursor: first, version: 0 })
      await writer.query('COMMIT')
      const next = await command('read')
      expect(next).toMatchObject({ busy_turn_id: 'pending', version: 1 })
      expect(await command('read')).toEqual(next)
    } catch (error) {
      await writer.query('ROLLBACK')
      throw error
    } finally {
      writer.release()
    }
  }, 20000)

  test('the online upgrade indexes only queue events, including for generic query plans', async () => {
    const index = 'idx_events_message_queue'
    const exists = async () => (await pool.query('SELECT to_regclass($1) AS name', [index])).rows[0].name
    expect(await exists()).toBe(index)
    await command('read')
    await pool.query('DROP INDEX idx_events_message_queue')
    await pool.query(`INSERT INTO events(session_id,event_type,payload)
      SELECT 'queue-session','agent_text','{}' FROM generate_series(1,24510)`)
    await pool.query(`INSERT INTO events(session_id,event_type,payload)
      SELECT 'queue-session',kind,'{}' FROM unnest(ARRAY['session_discovered','session_status',
        'queue_dispatch_started','user_message_receipt','error','turn_status','session_status','session_status']) kind`)
    await initMessageQueueSchema(pool)
    expect(await exists()).toBeNull()
    await migrateQueueEventIndex(pool)
    await migrateQueueEventIndex(pool)
    await pool.query('ANALYZE events')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SET LOCAL plan_cache_mode='force_generic_plan'")
      await client.query("SET LOCAL statement_timeout='1s'")
      await client.query(`PREPARE queue_page AS ${QUEUE_EVENT_PAGE}`)
      const plan = await client.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE queue_page('queue-session',0)")
      const root = plan.rows[0]['QUERY PLAN'][0].Plan
      expect(root['Actual Rows']).toBe(8)
      expect(JSON.stringify(root)).toContain(index)
      await client.query('DEALLOCATE queue_page')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    expect((await command('read')).version).toBe(8)
  }, 20000)

  test('more than 100 stable busy queues cannot hide a ready tail, and a new head is revisited', async () => {
    await pool.query("UPDATE sessions SET status='running'")
    await enqueue('head')
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,agent_type,cwd,source,status,user_id,control_mode,capabilities)
      SELECT 'q-'||n,'queue-daemon','codex','/repo','daemon','running',$1,'managed','["message_queue_v1"]'
      FROM generate_series(1,110) n`, [userId])
    await pool.query(`INSERT INTO session_message_queues(session_id,user_id,state)
      SELECT 'q-'||n,user_id,state FROM session_message_queues CROSS JOIN generate_series(1,110) n
      WHERE session_id='queue-session'`)
    await pool.query("UPDATE sessions SET status='idle' WHERE session_id='queue-session'")
    await service.tick()
    await service.tick()
    expect(sent).toHaveLength(1)
    await pool.query("UPDATE sessions SET status='idle' WHERE session_id='q-1'")
    await service.tick()
    await service.tick()
    expect(sent).toHaveLength(2)
    expect(new Set(sent.map(item => item.request_id)).size).toBe(2)
  })

  test('an expired dispatch becomes unknown even offline and only a matching receipt can resume it', async () => {
    await enqueue('a'); await enqueue('b')
    await service.tick()
    expect(sent).toHaveLength(1)
    online = false
    await pool.query(`UPDATE session_message_queues SET state=jsonb_set(state,'{items,0,started_at}','1')`)
    await service.tick()
    const state = await command('read')
    expect(state.blocked).toBe('execution_unresolved')
    expect(state.items[0].state).toBe('unknown')
    online = true
    await event('turn_status', { turn_id: 'turn-a', turn_status: 'running' })
    await event('turn_status', { turn_id: 'turn-a', turn_status: 'completed' })
    await event('queue_dispatch_started', { request_id: 'unrelated' })
    await service.tick()
    expect(sent).toHaveLength(1)
    await event('queue_dispatch_started', { request_id: sent[0].request_id })
    await service.tick()
    expect(sent.map(item => item.id)).toEqual(['a', 'b'])
  })

  test('restarts preserve order and require persisted execution evidence before next dispatch', async () => {
    await enqueue('a'); await enqueue('b')
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['a'])
    service = makeService()
    await service.tick()
    expect(sent).toHaveLength(1)
    await event('turn_status', { turn_id: 'turn-a', turn_status: 'running' })
    await event('turn_status', { turn_id: 'turn-a', turn_status: 'completed' })
    await service.tick(); expect(sent).toHaveLength(1)
    await new EventMaterializer({ pool }).materialize({ inboxId: 99701, userId, daemonId: 'queue-daemon', sessionId: 'queue-session', eventType: 'queue_dispatch_started', payload: { type: 'queue_dispatch_started', session_id: 'queue-session', request_id: sent[0].request_id } })
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['a', 'b'])
  })
  test('two scheduler instances and duplicate enqueues dispatch once', async () => {
    await Promise.all([enqueue('a'), enqueue('a')])
    await Promise.all([service.tick(), makeService().tick()])
    expect(sent.map(i => i.id)).toEqual(['a'])
  })
  test('concurrent reorder uses CAS and removed IDs remain idempotent', async () => {
    await enqueue('a'); const before = await enqueue('b')
    const results = await Promise.allSettled([
      command('reorder', { version: before.version, item_ids: ['b', 'a'] }),
      command('cancel', { version: before.version, item_id: 'a' }),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    let state = await command('read')
    if (state.items.some(i => i.id === 'a')) state = await command('cancel', { version: state.version, item_id: 'a' })
    await enqueue('a')
    expect((await command('read')).items.map(i => i.id)).toEqual(['b'])
  })
  test('stop holds the queue after an already-started dispatch without losing subsequent items', async () => {
    let release!: () => void, began!: () => void
    const started = new Promise<void>(r => { began = r })
    const barrier = new Promise<void>(r => { release = r })
    service = makeService(async (_user, _session, item) => { sent.push(item); began(); await barrier; return undefined })
    await enqueue('a'); await enqueue('b')
    const tick = service.tick(); await started
    const stop = service.hold(userId, 'queue-session')
    release(); await Promise.all([tick, stop])
    await event('turn_status', { turn_id: 'a', turn_status: 'running' })
    await event('queue_dispatch_started', { request_id: sent[0].request_id })
    await event('turn_status', { turn_id: 'a', turn_status: 'completed' })
    await service.tick()
    const state = await command('read')
    expect(state.blocked).toBe('stopped'); expect(state.items.map(i => i.id)).toEqual(['b']); expect(sent).toHaveLength(1)
  })
  test('offline mutations fail and offline scheduler preserves the queue', async () => {
    await enqueue('a'); online = false
    await expect(enqueue('b')).rejects.toThrow('daemon_offline')
    await service.tick(); expect(sent).toHaveLength(0)
    expect((await command('read')).items[0].state).toBe('pending')
    online = true; await service.tick(); expect(sent).toHaveLength(1)
  })
  test('rename cascades queue and deletion removes queued content', async () => {
    await enqueue('a')
    await renameOwnedDaemonSession(pool, { oldSessionId: 'queue-session', newSessionId: 'renamed', daemonId: 'queue-daemon', userId })
    expect((await service.command(userId, 'renamed', { action: 'read' })).items[0].id).toBe('a')
    await deleteSession(pool, 'renamed')
    expect((await pool.query('SELECT * FROM session_message_queues')).rows).toHaveLength(0)
  })
  test('drains more than one event page before deciding that a session is idle', async () => {
    await enqueue('a')
    await pool.query(`INSERT INTO events(session_id,event_type,payload) SELECT 'queue-session','turn_status',
      jsonb_build_object('turn_id','old-'||n,'turn_status','completed') FROM generate_series(1,500) n`)
    await event('turn_status', { turn_id: 'latest', turn_status: 'running' })
    await service.tick(); expect(sent).toHaveLength(0)
  })
  test('failed initial session can resume and removed capability does not prevent stop hold', async () => {
    await pool.query("UPDATE sessions SET status='error'")
    const queued = await enqueue('a')
    expect(queued.busy).toBe(false)
    await command('resume', { version: queued.version })
    await service.tick(); expect(sent).toHaveLength(1)
    await pool.query("UPDATE sessions SET capabilities='[]'")
    await service.hold(userId, 'queue-session')
    expect((await pool.query('SELECT state FROM session_message_queues')).rows[0].state.blocked).toBe('stopped')
  })
  const sessionStatus = async (status: string) => {
    await pool.query("UPDATE sessions SET status=$1 WHERE session_id='queue-session'", [status])
    await event('session_status', { status })
  }
  test.each(['adopted', 'between-events'])('recovers idle after initial busy snapshot (%s)', async scenario => {
    await sessionStatus('running')
    if (scenario === 'between-events') await event('turn_status', { turn_id: 't', turn_status: 'completed' })
    await enqueue('next')
    await service.tick()
    expect(sent).toHaveLength(0)
    await sessionStatus('idle')
    await service.tick()
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['next'])
  })
  test('reconciles an old snapshot with current idle without releasing a newly observed running turn', async () => {
    await sessionStatus('running')
    await enqueue('next')
    await pool.query("UPDATE sessions SET status='idle'")
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['next'])
  })
  test('old stop on empty queue cannot hold a later successful turn', async () => {
    await command('read')
    await service.hold(userId, 'queue-session')
    await event('turn_status', { turn_id: 'old', turn_status: 'interrupted' })
    await event('turn_status', { turn_id: 'now', turn_status: 'running' })
    await enqueue('follow')
    await event('turn_status', { turn_id: 'now', turn_status: 'completed' })
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['follow'])
  })
  test('stale stop from a previous deployment on an empty queue does not leak into enqueue', async () => {
    await command('read')
    await pool.query(`UPDATE session_message_queues SET state=jsonb_set(state,'{blocked}','"stopped"')`)
    await enqueue('new')
    await service.tick()
    expect(sent.map(i => i.id)).toEqual(['new'])
  })
  test('steers a pending item at most once and keeps other work queued until completion', async () => {
    await sessionStatus('running')
    await pool.query(`UPDATE sessions SET capabilities=capabilities || '["message_steer_v1"]'::jsonb`)
    await command('read')
    await event('turn_status', { turn_id:'current', turn_status:'running' })
    await enqueue('later')
    const q = await enqueue('now')
    const move = () => command('steer', { item_id:'now', version:q.version })
    await Promise.allSettled([move(),move()])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({id:'now',content:'task now',steer:true})
    await event('queue_dispatch_started', {request_id:sent[0].request_id})
    await service.tick()
    expect((await command('read')).items.map(i=>i.id)).toEqual(['later'])
    expect(sent).toHaveLength(1)
    await event('turn_status',{turn_id:'current',turn_status:'completed'})
    await sessionStatus('idle')
    await service.tick()
    expect(sent.map(i=>i.id)).toEqual(['now','later'])
  })
  test('direct steer checks capability, does not duplicate on retry and never silently starts a new turn', async () => {
    const sendNow = () => command('steer',{item_id:'now',content:'urgent'})
    await sessionStatus('running')
    await expect(sendNow()).rejects.toThrow('queue_unavailable')
    await pool.query(`UPDATE sessions SET capabilities=capabilities || '["message_steer_v1"]'::jsonb`)
    await sendNow()
    await sessionStatus('idle')
    await sendNow()
    expect(sent).toHaveLength(1)
    await event('user_message_receipt',{request_id:sent[0].request_id,status:'rejected',reason:'session_busy'})
    await service.tick()
    expect((await command('read')).items[0]).toMatchObject({state:'failed',content:'urgent'})
    await expect(command('steer',{item_id:'late',content:'too late'})).rejects.toThrow('queue_unavailable')
    expect(sent).toHaveLength(1)
  })
  test('a fresh idle after a missing terminal repairs a pending queue without replaying running work', async () => {
    await command('read')
    await event('turn_status', { turn_id:'original', turn_status:'running' })
    await sessionStatus('running')
    await enqueue('follow')
    await service.tick()
    expect(sent).toHaveLength(0)
    await sessionStatus('idle')
    await service.tick()
    expect(sent.map(item=>item.id)).toEqual(['follow'])
    await event('turn_status',{turn_id:'next',turn_status:'running'})
    await event('queue_dispatch_started',{request_id:sent[0].request_id})
    await enqueue('third')
    await sessionStatus('idle')
    await service.tick()
    expect(sent).toHaveLength(1)
    await event('turn_status',{turn_id:'next',turn_status:'completed'})
    await service.tick()
    expect(sent.map(item=>item.id)).toEqual(['follow','third'])
  })
  test('a stale idle before a newer start, and replays or child idles, cannot release a named turn', async () => {
    await command('read')
    await sessionStatus('idle')
    await event('turn_status',{turn_id:'latest',turn_status:'running'})
    await enqueue('next')
    await event('session_status',{status:'idle',resync:true})
    await event('session_status',{status:'idle',agent_id:'child'})
    await service.tick()
    expect(sent).toHaveLength(0)
  })
  test('an explicit hold with real work survives an idle snapshot',async () => {
    await sessionStatus('running')
    await enqueue('held')
    await service.hold(userId,'queue-session')
    await sessionStatus('idle')
    await service.tick()
    expect(sent).toHaveLength(0)
    expect((await command('read')).blocked).toBe('stopped')
  })
  test('F01 F02 F03 target required, queue lock failure aborts, private hold receipt precedes release', async () => {
    const socket=()=>{const sent:any[]=[];return {readyState:1,send:(s:string)=>sent.push(JSON.parse(s)),close:vi.fn(),sent}}
    const control=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,statement_timeout:1000})
    const router=new Router(control), daemon=socket(), client=socket(), peer=socket()
    const block=await pool.connect()
    try {
      await router.registerDaemon(daemon as any,{type:'register',daemon_id:'queue-daemon',hostname:'test',agents:[],capabilities:['targeted_interrupt_v1','input_receipt_v2'],active_session_ids:['queue-session']},userId)
      router.registerClient(client as any,userId)
      router.registerClient(peer as any,userId)
      router.startMessageQueue()
      await pool.query(`UPDATE sessions SET status='running', capabilities=capabilities || '["targeted_interrupt_v1","input_receipt_v2"]'::jsonb`)
      const stop=(expected_turn_id?:string)=>router.handleClientMessage(client as any,{type:'session_interrupt',session_id:'queue-session',
        interrupt_version:1,request_id:'stop-'+client.sent.length,expected_turn_id})
      await enqueue('a');await enqueue('b')
      await stop()
      expect((await command('read')).blocked).toBe('')
      await block.query('BEGIN')
      await block.query("SELECT pg_advisory_xact_lock(hashtextextended('queue-session',742))")
      await stop('T1')
      expect(client.sent.at(-1)).toMatchObject({code:'queue_hold_failed'})
      expect(daemon.sent.filter(m=>m.type==='session_interrupt')).toHaveLength(0)
      await block.query('ROLLBACK')
      await stop('T1')
      expect(daemon.sent.filter(m=>m.type==='session_interrupt')).toMatchObject([{expected_turn_id:'T1'}])
      expect(client.sent.at(-1)).toMatchObject({type:'session_interrupt_receipt',status:'forwarded',queue_hold:'held',remaining:2,queue_version:3})
      expect(peer.sent.some(m=>m.type==='session_interrupt_receipt')).toBe(false)
      expect(await service.hold(userId,'queue-session')).toMatchObject({queue_hold:'already_held',queue_version:3})
      expect((await command('read')).manual_hold).toBe(true)
      await sessionStatus('idle')
      await service.tick()
      expect(sent).toHaveLength(0)
    } finally {
      await block.query('ROLLBACK');block.release()
      router.stop();await control.end()
    }
  })
  test('interrupt reaches the daemon even when the history table cannot be read', async () => {
    const socket = () => {
      const sent: any[] = []
      return { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: vi.fn(), sent }
    }
    const control = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, statement_timeout: 1000 })
    const router = new Router(control), daemon = socket(), client = socket()
    const blocker = await pool.connect()
    try {
      await router.registerDaemon(daemon as any, { type: 'register', daemon_id: 'queue-daemon',
        hostname: 'test', agents: [], active_session_ids: ['queue-session'] }, userId)
      router.registerClient(client as any, userId)
      await sessionStatus('running')
      await enqueue('retained')
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE events IN ACCESS EXCLUSIVE MODE')
      router.startMessageQueue()
      await router.handleClientMessage(client as any, {
        type: 'session_interrupt', session_id: 'queue-session', request_id: 'interrupt-busy-history',
      })
      expect(daemon.sent).toContainEqual(expect.objectContaining({ type: 'session_interrupt', session_id: 'queue-session' }))
      expect(client.sent.some(frame => frame.type === 'error')).toBe(false)
      expect((await pool.query('SELECT state FROM session_message_queues')).rows[0].state.blocked).toBe('stopped')
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
      router.stop()
      await control.end()
    }
  })

  test('router admits queue dispatch and steer, and rejects client-supplied queue flags', async () => {
    const socket = () => { const sent: any[] = []; return { readyState: 1, send: vi.fn((raw: string) => sent.push(JSON.parse(raw))), close: vi.fn(), _sent: sent } }
    const router = new Router(pool), daemon = socket(), client = socket()
    await router.registerDaemon(daemon as any, { type: 'register', daemon_id: 'queue-daemon', hostname: 'test', agents: [], supports_quota_grant: true }, userId)
    router.registerClient(client as any, userId)
    router.startMessageQueue()
    try {
      await router.handleClientMessage(client as any, { type: 'message_queue', session_id: 'queue-session', request_id: 'caps', action: 'read' })
      expect(client._sent).toContainEqual(expect.objectContaining({type:'message_queue_state',request_id:'caps',queue_lookup_v1:true}))
      await router.handleClientMessage(client as any, { type: 'message_queue', session_id: 'queue-session', request_id: 'enqueue', item_id: 'a', action: 'enqueue', content: 'queued prompt' })
      expect(client._sent).toContainEqual(expect.objectContaining({ type: 'message_queue_state', request_id: 'enqueue', items: [expect.objectContaining({ id: 'a' })] }))
      await vi.waitFor(() => expect(daemon._sent.filter(m => m.type === 'user_message')).toHaveLength(1), { timeout: 5000 })
      expect(daemon._sent.find(m => m.type === 'user_message')).toEqual(expect.objectContaining({ queue_dispatch: true, content: 'queued prompt', quota_grant: expect.any(Object) }))
      const running = daemon._sent.find(m => m.type === 'user_message')
      await pool.query(`UPDATE sessions SET capabilities=capabilities || '["message_steer_v1"]'::jsonb`)
      await event('queue_dispatch_started', { request_id: running.request_id })
      await event('turn_status', { turn_id: 'active-turn', turn_status: 'running' })
      await sessionStatus('running')
      await router.handleClientMessage(client as any, { type: 'message_queue', session_id: 'queue-session',
        request_id: 'urgent', item_id: 'urgent', action: 'steer', content: 'add detail' })
      expect(daemon._sent).toContainEqual(expect.objectContaining({
        type: 'user_message', content: 'add detail', queue_dispatch: true, queue_steer: true,
        queue_turn_id: 'active-turn', quota_grant: expect.any(Object),
      }))
      await router.handleClientMessage(client as any, { type: 'user_message', session_id: 'queue-session',
        content: 'direct', request_id: 'direct', msg_id: 'direct', queue_dispatch: true, queue_steer: true })
      expect(daemon._sent.filter(m => m.type === 'user_message')).toHaveLength(2)
      expect(client._sent).toContainEqual(expect.objectContaining({ request_id: 'direct', reason: 'invalid_request' }))
    } finally { router.stop() }
  })
})

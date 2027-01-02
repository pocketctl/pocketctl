// Disposable PG16 only. No application identities, SQL text or data in output.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import pg from 'pg'
import { createRelayPools, warmPilotPools, closeRelayPools } from '../db-pools.ts'
import { observePool } from './pool-trace.ts'

const { PROBE_DB: database, PROBE_PASSWORD: password } = process.env
assert.match(database, /^pool_probe_[a-f0-9]{12}$/)
assert.match(password, /^[a-f0-9]{48}$/)
const log = (x) => console.log(JSON.stringify(x))
const ms = (start) => Math.round((performance.now() - start) * 100) / 100
let stage = 'warm',
  stalled = 1,
  peak = 0
const sockets = [],
  samples = []
class MeasuredClient extends pg.Client {
  constructor(options) {
    // pg-pool stores the password as a non-enumerable property. Observe
    // the driver's own socket without spreading or logging the options.
    super(options)
    const socket = this.connection.stream
    const query = options.application_name === 'pocketctl-relay-query'
    const paused = query && stalled > 0
    if (paused) {
      stalled--
      socket.pause()
    }
    const record = { stage, query, paused, tcpMs: null, readyMs: null }
    sockets.push(record)
    const start = performance.now()
    socket.once('connect', () => {
      record.tcpMs = ms(start)
    })
    this.once('connect', () => {
      record.readyMs = ms(start)
    })
  }
}
const pools = createRelayPools(
  { host: '127.0.0.1', port: 59333, user: 'postgres', database, password, Client: MeasuredClient },
  { POCKETCTL_PILOT_POOL_RESERVE: '1' },
)
const { query, control, ingest } = pools
for (const [name, pool] of Object.entries(pools)) {
  observePool(pool, name, (e) => {
    peak = Math.max(
      peak,
      Object.values(pools).reduce((n, p) => n + p.totalCount, 0),
    )
    if (e.error || e.phase === 'connect' || e.phase === 'remove') {
      samples.push({ stage, ...e })
      log({ stage, ...e })
    }
  })
}
const receipts = []
async function write(id) {
  const result = await ingest.query('insert into receipts values ($1) returning id', [id])
  assert.equal(result.rows[0]?.id, id)
  receipts.push(id)
}
// Lock only the probe's read table to hold an exact number of concurrent
// readers until observed on PG. The healthy and fault arms use the same gate.
async function readers(n, action) {
  const lock = await control.connect()
  let reads,
    released = false
  try {
    await lock.query('begin')
    await lock.query('lock table reads in access exclusive mode')
    reads = Promise.allSettled(
      Array.from({ length: n }, () => query.query('select pg_backend_pid() as pid from reads')),
    )
    let blocked = 0
    for (let i = 0; i < 60; i++) {
      const { rows } = await control.query(
        "select count(*)::int as n from pg_stat_activity where datname=current_database() and application_name='pocketctl-relay-query' and wait_event_type='Lock'",
      )
      blocked = rows[0].n
      if (blocked === n) break
      await sleep(25)
    }
    log({ stage, blocked, total: query.totalCount, idle: query.idleCount })
    assert.equal(blocked, n)
    await action()
    await lock.query('rollback')
    released = true
  } finally {
    lock.release(!released)
  }
  const replies = await reads
  assert.equal(
    new Set(
      replies.map((x) => {
        assert.equal(x.status, 'fulfilled')
        return x.value.rows[0].pid
      }),
    ).size,
    n,
  )
  log({ stage, readReplies: n })
}
let listener
try {
  await warmPilotPools(pools)
  const meta = (
    await control.query(
      "select current_database() as db,current_setting('server_version_num')::int as version",
    )
  ).rows[0]
  assert.equal(meta.db, database)
  assert.equal(Math.floor(meta.version / 10000), 16)
  const min = query.options.min
  assert.ok([5, 6, 7].includes(min))
  assert.equal(query.totalCount, min - 1)
  assert.equal(query.options.max, 8)
  assert.equal(query.options.connectionTimeoutMillis, 1000)
  await ingest.query('create table receipts(id int primary key); create table reads as select 1 as id')
  listener = await query.connect()
  await listener.query('listen probe_channel')
  stage = 'saturated'
  await readers(7, async () => {
    await assert.rejects(query.query('select 1'), /timeout exceeded when trying to connect/)
    assert.equal(query.waitingCount, 0)
    await write(1)
  })
  stage = 'idle'
  await sleep(11500)
  log({ stage, total: query.totalCount, idle: query.idleCount })
  assert.equal(query.totalCount, min)
  assert.equal(query.idleCount, min - 1)
  // The last reserved borrower should use an existing socket.
  // At min=5 this same load exercises the cold-timeout case below.
  if (min >= 6) {
    stage = min === 7 ? 'seventh-warm' : 'sixth-warm'
    await readers(min - 2, async () => {
      stalled = 1
      const before = sockets.length
      const result = await query.query('select 1 as ok')
      assert.equal(result.rows[0].ok, 1)
      assert.equal(sockets.length, before)
      assert.equal(stalled, 1)
      stalled = 0
      log({stage, reused:true})
    })
  }
  for (const fault of [true, false]) {
    stage = fault ? 'cold-timeout' : 'cold-ok'
    await readers(min - 1, async () => {
      assert.equal(query.totalCount, min)
      assert.equal(query.idleCount, 0)
      stalled = fault ? 1 : 0
      const extra = query.query('select 1 as ok')
      await Promise.all([
        fault
          ? assert.rejects(extra, /Connection terminated due to connection timeout/)
          : extra.then((r) => assert.equal(r.rows[0].ok, 1)),
        control.query('select 1'),
        write(fault ? 2 : 3),
      ])
    })
  }
  const verified = (await query.query('select id from receipts order by id')).rows.map((r) => r.id)
  assert.deepEqual(receipts, [1, 2, 3])
  assert.deepEqual(verified, receipts)
  const failures = samples.filter((e) => e.error)
  assert.deepEqual(
    failures.map((e) => [e.stage, e.pool, e.phase, e.error]),
    [
      ['warm', 'query', 'connect', 'timeout'],
      ['saturated', 'query', 'queue', 'timeout'],
      ['cold-timeout', 'query', 'connect', 'timeout'],
    ],
  )
  const last = failures.at(-1)
  assert.deepEqual([last.totalAtStart, last.idleAtStart, last.backlogAtStart, last.limit], [min, 0, 0, 8])
  assert.equal(sockets.filter((x) => x.paused).length, 2)
  assert.ok(sockets.every((x) => x.tcpMs !== null && x.paused === (x.readyMs === null)))
  assert.ok(peak <= 28)
  log({ stage: 'verified', version: meta.version, peak, receipts, verified, pending: receipts.length - verified.length, sockets })
} finally {
  listener?.release()
  await closeRelayPools(pools)
}

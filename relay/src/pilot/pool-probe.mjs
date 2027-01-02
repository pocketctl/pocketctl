// A disposable PG16 database only. No Relay credentials or live configuration.
import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRelayPools, warmPilotPools, closeRelayPools } from '../db-pools.ts'
import { observePool } from './pool-trace.ts'

const [mode, rounds = 'fault'] = process.argv.slice(2)
const { PROBE_DB: database, PROBE_PASSWORD: password } = process.env
assert.ok(
  ['pilot', 'plain', 'reserve'].includes(mode) &&
    /^pool_probe_[a-f0-9]{12}$/.test(database) &&
    /^[a-f0-9]{48}$/.test(password),
)
const fault = rounds === 'fault'
const recovery = rounds === 'recovery'
if (recovery) assert.notEqual(mode, 'plain')
const count = recovery ? 2 : fault ? 6 : Number(rounds)
assert.ok(Number.isInteger(count) && count >= 1 && count <= 2000)
let blockNew = false
const pools = createRelayPools(
  {
    host: '127.0.0.1',
    port: 59333,
    database,
    user: 'postgres',
    password,
    // Delay handshake reads for *new* connections only. Leave all deadlines intact.
    stream() {
      const socket = new Socket()
      if (blockNew) socket.pause()
      return socket
    },
  },
  mode === 'plain'
    ? {}
    : mode === 'reserve'
      ? { POCKETCTL_PILOT_POOL_RESERVE: '1' }
      : { POCKETCTL_PILOT_LOCAL: '1' },
)
const log = (x) => console.log(JSON.stringify(x))
const delay = monitorEventLoopDelay({ resolution: 30 })
let stage = 'startup',
  tick = 0,
  peak = 0,
  locks = 0,
  failed = 0,
  peakTotal = 0
const pending = new Set()
const series = new Map()
function sample(key, ms) {
  if (!series.has(key)) series.set(key, [])
  series.get(key).push(ms)
}
function report() {
  return Object.fromEntries(
    [...series].map(([key, values]) => {
      values.sort((a, b) => a - b)
      return [key, { n: values.length, p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) }]
    }),
  )
}
const total = () => Object.values(pools).reduce((n, p) => n + p.totalCount, 0)
for (const [key, pool] of Object.entries(pools)) {
  observePool(pool, key, (e) => {
    peakTotal = Math.max(peakTotal, total())
    if (['connect', 'checkout', 'queue', 'transaction', 'remove'].includes(e.phase) || e.error) {
      sample([stage, key, e.phase, e.error || 'ok'].join('.'), e.ms)
      if (e.error) log({ stage, tick, ...e, lag: Math.round(delay.max / 1e6) })
    }
  })
}
async function write() {
  const client = await pools.ingest.connect()
  let broken = false
  try {
    await client.query('begin')
    await client.query('insert into probe(id) select * from unnest($1::int[]) on conflict do nothing', [
      [...pending],
    ])
    await client.query('commit')
    pending.clear()
  } catch (err) {
    try {
      await client.query('rollback')
    } catch {
      broken = true
    }
    throw err
  } finally {
    client.release(broken)
  }
}
// Faults are confined to the ephemeral database created by pool-probe.sh.
async function recover() {
  stage = 'idle-loss'
  const pid = (await pools.ingest.query('select pg_backend_pid() as pid')).rows[0].pid
  const lost = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('no idle loss event')), 5000)
    pools.ingest.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  const killed = await pools.control.query(
    "select pg_terminate_backend(pid) as stopped from pg_stat_activity where pid=$1 and datname=current_database() and application_name='pocketctl-relay-ingest' and state='idle'",
    [pid],
  )
  assert.equal(killed.rows[0]?.stopped, true)
  await lost
  const next = (await pools.ingest.query('select pg_backend_pid() as pid')).rows[0].pid
  assert.notEqual(next, pid)
  log({ stage, reconnected: true })

  stage = 'saturated'
  const clients = []
  try {
    for (let i = 0; i < 4; i++) clients.push(await pools.control.connect())
    await assert.rejects(pools.control.connect(), /timeout exceeded when trying to connect/)
    assert.equal(pools.control.waitingCount, 0)
  } finally {
    for (const c of clients) c.release()
  }
  await pools.control.query('select 1')
  log({ stage, rejected: 1, recovered: true })

  stage = 'lock'
  const blocker = await pools.query.connect()
  let rolledBack = false
  try {
    await blocker.query('begin')
    await blocker.query('lock table probe in access exclusive mode')
    const waiting = pools.ingest.query('select count(*) from probe').then(
      () => true,
      () => false,
    )
    let blocked = false
    for (let i = 0; i < 20 && !blocked; i++) {
      const reply = await pools.control.query(
        "select exists(select from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and application_name='pocketctl-relay-ingest') as blocked",
      )
      blocked = reply.rows[0].blocked
      if (!blocked) await sleep(25)
    }
    assert.ok(blocked)
    await blocker.query('rollback')
    rolledBack = true
    assert.equal(await waiting, true)
    log({ stage, blocked, recovered: true })
  } finally {
    blocker.release(!rolledBack)
  }
}
const at = Date.now()
try {
  const meta = (
    await pools.ingest.query(
      "select current_database() as db,current_setting('server_version_num')::int as version",
    )
  ).rows[0]
  assert.equal(meta.db, database)
  assert.equal(Math.floor(meta.version / 10000), 16)
  await pools.ingest.query('create table probe(id int primary key)')
  await warmPilotPools(pools)
  const limits = Object.values(pools).map((p) => [
    p.options.max,
    p.options.min,
    p.options.connectionTimeoutMillis,
    p.options.idleTimeoutMillis,
  ])
  log({ mode, version: meta.version, limits })
  assert.deepEqual(
    limits.map(([max, , timeout]) => [max, timeout]),
    [
      [4, 200],
      [8, 500],
      [8, 1000],
      [8, 1000],
    ],
  )
  if (recovery) await recover()
  delay.enable()
  for (tick = 1; tick <= count; tick++) {
    stage = fault ? (tick === 5 ? 'blocked' : tick === 6 ? 'recovery' : 'base') : 'natural'
    blockNew = stage === 'blocked'
    pending.add(tick)
    const idle = Object.values(pools).map((p) => p.idleCount)
    const res = await Promise.allSettled([
      pools.control.query('select 1'),
      write(),
      ...Array.from({ length: tick % 3 ? 1 : 4 }, () =>
        pools.query.query(
          "select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
        ),
      ),
    ])
    blockNew = false
    const errors = res.filter((x) => x.status === 'rejected').length
    failed += errors
    const lockSamples = res.slice(2).flatMap((x) => (x.status === 'fulfilled' ? [x.value.rows[0].n] : []))
    const lag = Math.round(delay.max / 1e6)
    sample('loop', lag)
    peak = Math.max(peak, pending.size)
    locks = Math.max(locks, ...lockSamples)
    log({
      stage,
      tick,
      idle,
      errors,
      pending: pending.size,
      lag,
      locks: lockSamples.length ? Math.max(...lockSamples) : null,
    })
    delay.reset()
    if (tick < count) await sleep(tick % 4 === 0 ? 11500 : 2400)
  }
  stage = 'verify'
  const row = (
    await pools.query.query(
      'select count(*)::int as n,count(distinct id)::int as unique,min(id),max(id) from probe',
    )
  ).rows[0]
  log({
    mode,
    count,
    elapsed: Date.now() - at,
    failed,
    peak,
    pending: pending.size,
    peakTotal,
    locks,
    row,
    report: report(),
  })
  assert.deepEqual(row, { n: count, unique: count, min: 1, max: count })
  assert.equal(pending.size, 0)
  assert.ok(peakTotal <= 28)
  if (failed) process.exitCode = 3
} finally {
  delay.disable()
  await closeRelayPools(pools)
}

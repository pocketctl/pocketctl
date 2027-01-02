// Isolated PG16 only. Real heartbeat DB path, synthetic application tables.
// Work is started on a fixed cadence. Never delay sockets, hold test locks,
// replay failed operations or cache an authorization result.
import assert from 'node:assert/strict'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setImmediate as nextTask, setTimeout as sleep } from 'node:timers/promises'
import { isTokenRevokedWithTimeout, updateHeartbeat } from '../db.ts'
import { createRelayPools, warmPilotPools, closeRelayPools } from '../db-pools.ts'
import { observePool } from './pool-trace.ts'

const { PROBE_DB: database, PROBE_PASSWORD: password } = process.env
const seconds = Number(process.argv[4] ?? 65)
const density = process.argv[5] === 'density'
assert.ok(process.argv[5] === undefined || density)
assert.match(database, /^pool_probe_[a-f0-9]{12}$/)
assert.match(password, /^[a-f0-9]{48}$/)
assert.ok(Number.isInteger(seconds) && seconds >= 30 && seconds <= 5400)
const pools = createRelayPools(
  { host: '127.0.0.1', port: 59333, user: 'postgres', database, password },
  { POCKETCTL_PILOT_POOL_RESERVE: '1' },
)
const { control, query, ingest, worker } = pools
const log = (x) => console.log(JSON.stringify(x))
const loop = monitorEventLoopDelay({ resolution: 20 })
const series = new Map(),
  failures = [],
  receipts = [],
  tasks = new Set()
let stage = 'warm',
  peak = 0,
  waiting = 0,
  liveWaiting = 0,
  tick = 0,
  maxLocked = 0,
  maxGap = 0,
  previous
function sample(key, value) {
  if (!series.has(key)) series.set(key, [])
  series.get(key).push(value)
}
const elapsed = (at) => Math.round(performance.now() - at)
function summary() {
  return Object.fromEntries(
    [...series].map(([k, a]) => {
      a.sort((x, y) => x - y)
      return [k, { n: a.length, p95: a[Math.ceil(a.length * 0.95) - 1], max: a.at(-1) }]
    }),
  )
}
for (const [name, pool] of Object.entries(pools)) {
  observePool(pool, name, (e) => {
    peak = Math.max(
      peak,
      Object.values(pools).reduce((n, p) => n + p.totalCount, 0),
    )
    waiting = Math.max(waiting, e.waiting)
    if (stage === 'live') liveWaiting = Math.max(liveWaiting, e.waiting)
    sample([stage, name, e.phase, e.error || 'ok'].join('.'), e.ms)
    if (e.error || e.phase === 'connect' || e.phase === 'remove')
      log({ stage, tick, ...e, loopMs: Math.round(loop.max / 1e6) })
  })
}
function run(op, fn) {
  const start = performance.now(),
    slot = tick
  const job = fn().then(
    () => sample(op, elapsed(start)),
    () => {
      failures.push({ op, tick: slot, at: Date.now(), ms: elapsed(start) })
      log({ failure: failures.at(-1) })
    },
  )
  tasks.add(job)
  job.finally(() => tasks.delete(job))
  return job
}
// R5.3 observed query acquisitions per 100 ms in three high-volume
// seconds. These are separate from the 7/8-way concurrency peaks.
const profiles = new Map([
  [11, { lanes: 2, transactions: 5, bins: [32, 47, 48, 45, 50, 9, 0, 0, 2, 0] }],
  [31, { lanes: 3, transactions: 7, bins: [5, 26, 29, 28, 13, 17, 5, 3, 0, 0] }],
  [51, { lanes: 3, transactions: 4, bins: [0, 0, 0, 12, 17, 29, 32, 29, 40, 48] }],
])
if (density) assert.ok(seconds >= 55)
async function readUsage(i) {
  return query.query('select sum(tokens) from usage_sample where id <= $1', [500 - i])
}
async function readTransaction() {
  const c = await query.connect()
  try {
    await c.query('begin read only')
    await c.query('select sum(tokens) from usage_sample')
    await c.query('commit')
  } catch (e) {
    await c.query('rollback')
    throw e
  } finally {
    c.release()
  }
}
async function replayReads(slot, { lanes, transactions, bins }) {
  const start = performance.now()
  let launched = 0,
    withinSecond = 0
  for (const [i, count] of bins.entries()) {
    if (!count) continue
    const due = i * 100 - elapsed(start)
    if (due > 0) await sleep(due)
    let left = count
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        while (left > 0) {
          left--
          if (elapsed(start) < 1000) withinSecond++
          const id = launched++
          await run('pageRead', id < transactions ? readTransaction : () => readUsage(id))
        }
      }),
    )
  }
  log({ slot, lanes, launched, withinSecond, elapsedMs: elapsed(start) })
}
async function heartbeat(host) {
  const revoked = await isTokenRevokedWithTimeout(control, host, 1000)
  assert.equal(revoked, false)
  await updateHeartbeat(control, host, host)
}
async function pollTeam() {
  const c = await control.connect()
  try {
    await c.query('begin')
    await c.query('select id from jobs where pending order by id for update skip locked limit 20')
    await c.query('commit')
  } catch (e) {
    await c.query('rollback')
    throw e
  } finally {
    c.release()
  }
}
let listener
try {
  const meta = (
    await query.query("select current_database() as db,current_setting('server_version_num')::int as version")
  ).rows[0]
  assert.equal(meta.db, database)
  assert.equal(Math.floor(meta.version / 10000), 16)
  await query.query(`
    create table revoked_tokens(jti text primary key);
    create table daemons(daemon_id text primary key,registration_id text,status text,last_heartbeat timestamptz);
    insert into daemons values ('a','a','online',null),('b','b','online',null);
    create table jobs(id int primary key,pending boolean);
    create table receipts(id int primary key);
    create table usage_sample as select i as id,i%11 as tokens from generate_series(1,500) i;
    create table quota_policy_current(singleton boolean,revision integer);
    insert into quota_policy_current values(true,1)`)
  await warmPilotPools(pools)
  listener = await query.connect()
  await listener.query('listen probe_channel')
  log({
    version: meta.version,
    seconds,
    limits: Object.values(pools).map((p) => [
      p.options.min,
      p.options.max,
      p.options.connectionTimeoutMillis,
      p.options.idleTimeoutMillis,
    ]),
  })
  stage = 'live'
  loop.enable()
  const start = performance.now()
  for (let i = 1; i <= seconds; i++) {
    await sleep(Math.max(0, i * 1000 - elapsed(start)))
    tick = i
    const id = tick
    const burst = tick % 20 === 10
    if (tick % 10 === 0) {
      const now = performance.now()
      if (previous) maxGap = Math.max(maxGap, Math.round(now - previous))
      previous = now
      log({
        tick,
        at: Date.now(),
        idle: [control.idleCount, query.idleCount],
        loopMs: Math.round(loop.max / 1e6),
      })
      sample('loop', Math.round(loop.max / 1e6))
      loop.reset()
    }
    run('queue', () => control.query('select id from jobs where pending order by id limit 101'))
    if (tick % 2 === 0 && tick % 40 !== 10) run('team', pollTeam)
    // Pollers and inbound heartbeats originate on different turns of the
    // event loop. Dispatch queued checkouts before the heartbeat pair.
    if (tick % 10 === 0) {
      await nextTask()
      run('heartbeatA', () => heartbeat('a'))
      run('heartbeatB', () => heartbeat('b'))
      run('receipt', async () => {
        const r = await ingest.query('insert into receipts values($1) returning id', [id])
        assert.equal(r.rows[0].id, id)
        receipts.push(id)
      })
    }
    const profile = density && profiles.get(tick)
    if (profile) run('pageWindow', () => replayReads(id, profile))
    else for (let i = 0; i < (burst ? (tick % 40 === 10 ? 5 : 6) : 1); i++) run('usage', () => readUsage(i))
    if (burst) await nextTask()
    if (tick % 5 === 0)
      run('quota', () => query.query('select revision from quota_policy_current where singleton'))
    run('lockSample', async () => {
      const r = await worker.query(
        "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
      )
      maxLocked = Math.max(maxLocked, r.rows[0].n)
    })
  }
  await Promise.all(tasks)
  loop.disable()
  const duration = elapsed(start)
  stage = 'verify'
  const rows = (await query.query('select id from receipts order by id')).rows.map((r) => r.id)
  assert.deepEqual(
    rows,
    receipts.sort((a, b) => a - b),
  )
  const pending = Math.floor(seconds / 10) - rows.length
  const updated = (
    await query.query('select count(*)::int as n from daemons where last_heartbeat is not null')
  ).rows[0].n
  assert.equal(updated, 2)
  await query.query("insert into revoked_tokens values ('a')")
  assert.equal(await isTokenRevokedWithTimeout(control, 'a', 1000), true)
  assert.equal(await isTokenRevokedWithTimeout(control, 'b', 1000), false)
  log({
    duration,
    peak,
    waiting,
    liveWaiting,
    maxLocked,
    maxGap,
    updated,
    verified: rows.length,
    pending,
    errors: failures.length,
    report: summary(),
  })
  assert.ok(peak <= 28)
  if (failures.length || pending) process.exitCode = 3
} finally {
  loop.disable()
  listener?.release()
  await closeRelayPools(pools)
}

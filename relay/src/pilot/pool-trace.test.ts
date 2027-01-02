import { EventEmitter } from 'node:events'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { observePool, pilotPoolTrace } from './pool-trace.js'

test('three queue deadlines with a spare budget do not turn later reuse into new connections', async () => {
  // Real pg-pool scheduler, controlled handshake completion. No network or SQL.
  const waiting: Array<() => void> = []
  let created = 0
  class Client extends EventEmitter {
    _queryable = true
    query() {}
    connect(done: () => void) {
      if (++created === 1) done()
      else waiting.push(done)
    }
    end(done: () => void) {
      done()
    }
  }
  const samples: Parameters<Parameters<typeof observePool>[2]>[0][] = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const pool = observePool(
    new pg.Pool({
      Client: Client as unknown as pg.PoolConfig['Client'],
      max: 8,
      connectionTimeoutMillis: 1000,
    }),
    'query',
    (e) => samples.push(e),
  )
  const held: pg.PoolClient[] = []
  try {
    const seed = await pool.connect()
    seed.release()
    const first = pool.connect()
    const late = Promise.allSettled([pool.connect(), pool.connect(), pool.connect()])
    // All four see the same idle socket. Delay nextTick before the driver
    // dequeues and opens the other three, so queue deadlines expire first.
    vi.advanceTimersByTime(250)
    held.push(await first)
    expect(waiting).toHaveLength(3)
    expect(pool.totalCount).toBe(4)
    expect(pool.waitingCount).toBe(0)
    vi.advanceTimersByTime(750)
    expect((await late).map((x) => x.status)).toEqual(['rejected', 'rejected', 'rejected'])
    const timeouts = samples.filter((e) => e.phase === 'queue')
    expect(timeouts.map((e) => e.backlogAtStart)).toEqual([1, 2, 3])
    for (const e of timeouts)
      expect(e).toMatchObject({ idleAtStart: 1, totalAtStart: 1, limit: 8, error: 'timeout', waiting: 0 })
    for (const done of waiting) done()
    expect(pool.idleCount).toBe(3)
    expect(samples.filter((e) => e.phase === 'lateRelease')).toHaveLength(3)
    held.push(await pool.connect())
    expect(samples.at(-1)?.phase).toBe('checkout')
    expect(samples.filter((e) => e.phase === 'connect')).toHaveLength(1)
  } finally {
    for (const c of held) c.release()
    await pool.end()
    vi.useRealTimers()
  }
})

test('checkout trace separates the last sample from timer lateness during the acquisition', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const report = vi.spyOn(console, 'info').mockImplementation(() => {})
  const pool = new pg.Pool()
  let reject!: (err: Error) => void
  pool.connect = (() =>
    new Promise((_, fail) => {
      reject = fail
    })) as typeof pool.connect
  const tick = (at: number) => {
    now = at
    vi.advanceTimersByTime(100)
  }
  const timeout = async (pending: Promise<pg.PoolClient>) => {
    reject(Error('Connection terminated due to connection timeout'))
    await expect(pending).rejects.toThrow('connection timeout')
    return JSON.parse(report.mock.calls.at(-1)![1])
  }
  try {
    pilotPoolTrace(pool, 'query', true)
    tick(900) // old delay outside the acquisition
    const first = pool.connect()
    tick(1350)
    tick(1458)
    expect(await timeout(first)).toMatchObject({
      phase: 'connect',
      loopDelayMs: 8,
      acquisitionLoopPeakMs: 350,
    })
    const second = pool.connect()
    now += 250 // deadline callback runs before the next sampler tick
    expect(await timeout(second)).toMatchObject({ acquisitionLoopPeakMs: 150 })
    const third = pool.connect()
    for (let i = 0; i < 40; i++) tick(now + 100)
    expect(await timeout(third)).toMatchObject({ acquisitionLoopPeakMs: null })
  } finally {
    await pool.end()
    report.mockRestore()
    clock.mockRestore()
    vi.useRealTimers()
  }
})

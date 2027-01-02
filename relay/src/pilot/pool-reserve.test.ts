import { expect, test, vi } from 'vitest'
import { createRelayPools, warmPilotPools, closeRelayPools } from '../db-pools.js'

test.each([{}, { POCKETCTL_PILOT_POOL_RESERVE: '0' }, { POCKETCTL_PILOT_REMOTE_READ: '1' }])(
  'plain defaults never retain or preconnect',
  async (env) => {
    const pools = createRelayPools({} as any, env)
    try {
      const connect = vi.fn()
      for (const p of Object.values(pools)) {
        expect(p.options.min).toBe(0)
        p.connect = connect
      }
      await warmPilotPools(pools)
      expect(connect).not.toHaveBeenCalled()
    } finally {
      await closeRelayPools(pools)
    }
  },
)

test.each(['POCKETCTL_PILOT_LOCAL', 'POCKETCTL_PILOT_POOL_RESERVE'])(
  'explicit %s keeps one ingest socket with unchanged limits',
  async (flag) => {
    const pools = createRelayPools({} as any, { [flag]: '1', DB_CONTROL_POOL_MAX: '1' })
    try {
      expect(pools.control.options).toMatchObject({ min: 1, max: 1, connectionTimeoutMillis: 200 })
      expect(pools.ingest.options).toMatchObject({ min: 1, max: 8, connectionTimeoutMillis: 500 })
      const queryMin = flag === 'POCKETCTL_PILOT_POOL_RESERVE' ? 7 : 5
      expect(pools.query.options).toMatchObject({ min: queryMin, max: 8, connectionTimeoutMillis: 1000 })
      expect(pools.worker.options).toMatchObject({ min: 0, max: 8, connectionTimeoutMillis: 1000 })
      const release = vi.fn()
      const connect = vi.fn().mockRejectedValueOnce(new Error('cold')).mockResolvedValue({ release })
      pools.control.connect = connect
      pools.ingest.connect = connect
      pools.query.connect = connect
      await warmPilotPools(pools)
      expect(connect).toHaveBeenCalledTimes(queryMin + 2)
      expect(release).toHaveBeenCalledTimes(queryMin + 1)
    } finally {
      await closeRelayPools(pools)
    }
  },
)
test('rejects total and single overspend before warming', () => {
  for (const invalid of [{ DB_POOL_TOTAL_MAX: '27' }, { DB_POOL_SINGLE_MAX: '7' }])
    expect(() => createRelayPools({} as any, { POCKETCTL_PILOT_POOL_RESERVE: '1', ...invalid })).toThrow(
      /exceeds/,
    )
})

test('a lost idle pilot client is reported without dumping connection details or terminating Relay', async () => {
  const pools = createRelayPools({} as any, { POCKETCTL_PILOT_POOL_RESERVE: '1' })
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const error = Object.assign(Error('sensitive details'), { code: '57P01' })
    expect(() => pools.ingest.emit('error', error)).not.toThrow()
    expect(report).toHaveBeenCalledTimes(1)
    const text = JSON.stringify(report.mock.calls)
    expect(text).toContain('ingest')
    expect(text).toContain('57P01')
    expect(text).not.toContain('sensitive')
    expect(pools.ingest.totalCount).toBe(0)
  } finally {
    report.mockRestore()
    await closeRelayPools(pools)
  }
})

test('the extra pilot read is clamped to a smaller query budget', async () => {
  const pools = createRelayPools({} as any, { POCKETCTL_PILOT_POOL_RESERVE: '1', DB_QUERY_POOL_MAX: '3' })
  try {
    expect(pools.query.options).toMatchObject({ min: 3, max: 3, connectionTimeoutMillis: 1000 })
  } finally {
    await closeRelayPools(pools)
  }
})

test('explicit paired trial covers two heartbeats and one poll with headroom for cold overflow', async () => {
  const pools = createRelayPools({} as any, { POCKETCTL_PILOT_POOL_RESERVE: '1' })
  try {
    const connect = vi.fn().mockResolvedValue({ release: vi.fn() })
    for (const pool of Object.values(pools)) pool.connect = connect
    await warmPilotPools(pools)
    expect(
      Object.values(pools).map((p) => [
        p.options.min,
        p.options.max,
        p.options.connectionTimeoutMillis,
        p.options.idleTimeoutMillis,
      ]),
    ).toEqual([
      [3, 4, 200, 10000],
      [1, 8, 500, 10000],
      [7, 8, 1000, 10000],
      [0, 8, 1000, 10000],
    ])
    expect(connect).toHaveBeenCalledTimes(11)
  } finally {
    await closeRelayPools(pools)
  }
})

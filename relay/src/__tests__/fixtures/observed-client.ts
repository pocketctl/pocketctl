import type pg from 'pg'

// Count outstanding queries per checked-out client, not across independent
// pool connections. Keep the real SQL and driver behavior for this test.
export function observeTransactionQueries(pool: pg.Pool) {
  let peak = 0
  const observed = { connect: async () => {
    const client = await pool.connect()
    let active = 0
    return {
      release: () => client.release(),
      query: async (sql: string, args?: unknown[]) => {
        peak = Math.max(peak, ++active)
        try { return await client.query(sql, args) } finally { active-- }
      },
    }
  } } as unknown as pg.Pool
  return { pool: observed, get peak() { return peak } }
}

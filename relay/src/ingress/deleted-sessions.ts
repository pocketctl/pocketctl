import type pg from 'pg'

// Independent of the materializer's exclusive session fence: live ingress and
// materialization may proceed together. Only deletion needs exclusive custody.
const orderedKeys = `SELECT DISTINCT hashtextextended('purge-ingress:' || sid,0) AS key
  FROM unnest($1::text[]) sid ORDER BY key`

export async function lockPurgeIngress(db: Pick<pg.PoolClient,'query'>, ids: string[]) {
  await db.query(`SELECT pg_advisory_xact_lock(key) FROM (${orderedKeys}) ids`, [ids])
}

export async function retiredIngressSessions(db: Pick<pg.PoolClient,'query'>, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  await db.query(`SELECT pg_advisory_xact_lock_shared(key) FROM (${orderedKeys}) ids`, [ids])
  // Read in a fresh READ COMMITTED statement after acquiring the fence.
  const result = await db.query<{session_id:string}>('SELECT session_id FROM deleted_sessions WHERE session_id=ANY($1::varchar[])', [ids])
  return new Set(result.rows.map(row => row.session_id))
}

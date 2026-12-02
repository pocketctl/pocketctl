import type pg from 'pg'

type Stage = 'revoke_usage' | 'delete_events'
interface PurgePage { cursor: string | null; picked: number; affected: number }

export function isPurgeStatementTimeout(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === '57014'
    && /statement timeout/i.test(error.message)
}

export class PurgePageFailure extends Error {
  readonly code: string | undefined
  constructor(readonly stage: Stage, readonly pageSize: number, cause: unknown) {
    super(`Lifecycle purge page failed at ${stage}`, { cause })
    const sqlstate = (cause as { code?: unknown } | null)?.code
    this.code = typeof sqlstate === 'string' && /^[0-9A-Z]{5}$/.test(sqlstate) ? sqlstate : undefined
  }
}

// All pages share the caller's transaction, session fences, usage lock and
// deletion journal. Only the current page is retried after a statement timeout.
async function runPurgePages(db: pg.PoolClient, stage: Stage, query: string, parameters: unknown[]) {
  let cursor: string | null = null
  let pageSize = 512
  const sql = query + `
    SELECT (SELECT max(key)::text FROM page) AS cursor,
           (SELECT count(*)::int FROM page) AS picked,
           (SELECT count(*)::int FROM changed) AS affected`
  for (;;) {
    await db.query('SAVEPOINT lifecycle_purge_page')
    try {
      const result: pg.QueryResult<PurgePage> = await db.query(sql, [...parameters, cursor, pageSize])
      const page = result.rows[0]
      if (page.picked !== page.affected) throw new Error('Lifecycle purge page did not process all rows')
      await db.query('RELEASE SAVEPOINT lifecycle_purge_page')
      if (page.picked < pageSize) return
      cursor = page.cursor
    } catch (error) {
      if (!isPurgeStatementTimeout(error) || pageSize === 1) throw new PurgePageFailure(stage, pageSize, error)
      await db.query('ROLLBACK TO SAVEPOINT lifecycle_purge_page')
      await db.query('RELEASE SAVEPOINT lifecycle_purge_page')
      pageSize = Math.max(1, Math.floor(pageSize / 2))
    }
  }
}

export async function deleteSessionEvents(db: pg.PoolClient, sessionId: string, paged: boolean) {
  if (!paged) {
    await db.query('DELETE FROM events WHERE session_id = $1', [sessionId])
    return
  }
  await runPurgePages(db, 'delete_events', `
    WITH page AS MATERIALIZED (
      SELECT id AS key FROM events
      WHERE session_id=$1 AND ($2::bigint IS NULL OR id>$2)
      ORDER BY id LIMIT $3
    ), changed AS (
      DELETE FROM events e USING page WHERE e.id=page.key RETURNING e.id
    )`, [sessionId])
}

export async function revokeSessionUsageFacts(
  db: pg.PoolClient, sessionId: string, historicalIds: string[], ownerId: number | null, paged: boolean,
) {
  const scope = `(session_id=$1 OR (session_id=ANY($2::varchar[]) AND user_id=$3))
    AND session_attribution_revoked=false`
  const binding = [sessionId, historicalIds, ownerId]
  if (!paged) {
    await db.query(`UPDATE token_usage_facts SET session_attribution_revoked=true WHERE ${scope}`, binding)
    return
  }
  await runPurgePages(db, 'revoke_usage', `
    WITH page AS MATERIALIZED (
      SELECT fact_key AS key FROM token_usage_facts WHERE ${scope}
        AND ($4::text IS NULL OR fact_key>$4)
      ORDER BY fact_key LIMIT $5
    ), changed AS (
      UPDATE token_usage_facts f SET session_attribution_revoked=true
      FROM page WHERE f.fact_key=page.key RETURNING f.fact_key
    )`, binding)
}

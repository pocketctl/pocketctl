import type pg from 'pg'

type Database = Pick<pg.Pool, 'query'>

interface PendingGrant {
  ledger: 'message' | 'quota'
  id: string
  user_id: number
  daemon_id: string | null
  session_id: string
  expired: boolean
}

export interface ExpiredGrantIds {
  message: string[]
  quota: string[]
}

/** Look up both live and abandoned work. Even an old grant blocks if its
 * canonical session, owner or daemon cannot be verified by the caller. */
export async function readLifecycleGrants(
  db: Database, ids: string[], historicalIds: string[], owner: number | null,
  cutoff: string, lockRows: boolean,
): Promise<PendingGrant[]> {
  const lock = lockRows ? 'ORDER BY id FOR UPDATE' : ''
  const result = await db.query<PendingGrant>(`
    WITH messages AS (
     SELECT id, user_id, daemon_id,
            COALESCE(canonical_session_id,session_id) AS session_id, expires_at < $4::timestamptz AS expired
     FROM session_message_admissions
     WHERE state IN ('issued','uncertain') AND
       (session_id=ANY($1::varchar[]) OR canonical_session_id=ANY($1::varchar[]) OR session_aliases ?| $1::text[]
        OR (user_id=$3 AND (session_id=ANY($2::varchar[]) OR canonical_session_id=ANY($2::varchar[]))))
     ${lock}), reservations AS (
     SELECT id, user_id, daemon_id, session_id,
            resource='concurrent_session' AND operation IN ('create','resume') AND expires_at < $4::timestamptz AS expired
     FROM quota_reservations
     WHERE state IN ('pending','uncertain') AND
       (session_id=ANY($1::varchar[]) OR (session_id=ANY($2::varchar[]) AND user_id=$3))
     ${lock})
    SELECT 'message' AS ledger, * FROM messages UNION ALL SELECT 'quota', * FROM reservations`, [ids, historicalIds, owner, cutoff])
  return result.rows
}

/** The purge holds the account, session and grant locks. Keep a terminal
 * receipt for late daemon outcomes, and release the slot only on commit. */
export async function closeExpiredLifecycleGrants(db: Database, ids: ExpiredGrantIds): Promise<void> {
  if (ids.message.length) {
    await db.query(`UPDATE session_message_admissions
      SET state='completed', outcome=COALESCE(outcome,'session_expired'), completed_at=NOW()
      WHERE id=ANY($1::uuid[]) AND state IN ('issued','uncertain')`, [ids.message])
  }
  if (ids.quota.length) {
    await db.query(`UPDATE quota_reservations
      SET state='settled', settlement_reason='session_expired', settled_at=NOW()
      WHERE id=ANY($1::uuid[]) AND state IN ('pending','uncertain')`, [ids.quota])
  }
}

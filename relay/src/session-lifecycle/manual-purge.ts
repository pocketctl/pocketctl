import type pg from 'pg'
import { lockSessionMaterializationFence, nativeSessionFenceSet } from '../db.js'
import { acceptManualPurge, purgeTransaction } from './purge-slices.js'

// Authorize the explicit privacy request inside the transaction that seals the
// session. A daemon rename or ownership change must not retarget the request.
export async function acceptOwnedSessionDeletion(
  pool: pg.Pool, userId: number, sessionId: string, options: Parameters<typeof acceptManualPurge>[2],
): Promise<boolean> {
  if (!sessionId || sessionId.startsWith('pending-')) return false
  return purgeTransaction(pool, async db => {
    const names = await nativeSessionFenceSet(db, [sessionId])
    for (const id of names) await lockSessionMaterializationFence(db, id)
    const fencedNames = await nativeSessionFenceSet(db, [sessionId])
    if (names.length !== fencedNames.length || names.some((id, i) => id !== fencedNames[i])) {
      throw new Error('session names changed during deletion')
    }
    const session = (await db.query(`
      SELECT daemon_id, activity_epoch, content_state
      FROM sessions WHERE session_id=$1 AND user_id=$2 FOR UPDATE`, [sessionId, userId])).rows[0]
    if (!session) {
      return Boolean((await db.query(
        'SELECT 1 FROM session_lifecycle_deletions WHERE session_id=$1 AND user_id=$2',
        [sessionId, userId])).rowCount)
    }
    if (session.content_state === 'deleting') {
      return Boolean((await db.query(`
        SELECT 1 FROM session_lifecycle_purge_progress p JOIN session_lifecycle_jobs j USING(operation_id)
        WHERE j.user_id=$1 AND j.session_id=$2`, [userId, sessionId])).rowCount)
    }
    const {authority} = (await db.query(
      'SELECT public.native_session_authority($1,$2,$3) AS authority', [sessionId, userId, session.daemon_id])).rows[0]
    if (authority?.state !== 'current' || authority.sessionId !== sessionId) return false
    await acceptManualPurge(db, {
      sessionId, userId, daemonId: session.daemon_id, activityEpoch: session.activity_epoch,
      historicalIds: authority.sessionIds.filter((id: string) => id !== sessionId),
    }, options)
    return true
  })
}

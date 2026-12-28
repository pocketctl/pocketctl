import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { ArchiveStorage } from '../session-archive/storage.js'
import { withPurgeTicket } from './purge-pressure.js'
import { sessionLifecycleReadiness } from './readiness.js'
import { runSessionSegment } from './segment.js'
import type { SessionLifecycleConfig } from './types.js'

/** The row cursor is inclusive while paging, exclusive after a session.
 * Only hot bodies are selected, so losing a checkpoint after commit is safe. */
export async function runScheduledSegment(pool: pg.Pool, config: SessionLifecycleConfig, storage: ArchiveStorage) {
  if (config.mode !== 'enforce' || !sessionLifecycleReadiness(config, storage).execution_ready) return
  const due = await pool.query(`SELECT 1 FROM session_segment_schedule
    WHERE NOT paused AND next_at<=now() LIMIT 1`)
  if (!due.rowCount) return
  await withPurgeTicket(pool, async () => {
    const lease = randomUUID()
    const claim = (await pool.query(`WITH due AS (
      SELECT user_id FROM session_segment_schedule WHERE NOT paused AND next_at<=now()
      ORDER BY next_at,user_id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE session_segment_schedule s SET lease=$1,next_at=now()+interval '5 minutes'
      FROM due WHERE s.user_id=due.user_id RETURNING s.user_id,s.row_id::text,s.after_id::text`, [lease])).rows[0]
    if (!claim) return
    const finish = async (row: string, after: string, result: string, seconds: number) => {
      await pool.query(`UPDATE session_segment_schedule SET row_id=$2,after_id=$3,last_result=$4,
        lease=NULL,next_at=clock_timestamp()+$5::int*interval '1 second' WHERE lease=$1`,
        [lease,row,after,result,seconds])
    }
    try {
      const session = (await pool.query(`SELECT id::text AS cursor,session_id FROM sessions
        WHERE user_id=$1 AND (id>$2 OR (id=$2 AND $3::bigint>0))
          AND status='idle' AND activity_verified AND archived_at IS NULL AND turn_started_at IS NULL
          AND parent_session_id IS NULL AND NOT coalesce(is_subagent,false)
          AND content_state IN ('hot','mixed') AND created_at<now()-$4::int*interval '24 hours'
        ORDER BY id LIMIT 1`, [claim.user_id,claim.row_id,claim.after_id,config.archiveDays])).rows[0]
      if (!session) return await finish('0','0','sweep_complete',86400)
      const afterId = session.cursor === claim.row_id ? claim.after_id : '0'
      try {
        const page = await runSessionSegment(pool,config,{
          userId:claim.user_id,sessionId:session.session_id,afterId
        },storage)
        await finish(session.cursor,page.nextAfterId ?? '0',page.published ? 'published' : 'scanned',5)
      } catch (error) {
        if (!(error instanceof Error) || !['segment_session_ineligible','segment_record_exceeds_budget',
          'segment_changed','source_processing_pin_active'].includes(error.message)) throw error
        await finish(session.cursor,'0',error.message,5)
      }
    } catch (error) {
      await finish(claim.row_id,claim.after_id,'retry',300)
      throw error
    }
  },config.purgeLimits)
}

import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import { quotaEnforcementMode } from '../entitlements.js'
import { currentPolicy, quotaTransaction } from '../quota-policy.js'
import type { TeamDispatchTransport } from './dispatch-service.js'

const idle = `(s.status='idle' OR (s.status='completed' AND s.team_pause_request IS NOT NULL)) AND s.sync_stopped_at IS NULL AND s.team_sync_paused_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM collaboration_calls live WHERE live.native_session_id=s.session_id
   AND live.state IN ('dispatched','accepted','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM attention_items a WHERE a.session_id=s.session_id AND a.state IN ('open','snoozed','submitting','result_unknown'))
 AND NOT EXISTS(SELECT 1 FROM session_message_admissions a WHERE a.user_id=s.user_id AND COALESCE(a.canonical_session_id,a.session_id)=s.session_id
   AND a.state IN ('issued','uncertain'))
 AND NOT EXISTS(SELECT 1 FROM quota_reservations q WHERE q.user_id=s.user_id AND q.session_id=s.session_id AND q.state IN ('pending','uncertain'))`

// A ticket fences a new dispatch until the host confirms that the previous
// uplink drained. A lost command/ack is retried with the same opaque ticket.
export async function requestIdlePauses(pool: pg.Pool, transport: TeamDispatchTransport) {
  const daemons = transport.localPauseDaemons?.() ?? null
  if (daemons?.length === 0) return
  const { policy } = await currentPolicy(pool)
  const enabled = quotaEnforcementMode() === 'enforce' && process.env.POCKETCTL_MODE !== 'self-hosted'
  const candidates = await pool.query(
    `SELECT s.session_id,s.daemon_id,s.user_id,c.binding_id,c.call_id
    FROM sessions s JOIN users u ON u.id=s.user_id JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
    JOIN LATERAL(SELECT c.binding_id,c.call_id,c.finished_at FROM collaboration_calls c
      JOIN team_agent_offers o USING(offer_id)
      WHERE c.native_session_id=s.session_id AND o.owner_user_id=s.user_id AND o.daemon_id=s.daemon_id
        AND c.state IN ('completed','failed','cancelled') AND c.finished_at IS NOT NULL
      ORDER BY c.finished_at DESC LIMIT 1) c ON true
    WHERE ($2::text[] IS NULL OR d.daemon_id=ANY($2))
      AND (s.team_pause_request IS NOT NULL OR ($3::boolean AND NOT COALESCE(u.whitelist,false)
        AND CASE WHEN u.plan='pro' THEN $4::boolean ELSE $5::boolean END))
      AND d.status='online' AND d.collaboration_capabilities ? 'team_sync_pause_v1'
      AND ${idle} AND (s.team_pause_sent_at IS NULL OR s.team_pause_sent_at<now()-interval '12 seconds')
      AND (s.team_pause_request IS NOT NULL OR c.finished_at<=now()-make_interval(secs=>$1)
        OR EXISTS(SELECT 1 FROM collaboration_calls q JOIN team_agent_offers o USING(offer_id)
          WHERE q.state='pending' AND q.outcome='quota_sync' AND o.owner_user_id=s.user_id))
    ORDER BY s.team_pause_sent_at NULLS FIRST,c.finished_at LIMIT 100`,
    [
      policy.teamIdleReleaseSeconds,
      daemons,
      enabled,
      policy.plans.pro.maxConcurrentSessions !== null,
      policy.plans.free.maxConcurrentSessions !== null,
    ],
  )
  for (const row of candidates.rows) {
    if (transport.ownsDaemon && !transport.ownsDaemon(row.daemon_id, row.user_id)) continue
    const request = await quotaTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [row.user_id])
      const ticket = await client.query(
        `UPDATE sessions s SET team_pause_request=COALESCE(team_pause_request,$4),
        team_pause_sent_at=now() WHERE s.session_id=$1 AND s.user_id=$2 AND s.daemon_id=$3 AND ${idle}
        AND NOT EXISTS(SELECT 1 FROM collaboration_calls newer WHERE newer.native_session_id=s.session_id
          AND newer.finished_at>(SELECT finished_at FROM collaboration_calls WHERE call_id=$5))
        AND (s.team_pause_sent_at IS NULL OR s.team_pause_sent_at<now()-interval '12 seconds') RETURNING team_pause_request`,
        [row.session_id, row.user_id, row.daemon_id, randomUUID(), row.call_id],
      )
      return ticket.rows[0]?.team_pause_request
    })
    if (request)
      transport.send({
        daemonId: row.daemon_id,
        ownerUserId: row.user_id,
        capability: 'team_sync_pause_v1',
        command: {
          type: 'team_sync_pause',
          session_id: row.session_id,
          request_id: request,
          msg_id: row.binding_id,
          content: row.call_id,
        },
      })
  }
}

export async function confirmTeamPause(
  pool: pg.Pool,
  user: number,
  daemon: string,
  session: string,
  request: string,
  confirmed = true,
) {
  return quotaTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [user])
    if (!confirmed) {
      // A definite refusal unblocks a continuation, but keeps its slot occupied.
      // A lost reply or an undrained host keeps the ticket for an idempotent retry.
      const row = await client.query(
        `UPDATE sessions SET team_pause_request=NULL,team_pause_sent_at=now()
        WHERE session_id=$1 AND user_id=$2 AND daemon_id=$3 AND team_pause_request=$4`,
        [session, user, daemon, request],
      )
      if (row.rowCount)
        await client.query(
          `UPDATE collaboration_calls c SET quota_retry_at=NULL
        FROM collaboration_session_agent_bindings b WHERE b.binding_id=c.binding_id AND b.native_session_id=$1
          AND c.state='pending' AND c.outcome='quota_confirm'`,
          [session],
        )
      return !!row.rowCount
    }
    const result = await client.query(
      `UPDATE sessions s SET team_pause_request=NULL,team_pause_sent_at=NULL,
      team_sync_paused_at=now(),status='completed',turn_started_at=NULL,updated_at=now()
      WHERE s.session_id=$1 AND s.user_id=$2 AND s.daemon_id=$3 AND s.team_pause_request=$4 AND ${idle}
        AND EXISTS(SELECT 1 FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
          WHERE c.native_session_id=s.session_id AND o.daemon_id=$3 AND o.owner_user_id=$2)`,
      [session, user, daemon, request],
    )
    if (result.rowCount)
      await client.query(
        `UPDATE collaboration_calls c SET quota_retry_at=NULL FROM team_agent_offers o
      WHERE o.offer_id=c.offer_id AND o.owner_user_id=$1 AND c.state='pending' AND c.outcome IN ('quota_sync','quota_confirm')`,
        [user],
      )
    return !!result.rowCount
  })
}

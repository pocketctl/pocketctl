import { createHash } from 'node:crypto'
import type pg from 'pg'
import { lockSessionMaterializationFence } from './db.js'
import { quotaEnforcementMode } from './entitlements.js'
import { LEGACY_LOCAL_SESSION } from './legacy-session.js'
import { quotaTransaction, validateQuotaAudit } from './quota-policy.js'
import { settleQuotaReservation } from './quota.js'
import { sessionCreateFailureLedgerId } from './session-create-result.js'

interface Input {
  action: 'preview' | 'apply'
  reviewedCreate?: string
  expected?: string
  operator?: string
  reason?: string
}

interface Candidate {
  kind: 'local' | 'team' | 'personal'
  id: string
  user_id: number
  daemon_id: string
  request_id?: string
  state: string
}

const batchLimit = 250
// Freeze the migration boundary at the first publication, even after policy edits.
// Only finite accounts whose hosts could not reconnect under enforcement qualify.
const oldHost = `d.status='offline' AND NOT (d.collaboration_capabilities ? 'session_sync_v1')
  AND d.last_heartbeat < v.published_at - interval '1 day'
  AND NOT COALESCE(u.whitelist,false)
  AND p.policy->'plans'->(CASE WHEN u.plan='pro' THEN 'pro' ELSE 'free' END)->>'maxConcurrentSessions' IS NOT NULL`

const unboundCreate = `r.resource='concurrent_session' AND r.operation='create' AND r.session_id IS NULL
  AND r.created_at < v.published_at AND r.command_hash IS NULL
  AND r.settled_at IS NULL AND r.create_failure_reason IS NULL`

async function candidates(db: pg.PoolClient, reviewedCreate?: string, lock = false) {
  const local = await db.query<Candidate>(`SELECT 'local' AS kind, sessions.session_id AS id,
      sessions.user_id,sessions.daemon_id,sessions.status AS state,sessions.source,sessions.content_state,
      sessions.turn_started_at::text,sessions.updated_at::text,sessions.last_activity_at::text,
      d.registration_id,d.last_heartbeat::text,u.plan
    FROM sessions JOIN users u ON u.id=sessions.user_id
    JOIN daemons d ON d.daemon_id=sessions.daemon_id AND d.user_id=u.id
    JOIN quota_policy_versions v ON v.version=1
    JOIN quota_policy_current h ON h.singleton JOIN quota_policy_versions p ON p.version=h.version
    WHERE ${oldHost} AND ${LEGACY_LOCAL_SESSION}
      AND sessions.status IN ('idle','running','busy','retry')
      AND GREATEST(sessions.updated_at,sessions.last_business_activity_at) < v.published_at
      AND sessions.last_activity_at <= d.last_heartbeat
      AND (sessions.turn_started_at IS NULL OR sessions.turn_started_at <= d.last_heartbeat)
    ORDER BY sessions.session_id LIMIT ${batchLimit+1} ${lock ? 'FOR UPDATE OF sessions' : ''}`)

  const team = await db.query<Candidate>(`SELECT 'team' AS kind,r.id,r.user_id,r.daemon_id,r.request_id,
      r.state,r.created_at::text,c.call_id,c.binding_id,c.finished_at::text,c.outcome
    FROM quota_reservations r JOIN collaboration_calls c ON c.quota_reservation_id=r.id
    JOIN team_agent_offers o ON o.offer_id=c.offer_id
    JOIN quota_policy_versions v ON v.version=1
    WHERE ${unboundCreate} AND r.state='pending' AND r.settlement_reason IS NULL
      AND c.operation='create' AND c.state='failed' AND c.outcome='start_fail'
      AND c.accepted_at IS NULL AND c.native_session_id IS NULL
      AND c.finished_at>=c.dispatched_at AND c.finished_at<v.published_at
      AND r.user_id=o.owner_user_id AND r.daemon_id=o.daemon_id AND r.agent_type=o.provider
      AND r.request_id=c.provider_request_id AND r.cwd='team-binding:' || c.binding_id
      AND NOT EXISTS (SELECT FROM collaboration_calls other WHERE other.quota_reservation_id=r.id AND other.call_id<>c.call_id)
    ORDER BY r.id LIMIT ${batchLimit+1} ${lock ? 'FOR UPDATE OF c,r FOR SHARE OF o' : ''}`)
  const rows = [...local.rows, ...team.rows]

  // A later registration and a separate failed retry corroborate the review.
  // Neither establishes the original outcome. Never select these by TTL or by default.
  if (reviewedCreate) {
    const { rows: [item] } = await db.query<Candidate>(`SELECT 'personal' AS kind,r.id,r.user_id,r.daemon_id,
        r.request_id,r.state,r.created_at::text,r.expires_at::text,r.settlement_reason,
        d.registration_id,d.started_at,d.last_heartbeat::text,u.plan
      FROM quota_reservations r JOIN users u ON u.id=r.user_id
      JOIN daemons d ON d.daemon_id=r.daemon_id AND d.user_id=r.user_id
      JOIN quota_policy_versions v ON v.version=1
      JOIN quota_policy_current h ON h.singleton JOIN quota_policy_versions p ON p.version=h.version
      JOIN daemon_ack_checkpoint a ON a.daemon_id=d.daemon_id AND a.daemon_generation=d.started_at
      WHERE r.id=$1 AND ${unboundCreate} AND ${oldHost}
        AND r.state='uncertain' AND r.settlement_reason='daemon_offline'
        AND r.cwd NOT LIKE 'team-binding:%'
        AND d.started_at>extract(epoch FROM r.expires_at) AND d.last_login_at>r.expires_at
        AND d.last_heartbeat>r.expires_at AND a.updated_at>r.expires_at AND a.ack_seq=0
        AND NOT EXISTS (SELECT FROM sessions s WHERE s.user_id=r.user_id AND s.created_at>=r.created_at)
        AND NOT EXISTS (SELECT FROM session_aliases x WHERE x.owner_user_id=r.user_id AND x.request_daemon_id=r.daemon_id)
        AND NOT EXISTS (SELECT FROM event_inbox i WHERE i.user_id=r.user_id AND i.daemon_id=r.daemon_id
          AND (i.received_at>=r.created_at OR i.status IN (0,1)))
        AND NOT EXISTS (SELECT FROM collaboration_calls c WHERE c.quota_reservation_id=r.id OR c.provider_request_id=r.request_id)
        AND EXISTS (SELECT FROM quota_reservations t WHERE t.user_id=r.user_id AND t.daemon_id=r.daemon_id
          AND t.operation='create' AND t.agent_type=r.agent_type AND t.cwd=r.cwd AND t.created_at>r.expires_at
          AND t.state='settled' AND t.settlement_reason='session_create_failed' AND t.session_id IS NULL)
      ${lock ? 'FOR UPDATE OF r FOR SHARE OF a' : ''}`, [reviewedCreate])
    if (!item || (await db.query(`SELECT FROM events WHERE session_id=$1 AND user_id=$2
        AND event_type='session_create_failed' AND payload->>'request_id'=$3 LIMIT 1`,
      [sessionCreateFailureLedgerId(item.user_id,item.daemon_id),item.user_id,item.request_id])).rowCount) {
      throw Error('Reviewed create is not eligible for reconciliation')
    }
    rows.push(item)
  }
  if (rows.length > batchLimit) throw Error('Legacy reconciliation exceeds review limit')
  return rows
}

async function reconcileRow(db: pg.PoolClient, row: Candidate) {
  if (row.kind === 'local') {
    const result = await db.query(`UPDATE sessions SET status='completed',turn_started_at=NULL,updated_at=now()
      WHERE session_id=$1 AND user_id=$2 AND daemon_id=$3 AND status=$4`,
    [row.id,row.user_id,row.daemon_id,row.state])
    if (result.rowCount !== 1) throw Error('Legacy session changed')
    return 'completed'
  }
  const reason = row.kind === 'team' ? 'session_create_failed' : 'reconciled'
  const result = await settleQuotaReservation(db, {
    reservationId: row.id, userId: row.user_id, daemonId: row.daemon_id, requestId: row.request_id!,
    sessionId: null, operation: 'create', failureReason: row.kind === 'team' ? 'start_fail' : undefined,
  }, reason)
  if (!result.changed) throw Error('Legacy reservation changed')
  return reason
}

// Operator-only migration. A registration, receipt or admission between preview
// and execution invalidates the entire batch. Do not call from startup or a timer.
export async function reconcileLegacyQuota(pool: pg.Pool, input: Input) {
  if ((process.env.POCKETCTL_MODE || 'saas') !== 'saas' || quotaEnforcementMode() !== 'enforce')
    throw Error('Legacy reconciliation requires SaaS enforcement')
  const apply = input.action === 'apply'
  if (apply) {
    validateQuotaAudit({operator: input.operator!, reason: input.reason!})
    if (!input.expected) throw Error('Preview digest required')
  }
  return quotaTransaction(pool, async db => {
    await db.query(apply ? 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'
      : 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await db.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='5s'; SET LOCAL TIME ZONE 'UTC'")
    // The service role has SELECT-only access to policy tables. Publication
    // increments revision, so re-read it under READ COMMITTED before commit.
    const policy = async () => {
      const {rows: [row]} = await db.query(`SELECT h.version,h.revision,v.published_at::text AS cutoff
        FROM quota_policy_current h JOIN quota_policy_versions v ON v.version=1
        WHERE h.singleton`)
      if (!row) throw Error('Missing initial quota policy')
      return row
    }
    const digest = (version: unknown, items: Candidate[]) =>
      createHash('sha256').update(JSON.stringify([version,items])).digest('hex')
    const version = await policy()
    const rows = await candidates(db, input.reviewedCreate)
    const expected = digest(version, rows)
    const users = [...new Set(rows.map(r => r.user_id))].sort((a,b) => a-b)
    if (apply) {
      if (input.expected !== expected) throw Error('Quota preview changed')
      for (const id of users) await db.query('SELECT pg_advisory_xact_lock($1)', [id])
      await db.query('SELECT id FROM users WHERE id=ANY($1) ORDER BY id FOR SHARE', [users])
      await db.query('SELECT daemon_id FROM daemons WHERE daemon_id=ANY($1) ORDER BY daemon_id FOR UPDATE',
        [rows.filter(r => r.kind !== 'team').map(r => r.daemon_id)])
      for (const row of rows) if (row.kind === 'local') await lockSessionMaterializationFence(db,row.id)
      const locked = await candidates(db, input.reviewedCreate, true)
      if (digest(await policy(), locked) !== expected) throw Error('Quota preview changed under lock')
      for (const row of locked) {
        const result = await reconcileRow(db, row)
        await db.query(`INSERT INTO audit_log (user_id,action,details) VALUES ($1,'quota_reconciled',$2)`,
          [row.user_id,{operator: input.operator, reason: input.reason, expected, before: row, result}])
      }
      if (digest(await policy(), locked) !== expected) throw Error('Policy changed during reconciliation')
      for (const id of users) await db.query("SELECT pg_notify('team_quota_changed',$1)", [String(id)])
    }
    return {
      applied: apply, expected, cutoff: version.cutoff, accounts: users.length,
      local: rows.filter(r => r.kind === 'local').length,
      team: rows.filter(r => r.kind === 'team').length,
      personal: rows.filter(r => r.kind === 'personal').length,
    }
  })
}

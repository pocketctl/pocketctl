import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { LifecycleAction, LifecycleJobState } from './types.js'

export interface LifecycleJob {
  operationId: string
  maintenanceScheduledAt?: Date | null
  userId: number
  sessionId: string
  action: LifecycleAction
  policyVersion: string
  activityEpoch: string
  state: LifecycleJobState
  attempt: number
  leaseOwner: string | null
  leaseToken: string | null
}
function job(row: any): LifecycleJob {
  return {
    operationId: row.operation_id,
    maintenanceScheduledAt: row.maintenance_scheduled_at??null,
    userId: row.user_id,
    sessionId: row.session_id,
    action: row.action,
    policyVersion: row.policy_version,
    activityEpoch: String(row.activity_epoch),
    state: row.state,
    attempt: row.attempt,
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token,
  }
}
function milliseconds(value: number, maximum = 600_000): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum)
    throw new Error('invalid lifecycle duration')
  return value
}

// An archive job includes the cold transfer. Legacy queues can contain both
// actions for one generation. Let an already leased cool finish (or recover
// its expired lease), otherwise the archive owns the transfer.
export const transferJobClaimable = `(
  j.action NOT IN ('archive','cool') OR NOT EXISTS (
    SELECT 1 FROM session_lifecycle_jobs sibling
    WHERE sibling.user_id=j.user_id AND sibling.session_id=j.session_id
      AND sibling.activity_epoch=j.activity_epoch AND sibling.policy_version=j.policy_version
      AND ((j.action='cool' AND j.state<>'running' AND sibling.action='archive'
            AND sibling.state IN ('queued','running','partial','failed'))
        OR (j.action='archive' AND sibling.action='cool' AND sibling.state='running'))
  ))`

/** Durable scheduling primitives; callers still must fence/re-authorize execution. */
export class LifecycleJobRepository {
  constructor(private readonly pool: Pick<pg.Pool, 'query'>) {}

  async enqueue(input: {
    userId: number
    sessionId: string
    action: LifecycleAction
    policyVersion: string
    activityEpoch: string
    scheduledAt?: Date
  }): Promise<LifecycleJob> {
    if (!/^\d+$/.test(input.activityEpoch))
      throw new Error('invalid lifecycle epoch')
    // Scanning the next day's archived session must reuse its unfinished
    // archive, including while the transfer is waiting for its retry slot.
    if (input.action === 'cool') {
      const archive = await this.pool.query(`SELECT * FROM session_lifecycle_jobs
        WHERE user_id=$1 AND session_id=$2 AND activity_epoch=$3 AND policy_version=$4
          AND action='archive' AND state IN ('queued','running','partial','failed')`,
        [input.userId,input.sessionId,input.activityEpoch,input.policyVersion])
      if (archive.rows[0]) return job(archive.rows[0])
    }
    const result = await this.pool.query(
      `
      INSERT INTO session_lifecycle_jobs(operation_id,user_id,session_id,action,policy_version,activity_epoch,maintenance_scheduled_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(user_id,session_id,action,activity_epoch,policy_version)
      DO UPDATE SET operation_id=session_lifecycle_jobs.operation_id
      RETURNING *`,
      [
        randomUUID(),
        input.userId,
        input.sessionId,
        input.action,
        input.policyVersion,
        input.activityEpoch,
        input.scheduledAt??null,
      ],
    )
    return job(result.rows[0])
  }

  async claim(owner: string, leaseMs: number, filter?: { policyVersion: string; action: 'archive' | 'purge' }): Promise<LifecycleJob | null> {
    return this.claimJob(owner,leaseMs,false,filter)
  }

  async claimAcceptedPurge(owner:string,leaseMs:number):Promise<LifecycleJob|null>{
    return this.claimJob(owner,leaseMs,true)
  }

  private async claimJob(owner:string, leaseMs:number, acceptedOnly:boolean, filter?:{policyVersion:string;action:'archive'|'purge'}):Promise<LifecycleJob|null>{
    if (!owner || owner.length > 128 || milliseconds(leaseMs) === 0)
      throw new Error('invalid lifecycle lease')
    const result = await this.pool.query(
      `
      WITH candidate AS (
        SELECT operation_id FROM session_lifecycle_jobs j
        WHERE ${transferJobClaimable}
          AND (NOT $6::boolean OR EXISTS(SELECT 1 FROM session_lifecycle_purge_progress p WHERE p.operation_id=j.operation_id))
          AND (action<>'purge' OR EXISTS(SELECT 1 FROM session_lifecycle_purge_progress p WHERE p.operation_id=j.operation_id)
            OR EXISTS(SELECT 1 FROM session_lifecycle_purge_control c WHERE c.singleton
              AND (c.admission_scope IS NULL OR (c.admission_scope->(user_id::text)) ? session_id::text)))
          AND ($4::text IS NULL OR policy_version=$4)
          AND ($5::text IS NULL OR action=ANY(CASE WHEN $5='archive' THEN ARRAY['archive','cool'] ELSE ARRAY['purge'] END))
          AND ((state IN ('queued','failed','partial') AND next_attempt_at <= NOW()
          AND NOT EXISTS(SELECT 1 FROM session_lifecycle_deletions d WHERE d.operation_id=j.operation_id))
           OR (state='running' AND lease_until <= NOW()))
        ORDER BY next_attempt_at, created_at, operation_id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE session_lifecycle_jobs j
      SET state='running', lease_owner=$1, lease_token=$2,
          lease_until=NOW()+($3::bigint * interval '1 millisecond'),
          attempt=attempt+1, updated_at=NOW()
      FROM candidate WHERE j.operation_id=candidate.operation_id RETURNING j.*`,
      [owner, randomUUID(), leaseMs, filter?.policyVersion ?? null, filter?.action ?? null,acceptedOnly],
    )
    return result.rows[0] ? job(result.rows[0]) : null
  }

  async renew(lease: LifecycleJob, leaseMs: number): Promise<boolean> {
    if (milliseconds(leaseMs) === 0) throw new Error('invalid lifecycle lease')
    const result = await this.pool.query(
      `UPDATE session_lifecycle_jobs
      SET lease_until=NOW()+($5::bigint * interval '1 millisecond'),updated_at=NOW()
      WHERE operation_id=$1 AND state='running' AND lease_owner=$2 AND lease_token=$3
        AND attempt=$4 AND lease_until>clock_timestamp() RETURNING operation_id`,
      [
        lease.operationId,
        lease.leaseOwner,
        lease.leaseToken,
        lease.attempt,
        leaseMs,
      ],
    )
    return Boolean(result.rows[0])
  }

  /** Use a transaction-bound repository when coupling business results/notifications. */
  async finish(
    lease: LifecycleJob,
    state: Exclude<LifecycleJobState, 'queued' | 'running'>,
    result: Record<string, unknown>,
    retry: number | Date = 60_000,
  ): Promise<boolean> {
    const delayMs = typeof retry === 'number' ? milliseconds(retry, 86_400_000) : null
    // Result is diagnostic metadata, never a copy of event/document payloads.
    const serialized = JSON.stringify(result)
    if (Buffer.byteLength(serialized) > 16_384)
      throw new Error('lifecycle result metadata too large')
    const updated = await this.pool.query(
      `UPDATE session_lifecycle_jobs
      SET state=$5,result=$6::jsonb,lease_owner=NULL,lease_token=NULL,lease_until=NULL,
          next_attempt_at=COALESCE($8::timestamptz, clock_timestamp()+($7::bigint * interval '1 millisecond')),updated_at=NOW()
      WHERE operation_id=$1 AND state='running' AND lease_owner=$2 AND lease_token=$3
        AND attempt=$4 AND lease_until>clock_timestamp() RETURNING operation_id`,
      [
        lease.operationId,
        lease.leaseOwner,
        lease.leaseToken,
        lease.attempt,
        state,
        serialized,
        delayMs,
        retry instanceof Date ? retry : null,
      ],
    )
    return Boolean(updated.rows[0])
  }
}

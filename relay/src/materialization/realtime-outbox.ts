import type pg from 'pg'
import { LostClaimError } from '../ingress/inbox-repository.js'
import type { MaterializedAudience, MaterializedDelivery } from './types.js'

const DEFAULT_BATCH_SIZE = 100
const DEFAULT_POLL_INTERVAL_MS = 1_000
// Fallback for a lost connection hint, local to the Relay that saw no recipient.
const OWNER_RETRY_MS = 5_000
const INITIAL_LOCK_RETRY_MS = 100
const MAX_LOCK_RETRY_MS = 400

export interface RealtimeOutboxRow {
  outboxId: number;
  inboxId: number;
  daemonId: string;
  eventId: number | null;
  userId: number | null;
  audience: MaterializedAudience;
  sessionId: string | null;
  requestId: string | null;
  ordinal: number;
  deliveryKey: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface BatchCompletion {
  inboxId: number
  attempts: number
  eventId: number | null
  deliveries: MaterializedDelivery[]
}

type DurableDelivery = MaterializedDelivery & { inboxId: number }

export interface RealtimeOutboxClaim {
  rows: RealtimeOutboxRow[];
  /** Includes receipts withheld for ordering that occupied a batch slot. */
  claimedCount?: number;
  /** Ordinary receipts withheld behind an earlier claim by another consumer. */
  blockedOwners?: ReadonlySet<number | null>;
  markDelivered(outboxIds: number[]): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

interface RealtimeOutboxRepositoryLike {
  claimUndelivered(limit: number, deferredOwners: Array<number | null>): Promise<RealtimeOutboxClaim>;
  subscribe?(wake: () => void): Promise<() => Promise<void>>;
}

function deliveryOrdinal(deliveryKey: string): number {
  const value = Number.parseInt(deliveryKey.slice(deliveryKey.lastIndexOf(':') + 1), 10)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function toOutboxRow(row: Record<string, unknown>): RealtimeOutboxRow {
  return {
    outboxId: Number(row.outbox_id),
    inboxId: Number(row.inbox_id),
    daemonId: String(row.daemon_id),
    eventId: row.event_id === null ? null : Number(row.event_id),
    userId: row.user_id === null ? null : Number(row.user_id),
    audience: String(row.audience) as MaterializedAudience,
    sessionId: row.session_id === null ? null : String(row.session_id),
    requestId: row.request_id === null ? null : String(row.request_id),
    ordinal: deliveryOrdinal(String(row.delivery_key)),
    deliveryKey: String(row.delivery_key),
    type: String(row.event_type),
    payload: row.payload as Record<string, unknown>,
  }
}

class SuccessorHandoffError extends Error {}

export class RealtimeOutboxWriter {
  constructor(private readonly pool: pg.Pool) {}

  async enqueue(client: Pick<pg.PoolClient, 'query'>, deliveries: DurableDelivery[]): Promise<void> {
    for (const delivery of deliveries) {
      await client.query(
        `INSERT INTO realtime_outbox
           (inbox_id, delivery_key, event_id, user_id, session_id, event_type, audience, request_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (inbox_id, delivery_key) DO NOTHING`,
        [
          delivery.inboxId,
          delivery.deliveryKey,
          delivery.eventId,
          delivery.userId,
          delivery.sessionId,
          delivery.type,
          delivery.audience,
          delivery.requestId,
          JSON.stringify(delivery.payload),
        ],
      )
    }
  }

  async complete(
    inboxId: number,
    eventId: number | null,
    deliveries: MaterializedDelivery[],
    workerId: string,
    attempts: number,
    afterCompletion?: (client: pg.PoolClient) => Promise<void>,
  ): Promise<void> {
    const durableDeliveries = deliveries.map(delivery => ({ ...delivery, inboxId }))
    try {
      await this.completeTransaction(inboxId, eventId, durableDeliveries, workerId, attempts, afterCompletion)
    } catch (error) {
      if (!(error instanceof SuccessorHandoffError)) throw error
      // The callback failed before COMMIT. Retry the same predecessor fence
      // without a handoff. Materialization and its post-commit effects already ran.
      await this.completeTransaction(inboxId, eventId, durableDeliveries, workerId, attempts)
    }
  }

  private async completeTransaction(
    inboxId: number, eventId: number | null, durableDeliveries: DurableDelivery[], workerId: string,
    attempts: number, afterCompletion?: (client: pg.PoolClient) => Promise<void>,
  ): Promise<void> {
    const client = await this.pool.connect()
    let discardClient = false
    try {
      await client.query('BEGIN')
      const completed = await client.query(
        `UPDATE event_inbox
         SET status = 2,
             completed_at = NOW(),
             materialized_event_id = $2,
             claimed_at = NULL,
             claimed_by = NULL,
             last_error = NULL
         WHERE inbox_id = $1
           AND status = 1
           AND claimed_by = $3
           AND attempts = $4`,
        [inboxId, eventId, workerId, attempts],
      )
      if (completed.rowCount !== 1) throw new LostClaimError(inboxId)
      await this.enqueue(client, durableDeliveries)
      await client.query(`SELECT pg_notify('pocketctl_realtime', $1)`, [String(inboxId)])
      if (afterCompletion) {
        try {
          await afterCompletion(client)
        } catch (cause) {
          throw new SuccessorHandoffError('live successor handoff failed', { cause })
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        discardClient = true
      }
      throw error
    } finally {
      client.release(discardClient || undefined)
    }
  }
  /** Called only inside the locked prefix materialization transaction. */
  async completeReplayBatch(client: pg.PoolClient, rows: BatchCompletion[], workerId: string): Promise<void> {
    return this.completePrefix(client, rows, workerId, false)
  }

  async completeLiveBatch(client: pg.PoolClient, rows: BatchCompletion[], workerId: string): Promise<void> {
    return this.completePrefix(client, rows, workerId, true)
  }

  private async completePrefix(client: pg.PoolClient, rows: BatchCompletion[], workerId: string, live: boolean): Promise<void> {
    if (!rows.length) return
    // Live materialization starts this transaction before running effects.
    // Timestamp the completion statement alongside the successful disposition.
    const fenced = await client.query(`UPDATE event_inbox i
      SET status=2,completed_at=CASE WHEN $3 THEN statement_timestamp() ELSE NOW() END,materialized_event_id=c.event_id,
          attempts=i.attempts+CASE WHEN $3 AND c.ordinal>0 THEN 1 ELSE 0 END,
          claimed_at=NULL,claimed_by=NULL,last_error=NULL
      FROM jsonb_to_recordset($1::jsonb) AS c(inbox_id bigint,attempts int,event_id bigint,ordinal int)
      WHERE i.inbox_id=c.inbox_id AND i.attempts=c.attempts
        AND ((c.ordinal=0 AND i.status=1 AND i.claimed_by=$2)
          OR (c.ordinal>0 AND i.status=0 AND (NOT $3 OR i.claimed_by IS NULL) AND i.available_at<=NOW()))`, [JSON.stringify(rows.map((row, ordinal) => ({
            inbox_id: row.inboxId, attempts: row.attempts, event_id: row.eventId, ordinal,
          }))), workerId, live])
    if (fenced.rowCount !== rows.length) throw new LostClaimError(rows[0].inboxId)
    const deliveries = rows.flatMap(row => row.deliveries.map(delivery => ({
      inbox_id: row.inboxId, delivery_key: delivery.deliveryKey, event_id: delivery.eventId, user_id: delivery.userId,
      session_id: delivery.sessionId, event_type: delivery.type, audience: delivery.audience,
      request_id: delivery.requestId, payload: delivery.payload,
    }))).map((delivery, ordinal) => ({ ...delivery, ordinal }))
    await client.query(`INSERT INTO realtime_outbox(inbox_id,delivery_key,event_id,user_id,session_id,event_type,audience,request_id,payload)
      SELECT d.inbox_id,d.delivery_key,d.event_id,d.user_id,d.session_id,d.event_type,d.audience,d.request_id,d.payload
      FROM jsonb_to_recordset($1::jsonb) AS d(inbox_id bigint,delivery_key text,event_id bigint,user_id int,session_id text,event_type text,audience text,request_id text,payload jsonb,ordinal int)
      ORDER BY d.ordinal ON CONFLICT(inbox_id,delivery_key) DO NOTHING`, [JSON.stringify(deliveries)])
    await client.query(`SELECT pg_notify('pocketctl_realtime',$1)`, [String(rows[rows.length - 1].inboxId)])
  }

}

// Look up one live inbox row per ordered outbox candidate. The lateral
// limit keeps PostgreSQL from joining and sorting the entire backlog before
// applying the claim limit. Both session identities must survive deletion.
const liveInboxJoin = `JOIN LATERAL (
             SELECT i.daemon_id FROM event_inbox i
             WHERE i.inbox_id = o.inbox_id
               AND NOT EXISTS (SELECT 1 FROM deleted_sessions t
                 WHERE t.session_id = o.session_id OR t.session_id = i.session_id)
             LIMIT 1
           ) i ON true`

export class RealtimeOutboxRepository implements RealtimeOutboxRepositoryLike {
  // Repair a lost LISTEN only after a successful poll. There is no second
  // retry timer, no client held during backoff and no payload in a hint.
  private readonly repair = new Set<() => void>()

  // Share the existing listener connection. No payload or authorization
  // decision travels through these hints.
  constructor(private readonly pool: pg.Pool, private readonly team?: {
    events(): void
    commands(): void
    quotaChanged?(userId: number): void
  }) {}

  async claimUndelivered(
    limit = DEFAULT_BATCH_SIZE,
    deferredOwners: Array<number | null> = [],
  ): Promise<RealtimeOutboxClaim> {
    const client = await this.pool.connect()
    let closed = false
    const close = (action: 'COMMIT' | 'ROLLBACK') => async (): Promise<void> => {
      if (closed) return
      closed = true
      try {
        await client.query(action)
      } finally {
        client.release()
      }
      if (action === 'COMMIT') for (const retry of this.repair) retry()
    }
    try {
      await client.query('BEGIN')
      // Keep the lock set bounded by LIMIT. A pending earlier receipt visible
      // in this snapshot but absent from the claim was skipped by SKIP LOCKED.
      // Hold back just that owner's later receipts until the gap is resolved.
      const result = await client.query(
        `WITH claimed AS MATERIALIZED (
           SELECT o.outbox_id, o.inbox_id, i.daemon_id, o.event_id, o.user_id,
                  o.session_id, o.event_type, o.audience, o.request_id,
                  o.delivery_key, o.payload, o.created_at
           FROM realtime_outbox o
           ${liveInboxJoin}
           WHERE o.delivered_at IS NULL
             AND (o.audience <> 'interaction-origin'
               OR CASE WHEN o.user_id IS NULL THEN NOT $3::boolean
                       ELSE o.user_id NOT IN (SELECT unnest($2::int[])) END
               OR o.payload->>'operation' = 'mcp_elicitation_response')
           ORDER BY o.created_at, o.outbox_id
           FOR UPDATE OF o SKIP LOCKED
           LIMIT $1
         ), receipts AS (
           SELECT outbox_id, created_at, user_id FROM claimed
           WHERE audience = 'interaction-origin'
             AND payload->>'operation' IS DISTINCT FROM 'mcp_elicitation_response'
         ), gaps AS MATERIALIZED (
           SELECT DISTINCT ON (o.user_id) o.user_id, o.created_at, o.outbox_id
           FROM realtime_outbox o
           ${liveInboxJoin}
           WHERE o.delivered_at IS NULL AND o.audience = 'interaction-origin'
             AND (o.created_at,o.outbox_id) < (
               SELECT created_at,outbox_id FROM receipts ORDER BY created_at DESC,outbox_id DESC LIMIT 1)
             AND (o.user_id IN (SELECT user_id FROM receipts)
               OR (o.user_id IS NULL AND EXISTS (SELECT 1 FROM receipts WHERE user_id IS NULL)))
             AND o.outbox_id NOT IN (SELECT outbox_id FROM receipts)
             AND o.payload->>'operation' IS DISTINCT FROM 'mcp_elicitation_response'
           ORDER BY o.user_id, o.created_at, o.outbox_id
         )
         SELECT c.*, EXISTS (
           SELECT 1 FROM receipts r JOIN gaps g ON g.user_id IS NOT DISTINCT FROM r.user_id
           WHERE r.outbox_id=c.outbox_id AND (g.created_at,g.outbox_id) < (r.created_at,r.outbox_id)
         ) AS blocked
         FROM claimed c ORDER BY c.created_at, c.outbox_id`,
        [Math.max(1, Math.trunc(limit)), deferredOwners.filter(id => id !== null), deferredOwners.includes(null)],
      )
      const blockedOwners = new Set<number | null>()
      const rows: RealtimeOutboxRow[] = []
      for (const row of result.rows) {
        if (row.blocked) blockedOwners.add(row.user_id)
        else rows.push(toOutboxRow(row))
      }
      return {
        rows,
        claimedCount: result.rows.length,
        blockedOwners,
        markDelivered: async (outboxIds) => {
          if (!outboxIds.length) return
          const marked = await client.query(
            `UPDATE realtime_outbox SET delivered_at = NOW()
             WHERE outbox_id = ANY($1::bigint[]) AND delivered_at IS NULL`,
            [outboxIds],
          )
          if (marked.rowCount !== outboxIds.length) throw new Error('realtime outbox claim lost')
        },
        commit: close('COMMIT'),
        rollback: close('ROLLBACK'),
      }
    } catch (error) {
      if (!closed) {
        closed = true
        try {
          await client.query('ROLLBACK')
        } finally {
          client.release()
        }
      }
      throw error
    }
  }

  async subscribe(wake: () => void): Promise<() => Promise<void>> {
    let closed = false
    let retryAt = 0
    let repairing: Promise<void> | undefined
    let dispose: (() => Promise<void>) | undefined
    const retry = () => {
      if (closed || repairing || Date.now() < retryAt) return
      retryAt = Date.now() + 5_000
      repairing = attach().catch(error => {
        console.error('[realtime-outbox] listener recovery failed', {errorName: error.name})
      }).finally(() => { repairing = undefined })
    }
    const attach = async () => {
      let lost = false
      const stop = await this.listen(wake, () => {
        lost = true
        if (!closed) this.repair.add(retry)
      })
      if (closed || lost) return stop()
      dispose = stop
      this.repair.delete(retry)
    }
    try { await attach() }
    catch (error) {
      closed = true
      this.repair.delete(retry)
      throw error
    }
    return async () => {
      closed = true
      this.repair.delete(retry)
      await repairing
      await dispose?.()
    }
  }

  private async listen(wake: () => void, lost: () => void): Promise<() => Promise<void>> {
    const client = await this.pool.connect()
    const onNotification = (notification: { channel: string; payload?: string }) => {
      if (notification.channel === 'pocketctl_realtime') wake()
      if (notification.channel === 'team_events') this.team?.events()
      if (notification.channel === 'team_private_commands') this.team?.commands()
      if (notification.channel === 'team_quota_changed') {
        const userId = Number(notification.payload)
        if (Number.isSafeInteger(userId) && userId > 0) this.team?.quotaChanged?.(userId)
      }
    }
    let released = false
    const release = (destroy: boolean) => {
      if (released) return
      released = true
      client.off('notification', onNotification)
      client.off('error', onError)
      client.release(destroy)
    }
    const onError = (error: Error) => {
      release(true)
      lost()
      console.error('[realtime-outbox] listener unavailable', { errorName: error.name })
    }
    client.on('notification', onNotification)
    client.on('error', onError)
    try {
      await client.query('LISTEN pocketctl_realtime')
      if (this.team) await client.query('LISTEN team_events; LISTEN team_private_commands; LISTEN team_quota_changed')
    } catch (error) {
      release(true)
      throw error
    }
    return async () => {
      if (released) return
      try {
        if (this.team) await client.query('UNLISTEN team_events; UNLISTEN team_private_commands; UNLISTEN team_quota_changed')
        await client.query('UNLISTEN pocketctl_realtime')
      } catch (error) {
        release(true)
        throw error
      }
      release(false)
    }
  }
}

export interface RealtimeOutboxConsumerOptions {
  repository: RealtimeOutboxRepositoryLike;
  /** Complete fallible batch work before sending the first business payload. */
  prepareBatch?(rows: readonly RealtimeOutboxRow[]): Promise<void>;
  /** `false` means no eligible recipient exists yet; keep the row pending. */
  deliver(delivery: RealtimeOutboxRow): boolean | void | Promise<boolean | void>;
  batchSize?: number;
  pollIntervalMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export class RealtimeOutboxConsumer {
  private readonly batchSize: number
  private readonly pollIntervalMs: number
  private readonly setTimer: NonNullable<RealtimeOutboxConsumerOptions['setTimer']>
  private readonly clearTimer: NonNullable<RealtimeOutboxConsumerOptions['clearTimer']>
  private stage: 'claim' | 'prepare' | 'deliver' | 'mark' | 'commit' = 'claim'
  private activeRun?: Promise<boolean>
  private polling = false
  private wakePending = false
  private readonly retryAfter = new Map<number | null, { until: number; lockDelayMs?: number }>()
  private readonly reconnected = new Set<number | null>()
  private timer?: { handle: ReturnType<typeof setTimeout>; immediate: boolean }
  private activeSubscription?: { generation: number; unsubscribe?: () => Promise<void> }
  private readonly pendingStarts = new Map<number, Promise<void>>()
  private generation = 0
  private stopped = true

  constructor(private readonly options: RealtimeOutboxConsumerOptions) {
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE))
    this.pollIntervalMs = Math.max(1, Math.trunc(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS))
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer) return
    const generation = this.generation
    const handle = this.setTimer(() => {
      if (generation !== this.generation) return
      this.timer = undefined
      void this.poll(generation)
    }, delayMs)
    this.timer = { handle, immediate: delayMs === 0 }
    handle.unref?.()
  }

  private async poll(generation: number): Promise<void> {
    this.polling = true
    this.wakePending = false
    let delay = this.pollIntervalMs
    try {
      const more = await this.runBatch()
      // One transaction per timer turn. A full, advancing batch need not
      // wait for another NOTIFY, but still yields to other socket work.
      if (more || this.wakePending) {
        delay = 0
      } else {
        // Releasing a row lock sends no NOTIFY. Use the existing single timer
        // to revisit the earliest lock without waiting for the fallback poll.
        const now = Date.now()
        for (const retry of this.retryAfter.values()) {
          if (retry.lockDelayMs !== undefined) delay = Math.min(delay, Math.max(0, retry.until - now))
        }
      }
    } catch (error) {
      console.error('[realtime-outbox] poll failed', {
        stage: this.stage,
        errorName: error instanceof Error ? error.name : typeof error,
      })
    } finally {
      if (generation === this.generation) {
        this.polling = false
        this.schedule(delay)
      }
    }
  }

  private wake(generation: number): void {
    if (this.stopped || this.activeSubscription?.generation !== generation) return
    if (this.polling) {
      this.wakePending = true
      return
    }
    if (this.timer?.immediate) return
    if (this.timer) {
      this.clearTimer(this.timer.handle)
      this.timer = undefined
    }
    this.schedule(0)
  }

  /** Authenticated connection hint only. The Router still checks each recipient. */
  wakeOwner(userId: number | null): void {
    if (this.activeRun) this.reconnected.add(userId)
    if (this.retryAfter.delete(userId)) this.wake(this.generation)
  }

  async runOnce(): Promise<void> {
    await this.runBatch()
  }

  private async runBatch(): Promise<boolean> {
    if (this.activeRun) return this.activeRun
    const run = this.consume()
    this.activeRun = run
    try {
      return await run
    } finally {
      this.activeRun = undefined
      this.reconnected.clear()
    }
  }

  private async consume(): Promise<boolean> {
    const now = Date.now()
    const deferredOwners: Array<number | null> = []
    for (const [owner, retry] of this.retryAfter) {
      if (retry.until > now) deferredOwners.push(owner)
    }
    this.stage = 'claim'
    const claim = await this.options.repository.claimUndelivered(this.batchSize, deferredOwners)
    const unavailable = new Map<number | null, 'offline' | 'locked'>()
    const delivered: number[] = []
    try {
      this.stage = 'prepare'
      if (claim.rows.length && this.options.prepareBatch) await this.options.prepareBatch(claim.rows)
      this.stage = 'deliver'
      for (const delivery of claim.rows) {
        const receipt = delivery.audience === 'interaction-origin'
          && delivery.payload.operation !== 'mcp_elicitation_response'
        // A reconnect in the middle of a batch must replay the first missed
        // receipt before any later receipt for this owner.
        if (receipt && unavailable.has(delivery.userId)) continue
        if (await this.options.deliver(delivery) !== false) delivered.push(delivery.outboxId)
        else if (receipt) unavailable.set(delivery.userId, 'offline')
      }
      this.stage = 'mark'
      if (delivered.length) await claim.markDelivered(delivered)
      this.stage = 'commit'
      await claim.commit()
    } catch (error) {
      await claim.rollback()
      throw error
    }

    // A missed send is stronger evidence than a later gap for the same owner.
    for (const owner of claim.blockedOwners ?? []) {
      if (!unavailable.has(owner)) unavailable.set(owner, 'locked')
    }
    const committedAt = Date.now()
    let retryNow = false
    for (const [owner, reason] of unavailable) {
      if (this.reconnected.has(owner)) {
        retryNow = true
      } else if (reason === 'offline') {
        this.retryAfter.set(owner, { until: committedAt + OWNER_RETRY_MS })
      } else {
        const previous = this.retryAfter.get(owner)?.lockDelayMs
        const lockDelayMs = previous ? Math.min(previous * 2, MAX_LOCK_RETRY_MS) : INITIAL_LOCK_RETRY_MS
        this.retryAfter.set(owner, { until: committedAt + lockDelayMs, lockDelayMs })
      }
    }
    // Only drop expired entries after a successful claim. An unrelated wake
    // before a lock's deadline must preserve both its deadline and backoff.
    for (const [owner, retry] of this.retryAfter) {
      if (retry.until <= now) this.retryAfter.delete(owner)
    }
    const full = (claim.claimedCount ?? claim.rows.length) === this.batchSize
    return retryNow || (full && (delivered.length > 0 || unavailable.size > 0))
  }

  start(): Promise<void> {
    if (!this.stopped) return this.pendingStarts.get(this.generation) ?? Promise.resolve()
    this.stopped = false
    const generation = ++this.generation
    const run = (async () => {
      try {
        const unsubscribe = await this.options.repository.subscribe?.(() => this.wake(generation))
        if (this.stopped || generation !== this.generation) {
          await unsubscribe?.()
          return
        }
        const previous = this.activeSubscription
        this.activeSubscription = { generation, unsubscribe }
        await previous?.unsubscribe?.()
        this.schedule(0)
      } catch (error) {
        if (generation === this.generation) this.stopped = true
        throw error
      }
    })()
    this.pendingStarts.set(generation, run)
    void run.finally(() => {
      if (this.pendingStarts.get(generation) === run) this.pendingStarts.delete(generation)
    }).catch(() => undefined)
    return run
  }

  async stop(): Promise<void> {
    ++this.generation
    this.stopped = true
    this.polling = false
    if (this.timer) {
      this.clearTimer(this.timer.handle)
      this.timer = undefined
    }
    const activeSubscription = this.activeSubscription
    this.activeSubscription = undefined
    const pendingStarts = [...this.pendingStarts.values()]
    let failure: unknown
    try {
      await activeSubscription?.unsubscribe?.()
      const starts = await Promise.allSettled(pendingStarts)
      const rejectedStart = starts.find((result) => result.status === 'rejected')
      if (rejectedStart?.status === 'rejected') throw rejectedStart.reason
      await this.activeRun
    } catch (error) {
      failure = error
    }
    if (failure !== undefined) throw failure
  }
}

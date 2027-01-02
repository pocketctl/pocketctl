import { allowedDocumentHosts, isSessionDocumentArtifactEvent } from '../session-documents/materializer.js'
import { retiredIngressSessions } from './deleted-sessions.js';
import { followsLiveBatchMember, OBSERVED_TOOL_MAX_BYTES } from './live-continuation.js'
import type pg from 'pg'
import type { AckCheckpoint, IngressEnvelope, PriorityClass } from './types.js'
import type { MaterializationContext } from '../materialization/types.js'
import { inboxClaimSeconds, inboxPoolWait } from '../metrics.js'
import { isSideEffectFreeReplay, REPLAY_BATCH_MAX_BYTES } from '../materialization/replay-batch-policy.js'

export interface InboxRow {
  inboxId: number;
  userId: number | null;
  daemonId: string;
  daemonGeneration: number;
  seq: number;
  dedupKey: string;
  sessionId: string | null;
  eventType: string;
  priorityClass: number;
  schemaVersion: number;
  occurredAt: Date | null;
  receivedAt: Date;
  payload: Record<string, unknown>;
  materializationContext: MaterializationContext;
  status: number;
  attempts: number;
  availableAt: Date;
  claimedAt: Date | null;
  claimedBy: string | null;
  completedAt: Date | null;
  materializedEventId: number | null;
  lastError: string | null;
}

export interface ClaimBatchOptions {
  workerId: string;
  limit: number;
  shardCount: number;
  shardIndex: number;
}

export interface ClaimFence {
  inboxId: number;
  attempts: number;
}

export class LostClaimError extends Error {
  constructor(readonly inboxId: number) {
    super('inbox claim lost')
    this.name = 'LostClaimError'
  }
}

interface CheckpointRow {
  daemon_id: string;
  daemon_generation: string;
  ack_seq: string;
}

interface CanonicalRow {
  inbox_id: string;
  user_id: number | null;
  dedup_key: string;
}

interface ExistingReceiptRow {
  inbox_id: string | null;
  daemon_id: string;
  daemon_generation: string;
  seq: string;
  user_id: number | null;
  dedup_key: string | null;
}

interface ClaimedRow {
  inbox_id: string;
  user_id: number | null;
  daemon_id: string;
  daemon_generation: string;
  seq: string;
  dedup_key: string;
  session_id: string | null;
  event_type: string;
  priority_class: number;
  schema_version: number;
  occurred_at: Date | null;
  received_at: Date;
  payload: Record<string, unknown>;
  materialization_context: MaterializationContext;
  status: number;
  attempts: number;
  available_at: Date;
  claimed_at: Date | null;
  claimed_by: string | null;
  completed_at: Date | null;
  materialized_event_id: string | null;
  last_error: string | null;
}

const PRIORITY_CLASS: Record<PriorityClass, number> = {
  control: 0,
  live: 1,
  replay: 2,
  aggregate: 3,
}

function checkpointKey(daemonId: string, daemonGeneration: number): string {
  return `${daemonId}\0${daemonGeneration}`
}

function canonicalKey(userId: number | null, dedupKey: string): string {
  return JSON.stringify([userId ?? 0, dedupKey])
}

function transportKey(event: IngressEnvelope): string {
  return `${checkpointKey(event.daemonId, event.daemonGeneration)}\0${event.seq}`
}

function receiptTransportKey(row: ExistingReceiptRow): string {
  return `${checkpointKey(row.daemon_id, Number(row.daemon_generation))}\0${row.seq}`
}

function toCheckpoint(row: CheckpointRow): AckCheckpoint {
  return {
    daemonId: row.daemon_id,
    daemonGeneration: Number(row.daemon_generation),
    ackSeq: Number(row.ack_seq),
  }
}

function toInboxRow(row: ClaimedRow): InboxRow {
  return {
    inboxId: Number(row.inbox_id),
    userId: row.user_id,
    daemonId: row.daemon_id,
    daemonGeneration: Number(row.daemon_generation),
    seq: Number(row.seq),
    dedupKey: row.dedup_key,
    sessionId: row.session_id,
    eventType: row.event_type,
    priorityClass: row.priority_class,
    schemaVersion: row.schema_version,
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    payload: row.payload,
    materializationContext: row.materialization_context ?? {},
    status: row.status,
    attempts: row.attempts,
    availableAt: row.available_at,
    claimedAt: row.claimed_at,
    claimedBy: row.claimed_by,
    completedAt: row.completed_at,
    materializedEventId: row.materialized_event_id === null ? null : Number(row.materialized_event_id),
    lastError: row.last_error,
  }
}

async function lockCheckpoint(
  client: pg.PoolClient,
  daemonId: string,
  daemonGeneration: number,
): Promise<AckCheckpoint> {
  const key = [daemonId, daemonGeneration]
  const selectForUpdate = `SELECT daemon_id, daemon_generation, ack_seq
    FROM daemon_ack_checkpoint WHERE daemon_id=$1 AND daemon_generation=$2 FOR UPDATE`
  const existing = await client.query<CheckpointRow>(selectForUpdate, key)
  if (existing.rows[0]) return toCheckpoint(existing.rows[0])

  // Registration normally creates the checkpoint. Concurrent first writers
  // can both miss the SELECT. Only the winner owns the inserted row; the
  // loser locks the winner's committed value using a fresh statement snapshot.
  const inserted = await client.query<CheckpointRow>(
    `INSERT INTO daemon_ack_checkpoint (daemon_id, daemon_generation, ack_seq)
     VALUES ($1, $2, 0) ON CONFLICT (daemon_id, daemon_generation) DO NOTHING
     RETURNING daemon_id, daemon_generation, ack_seq`, key,
  )
  const row = inserted.rows[0] ?? (await client.query<CheckpointRow>(selectForUpdate, key)).rows[0]
  if (!row) throw new Error('checkpoint row unavailable after initialization')
  return toCheckpoint(row)
}

async function upsertCanonicalInboxRows(
  client: pg.PoolClient,
  events: IngressEnvelope[],
): Promise<Map<string, number>> {
  const unique = new Map<string, IngressEnvelope>()
  for (const event of events) {
    const key = canonicalKey(event.userId, event.dedupKey)
    if (!unique.has(key)) unique.set(key, event)
  }
  if (unique.size === 0) return new Map()

  const values: unknown[] = []
  const tuples: string[] = []
  const orderedCanonicalEvents = [...unique.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, event]) => event)
  for (const event of orderedCanonicalEvents) {
    const offset = values.length
    values.push(
      event.userId,
      event.daemonId,
      event.daemonGeneration,
      event.seq,
      event.dedupKey,
      event.sessionId,
      event.eventType,
      PRIORITY_CLASS[event.priority],
      event.receivedAt,
      event.payload,
      event.materializationContext,
    )
    tuples.push(
      `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, `
      + `$${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11})`,
    )
  }
  const result = await client.query<CanonicalRow>(
    `INSERT INTO event_inbox
       (user_id, daemon_id, daemon_generation, seq, dedup_key, session_id, event_type,
        priority_class, received_at, payload, materialization_context)
     VALUES ${tuples.join(', ')}
     ON CONFLICT ((COALESCE(user_id, 0)), dedup_key)
     DO UPDATE SET dedup_key = EXCLUDED.dedup_key
     RETURNING inbox_id, user_id, dedup_key`,
    values,
  )
  return new Map(result.rows.map((row) => [
    canonicalKey(row.user_id, row.dedup_key),
    Number(row.inbox_id),
  ]))
}

async function lockAndFilterExistingReceipts(
  client: pg.PoolClient,
  events: IngressEnvelope[],
  retired: Set<string>,
): Promise<IngressEnvelope[]> {
  const coordinates = new Map<string, IngressEnvelope>()
  for (const event of events) {
    const key = transportKey(event)
    const existing = coordinates.get(key)
    if (existing && canonicalKey(existing.userId, existing.dedupKey) !== canonicalKey(event.userId, event.dedupKey)) {
      throw new Error('transport coordinate canonical mismatch')
    }
    if (!existing) coordinates.set(key, event)
  }
  if (coordinates.size === 0) return []

  const values: unknown[] = []
  const tuples: string[] = []
  for (const event of coordinates.values()) {
    const offset = values.length
    values.push(event.daemonId, event.daemonGeneration, event.seq)
    tuples.push(`($${offset + 1}::varchar, $${offset + 2}::bigint, $${offset + 3}::bigint)`)
  }
  const existing = await client.query<ExistingReceiptRow>(
    `WITH incoming(daemon_id, daemon_generation, seq) AS (
       VALUES ${tuples.join(', ')}
     )
     SELECT receipt.inbox_id, receipt.daemon_id, receipt.daemon_generation, receipt.seq,
            inbox.user_id, inbox.dedup_key
     FROM incoming
     JOIN event_inbox_receipt receipt
       ON receipt.daemon_id = incoming.daemon_id
      AND receipt.daemon_generation = incoming.daemon_generation
      AND receipt.seq = incoming.seq
     LEFT JOIN event_inbox inbox ON inbox.inbox_id = receipt.inbox_id
     ORDER BY inbox.inbox_id ASC, receipt.receipt_id ASC
     FOR UPDATE OF receipt`,
    values,
  )

  const existingKeys = new Set<string>()
  for (const row of existing.rows) {
    const key = receiptTransportKey(row)
    const event = coordinates.get(key)
    const matchesReceiptOnly = row.inbox_id === null && (event?.receiptOnly === true || (event?.sessionId != null && retired.has(event.sessionId))
      || (event && isSessionDocumentArtifactEvent(event.eventType)))
    const matchesCanonical = row.inbox_id !== null && event?.receiptOnly !== true
      && row.dedup_key !== null
      && canonicalKey(row.user_id, row.dedup_key) === canonicalKey(event?.userId ?? null, event?.dedupKey ?? '')
    if (!event || (!matchesReceiptOnly && !matchesCanonical)) {
      throw new Error('transport coordinate canonical mismatch')
    }
    existingKeys.add(key)
  }
  return [...coordinates.entries()]
    .filter(([key]) => !existingKeys.has(key))
    .map(([, event]) => event)
}

async function insertTransportReceipts(
  client: pg.PoolClient,
  events: IngressEnvelope[],
  inboxIds: Map<string, number>,
): Promise<void> {
  if (events.length === 0) return
  const values: unknown[] = []
  const tuples: string[] = []
  for (const event of events) {
    const inboxId = event.receiptOnly
      ? null
      : inboxIds.get(canonicalKey(event.userId, event.dedupKey))
    if (!event.receiptOnly && inboxId === undefined) {
      throw new Error('canonical inbox row unavailable for receipt')
    }
    const offset = values.length
    values.push(inboxId, event.daemonId, event.daemonGeneration, event.seq, event.receivedAt)
    tuples.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5})`)
  }
  await client.query(
    `INSERT INTO event_inbox_receipt
       (inbox_id, daemon_id, daemon_generation, seq, received_at)
     VALUES ${tuples.join(', ')}
     ON CONFLICT (daemon_id, daemon_generation, seq) DO NOTHING`,
    values,
  )
}

async function advanceContiguousCheckpoint(
  client: pg.PoolClient,
  checkpoint: AckCheckpoint,
): Promise<AckCheckpoint> {
  const contiguous = await client.query<{ ack_seq: string }>(
    `WITH RECURSIVE contiguous(seq) AS (
       SELECT $3::bigint
       UNION ALL
       SELECT receipt.seq
       FROM contiguous
       JOIN event_inbox_receipt receipt
         ON receipt.daemon_id = $1
        AND receipt.daemon_generation = $2
        AND receipt.seq = contiguous.seq + 1
     )
     UPDATE daemon_ack_checkpoint AS checkpoint
     SET ack_seq = prefix.high, updated_at = NOW()
     FROM (SELECT MAX(seq) AS high FROM contiguous) prefix
     WHERE checkpoint.daemon_id = $1 AND checkpoint.daemon_generation = $2
       AND checkpoint.ack_seq < prefix.high
     RETURNING checkpoint.ack_seq::text AS ack_seq`,
    [checkpoint.daemonId, checkpoint.daemonGeneration, checkpoint.ackSeq],
  )
  return { ...checkpoint, ackSeq: Number(contiguous.rows[0]?.ack_seq ?? checkpoint.ackSeq) }
}

export class InboxRepository {
  private claimStatementName: string | undefined = 'pocketctl_inbox_claim_v2'

  constructor(private readonly pool: pg.Pool) {}

  async persistBatch(events: IngressEnvelope[]): Promise<Map<string, AckCheckpoint>> {
    const poolWaitStartedAt = performance.now()
    const client = await this.pool.connect()
    inboxPoolWait.observe(Math.max(0, (performance.now() - poolWaitStartedAt) / 1000))
    try {
      await client.query('BEGIN')

      const generationInputs = new Map<string, { daemonId: string; daemonGeneration: number }>()
      for (const event of events) {
        generationInputs.set(checkpointKey(event.daemonId, event.daemonGeneration), {
          daemonId: event.daemonId,
          daemonGeneration: event.daemonGeneration,
        })
      }
      const orderedGenerations = [...generationInputs.entries()]
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)

      const checkpoints = new Map<string, AckCheckpoint>()
      for (const [key, input] of orderedGenerations) {
        checkpoints.set(key, await lockCheckpoint(client, input.daemonId, input.daemonGeneration))
      }

      const unackedEvents = events.filter((event) => {
        const checkpoint = checkpoints.get(checkpointKey(event.daemonId, event.daemonGeneration))
        return Boolean(checkpoint && event.seq > checkpoint.ackSeq)
      })
      const sessionIds = new Set<string>()
      for (const event of unackedEvents) {
        if (event.sessionId && !event.receiptOnly) sessionIds.add(event.sessionId)
      }
      const retired = await retiredIngressSessions(client, [...sessionIds])
      const unseen = await lockAndFilterExistingReceipts(client, unackedEvents, retired)
      // Keep the contiguous ACK without retaining retired file payloads.
      // Ordinary session batches never need an additional database query.
      const legacyIds = new Set<string>()
      for (const event of unseen) {
        if (!event.receiptOnly && event.sessionId && isSessionDocumentArtifactEvent(event.eventType)) {
          legacyIds.add(event.sessionId)
        }
      }
      const allowed = legacyIds.size ? await allowedDocumentHosts(client, [...legacyIds]) : undefined
      const pendingEvents = unseen.map(event => {
        if (event.sessionId && retired.has(event.sessionId)) return { ...event, receiptOnly: true }
        if (event.receiptOnly || !isSessionDocumentArtifactEvent(event.eventType)) return event
        const host = event.sessionId && allowed?.get(event.sessionId)
        if (!host || host.user_id !== event.userId || host.daemon_id !== event.daemonId) {
          return { ...event, receiptOnly: true }
        }
        return event
      })

      const inboxIds = await upsertCanonicalInboxRows(
        client,
        pendingEvents.filter((event) => !event.receiptOnly),
      )
      await insertTransportReceipts(client, pendingEvents, inboxIds)

      for (const [key, checkpoint] of checkpoints) {
        checkpoints.set(key, await advanceContiguousCheckpoint(client, checkpoint))
      }

      await client.query('COMMIT')
      return checkpoints
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async seedCheckpoint(
    daemonId: string,
    daemonGeneration: number,
    ackedSeq: number,
    bootstrapOnly = false,
  ): Promise<AckCheckpoint> {
    const result = await this.pool.query<CheckpointRow>(
      `INSERT INTO daemon_ack_checkpoint (daemon_id, daemon_generation, ack_seq)
       VALUES ($1, $2, $3)
       ON CONFLICT (daemon_id, daemon_generation) DO UPDATE SET
         ack_seq = CASE WHEN $4 THEN daemon_ack_checkpoint.ack_seq
                        ELSE GREATEST(daemon_ack_checkpoint.ack_seq, EXCLUDED.ack_seq) END,
         updated_at = CASE
           WHEN NOT $4 AND EXCLUDED.ack_seq > daemon_ack_checkpoint.ack_seq THEN NOW()
           ELSE daemon_ack_checkpoint.updated_at
         END
       RETURNING daemon_id, daemon_generation, ack_seq`,
      [daemonId, daemonGeneration, ackedSeq, bootstrapOnly],
    )
    return toCheckpoint(result.rows[0])
  }

  async claimBatch(options: ClaimBatchOptions): Promise<InboxRow[]> {
    const limit = Math.max(0, Math.trunc(options.limit))
    const shardCount = Math.trunc(options.shardCount)
    const shardIndex = Math.trunc(options.shardIndex)
    if (limit === 0) return []
    if (shardCount < 1 || shardIndex < 0 || shardIndex >= shardCount) {
      throw new Error('invalid inbox shard')
    }
    const claimStartedAt = performance.now()
    try {
      // Seek directly to each stream's first unresolved row using
      // idx_event_inbox_stream_unresolved. DISTINCT ON traverses every pending
      // row on every claim (or scans/sorts the whole table as visibility drifts).
      // Include claimed and retry-delayed heads here: filtering them before
      // choosing the head would let a successor overtake its ordering fence.
      // Probe the eligible IDs by primary key. With empty-queue statistics a
      // status filter on the UPDATE target can scan the whole burst per head.
      // Recheck the locked version: another worker may have committed since
      // stream_heads was read, before FOR UPDATE acquired the row.
      // Only a verified review receipt awaiting native evidence may yield.
      // Lock that head before selecting a successor. Never skip a normal
      // retry fence or claim a due receipt while its successor is in flight.
      const name = this.claimStatementName
      const text = `WITH RECURSIVE stream_heads AS (
         (SELECT daemon_id, daemon_generation, inbox_id, status, available_at,
             (event_type='user_message_receipt' AND last_error='review_input_pending') IS TRUE AS parked
          FROM event_inbox
          WHERE status IN (0, 1)
          ORDER BY daemon_id, daemon_generation, seq, inbox_id
          LIMIT 1)
         UNION ALL
         SELECT next_head.daemon_id, next_head.daemon_generation, next_head.inbox_id,
                next_head.status, next_head.available_at, next_head.parked
         FROM stream_heads previous_head
         CROSS JOIN LATERAL (
           SELECT daemon_id, daemon_generation, inbox_id, status, available_at,
             (event_type='user_message_receipt' AND last_error='review_input_pending') IS TRUE AS parked
           FROM event_inbox
           WHERE status IN (0, 1)
             AND (daemon_id, daemon_generation)
                 > (previous_head.daemon_id, previous_head.daemon_generation)
           ORDER BY daemon_id, daemon_generation, seq, inbox_id
           LIMIT 1
         ) next_head
       ),
       eligible_heads AS (
         SELECT * FROM stream_heads WHERE status=0
           AND MOD(ABS(hashtext(daemon_id)::bigint), $2::bigint) = $3::bigint
       ),
       parked_heads AS (
         SELECT h.* FROM eligible_heads h
         JOIN event_inbox locked ON locked.inbox_id=h.inbox_id
         WHERE h.parked AND locked.status=0 AND locked.last_error='review_input_pending'
         FOR UPDATE OF locked SKIP LOCKED
       ),
       candidates AS (
         SELECT inbox.inbox_id
         FROM event_inbox inbox
         WHERE inbox.inbox_id = ANY(ARRAY(
           SELECT inbox_id FROM eligible_heads WHERE NOT parked AND available_at <= NOW()
           UNION ALL
           SELECT CASE WHEN h.available_at <= NOW() THEN h.inbox_id ELSE follower.inbox_id END
           FROM parked_heads h
           LEFT JOIN LATERAL (
             SELECT i.inbox_id, i.status FROM event_inbox i
             WHERE i.daemon_id=h.daemon_id AND i.daemon_generation=h.daemon_generation
               AND i.status IN (0,1)
               AND NOT (i.status=0 AND i.event_type='user_message_receipt'
                        AND i.last_error IS NOT DISTINCT FROM 'review_input_pending')
             ORDER BY i.seq,i.inbox_id LIMIT 1
           ) follower ON true
           WHERE follower.status IS DISTINCT FROM 1
         )) AND (inbox.status = 0 AND inbox.available_at <= NOW()) IS TRUE
         ORDER BY inbox.priority_class ASC,
                  inbox.received_at ASC,
                  inbox.inbox_id ASC
         FOR UPDATE OF inbox SKIP LOCKED
         LIMIT $4
       ),
       claimed AS (
       UPDATE event_inbox inbox
       SET status = 1,
           attempts = inbox.attempts + 1,
           claimed_at = NOW(),
           claimed_by = $1,
           last_error = NULL
       WHERE inbox.inbox_id = ANY(ARRAY(
         SELECT inbox_id FROM candidates
       ))
       RETURNING inbox.*
       )
       SELECT * FROM claimed
       ORDER BY priority_class ASC, received_at ASC, inbox_id ASC`
      const values = [options.workerId, shardCount, shardIndex, limit]
      const result = await this.pool.query<ClaimedRow>({ name, text, values }).catch((error) => {
        // A multiplexed connection can lose its named plan. An online schema
        // change can invalidate its result descriptor. Both fail before the
        // UPDATE executes. Never repeat a claim after an ambiguous I/O error.
        const invalidPlan = error?.code === '26000' || error?.code === '42P05' ||
          (error?.code === '0A000' && error?.routine === 'RevalidateCachedQuery')
        if (!name || !invalidPlan) throw error
        this.claimStatementName = undefined
        return this.pool.query<ClaimedRow>(text, values)
      })
      return result.rows.map(toInboxRow)
    } finally {
      inboxClaimSeconds.observe(Math.max(0, (performance.now() - claimStartedAt) / 1000))
    }
  }
  async previewLiveFollowers(head: InboxRow, limit: number): Promise<InboxRow[]> {
    return this.readLiveFollowers(this.pool, head, limit)
  }

  async stillOwnsClaim(head: InboxRow, workerId: string): Promise<boolean> {
    const result = await this.pool.query(`SELECT 1 FROM event_inbox
      WHERE inbox_id=$1 AND status=1 AND claimed_by=$2 AND attempts=$3`, [head.inboxId, workerId, head.attempts])
    return result.rowCount === 1
  }

  // Called inside the first child's completion transaction. Followers are
  // merely observed here. No attempt is spent until its predecessor completes.
  async readLiveFollowers(client: Pick<pg.PoolClient, 'query'>, head: InboxRow, limit: number): Promise<InboxRow[]> {
    const text = head.eventType === 'agent_text'
    // The LIMIT precedes all eligibility checks so a blocker cannot expose its suffix.
    // Window the cheap checks first, avoiding JSON serialization after a non-live head.
    // Bound logical wire bytes too: TOAST can compress a very large envelope.
    const result = await client.query<ClaimedRow>(`WITH heads AS MATERIALIZED (
        SELECT i.* FROM event_inbox i WHERE daemon_id=$1 AND daemon_generation=$2 AND status IN (0,1) AND inbox_id<>$5
        ORDER BY seq,inbox_id LIMIT $3
      ), candidates AS (
        SELECT h.*, bool_and(status=0 AND available_at<=NOW() AND priority_class=1 AND event_type=ANY($6::text[]))
          OVER (ORDER BY seq,inbox_id) AS live_prefix FROM heads h
      ), bounded AS (
        SELECT inbox_id, bool_and(CASE
          WHEN NOT live_prefix THEN false
          WHEN pg_column_size(payload)>$4 OR pg_column_size(materialization_context)>$4 THEN false
          ELSE octet_length(payload::text)::bigint + octet_length(materialization_context::text)
            + octet_length(dedup_key) + coalesce(octet_length(claimed_by),0)
            + coalesce(octet_length(last_error),0) <= $4 END)
          OVER (ORDER BY seq,inbox_id) AS fits FROM candidates
      )
      SELECT h.* FROM heads h JOIN bounded USING(inbox_id) WHERE fits ORDER BY h.seq,h.inbox_id`,
      [head.daemonId, head.daemonGeneration, Math.min(limit, 7), text ? 8192 : OBSERVED_TOOL_MAX_BYTES,
        head.inboxId, text ? ['agent_text'] : ['tool_call','tool_result']])
    const followers: InboxRow[] = []
    let previous = head
    for (const raw of result.rows) {
      const row = toInboxRow(raw)
      if (!followsLiveBatchMember(previous, row)) break
      followers.push(row)
      previous = row
    }
    return followers
  }

  // New lower-sequence ingress or another claimant may invalidate a preview.
  // Probe the first unresolved row (including delayed/claimed blockers) again.
  async claimLiveSuccessor(client: pg.PoolClient, candidate: InboxRow, workerId: string): Promise<InboxRow | undefined> {
    const claimed = await client.query<Pick<ClaimedRow, 'attempts' | 'claimed_at'>>(`WITH unlocked AS (
        SELECT inbox_id FROM event_inbox
        WHERE inbox_id=$1 AND attempts=$3 AND status=0 AND available_at<=NOW()
          AND inbox_id=(SELECT inbox_id FROM event_inbox WHERE daemon_id=$4 AND daemon_generation=$5
            AND status IN (0,1) ORDER BY seq,inbox_id LIMIT 1)
        FOR UPDATE SKIP LOCKED
      )
      UPDATE event_inbox SET status=1,attempts=attempts+1,claimed_at=NOW(),claimed_by=$2,last_error=NULL
      WHERE inbox_id IN (SELECT inbox_id FROM unlocked)
      RETURNING attempts,claimed_at`, [candidate.inboxId, workerId, candidate.attempts, candidate.daemonId, candidate.daemonGeneration])
    const lease = claimed.rows[0]
    // Ingress payload, identity and context are immutable after persistence.
    if (lease) return { ...candidate, status: 1, attempts: lease.attempts, claimedAt: lease.claimed_at,
      claimedBy: workerId, lastError: null }
  }

  /** Read a bounded prefix. Followers remain pending until the atomic batch commits. */
  async readReplayPrefix(head: InboxRow, limit = 32): Promise<InboxRow[]> {
    if (head.priorityClass !== 2 || !isSideEffectFreeReplay({ ...head, context: head.materializationContext }))
      return [];
    const size = Math.min(31, Math.max(0, Math.trunc(limit) - 1));
    if (!size)
      return [];
    const next = await this.pool.query<ClaimedRow>(`SELECT * FROM event_inbox WHERE daemon_id=$1 AND daemon_generation=$2
     AND status IN(0,1) AND (seq,inbox_id)>($3,$4) ORDER BY seq,inbox_id LIMIT $5`, [head.daemonId, head.daemonGeneration, head.seq, head.inboxId, size]);
    const prefix: InboxRow[] = [];
    let bytes = Buffer.byteLength(JSON.stringify(head.payload));
    if (bytes > REPLAY_BATCH_MAX_BYTES)
      return [];
    for (const raw of next.rows) {
      const row = toInboxRow(raw);
      if (row.status !== 0 || row.availableAt.getTime() > Date.now() || row.priorityClass !== 2
        || row.userId !== head.userId || row.sessionId !== head.sessionId
        || !isSideEffectFreeReplay({ ...row, context: row.materializationContext }))
        break;
      bytes += Buffer.byteLength(JSON.stringify(row.payload));
      if (bytes > REPLAY_BATCH_MAX_BYTES)
        break;
      prefix.push(row);
    }
    if (!prefix.length)
      return [];
    return prefix;
  }

  async reschedule(
    inboxId: number,
    attempts: number,
    availableAt: Date,
    error: string,
    workerId: string,
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE event_inbox
       SET status = 0,
           attempts = $2,
           available_at = $3,
           claimed_at = NULL,
           claimed_by = NULL,
           completed_at = NULL,
           last_error = $4
       WHERE inbox_id = $1
         AND status = 1
         AND claimed_by = $5
         AND attempts = $2`,
      [inboxId, attempts, availableAt, error, workerId],
    )
    if (result.rowCount !== 1) throw new LostClaimError(inboxId)
  }

  async renewClaims(claims: ClaimFence[], workerId: string): Promise<Set<number>> {
    if (claims.length === 0) return new Set()
    const result = await this.pool.query<{ inbox_id: string }>(
      `WITH claim_fences(inbox_id, attempts) AS (
         SELECT * FROM UNNEST($1::bigint[], $2::int[])
       )
       UPDATE event_inbox inbox
       SET claimed_at = NOW()
       FROM claim_fences
       WHERE inbox.inbox_id = claim_fences.inbox_id
         AND inbox.attempts = claim_fences.attempts
         AND inbox.status = 1
         AND inbox.claimed_by = $3
       RETURNING inbox.inbox_id`,
      [
        claims.map((claim) => claim.inboxId),
        claims.map((claim) => claim.attempts),
        workerId,
      ],
    )
    return new Set(result.rows.map((row) => Number(row.inbox_id)))
  }

  async complete(inboxId: number, eventId: number | null, workerId: string, attempts: number): Promise<void> {
    const result = await this.pool.query(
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
    if (result.rowCount !== 1) throw new LostClaimError(inboxId)
  }

  async deadLetter(inboxId: number, attempts: number, error: string, workerId: string): Promise<void> {
    const result = await this.pool.query(
      `UPDATE event_inbox
       SET status = 3,
           attempts = $2,
           claimed_at = NULL,
           claimed_by = NULL,
           completed_at = NOW(),
           last_error = $3
       WHERE inbox_id = $1
         AND status = 1
         AND claimed_by = $4
         AND attempts = $2`,
      [inboxId, attempts, error, workerId],
    )
    if (result.rowCount !== 1) throw new LostClaimError(inboxId)
  }

  async resetStaleClaims(leaseMs = 300_000, limit = 1_000): Promise<number> {
    const boundedLeaseMs = Math.max(1, Math.trunc(leaseMs))
    const boundedLimit = Math.max(1, Math.trunc(limit))
    const result = await this.pool.query(
      `WITH stale AS (
         SELECT inbox_id
         FROM event_inbox
         WHERE status = 1
           AND claimed_at < NOW() - make_interval(secs => $1::double precision / 1000)
         ORDER BY claimed_at ASC, inbox_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE event_inbox inbox
       SET status = 0,
           available_at = NOW(),
           claimed_at = NULL,
           claimed_by = NULL,
           completed_at = NULL
       FROM stale
       WHERE inbox.inbox_id = stale.inbox_id`,
      [boundedLeaseMs, boundedLimit],
    )
    return result.rowCount ?? 0
  }
}

// A seeded high watermark alone is not evidence of a particular source. The
// shadow writer must also find the original canonical receipt in this scope.
export async function hasUsageReceipt(db: Pick<pg.PoolClient,'query'>,owner:number,daemon:string,
  session:string,generation:number,seq:number):Promise<boolean>{
  const result = await db.query(`SELECT 1 FROM public.event_inbox_receipt r
    JOIN public.daemon_ack_checkpoint c USING(daemon_id,daemon_generation)
    JOIN public.event_inbox i ON i.inbox_id=r.inbox_id
    WHERE r.daemon_id=$1 AND r.daemon_generation=$2 AND r.seq=$3 AND c.ack_seq>=r.seq
      AND i.user_id=$4 AND i.daemon_id=r.daemon_id AND i.session_id=$5
      AND i.event_type IN ('agent_text','tool_call','tool_result')`,[daemon,generation,seq,owner,session])
  return result.rowCount===1
}

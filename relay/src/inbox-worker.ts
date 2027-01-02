import { ReviewInputPending } from './materialization/review-receipt.js'
import type pg from 'pg'
import { isCanonicalLiveContinuation, isBatchableLiveEvent } from './ingress/live-continuation.js'
import { liveBatchQueueSeconds, observeWorkerStage } from './worker-observability.js'
import {
  InboxRepository,
  LostClaimError,
  type ClaimFence,
  type InboxRow,
} from './ingress/inbox-repository.js'
import type { EventMaterializer } from './materialization/event-materializer.js'
import type { MaterializationInput, MaterializationResult } from './materialization/types.js'
import type { RealtimeOutboxWriter } from './materialization/realtime-outbox.js'
import { isSessionDocumentArtifactEvent } from './session-documents/materializer.js'
import { observeInboxOldest, workerBacklog, workerBatchSize, workerClaimedRows, workerLiveHandoffs, workerDrainPasses, workerRetries } from './metrics.js'
import { isSideEffectFreeReplay } from './materialization/replay-batch-policy.js'
import { INBOX_MAX_ATTEMPTS } from './ingress/types.js'

const STALE_CLAIM_LEASE_MS = 300_000
const STALE_CLAIM_SWEEP_LIMIT = 1_000
const STALE_CLAIM_SWEEP_INTERVAL_MS = 60_000
const CLAIM_HEARTBEAT_INTERVAL_MS = 100_000
const DEFAULT_DRAIN_PASSES = 32

export interface InboxWorkerDeps {
  repository: Pick<InboxRepository, 'claimBatch' | 'complete' | 'reschedule' | 'deadLetter' | 'resetStaleClaims' | 'renewClaims'> & Partial<Pick<InboxRepository, 'readReplayPrefix' | 'readLiveFollowers' | 'claimLiveSuccessor' | 'previewLiveFollowers' | 'stillOwnsClaim'>>
  materializer: Pick<EventMaterializer, 'materialize'> & Partial<Pick<EventMaterializer, 'materializeReplayBatch' | 'materializeLiveBatch' | 'supportsLiveBatch'>>
  artifactMaterializer?: { materialize(input: MaterializationInput): Promise<MaterializationResult> }
  outboxWriter?: Pick<RealtimeOutboxWriter, 'complete'> & Partial<Pick<RealtimeOutboxWriter, 'completeReplayBatch' | 'completeLiveBatch'>>
  workerId: string
  shardCount: number
  shardIndex: number
  streamConcurrency?: number
  batchSize?: number
  pollIntervalMs?: number
  maxDrainPasses?: number
  now?: () => Date
  random?: () => number
  heartbeatIntervalMs?: number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  onDeadLetter?: (row: InboxRow, errorCode: string, releaseBlocker: boolean) => void
}

function errorName(error: unknown): string {
  return error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
}

/** Errors written to the inbox must be category-only: never diagnostics. */
export function safeMaterializationError(error: unknown): string {
  const name = errorName(error)
  if (error instanceof ReviewInputPending) return 'review_input_pending'
  if (name === 'SchemaValidationError') return 'schema_validation'
  if (name === 'OwnershipError') return 'ownership_mismatch'
  if (name === 'MaterializationContextError') return 'materialization_context_missing'
  if (name === 'EphemeralMaterializationError') return 'ephemeral_event_rejected'
  // ADR-0003: journaling an unownable canonical event is an authorization
  // defect, not a transient failure.
  if (name === 'ExtensionJournalOwnerMissingError') return 'extension_journal_owner_missing'
  if (name === 'ClientEventOwnershipError') return 'client_event_ownership_mismatch'
  if (name === 'SessionDocumentProtocolError' || name === 'SessionDocumentIntegrityError') return 'document_integrity'
  if (name === 'SessionDocumentNotFoundError') return 'document_session_not_found'
  if (name === 'SessionDocumentExpiredError') return 'document_upload_expired'
  if (name === 'SessionDocumentMaterializerUnavailableError') return 'document_materializer_unavailable'
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (code === '42501') return 'database_permission_denied'
  if (code === 'session_ownership_violation' || code === 'unknown_daemon_session'
    || code === 'quota_reservation_binding_mismatch') return code
  if (['replay_payload_conflict', 'replay_provenance_conflict', 'replay_canonical_unavailable'].includes(code)) return code
  const message = error instanceof Error ? error.message : ''
  if (message === 'canonical_source_header_mismatch') return 'canonical_source_header_mismatch'
  if (code.startsWith('08') || code.startsWith('53') || code === '57P01' || code === '57P03') return 'database_unavailable'
  return 'materialization_failed'
}

/**
 * Security rejections are permanent: retrying an ownership violation can
 * never succeed, so the row dead-letters immediately without outbox delivery.
 */
export function isPermanentMaterializationError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (['replay_payload_conflict', 'replay_provenance_conflict'].includes(code)) return true
  if (code === 'session_ownership_violation' || code === 'unknown_daemon_session'
    || code === 'quota_reservation_binding_mismatch') return true
  const name = errorName(error)
  // Authorization defects identified by class: an unownable event can never
  // succeed on retry, so it dead-letters immediately. ClientEventOwnership
  // currently rejects synchronously on the WebSocket path; the entry stays
  // so future inbox ingestion of client events keeps the same semantics.
  return name === 'ExtensionJournalOwnerMissingError' || name === 'ClientEventOwnershipError'
    || name === 'SessionDocumentProtocolError' || name === 'SessionDocumentIntegrityError'
    || name === 'SessionDocumentNotFoundError' || name === 'SessionDocumentExpiredError'
    || name === 'SessionDocumentMaterializerUnavailableError'
}

export function retryDelayMs(attempts: number, random: () => number): number {
  const base = Math.min(60_000, 250 * 2 ** Math.min(Math.max(0, attempts), 8))
  return base + Math.floor(Math.max(0, Math.min(0.999999, random())) * 250)
}

export function createInboxWorker(deps: InboxWorkerDeps) {
  const streamConcurrency = deps.streamConcurrency ?? 1
  if (!Number.isSafeInteger(streamConcurrency) || streamConcurrency < 1 || streamConcurrency > 8)
    throw new Error('streamConcurrency must be an integer between 1 and 8')
  const batchSize = Math.max(1, Math.trunc(deps.batchSize ?? 32))
  const pollIntervalMs = Math.max(1, Math.trunc(deps.pollIntervalMs ?? 50))
  const maxDrainPasses = Math.max(1, Math.trunc(deps.maxDrainPasses ?? DEFAULT_DRAIN_PASSES))
  const now = deps.now ?? (() => new Date())
  const random = deps.random ?? Math.random
  const heartbeatIntervalMs = Math.min(
    CLAIM_HEARTBEAT_INTERVAL_MS,
    Math.max(1, Math.trunc(deps.heartbeatIntervalMs ?? CLAIM_HEARTBEAT_INTERVAL_MS)),
  )
  const setTimer = deps.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
  const clearTimer = deps.clearTimer ?? ((activeTimer) => clearTimeout(activeTimer))
  let activeRun: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = true
  let lastRecoveryAt = Number.NEGATIVE_INFINITY
  let shouldContinueImmediately = false

  const materializationInput = (row: InboxRow): MaterializationInput => ({
    inboxId: row.inboxId, userId: row.userId, daemonId: row.daemonId, daemonGeneration: row.daemonGeneration,
    sessionId: row.sessionId, eventType: row.eventType, payload: row.payload,
    receivedAt: row.receivedAt, context: row.materializationContext,
  })

  async function processRow(row: InboxRow, assertClaim: () => Promise<void>,
    afterCompletion?: (client: pg.PoolClient) => Promise<void>): Promise<boolean> {
    try {
      await assertClaim()
      const materializer = isSessionDocumentArtifactEvent(row.eventType)
        ? deps.artifactMaterializer
        : deps.materializer
      if (!materializer) {
        const error = new Error('session document artifact materializer unavailable')
        error.name = 'SessionDocumentMaterializerUnavailableError'
        throw error
      }
      const result = await observeWorkerStage('materialize', () => materializer.materialize(materializationInput(row), undefined, { assertClaim }))
      if (deps.outboxWriter) {
        await observeWorkerStage('complete', () => deps.outboxWriter!.complete(
          row.inboxId,
          result.eventId,
          result.deliveries,
          deps.workerId,
          row.attempts,
          ...(afterCompletion ? [afterCompletion] : []),
        ))
      } else {
        await deps.repository.complete(row.inboxId, result.eventId, deps.workerId, row.attempts)
      }
      return true
    } catch (error) {
      if (error instanceof LostClaimError) return false
      const errorCode = safeMaterializationError(error)
      if (isPermanentMaterializationError(error) || row.attempts >= INBOX_MAX_ATTEMPTS) {
        try {
          await deps.repository.deadLetter(row.inboxId, row.attempts, errorCode, deps.workerId)
        } catch (writeError) {
          if (writeError instanceof LostClaimError) return false
          throw writeError
        }
        deps.onDeadLetter?.(row, errorCode, row.priorityClass === 0)
        workerRetries.inc({ outcome: 'dead_letter' })
        return false
      }
      const availableAt = new Date(now().getTime() + retryDelayMs(row.attempts, random))
      try {
        await deps.repository.reschedule(row.inboxId, row.attempts, availableAt, errorCode, deps.workerId)
        workerRetries.inc({ outcome: 'rescheduled' })
      } catch (writeError) {
        if (writeError instanceof LostClaimError) return false
        throw writeError
      }
      return false
    }
  }

  async function processClaimedBatch(): Promise<number> {
    const rows = await deps.repository.claimBatch({
      workerId: deps.workerId,
      limit: batchSize,
      shardCount: deps.shardCount,
      shardIndex: deps.shardIndex,
    })
    workerBacklog.set(rows.length)
    workerBatchSize.observe(rows.length)
    workerClaimedRows.inc(rows.length)
    observeInboxOldest(rows, now())
    const activeClaims = new Map<number, { fence: ClaimFence; owned: boolean }>(
      rows.map((row) => [row.inboxId, {
        fence: { inboxId: row.inboxId, attempts: row.attempts },
        owned: true,
      }]),
    )
    let leaseClosed = false
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
    let heartbeatRun: Promise<void> | undefined

    const scheduleHeartbeat = (): void => {
      if (leaseClosed || heartbeatTimer || heartbeatRun || activeClaims.size === 0) return
      heartbeatTimer = setTimer(() => {
        heartbeatTimer = undefined
        if (leaseClosed) return
        const fences = [...activeClaims.values()]
          .filter((claim) => claim.owned)
          .map((claim) => claim.fence)
        if (fences.length === 0) return
        const run = deps.repository.renewClaims(fences, deps.workerId)
          .then((renewed) => {
            for (const fence of fences) {
              const claim = activeClaims.get(fence.inboxId)
              if (claim && !renewed.has(fence.inboxId)) claim.owned = false
            }
          })
          .catch(() => {
            for (const fence of fences) {
              const claim = activeClaims.get(fence.inboxId)
              if (claim) claim.owned = false
            }
          })
          .finally(() => {
            if (heartbeatRun === run) heartbeatRun = undefined
            scheduleHeartbeat()
          })
        heartbeatRun = run
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
    }

    scheduleHeartbeat()
    // A lane owns a complete stream prefix. Even if a future claim query returns
    // multiple rows per stream, their ordering fence stays intact.
    const groups = new Map<string, InboxRow[]>()
    rows.forEach((row, index) => {
      const key = streamConcurrency === 1 ? String(index) : JSON.stringify([row.daemonId, row.daemonGeneration])
      const group = groups.get(key) ?? []
      group.push(row)
      groups.set(key, group)
    })
    const streams = [...groups.values()]
    let nextStream = 0
    const runLane = async (): Promise<void> => {
      while (nextStream < streams.length) {
        const stream = streams[nextStream++]
        for (const row of stream) {
          const assertClaim = async (): Promise<void> => {
            if (!activeClaims.get(row.inboxId)?.owned) throw new LostClaimError(row.inboxId)
          }
          if (deps.repository.readReplayPrefix && deps.materializer.materializeReplayBatch
            && deps.outboxWriter?.completeReplayBatch && isSideEffectFreeReplay(materializationInput(row))) {
            try {
              const tail = await deps.repository.readReplayPrefix(row, Math.min(32, batchSize))
              if (tail.length) {
                const prefix = [row, ...tail]
                workerBatchSize.observe(prefix.length)
                const complete = deps.outboxWriter.completeReplayBatch.bind(deps.outboxWriter)
                await observeWorkerStage('replay_batch', () => deps.materializer.materializeReplayBatch!(prefix.map(materializationInput), assertClaim, {
                  workerId: deps.workerId,
                  fences: prefix.map(item => ({ inboxId: item.inboxId, attempts: item.attempts })),
                  complete: (client, results) => complete(client, prefix.map((item, i) => ({
                    inboxId: item.inboxId, attempts: item.attempts,
                    eventId: results[i].eventId, deliveries: results[i].deliveries,
                  })), deps.workerId),
                }))
                activeClaims.delete(row.inboxId)
                continue
              }
            } catch {
              // The transaction rolls back followers without claiming them or
              // spending their retries. Preserve the established head retry path.
            }
          }
          let current = row
          let followers: InboxRow[] | undefined
          const limit = Math.min(batchSize, 8)
          if (process.env.RELAY_LIVE_TEXT_BATCH !== 'off' && limit > 1 && deps.materializer.supportsLiveBatch
            && deps.materializer.materializeLiveBatch && deps.outboxWriter?.completeLiveBatch
            && deps.repository.previewLiveFollowers && deps.repository.stillOwnsClaim && isBatchableLiveEvent(row)) {
            try {
              followers = await deps.repository.previewLiveFollowers(row, limit - 1)
              const boundary = followers.findIndex(member => !isBatchableLiveEvent(member))
              const batchTail = boundary < 0 ? followers : followers.slice(0, boundary)
              if (batchTail.length) {
                const prefix = [row, ...batchTail]
                const complete = deps.outboxWriter.completeLiveBatch.bind(deps.outboxWriter)
                const batchStartedAt = Date.now()
                await observeWorkerStage('live_batch', () =>
                  deps.materializer.materializeLiveBatch!(prefix, deps.workerId, assertClaim, complete))
                for (const member of prefix) {
                  liveBatchQueueSeconds.observe(Math.max(0, batchStartedAt - member.receivedAt.getTime()) / 1000)
                }
                workerBatchSize.observe(prefix.length)
                activeClaims.delete(row.inboxId)
                continue
              }
            } catch {
              // A lost COMMIT reply can mean all members already completed.
              // Only run the ordinary path if this worker still owns the head.
              if (!await deps.repository.stillOwnsClaim(row, deps.workerId)) {
                activeClaims.delete(row.inboxId)
                continue
              }
            }
          }
          const processNext = async (client: pg.PoolClient) => {
            followers ??= await deps.repository.readLiveFollowers!(client, row, limit - 1)
            const candidate = followers.shift()
            if (candidate) return deps.repository.claimLiveSuccessor!(client, candidate, deps.workerId)
          }
          const eligible = limit > 1 && deps.repository.readLiveFollowers && deps.repository.claimLiveSuccessor
            && deps.outboxWriter && isCanonicalLiveContinuation(row)
          while (true) {
            const owned = async () => {
              if (!activeClaims.get(current.inboxId)?.owned) throw new LostClaimError(current.inboxId)
            }
            let successor: InboxRow | undefined
            const handoff = eligible && (!followers || followers.length > 0)
              ? async (client: pg.PoolClient) => { successor = await processNext(client) } : undefined
            const completed = await processRow(current, owned, handoff)
            activeClaims.delete(current.inboxId)
            if (!completed || !successor) break
            current = successor
            activeClaims.set(current.inboxId, { fence: { inboxId: current.inboxId, attempts: current.attempts }, owned: true })
            workerLiveHandoffs.inc()
            workerClaimedRows.inc()
            scheduleHeartbeat()
          }
        }
      }
    }
    try {
      // Do not close leases or return from stop() while sibling lanes still run.
      const results = await Promise.allSettled(Array.from(
        { length: Math.min(streamConcurrency, streams.length) }, () => runLane()))
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    } finally {
      leaseClosed = true
      if (heartbeatTimer) clearTimer(heartbeatTimer)
      await heartbeatRun
    }
    return rows.length
  }

  // Keep claiming while the queue has backlog so a same-daemon stream does not
  // wait a full poll interval between single-row claims. The budget bounds the
  // run so stop() and stale-claim maintenance stay responsive; an exhausted
  // budget with remaining backlog reschedules with a zero delay instead.
  async function drainClaimedBatches(): Promise<boolean> {
    let productivePasses = 0
    for (let pass = 0; pass < maxDrainPasses; pass += 1) {
      const claimed = await processClaimedBatch()
      if (claimed === 0) break
      productivePasses += 1
    }
    workerDrainPasses.observe(productivePasses)
    return productivePasses === maxDrainPasses
  }

  async function maybeResetStaleClaims(): Promise<void> {
    const currentTime = now().getTime()
    if (currentTime - lastRecoveryAt < STALE_CLAIM_SWEEP_INTERVAL_MS) return
    lastRecoveryAt = currentTime
    await deps.repository.resetStaleClaims(STALE_CLAIM_LEASE_MS, STALE_CLAIM_SWEEP_LIMIT)
  }

  function schedule(delay: number): void {
    if (stopped) return
    timer = setTimer(() => {
      timer = undefined
      void runOnce().then(
        () => schedule(shouldContinueImmediately ? 0 : pollIntervalMs),
        () => schedule(Math.floor(random() * pollIntervalMs)),
      )
    }, delay)
  }

  async function runOnce(): Promise<void> {
    if (activeRun) return activeRun
    const run = (async () => {
      shouldContinueImmediately = false
      await maybeResetStaleClaims()
      shouldContinueImmediately = await drainClaimedBatches()
    })()
    activeRun = run
    try {
      await run
    } finally {
      if (activeRun === run) activeRun = undefined
    }
  }

  return {
    runOnce,
    start(): void {
      if (!stopped) return
      stopped = false
      schedule(0)
    },
    async stop(): Promise<void> {
      stopped = true
      if (timer) {
        clearTimer(timer)
        timer = undefined
      }
      await activeRun
    },
  }
}

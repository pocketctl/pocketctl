import { witnessedReviewReceipt } from './review-receipt.js'
import {retryAdmission,checkoutFailure,lockConflict} from '../ingress/transient.js'
import { receiptStatus } from '../session-message-receipts.js'
import { recordWatchEvent } from '../session-watch/progress.js'
import { loadReplayCanonical, loadReplayCanonicalEvent } from './replay-compatibility.js'
import { inheritPostgresHistoryBodyReader } from '../session-history/postgres-reader.js'
import {projectUsageCall} from '../usage-analytics/call-projector.js'
import { recoverContinueAdmission, completeContinueAdmission, claimContinueAdmissionOutcome, AdmissionSessionMovedError, mutateContinueAdmissionSession } from '../session-message-admissions.js'
import { recordMaterializedActivity, recordLiveTextActivity } from '../platform-statistics/facts.js'
import type pg from 'pg'
import * as db from '../db.js'
import { inconclusiveCreateFailure, readSessionCreateResult, sessionCreateFailureLedgerId } from '../session-create-result.js'
import { attachReservedSessionProject } from '../session-organization/attach.js'
import { normalizeSessionId } from '../ingress/event-policy.js'
import {
  approvalPush,
  highRiskPush,
  interactivePush,
  isHighRiskCommand,
  questionPush,
  summarizeToolInput,
} from '../push.js'
import { notifyUser } from '../push.js'
import {
  claimQuotaReservationSession,
  recoverQuotaReservation,
  QuotaReservationBindingError,
  settleQuotaReservation,
  type QuotaOperation,
  type QuotaReservationBinding,
} from '../quota.js'
import { tokenUsageFeatures } from '../config/token-usage.js'
import {
  createExtensionJournalSinkFromEnv,
  extensionJournalEligibility,
  ExtensionJournalOwnerMissingError,
  type ExtensionJournalSink,
} from '../extensions/journal.js'
import type {
  DurableMaterializationHooks,
  DurableEffectContext,
  MaterializedAudience,
  MaterializedDelivery,
  MaterializationHooks,
  MaterializationInput,
  MaterializationResult,
  PendingOperationIdentity,
} from './types.js'
import { resolveSessionActivityAt } from './session-activity-policy.js'
import { isObserverAgentType } from '../session-observer-policy.js'
import { isSideEffectFreeReplay, REPLAY_BATCH_MAX_BYTES } from './replay-batch-policy.js'
import { startLiveBatchPhases } from '../worker-observability.js'
import { followsLiveBatchMember, isBatchableLiveEvent } from '../ingress/live-continuation.js'
import type { BatchCompletion } from './realtime-outbox.js'
import { LostClaimError, type ClaimFence, type InboxRow } from '../ingress/inbox-repository.js'

const subagentTurnStatuses = new Set([
  'running', 'interrupt_requested', 'completed', 'interrupted', 'failed', 'abandoned',
])

export type MaterializationEffect = (effect: DurableEffectContext) => Promise<void> | void

export interface EventMaterializerOptions {
  pool: pg.Pool
  effectPool?: pg.Pool
  /** Fallback source for archive configuration only. Reads still use the fenced transaction. */
  historyReaderFallback?: Pick<pg.Pool, 'query'>
  transactionClient?: Pick<pg.PoolClient, 'query'>
  durableHooks?: DurableMaterializationHooks
  hooks?: MaterializationHooks
  /** Idempotent Team projection; must finish before the ingress item is ACKed. */
  teamEventProjector?: (input: MaterializationInput, materializedEventId?: number | null) => Promise<void>
  /** Available only for the built-in Team projector with its transactional absence checks. */
  fenceLiveTextTeamProjection?: (client: pg.PoolClient, daemonId: string, sessionId: string) => Promise<boolean>
  /** Staged-rollout gate; production defaults to TOKEN_USAGE_FACTS_WRITE=false. */
  writeTokenUsageFacts?: boolean
  /**
   * Pool used by deferred effect closures. When materialization runs inside
   * the session fence the scoped pool is the fence's PoolClient, which is
   * released before deferred effects execute; those closures must run on the
   * caller's original pools instead.
   */
  deferredPool?: pg.Pool
  /** Post-fence pool for deferred business-effect statements. */
  deferredEffectPool?: pg.Pool
  /**
   * ADR-0003 Source Journal sink. When present, every ownable canonical
   * event appends exactly one journal row on the same transaction client as
   * the events insert — a journal failure rolls the canonical write back.
   * Undefined resolves from RELAY_EXTENSIONS (off → no sink).
   */
  extensionJournalSink?: ExtensionJournalSink | null
}

export interface MaterializationRunOptions {
  legacyCreate?: boolean
  deferEffects?: boolean
  assertClaim?: () => Promise<void>
}

export class MaterializationContextError extends Error {
  constructor() {
    super('required materialization context unavailable')
    this.name = 'MaterializationContextError'
  }
}

export class EphemeralMaterializationError extends Error {
  constructor() {
    super('ephemeral event must bypass durable materialization')
    this.name = 'EphemeralMaterializationError'
  }
}

export function createDatabaseMaterializationHooks(pool: pg.Pool): DurableMaterializationHooks {
  return {
    claimQuotaReservationSession: async (binding) => {
      const result = await claimQuotaReservationSession(pool, binding)
      if (!result.matched) throw new QuotaReservationBindingError()
    },
    settleQuotaReservation: async (binding, reason) => {
      const result = await settleQuotaReservation(pool, binding, reason)
      if (!result.matched) throw new QuotaReservationBindingError()
    },
    notifyUser: (userId, payload) => notifyUser(pool, userId, payload as never),
    notifyProUser: async (userId, payload) => {
      const { plan, whitelist } = await db.getUserPlanAndWhitelist(pool, userId)
      if (!whitelist && plan === 'free') return
      await notifyUser(pool, userId, payload as never)
    },
  }
}

function delayedCreateHooks(hooks: MaterializationHooks | undefined, afterCommit: Array<() => Promise<void> | void>): MaterializationHooks {
  return {
    bindSession: (...args) => { afterCommit.push(() => hooks?.bindSession?.(...args)) },
    prepareSessionCreated: (...args) => { afterCommit.push(() => hooks?.prepareSessionCreated?.(...args)) },
    releasePendingOperation: async identity => { afterCommit.push(() => hooks?.releasePendingOperation?.(identity)) },
    clearPendingSession: daemon => { afterCommit.push(() => hooks?.clearPendingSession?.(daemon)) },
  }
}

// Both live delivery and replay must defer origin identity to the authorized
// summary. The canonical event retains it for retrying an interrupted upsert.
export function publicSessionPayload(type: string, payload: Record<string, unknown>) {
  // Only Relay can mint lazy output references after a scoped replay read.
  if ((type === 'tool_result' || payload?.type === 'tool_result') && payload && typeof payload === 'object' && 'output_ref' in payload) {
    const { output_ref, ...rest } = payload
    return rest
  }
  if ((type !== 'session_created' && type !== 'session_discovered') || !payload || !('forked_from_id' in payload)) return payload
  const { forked_from_id, ...rest } = payload
  return { ...rest, has_fork_origin: Boolean(forked_from_id) }
}

/**
 * The durable event ledger is intentionally owned here rather than by an
 * ingress transport.  Router's legacy path and a future inbox worker therefore
 * share exactly the same crash-resume and deduplication contract.
 */
export class EventMaterializer {
  private readonly options: EventMaterializerOptions
  private readonly durableHooks: DurableMaterializationHooks
  private readonly writeTokenUsageFacts: boolean
  private readonly extensionJournalSink: ExtensionJournalSink | null

  constructor(options: EventMaterializerOptions) {
    this.options = options
    this.durableHooks = options.durableHooks ?? createDatabaseMaterializationHooks(options.effectPool ?? options.pool)
    this.writeTokenUsageFacts = options.writeTokenUsageFacts ?? tokenUsageFeatures().writeFacts
    this.extensionJournalSink = options.extensionJournalSink !== undefined
      ? options.extensionJournalSink
      : createExtensionJournalSinkFromEnv(process.env, { prepareCanonicalHeader: true })
  }

  private get effectPool(): pg.Pool {
    return this.options.effectPool ?? this.options.pool
  }

  private quotaOutcome(input: MaterializationInput): {
    operation: QuotaOperation
    reason: 'session_created' | 'session_create_failed' | 'session_active'
  } | null {
    if (input.eventType === 'session_created') return { operation: 'create', reason: 'session_created' }
    if (input.eventType === 'session_create_failed') {
      return { operation: 'create', reason: 'session_create_failed' }
    }
    if (input.eventType !== 'session_status') return null
    const status = typeof input.payload.status === 'string' ? input.payload.status : ''
    return ['running', 'busy', 'retry', 'idle', 'waiting', 'waiting_approval', 'waiting_question'].includes(status)
      ? { operation: 'resume', reason: 'session_active' }
      : null
  }

  private async recoverQuotaContext(input: MaterializationInput): Promise<MaterializationInput> {
    // A late receipt for a deleted session must not fail quota recovery first
    // and turn a harmless stale event into a daemon-wide policy disconnect.
    const dispatch = input.eventType === 'queue_dispatch_started' && input.payload.receipt_version === 2
    if ((input.eventType === 'user_message_receipt' || dispatch) && input.sessionId
      && await db.isSessionDeleted(this.effectPool, input.sessionId)) {
      throw new db.DeletedDaemonSessionError()
    }
    if ((input.eventType === 'user_message_receipt' || dispatch) && input.userId !== null && input.sessionId
      && typeof input.payload.request_id === 'string'
      && (dispatch || ['accepted','rejected','unknown'].includes(String(input.payload.status)))) {
      if (dispatch && (input.payload.msg_id !== input.payload.request_id ||
        typeof input.payload.turn_id !== 'string' || !input.payload.turn_id.trim()))
        throw new QuotaReservationBindingError()
      if (input.payload.agent_id || input.payload.is_subagent || input.payload.actor_scope === 'subagent')
        throw new QuotaReservationBindingError()
      const status = receiptStatus(input.payload)
      const payload = !dispatch && status === 'unknown' && input.payload.status !== 'unknown'
        ? { ...input.payload, original_status: input.payload.status, status: 'unknown', retryable: false }
        : input.payload
      const enhanced = input.payload.receipt_version === 2
      const msg = typeof input.payload.msg_id === 'string' ? input.payload.msg_id : null
      if (enhanced && (!msg || !input.payload.request_id)) throw new QuotaReservationBindingError()
      const admission = await recoverContinueAdmission(this.options.pool, {
        userId: input.userId, daemonId: input.daemonId, sessionId: input.sessionId,
        requestId: input.payload.request_id,
      }, msg, enhanced ? 'unknown' : status)
      // A correlated start can advance the queue only. Never attach a quota
      // settlement context or mark the session active based on this event.
      if (dispatch && admission) {
        const sessionId = admission.canonicalSessionId ?? admission.sessionId
        return { ...input, sessionId, payload: { ...payload, session_id: sessionId } }
      }
      if (admission) return { ...input, sessionId: admission.canonicalSessionId ?? admission.sessionId,
        payload: {...payload,session_id:admission.canonicalSessionId ?? admission.sessionId}, context: { ...input.context, admission,
        requestId: admission.requestId, reservationId: null, quotaOperation: undefined } }
      if (enhanced) {
        const reservation = await this.options.pool.query(`
          SELECT 1 FROM quota_reservations WHERE user_id=$1 AND daemon_id=$2 AND session_id=$3
            AND request_id=$4 AND operation='resume' AND msg_id=$5`,
          [input.userId,input.daemonId,input.sessionId,input.payload.request_id,msg])
        if (!reservation.rowCount && !await witnessedReviewReceipt(this.options.pool,input))
          throw new QuotaReservationBindingError()
      }
      return { ...input, payload }
    }
    if (dispatch || (input.eventType === 'user_message_receipt' && input.payload.receipt_version === 2)) throw new QuotaReservationBindingError()
    const outcome = this.quotaOutcome(input)
    if (!outcome) return input
    // This recovery runs before materializeUnlocked(), which owns the fenced
    // tombstone check. Reject a deleted session here as well so a stale quota
    // binding cannot mask the permanent unknown-session outcome. The fenced
    // check remains the authoritative TOCTOU guard before persistence.
    if (input.sessionId && await db.isSessionDeleted(this.effectPool, input.sessionId)) {
      throw new db.DeletedDaemonSessionError()
    }
    const requestId = typeof input.context?.requestId === 'string' && input.context.requestId
      ? input.context.requestId
      : typeof input.payload.request_id === 'string' && input.payload.request_id
        ? input.payload.request_id
        : null
    const strictLifecycleOutcome = input.eventType === 'session_created'
      || input.eventType === 'session_create_failed'
      || (input.eventType === 'session_status' && requestId !== null)
    if (input.userId === null || !requestId) {
      if (strictLifecycleOutcome) throw new QuotaReservationBindingError()
      return input
    }
    if (outcome.operation === 'create' && (
      (input.payload.request_id != null && input.payload.request_id !== requestId) ||
      (input.payload.session_id != null && input.payload.session_id !== input.sessionId) ||
      (input.payload.daemon_id != null && input.payload.daemon_id !== input.daemonId)
    )) throw new QuotaReservationBindingError()
    const recovered = await recoverQuotaReservation(this.options.pool, {
      userId: input.userId,
      daemonId: input.daemonId,
      requestId,
      operation: outcome.operation,
      sessionId: outcome.operation === 'resume' || input.eventType === 'session_created'
        ? input.sessionId
        : null,
    }, outcome.reason)
    if (outcome.operation === 'create' && input.payload.reservation_id != null &&
        input.payload.reservation_id !== (recovered?.binding.reservationId ?? input.context?.reservationId)) {
      throw new QuotaReservationBindingError()
    }
    // Persisted ingress context is an acceptable fast path only when it already
    // contains the complete server-issued tuple. The first durable transition
    // still revalidates it. A daemon payload alone is never authority to create
    // a session, deliver a failure, or close a resume reservation.
    if (!recovered) {
      if (input.eventType === 'session_status' && input.sessionId) {
        const admission = await recoverContinueAdmission(this.options.pool, {
          userId: input.userId, daemonId: input.daemonId, sessionId: input.sessionId, requestId,
        })
        if (admission) return { ...input, sessionId: admission.canonicalSessionId ?? admission.sessionId,
        payload: {...input.payload,session_id:admission.canonicalSessionId ?? admission.sessionId}, context: { ...input.context, requestId,
          admission, reservationId: null, quotaOperation: undefined } }
      }
      const context = input.context
      const sessionMatches = outcome.operation === 'create'
        ? input.eventType === 'session_create_failed' || Boolean(input.sessionId)
        : Boolean(input.sessionId)
      if (context?.reservationId && context.requestId === requestId
        && context.quotaOperation === outcome.operation && sessionMatches) {
        return input
      }
      throw new QuotaReservationBindingError()
    }
    return {
      ...input,
      context: {
        ...input.context,
        requestId: recovered.binding.requestId,
        reservationId: recovered.binding.reservationId,
        quotaOperation: recovered.binding.operation,
        agentType: recovered.agentType || input.context?.agentType || 'unknown',
        cwd: recovered.cwd ?? input.context?.cwd ?? '',
        hostname: recovered.hostname,
      },
    }
  }

  /**
   * Events without a canonical session still need a bounded, server-derived
   * effect-ledger namespace. The event hash contributes type + request id;
   * this prefix contributes authenticated tenant + registered daemon.
   */
  private ledgerSessionId(input: MaterializationInput): string {
    if (input.eventType !== 'session_create_failed') return input.sessionId ?? ''
    return sessionCreateFailureLedgerId(input.userId, input.daemonId)
  }

  private pendingOperationIdentity(input: MaterializationInput): PendingOperationIdentity | null {
    const context = input.context
    if (input.userId === null || !context?.requestId || !context.quotaOperation) return null
    if (!input.sessionId
      && !(input.eventType === 'session_create_failed' && context.quotaOperation === 'create')) return null
    return {
      reservationId: context.reservationId ?? null,
      userId: input.userId,
      daemonId: input.daemonId,
      requestId: context.requestId,
      operation: context.quotaOperation,
      sessionId: input.sessionId || null,
    }
  }

  private quotaReservationBinding(input: MaterializationInput): QuotaReservationBinding | null {
    const identity = this.pendingOperationIdentity(input)
    if (!identity?.reservationId) return null
    return { ...identity, reservationId: identity.reservationId, sessionId: input.context?.createClaimSessionId ?? identity.sessionId }
  }

  private delivery(
    input: MaterializationInput,
    eventId: number | null,
    audience: MaterializedAudience = 'session',
    payload: Record<string, unknown> = input.payload,
    ordinal = 0,
  ): MaterializedDelivery {
    payload = publicSessionPayload(input.eventType, payload)
    const requestId = typeof payload.request_id === 'string' && payload.request_id
      ? payload.request_id
      : null
    return {
      inboxId: input.inboxId,
      daemonId: input.daemonId,
      eventId,
      userId: input.userId,
      audience,
      sessionId: input.sessionId,
      requestId,
      ordinal,
      deliveryKey: `${eventId === null ? `inbox:${input.inboxId}` : `event:${eventId}`}:${audience}:${requestId ?? '-'}:${ordinal}`,
      type: typeof payload.type === 'string' ? payload.type : input.eventType,
      payload,
    }
  }

  private deliveryPayload(input: MaterializationInput): Record<string, unknown> {
    if (input.eventType === 'session_created') {
      const context = input.context ?? {}
      return {
        ...input.payload,
        request_id: context.requestId ?? input.payload.request_id,
        reservation_id: context.reservationId ?? undefined,
        daemon_id: input.daemonId,
        hostname: context.hostname ?? 'unknown',
      }
    }
    if (input.eventType === 'session_create_failed') {
      const context = input.context ?? {}
      return {
        ...input.payload,
        request_id: context.requestId ?? input.payload.request_id,
        reservation_id: context.reservationId ?? undefined,
        daemon_id: input.daemonId,
      }
    }
    if (input.eventType === 'session_discovered') {
      return {
        ...input.payload,
        daemon_id: input.daemonId,
        hostname: input.context?.hostname ?? 'unknown',
      }
    }
    return input.payload
  }

  private async normalizeObserverPolicy(input: MaterializationInput): Promise<MaterializationInput | null> {
    let agentType = input.eventType === 'session_discovered' ? input.payload.agent : undefined
    let policy: Awaited<ReturnType<typeof db.getSessionRuntimePolicy>> = null
    if ((input.eventType === 'session_meta'
      || agentType === 'codex' && input.payload.control_mode !== 'managed')
      && input.sessionId && input.userId !== null) {
      policy = await db.getSessionRuntimePolicy(
        this.effectPool, input.sessionId, input.userId,
      )
      if (input.eventType === 'session_meta') agentType = policy?.agentType
    }
    const observer = isObserverAgentType(agentType)
    // Discovery is a full daemon snapshot. An absent managed claim must not
    // inherit a stale writable policy from before daemon restart. Metadata-only
    // updates remain partial unless they explicitly revoke control.
    if (agentType === 'codex' && input.payload.control_mode !== 'managed'
      && (input.eventType === 'session_discovered' || typeof input.payload.control_mode === 'string')) {
      // A native history copy on another same-user machine cannot revoke or
      // steal a session currently managed elsewhere. An explicit managed
      // discovery continues to use the established relocation path.
      if (policy?.controlMode === 'managed' && policy.daemonId && policy.daemonId !== input.daemonId) return null
      return {
        ...input,
        payload: {
          ...input.payload,
          agent: 'codex',
          control_mode: typeof input.payload.control_mode === 'string' && input.payload.control_mode
            ? input.payload.control_mode : 'legacy_read_only',
          capabilities: ['history_sync'],
        },
      }
    }
    if (!observer) return input
    return {
      ...input,
      payload: {
        ...input.payload,
        ...(input.eventType === 'session_discovered' ? { source: 'observer' } : {}),
        control_mode: 'legacy_read_only',
        capabilities: ['history_sync'],
      },
    }
  }

  private isCodexControlRevocation(input: MaterializationInput): boolean {
    return input.payload.agent === 'codex' && input.payload.control_mode !== 'managed'
      && typeof input.payload.control_mode === 'string'
      && ['session_discovered', 'session_meta'].includes(input.eventType)
  }

  private async upsertDiscoveredSession(
    input: MaterializationInput,
    bindSession: boolean,
  ): Promise<void> {
    const payload = input.payload
    const sessionId = input.sessionId ?? ''
    const agentType = typeof payload.agent === 'string' ? payload.agent : 'claude-code'
    const observer = isObserverAgentType(agentType)
    // Agent identity is the server-recognized discriminator. Payload claims
    // can never promote an observer to a managed/write-capable session (or
    // let another agent forge observer identity).
    const source = observer ? 'observer' : 'terminal'
    const controlMode = observer
      ? 'legacy_read_only'
      : typeof payload.control_mode === 'string' ? payload.control_mode : undefined
    const capabilities = observer
      ? ['history_sync']
      : Array.isArray(payload.capabilities) ? payload.capabilities as string[] : undefined
    const upsert = (pool: pg.Pool) => db.upsertSession(
      pool, sessionId, input.daemonId,
      agentType,
      typeof payload.cwd === 'string' ? payload.cwd : '',
      typeof payload.status === 'string' ? payload.status : 'busy',
      typeof payload.title === 'string' && payload.title ? payload.title : undefined,
      source, undefined, input.userId ?? undefined,
      typeof payload.model === 'string' ? payload.model : undefined,
      controlMode,
      capabilities,
      typeof payload.codex_home_id === 'string' ? payload.codex_home_id : undefined,
      typeof payload.codex_home_label === 'string' ? payload.codex_home_label : undefined,
      typeof payload.session_started_at === 'string' && Number.isFinite(Date.parse(payload.session_started_at))
        ? payload.session_started_at : undefined,
      payload.forked_from_id,
    )
    if (agentType === 'codex' && !this.options.transactionClient) {
      // Legacy ordered effects run after the original discovery fence has been released.
      await db.withSessionMaterializationFence(this.effectPool, sessionId, client => upsert(client as unknown as pg.Pool))
    } else {
      await upsert(this.effectPool)
    }
    if (agentType === 'codex-desktop' && input.userId !== null) {
      await db.reclassifyCodexDesktopTokenUsageFacts(
        this.effectPool, sessionId, input.userId,
      )
    }
    if (bindSession) this.options.hooks?.bindSession?.(sessionId, input.daemonId)
  }

  private async materializeNonEvent(input: MaterializationInput): Promise<MaterializationResult | null> {
    if (input.eventType === 'session_discovered'
      && await db.isSessionDeleted(this.effectPool, input.sessionId ?? '')) {
      return { eventId: null, inserted: false, completed: true, deliveries: [] }
    }
    if (input.eventType === 'interaction_result'
      || (input.eventType === 'error'
        && ['approval_response', 'question_response', 'question_reject', 'interactive_response', 'mcp_elicitation_response'].includes(String(input.payload.operation ?? '')))) {
      return {
        eventId: null,
        inserted: false,
        completed: true,
        deliveries: [this.delivery(input, null, 'interaction-origin')],
      }
    }
    if (input.eventType === 'subagent_usage') {
      const usage = input.payload.usage as db.TokenUsageDelta | undefined
      const agentId = typeof input.payload.agent_id === 'string' ? input.payload.agent_id : ''
      if (agentId && usage) {
        const recordUsage = this.options.transactionClient
          ? db.recordSubagentUsageInTransaction.bind(null, this.options.transactionClient)
          : db.recordSubagentUsage.bind(null, this.options.pool)
        await recordUsage({
          daemonId: input.daemonId,
          seq: typeof input.payload.seq === 'number' ? input.payload.seq : undefined,
          eventId: typeof input.payload.event_id === 'string' ? input.payload.event_id : '',
          parentSessionId: input.sessionId ?? '',
          agentId,
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
          cacheRead: usage.cache_read_tokens || 0,
          cacheCreate: usage.cache_create_tokens || 0,
        })
      }
      return { eventId: null, inserted: false, completed: true, deliveries: [] }
    }
    return null
  }

  private deliveryAudience(input: MaterializationInput): MaterializedAudience {
    return ['session_created', 'session_create_failed', 'session_discovered', 'session_model_changed'].includes(input.eventType)
      ? 'user'
      : 'session'
  }

  private async materializeSessionLifecycle(
    input: MaterializationInput,
    result: MaterializationResult,
    effect: DurableEffectContext,
    options: {
      observerPolicyPrefix?: boolean
      observerPolicyApplied?: boolean
      bindObserverSession?: boolean
    } = {},
  ): Promise<boolean> {
    let sessionId = input.sessionId ?? ''
    const payload = input.payload
    if (input.eventType === 'session_create_failed') {
      const identity = this.pendingOperationIdentity(input)
      const binding = this.quotaReservationBinding(input)
      if (binding?.operation === 'create') {
        const reason = typeof payload.reason === 'string' ? payload.reason.slice(0, 64) : undefined
        await effect.step(() => this.durableHooks.settleQuotaReservation({ ...binding, failureReason: reason }, 'session_create_failed'))
      }
      if (identity?.operation === 'create') {
        await effect.step(() => this.options.hooks?.releasePendingOperation?.(identity))
      }
      return true
    }
    if (input.eventType === 'session_id_changed') {
      const oldSessionId = normalizeSessionId(payload.old_session_id) ?? ''
      await effect.step(async () => {
        if (!oldSessionId) {
          // No (or non-canonical) old identity: only establish the new one
          // under the guarded identity upsert.
          await db.ensureDaemonSessionIdentity(this.effectPool, sessionId, input.daemonId, input.userId ?? undefined)
          this.options.hooks?.bindSession?.(sessionId, input.daemonId)
          return
        }
        // renameOwnedDaemonSession validates old ownership and new-id
        // availability atomically; hooks run only after that success.
        const moved = await db.renameOwnedDaemonSession(this.effectPool, {
          oldSessionId,
          newSessionId: sessionId,
          daemonId: input.daemonId,
          userId: input.userId,
        })
        if (!moved) return
        this.options.hooks?.bindSession?.(sessionId, input.daemonId)
        this.options.hooks?.renameSession?.(oldSessionId, sessionId, input.daemonId)
      })
      return true
    }
    if (input.eventType === 'session_created') {
      const context = input.context
      if (!context?.hostname || context.agentType === undefined || context.cwd === undefined
        || (input.inboxId > 0 && context.agentType === '')) {
        throw new MaterializationContextError()
      }
      const identity = this.pendingOperationIdentity(input)
      const binding = this.quotaReservationBinding(input)
      if (binding?.operation === 'create') {
        await effect.step(() => this.durableHooks.claimQuotaReservationSession(binding))
      }
      await effect.step(async () => {
        const otherHost = await this.effectPool.query(
          'SELECT 1 AS wrong_host FROM sessions WHERE session_id=$1 AND daemon_id IS DISTINCT FROM $2', [sessionId, input.daemonId])
        if (otherHost.rows[0]?.wrong_host) throw new db.SessionOwnershipViolationError()
        await db.upsertSession(
          this.effectPool, sessionId, input.daemonId,
          context.agentType || '', context.cwd || '', 'running',
          typeof payload.title === 'string' && payload.title ? payload.title : undefined,
          'daemon', undefined, input.userId ?? undefined,
          typeof payload.model === 'string' ? payload.model : undefined,
          typeof payload.control_mode === 'string' ? payload.control_mode : undefined,
          Array.isArray(payload.capabilities) ? payload.capabilities as string[] : undefined,
          typeof payload.codex_home_id === 'string' ? payload.codex_home_id : undefined,
          typeof payload.codex_home_label === 'string' ? payload.codex_home_label : undefined,
          undefined, payload.forked_from_id,
        )
        if (binding?.operation === 'create' && input.userId !== null) {
          await attachReservedSessionProject(this.effectPool, {
            reservationId: binding.reservationId, userId: input.userId, daemonId: input.daemonId,
            requestId: binding.requestId, sessionId,
          })
        }
        this.options.hooks?.bindSession?.(sessionId, input.daemonId)
      })
      await effect.assertActive()
      this.options.hooks?.prepareSessionCreated?.(
        sessionId,
        input.daemonId,
        context.requestId ?? null,
      )
      if (binding?.operation === 'create') {
        await effect.step(() => this.durableHooks.settleQuotaReservation(binding, 'session_created'))
      }
      if (identity?.operation === 'create') {
        await effect.step(() => this.options.hooks?.releasePendingOperation?.(identity))
      }
      await effect.assertActive()
      this.options.hooks?.clearPendingSession?.(input.daemonId)
      return true
    }
    if (input.eventType === 'session_discovered') {
      if (!options.observerPolicyApplied) {
        await effect.step(() => this.upsertDiscoveredSession(
          input,
          options.observerPolicyPrefix !== true || options.bindObserverSession === true,
        ))
      }
      if (options.observerPolicyPrefix) return true
      // The upsert may already have committed as the fenced control prefix.
      // The runtime binding is idempotent and belongs to the deferred phase.
      if (this.isCodexControlRevocation(input) && effect.resuming) {
        this.options.hooks?.bindSession?.(sessionId, input.daemonId)
      }
      if (input.userId !== null) {
        await effect.step(() => this.options.hooks?.broadcastQuota?.(input.userId!))
      }
      return true
    }
    if (input.eventType === 'session_model_changed') {
      await effect.step(async () => {
        await db.updateSessionModel(this.effectPool, sessionId, String(payload.model ?? ''))
        this.options.hooks?.bindSession?.(sessionId, input.daemonId)
      })
      return true
    }
    if (input.eventType === 'session_agent_changed') {
      await effect.step(() => db.updateSessionActiveAgent(
        this.effectPool, sessionId, String(payload.current_agent ?? ''),
      ))
      return true
    }
    if (input.eventType === 'session_meta') {
      if (typeof payload.control_mode === 'string' && Array.isArray(payload.capabilities)) {
        await effect.step(() => db.updateSessionControl(
          this.effectPool, sessionId, payload.control_mode as string, payload.capabilities as string[],
        ))
      }
      if (options.observerPolicyPrefix) return true
      if (typeof payload.model === 'string' || typeof payload.effort === 'string') {
        await effect.step(() => db.updateSessionMetadata(
          this.effectPool, sessionId,
          typeof payload.model === 'string' ? payload.model : undefined,
          typeof payload.effort === 'string' ? payload.effort : payload.agent === 'dsh' ? null : undefined,
        ))
      }
      return true
    }
    if (input.eventType !== 'session_status') return false

    await effect.assertActive()
    await effect.atomicStep(async (eventID, nextStep) => {
      const updateStatus = (pool: pg.Pool, canonicalSessionId: string) => db.updateSessionStatusForEvent(
        pool,
        eventID,
        nextStep,
        canonicalSessionId,
        input.daemonId,
        typeof payload.status === 'string' ? payload.status : 'unknown',
        typeof payload.exit_reason === 'string' ? payload.exit_reason : undefined,
        input.userId ?? undefined,
        typeof payload.turn_started_at === 'string' ? payload.turn_started_at : undefined,
      )
      const mutation = input.context?.admission
        ? await mutateContinueAdmissionSession(this.effectPool, input.context.admission, updateStatus)
        : { sessionId, value: await (this.options.transactionClient
          ? updateStatus(this.effectPool, sessionId)
          : retryAdmission(()=>updateStatus(this.effectPool, sessionId),e=>lockConflict(e)||checkoutFailure(e))) }
      const outcome = mutation.value
      if (mutation.sessionId !== sessionId) {
        sessionId = mutation.sessionId
        input.sessionId = sessionId
        payload.session_id = sessionId
        result.deliveries = result.deliveries.map(delivery => ({ ...delivery, sessionId,
          payload: { ...delivery.payload, session_id: sessionId } }))
      }
      if (outcome.suppressed) result.deliveries = []
      else this.options.hooks?.bindSession?.(sessionId, input.daemonId)
    })
    if (result.deliveries.length === 0) return true
    if (payload.cost_usd != null) {
      await effect.step(() => db.updateSessionCost(this.effectPool, sessionId, Number(payload.cost_usd)))
    }
    const status = typeof payload.status === 'string' ? payload.status : 'unknown'
    if (['running', 'busy', 'retry', 'idle', 'waiting', 'waiting_approval', 'waiting_question'].includes(status)) {
      const identity = this.pendingOperationIdentity(input)
      const binding = this.quotaReservationBinding(input)
      if (binding?.operation === 'resume') {
        await effect.step(() => this.durableHooks.settleQuotaReservation(binding, 'session_active'))
      }
      if (identity?.operation === 'resume') {
        await effect.step(() => this.options.hooks?.releasePendingOperation?.(identity))
      }
    }
    if (input.userId !== null) {
      await effect.step(() => this.options.hooks?.broadcastQuota?.(input.userId!))
    }
    if (input.userId !== null && ['completed', 'error', 'killed', 'exited'].includes(status)) {
      // Keep the old effect ordinal. Status and turn failures now share a
      // single persisted identity, claimed by the watch worker after commit.
      await effect.step(async () => {})
    }
    return true
  }

  private async materializeInteraction(
    input: MaterializationInput,
    eventId: number | null,
    effect: DurableEffectContext,
  ): Promise<boolean> {
    if (!['approval_request', 'interactive_prompt', 'question_request'].includes(input.eventType)) return false
    if (input.userId === null) return true
    const payload = input.payload
    const sessionId = input.sessionId ?? ''
    const requestId = typeof payload.request_id === 'string' ? payload.request_id : ''
    const shouldPush = input.inboxId > 0 && requestId && eventId !== null
      ? await db.claimRequestPushEffect(this.effectPool, input.userId, requestId, eventId)
      : effect.resuming || !requestId || (this.options.hooks?.shouldPush?.(requestId) ?? true)
    if (!shouldPush) return true
    const withOrigin = (push: ReturnType<typeof approvalPush>) => ({
      ...push,
      data: {...push.data,
        ...(input.daemonId ? {daemon_id:input.daemonId} : {}),
        ...(eventId !== null ? {source_event_id:String(eventId)} : {}),
        ...(typeof payload.event_id==='string' ? {request_event_key:payload.event_id} : {}),
        ...(typeof payload.turn_id==='string' ? {request_turn_id:payload.turn_id} : {}),
        ...(input.eventType==='approval_request' ? {request_kind:'approval'} :
          input.eventType==='question_request' ? {request_kind:'question'} : {}),
      },
    })
    try {
      if (input.eventType === 'approval_request') {
        const tool = String(payload.tool ?? '')
        const summary = summarizeToolInput(tool, payload.input)
        await effect.step(() => this.durableHooks.notifyUser(
          input.userId!,
          withOrigin(approvalPush(String(payload.title ?? ''), tool, summary, sessionId, requestId)),
        ))
        if (isHighRiskCommand(tool, summary)) {
          await effect.step(() => this.durableHooks.notifyProUser(
            input.userId!,
            withOrigin(highRiskPush(String(payload.title ?? ''), tool, summary, sessionId, requestId)),
          ))
        }
      } else if (input.eventType === 'interactive_prompt') {
        const inputPayload = payload.input as Record<string, unknown> | undefined
        await effect.step(() => this.durableHooks.notifyUser(
          input.userId!,
          withOrigin(interactivePush(String(payload.title ?? ''), String(inputPayload?.prompt ?? ''), sessionId, requestId)),
        ))
      } else {
        const questions = Array.isArray(payload.questions) ? payload.questions as Array<Record<string, unknown>> : []
        const first = questions[0]
        await effect.step(() => this.durableHooks.notifyUser(
          input.userId!,
          withOrigin(questionPush(String(first?.question ?? first?.header ?? ''), sessionId, requestId)),
        ))
      }
    } catch (error) {
      if (requestId) this.options.hooks?.forgetPush?.(requestId)
      throw error
    }
    return true
  }

  private async materializeSubagent(
    input: MaterializationInput,
    effect: DurableEffectContext,
  ): Promise<boolean> {
    const payload = input.payload
    const sessionId = input.sessionId ?? ''
    if (input.eventType === 'turn_status') {
      const agentId = typeof payload.agent_id === 'string' ? payload.agent_id : ''
      const status = typeof payload.turn_status === 'string' ? payload.turn_status : ''
      if (!sessionId || !agentId || !subagentTurnStatuses.has(status)) return false
      await effect.step(() => db.upsertSubagentStatus(
        this.options.transactionClient ?? this.effectPool,
        sessionId,
        agentId,
        status,
      ))
      return true
    }
    if (input.eventType !== 'subagent_discovered') return false
    await effect.step(async () => {
      const relation = {
        parentSessionId: sessionId,
        agentId: String(payload.agent_id ?? ''),
        rootSessionId: String(payload.root_session_id ?? sessionId),
        kind: payload.subagent_kind === 'sdk_session' ? 'sdk_session'
            : payload.agent === 'codex' ? 'codex_subagent'
            : payload.agent === 'zcode' ? 'zcode_subagent'
            : 'claude_subagent',
        toolUseId: typeof payload.call_id === 'string' ? payload.call_id : undefined,
        agentType: typeof payload.subagent_type === 'string' ? payload.subagent_type : undefined,
        title: typeof payload.subagent_desc === 'string' ? payload.subagent_desc : undefined,
      }
      if (this.options.transactionClient) {
        await db.reconcileSubagentInTransaction(this.options.transactionClient, relation)
      } else {
        await db.reconcileSubagent(this.effectPool, relation)
      }
      this.options.hooks?.bindSession?.(sessionId, input.daemonId)
    })
    return true
  }

  private async materializeGenericEvent(
    input: MaterializationInput,
    effect: DurableEffectContext,
  ): Promise<void> {
    if (input.payload.reason !== 'resolved_elsewhere') {
      await effect.assertActive()
      if (input.eventType === 'approval_resolved') {
        this.options.hooks?.clearInteractionOrigin?.(
          input.sessionId ?? '', String(input.payload.request_id ?? ''), 'approval_response',
        )
      } else if (input.eventType === 'question_resolved') {
        this.options.hooks?.clearInteractionOrigin?.(
          input.sessionId ?? '', String(input.payload.request_id ?? ''),
          input.payload.rejected ? 'question_reject' : 'question_response',
        )
      }
    }
  }

  private businessEffect(
    input: MaterializationInput,
    result: MaterializationResult,
    scope: 'all' | 'control_policy_prefix' = 'all',
  ): MaterializationEffect {
    return async (effect) => {
      // Activity is appended after every event's existing effects so durable
      // effect-step ordinals remain compatible with rows created by older relays.
      const materializeActivity = async () => {
        const activityAt = resolveSessionActivityAt(input)
        if (activityAt && input.sessionId && input.eventType !== 'user_message_receipt') {
          const writeActivity = input.eventType === 'session_discovered' || input.eventType === 'session_status'
            ? db.restoreSessionActivity
            : db.advanceSessionActivity
          await effect.step(() => writeActivity(this.effectPool, input.sessionId!, activityAt))
        }
        // New effects append after all legacy effects, including activity.
        const outcome = input.eventType === 'user_message_receipt' ? receiptStatus(input.payload) : 'session_active'
        if (input.context?.admission && outcome !== 'unknown') {
          await effect.step(() => completeContinueAdmission(this.effectPool, input.context!.admission!,outcome))
          if (input.eventType === 'user_message_receipt' && input.userId !== null) {
            await effect.step(() => this.options.hooks?.broadcastQuota?.(input.userId!))
          }
        }
        // Receipts did not have an activity effect in the old ordinal layout.
        // Append after admission completion/quota broadcast, preserving replay
        // of pending effects written by the previous Relay version.
        if (activityAt && input.sessionId && input.eventType === 'user_message_receipt') {
          await effect.step(() => db.advanceSessionActivity(this.effectPool, input.sessionId!, activityAt))
        }
      }
      // Preserve the legacy generic session accumulator for older payloads
      // carrying usage, while restricting immutable accounting facts to the
      // canonical agent_text event. subagent_usage is paired bookkeeping and
      // must trigger neither path, otherwise a child turn is counted twice.
      const usage = input.eventType === 'subagent_usage'
        ? undefined
        : input.payload.usage as db.TokenUsageDelta | undefined
      const factEligible = input.eventType === 'agent_text'
      const factKey = input.inboxId > 0 ? `inbox:${input.inboxId}` : undefined
      const observerDiscovery = input.eventType === 'session_discovered'
        && isObserverAgentType(input.payload.agent)
      // Keep observer policy at ordinal 0. This both creates a first-seen
      // session before usage accounting and preserves Fix Round 1's durable
      // meaning for pending rows already checkpointed at nextStep 1.
      if (observerDiscovery) {
        await this.materializeSessionLifecycle(input, result, effect, {
          observerPolicyPrefix: true,
          bindObserverSession: scope === 'all',
        })
      }
      if (usage != null && input.payload.is_subagent !== true) {
        await effect.atomicStep((eventID, nextStep) => db.incrementSessionTokensForEvent(
          this.effectPool,
          eventID,
          nextStep,
          input.sessionId ?? '',
          usage,
          { writeFact: this.writeTokenUsageFacts && factEligible, receivedAt: input.receivedAt, factKey },
        ))
      } else if (usage != null && input.payload.is_subagent === true
        && this.writeTokenUsageFacts && factEligible) {
        await effect.atomicStep((eventID, nextStep) => db.recordTokenUsageFactForEvent(
          this.effectPool,
          eventID,
          nextStep,
          {
            factKey: factKey ?? `event:${eventID}`,
            userId: input.userId,
            daemonId: input.daemonId,
            sessionId: input.sessionId ?? '',
            agentType: typeof input.payload.agent === 'string'
              ? input.payload.agent
              : input.context?.agentType,
            model: typeof input.payload.model === 'string' ? input.payload.model : undefined,
            receivedAt: input.receivedAt,
            usage,
          },
        ))
      }
      if (scope === 'control_policy_prefix') {
        if (!observerDiscovery) {
          await this.materializeSessionLifecycle(input, result, effect, { observerPolicyPrefix: true })
        }
        return
      }
      if (await this.materializeSessionLifecycle(input, result, effect, {
        observerPolicyApplied: observerDiscovery,
      })) {
        await materializeActivity()
        return
      }
      if (await this.materializeInteraction(input, result.eventId, effect)) {
        await materializeActivity()
        return
      }
      if (await this.materializeSubagent(input, effect)) {
        await materializeActivity()
        return
      }
      await this.materializeGenericEvent(input, effect)
      await materializeActivity()
    }
  }

  private createEffectContext(
    checkpointPool: pg.Pool,
    eventID: number,
    nextStep: number,
    assertClaim: () => Promise<void>,
  ): DurableEffectContext {
    let stepIndex = 0
    return {
      resuming: nextStep > 0,
      assertActive: assertClaim,
      step: async (stepEffect) => {
        const currentStep = stepIndex++
        if (currentStep < nextStep) return
        await assertClaim()
        await stepEffect()
        await assertClaim()
        await db.advanceEventEffectStep(checkpointPool, eventID, currentStep + 1)
      },
      atomicStep: async (stepEffect) => {
        const currentStep = stepIndex++
        if (currentStep < nextStep) return
        await assertClaim()
        await stepEffect(eventID, currentStep + 1)
      },
    }
  }

  /**
   * Cross-tenant authorization chokepoint: every daemon-provided session id
   * is untrusted and must prove ownership before canonical persistence, any
   * lifecycle mutation, accounting effect, push, or delivery construction.
   */
  private async authorizeDaemonSession(input: MaterializationInput): Promise<void> {
    if (!input.sessionId) return
    if (input.eventType === 'session_id_changed') {
      const oldSessionId = normalizeSessionId(input.payload.old_session_id)
      if (oldSessionId && await db.nativeRenameReplay(this.options.pool,{oldSessionId,newSessionId:input.sessionId,userId:input.userId,daemonId:input.daemonId})) return
      if (oldSessionId) {
        await db.assertDaemonSessionAccess(this.options.pool, {
          sessionId: oldSessionId,
          daemonId: input.daemonId,
          userId: input.userId,
          policy: 'must_exist',
        })
      }
      await db.assertDaemonSessionAccess(this.options.pool, {
        sessionId: input.sessionId,
        daemonId: input.daemonId,
        userId: input.userId,
        policy: 'allow_create',
      })
      return
    }
    const policy: db.DaemonSessionPolicy = ['session_created', 'session_discovered'].includes(input.eventType)
      ? 'allow_create'
      : input.eventType === 'session_status'
        ? 'allow_missing_status'
        : 'must_exist'
    await db.assertDaemonSessionAccess(this.options.pool, {
      sessionId: input.sessionId,
      daemonId: input.daemonId,
      userId: input.userId,
      policy,
    })
  }

  /**
   * ADR-0003 journal append. Runs on the scoped pool, which inside a fence is
   * the advisory-locked transaction client, so the source row commits with
   * the canonical events row or not at all. Dedup replays re-append through
   * ON CONFLICT DO NOTHING, repairing a journal row lost to an older crash
   * without duplicating feed identity.
   */
  private async appendExtensionJournal(
    input: MaterializationInput,
    eventId: number,
    sourceSessionId = this.ledgerSessionId(input),
  ): Promise<void> {
    if (!this.extensionJournalSink) return
    const eligibility = extensionJournalEligibility({
      ownerUserId: input.userId,
      ledgerSessionId: this.ledgerSessionId(input),
      sessionId: input.sessionId,
    })
    if (!eligibility.journal) {
      // An ownable event without a server-derived owner is an authorization
      // defect: fail loudly instead of journaling unisolated content.
      if (eligibility.reason === 'skipped_no_owner') throw new ExtensionJournalOwnerMissingError()
      return
    }
    await this.extensionJournalSink.appendCanonicalEvent(
      this.options.pool as unknown as Pick<pg.PoolClient, 'query'>,
      {
        sourceEventId: eventId,
        ownerUserId: input.userId!,
        sessionId: sourceSessionId,
        eventType: input.eventType,
        occurredAt: input.receivedAt ?? null,
        payload: input.payload,
      },
    )
  }

  private async materializeUnlocked(
    input: MaterializationInput,
    effect?: MaterializationEffect,
    options: MaterializationRunOptions = {},
  ): Promise<MaterializationResult> {
    if ([
      'generate_title_request',
      'generate_subagent_title_request',
      'session_title_update',
    ].includes(input.eventType)) {
      throw new EphemeralMaterializationError()
    }
    const assertClaim = options.assertClaim ?? (async () => undefined)
    if (input.sessionId
      && await db.isSessionDeleted(this.effectPool, input.sessionId)) {
      // Tombstones intentionally do not retain an owner identity. Treat every
      // daemon event for one as permanently unknown instead of persisting an
      // unauthorizable canonical event. The transport layer classifies this
      // error as permanent so ACK/dead-letter progress remains possible.
      throw new db.DeletedDaemonSessionError()
    }
    if (input.context?.admission) {
      const status = input.eventType === 'user_message_receipt' ? receiptStatus(input.payload) : 'session_active'
      if (status !== 'unknown') {
        const claimed = await claimContinueAdmissionOutcome(this.options.pool,input.context.admission,status,
          input.eventType === 'user_message_receipt' && input.payload.receipt_version === 2)
        if (!claimed) {
          // Preserve both original results without releasing or charging a second time.
          input = {...input,payload:{...input.payload,original_status:status,status:'unknown',reason:'evidence_conflict',retryable:false}}
        }
      }
    }
    // A daemon may replay the old address after a successful rename. Only
    // resume an existing, authenticated ledger row already pinned by this
    // grant. Never introduce a new event under a retired name.
    let renamedCreate: { id: string; session_id: string; effect_step: number; effect_status: string } | undefined
    if (input.eventType === 'session_created' && input.sessionId && input.context?.reservationId) {
      const original = input.sessionId
      const replay = await this.options.pool.query(`SELECT e.id,e.session_id,e.effect_status,e.effect_step
        FROM session_aliases a JOIN quota_reservations r ON r.session_id=a.old_session_id
        JOIN events e ON e.session_id=public.native_session_authority(a.old_session_id,r.user_id,r.daemon_id)->>'sessionId'
        JOIN sessions s ON s.session_id=e.session_id AND s.user_id=r.user_id AND s.daemon_id=r.daemon_id
        WHERE a.old_session_id=$1 AND r.id::text=$2 AND r.user_id=$3 AND r.daemon_id=$4 AND r.request_id=$5
          AND a.owner_user_id=r.user_id AND a.request_daemon_id=r.daemon_id AND NOT a.blocked
          AND e.user_id=r.user_id AND e.logical_source_session_id=a.old_session_id AND e.event_type='session_created'
          AND NOT e.owner_retired AND e.effect_status IN ('pending','completed') AND e.payload->>'request_id'=r.request_id
        LIMIT 2`, [original,input.context.reservationId,input.userId,input.daemonId,input.context.requestId])
      if (replay.rows.length === 1 && replay.rows[0].session_id) {
        renamedCreate = replay.rows[0] as NonNullable<typeof renamedCreate>
        input = { ...input, sessionId: renamedCreate.session_id, context: { ...input.context, createClaimSessionId: original } }
      }
    }
    await this.authorizeDaemonSession(input)
    const normalized = await this.normalizeObserverPolicy(input)
    if (!normalized) return { eventId: null, inserted: false, completed: true, deliveries: [] }
    input = normalized
    if ([
      'session_discovered',
      'interaction_result',
      'error',
      'subagent_usage',
    ].includes(input.eventType)) {
      const nonEvent = await this.materializeNonEvent(input)
      if (nonEvent) return nonEvent
    }
    const oldRenameId = input.eventType==='session_id_changed' ? normalizeSessionId(input.payload.old_session_id) : null
    const replayRoute = oldRenameId && input.sessionId ? await db.nativeRenameReplay(this.options.pool,{oldSessionId:oldRenameId,newSessionId:input.sessionId,userId:input.userId,daemonId:input.daemonId}) : null
    const event = renamedCreate ? {
      rowID: Number(renamedCreate.id), inserted: false, completed: renamedCreate.effect_status === 'completed', nextStep: renamedCreate.effect_step,
    } : await db.persistEventWithEffect(
      this.options.pool,
      replayRoute ?? this.ledgerSessionId(input),
      input.eventType,
      input.payload,
      5,
      input.userId,
      input.context?.admission?.sessionId ?? this.ledgerSessionId(input),
      this.ledgerSessionId(input),
    )
    const transportPayload = input.payload
    let sourceSessionId = this.ledgerSessionId(input)
    if (!event.inserted) {
      const canonical = await loadReplayCanonicalEvent(this.options.pool, event.rowID, input.userId, this.ledgerSessionId(input), input.eventType, true, input.payload, Boolean(input.context?.admission))
      input = { ...input, payload: canonical.payload }
      sourceSessionId = canonical.logicalSession
    }
    await this.appendExtensionJournal(input, event.rowID, sourceSessionId)
    if(process.env.PERSONAL_USAGE_WRITE==='true')await projectUsageCall(this.options.pool,input,event.rowID)
    // This scoped pool is the canonical event's fence transaction. The fact
    // key is stable across ledger replay and adds no effect-step ordinal.
    // Canonical content may predate the transport replay marker. Preserve
    // the incoming suppression so historical recovery is not fresh activity.
    if (event.inserted && transportPayload.resync !== true && input.eventType !== 'agent_text') {
      await recordWatchEvent(this.options.pool,input,event.rowID)
    }
    if (transportPayload.resync !== true && (input.eventType !== 'user_text' || event.inserted)) {
      await recordMaterializedActivity(this.options.pool, input, event.rowID)
    }
    const result: MaterializationResult = {
      eventId: event.rowID,
      inserted: event.inserted,
      completed: event.completed,
      // Completed ledger rows still reconstruct the exact delivery. Task 9
      // needs this to repair an outbox write after a process crash.
      deliveries: [this.delivery(
        input,
        event.rowID,
        this.deliveryAudience(input),
        this.deliveryPayload({ ...input, payload: { ...input.payload,
          ...(input.context?.admission || renamedCreate ? {session_id:input.sessionId} : {}),
          ...(transportPayload.seq === undefined ? {} : { seq: transportPayload.seq }),
          ...(transportPayload.resync === undefined ? {} : { resync: transportPayload.resync }),
        } }),
      )],
    }
    if (this.options.teamEventProjector) result.canonicalInput = input
    if (options.deferEffects && !event.completed
      && (input.eventType === 'session_discovered' && isObserverAgentType(input.payload.agent)
        || this.isCodexControlRevocation(input))) {
      // Router's legacy path defers ordinary effects until daemon seq ordering
      // catches up. Observer classification and Codex control revocation are
      // authorization state, so commit the guarded policy prefix with the event
      // while this session's cross-process advisory transaction is still held.
      // Driving the real effect program preserves the established policy-first
      // ordinals and resumes from the ledger's recorded next step.
      await this.businessEffect(input, result, 'control_policy_prefix')(
        this.createEffectContext(
          this.options.pool, event.rowID, event.nextStep, assertClaim,
        ),
      )
    }
    if (input.eventType === 'session_status'
      && event.nextStep >= db.SESSION_STATUS_SUPPRESSED_EFFECT_STEP) {
      result.deliveries = []
    }
    if (event.completed) return result

    if (options.legacyCreate && input.eventType === 'session_created') {
      if (!input.payload.seq) {
        // A legacy unsequenced outcome has no spool ACK to drive another
        // attempt. Commit its entire DB effect with the authorized ledger row.
        const afterCommit: Array<() => Promise<void> | void> = []
        const scoped = new EventMaterializer({ ...this.options, hooks: delayedCreateHooks(this.options.hooks, afterCommit) })
        await scoped.businessEffect(input, result)(this.createEffectContext(this.options.pool, event.rowID, event.nextStep, assertClaim))
        await db.completeEventEffect(this.options.pool, event.rowID)
        result.applyEffects = async () => { for (const run of afterCommit) await run() }
        return result
      }
      // An ordered event may wait behind an earlier sequence or a Relay
      // restart. Pin its exact grant before acknowledging persistence. The
      // deferred program revalidates the claim at its original ordinal.
      const binding = this.quotaReservationBinding(input)
      if (binding) await this.durableHooks.claimQuotaReservationSession(binding)
    }

    if (options.deferEffects) {
      // Deferred effects run after the fence transaction commits, so neither
      // the ledger helpers nor the effect steps may touch the released
      // PoolClient. Rebuild the effect against the caller's original pool.
      const latePool = this.options.deferredPool ?? this.options.pool
      const lateEffectPool = this.options.deferredEffectPool ?? latePool
      const lateMaterializer = new EventMaterializer({
        pool: latePool,
        effectPool: lateEffectPool,
        durableHooks: this.options.durableHooks,
        hooks: this.options.hooks,
        writeTokenUsageFacts: this.writeTokenUsageFacts,
      })
      const applyDeferred = async (latePool: pg.Pool, lateEffectPool: pg.Pool, lateMaterializer: EventMaterializer): Promise<void> => {
        // Deletion may commit between the fenced event write and deferred effects.
        // Do not recreate session metadata or broadcast this stale event.
        if (input.sessionId && await db.isSessionDeleted(lateEffectPool, input.sessionId)) {
          throw new db.DeletedDaemonSessionError()
        }
        if (this.isCodexControlRevocation(input)
          && !await lateMaterializer.normalizeObserverPolicy(input)) {
          result.deliveries = []
          return
        }
        const latest = await db.getEventEffectState(latePool, event.rowID)
        if(latest?.ownerRetired)throw new db.UnknownDaemonSessionError()
        if (latest?.completed) return
        const nextStep = latest?.nextStep ?? event.nextStep
        // A trusted rename may commit while these effects are deferred.
        let currentInput = input.context?.admission ? await lateMaterializer.recoverQuotaContext(input) : input
        if(input.sessionId && input.eventType!=='session_id_changed'){
          const authority=(await latePool.query('SELECT public.native_session_authority($1,$2,$3) AS authority',[input.sessionId,input.userId,input.daemonId])).rows[0]?.authority
          if(authority?.state==='current') {
            currentInput={...currentInput,sessionId:authority.sessionId,
              context: input.eventType === 'session_created' ? { ...currentInput.context, createClaimSessionId: input.context?.createClaimSessionId ?? input.sessionId } : currentInput.context,
              payload:{...currentInput.payload,session_id:authority.sessionId}}
          } else {
            // Missing is an admission decision, never positive native authority.
            // The creating effect must establish the real row; update-only status
            // retains its existing suppression path. Retired names always refuse.
            const policy:db.DaemonSessionPolicy=['session_created','session_discovered'].includes(input.eventType)
              ? 'allow_create' : input.eventType==='session_status' ? 'allow_missing_status' : 'must_exist'
            const access=await db.assertDaemonSessionAccess(lateEffectPool,{sessionId:input.sessionId,
              userId:input.userId,daemonId:input.daemonId,policy})
            if(access!=='missing')throw new db.UnknownDaemonSessionError()
          }
        }
        if (currentInput.sessionId !== input.sessionId) {
          result.deliveries = result.deliveries.map(delivery => ({...delivery,sessionId:currentInput.sessionId,
            payload:{...delivery.payload,session_id:currentInput.sessionId}}))
        }
        const lateEffect = effect ?? lateMaterializer.businessEffect(currentInput, result)
        await lateEffect(this.createEffectContext(
          latePool, event.rowID, nextStep, assertClaim,
        ))
      }
      result.applyEffects = async () => {
        if (input.eventType !== 'session_created' || !input.sessionId) {
          return applyDeferred(latePool, lateEffectPool, lateMaterializer)
        }
        // Deferred ordered effects lost the persistence transaction's locks.
        // Recheck identity, resume the old ordinal and commit writes/checkpoints
        // on the same connection. Runtime hooks run only after the commit.
        for (let attempt = 1; ; attempt++) {
          const hooks = this.options.hooks
          const afterCommit: Array<() => Promise<void> | void> = []
          try {
            await db.withSessionMaterializationFence(lateEffectPool, input.sessionId, async client => {
              const scopedPool = client as unknown as pg.Pool
              const scoped = new EventMaterializer({
                ...lateMaterializer.options, pool: scopedPool, effectPool: scopedPool, transactionClient: client,
                hooks: delayedCreateHooks(hooks, afterCommit),
              })
              await applyDeferred(scopedPool, scopedPool, scoped)
            }, [], 500)
          } catch (error) {
            if (attempt >= 3 || !['55P03','40P01'].includes(String((error as {code?: string})?.code))) throw error
            continue
          }
          for (const run of afterCommit) await run()
          return
        }
      }
      result.finalizeEffect = async () => {
        await assertClaim()
        await db.completeEventEffect(latePool, event.rowID)
      }
      return result
    }

    const activeEffect = effect ?? this.businessEffect(input, result)

    const applyEffects = async (): Promise<void> => {
      const latest = await db.getEventEffectState(this.options.pool, event.rowID)
      if (latest?.completed) return
      const nextStep = latest?.nextStep ?? event.nextStep
      await activeEffect(this.createEffectContext(
        this.options.pool, event.rowID, nextStep, assertClaim,
      ))
    }
    const finalizeEffect = async () => {
      await assertClaim()
      await db.completeEventEffect(this.options.pool, event.rowID)
    }
    await applyEffects()
    await finalizeEffect()
    return result
  }

  private async refreshCodexSessionList(input: MaterializationInput, result: MaterializationResult): Promise<void> {
    const event = result.deliveries[0]
    if (!event?.sessionId || !event.daemonId || event.type === 'session_organization_changed') return
    let parentId = event.sessionId
    if (event.type === 'session_discovered') {
      // Older daemons may still publish a child as a top-level discovery.
      // Only announce the parent after the persisted classification is visible.
      const parent = await db.getCodexSubagentParent(this.options.pool, event.sessionId, event.daemonId, event.userId)
      if (!parent) return
      parentId = parent
    }
    const notification = this.delivery({ ...input, sessionId: parentId }, event.eventId, 'user', {
      type: 'session_organization_changed', session_id: parentId, daemon_id: event.daemonId,
    })
    result.deliveries = event.type === 'subagent_discovered' ? [event, notification] : [notification]
  }

  async materialize(input: MaterializationInput, effect?: MaterializationEffect, options: MaterializationRunOptions = {}): Promise<MaterializationResult> {
    // Sparse legacy status packets must not replace a known terminal state
    // with "unknown" or clear an active turn. Reject before persistence.
    if (input.eventType === 'session_status'
      && (typeof input.payload.status !== 'string' || !input.payload.status.trim())) {
      const error = new Error('session_status requires a nonempty status')
      error.name = 'SchemaValidationError'
      throw error
    }
    for (let attempt=0; attempt<3; attempt++) {
      try {
        const result = await this.materializeAttempt(input, effect, options)
        const project = this.options.teamEventProjector
        const delivery = result.deliveries[0]
        const refreshList = delivery?.payload.agent === 'codex'
          && (delivery.type === 'session_discovered' || delivery.type === 'subagent_discovered')
        if (!project && !refreshList) return result
        // Both the inline path and the ordered legacy path publish only after
        // business effects commit. Replays reconstruct the same list notification.
        const afterEffects = async () => {
          await options.assertClaim?.()
          if (refreshList) await this.refreshCodexSessionList(result.canonicalInput ?? input, result)
          await project?.(result.canonicalInput ?? input, result.eventId)
        }
        if (options.deferEffects) {
          const apply = result.applyEffects
          result.applyEffects = async () => { await apply?.(); await afterEffects() }
        } else {
          await afterEffects()
        }
        return result
      }
      catch (error) { if (!(error instanceof AdmissionSessionMovedError) || attempt === 2) throw error }
    }
    throw new AdmissionSessionMovedError('session identity did not stabilize')
  }
  get supportsLiveBatch(): boolean {
    return !this.options.teamEventProjector || !!this.options.fenceLiveTextTeamProjection
  }

  async materializeLiveBatch(rows: InboxRow[], workerId: string, assertClaim: () => Promise<void>,
    complete: (client: pg.PoolClient, rows: BatchCompletion[], workerId: string) => Promise<void>): Promise<void> {
    const head = rows[0]
    if (!this.supportsLiveBatch || rows.length < 2 || rows.length > 8 || rows.some((row, i) =>
      !isBatchableLiveEvent(row) || i > 0 && !followsLiveBatchMember(rows[i - 1], row))) {
      throw new Error('invalid live prefix')
    }
    await db.withSessionMaterializationFence(this.options.pool, head.sessionId!, async client => {
      const finishPhase = startLiveBatchPhases()
      const deadline = performance.now() + 750
      const checkBudget = () => {
        if (performance.now() >= deadline) throw new Error('live batch time budget exhausted')
      }
      await assertClaim()
      await client.query("SET LOCAL statement_timeout='250ms'")
      const owned = await client.query(`SELECT inbox_id,attempts,status,claimed_by,available_at<=NOW() AS ready
        FROM event_inbox WHERE daemon_id=$1 AND daemon_generation=$2 AND status IN(0,1)
        ORDER BY seq,inbox_id LIMIT $3 FOR UPDATE NOWAIT`, [head.daemonId, head.daemonGeneration, rows.length])
      if (owned.rowCount !== rows.length || owned.rows.some((row, i) =>
        Number(row.inbox_id) !== rows[i].inboxId || row.attempts !== rows[i].attempts ||
        (i === 0 ? row.status !== 1 || row.claimed_by !== workerId : row.status !== 0 || row.claimed_by !== null || !row.ready))) {
        throw new LostClaimError(head.inboxId)
      }
      // Per-row immutable evidence was checked above. Authorization and removal
      // are checked under the same native-session fence used by the single path.
      const scopedPool = client as unknown as pg.Pool
      const sessionId = head.sessionId!
      const userId = head.userId!
      if (await db.isSessionDeleted(scopedPool, sessionId)) throw new db.DeletedDaemonSessionError()
      await db.assertDaemonSessionAccess(scopedPool, { sessionId, userId, daemonId: head.daemonId, policy: 'must_exist' })
      if (head.eventType !== 'agent_text') {
        const observer = await client.query(`SELECT 1 FROM sessions
          WHERE session_id=$1 AND user_id=$2 AND daemon_id=$3 AND is_subagent IS NOT TRUE
            AND agent_type='codex-desktop' AND source='observer' AND control_mode='legacy_read_only'
          FOR UPDATE NOWAIT`, [sessionId, userId, head.daemonId])
        if (!observer.rowCount) throw new Error('tool batch requires the registered Desktop observer')
      }
      if (this.options.teamEventProjector && !await this.options.fenceLiveTextTeamProjection!(client, head.daemonId, sessionId)) {
        throw new Error('live batch needs post-commit Team projection')
      }
      const inputs: MaterializationInput[] = rows.map(row => ({ inboxId: row.inboxId, userId, daemonId: row.daemonId,
        daemonGeneration: row.daemonGeneration, sessionId, eventType: row.eventType, payload: row.payload,
        receivedAt: row.receivedAt, context: row.materializationContext }))
      finishPhase('admission')
      const ids = await db.persistFreshLiveContent(client, sessionId, inputs.map(input => ({ ...input, userId })))
      // Coalesce a contiguous batch of Desktop tool events to its final phase.
      if (head.eventType !== 'agent_text') {
        for (let i=inputs.length-1; i>=0; i--) {
          if (inputs[i].eventType === 'tool_call' || inputs[i].eventType === 'tool_result') {
            await recordWatchEvent(scopedPool,inputs[i],ids[i])
            break
          }
        }
      }
      const scoped = new EventMaterializer({ ...this.options, pool: scopedPool, extensionJournalSink: this.extensionJournalSink })
      finishPhase('persist')
      await recordLiveTextActivity(client, userId, sessionId, inputs, ids)
      for (const [i, input] of inputs.entries()) {
        checkBudget()
        await scoped.appendExtensionJournal(input, ids[i])
        // The lifecycle trigger observes each business timestamp. A cold or
        // archived session resumes at the first qualifying member’s epoch.
        await db.advanceSessionActivity(client, sessionId, rows[i].receivedAt)
        // Memory's statement trigger bumps a root revision once per publishing
        // statement. Preserve each member's transition after its source header.
        // Each eligible event has exactly one durable step, session activity.
        const ledger = await client.query(`UPDATE events SET effect_step=1,effect_status='completed'
          WHERE id=$1 AND effect_status='pending' AND effect_step=0`, [ids[i]])
        if (ledger.rowCount !== 1) throw new Error('live effect ledger changed')
      }
      finishPhase('effects')
      await assertClaim()
      await complete(client, rows.map((row, i) => ({
        inboxId: row.inboxId, attempts: row.attempts, eventId: ids[i],
        deliveries: [this.delivery(inputs[i], ids[i], this.deliveryAudience(inputs[i]), this.deliveryPayload(inputs[i]))],
      })), workerId)
      finishPhase('complete')
      checkBudget()
    }, [], 100)
  }

  async materializeReplayBatch(inputs: MaterializationInput[], assertClaim: () => Promise<void>, claims: {
    workerId: string;
    fences: ClaimFence[];
    complete(client: pg.PoolClient, results: MaterializationResult[]): Promise<void>;
  }): Promise<MaterializationResult[]> {
    const head = inputs[0];
    if (!head || inputs.length > 32 || inputs.reduce((size, input) => size + Buffer.byteLength(JSON.stringify(input.payload)), 0) > REPLAY_BATCH_MAX_BYTES || inputs.some(input => !isSideEffectFreeReplay(input)
      || input.sessionId !== head.sessionId || input.userId !== head.userId || input.daemonId !== head.daemonId
      || input.daemonGeneration !== head.daemonGeneration))
      throw new Error('invalid replay content batch');
    return db.withSessionMaterializationFence(this.options.pool, head.sessionId!, async (client) => {
      await assertClaim();
      // Lock the actual unresolved prefix, not just a list of proposed IDs.
      // Only the head has a durable lease. Pending followers never consume an
      // attempt unless the ordinary worker actually claims them after fallback.
      const owned = await client.query(`SELECT inbox_id,status,claimed_by,attempts,priority_class,
        available_at<=NOW() AS available FROM event_inbox
        WHERE daemon_id=$1 AND daemon_generation=$2 AND status IN(0,1)
        ORDER BY seq,inbox_id LIMIT $3 FOR UPDATE`, [head.daemonId, head.daemonGeneration, inputs.length]);
      if (claims.fences.length !== inputs.length || owned.rowCount !== inputs.length || owned.rows.some((row, i) =>
        Number(row.inbox_id) !== inputs[i].inboxId || Number(row.inbox_id) !== claims.fences[i].inboxId
        || Number(row.attempts) !== claims.fences[i].attempts || row.priority_class !== 2
        || (i === 0 ? row.status !== 1 || row.claimed_by !== claims.workerId : row.status !== 0 || !row.available))) {
        throw new LostClaimError(head.inboxId);
      }
      const scopedPool = client as unknown as pg.Pool;
      inheritPostgresHistoryBodyReader(this.options.pool, scopedPool, this.options.historyReaderFallback);
      if (await db.isSessionDeleted(scopedPool, head.sessionId!))
        throw new db.DeletedDaemonSessionError();
      await db.assertDaemonSessionAccess(scopedPool, { sessionId: head.sessionId!, userId: head.userId, daemonId: head.daemonId, policy: 'must_exist' });
      const scoped = new EventMaterializer({ ...this.options, pool: scopedPool });
      const stored = await db.persistReplayContentBatch(client, head.sessionId!, inputs.map(input => ({ eventType: input.eventType, payload: input.payload, userId: input.userId! })));
      const results: MaterializationResult[] = [];
      for (let i = 0; i < inputs.length; i++) {
        let input = inputs[i]; const event = stored[i];
        if (!event.inserted || stored.slice(0, i).some(previous => previous.rowID === event.rowID)) {
          const canonical = await loadReplayCanonical(scopedPool, event.rowID, input.userId, scoped.ledgerSessionId(input), input.eventType, true, input.payload);
          input = { ...input, payload: canonical };
        }
        // Journal uses the same transaction; a failure rolls every canonical
        // write back and the worker falls back to ordered single-row handling.
        await scoped.appendExtensionJournal(input, event.rowID);
        if(process.env.PERSONAL_USAGE_WRITE==='true')await projectUsageCall(scopedPool,input,event.rowID);
        results.push({ eventId: event.rowID, inserted: event.inserted, completed: true,
          deliveries: [this.delivery(input, event.rowID, this.deliveryAudience(input), this.deliveryPayload({ ...input, payload: { ...input.payload, seq: inputs[i].payload.seq, resync: inputs[i].payload.resync } }))] });
      }
      await assertClaim();
      await claims.complete(client, results);
      return results;
    });
  }

  private async materializeAttempt(
    input: MaterializationInput,
    effect?: MaterializationEffect,
    options: MaterializationRunOptions = {},
  ): Promise<MaterializationResult> {
    // A duplicate rejection or lost native response gives no terminal outcome.
    // Do not occupy the failure event's dedup key or settle the original grant.
    if (input.eventType === 'session_create_failed' && inconclusiveCreateFailure(input.payload.reason)) {
      if (input.userId === null || typeof input.payload.request_id !== 'string') throw new QuotaReservationBindingError()
      const receipt = await readSessionCreateResult(this.options.pool, {
        userId: input.userId, requestId: input.payload.request_id, daemonId: input.daemonId,
      })
      if (!receipt || receipt.reason === 'quota_reservation_binding_conflict') throw new QuotaReservationBindingError()
      const delivery = this.delivery({ ...input, sessionId: receipt.session_id ?? null }, null, 'user', receipt)
      return { eventId: null, inserted: false, completed: true, deliveries: [delivery] }
    }
    const recoveredInput = await retryAdmission(()=>this.recoverQuotaContext(input))
    // With a journal sink injected, quota-failure ledger events (the only
    // persisted events without a wire session id) are fenced on their
    // synthetic ledger identity so the journal append stays inside the same
    // transaction as the canonical insert.
    const fenceSessionId = recoveredInput.sessionId
      || (this.extensionJournalSink ? this.ledgerSessionId(recoveredInput) : '')
    if (!fenceSessionId) {
      return this.materializeUnlocked(recoveredInput, effect, options)
    }
    // Both the durable and the legacy inline path authorize and persist under
    // the same per-session advisory fence so authorization and the canonical
    // insert cannot be separated by a cross-tenant race. The fence rides the
    // canonical-persistence pool (options.pool); business effects keep their
    // dedicated effect pool for the post-commit deferred phase.
    let relatedSessionId: string | null | undefined
    if (recoveredInput.eventType === 'session_id_changed') {
      relatedSessionId = normalizeSessionId(recoveredInput.payload.old_session_id)
    } else if (recoveredInput.eventType === 'subagent_discovered' &&
      (recoveredInput.payload.agent === 'codex' || recoveredInput.payload.subagent_kind === 'sdk_session')) {
      // A top-level discovery, a competing SDK host and a host purge can
      // reach different workers. Serialize the relation on both identities.
      relatedSessionId = normalizeSessionId(recoveredInput.payload.agent_id)
    }
    return db.withSessionMaterializationFence(
      this.options.pool,
      fenceSessionId,
      (client) => {
        // The advisory transaction owns this client. Every query made by the
        // scoped materializer must reuse it, otherwise a supported pool size of
        // one would wait on itself forever. Deferred effect closures are the
        // exception: they run post-commit and must use the original pool.
        const queryable = client as unknown as pg.Pool
        inheritPostgresHistoryBodyReader(this.options.pool, queryable, this.options.historyReaderFallback)
        const scoped = new EventMaterializer({
          ...this.options,
          pool: queryable,
          effectPool: queryable,
          transactionClient: client,
          durableHooks: this.options.durableHooks,
          deferredPool: this.options.deferredPool ?? this.options.pool,
          deferredEffectPool: this.options.deferredEffectPool
            ?? this.options.effectPool
            ?? this.options.pool,
        })
        return scoped.materializeUnlocked(recoveredInput, effect, options)
      },
      relatedSessionId ? [relatedSessionId] : [],
      options.legacyCreate && !input.payload.seq ? 500 : undefined,
    )
  }
}

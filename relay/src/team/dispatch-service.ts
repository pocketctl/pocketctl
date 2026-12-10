import type pg from 'pg'

import * as db from '../db.js'
import { quotaEnforcementMode, resolveEntitlements } from '../entitlements.js'
import {
  admitSessionMessage,
  claimContinueAdmissionOutcome,
  completeContinueAdmission,
  recoverContinueAdmission,
} from '../session-message-admissions.js'
import {
  markQuotaReservationUncertain,
  reserveConcurrentSession,
  settleQuotaReservation,
  type QuotaOperation,
} from '../quota.js'
import {
  TeamDispatchRepository,
  dispatchAuthorizationMatches,
  type ClaimedDispatch,
  type DispatchAuthorization,
} from './dispatch-repository.js'
import type { TeamEvent } from './types.js'
import { TeamContextDeliveryService, TeamContextBudgetError } from './context-delivery.js'
import type { TeamMemorySourceProjectorLike } from './memory-source-projector.js'
import type { TeamMemoryContextBridge } from './memory-context-bridge.js'
import {
  teamContextInjectionFailuresTotal,
  teamDispatchLatencySeconds,
  teamDispatchTotal,
  teamDuplicateSuppressedTotal,
  teamReceiptLatencySeconds,
  teamUncertainTotal,
} from '../metrics.js'

export interface TeamDispatchTransport {
  ownsDaemon?(daemonId:string,ownerUserId:number):boolean
  send(input: { daemonId: string; ownerUserId: number; capability: string; command: Record<string, unknown> }): boolean
}

interface DispatchNotifier {
  event?(sessionId: string, participantUserIds: number[], event: TeamEvent): void
}

export class TeamDispatchService {
  private readonly repository: TeamDispatchRepository
  private readonly contextDelivery: TeamContextDeliveryService
  private readonly timeoutMs: number
  private readonly pollIntervalMs: number
  private readonly receiptTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly activeDispatches = new Map<string, Promise<void>>()
  private pollTimer?: ReturnType<typeof setTimeout>
  private stopped = true

  constructor(
    private readonly pool: pg.Pool,
    private readonly transport: TeamDispatchTransport,
    private readonly notifier: DispatchNotifier = {},
    options: {
      externalEnabledForTeam?: (teamId: string) => boolean
      stepsEnabledForTeam?: (teamId: string) => boolean
      timeoutMs?: number
      pollIntervalMs?: number
      memorySources?: TeamMemorySourceProjectorLike
      memoryContextBridge?: TeamMemoryContextBridge
    } = {},
  ) {
    this.repository = new TeamDispatchRepository(pool, options.memorySources, options.stepsEnabledForTeam, options.externalEnabledForTeam)
    this.contextDelivery = new TeamContextDeliveryService(pool)
    this.memoryContextBridge = options.memoryContextBridge
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 250)
  }

  private readonly memoryContextBridge?: TeamMemoryContextBridge

  enqueue(callIds: string[]): void {
    for (const callId of callIds) {
      if (this.activeDispatches.has(callId)) {
        teamDuplicateSuppressedTotal.inc({ source: 'active_dispatch' })
        continue
      }
      const dispatch = this.dispatch(callId).catch(async error => {
        teamDispatchTotal.inc({ operation: 'unknown', outcome: 'internal_error' })
        teamUncertainTotal.inc({ reason: 'internal_error' })
        console.error('[team-dispatch] dispatch failed', { callId, error })
        await this.contextDelivery.stop(callId, 'uncertain', 'dispatch_internal_error').catch(() => {})
        await this.repository.stop(callId, 'uncertain', 'dispatch_internal_error').catch(() => {})
      }).finally(() => {
        if (this.activeDispatches.get(callId) === dispatch) this.activeDispatches.delete(callId)
      })
      this.activeDispatches.set(callId, dispatch)
    }
  }

  private schedulePoll(delayMs: number): void {
    if (this.stopped || this.pollTimer) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      void this.pollPending().catch(error => console.error('[team-dispatch] pending poll failed', { error }))
        .finally(() => this.schedulePoll(this.pollIntervalMs))
    }, delayMs)
    this.pollTimer.unref?.()
  }

  private async pollPending(): Promise<void> {
    this.enqueue(await this.repository.listPendingCallIds())
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.schedulePoll(0)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    await Promise.allSettled(this.activeDispatches.values())
  }

  async dispatch(callId: string): Promise<void> {
    const startedAt = process.hrtime.bigint()
    if (this.transport.ownsDaemon) {
      const route=(await this.pool.query(`SELECT o.daemon_id,o.owner_user_id,d.status AS daemon_status FROM collaboration_calls c JOIN team_agent_offers o ON o.offer_id=c.offer_id JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=o.owner_user_id WHERE c.call_id=$1`,[callId])).rows[0]
      if (!route || (route.daemon_status!=='offline' && !this.transport.ownsDaemon(route.daemon_id,Number(route.owner_user_id)))) return
    }
    const claimed = await this.repository.claim(callId)
    if (!claimed) return
    const metricOperation = claimed.authorization.operation
    const ownerUserId = claimed.authorization.owner_user_id
    console.info('[team-observability] call correlation', {
      requestId: claimed.providerRequestId,
      runId: claimed.runId,
      callId: claimed.callId,
      operation: metricOperation,
    })
    let teamContext
    let contextFailureStage: 'memory_prepare' | 'context_prepare' = 'memory_prepare'
    try {
      let memoryContext
      try {
        memoryContext = await this.memoryContextBridge?.prepareDispatch({
          callId,
          receiverUserId: ownerUserId,
        })
      } catch (error) {
        teamContextInjectionFailuresTotal.inc({ stage: 'memory_prepare' })
        throw error
      }
      contextFailureStage = 'context_prepare'
      teamContext = await this.contextDelivery.prepare(callId, memoryContext)
    } catch (error) {
      if (contextFailureStage === 'context_prepare') teamContextInjectionFailuresTotal.inc({ stage: 'context_prepare' })
      await this.repository.stop(callId, 'blocked', error instanceof TeamContextBudgetError ? 'context_budget_exceeded' : 'context_snapshot_unavailable')
      teamDispatchTotal.inc({ operation: metricOperation, outcome: 'context_blocked' })
      teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'context_blocked' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
      console.error('[team-dispatch] context preparation failed', { callId, error })
      return
    }
    const { plan, whitelist } = await db.getUserPlanAndWhitelist(this.pool, ownerUserId)
    const entitlements = resolveEntitlements(plan, whitelist)
    const limit = quotaEnforcementMode() === 'enforce' ? entitlements.maxConcurrentSessions : null
    const baseCommand: Record<string, unknown> = {
      type: claimed.nativeSessionId ? 'collaboration_user_message' : 'collaboration_session_create',
      session_id: claimed.nativeSessionId ?? undefined,
      agent: claimed.provider,
      content: claimed.content,
      request_id: claimed.providerRequestId,
      msg_id: claimed.callId,
      collaboration: claimed.authorization,
      team_context: teamContext,
    }

    let reservationId: string | null = null
    let expiresAt: number | null = null
    let operation: QuotaOperation = claimed.nativeSessionId ? 'resume' : 'create'
    let reused = false
    if (!claimed.nativeSessionId) {
      const decision = await reserveConcurrentSession(this.pool, {
        userId: ownerUserId, requestId: claimed.providerRequestId, operation: 'create',
        daemonId: claimed.authorization.daemon_id, agentType: claimed.provider,
        cwd: `team-binding:${claimed.authorization.binding_id}`, limit,
      })
      if (!decision.allowed) {
        await this.contextDelivery.stop(callId, 'failed', decision.reason)
        await this.repository.stop(callId, 'blocked', decision.reason)
        teamDispatchTotal.inc({ operation: metricOperation, outcome: 'quota_blocked' })
        teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'quota_blocked' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
        return
      }
      reservationId = decision.reservationId
      expiresAt = decision.expiresAt
      reused = decision.reused
    } else {
      const admitted = await admitSessionMessage(this.pool, {
        userId: ownerUserId,
        daemonId: claimed.authorization.daemon_id,
        sessionId: claimed.nativeSessionId,
        requestId: claimed.providerRequestId,
        command: baseCommand,
        limit,
      })
      if (admitted.kind === 'conflict' || admitted.kind === 'forbidden') {
        const reason = admitted.kind === 'conflict' ? 'admission_conflict' : admitted.reason ?? 'session_not_found'
        await this.contextDelivery.stop(callId, 'failed', reason)
        await this.repository.stop(callId, 'blocked', reason)
        teamDispatchTotal.inc({ operation: metricOperation, outcome: 'admission_blocked' })
        teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'admission_blocked' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
        return
      }
      const decision = admitted.kind === 'resume' ? admitted.decision : {
        allowed: true as const,
        reservationId: admitted.admission.id,
        expiresAt: admitted.admission.expiresAt.getTime(),
        reused: admitted.reused,
      }
      if (!decision.allowed) {
        await this.contextDelivery.stop(callId, 'failed', decision.reason)
        await this.repository.stop(callId, 'blocked', decision.reason)
        teamDispatchTotal.inc({ operation: metricOperation, outcome: 'quota_blocked' })
        teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'quota_blocked' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
        return
      }
      reservationId = decision.reservationId
      expiresAt = decision.expiresAt
      reused = decision.reused
    }
    await this.repository.attachReservation(callId, reservationId)
    if (reused) {
      await this.contextDelivery.stop(callId, 'uncertain', 'request_already_admitted')
      await this.repository.stop(callId, 'uncertain', 'request_already_admitted')
      teamDuplicateSuppressedTotal.inc({ source: 'admission' })
      teamUncertainTotal.inc({ reason: 'already_admitted' })
      teamDispatchTotal.inc({ operation: metricOperation, outcome: 'duplicate' })
      teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'duplicate' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
      return
    }
    const command = {
      ...baseCommand,
      quota_grant: {
        reservation_id: reservationId ?? `unlimited-${claimed.providerRequestId}`,
        expires_at: expiresAt ?? Date.now() + 20_000,
        operation,
      },
    }
    const sendResult = await this.repository.sendIfEnabled(callId, () => this.transport.send({
      daemonId: claimed.authorization.daemon_id,
      ownerUserId,
      capability: 'team_collaboration_dispatch_v1',
      command,
    }))
    if (sendResult !== 'sent') {
      await this.settleNotSent(claimed, reservationId, operation)
      const reason = sendResult === 'access_denied' ? 'team_access_revoked' : 'daemon_unavailable'
      await this.contextDelivery.stop(callId, 'failed', reason)
      await this.repository.stop(callId, 'blocked', reason)
      const outcome = sendResult === 'access_denied' ? 'access_revoked' : 'daemon_unavailable'
      teamDispatchTotal.inc({ operation: metricOperation, outcome })
      teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome }, Number(process.hrtime.bigint() - startedAt) / 1e9)
      return
    }
    await this.contextDelivery.markDispatched(callId)
    teamDispatchTotal.inc({ operation: metricOperation, outcome: 'sent' })
    teamDispatchLatencySeconds.observe({ operation: metricOperation, outcome: 'sent' }, Number(process.hrtime.bigint() - startedAt) / 1e9)
    const timer = setTimeout(() => {
      this.receiptTimers.delete(claimed.callId)
      void this.markTimedOut(claimed, reservationId, operation)
    }, this.timeoutMs)
    timer.unref?.()
    this.receiptTimers.set(claimed.callId, timer)
  }

  private async settleNotSent(claimed: ClaimedDispatch, reservationId: string | null, operation: QuotaOperation): Promise<void> {
    if (!reservationId) return
    const binding = {
      reservationId,
      userId: claimed.authorization.owner_user_id,
      daemonId: claimed.authorization.daemon_id,
      requestId: claimed.providerRequestId,
      operation,
      sessionId: claimed.nativeSessionId,
    }
    const admission = claimed.nativeSessionId
      ? await recoverContinueAdmission(this.pool, {
        userId: binding.userId, daemonId: binding.daemonId, sessionId: claimed.nativeSessionId, requestId: binding.requestId,
      }, claimed.callId, 'rejected')
      : null
    if (admission) {
      await claimContinueAdmissionOutcome(this.pool, admission, 'rejected')
      await completeContinueAdmission(this.pool, admission, 'rejected')
    } else if (operation === 'create') {
      await settleQuotaReservation(this.pool, { ...binding, sessionId: null }, 'session_create_failed')
    } else {
      await settleQuotaReservation(this.pool, binding, 'session_active')
    }
  }

  private async markTimedOut(claimed: ClaimedDispatch, reservationId: string | null, operation: QuotaOperation): Promise<void> {
    // Another Relay/Worker can commit the receipt without touching our timer.
    if (!await this.repository.markReceiptTimedOut(claimed.callId)) return
    await this.contextDelivery.stop(claimed.callId, 'uncertain', 'dispatch_timeout')
    teamUncertainTotal.inc({ reason: 'dispatch_timeout' })
    teamDispatchTotal.inc({ operation: claimed.authorization.operation, outcome: 'timeout' })
    teamReceiptLatencySeconds.observe({ operation: claimed.authorization.operation, status: 'timeout' }, this.timeoutMs / 1_000)
    if (!reservationId) return
    await markQuotaReservationUncertain(this.pool, {
      reservationId,
      userId: claimed.authorization.owner_user_id,
      daemonId: claimed.authorization.daemon_id,
      requestId: claimed.providerRequestId,
      operation,
      sessionId: claimed.nativeSessionId,
    }, 'grant_timeout').catch(() => {})
  }

  async reconcileExternalTerminal(daemonId:string,ownerUserId:number,callId:string,remoteTaskId:string,state:'succeeded'|'failed'|'cancelled'):Promise<void> {
    const projected=await this.repository.reconcileExternalTerminal(daemonId,ownerUserId,callId,remoteTaskId,state)
    if(projected){this.clearReceiptTimer(callId);this.notifier.event?.(projected.event.team_session_id,projected.participantUserIds,projected.event)}
  }

  async handleDaemonEvent(daemonId: string, ownerUserId: number, message: Record<string, unknown>, daemonGeneration?: number, materializedEventId?: number | null): Promise<void> {
    const projected = await this.repository.projectDaemonEvent(daemonId, ownerUserId, message, daemonGeneration, materializedEventId)
    if (projected) {
      if (projected.event.call_id && message.type !== 'tool_call' && message.type !== 'agent_reasoning') this.clearReceiptTimer(projected.event.call_id)
      this.notifier.event?.(projected.event.team_session_id, projected.participantUserIds, projected.event)
      return
    }
    const authorization = message.collaboration as DispatchAuthorization | undefined
    if (!authorization || authorization.protocol_version !== 1 || authorization.daemon_id !== daemonId
      || authorization.owner_user_id !== ownerUserId || typeof authorization.call_id !== 'string') return
    const accounting = await this.repository.callAccounting(authorization.call_id)
    if (!dispatchAuthorizationMatches(accounting, authorization, daemonId, ownerUserId)) return

    const nativeSessionId = typeof message.session_id === 'string' ? message.session_id : ''
    if (message.type === 'session_created' && nativeSessionId && authorization.operation === 'create') {
      if (!await this.repository.bindNativeSession(authorization.call_id, daemonId, ownerUserId, nativeSessionId, authorization.previous_native_session_id)) return
      await this.settleCreatedSession(accounting, nativeSessionId)
      return
    }
    if (message.type === 'collaboration_config_receipt') {
      if (message.applied_config && typeof message.config_hash === 'string' && Number.isSafeInteger(message.config_revision)) {
        await this.repository.recordConfigReceipt(authorization.call_id,daemonId,ownerUserId,message.applied_config,Number(message.config_revision),message.config_hash)
      }
      return
    }
    if (message.type === 'collaboration_context_receipt') {
      const teamContext = message.team_context as Record<string, unknown> | undefined
      if (!teamContext) return
      const recorded = await this.contextDelivery.recordReceipt({
        callId: authorization.call_id, daemonId, ownerUserId,
        contextVersion: Number(teamContext.context_version), contentHash: String(teamContext.content_hash ?? ''),
        payloadHash: String(teamContext.payload_hash ?? ''), accepted: message.status === 'accepted',
        uncertain: message.status === 'uncertain',
        outcome: typeof message.reason === 'string' ? message.reason : null,
      })
      if (!recorded || message.status !== 'accepted') {
        teamContextInjectionFailuresTotal.inc({ stage: !recorded ? 'receipt_mismatch' : 'receipt_rejected' })
      }
      return
    }
    if (message.type !== 'collaboration_dispatch_receipt') return
    const status = message.status === 'accepted' ? 'accepted' : message.status === 'uncertain' ? 'uncertain' : 'rejected'
    const reason = typeof message.reason === 'string' ? message.reason : null
    if (message.code_workspace_receipt !== undefined) {
      const workspace = message.code_workspace_receipt as Record<string, unknown> | null
      if (!workspace || !accounting?.code_workspace || authorization.operation !== 'create'
          || authorization.team_session_id !== accounting.team_session_id || authorization.delivery?.task_id !== accounting.task_id
          || workspace.attempt_id !== authorization.delivery?.attempt_id || workspace.lease_generation !== String(accounting.code_workspace.lease_generation)
          || (status === 'accepted' && !nativeSessionId)) return
    }
    if (accounting?.state === status) teamDuplicateSuppressedTotal.inc({ source: 'receipt_replay' })
    if (nativeSessionId && authorization.operation === 'create') {
      if (!await this.repository.bindNativeSession(authorization.call_id, daemonId, ownerUserId, nativeSessionId, authorization.previous_native_session_id)) return
    }
    const recorded = message.code_workspace_receipt === undefined
      ? await this.repository.recordReceipt(authorization.call_id, daemonId, ownerUserId, status, reason)
      : await this.repository.recordReceipt(authorization.call_id, daemonId, ownerUserId, status, reason, message.code_workspace_receipt)
    if (!recorded) {
      teamDuplicateSuppressedTotal.inc({ source: 'receipt' })
      return
    }
    this.clearReceiptTimer(authorization.call_id)
    if (reason === 'duplicate_request') {
      teamDuplicateSuppressedTotal.inc({ source: 'daemon' })
      teamUncertainTotal.inc({ reason: 'duplicate_request' })
    }
    const dispatchedAt = accounting?.dispatched_at ? new Date(accounting.dispatched_at).getTime() : Number.NaN
    if (Number.isFinite(dispatchedAt)) {
      teamReceiptLatencySeconds.observe({ operation: authorization.operation, status }, Math.max(0, (Date.now() - dispatchedAt) / 1_000))
    }
    teamDispatchTotal.inc({ operation: authorization.operation, outcome: status })
    if (status === 'accepted' && authorization.operation === 'message' && nativeSessionId) {
      await this.settleAcceptedMessage(accounting, nativeSessionId)
    }
  }

  private clearReceiptTimer(callId: string): void {
    const timer = this.receiptTimers.get(callId)
    if (timer) clearTimeout(timer)
    this.receiptTimers.delete(callId)
  }

  private async settleCreatedSession(accounting: any, nativeSessionId: string): Promise<void> {
    if (!accounting.quota_reservation_id) return
    for (let attempt = 0; attempt < 10; attempt++) {
      const result = await settleQuotaReservation(this.pool, {
        reservationId: String(accounting.quota_reservation_id), userId: Number(accounting.owner_user_id),
        daemonId: accounting.daemon_id, requestId: accounting.provider_request_id,
        operation: 'create', sessionId: nativeSessionId,
      }, 'session_created')
      if (result.matched) return
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)))
    }
    await this.repository.stop(accounting.call_id, 'uncertain', 'create_accounting_pending')
    teamUncertainTotal.inc({ reason: 'accounting_pending' })
  }

  private async settleAcceptedMessage(accounting: any, nativeSessionId: string): Promise<void> {
    if (!accounting.quota_reservation_id) return
    const admission = await recoverContinueAdmission(this.pool, {
      userId: Number(accounting.owner_user_id), daemonId: accounting.daemon_id,
      sessionId: nativeSessionId, requestId: accounting.provider_request_id,
    }, accounting.call_id, 'accepted')
    if (admission) {
      await claimContinueAdmissionOutcome(this.pool, admission, 'accepted')
      await completeContinueAdmission(this.pool, admission, 'accepted')
      return
    }
    await settleQuotaReservation(this.pool, {
      reservationId: String(accounting.quota_reservation_id), userId: Number(accounting.owner_user_id),
      daemonId: accounting.daemon_id, requestId: accounting.provider_request_id,
      operation: 'resume', sessionId: nativeSessionId,
    }, 'session_active')
  }

  async handleDaemonDisconnected(daemonId: string): Promise<void> {
    await Promise.all([
      this.repository.markDaemonUncertain(daemonId),
      this.contextDelivery.markDaemonUncertain(daemonId),
    ])
    teamUncertainTotal.inc({ reason: 'daemon_disconnected' })
  }
}

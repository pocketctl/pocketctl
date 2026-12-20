import { TeamRepositoryError } from './repository.js'
import { coordinatorPrompt, parseTeamRunDecision, TeamRunDecisionError } from './run-decision.js'
import { TeamRunRepository, TeamRunAuthorityError, TeamRunBudgetError, TeamRunSessionStateError, type TeamRunMutation } from './run-repository.js'
import type { TeamEvent, TeamRun } from './types.js'
import { teamBudgetStopsTotal, teamUncertainTotal } from '../metrics.js'

interface TeamRunWorkerRepository {
  claimNext(workerId: string, leaseMs: number): ReturnType<TeamRunRepository['claimNext']>
  loadWork(runId: string, leaseToken: number): ReturnType<TeamRunRepository['loadWork']>
  settleRound?: TeamRunRepository['settleRound']
  scheduleCall(input: Parameters<TeamRunRepository['scheduleCall']>[0]): ReturnType<TeamRunRepository['scheduleCall']>
  transition(input: Parameters<TeamRunRepository['transition']>[0]): ReturnType<TeamRunRepository['transition']>
  cancelPending(runId: string, leaseToken: number): Promise<number>
  defer(runId: string, leaseToken: number, delayMs: number): Promise<void>
}

interface TeamRunWorkerOptions {
  externalEnabledForTeam?: (teamId: string) => boolean
  repository: TeamRunWorkerRepository
  workerId: string
  leaseMs?: number
  pollIntervalMs?: number
  onEvent?: (sessionId: string, participantUserIds: number[], event: TeamEvent) => void
  onCall?: (callId: string) => void
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export class TeamRunWorker {
  private readonly leaseMs: number
  private readonly pollIntervalMs: number
  private readonly setTimer: NonNullable<TeamRunWorkerOptions['setTimer']>
  private readonly clearTimer: NonNullable<TeamRunWorkerOptions['clearTimer']>
  private timer?: ReturnType<typeof setTimeout>
  private activeRun?: Promise<boolean>
  private stopped = true

  constructor(private readonly options: TeamRunWorkerOptions) {
    this.leaseMs = Math.max(1_000, options.leaseMs ?? 15_000)
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 500)
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? (timer => clearTimeout(timer))
  }

  private publish(mutation: TeamRunMutation): void {
    this.options.onEvent?.(mutation.run.team_session_id, mutation.participantUserIds, mutation.event)
  }

  private async transition(input: Parameters<TeamRunWorkerRepository['transition']>[0]): Promise<void> {
    try {
      this.publish(await this.options.repository.transition(input))
    } catch (error) {
      if (!await this.handleContinuationError(input, error)) throw error
    }
  }

  private async handleContinuationError(input: { runId: string; leaseToken: number; processedCallStep?: number }, error: unknown): Promise<boolean> {
    if (!(error instanceof TeamRunSessionStateError) && !(error instanceof TeamRunAuthorityError)) return false
    if (error instanceof TeamRunSessionStateError && error.sessionState === 'paused') {
      // Preserve the accepted decision until the shared Session resumes.
      await this.options.repository.defer(input.runId, input.leaseToken, this.pollIntervalMs)
    } else {
      const lostAuthority = error instanceof TeamRunAuthorityError
      this.publish(await this.options.repository.transition({
        ...input, state: 'cancelled', terminalReason: lostAuthority ? 'initiator_unavailable' : 'session_ended',
        content: lostAuthority ? 'Run stopped because its initiator no longer has access to the shared session.'
          : 'Run stopped because its shared session ended.',
      }))
    }
    return true
  }

  private observeBudgetStop(runId: string, dimension: 'calls' | 'concurrency' | 'duration' | 'rounds'): void {
    teamBudgetStopsTotal.inc({ dimension })
    console.info('[team-observability] run budget stopped', { runId, reason: 'budget_exhausted', dimension })
  }

  private async schedule(input: Parameters<TeamRunWorkerRepository['scheduleCall']>[0]): Promise<void> {
    let scheduled: Awaited<ReturnType<TeamRunWorkerRepository['scheduleCall']>>
    try {
      scheduled = await this.options.repository.scheduleCall(input)
    } catch (error) {
      if (await this.handleContinuationError(input, error)) return
      if(error instanceof TeamRepositoryError&&error.code==='team_feature_disabled'){await this.transition({...input,state:'blocked',terminalReason:'feature_disabled',content:'Run paused because discussion scheduling is disabled.'});return}
      if (error instanceof TeamRepositoryError && error.code === 'agent_unavailable') {
        await this.transition({ ...input, state: 'blocked', terminalReason: 'agent_unavailable', content: 'Run blocked because its target Agent is unavailable.' })
        return
      }
      if (!(error instanceof TeamRunBudgetError)) throw error
      this.observeBudgetStop(input.runId, error.dimension)
      await this.transition({
        runId: input.runId, leaseToken: input.leaseToken, state: 'failed', terminalReason: 'budget_exhausted',
        processedCallStep: input.processedCallStep, content: `Run stopped because its frozen ${error.dimension} budget was exhausted.`,
      })
      return
    }
    this.options.onEvent?.(scheduled.teamSessionId, scheduled.participantUserIds, scheduled.event)
    this.options.onCall?.(scheduled.callId)
  }

  async runOnce(): Promise<boolean> {
    if (this.activeRun) return this.activeRun
    const running = this.processOne()
    this.activeRun = running
    try { return await running } finally { if (this.activeRun === running) this.activeRun = undefined }
  }

  private async processOne(): Promise<boolean> {
    const lease = await this.options.repository.claimNext(this.options.workerId, this.leaseMs)
    if (!lease) return false
    const snapshot = await this.options.repository.loadWork(lease.run.id, lease.leaseToken)
    if (!snapshot) return true
    const { run, latestCall } = snapshot
    const transitionBase = { runId: run.id, leaseToken: lease.leaseToken }

    // Lost access stops running and dormant Runs after accepted calls drain.
    if (run.stop_requested || snapshot.continuationBlockReason) {
      await this.options.repository.cancelPending(run.id, lease.leaseToken)
      if (latestCall && ['dispatched', 'accepted'].includes(latestCall.state)) {
        await this.options.repository.defer(run.id, lease.leaseToken, this.pollIntervalMs)
      } else if (latestCall?.state === 'uncertain') {
        if (run.state === 'blocked' && run.terminal_reason === 'dispatch_uncertain') {
          await this.options.repository.defer(run.id, lease.leaseToken, this.pollIntervalMs)
        } else {
          await this.transition({ ...transitionBase, state: 'blocked', terminalReason: 'dispatch_uncertain', content: 'Run stop is blocked until an uncertain call is reconciled.' })
        }
      } else {
        await this.transition({ ...transitionBase, state: 'cancelled',
          terminalReason: run.stop_requested ? 'stop_requested' : snapshot.continuationBlockReason,
          content: 'Run cancelled after all accepted calls settled.' })
      }
      return true
    }

    if (new Date(run.deadline_at).getTime() <= Date.now()) {
      this.observeBudgetStop(run.id, 'duration')
      await this.options.repository.cancelPending(run.id, lease.leaseToken)
      if (latestCall && ['dispatched', 'accepted', 'uncertain'].includes(latestCall.state)) {
        await this.transition({ ...transitionBase, state: 'blocked', terminalReason: 'run_deadline_reconcile_required', content: 'Run time budget expired; in-flight or uncertain calls require reconciliation.' })
      } else {
        await this.transition({ ...transitionBase, state: 'failed', terminalReason: 'budget_exhausted', content: 'Run stopped because its wall-time budget was exhausted.' })
      }
      return true
    }

    const coordinator = snapshot.bindings.find(binding => binding.offerId === run.coordinator_offer_id)
    if (!coordinator?.callable) {
      await this.transition({ ...transitionBase, state: 'blocked', terminalReason: 'coordinator_unavailable', content: 'Run is blocked because its coordinator Agent is unavailable.' })
      return true
    }
    if(run.strategy==='peer_review_v1'){
      const ids=run.participant_offer_ids??[]
      const step=latestCall?.runStep??0
      if(latestCall && ['pending','dispatched','accepted'].includes(latestCall.state)){
        await this.options.repository.defer(run.id,lease.leaseToken,this.pollIntervalMs)
      }else if(latestCall && (latestCall.state!=='completed'||!latestCall.response?.trim())){
        await this.transition({...transitionBase,state:'blocked',terminalReason:latestCall.state==='uncertain'?'dispatch_uncertain':'missing_response',content:'本轮回答不完整，讨论已暂停。'})
      }else if(step===5){
        await this.transition({...transitionBase,state:'completed',processedCallStep:step,terminalReason:'coordinator_completed',content:'讨论已完成。',
          structuredResult:{conclusion:latestCall!.response!.slice(0,4000),todo:[],disagreements:[],reason:'coordinator_completed'}})
      }else if(ids.length!==2 || ids.some(id=>!snapshot.bindings.some(b=>b.offerId===id&&b.callable))){
        await this.transition({...transitionBase,state:'blocked',terminalReason:'agent_unavailable',content:'参与角色不可用。'})
      }else{
        const phase=step<2?'独立回答':step<4?'交叉互评':'讨论汇总'
        await this.schedule({...transitionBase,offerId:step===4?run.coordinator_offer_id:ids[step%2],
          processedCallStep:step,role:step===4?'coordinator':'worker',content:`${phase} · ${step+1}/5 · ${run.topic}`})
      }
      return true
    }
    const workerOfferIds = snapshot.bindings.filter(binding => binding.callable && binding.offerId !== run.coordinator_offer_id).map(binding => binding.offerId)

    if (!latestCall || latestCall.runStep <= run.processed_call_step) {
      await this.scheduleCoordinator(run, lease.leaseToken, workerOfferIds, latestCall?.runStep ?? 0, latestCall?.runRole==='worker' ? latestCall.response??undefined : snapshot.latestMemberInput ?? undefined)
      return true
    }
    if (['pending', 'dispatched', 'accepted'].includes(latestCall.state)) {
      await this.options.repository.defer(run.id, lease.leaseToken, this.pollIntervalMs)
      return true
    }
    if (latestCall.state === 'uncertain') {
      teamUncertainTotal.inc({ reason: 'run_dispatch' })
      await this.transition({ ...transitionBase, state: 'blocked', terminalReason: 'dispatch_uncertain', processedCallStep: latestCall.runStep, content: 'Run is blocked because a call outcome is uncertain and will not be retried automatically.' })
      return true
    }
    if (latestCall.runRole === 'worker') {
      if(run.mode && this.options.repository.settleRound) {
        Object.assign(run,await this.options.repository.settleRound(run.id,lease.leaseToken,latestCall.runStep))
        if((run.no_progress_count??0)>=2 && (run.max_rounds==null || (run.rounds_used??0)<run.max_rounds)){await this.transition({...transitionBase,state:'blocked',terminalReason:'no_progress',processedCallStep:latestCall.runStep,content:'Run blocked after two settled rounds without new structured evidence or conclusions.'});return true}
      }
      const observation = latestCall.state === 'completed'
        ? `Agent ${latestCall.offerId} completed:\n${latestCall.response ?? '(no public response)'}`
        : `Agent ${latestCall.offerId} ended in state ${latestCall.state}: ${latestCall.outcome ?? 'no outcome'}`
      await this.scheduleCoordinator(run, lease.leaseToken, workerOfferIds, latestCall.runStep, observation)
      return true
    }
    if (latestCall.state !== 'completed') {
      await this.transition({ ...transitionBase, state: 'blocked', terminalReason: 'coordinator_unavailable', processedCallStep: latestCall.runStep, content: `Coordinator call ended in state ${latestCall.state}; the coordinator was not replaced.` })
      return true
    }
    try {
      const decision = parseTeamRunDecision(latestCall.response ?? '', {
        contextVersion: run.context_version,
        allowedOfferIds: new Set(workerOfferIds),
      })
      if (decision.action === 'call_agent') {
        await this.schedule({
          runId: run.id, leaseToken: lease.leaseToken, offerId: decision.target_offer_id, role: 'worker',
          content: decision.instruction, processedCallStep: latestCall.runStep,
        })
      } else if (decision.action === 'request_input') {
        await this.transition({
          ...transitionBase, state: 'waiting_input', waitingQuestion: decision.question,
          processedCallStep: latestCall.runStep, content: `Coordinator requested participant input: ${decision.question}`,
        })
      } else {
        await this.transition({
          ...transitionBase, state: 'completed', terminalReason: 'coordinator_completed',
          processedCallStep: latestCall.runStep, content: decision.summary,
          ...(decision.result ? {structuredResult:decision.result} : {}),
        })
      }
    } catch (error) {
      if (!(error instanceof TeamRunDecisionError)) throw error
      await this.transition({
        ...transitionBase, state: 'blocked', terminalReason: 'invalid_coordinator_decision',
        processedCallStep: latestCall.runStep, content: `Run blocked: ${error.message}.`,
      })
    }
    return true
  }

  private async scheduleCoordinator(run: TeamRun, leaseToken: number, allowedOfferIds: string[], processedCallStep: number, observation?: string): Promise<void> {
    if(run.mode && run.max_rounds!=null && (run.rounds_used??0)>=run.max_rounds){await this.transition({runId:run.id,leaseToken,state:'failed',terminalReason:'rounds_exhausted',processedCallStep,content:'Run stopped at its frozen round limit.'});return}
    if (run.calls_used >= run.budget.max_calls) {
      this.observeBudgetStop(run.id, 'calls')
      await this.transition({
        runId: run.id, leaseToken, state: 'failed', terminalReason: 'budget_exhausted',
        processedCallStep, content: 'Run stopped because its call budget was exhausted.',
      })
      return
    }
    if(run.mode && (run.no_progress_count??0)>=2){await this.transition({runId:run.id,leaseToken,state:'blocked',terminalReason:'no_progress',processedCallStep,content:'Run blocked after two settled rounds without new structured evidence or conclusions.'});return}
    await this.schedule({
      runId: run.id, leaseToken, offerId: run.coordinator_offer_id, role: 'coordinator', processedCallStep,
      content: coordinatorPrompt({
        contextVersion: run.context_version, allowedOfferIds,
        mode:run.mode??undefined, roundsRemaining:run.max_rounds==null?undefined:Math.max(0,run.max_rounds-(run.rounds_used??0)),
        callsRemaining: Math.max(0, run.budget.max_calls - run.calls_used - 1), observation,
      }),
    })
  }

  private scheduleLoop(delayMs: number): void {
    if (this.stopped || this.timer) return
    this.timer = this.setTimer(() => {
      this.timer = undefined
      void this.runOnce().catch(error => console.error('[team-run-worker] iteration failed', { error })).finally(() => this.scheduleLoop(this.pollIntervalMs))
    }, delayMs)
    this.timer.unref?.()
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.scheduleLoop(0)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) { this.clearTimer(this.timer); this.timer = undefined }
    await this.activeRun
  }
}

export function createTeamRunWorker(pool: ConstructorParameters<typeof TeamRunRepository>[0], options: Omit<TeamRunWorkerOptions, 'repository'>): TeamRunWorker {
  return new TeamRunWorker({ ...options, repository: new TeamRunRepository(pool, options.externalEnabledForTeam) })
}

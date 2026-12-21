import type pg from 'pg'

import { TeamRunRepository, type TeamRunMutation } from './run-repository.js'
import { TeamRepositoryError } from './repository.js'
import type { TeamEvent, TeamRun, TeamRunBudget } from './types.js'

export const DEFAULT_TEAM_RUN_BUDGET: TeamRunBudget = {
  max_calls: 12,
  max_concurrent_calls: 2,
  max_duration_seconds: 1_800,
}

interface RunNotifier {
  event?(sessionId: string, participantUserIds: number[], event: TeamEvent): void
}

function positiveInteger(value: number, maximum: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TeamRepositoryError('budget_exhausted', `${field} must be an integer between 1 and ${maximum}`)
  }
  return value
}

export function normalizeTeamRunBudget(value?: Partial<TeamRunBudget>): TeamRunBudget {
  const budget = { ...DEFAULT_TEAM_RUN_BUDGET, ...value }
  const normalized = {
    max_calls: positiveInteger(budget.max_calls, 100, 'max_calls'),
    max_concurrent_calls: positiveInteger(budget.max_concurrent_calls, 8, 'max_concurrent_calls'),
    max_duration_seconds: positiveInteger(budget.max_duration_seconds, 86_400, 'max_duration_seconds'),
  }
  if (normalized.max_concurrent_calls > normalized.max_calls) {
    throw new TeamRepositoryError('budget_exhausted', 'max_concurrent_calls cannot exceed max_calls')
  }
  return normalized
}

export class TeamRunService {
  private readonly repository: TeamRunRepository

  constructor(pool: pg.Pool, private readonly notifier: RunNotifier = {}, externalEnabledForTeam?: (teamId: string) => boolean) {
    this.repository = new TeamRunRepository(pool, externalEnabledForTeam)
  }

  private publish(mutation: TeamRunMutation): TeamRun {
    // Cached receipts preserve the original response, including its old audience.
    // Only a freshly committed mutation can publish a new live event.
    if (!mutation.replayed) {
      this.notifier.event?.(mutation.run.team_session_id, mutation.participantUserIds, mutation.event)
    }
    return mutation.run
  }

  async create(input: {
    sessionId: string
    actorUserId: number
    coordinatorOfferId: string
    contextVersion: number
    mode?: import('./types.js').TeamRunMode
    strategy?:'peer_review_v1'
    topic?:string
    participantOfferIds?:string[]
    maxRounds?:number
    budget?: Partial<TeamRunBudget>
    requestId: string
  }): Promise<TeamRun> {
    if(input.strategy){
      if(input.strategy!=='peer_review_v1'||input.mode!=='discussion'||input.participantOfferIds?.length!==2||!input.topic?.trim()||input.topic.length>1200)
        throw new TeamRepositoryError('invalid_request','Choose two participants and a topic')
      input={...input,budget:{max_calls:5,max_duration_seconds:900,max_concurrent_calls:1},maxRounds:3}
    }
    if(input.mode && (input.budget?.max_concurrent_calls??2)>2)throw new TeamRepositoryError('budget_exhausted','v2 concurrency cannot exceed 2')
    return this.publish(await this.repository.create({
      sessionId: input.sessionId,
      actorUserId: input.actorUserId,
      coordinatorOfferId: input.coordinatorOfferId,
      contextVersion: input.contextVersion,
      ...(input.strategy?{strategy:input.strategy,topic:input.topic}:{}),
      mode:input.mode,participantOfferIds:input.participantOfferIds,maxRounds:input.maxRounds,
      budget: normalizeTeamRunBudget(input.mode ? {max_calls:20,...input.budget} : input.budget),
      requestId: input.requestId,
    }))
  }

  list(sessionId: string, actorUserId: number): Promise<TeamRun[]> {
    return this.repository.list(sessionId, actorUserId)
  }

  get(runId: string, actorUserId: number): Promise<TeamRun> {
    return this.repository.get(runId, actorUserId)
  }

  async control(input: {
    runId: string
    actorUserId: number
    action: 'pause' | 'resume' | 'cancel'
    expectedRevision: number
    requestId: string
  }): Promise<TeamRun> {
    return this.publish(await this.repository.control(input))
  }

  async supplement(input: {
    runId: string
    actorUserId: number
    content: string
    expectedRevision: number
    requestId: string
  }): Promise<TeamRun> {
    return this.publish(await this.repository.supplement(input))
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { compareProgress, initialProgress, legacyProgress } from './run-progress.js'
import { workerProgressPrompt } from './run-decision.js'
import { teamProgressDifferencesTotal } from '../metrics.js'
import type pg from 'pg'
import { TeamAgentConfigService, readOnlyQuestionsEnabled } from './agent-config-service.js'

import { requireTeamAccess, teamAccountsEnabled } from './access.js'
import { candidateForProvider, type DaemonAgentEvidence } from './agent-offers.js'
import { teamEventView } from './event-repository.js'
import { TeamRepositoryError } from './repository.js'
import type { TeamEvent, TeamRun, TeamRunBudget, TeamRunState, TeamSessionState } from './types.js'

export class TeamRunSessionStateError extends TeamRepositoryError {
  constructor(readonly sessionState: Exclude<TeamSessionState, 'active'>) {
    super('invalid_state', 'shared session is not active')
  }
}

export class TeamRunAuthorityError extends TeamRepositoryError {
  constructor() {
    super('team_not_found', 'run initiator no longer has access to the shared session')
  }
}

export class TeamRunBudgetError extends TeamRepositoryError {
  constructor(readonly dimension: 'calls' | 'duration' | 'concurrency' | 'rounds') {
    super('budget_exhausted', `run ${dimension} budget exhausted`)
  }
}

export interface TeamRunMutation {
  run: TeamRun
  event: TeamEvent
  participantUserIds: number[]
  // Runtime-only receipt metadata. Historical receipts have no such field.
  replayed?: true
}

export interface TeamRunLease {
  run: TeamRun
  leaseToken: number
}

export interface TeamRunBinding {
  bindingId: string
  offerId: string
  callable: boolean
}

export interface TeamRunCallSnapshot {
  callId: string
  runStep: number
  runRole: 'coordinator' | 'worker'
  offerId: string
  state: string
  outcome: string | null
  response: string | null
}

export interface TeamRunWorkSnapshot {
  run: TeamRun
  bindings: TeamRunBinding[]
  latestCall: TeamRunCallSnapshot | null
  latestMemberInput: string | null
  hasSupplement?: boolean
  continuationBlockReason?: 'session_ended' | 'initiator_unavailable' | null
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function budget(value: unknown): TeamRunBudget {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    max_calls: Number(raw.max_calls),
    max_concurrent_calls: Number(raw.max_concurrent_calls),
    max_duration_seconds: Number(raw.max_duration_seconds),
  }
}

export function teamRunView(row: any): TeamRun {
  return {
    ...(row.strategy?{strategy:row.strategy,topic:row.topic}:{}),
    mode:row.mode??null,participant_offer_ids:row.participant_offer_ids??null,max_rounds:row.max_rounds==null?null:Number(row.max_rounds),
    rounds_used:Number(row.rounds_used??0),no_progress_count:Number(row.no_progress_count??0),structured_result:row.structured_result??null,
    id: row.run_id,
    team_session_id: row.team_session_id,
    initiator_user_id: Number(row.initiator_user_id),
    coordinator_offer_id: row.coordinator_offer_id,
    context_version: Number(row.context_version),
    state: row.state,
    stop_requested: row.stop_requested === true,
    budget: budget(row.budget),
    calls_used: Number(row.calls_used),
    next_step: Number(row.next_step),
    processed_call_step: Number(row.processed_call_step),
    revision: Number(row.revision),
    waiting_question: row.waiting_question ?? null,
    terminal_reason: row.terminal_reason ?? null,
    started_at: iso(row.started_at),
    deadline_at: iso(row.deadline_at)!,
    finished_at: iso(row.finished_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  }
}

function canonicalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class TeamRunRepository {
  constructor(private readonly pool: pg.Pool, private readonly externalEnabledForTeam: (teamId: string) => boolean = () => false) {}

  // Run requests are deduplicated solely by collaboration_team_idempotency,
  // scoped by operation and Session/Run ID. Their events must not consume the
  // direct-message request namespace or expand the client's 128-character ID.

  private async transaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await run(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { /* Preserve the domain error. */ }
      throw error
    } finally { client.release() }
  }

  private async authorizedSession(client: pg.PoolClient, sessionId: string, actorUserId: number): Promise<any> {
    await requireTeamAccess(client, actorUserId, true)
    // Keep lifecycle and authorization stable until the mutation/receipt commits.
    const result = await client.query(
      `SELECT session.*, member.role AS actor_team_role FROM collaboration_sessions session
       JOIN collaboration_teams team ON team.team_id = session.team_id AND team.state = 'active'
       JOIN collaboration_team_memberships member ON member.team_id = session.team_id
         AND member.user_id = $2 AND member.state = 'active'
       JOIN collaboration_session_participants participant ON participant.team_session_id = session.team_session_id
         AND participant.user_id = $2 AND participant.state = 'active'
       WHERE session.team_session_id = $1
       FOR UPDATE OF session FOR SHARE OF team, member, participant`, [sessionId, actorUserId],
    )
    if (!result.rows[0]) throw new TeamRepositoryError('team_not_found', 'shared session not found')
    if (result.rows[0].actor_team_role === 'viewer') throw new TeamRepositoryError('team_access_denied', 'read-only team member')
    return result.rows[0]
  }

  private async authorizedRun(client: pg.PoolClient, runId: string, actorUserId: number): Promise<{ run: any; session: any }> {
    // Workers lock the Run before appending to the Session; use the same order.
    const run = (await client.query(`SELECT * FROM collaboration_runs WHERE run_id = $1 FOR UPDATE`, [runId])).rows[0]
    if (!run) throw new TeamRepositoryError('team_not_found', 'collaboration run not found')
    const session = await this.authorizedSession(client, run.team_session_id, actorUserId)
    return { run, session }
  }

  private async continuationSession(client: pg.PoolClient, run: any): Promise<any> {
    try {
      const session = await this.authorizedSession(client, run.team_session_id, Number(run.initiator_user_id))
      if (session.state !== 'active') throw new TeamRunSessionStateError(session.state)
      return session
    } catch (error) {
      if (error instanceof TeamRepositoryError && ['team_not_found', 'team_access_denied'].includes(error.code)) throw new TeamRunAuthorityError()
      throw error
    }
  }

  private async participants(db: Pick<pg.Pool, 'query'>, sessionId: string): Promise<number[]> {
    const result = await db.query<{ user_id: number }>(
      `SELECT user_id FROM collaboration_session_participants WHERE team_session_id = $1 AND state = 'active'`, [sessionId],
    )
    return result.rows.map(row => Number(row.user_id))
  }

  private async appendEvent(client: pg.PoolClient, input: {
    sessionId: string
    contextVersion: number
    content: string
    authorUserId?: number
  }): Promise<TeamEvent> {
    const sequence = await client.query<{ latest_event_seq: string }>(
      `UPDATE collaboration_sessions SET latest_event_seq = latest_event_seq + 1, updated_at = NOW()
       WHERE team_session_id = $1 RETURNING latest_event_seq`, [input.sessionId],
    )
    const inserted = await client.query(
      `INSERT INTO collaboration_events
        (event_id, team_session_id, event_seq, kind, author_user_id, context_version, content)
       VALUES ($1, $2, $3, 'run', $4, $5, $6) RETURNING *`,
      [`cev_${randomUUID()}`, input.sessionId, Number(sequence.rows[0].latest_event_seq), input.authorUserId ?? null,
        input.contextVersion, input.content],
    )
    return teamEventView(inserted.rows[0])
  }

  private callable(row: any, teamId: string): boolean {
    if (row.binding_state !== 'active' || row.offer_state !== 'active' || row.membership_state !== 'active' || row.owner_team_enabled !== true) return false
    return candidateForProvider({
      daemon_id: row.daemon_id, hostname: row.hostname, status: row.daemon_status,
      agents: row.agents, collaboration_capabilities: row.collaboration_capabilities,
      team_id: row.occupied_team_id,
    } satisfies DaemonAgentEvidence, row.provider, teamId, this.externalEnabledForTeam(teamId)).managed_callable
  }

  async create(input: {
    sessionId: string
    actorUserId: number
    coordinatorOfferId: string
    contextVersion: number
    mode?:import('./types.js').TeamRunMode
    strategy?:'peer_review_v1'
    topic?:string
    participantOfferIds?:string[]
    maxRounds?:number
    budget: TeamRunBudget
    requestId: string
  }): Promise<TeamRunMutation> {
    return this.transaction(async client => {
      const operation = `team.run.create:${input.sessionId}`
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${input.actorUserId}:${operation}:${input.requestId}`])
      const requestHash = canonicalHash({ ...(input.strategy?{strategy:input.strategy,topic:input.topic,order:input.participantOfferIds}:{}),coordinator_offer_id: input.coordinatorOfferId, context_version: input.contextVersion, budget: input.budget,...(input.mode?{mode:input.mode,participants:[...(input.participantOfferIds??[])].sort(),max_rounds:input.maxRounds??3}:{}) })
      const session = await this.authorizedSession(client, input.sessionId, input.actorUserId)
      if (Number(session.creator_user_id) !== input.actorUserId) throw new TeamRepositoryError('creator_required', 'shared session creator authority required')
      const prior = await client.query<{ request_hash: string; response: TeamRunMutation }>(
        `SELECT request_hash, response FROM collaboration_team_idempotency WHERE user_id = $1 AND operation = $2 AND request_id = $3`,
        [input.actorUserId, operation, input.requestId],
      )
      if (prior.rows[0]) {
        if (prior.rows[0].request_hash !== requestHash) throw new TeamRepositoryError('idempotency_conflict', 'request_id was reused with different run content')
        return { ...prior.rows[0].response, replayed: true }
      }
      if (session.state !== 'active') throw new TeamRepositoryError('invalid_state', 'shared session is not active')
      if (Number(session.current_context_version) !== input.contextVersion) {
        throw new TeamRepositoryError('context_revision_conflict', 'context changed before run creation', Number(session.current_context_version))
      }
      const coordinator = (await client.query(
        `SELECT binding.state AS binding_state, offer.state AS offer_state, offer.provider, offer.daemon_id,
                member.state AS membership_state, daemon.hostname, daemon.status AS daemon_status, daemon.agents,
                daemon.collaboration_capabilities, occupied.team_id AS occupied_team_id, owner.team_enabled AS owner_team_enabled
         FROM collaboration_session_agent_bindings binding
         JOIN team_agent_offers offer ON offer.offer_id = binding.offer_id
         JOIN users owner ON owner.id = offer.owner_user_id
         JOIN collaboration_team_memberships member ON member.team_id = offer.team_id AND member.user_id = offer.owner_user_id
         JOIN daemons daemon ON daemon.daemon_id = offer.daemon_id AND daemon.user_id = offer.owner_user_id
         LEFT JOIN collaboration_team_daemon_bindings occupied ON occupied.daemon_id = offer.daemon_id
         WHERE binding.team_session_id = $1 AND binding.offer_id = $2`, [input.sessionId, input.coordinatorOfferId],
      )).rows[0]
      if (!coordinator) throw new TeamRepositoryError('team_not_found', 'coordinator Agent binding not found')
      if (!this.callable(coordinator, session.team_id)) throw new TeamRepositoryError('agent_unavailable', 'coordinator Agent is not callable')
      const participantConfigs:Record<string,unknown>={}
      if(input.mode){
        const ids=input.participantOfferIds??[]
        if(input.strategy){
          if(!readOnlyQuestionsEnabled(session.team_id)||process.env.TEAM_PEER_REVIEW==='off'||process.env.TEAM_AGENT_ROLES==='off')throw new TeamRepositoryError('team_feature_disabled','Peer review disabled')
          const roles=await client.query(`SELECT o.offer_id FROM team_agent_offers o
            JOIN collaboration_session_agent_bindings b ON b.offer_id=o.offer_id AND b.team_session_id=$1
            WHERE b.state='active' AND o.state='active' AND o.provider='codex' AND o.role_name IS NOT NULL AND o.offer_id=ANY($2::text[])
            ORDER BY o.offer_id FOR SHARE OF o`,[input.sessionId,ids])
          if(roles.rowCount!==2||ids.length!==2||input.mode!=='discussion'||input.budget.max_calls!==5)
            throw new TeamRepositoryError('invalid_request','Two active Codex bindings required')
        }
        if(!['discussion','review','execute'].includes(input.mode)||ids.length<2||new Set(ids).size!==ids.length||!ids.includes(input.coordinatorOfferId)||!Number.isSafeInteger(input.maxRounds??3)||(input.maxRounds??3)<1||(input.maxRounds??3)>20)throw new TeamRepositoryError('invalid_state','at least two distinct participants and a valid round limit required')
        for(const offer of [...ids].sort()){
          const frozen=await new TeamAgentConfigService(this.pool).freeze(client,input.sessionId,offer,input.actorUserId,input.mode)
          if(!frozen)throw new TeamRepositoryError('capability_not_supported','Run mode requires v2 Agent configuration')
          participantConfigs[offer]=frozen
        }
      }
      const progress = input.mode && !input.strategy && process.env.TEAM_RUN_PROGRESS_V2 === 'on'
        ? initialProgress(input.contextVersion, Number(session.latest_event_seq)) : null
      const runId = `crn_${randomUUID()}`
      const inserted = await client.query(
        `INSERT INTO collaboration_runs
          (run_id, team_session_id, initiator_user_id, coordinator_offer_id, context_version, budget, deadline_at,mode,participant_offer_ids,max_rounds,input_through_event_seq,participant_configs,strategy,topic,progress_snapshot)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW() + ($7 * INTERVAL '1 second'),$8,$9::jsonb,$10,$11,$12::jsonb,$13,$14,$15::jsonb) RETURNING *`,
        [runId, input.sessionId, input.actorUserId, input.coordinatorOfferId, input.contextVersion,
          JSON.stringify(input.budget), input.budget.max_duration_seconds,input.mode??null,input.mode?JSON.stringify(input.participantOfferIds):null,input.mode?(input.maxRounds??3):null,input.mode?Number(session.latest_event_seq):null,input.mode?JSON.stringify(participantConfigs):null,input.strategy??null,input.topic??null,progress],
      ).catch(error => {
        if ((error as { code?: string }).code === '23505') throw new TeamRepositoryError('invalid_state', 'shared session already has an active run')
        throw error
      })
      const event = await this.appendEvent(client, {
        sessionId: input.sessionId, contextVersion: input.contextVersion, authorUserId: input.actorUserId,
        content: input.strategy?`讨论议题 · ${input.topic}`:`Automatic collaboration run ${runId} created with a frozen budget of ${input.budget.max_calls} calls.`,
      })
      const response = { run: teamRunView(inserted.rows[0]), event, participantUserIds: await this.participants(client, input.sessionId) }
      await client.query(
        `INSERT INTO collaboration_team_idempotency (user_id, operation, request_id, request_hash, response)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [input.actorUserId, operation, input.requestId, requestHash, JSON.stringify(response)],
      )
      return response
    })
  }

  async list(sessionId: string, actorUserId: number): Promise<TeamRun[]> {
    const result = await this.pool.query(
      `SELECT run.* FROM collaboration_runs run
       JOIN collaboration_session_participants participant ON participant.team_session_id = run.team_session_id
         AND participant.user_id = $2 AND participant.state = 'active'
       JOIN collaboration_sessions session ON session.team_session_id = run.team_session_id
       JOIN collaboration_team_memberships member ON member.team_id = session.team_id
         AND member.user_id = $2 AND member.state = 'active'
       WHERE run.team_session_id = $1 ORDER BY run.created_at DESC`, [sessionId, actorUserId],
    )
    return result.rows.map(teamRunView)
  }

  async get(runId: string, actorUserId: number): Promise<TeamRun> {
    const result = await this.pool.query(
      `SELECT run.* FROM collaboration_runs run
       JOIN collaboration_sessions session ON session.team_session_id = run.team_session_id
       JOIN collaboration_session_participants participant ON participant.team_session_id = run.team_session_id
         AND participant.user_id = $2 AND participant.state = 'active'
       JOIN collaboration_team_memberships member ON member.team_id = session.team_id
         AND member.user_id = $2 AND member.state = 'active'
       WHERE run.run_id = $1`, [runId, actorUserId],
    )
    if (!result.rows[0]) throw new TeamRepositoryError('team_not_found', 'collaboration run not found')
    return teamRunView(result.rows[0])
  }

  async control(input: { runId: string; actorUserId: number; action: 'pause' | 'resume' | 'cancel'; expectedRevision: number; requestId: string }): Promise<TeamRunMutation> {
    return this.transaction(async client => {
      const operation = `team.run.${input.action}:${input.runId}`
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${input.actorUserId}:${operation}:${input.requestId}`])
      const requestHash = canonicalHash({ expected_revision: input.expectedRevision })
      const { run, session } = await this.authorizedRun(client, input.runId, input.actorUserId)
      if (Number(session.creator_user_id) !== input.actorUserId) throw new TeamRepositoryError('creator_required', 'shared session creator authority required')
      const prior = await client.query<{ request_hash: string; response: TeamRunMutation }>(
        `SELECT request_hash, response FROM collaboration_team_idempotency WHERE user_id = $1 AND operation = $2 AND request_id = $3`,
        [input.actorUserId, operation, input.requestId],
      )
      if (prior.rows[0]) {
        if (prior.rows[0].request_hash !== requestHash) throw new TeamRepositoryError('idempotency_conflict', 'request_id was reused with different run control content')
        return { ...prior.rows[0].response, replayed: true }
      }
      if (['completed', 'failed', 'cancelled'].includes(run.state) && input.action==='cancel') {
        const last=(await client.query(`SELECT * FROM collaboration_events WHERE team_session_id=$1 AND kind='run' ORDER BY event_seq DESC LIMIT 1`,[run.team_session_id])).rows[0]
        const response={run:teamRunView(run),event:teamEventView(last),participantUserIds:await this.participants(client,run.team_session_id),replayed:true}
        await client.query(`INSERT INTO collaboration_team_idempotency(user_id,operation,request_id,request_hash,response) VALUES($1,$2,$3,$4,$5::jsonb)`,[input.actorUserId,operation,input.requestId,requestHash,JSON.stringify(response)])
        return response
      }
      if (Number(run.revision) !== input.expectedRevision) throw new TeamRepositoryError('revision_conflict', 'revision mismatch', Number(run.revision))
      if (['completed', 'failed', 'cancelled'].includes(run.state)) throw new TeamRepositoryError('invalid_state', 'collaboration run is terminal')
      if (run.strategy && run.stop_requested && input.action !== 'cancel') {
        throw new TeamRepositoryError('invalid_state', 'discussion is stopping')
      }
      if (input.action === 'resume') {
        if(run.terminal_reason==='no_progress')throw new TeamRepositoryError('invalid_state','supplement new input before resuming a no-progress Run')
        if (session.state !== 'active') throw new TeamRepositoryError('invalid_state', 'shared session is not active')
        if (!['waiting_input', 'blocked', 'paused'].includes(run.state)) throw new TeamRepositoryError('invalid_state', 'collaboration run cannot resume from its current state')
        const uncertain = await client.query(`SELECT 1 FROM collaboration_calls WHERE run_id = $1 AND state = 'uncertain' LIMIT 1`, [input.runId])
        if (uncertain.rows[0]) throw new TeamRepositoryError('dispatch_uncertain', 'uncertain calls must be reconciled before resume')
      }
      const nextState = input.action === 'pause' ? 'paused' : input.action === 'resume' ? 'running' : run.state
      const stopRequested = input.action === 'cancel' ? true : input.action === 'resume' ? false : run.stop_requested
      const updated = await client.query(
        `UPDATE collaboration_runs SET state = $2::varchar, stop_requested = $3, revision = revision + 1,
           waiting_question = CASE WHEN $2::varchar = 'running' THEN NULL ELSE waiting_question END,
           terminal_reason = CASE WHEN $2::varchar = 'running' THEN NULL ELSE terminal_reason END,
           next_wake_at = NOW(), lease_owner = NULL, lease_token = lease_token + 1,
           lease_expires_at = NULL, updated_at = NOW()
         WHERE run_id = $1 RETURNING *`, [input.runId, nextState, stopRequested],
      )
      const event = await this.appendEvent(client, {
        sessionId: run.team_session_id, contextVersion: Number(run.context_version), authorUserId: input.actorUserId,
        content: input.action === 'cancel' ? 'Run stop requested; accepted calls will be reconciled before cancellation.' : `Run ${input.action} requested.`,
      })
      const response = { run: teamRunView(updated.rows[0]), event, participantUserIds: await this.participants(client, run.team_session_id) }
      await client.query(
        `INSERT INTO collaboration_team_idempotency (user_id, operation, request_id, request_hash, response)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [input.actorUserId, operation, input.requestId, requestHash, JSON.stringify(response)],
      )
      return response
    })
  }

  async supplement(input: { runId: string; actorUserId: number; content: string; expectedRevision: number; requestId: string }): Promise<TeamRunMutation> {
    return this.transaction(async client => {
      const operation = `team.run.input:${input.runId}`
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${input.actorUserId}:${operation}:${input.requestId}`])
      const requestHash = canonicalHash({ content: input.content, expected_revision: input.expectedRevision })
      const { run, session } = await this.authorizedRun(client, input.runId, input.actorUserId)
      const prior = await client.query<{ request_hash: string; response: TeamRunMutation }>(
        `SELECT request_hash, response FROM collaboration_team_idempotency WHERE user_id = $1 AND operation = $2 AND request_id = $3`,
        [input.actorUserId, operation, input.requestId],
      )
      if (prior.rows[0]) {
        if (prior.rows[0].request_hash !== requestHash) throw new TeamRepositoryError('idempotency_conflict', 'request_id was reused with different run input')
        return { ...prior.rows[0].response, replayed: true }
      }
      if (session.state !== 'active') throw new TeamRepositoryError('invalid_state', 'shared session is not active')
      if (run.strategy && Number(run.initiator_user_id)!==input.actorUserId)throw new TeamRepositoryError('creator_required','Initiator required')
      if (!(run.strategy && run.state==='paused' && !run.stop_requested) && run.state !== 'waiting_input' && !(run.state==='blocked'&&run.terminal_reason==='no_progress')) throw new TeamRepositoryError('invalid_state', 'collaboration run is not waiting for input')
      if (Number(run.revision) !== input.expectedRevision) throw new TeamRepositoryError('revision_conflict', 'revision mismatch', Number(run.revision))
      if (!input.content.trim()) throw new TeamRepositoryError('invalid_request', 'Run input cannot be empty')
      if (run.progress_snapshot != null && run.progress_snapshot.version !== 2) throw new TeamRepositoryError('invalid_state', 'unknown Run progress version')
      const sequence = await client.query<{ latest_event_seq: string }>(
        `UPDATE collaboration_sessions SET latest_event_seq = latest_event_seq + 1, updated_at = NOW()
         WHERE team_session_id = $1 RETURNING latest_event_seq`, [run.team_session_id],
      )
      const insertedEvent = await client.query(
        `INSERT INTO collaboration_events
          (event_id, team_session_id, event_seq, kind, author_user_id, target_mode, context_version, content)
         VALUES ($1, $2, $3, 'member_message', $4, 'discussion', $5, $6) RETURNING *`,
        [`cev_${randomUUID()}`, run.team_session_id, Number(sequence.rows[0].latest_event_seq), input.actorUserId,
          Number(run.context_version), input.content],
      )
      if(run.strategy)await client.query("UPDATE collaboration_runs SET topic=left(topic || E'\\n' || $2,2400) WHERE run_id=$1",[input.runId,input.content])
      const updated = await client.query(
        `UPDATE collaboration_runs SET state = 'running', waiting_question = NULL, terminal_reason = NULL,no_progress_count=0,progress_hash=NULL,
           progress_snapshot=$2::jsonb,
           revision = revision + 1, next_wake_at = NOW(), lease_owner = NULL,
           lease_token = lease_token + 1, lease_expires_at = NULL, updated_at = NOW()
         WHERE run_id = $1 RETURNING *`, [input.runId, run.progress_snapshot == null ? null :
             initialProgress(Number(run.context_version), Number(sequence.rows[0].latest_event_seq))],
      )
      await client.query(`UPDATE collaboration_runs SET input_through_event_seq=$2 WHERE run_id=$1 AND mode IS NOT NULL AND strategy IS NULL`,[input.runId,Number(sequence.rows[0].latest_event_seq)])
      const response = { run: teamRunView(updated.rows[0]), event: teamEventView(insertedEvent.rows[0]), participantUserIds: await this.participants(client, run.team_session_id) }
      await client.query(
        `INSERT INTO collaboration_team_idempotency (user_id, operation, request_id, request_hash, response)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [input.actorUserId, operation, input.requestId, requestHash, JSON.stringify(response)],
      )
      return response
    })
  }

  async claimNext(workerId: string, leaseMs: number): Promise<TeamRunLease | null> {
    return this.transaction(async client => {
      const selected = await client.query(
        `SELECT * FROM collaboration_runs run
         WHERE (state IN ('ready', 'running') OR (stop_requested AND state IN ('waiting_input', 'blocked', 'paused'))
           OR (state IN ('waiting_input','blocked','paused') AND deadline_at<=NOW() AND terminal_reason IS DISTINCT FROM 'run_deadline_reconcile_required')
           OR (state IN ('waiting_input', 'blocked', 'paused') AND EXISTS (
             SELECT 1 FROM collaboration_sessions session
             JOIN collaboration_teams team ON team.team_id = session.team_id
             JOIN users initiator ON initiator.id = run.initiator_user_id
             LEFT JOIN collaboration_team_memberships member
               ON member.team_id = session.team_id AND member.user_id = run.initiator_user_id
             LEFT JOIN collaboration_session_participants participant
               ON participant.team_session_id = session.team_session_id AND participant.user_id = run.initiator_user_id
             WHERE session.team_session_id = run.team_session_id
               AND (session.state IN ('ended', 'archived') OR team.state <> 'active'
                 OR NOT initiator.team_enabled OR member.state IS DISTINCT FROM 'active' OR participant.state IS DISTINCT FROM 'active')
           )))
           AND next_wake_at <= NOW()
           AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
         ORDER BY next_wake_at, created_at FOR UPDATE SKIP LOCKED LIMIT 1`,
      )
      if (!selected.rows[0]) return null
      const updated = await client.query(
        `UPDATE collaboration_runs SET lease_owner = $2, lease_token = lease_token + 1,
           lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'), updated_at = NOW()
         WHERE run_id = $1 RETURNING *`, [selected.rows[0].run_id, workerId, leaseMs],
      )
      return { run: teamRunView(updated.rows[0]), leaseToken: Number(updated.rows[0].lease_token) }
    })
  }

  async loadWork(runId: string, leaseToken: number): Promise<TeamRunWorkSnapshot | null> {
    const run = (await this.pool.query(`SELECT * FROM collaboration_runs WHERE run_id = $1 AND lease_token = $2 AND lease_expires_at>NOW()`, [runId, leaseToken])).rows[0]
    if (!run) return null
    const session = (await this.pool.query(
      `SELECT session.team_id, session.state,
         (initiator.team_enabled AND team.state = 'active' AND member.state = 'active' AND participant.state = 'active') AS initiator_authorized
       FROM collaboration_sessions session
       JOIN collaboration_teams team ON team.team_id = session.team_id
       JOIN users initiator ON initiator.id = $2
       LEFT JOIN collaboration_team_memberships member ON member.team_id = session.team_id AND member.user_id = $2
       LEFT JOIN collaboration_session_participants participant ON participant.team_session_id = session.team_session_id AND participant.user_id = $2
       WHERE session.team_session_id = $1`, [run.team_session_id, run.initiator_user_id],
    )).rows[0]
    if (!session) return null
    const bindings = await this.pool.query(
      `SELECT binding.binding_id, binding.offer_id, binding.state AS binding_state,
              offer.state AS offer_state, offer.provider, offer.daemon_id,
              member.state AS membership_state, daemon.hostname, daemon.status AS daemon_status, daemon.agents,
              daemon.collaboration_capabilities, occupied.team_id AS occupied_team_id, owner.team_enabled AS owner_team_enabled
       FROM collaboration_session_agent_bindings binding
       JOIN team_agent_offers offer ON offer.offer_id = binding.offer_id
         JOIN users owner ON owner.id = offer.owner_user_id
       JOIN collaboration_team_memberships member ON member.team_id = offer.team_id AND member.user_id = offer.owner_user_id
       JOIN daemons daemon ON daemon.daemon_id = offer.daemon_id AND daemon.user_id = offer.owner_user_id
       LEFT JOIN collaboration_team_daemon_bindings occupied ON occupied.daemon_id = offer.daemon_id
       WHERE binding.team_session_id = $1`, [run.team_session_id],
    )
    const latest = (await this.pool.query(
      `SELECT call.call_id, call.run_step, call.run_role, call.offer_id, call.state, call.outcome, call.history_through_event_seq,
              response.content AS response
       FROM collaboration_calls call
       LEFT JOIN LATERAL (
         SELECT string_agg(content, '' ORDER BY event_seq) AS content
         FROM collaboration_events WHERE call_id = call.call_id AND kind = 'agent_message'
       ) response ON true
       WHERE call.run_id = $1 ORDER BY call.run_step DESC LIMIT 1`, [runId],
    )).rows[0]
    const latestMember = (await this.pool.query(
      `SELECT event_seq, content FROM collaboration_events WHERE team_session_id = $1 AND kind = 'member_message' AND ($2::bigint IS NULL OR event_seq<=$2)
       ORDER BY event_seq DESC LIMIT 1`, [run.team_session_id,run.input_through_event_seq],
    )).rows[0]
    return {
      run: teamRunView(run),
      bindings: bindings.rows.filter(row=>!run.participant_offer_ids||run.participant_offer_ids.includes(row.offer_id)).map(row => ({ bindingId: row.binding_id, offerId: row.offer_id, callable: this.callable(row, session.team_id) })),
      latestCall: latest ? {
        callId: latest.call_id, runStep: Number(latest.run_step), runRole: latest.run_role,
        offerId: latest.offer_id, state: latest.state, outcome: latest.outcome, response: latest.response,
      } : null,
      latestMemberInput: latestMember?.content ?? null,
      hasSupplement: run.progress_snapshot != null && Number(latestMember?.event_seq) > Number(latest?.history_through_event_seq),
      continuationBlockReason: ['ended', 'archived'].includes(session.state) ? 'session_ended'
        : session.initiator_authorized !== true ? 'initiator_unavailable' : null,
    }
  }

  async scheduleCall(input: {
    runId: string
    leaseToken: number
    offerId: string
    role: 'coordinator' | 'worker'
    content: string
    processedCallStep: number
  }): Promise<{ callId: string; teamSessionId: string; event: TeamEvent; participantUserIds: number[] }> {
    return this.transaction(async client => {
      const run = (await client.query(`SELECT * FROM collaboration_runs WHERE run_id = $1 FOR UPDATE`, [input.runId])).rows[0]
      if (!run || (Number(run.lease_token) !== input.leaseToken || (!run.lease_expires_at || new Date(run.lease_expires_at).getTime()<=Date.now()))) throw new Error('run lease lost')
      if (!['ready', 'running'].includes(run.state) || run.stop_requested) throw new TeamRepositoryError('invalid_state', 'run no longer accepts calls')
      await this.continuationSession(client, run)
      if(run.strategy && process.env.TEAM_PEER_REVIEW==='off')throw new TeamRepositoryError('team_feature_disabled','Peer review disabled')
      if(run.mode && process.env.TEAM_DISCUSSIONS_V2!=='on')throw new TeamRepositoryError('team_feature_disabled','Discussion modes disabled')
      const frozenBudget = budget(run.budget)
      if (Number(run.calls_used) >= frozenBudget.max_calls) throw new TeamRunBudgetError('calls')
      if (new Date(run.deadline_at).getTime() <= Date.now()) throw new TeamRunBudgetError('duration')
      const active = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM collaboration_calls WHERE run_id = $1 AND state IN ('pending','dispatched','accepted','uncertain')`, [input.runId],
      )
      if (Number(active.rows[0].count) >= frozenBudget.max_concurrent_calls) throw new TeamRunBudgetError('concurrency')
      const binding = (await client.query(
        `SELECT binding.binding_id, binding.owner_user_id FROM collaboration_session_agent_bindings binding
         WHERE binding.team_session_id = $1 AND binding.offer_id = $2 AND binding.state = 'active'`,
        [run.team_session_id, input.offerId],
      )).rows[0]
      if (!binding || !await teamAccountsEnabled(client, [Number(binding.owner_user_id)], true)) throw new TeamRepositoryError('agent_unavailable', 'run target Agent binding is unavailable')
      const frozen=await new TeamAgentConfigService(this.pool).freeze(client,run.team_session_id,input.offerId,Number(run.initiator_user_id),run.mode??undefined)
      const original=run.participant_configs?.[input.offerId]
      if(original && (!frozen || original.config_hash!==frozen.config_hash || original.config_revision!==frozen.config_revision))throw new TeamRepositoryError('agent_unavailable','Run configuration changed; start a new Run to use it')
      if(run.participant_offer_ids && !run.participant_offer_ids.includes(input.offerId))throw new TeamRepositoryError('agent_unavailable','Agent is not a Run participant')
      if(input.role==='coordinator' && run.max_rounds!=null && Number(run.rounds_used)>=Number(run.max_rounds))throw new TeamRunBudgetError('rounds')
      if (run.progress_snapshot != null && run.progress_snapshot.version !== 2) throw new TeamRepositoryError('invalid_state', 'unknown Run progress version')
      const step = Number(run.next_step)
      const event = await this.appendEvent(client, {
        sessionId: run.team_session_id, contextVersion: Number(run.context_version),
        content: run.progress_snapshot && input.role === 'worker'
          ? input.content + '\n\n' + workerProgressPrompt : input.content,
      })
      const callId = `ccl_${randomUUID()}`
      await client.query(
        `INSERT INTO collaboration_calls
          (call_id, team_session_id, run_id, run_step, run_role, event_id, offer_id, binding_id,
           context_version, history_through_event_seq, context_snapshot_hash,requested_config,config_revision,config_hash,execution_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           (SELECT content_hash FROM collaboration_context_versions WHERE team_session_id = $2 AND version = $9),$11::jsonb,$12,$13,$14)`,
        [callId, run.team_session_id, input.runId, step, input.role, event.id, input.offerId, binding.binding_id,
          Number(run.context_version), run.input_through_event_seq??event.event_seq,frozen?JSON.stringify(frozen.requested_config):null,frozen?.config_revision??null,frozen?.config_hash??null,run.mode??null],
      )
      await client.query(
        `UPDATE collaboration_runs SET state = 'running', calls_used = calls_used + 1, next_step = next_step + 1,
           rounds_used = CASE WHEN strategy = 'peer_review_v1' THEN (next_step + 1) / 2 ELSE rounds_used END,
           processed_call_step = GREATEST(processed_call_step, $2), started_at = COALESCE(started_at, NOW()),
           revision = revision + 1, lease_owner = NULL, lease_expires_at = NULL,
           next_wake_at = NOW() + INTERVAL '500 milliseconds', updated_at = NOW() WHERE run_id = $1`,
        [input.runId, input.processedCallStep],
      )
      return { callId, teamSessionId: run.team_session_id, event, participantUserIds: await this.participants(client, run.team_session_id) }
    })
  }

  async settleRound(runId:string,leaseToken:number,step:number):Promise<TeamRun>{
    let difference: 'v2_stops' | 'v1_stops' | undefined
    const result = await this.transaction(async client=>{
      const run=(await client.query(`SELECT * FROM collaboration_runs WHERE run_id=$1 FOR UPDATE`,[runId])).rows[0]
      if(!run||(Number(run.lease_token)!==leaseToken || (!run.lease_expires_at || new Date(run.lease_expires_at).getTime()<=Date.now())))throw new Error('run lease lost')
      if(!run.mode||run.strategy||Number(run.processed_call_step)>=step)return teamRunView(run)
      const call=(await client.query(`SELECT c.*,e.content AS instruction,
        (SELECT string_agg(content,'' ORDER BY event_seq) FROM collaboration_events WHERE call_id=c.call_id AND kind='agent_message') AS response
        FROM collaboration_calls c JOIN collaboration_events e ON e.event_id=c.event_id
        WHERE c.run_id=$1 AND c.run_step=$2 AND c.run_role='worker' AND c.state IN ('completed','failed','blocked','cancelled')`,[runId,step])).rows[0]
      if(!call)throw new TeamRepositoryError('invalid_state','round calls have not settled')
      const previous = run.progress_snapshot
      const legacy = legacyProgress({
        instruction: call.instruction, response: call.response, offerId: call.offer_id,
      }, previous == null ? run.progress_hash : previous.shadow?.hash ?? null,
      previous == null ? Number(run.no_progress_count) : previous.shadow?.count ?? 0)
      let count = legacy.count
      let snapshot = null
      if (previous != null) {
        if (previous.version !== 2 || previous.context !== Number(run.context_version) ||
            previous.inputSeq !== Number(run.input_through_event_seq)) {
          throw new TeamRepositoryError('invalid_state', 'Run progress scope mismatch')
        }
        const progress = compareProgress(previous, Number(run.no_progress_count), step, call.state === 'completed' ? call.response : null)
        count = progress.count
        // The shadow counter only measures disagreement, never controls a v2 Run.
        snapshot = { ...progress.snapshot, shadow: legacy }
        if ((legacy.count >= 2) !== (count >= 2)) difference = count >= 2 ? 'v2_stops' : 'v1_stops'
      }
      const updated = await client.query(
        `UPDATE collaboration_runs SET rounds_used=rounds_used+1, no_progress_count=$3, progress_hash=$4,
         processed_call_step=$2, progress_snapshot=$5::jsonb, revision=revision+1 WHERE run_id=$1 RETURNING *`,
        [runId, step, count, snapshot ? null : legacy.hash, snapshot],
      )
      return teamRunView(updated.rows[0])
    })
    if (difference) teamProgressDifferencesTotal.inc({ direction: difference })
    return result
  }

  async transition(input: {
    runId: string
    leaseToken: number
    state: TeamRunState
    content: string
    terminalReason?: string | null
    structuredResult?:{conclusion:string;todo:string[];disagreements:string[];reason:string}
    waitingQuestion?: string | null
    processedCallStep?: number
  }): Promise<TeamRunMutation> {
    return this.transaction(async client => {
      const run = (await client.query(`SELECT * FROM collaboration_runs WHERE run_id = $1 FOR UPDATE`, [input.runId])).rows[0]
      if (!run || (Number(run.lease_token) !== input.leaseToken || (!run.lease_expires_at || new Date(run.lease_expires_at).getTime()<=Date.now()))) throw new Error('run lease lost')
      if (input.state === 'waiting_input') await this.continuationSession(client, run)
      if(['completed','failed','cancelled'].includes(run.state)){const prior=(await client.query(`SELECT * FROM collaboration_events WHERE team_session_id=$1 AND kind='run' ORDER BY event_seq DESC LIMIT 1`,[run.team_session_id])).rows[0];return {run:teamRunView(run),event:teamEventView(prior),participantUserIds:await this.participants(client,run.team_session_id),replayed:true}}
      const terminal = ['completed', 'failed', 'cancelled'].includes(input.state)
      if(terminal && run.mode) await client.query(`UPDATE collaboration_runs SET structured_result=$2::jsonb WHERE run_id=$1`,[input.runId,JSON.stringify(input.structuredResult??{conclusion:input.content,todo:[],disagreements:[],reason:input.terminalReason??input.state})])
      const updated = await client.query(
        `UPDATE collaboration_runs SET state = $2::varchar, terminal_reason = $3, waiting_question = $4,
           processed_call_step = GREATEST(processed_call_step, $5), revision = revision + 1,
           finished_at = CASE WHEN $6 THEN NOW() ELSE NULL END,
           lease_owner = NULL, lease_expires_at = NULL,
           next_wake_at = CASE WHEN $2::varchar IN ('ready','running') THEN NOW() ELSE next_wake_at END,
           updated_at = NOW() WHERE run_id = $1 RETURNING *`,
        [input.runId, input.state, input.terminalReason ?? null, input.waitingQuestion ?? null,
          input.processedCallStep ?? 0, terminal],
      )
      const event = await this.appendEvent(client, {
        sessionId: run.team_session_id, contextVersion: Number(run.context_version), content: input.content,
      })
      return { run: teamRunView(updated.rows[0]), event, participantUserIds: await this.participants(client, run.team_session_id) }
    })
  }

  async cancelPending(runId: string, leaseToken: number): Promise<number> {
    const result = await this.pool.query(
      `UPDATE collaboration_calls SET state = 'cancelled', outcome = 'run_stop_requested', finished_at = NOW(), updated_at = NOW()
       WHERE run_id = $1 AND state = 'pending'
         AND EXISTS (SELECT 1 FROM collaboration_runs WHERE run_id = $1 AND lease_token = $2 AND lease_expires_at>NOW())`, [runId, leaseToken],
    )
    return result.rowCount ?? 0
  }

  async defer(runId: string, leaseToken: number, delayMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE collaboration_runs SET lease_owner = NULL, lease_expires_at = NULL,
         next_wake_at = NOW() + ($3 * INTERVAL '1 millisecond'), updated_at = NOW()
       WHERE run_id = $1 AND lease_token = $2 AND lease_expires_at>NOW()`, [runId, leaseToken, delayMs],
    )
  }
}

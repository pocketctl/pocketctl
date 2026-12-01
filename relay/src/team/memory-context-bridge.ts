import type pg from 'pg'

import type { V2GrantMintResult } from '../extensions/v2-grant-service.js'
import { TeamRepositoryError } from './repository.js'
import type { TeamContextReference, TeamErrorCode } from './types.js'

export interface TeamMemoryContextSelection {
  schema_version: 1
  installation_id: string
  owner_scope_id: string
  references: TeamContextReference[]
}

export interface TeamMemoryContextGrantService {
  mint(input: {
    userId: number
    installationIds: string[]
    callerType: 'web' | 'daemon'
    services?: string[]
  }, database?: Pick<pg.PoolClient, 'query'>): Promise<V2GrantMintResult>
}

type Queryable = Pick<pg.PoolClient, 'query'>
type AssignmentItem = { item_id: string; owner_user_id: number }
type MaterialReason = 'source_unavailable' | 'read_access_changed' | 'verification_unavailable'
type VerifiedGrant = Extract<V2GrantMintResult, { ok: true }>
type MaterialStatus = 'available' | MaterialReason

const messages: Record<MaterialReason, string> = {
  source_unavailable: '部分共享材料已撤回或版本不可用，请更新材料并重新核对分工。',
  read_access_changed: '共享材料的读取权限已变更，请核对相关分工和权限。',
  verification_unavailable: '暂时无法验证共享材料，草稿已保留，请稍后重试。',
}

export class TeamAssignmentMaterialError extends Error {
  readonly code = 'assignment_material_unavailable'
  readonly affectedItemIds: string[]
  readonly affectedMaterials: Array<{ reference_index: number; source_kind: TeamContextReference['source_kind'] }>

  constructor(readonly reason: MaterialReason, items: AssignmentItem[], references: TeamContextReference[], affected: TeamContextReference[]) {
    super(messages[reason])
    this.affectedItemIds = items.map(item => item.item_id)
    const affectedSet = new Set(affected)
    this.affectedMaterials = references.flatMap((ref, reference_index) => affectedSet.has(ref)
      && ['memory_claim','memory_evidence','wiki_section'].includes(ref.source_kind)
      ? [{reference_index, source_kind: ref.source_kind}] : [])
  }
}

interface SessionScopeRow {
  team_id: string
  participant_user_ids: Array<string | number>
  installation_id: string | null
  owner_scope_id: string | null
  owner_scope_kind: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function memoryReferences(references: TeamContextReference[]): TeamContextReference[] {
  return references.filter(reference => reference.source_kind !== 'team_event')
}

function exactReference(reference: TeamContextReference): boolean {
  return ['memory_claim', 'memory_evidence', 'wiki_section'].includes(reference.source_kind)
    && UUID_RE.test(reference.source_id)
    && UUID_RE.test(reference.source_version)
    && typeof reference.owner_scope_id === 'string'
    && reference.owner_scope_id.length > 0
    && typeof reference.installation_id === 'string'
    && UUID_RE.test(reference.installation_id)
}

export class TeamMemoryContextBridge {
  constructor(
    private readonly pool: pg.Pool,
    private readonly grants: TeamMemoryContextGrantService,
    private readonly options: {
      enabled: boolean
      fetchImpl?: typeof fetch
    },
  ) {}

  async validateSnapshot(input: {
    sessionId: string
    actorUserId: number
    references: TeamContextReference[]
  }): Promise<TeamMemoryContextSelection | null> {
    return this.validate(input.sessionId, input.actorUserId, input.references)
  }

  async prepareDispatch(input: {
    callId: string
    receiverUserId: number
  }): Promise<TeamMemoryContextSelection | null> {
    const result = await this.pool.query<{
      team_session_id: string
      created_by_user_id: string | number
      context_references: TeamContextReference[]
    }>(`
      SELECT call.team_session_id, context.created_by_user_id, context.context_references
      FROM collaboration_calls call
      JOIN collaboration_context_versions context
        ON context.team_session_id = call.team_session_id AND context.version = call.context_version
      WHERE call.call_id = $1
    `, [input.callId])
    const row = result.rows[0]
    if (!row) return null
    return this.validate(
      row.team_session_id,
      Number(row.created_by_user_id),
      Array.isArray(row.context_references) ? row.context_references : [],
      [input.receiverUserId],
    )
  }

  async validateParticipantAddition(input: {
    sessionId: string
    actorUserId: number
    participantUserId: number
  }): Promise<void> {
    const result = await this.pool.query<{ context_references: TeamContextReference[] }>(`
      SELECT context.context_references
      FROM collaboration_sessions session
      JOIN collaboration_context_versions context
        ON context.team_session_id = session.team_session_id
       AND context.version = session.current_context_version
      WHERE session.team_session_id = $1
    `, [input.sessionId])
    const references = result.rows[0]?.context_references
    if (!Array.isArray(references) || memoryReferences(references).length === 0) return
    await this.validate(input.sessionId, input.actorUserId, references, [input.participantUserId])
  }

  async validateAssignment(db: Queryable, input: {
    sessionId: string
    actorUserId: number
    references: TeamContextReference[]
    items: AssignmentItem[]
    contextAuthorUserId: number
  }): Promise<void> {
    await this.validate(input.sessionId, input.actorUserId, input.references,
      input.items.map(item => Number(item.owner_user_id)), {db, items: input.items, contextAuthorUserId: input.contextAuthorUserId})
  }

  private async validate(
    sessionId: string,
    actorUserId: number,
    references: TeamContextReference[],
    receivers: number[] = [],
    assignment?: {db: Queryable; items: AssignmentItem[]; contextAuthorUserId: number},
  ): Promise<TeamMemoryContextSelection | null> {
    const selected = memoryReferences(references)
    if (selected.length === 0) return null
    const sourceVerifier = assignment?.contextAuthorUserId ?? actorUserId
    const fail = (reason: MaterialReason, code: TeamErrorCode, message: string,
      affected = selected, deniedUsers: number[] = []): never => {
      if (!assignment) throw new TeamRepositoryError(code, message)
      // A shared participant without read access blocks everyone. When only
      // executors lost access, identify each row owned by those executors.
      const affectedItems = deniedUsers.length && deniedUsers.every(user => user !== actorUserId && user !== sourceVerifier && receivers.includes(user))
        ? assignment.items.filter(item => deniedUsers.includes(Number(item.owner_user_id))) : assignment.items
      throw new TeamAssignmentMaterialError(reason, affectedItems, references, affected)
    }
    if (!this.options.enabled) return fail('verification_unavailable', 'team_feature_disabled', 'Team Memory bridge is disabled')
    const invalid = selected.filter(reference => !exactReference(reference))
    if (invalid.length) return fail('source_unavailable', 'invalid_state', 'Memory Context references must identify an exact published version', invalid)

    const scope = await this.sessionScope(sessionId, assignment?.db)
    if (!scope.installation_id || !scope.owner_scope_id || scope.owner_scope_kind === 'personal') {
      return fail('read_access_changed', 'memory_grant_required', 'The Team session has no shared Memory scope')
    }
    const foreign = selected.filter(reference => reference.installation_id !== scope.installation_id
      || reference.owner_scope_id !== scope.owner_scope_id)
    if (foreign.length) return fail('read_access_changed', 'memory_grant_required', 'Private or foreign Memory knowledge cannot enter shared Context', foreign)

    const users = new Set([...scope.participant_user_ids.map(Number), actorUserId, sourceVerifier, ...receivers])
    let verificationGrant: VerifiedGrant | undefined
    const denied: number[] = []
    for (const userId of users) {
      const input = {userId, installationIds: [scope.installation_id], callerType: 'web' as const, services: ['memory.context']}
      const grant = assignment ? await this.grants.mint(input, assignment.db) : await this.grants.mint(input)
      if (assignment && !grant.ok && grant.code === 'feature_disabled') {
        return fail('verification_unavailable', 'memory_grant_required', 'Memory grant service unavailable')
      }
      const binding = grant.ok ? grant.bindings.find(item => item.installation_id === scope.installation_id) : null
      if (!grant.ok || !binding?.permissions.includes('read') || binding.owner_scope_id !== scope.owner_scope_id) {
        denied.push(userId)
        if (!assignment) break
      } else if (userId === sourceVerifier) verificationGrant = grant
    }
    if (denied.length) return fail('read_access_changed', 'memory_grant_required', 'Every active participant and execution receiver must retain read access', selected, denied)
    if (!verificationGrant?.providerPublicOrigin) return fail('verification_unavailable', 'memory_grant_required', 'Memory verification grant or provider unavailable')

    // Bound all source checks, including diagnosis of a mixed batch, under
    // one deadline while confirming the locked assignment revision.
    const deadline = AbortSignal.timeout(2_000)
    const verify = (refs: TeamContextReference[]) => this.sourceStatus(verificationGrant, scope.installation_id!, refs, deadline, Boolean(assignment))
    let status = await verify(selected)
    let affected = selected
    if (assignment && status === 'source_unavailable' && selected.length > 1) {
      // The provider returns one 404 for any missing source in a batch. Do
      // not attribute it to current sources or send an unbounded fan-out.
      const missing: TeamContextReference[] = []
      for (let start = 0; start < selected.length; start += 4) {
        const chunk = selected.slice(start, start + 4)
        const results = await Promise.all(chunk.map(ref => verify([ref])))
        if (results.includes('verification_unavailable')) return fail('verification_unavailable', 'invalid_state', 'Memory references could not be verified')
        if (results.includes('read_access_changed')) return fail('read_access_changed', 'invalid_state', 'Memory references are not readable in the shared scope')
        missing.push(...chunk.filter((_, i) => results[i] === 'source_unavailable'))
      }
      affected = missing
      status = missing.length ? 'source_unavailable' : 'available'
    }
    if (status === 'source_unavailable') return fail(status, 'invalid_state', 'Memory reference source is missing or no longer published', affected)
    if (status === 'read_access_changed') return fail(status, 'invalid_state', 'Memory references are not readable in the shared scope')
    if (status !== 'available') return fail(status, 'invalid_state', 'Memory references could not be verified')
    return {
      schema_version: 1,
      installation_id: scope.installation_id,
      owner_scope_id: scope.owner_scope_id,
      references: selected,
    }
  }

  private async sessionScope(sessionId: string, db: Queryable = this.pool): Promise<SessionScopeRow> {
    const result = await db.query<SessionScopeRow>(`
      SELECT session.team_id,
             ARRAY(SELECT participant.user_id
                   FROM collaboration_session_participants participant
                   JOIN collaboration_team_memberships membership
                     ON membership.team_id = session.team_id
                    AND membership.user_id = participant.user_id
                    AND membership.state = 'active'
                   WHERE participant.team_session_id = session.team_session_id
                     AND participant.state = 'active') AS participant_user_ids,
             binding.installation_id::text, binding.owner_scope_id, binding.owner_scope_kind
      FROM collaboration_sessions session
      LEFT JOIN team_memory_bindings binding
        ON binding.team_id = session.team_id AND binding.state = 'active'
      WHERE session.team_session_id = $1 AND session.state IN ('active', 'paused')
    `, [sessionId])
    const row = result.rows[0]
    if (!row) throw new TeamRepositoryError('team_not_found', 'shared session not found')
    return row
  }

  private async sourceStatus(
    grant: VerifiedGrant, installationId: string, references: TeamContextReference[], signal: AbortSignal, requireProof: boolean,
  ): Promise<MaterialStatus> {
    try {
      const response = await (this.options.fetchImpl ?? fetch)(`${grant.providerPublicOrigin}/api/v1/memory/context/references/validate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ installation_id: installationId, references }),
        signal,
      })
      if (response.status === 404) {
        if (!requireProof) return 'source_unavailable'
        const failure = await response.json() as {error?: {code?: string}}
        return failure.error?.code === 'missing_source' ? 'source_unavailable' : 'verification_unavailable'
      }
      if (response.status === 403) return 'read_access_changed'
      if (!response.ok) return 'verification_unavailable'
      if (requireProof) {
        const {valid, references: verified} = await response.json() as {valid?: boolean; references?: TeamContextReference[]}
        if (valid !== true || !Array.isArray(verified) || verified.length !== references.length
          || !references.every((ref, index) => verified[index]?.source_kind === ref.source_kind
            && verified[index].source_id === ref.source_id && verified[index].source_version === ref.source_version)) {
          return 'verification_unavailable'
        }
      }
      return 'available'
    } catch {
      return 'verification_unavailable'
    }
  }
}

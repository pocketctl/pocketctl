import {readOnlyQuestionsEnabled,supportsReadOnlyQuestion} from './agent-config-service.js'
import {accountQuota, effectiveLimits} from '../quota-policy.js'
import {quotaEnforcementMode} from '../entitlements.js'
import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'

import {TeamMemorySourceProjector,type TeamMemorySourceProjectorLike} from './memory-source-projector.js'
import { requireTeamAccess } from './access.js'
import {
  candidateForProvider,
  offeredProviders,
  type DaemonAgentEvidence,
  type TeamAgentCandidate,
} from './agent-offers.js'
import type { TeamErrorCode, TeamProvider, TeamRole } from './types.js'

type Queryable = Pick<pg.PoolClient, 'query'>

export class TeamRepositoryError extends Error {
  constructor(
    readonly code: TeamErrorCode,
    message: string,
    readonly currentRevision?: number,
  ) {
    super(message)
    this.name = 'TeamRepositoryError'
  }
}

// Expiration is a durable transition, even though the requested action fails.
// Only this outcome commits without storing a successful idempotency receipt.
class CommittedInvitationExpiry {}

export interface CollaborationTeamView {
  agent_limit?: number | null
  description?: string
  id: string
  name: string
  creator_user_id: number
  state: 'active' | 'dissolved'
  revision: number
  member_count: number
  created_at: string
  updated_at: string
}

export interface CollaborationMembershipView {
  role?: TeamRole
  id: string
  team_id: string
  user_id: number
  state: 'active' | 'left' | 'removed'
  revision: number
  display_label: string
  joined_at: string
  ended_at: string | null
}

export interface CollaborationInvitationView {
  role?: TeamRole
  id: string
  team_id: string
  invited_by_user_id: number
  recipient_user_id: number | null
  recipient_email: string | null
  team_name?: string
  invited_by_label?: string
  state: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired'
  revision: number
  expires_at: string
  created_at: string
}

export interface CollaborationAgentOfferView {
  active_group_count?: number
  role?: import('./types.js').AgentRole
  id: string
  team_id: string
  owner_user_id: number
  daemon_id: string
  host_display_name?: string | null
  provider: TeamProvider
  runtime_profile_id: string | null
  capability_revision: number
  state: 'active' | 'revoked'
  revision: number
  availability: TeamAgentCandidate['availability']
  installed: boolean
  online: boolean
  managed_callable: boolean
  dispatch_supported: boolean
  created_at: string
  updated_at: string
}

function id(prefix: string): string {
  return `${prefix}${randomUUID()}`
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function nullableIso(value: Date | string | null): string | null {
  return value === null ? null : iso(value)
}

function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function maskedLabel(displayName: string | null, email: string): string {
  if (displayName?.trim()) return displayName.trim()
  const [local = '', domain = ''] = email.split('@')
  return `${local.slice(0, 1)}***@${domain.slice(0, 1)}***`
}

export class TeamRepository {
  constructor(private readonly pool: pg.Pool, private readonly memorySources: TeamMemorySourceProjectorLike = new TeamMemorySourceProjector(false), private readonly externalEnabledForTeam: (teamId: string) => boolean = () => false) {}

  private async transaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await run(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // Preserve the domain failure.
      }
      throw error
    } finally {
      client.release()
    }
  }

  private async idempotent<T>(
    actorUserId: number,
    operation: string,
    requestId: string,
    payload: unknown,
    mutate: (client: pg.PoolClient) => Promise<T | CommittedInvitationExpiry>,
    authorizeReplay?: (client: pg.PoolClient, response: T) => Promise<void>,
  ): Promise<T> {
    const hash = requestHash(payload)
    const result = await this.transaction(async client => {
      await requireTeamAccess(client, actorUserId, true)
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `team:${actorUserId}:${operation}:${requestId}`,
      ])
      const prior = await client.query<{ request_hash: string; response: T }>(
        `SELECT request_hash, response FROM collaboration_team_idempotency
         WHERE user_id = $1 AND operation = $2 AND request_id = $3`,
        [actorUserId, operation, requestId],
      )
      if (prior.rows[0]) {
        await authorizeReplay?.(client, prior.rows[0].response)
        if (prior.rows[0].request_hash !== hash) {
          throw new TeamRepositoryError('idempotency_conflict', 'request_id was reused with different content')
        }
        return prior.rows[0].response
      }
      const response = await mutate(client)
      if (response instanceof CommittedInvitationExpiry) return response
      await client.query(
        `INSERT INTO collaboration_team_idempotency
           (user_id, operation, request_id, request_hash, response)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [actorUserId, operation, requestId, hash, JSON.stringify(response)],
      )
      return response
    })
    if (result instanceof CommittedInvitationExpiry) {
      throw new TeamRepositoryError('invalid_state', 'invitation has expired')
    }
    return result
  }

  private async authorizeCreatorReplay(client: Queryable, teamId: string, actorUserId: number): Promise<void> {
    // Team mutations lock the Team before membership rows. Separate reads also
    // ensure a waiter checks membership after the Team revocation commits.
    const team = await client.query<{ creator_user_id: number }>(
      `SELECT creator_user_id FROM collaboration_teams WHERE team_id = $1 AND state = 'active' FOR SHARE`,
      [teamId],
    )
    if (!team.rows[0]) throw new TeamRepositoryError('team_not_found', 'team not found')
    const membership = await client.query(
      `SELECT role FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2 AND state = 'active' FOR SHARE`,
      [teamId, actorUserId],
    )
    if (!membership.rows[0]) throw new TeamRepositoryError('team_not_found', 'team not found')
    if (Number(team.rows[0].creator_user_id) !== actorUserId) {
      throw new TeamRepositoryError('creator_required', 'team creator authority required')
    }
  }

  private async authorizeAdminReplay(client: Queryable, teamId: string, actorUserId: number): Promise<void> {
    await this.requireTeam(client, teamId, actorUserId, { admin: true, lock: true })
  }

  private async lockInvitation(client: Queryable, invitationId: string, actorUserId: number, authority: 'recipient' | 'creator') {
    const preview = await client.query(
      `SELECT i.*, u.email AS actor_email, t.creator_user_id
       FROM collaboration_team_invitations i
       JOIN collaboration_teams t ON t.team_id = i.team_id
       JOIN users u ON u.id = $2 WHERE i.invitation_id = $1`,
      [invitationId, actorUserId],
    )
    const recipientMatches = (row: any) => row && (
      Number(row.recipient_user_id) === actorUserId
      || (row.recipient_user_id === null && row.recipient_email.toLowerCase() === row.actor_email.toLowerCase())
    )
    const identity = preview.rows[0]
    if (!identity || (authority === 'recipient' && !recipientMatches(identity))) {
      throw new TeamRepositoryError('team_not_found', 'invitation not found')
    }
    if (authority === 'creator' && Number(identity.creator_user_id) !== actorUserId) {
      await this.requireTeam(client, identity.team_id, actorUserId, { admin: true })
    }
    // Match dissolution's Team -> invitation order. Locking a dissolved Team
    // is allowed here so repeats of an existing terminal action still work.
    await client.query(`SELECT team_id FROM collaboration_teams WHERE team_id = $1 FOR UPDATE`, [identity.team_id])
    const result = await client.query(
      `SELECT i.*, u.email AS actor_email, i.expires_at <= clock_timestamp() AS expired
       FROM collaboration_team_invitations i
       JOIN users u ON u.id = $2 WHERE i.invitation_id = $1 FOR UPDATE OF i`,
      [invitationId, actorUserId],
    )
    const invitation = result.rows[0]
    if (!invitation || (authority === 'recipient' && !recipientMatches(invitation))) {
      throw new TeamRepositoryError('team_not_found', 'invitation not found')
    }
    return invitation
  }

  private async expireInvitation(client: Queryable, invitationId: string): Promise<CommittedInvitationExpiry> {
    await client.query(
      `UPDATE collaboration_team_invitations
       SET state = 'expired', revision = revision + 1, updated_at = NOW(), responded_at = NOW()
       WHERE invitation_id = $1`,
      [invitationId],
    )
    return new CommittedInvitationExpiry()
  }

  private async requireTeam(
    client: Queryable,
    teamId: string,
    actorUserId: number,
    options: { creator?: boolean; admin?: boolean; write?: boolean; lock?: boolean } = {},
  ): Promise<{ team_id: string; creator_user_id: number; state: string; revision: number }> {
    await requireTeamAccess(client, actorUserId, options.lock === true)
    const result = await client.query<{
      team_id: string
      creator_user_id: number
      state: string
      revision: string
    }>(
      `SELECT t.team_id, t.creator_user_id, t.state, t.revision
       FROM collaboration_teams t
       JOIN collaboration_team_memberships m
         ON m.team_id = t.team_id AND m.user_id = $2 AND m.state = 'active'
       WHERE t.team_id = $1${options.lock ? ' FOR UPDATE OF t' : ''}`,
      [teamId, actorUserId],
    )
    const row = result.rows[0]
    if (!row) throw new TeamRepositoryError('team_not_found', 'team not found')
    if (row.state !== 'active') throw new TeamRepositoryError('team_not_found', 'team not found')
    if (options.admin || options.write) {
      const member = await client.query(`SELECT role FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2 AND state = 'active'${options.lock ? ' FOR SHARE' : ''}`, [teamId, actorUserId])
      if (!member.rows[0]) throw new TeamRepositoryError('team_not_found', 'team not found')
      if (Number(row.creator_user_id) !== actorUserId && (options.admin ? member.rows[0].role !== 'admin' : member.rows[0].role === 'viewer')) {
        throw new TeamRepositoryError('team_access_denied', options.admin ? 'team administrator authority required' : 'read-only team member')
      }
    }
    if (options.creator && Number(row.creator_user_id) !== actorUserId) {
      throw new TeamRepositoryError('creator_required', 'team creator authority required')
    }
    return { ...row, revision: Number(row.revision) }
  }

  private expectRevision(actual: number, expected: number): void {
    if (actual !== expected) {
      throw new TeamRepositoryError('revision_conflict', 'revision mismatch', actual)
    }
  }

  async listTeams(actorUserId: number): Promise<CollaborationTeamView[]> {
    await requireTeamAccess(this.pool, actorUserId)
    const result = await this.pool.query(
      `SELECT t.*, (SELECT jsonb_build_object('plan',u.plan,'whitelist',u.whitelist,'policy',v.policy)
          FROM users u CROSS JOIN quota_policy_current h JOIN quota_policy_versions v USING(version)
          WHERE u.id=t.creator_user_id) AS owner_policy, COUNT(active_members.membership_id)::int AS member_count
       FROM collaboration_teams t
       JOIN collaboration_team_memberships mine
         ON mine.team_id = t.team_id AND mine.user_id = $1 AND mine.state = 'active'
       LEFT JOIN collaboration_team_memberships active_members
         ON active_members.team_id = t.team_id AND active_members.state = 'active'
       WHERE t.state = 'active'
       GROUP BY t.team_id
       ORDER BY t.updated_at DESC`,
      [actorUserId],
    )
    return result.rows.map(row => this.teamView(row))
  }

  async getTeam(teamId: string, actorUserId: number): Promise<CollaborationTeamView> {
    await this.requireTeam(this.pool, teamId, actorUserId)
    const result = await this.pool.query(
      `SELECT t.*, (SELECT jsonb_build_object('plan',u.plan,'whitelist',u.whitelist,'policy',v.policy)
          FROM users u CROSS JOIN quota_policy_current h JOIN quota_policy_versions v USING(version)
          WHERE u.id=t.creator_user_id) AS owner_policy, COUNT(m.membership_id)::int AS member_count
       FROM collaboration_teams t
       LEFT JOIN collaboration_team_memberships m
         ON m.team_id = t.team_id AND m.state = 'active'
       WHERE t.team_id = $1 GROUP BY t.team_id`,
      [teamId],
    )
    return this.teamView(result.rows[0])
  }

  async createTeam(input: {
    actorUserId: number
    description?: string
    name: string
    requestId: string
  }): Promise<{ team: CollaborationTeamView; creator_membership: CollaborationMembershipView }> {
    return this.idempotent(input.actorUserId, 'team.create', input.requestId, { name: input.name, ...(input.description ? {description: input.description} : {}) }, async client => {
      const teamId = id('ctm_')
      const membershipId = id('cmb_')
      const team = await client.query(
        `INSERT INTO collaboration_teams (team_id, name, creator_user_id, description)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [teamId, input.name, input.actorUserId, input.description ?? ''],
      )
      const membership = await client.query(
        `INSERT INTO collaboration_team_memberships (membership_id, team_id, user_id, role)
         VALUES ($1, $2, $3, 'admin') RETURNING *`,
        [membershipId, teamId, input.actorUserId],
      )
      return {
        team: this.teamView({ ...team.rows[0], member_count: 1 }),
        creator_membership: await this.membershipView(client, membership.rows[0]),
      }
    })
  }

  async renameTeam(input: {
    teamId: string
    actorUserId: number
    name: string
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationTeamView> {
    return this.idempotent(input.actorUserId, `team.rename:${input.teamId}`, input.requestId, {
      name: input.name,
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { admin: true, lock: true })
      this.expectRevision(team.revision, input.expectedRevision)
      const updated = await client.query(
        `UPDATE collaboration_teams
         SET name = $2, revision = revision + 1, updated_at = NOW()
         WHERE team_id = $1 RETURNING *`,
        [input.teamId, input.name],
      )
      const count = await client.query<{ member_count: number }>(
        `SELECT COUNT(*)::int AS member_count FROM collaboration_team_memberships
         WHERE team_id = $1 AND state = 'active'`,
        [input.teamId],
      )
      return this.teamView({ ...updated.rows[0], member_count: count.rows[0].member_count })
    }, client => this.authorizeAdminReplay(client, input.teamId, input.actorUserId))
  }

  async listMembers(teamId: string, actorUserId: number): Promise<CollaborationMembershipView[]> {
    await this.requireTeam(this.pool, teamId, actorUserId)
    const result = await this.pool.query(
      `SELECT m.*, u.display_name, u.email
       FROM collaboration_team_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.team_id = $1 AND m.state = 'active'
       ORDER BY m.joined_at ASC`,
      [teamId],
    )
    return result.rows.map(row => this.membershipViewFromJoined(row))
  }

  async invite(input: {
    teamId: string
    actorUserId: number
    email: string
    role?: TeamRole
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationInvitationView> {
    const email = input.email.trim().toLowerCase()
    const role = input.role ?? 'member'
    if (!['admin', 'member', 'viewer'].includes(role)) throw new TeamRepositoryError('invalid_state', 'invalid team role')
    return this.idempotent(input.actorUserId, `team.invite:${input.teamId}`, input.requestId, {
      email,
      ...(role !== 'member' ? { role } : {}),
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { admin: true, lock: true })
      this.expectRevision(team.revision, input.expectedRevision)
      const recipient = await client.query<{ id: number }>(
        `SELECT id FROM users WHERE lower(email) = $1`,
        [email],
      )
      const recipientUserId = recipient.rows[0]?.id ?? null
      if (recipientUserId === input.actorUserId) {
        throw new TeamRepositoryError('invalid_state', 'team creator is already a member')
      }
      if (recipientUserId !== null) {
        const membership = await client.query<{ state: string }>(
          `SELECT state FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2`,
          [input.teamId, recipientUserId],
        )
        if (membership.rows[0]) {
          throw new TeamRepositoryError('invalid_state', 'user already has a team membership record')
        }
      }
      await client.query(
        `UPDATE collaboration_team_invitations
         SET state = 'expired', revision = revision + 1, updated_at = NOW(), responded_at = NOW()
         WHERE team_id = $1 AND state = 'pending' AND expires_at <= clock_timestamp()`,
        [input.teamId],
      )
      const existing = await client.query(
        `SELECT * FROM collaboration_team_invitations
         WHERE team_id = $1 AND state = 'pending'
           AND (($2::int IS NOT NULL AND recipient_user_id = $2)
             OR (recipient_user_id IS NULL AND lower(recipient_email) = $3))
         FOR UPDATE`,
        [input.teamId, recipientUserId, email],
      )
      if (existing.rows[0]) {
        if ((existing.rows[0].role ?? 'member') !== role) throw new TeamRepositoryError('invalid_state', 'revoke the pending invitation before changing its role')
        return this.invitationView(existing.rows[0])
      }
      const invitation = await client.query(
        `INSERT INTO collaboration_team_invitations
           (invitation_id, team_id, invited_by_user_id, recipient_user_id, recipient_email, role, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '7 days') RETURNING *`,
        [id('cin_'), input.teamId, input.actorUserId, recipientUserId, email, role],
      )
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [input.teamId],
      )
      return this.invitationView(invitation.rows[0])
    }, client => this.authorizeAdminReplay(client, input.teamId, input.actorUserId))
  }

  async listInvitations(teamId: string, actorUserId: number): Promise<CollaborationInvitationView[]> {
    await this.requireTeam(this.pool, teamId, actorUserId, { admin: true })
    const result = await this.pool.query(
      `SELECT i.*, CASE WHEN i.state = 'pending' AND i.expires_at <= clock_timestamp() THEN 'expired' ELSE i.state END AS state,
              t.name AS team_name, inviter.display_name AS inviter_display_name,
              inviter.email AS inviter_email
       FROM collaboration_team_invitations i
       JOIN collaboration_teams t ON t.team_id = i.team_id
       JOIN users inviter ON inviter.id = i.invited_by_user_id
       WHERE i.team_id = $1 ORDER BY i.created_at DESC`,
      [teamId],
    )
    return result.rows.map(row => this.invitationView(row))
  }

  async listMyInvitations(actorUserId: number): Promise<CollaborationInvitationView[]> {
    await requireTeamAccess(this.pool, actorUserId)
    const result = await this.pool.query(
      `SELECT i.*, t.name AS team_name, inviter.display_name AS inviter_display_name,
              inviter.email AS inviter_email
       FROM collaboration_team_invitations i
       JOIN collaboration_teams t ON t.team_id = i.team_id
       JOIN users inviter ON inviter.id = i.invited_by_user_id
       JOIN users u ON u.id = $1
       WHERE i.state = 'pending'
         AND i.expires_at > clock_timestamp()
         AND (i.recipient_user_id = $1 OR (i.recipient_user_id IS NULL AND lower(i.recipient_email) = lower(u.email)))
       ORDER BY i.created_at DESC`,
      [actorUserId],
    )
    return result.rows.map(row => this.invitationView(row))
  }

  async respondToInvitation(input: {
    invitationId: string
    actorUserId: number
    action: 'accepted' | 'declined'
    expectedRevision: number
    requestId: string
  }): Promise<{ invitation: CollaborationInvitationView; membership?: CollaborationMembershipView }> {
    return this.idempotent<{ invitation: CollaborationInvitationView; membership?: CollaborationMembershipView }>(input.actorUserId, `team.invitation.${input.action}:${input.invitationId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const invitation = await this.lockInvitation(client, input.invitationId, input.actorUserId, 'recipient')
      if (invitation.state === input.action) {
        if (input.action === 'accepted') {
          const current = await client.query(
            `SELECT * FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2`,
            [invitation.team_id, input.actorUserId],
          )
          return {
            invitation: this.invitationView(invitation),
            ...(current.rows[0] ? { membership: await this.membershipView(client, current.rows[0]) } : {}),
          }
        }
        return { invitation: this.invitationView(invitation) }
      }
      if (invitation.state !== 'pending') {
        throw new TeamRepositoryError('invalid_state', `invitation is already ${invitation.state}`)
      }
      this.expectRevision(Number(invitation.revision), input.expectedRevision)
      await this.requireTeam(client, invitation.team_id, invitation.invited_by_user_id, { admin: true, lock: true })
      if (invitation.expired) return this.expireInvitation(client, input.invitationId)
      const updated = await client.query(
        `UPDATE collaboration_team_invitations
         SET state = $2, recipient_user_id = COALESCE(recipient_user_id, $3),
             revision = revision + 1, updated_at = NOW(), responded_at = NOW()
         WHERE invitation_id = $1 RETURNING *`,
        [input.invitationId, input.action, input.actorUserId],
      )
      let membership: CollaborationMembershipView | undefined
      if (input.action === 'accepted') {
        const inserted = await client.query(
          `INSERT INTO collaboration_team_memberships (membership_id, team_id, user_id, role)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (team_id, user_id) DO NOTHING RETURNING *`,
          [id('cmb_'), invitation.team_id, input.actorUserId, invitation.role ?? 'member'],
        )
        if (!inserted.rows[0]) {
          const current = await client.query(
            `SELECT * FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2`,
            [invitation.team_id, input.actorUserId],
          )
          if (current.rows[0]?.state !== 'active') {
            throw new TeamRepositoryError('invalid_state', 'former memberships cannot be reactivated')
          }
          membership = await this.membershipView(client, current.rows[0])
        } else {
          membership = await this.membershipView(client, inserted.rows[0])
        }
      }
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [invitation.team_id],
      )
      return { invitation: this.invitationView(updated.rows[0]), ...(membership ? { membership } : {}) }
    })
  }

  async revokeInvitation(input: {
    invitationId: string
    actorUserId: number
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationInvitationView> {
    return this.idempotent<CollaborationInvitationView>(input.actorUserId, `team.invitation.revoke:${input.invitationId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const invitation = await this.lockInvitation(client, input.invitationId, input.actorUserId, 'creator')
      if (invitation.state === 'revoked') return this.invitationView(invitation)
      if (invitation.state !== 'pending') {
        throw new TeamRepositoryError('invalid_state', `invitation is already ${invitation.state}`)
      }
      this.expectRevision(Number(invitation.revision), input.expectedRevision)
      await this.requireTeam(client, invitation.team_id, input.actorUserId, { admin: true, lock: true })
      if (invitation.expired) return this.expireInvitation(client, input.invitationId)
      const updated = await client.query(
        `UPDATE collaboration_team_invitations
         SET state = 'revoked', revision = revision + 1, updated_at = NOW(), responded_at = NOW()
         WHERE invitation_id = $1 RETURNING *`,
        [input.invitationId],
      )
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [invitation.team_id],
      )
      return this.invitationView(updated.rows[0])
    })
  }

  /** Membership lifecycle and its content-free revoke envelopes share one commit. */
  private async revokeMemberMemorySources(client:pg.PoolClient,teamId:string,userId:number|null,
    reason:'team_member_left'|'team_member_removed'|'team_dissolved'):Promise<void>{
    const readers=await client.query<{participant_id:string;team_session_id:string;user_id:string|number;revision:string|number}>(`
      SELECT participant.participant_id,participant.team_session_id,participant.user_id,participant.revision
      FROM collaboration_session_participants participant
      JOIN collaboration_sessions session ON session.team_session_id=participant.team_session_id
      WHERE session.team_id=$1 AND participant.state='active' AND ($2::int IS NULL OR participant.user_id=$2)
      ORDER BY participant.team_session_id,participant.user_id FOR UPDATE OF participant`,[teamId,userId])
    for(const reader of readers.rows)await this.memorySources.revokeReaderSession?.(client,{
      teamSessionId:reader.team_session_id,userId:Number(reader.user_id),participantRevision:Number(reader.revision),reason})
    if(readers.rows.length)await client.query(`UPDATE collaboration_session_participants SET state='removed',revision=revision+1,updated_at=NOW(),removed_at=NOW()
      WHERE participant_id=ANY($1::text[])`,[readers.rows.map(row=>row.participant_id)])
  }

  async leaveTeam(input: {
    teamId: string
    actorUserId: number
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationMembershipView> {
    return this.idempotent(input.actorUserId, `team.leave:${input.teamId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { lock: true })
      if (team.creator_user_id === input.actorUserId) {
        throw new TeamRepositoryError('invalid_state', 'team creator must dissolve the team')
      }
      const membership = await client.query(
        `SELECT * FROM collaboration_team_memberships
         WHERE team_id = $1 AND user_id = $2 FOR UPDATE`,
        [input.teamId, input.actorUserId],
      )
      this.expectRevision(Number(membership.rows[0].revision), input.expectedRevision)
      await this.revokeMemberMemorySources(client,input.teamId,input.actorUserId,'team_member_left')
      const updated = await client.query(
        `UPDATE collaboration_team_memberships
         SET state = 'left', revision = revision + 1, updated_at = NOW(), ended_at = NOW()
         WHERE membership_id = $1 RETURNING *`,
        [membership.rows[0].membership_id],
      )
      await this.releaseTaskHolders(client, input.teamId, input.actorUserId)
      await this.revokeOwnerOffers(client, input.teamId, input.actorUserId)
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [input.teamId],
      )
      return this.membershipView(client, updated.rows[0])
    })
  }

  async changeMemberRole(input: { teamId: string; membershipId: string; actorUserId: number; role: TeamRole; expectedRevision: number; requestId: string }): Promise<CollaborationMembershipView> {
    if (!['admin', 'member', 'viewer'].includes(input.role)) throw new TeamRepositoryError('invalid_state', 'invalid team role')
    return this.idempotent(input.actorUserId, `team.member.role:${input.teamId}:${input.membershipId}`, input.requestId, {
      role: input.role, expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { admin: true, lock: true })
      const current = (await client.query(`SELECT * FROM collaboration_team_memberships WHERE team_id = $1 AND membership_id = $2 FOR UPDATE`, [input.teamId, input.membershipId])).rows[0]
      if (!current) throw new TeamRepositoryError('team_not_found', 'membership not found')
      if (Number(current.user_id) === Number(team.creator_user_id)) throw new TeamRepositoryError('invalid_state', 'team creator role cannot be changed')
      if (current.state !== 'active') throw new TeamRepositoryError('invalid_state', 'membership is not active')
      this.expectRevision(Number(current.revision), input.expectedRevision)
      if (current.role === input.role) return this.membershipView(client, current)
      const updated = (await client.query(`UPDATE collaboration_team_memberships SET role = $2, revision = revision + 1, updated_at = NOW() WHERE membership_id = $1 RETURNING *`, [input.membershipId, input.role])).rows[0]
      if (input.role !== 'admin') await client.query(`UPDATE collaboration_team_invitations SET state = 'revoked', revision = revision + 1, updated_at = NOW(), responded_at = NOW() WHERE team_id = $1 AND invited_by_user_id = $2 AND state = 'pending'`, [input.teamId, current.user_id])
      if (input.role === 'viewer') {
        await this.revokeOwnerOffers(client, input.teamId, Number(current.user_id))
        await this.releaseTaskHolders(client, input.teamId, Number(current.user_id))
      }
      await client.query(`INSERT INTO collaboration_role_audit(team_id,membership_id,actor_user_id,previous_role,role,request_id) VALUES($1,$2,$3,$4,$5,$6)`, [input.teamId,input.membershipId,input.actorUserId,current.role,input.role,input.requestId])
      await client.query(`UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`, [input.teamId])
      return this.membershipView(client, updated)
    }, client => this.authorizeAdminReplay(client, input.teamId, input.actorUserId))
  }

  async removeMember(input: {
    teamId: string
    membershipId: string
    actorUserId: number
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationMembershipView> {
    return this.idempotent(input.actorUserId, `team.member.remove:${input.teamId}:${input.membershipId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { admin: true, lock: true })
      const membership = await client.query(
        `SELECT * FROM collaboration_team_memberships
         WHERE team_id = $1 AND membership_id = $2 FOR UPDATE`,
        [input.teamId, input.membershipId],
      )
      const current = membership.rows[0]
      if (!current) throw new TeamRepositoryError('team_not_found', 'membership not found')
      if (Number(current.user_id) === team.creator_user_id) {
        throw new TeamRepositoryError('invalid_state', 'team creator cannot be removed')
      }
      if (current.state === 'removed') return this.membershipView(client, current)
      if (current.state !== 'active') {
        throw new TeamRepositoryError('invalid_state', `membership is already ${current.state}`)
      }
      this.expectRevision(Number(current.revision), input.expectedRevision)
      await this.revokeMemberMemorySources(client,input.teamId,Number(current.user_id),'team_member_removed')
      const updated = await client.query(
        `UPDATE collaboration_team_memberships
         SET state = 'removed', revision = revision + 1, updated_at = NOW(), ended_at = NOW()
         WHERE membership_id = $1 RETURNING *`,
        [input.membershipId],
      )
      await this.releaseTaskHolders(client, input.teamId, Number(current.user_id))
      await this.revokeOwnerOffers(client, input.teamId, Number(current.user_id))
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [input.teamId],
      )
      return this.membershipView(client, updated.rows[0])
    })
  }

  async dissolveTeam(input: {
    teamId: string
    actorUserId: number
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationTeamView> {
    return this.idempotent(input.actorUserId, `team.dissolve:${input.teamId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { creator: true, lock: true })
      this.expectRevision(team.revision, input.expectedRevision)
      await client.query(
        `UPDATE collaboration_team_invitations
         SET state = 'revoked', revision = revision + 1, updated_at = NOW(), responded_at = NOW()
         WHERE team_id = $1 AND state = 'pending'`,
        [input.teamId],
      )
      await client.query(
        `UPDATE team_agent_offers
         SET state = 'revoked', revision = revision + 1, updated_at = NOW(), revoked_at = NOW()
         WHERE team_id = $1 AND state = 'active'`,
        [input.teamId],
      )
      await client.query(
        `UPDATE collaboration_session_agent_bindings binding
         SET state = 'unavailable', revision = binding.revision + 1, updated_at = NOW(), removed_at = NOW()
         FROM team_agent_offers offer
         WHERE binding.offer_id = offer.offer_id AND offer.team_id = $1 AND binding.state = 'active'`,
        [input.teamId],
      )
      await client.query(`DELETE FROM collaboration_team_daemon_bindings WHERE team_id = $1`, [input.teamId])
      await this.revokeMemberMemorySources(client,input.teamId,null,'team_dissolved')
      await client.query(
        `UPDATE collaboration_team_memberships
         SET state = 'removed', revision = revision + 1, updated_at = NOW(), ended_at = NOW()
         WHERE team_id = $1 AND state = 'active'`,
        [input.teamId],
      )
      const updated = await client.query(
        `UPDATE collaboration_teams
         SET state = 'dissolved', revision = revision + 1, updated_at = NOW(), dissolved_at = NOW()
         WHERE team_id = $1 RETURNING *`,
        [input.teamId],
      )
      return this.teamView({ ...updated.rows[0], member_count: 0 })
    })
  }

  async listAgentCandidates(teamId: string, actorUserId: number): Promise<TeamAgentCandidate[]> {
    await this.requireTeam(this.pool, teamId, actorUserId)
    const result = await this.pool.query<DaemonAgentEvidence>(
      `SELECT d.daemon_id, d.hostname, d.alias, d.status, d.agents, d.collaboration_capabilities, b.team_id
       FROM daemons d
       LEFT JOIN collaboration_team_daemon_bindings b ON b.daemon_id = d.daemon_id
       WHERE d.user_id = $1 ORDER BY d.hostname, d.daemon_id`,
      [actorUserId],
    )
    return result.rows.flatMap(daemon => offeredProviders(daemon.agents)
      .map(provider => candidateForProvider(daemon, provider, teamId, this.externalEnabledForTeam(teamId))))
  }

  async listMyAgentCandidates(actorUserId: number): Promise<TeamAgentCandidate[]> {
    await requireTeamAccess(this.pool, actorUserId)
    const result = await this.pool.query<DaemonAgentEvidence>(
      `SELECT d.daemon_id, d.hostname, d.alias, d.status, d.agents, d.collaboration_capabilities, b.team_id
       FROM daemons d
       LEFT JOIN collaboration_team_daemon_bindings b ON b.daemon_id = d.daemon_id
       WHERE d.user_id = $1 ORDER BY d.hostname, d.daemon_id`,
      [actorUserId],
    )
    return result.rows.flatMap(daemon => offeredProviders(daemon.agents)
      .map(provider => candidateForProvider(daemon, provider, '', this.externalEnabledForTeam(daemon.team_id ?? ''))))
  }

  async listAgentOffers(teamId: string, actorUserId: number): Promise<CollaborationAgentOfferView[]> {
    await this.requireTeam(this.pool, teamId, actorUserId)
    const result = await this.pool.query(
      `SELECT o.*, d.hostname, d.alias, d.status, d.agents, d.collaboration_capabilities, b.team_id AS occupied_team_id, owner.team_enabled AS owner_team_enabled,
         CASE WHEN o.role_name IS NOT NULL THEN (
           SELECT COUNT(*)::int FROM collaboration_session_agent_bindings ab
           JOIN collaboration_sessions s ON s.team_session_id=ab.team_session_id
           WHERE ab.offer_id=o.offer_id AND ab.state='active' AND s.state='active'
         ) END AS active_group_count
       FROM team_agent_offers o
       JOIN users owner ON owner.id = o.owner_user_id
       JOIN daemons d ON d.daemon_id = o.daemon_id
       LEFT JOIN collaboration_team_daemon_bindings b ON b.daemon_id = o.daemon_id
       WHERE o.team_id = $1 ORDER BY o.created_at ASC`,
      [teamId],
    )
    return result.rows.map(row => this.offerView(row))
  }

  async addAgentOffer(input: {
    teamId: string
    actorUserId: number
    daemonId: string
    provider: TeamProvider
    runtimeProfileId: string | null
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationAgentOfferView> {
    return this.idempotent(input.actorUserId, `team.offer.add:${input.teamId}`, input.requestId, {
      daemon_id: input.daemonId,
      provider: input.provider,
      runtime_profile_id: input.runtimeProfileId,
      expected_revision: input.expectedRevision,
    }, async client => {
      const team = await this.requireTeam(client, input.teamId, input.actorUserId, { write: true, lock: true })
      this.expectRevision(team.revision, input.expectedRevision)
      const daemonResult = await client.query<DaemonAgentEvidence & { user_id: number }>(
        `SELECT daemon_id, hostname, alias, status, agents, collaboration_capabilities, user_id FROM daemons
         WHERE daemon_id = $1 AND user_id = $2 FOR UPDATE`,
        [input.daemonId, input.actorUserId],
      )
      const daemon = daemonResult.rows[0]
      if (!daemon) throw new TeamRepositoryError('team_not_found', 'daemon not found')
      const evidence = candidateForProvider(daemon, input.provider, input.teamId, this.externalEnabledForTeam(input.teamId))
      if (!evidence.installed) {
        throw new TeamRepositoryError('capability_not_supported', 'provider is not installed on this daemon')
      }
      await client.query(
        `INSERT INTO collaboration_team_daemon_bindings (daemon_id, team_id, owner_user_id)
         VALUES ($1, $2, $3) ON CONFLICT (daemon_id) DO NOTHING`,
        [input.daemonId, input.teamId, input.actorUserId],
      )
      const binding = await client.query<{ team_id: string; owner_user_id: number }>(
        `SELECT team_id, owner_user_id FROM collaboration_team_daemon_bindings
         WHERE daemon_id = $1 FOR UPDATE`,
        [input.daemonId],
      )
      if (binding.rows[0]?.team_id !== input.teamId || binding.rows[0]?.owner_user_id !== input.actorUserId) {
        throw new TeamRepositoryError('daemon_team_conflict', 'daemon is already associated with another team')
      }
      const existing = await client.query(
        `SELECT o.*, d.hostname, d.alias, d.status, d.agents, d.collaboration_capabilities, b.team_id AS occupied_team_id, owner.team_enabled AS owner_team_enabled
         FROM team_agent_offers o
         JOIN users owner ON owner.id = o.owner_user_id
         JOIN daemons d ON d.daemon_id = o.daemon_id
         LEFT JOIN collaboration_team_daemon_bindings b ON b.daemon_id = o.daemon_id
         WHERE o.team_id = $1 AND o.owner_user_id = $2 AND o.daemon_id = $3
           AND o.provider = $4 AND COALESCE(o.runtime_profile_id, '') = COALESCE($5, '')
           AND o.slot_kind='default' AND o.state = 'active' FOR UPDATE OF o`,
        [input.teamId, input.actorUserId, input.daemonId, input.provider, input.runtimeProfileId],
      )
      if (existing.rows[0]) return this.offerView(existing.rows[0])
      // requireTeam locked the team, including simultaneous offers from other members.
      const limit=(await accountQuota(client,Number(team.creator_user_id))).enforced.maxAgentsPerTeam
      if(limit!==null){
        const {rows}=await client.query("SELECT count(*)::int AS used FROM team_agent_offers WHERE team_id=$1 AND state='active'",[input.teamId])
        if(rows[0].used>=limit) throw new TeamRepositoryError('team_agent_quota_exceeded','Team agent limit reached')
      }
      const inserted = await client.query(
        `INSERT INTO team_agent_offers
           (offer_id, team_id, owner_user_id, daemon_id, provider, runtime_profile_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [id('cao_'), input.teamId, input.actorUserId, input.daemonId, input.provider, input.runtimeProfileId],
      )
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [input.teamId],
      )
      return this.offerView({ ...inserted.rows[0], ...daemon, owner_team_enabled: true, occupied_team_id: input.teamId })
    }, async (client, response) => {
      // Only offer-add receipts require current membership here. Terminal
      // leave/dissolve/invitation receipts retain their existing replay contract.
      const team = await client.query(
        `SELECT 1 FROM collaboration_teams WHERE team_id = $1 AND state = 'active' FOR SHARE`, [input.teamId],
      )
      if (!team.rows[0]) throw new TeamRepositoryError('team_not_found', 'team not found')
      const member = await client.query(
        `SELECT role FROM collaboration_team_memberships WHERE team_id = $1 AND user_id = $2 AND state = 'active' FOR SHARE`,
        [input.teamId, input.actorUserId],
      )
      if (member.rows[0]?.role === 'viewer') throw new TeamRepositoryError('team_access_denied', 'read-only team member')
      if (!member.rows[0] || response.owner_user_id !== input.actorUserId) {
        throw new TeamRepositoryError('team_not_found', 'offer not found')
      }
    })
  }

  async rolePrompt(offerId:string,actor:number) {
    const {rows} = await this.pool.query(`SELECT o.team_id,o.revision,p.prompt FROM team_agent_offers o
      LEFT JOIN team_agent_role_prompts p ON p.offer_id=o.offer_id AND p.revision=o.prompt_revision
      WHERE o.offer_id=$1 AND o.owner_user_id=$2 AND o.state='active'`,[offerId,actor])
    if(!rows[0]) throw new TeamRepositoryError('team_not_found','Offer not found')
    await this.requireTeam(this.pool,rows[0].team_id,actor)
    return {prompt:rows[0].prompt??'',revision:Number(rows[0].revision)}
  }

  async saveRole(input:{offerId:string;actorUserId:number;expectedRevision:number;requestId:string;create:boolean;name:string;avatar:string;prompt:string}) {
    const {actorUserId:actor,offerId,create,avatar}=input
    const name=input.name.trim(), prompt=input.prompt.trim()
    const key=name.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ')
    if(!name || [...new Intl.Segmenter('zh',{granularity:'grapheme'}).segment(name)].length>24 ||
      /[@\p{Cc}\p{Cf}]/u.test(name.normalize('NFKC')) || ['所有人','全体成员','all','everyone'].includes(key) ||
      !['layers','shield','flask','pen'].includes(avatar) || !prompt || prompt.length>2000 || prompt.includes('\0'))
      throw new TeamRepositoryError('invalid_request','Invalid role name, avatar or instructions')
    return this.idempotent(actor,`team.role.${create?'add':'edit'}:${offerId}`,input.requestId,input,async client=>{
      const teamId=(await client.query('SELECT team_id FROM team_agent_offers WHERE offer_id=$1 AND owner_user_id=$2',[offerId,actor])).rows[0]?.team_id
      if(!teamId) throw new TeamRepositoryError('team_not_found','Offer not found')
      const team=await this.requireTeam(client,teamId,actor,{write:true,lock:true})
      const src=(await client.query(`SELECT o.*,d.hostname,d.alias,d.status,d.agents,d.collaboration_capabilities,
        b.team_id AS occupied_team_id,p.prompt FROM team_agent_offers o
        JOIN daemons d ON d.daemon_id=o.daemon_id AND d.user_id=o.owner_user_id
        JOIN collaboration_team_daemon_bindings b ON b.daemon_id=d.daemon_id AND b.team_id=o.team_id
        LEFT JOIN team_agent_role_prompts p ON p.offer_id=o.offer_id AND p.revision=o.prompt_revision
        WHERE o.offer_id=$1 AND o.state='active' AND o.owner_user_id=$2 FOR UPDATE OF o`,[offerId,actor])).rows[0]
      if(!src) throw new TeamRepositoryError('team_not_found','Offer not found')
      this.expectRevision(Number(src.revision),input.expectedRevision)
      if(process.env.TEAM_AGENT_ROLES==='off'||!readOnlyQuestionsEnabled(teamId)||src.provider!=='codex'||
        !supportsReadOnlyQuestion(src) || (create && !this.offerView(src).managed_callable))
        throw new TeamRepositoryError('capability_not_supported','Read-only Codex required')
      if((await client.query(`SELECT 1 FROM team_agent_offers WHERE team_id=$1 AND state='active'
        AND role_name_key=$2 AND ($3 OR offer_id<>$4)`,[teamId,key,create,offerId])).rowCount)
        throw new TeamRepositoryError('role_name_taken','Role name already in use')
      let target=offerId
      if(create){
        const cap=(await accountQuota(client,Number(team.creator_user_id))).enforced.maxAgentsPerTeam
        if(cap!==null && (await client.query("SELECT count(*)::int n FROM team_agent_offers WHERE team_id=$1 AND state='active'",[teamId])).rows[0].n>=cap)
          throw new TeamRepositoryError('team_agent_quota_exceeded','Team agent limit reached')
        target=id('cao_')
        await client.query(`INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider,runtime_profile_id,slot_kind)
          VALUES($1,$2,$3,$4,'codex',$5,'role')`,[target,teamId,actor,src.daemon_id,src.runtime_profile_id])
      }else{
        const busy=await client.query(`SELECT 1 FROM collaboration_calls WHERE offer_id=$1 AND state IN ('pending','dispatched','accepted','uncertain')
          UNION ALL SELECT 1 FROM collaboration_runs WHERE (participant_offer_ids ? $1 OR coordinator_offer_id=$1)
          AND state IN ('ready','running','paused','blocked','waiting_input') LIMIT 1`,[target])
        if(busy.rowCount)throw new TeamRepositoryError('role_busy','Role is in use')
        if(prompt!==src.prompt && !src.collaboration_capabilities?.includes('team_codex_context_fresh_v1') &&
          (await client.query("SELECT 1 FROM collaboration_session_agent_bindings WHERE offer_id=$1 AND state='active' AND native_session_id IS NOT NULL",[target])).rowCount)
          throw new TeamRepositoryError('capability_not_supported','Update host for fresh Codex context')
      }
      const revision=create?1:Number(src.prompt_revision)+Number(src.prompt!==prompt)
      if(create||prompt!==src.prompt)await client.query('INSERT INTO team_agent_role_prompts(offer_id,revision,prompt) VALUES($1,$2,$3)',[target,revision,prompt])
      const result=await client.query(`UPDATE team_agent_offers SET role_name=$2,role_name_key=$3,avatar_key=$4,
        prompt_revision=$5,revision=revision+$6,updated_at=now() WHERE offer_id=$1 RETURNING *`,[target,name,key,avatar,revision,create?0:1])
      await client.query('UPDATE collaboration_teams SET revision=revision+1,updated_at=now() WHERE team_id=$1',[teamId])
      return this.offerView({...src,...result.rows[0]})
    },async (client,response:CollaborationAgentOfferView)=>{await this.requireTeam(client,response.team_id,actor,{write:true})})
  }

  async revokeAgentOffer(input: {
    offerId: string
    actorUserId: number
    expectedRevision: number
    requestId: string
  }): Promise<CollaborationAgentOfferView> {
    return this.idempotent(input.actorUserId, `team.offer.revoke:${input.offerId}`, input.requestId, {
      expected_revision: input.expectedRevision,
    }, async client => {
      const identity = await client.query<{ team_id: string }>(
        `SELECT team_id FROM team_agent_offers WHERE offer_id = $1 AND owner_user_id = $2`,
        [input.offerId, input.actorUserId],
      )
      if (!identity.rows[0]) throw new TeamRepositoryError('team_not_found', 'offer not found')
      // Session creation and membership revocation also lock Team before offer.
      await this.requireTeam(client, identity.rows[0].team_id, input.actorUserId, { write: true, lock: true })
      const result = await client.query(
        `SELECT o.*, d.hostname, d.status, d.agents, d.collaboration_capabilities, b.team_id AS occupied_team_id, owner.team_enabled AS owner_team_enabled
         FROM team_agent_offers o
         JOIN users owner ON owner.id = o.owner_user_id
         JOIN daemons d ON d.daemon_id = o.daemon_id
         LEFT JOIN collaboration_team_daemon_bindings b ON b.daemon_id = o.daemon_id
         WHERE o.offer_id = $1 FOR UPDATE OF o`,
        [input.offerId],
      )
      await client.query(
        `UPDATE collaboration_session_agent_bindings
         SET state = 'unavailable', revision = revision + 1, updated_at = NOW(), removed_at = NOW()
         WHERE offer_id = $1 AND state = 'active'`,
        [input.offerId],
      )
      const offer = result.rows[0]
      if (!offer) throw new TeamRepositoryError('team_not_found', 'offer not found')
      if (Number(offer.owner_user_id) !== input.actorUserId) {
        throw new TeamRepositoryError('team_not_found', 'offer not found')
      }
      if (offer.state === 'revoked') return this.offerView(offer)
      this.expectRevision(Number(offer.revision), input.expectedRevision)
      const updated = await client.query(
        `UPDATE team_agent_offers
         SET state = 'revoked', revision = revision + 1, updated_at = NOW(), revoked_at = NOW()
         WHERE offer_id = $1 RETURNING *`,
        [input.offerId],
      )
      await this.releaseDaemonBindingIfUnused(client, offer.daemon_id, offer.team_id)
      await client.query(
        `UPDATE collaboration_teams SET revision = revision + 1, updated_at = NOW() WHERE team_id = $1`,
        [offer.team_id],
      )
      return this.offerView({ ...offer, ...updated.rows[0] })
    })
  }

  private async revokeOwnerOffers(client: Queryable, teamId: string, ownerUserId: number): Promise<void> {
    const revoked = await client.query<{ daemon_id: string; offer_id: string }>(
      `UPDATE team_agent_offers
       SET state = 'revoked', revision = revision + 1, updated_at = NOW(), revoked_at = NOW()
       WHERE team_id = $1 AND owner_user_id = $2 AND state = 'active'
       RETURNING daemon_id, offer_id`,
      [teamId, ownerUserId],
    )
    const offerIds = revoked.rows.map(row => row.offer_id)
    if (offerIds.length > 0) {
      await client.query(
        `UPDATE collaboration_session_agent_bindings
         SET state = 'unavailable', revision = revision + 1, updated_at = NOW(), removed_at = NOW()
         WHERE offer_id = ANY($1::text[]) AND state = 'active'`,
        [offerIds],
      )
    }
    for (const daemonId of new Set(revoked.rows.map(row => row.daemon_id))) {
      await this.releaseDaemonBindingIfUnused(client, daemonId, teamId)
    }
  }

  private async releaseTaskHolders(client: Queryable, teamId: string, userId: number): Promise<void> {
    await client.query(
      `WITH released AS (
         UPDATE team_task_holders h
         SET state = 'released', revision = h.revision + 1, updated_at = NOW(), released_at = NOW()
         FROM team_tasks t
         WHERE h.task_id = t.task_id AND t.team_id = $1 AND h.user_id = $2 AND h.state = 'active'
         RETURNING h.task_id
       )
       UPDATE team_tasks t
       SET revision = t.revision + 1, updated_at = NOW()
       FROM released WHERE t.task_id = released.task_id`,
      [teamId, userId],
    )
  }

  private async releaseDaemonBindingIfUnused(client: Queryable, daemonId: string, teamId: string): Promise<void> {
    await client.query(
      `DELETE FROM collaboration_team_daemon_bindings b
       WHERE b.daemon_id = $1 AND b.team_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM team_agent_offers o
           WHERE o.daemon_id = b.daemon_id AND o.team_id = b.team_id AND o.state = 'active'
         )`,
      [daemonId, teamId],
    )
  }

  private teamView(row: any): CollaborationTeamView {
    return {
      id: row.team_id,
      ...(row.owner_policy ? {agent_limit: quotaEnforcementMode()==='enforce'
        ? effectiveLimits(row.owner_policy.policy,row.owner_policy.plan,row.owner_policy.whitelist).maxAgentsPerTeam : null} : {}),
      name: row.name,
      description: row.description ?? '',
      creator_user_id: Number(row.creator_user_id),
      state: row.state,
      revision: Number(row.revision),
      member_count: Number(row.member_count ?? 0),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    }
  }

  private async membershipView(client: Queryable, row: any): Promise<CollaborationMembershipView> {
    const user = await client.query<{ display_name: string | null; email: string }>(
      `SELECT display_name, email FROM users WHERE id = $1`,
      [row.user_id],
    )
    return this.membershipViewFromJoined({ ...row, ...user.rows[0] })
  }

  private membershipViewFromJoined(row: any): CollaborationMembershipView {
    return {
      id: row.membership_id,
      role: row.role ?? 'member',
      team_id: row.team_id,
      user_id: Number(row.user_id),
      state: row.state,
      revision: Number(row.revision),
      display_label: maskedLabel(row.display_name ?? null, row.email),
      joined_at: iso(row.joined_at),
      ended_at: nullableIso(row.ended_at ?? null),
    }
  }

  private invitationView(row: any): CollaborationInvitationView {
    return {
      id: row.invitation_id,
      role: row.role ?? 'member',
      team_id: row.team_id,
      invited_by_user_id: Number(row.invited_by_user_id),
      recipient_user_id: row.recipient_user_id === null ? null : Number(row.recipient_user_id),
      recipient_email: row.recipient_email,
      ...(row.team_name ? { team_name: row.team_name } : {}),
      ...(row.inviter_email ? {
        invited_by_label: maskedLabel(row.inviter_display_name ?? null, row.inviter_email),
      } : {}),
      state: row.state,
      revision: Number(row.revision),
      expires_at: iso(row.expires_at),
      created_at: iso(row.created_at),
    }
  }

  private offerView(row: any): CollaborationAgentOfferView {
    const candidate = candidateForProvider({
      daemon_id: row.daemon_id,
      hostname: row.hostname ?? null,
      status: row.status,
      agents: row.agents,
      collaboration_capabilities: row.collaboration_capabilities,
      team_id: row.occupied_team_id ?? null,
    }, row.provider, row.team_id, this.externalEnabledForTeam(row.team_id))
    return {
      id: row.offer_id,
      team_id: row.team_id,
      owner_user_id: Number(row.owner_user_id),
      daemon_id: row.daemon_id,
      host_display_name: row.state === 'active' ? row.alias?.trim() || row.hostname?.trim() || null : null,
      provider: row.provider,
      ...(row.active_group_count != null ? {active_group_count:Number(row.active_group_count)} : {}),
      ...(row.role_name ? {role:{name:row.role_name,avatar:row.avatar_key,revision:Number(row.prompt_revision)}} : {}),
      runtime_profile_id: row.runtime_profile_id,
      capability_revision: Number(row.capability_revision),
      state: row.state,
      revision: Number(row.revision),
      availability: row.owner_team_enabled === false ? 'access_disabled' : candidate.availability,
      installed: candidate.installed,
      online: candidate.online,
      managed_callable: row.owner_team_enabled !== false && candidate.managed_callable,
      dispatch_supported: candidate.dispatch_supported,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    }
  }
}

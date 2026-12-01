import type pg from 'pg'

// These expressions are internal column references or query placeholders.
// Both personal dispatch and navigation use the same definition of an active binding.
function managedConversations(nativeSession: string, owner: string): string {
  return `SELECT conversation.team_session_id, conversation.team_id, conversation.state
    FROM collaboration_session_agent_bindings binding
    JOIN collaboration_sessions conversation ON conversation.team_session_id = binding.team_session_id
    WHERE binding.native_session_id = ${nativeSession} AND binding.owner_user_id = ${owner}
      AND binding.state = 'active' AND conversation.state IN ('active', 'paused')
    UNION ALL
    SELECT conversation.team_session_id, conversation.team_id, conversation.state
    FROM collaboration_calls call
    JOIN team_agent_offers offer ON offer.offer_id = call.offer_id
    JOIN collaboration_session_agent_bindings binding ON binding.binding_id = call.binding_id
    JOIN collaboration_sessions conversation ON conversation.team_session_id = call.team_session_id
    WHERE call.native_session_id = ${nativeSession} AND offer.owner_user_id = ${owner}
      AND call.code_workspace IS NOT NULL AND binding.state = 'active' AND conversation.state IN ('active', 'paused')`
}

export async function isCollaborationManagedSession(
  pool: Pick<pg.Pool, 'query'>,
  userId: number,
  sessionId: string,
): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM (${managedConversations('$1', '$2')}) managed LIMIT 1`, [sessionId, userId])
  return Boolean(result.rows[0])
}

// Correlated to the owned personal session row (s). Two different active groups
// leave the personal history read-only without guessing a navigation destination.
export const personalTeamBindingSQL = `(
  SELECT CASE WHEN candidate.group_count = 1 AND EXISTS (
    SELECT 1 FROM collaboration_teams team
    JOIN collaboration_team_memberships member ON member.team_id = team.team_id
    JOIN collaboration_session_participants participant ON participant.team_session_id = candidate.team_session_id
      AND participant.user_id = member.user_id
    JOIN users actor ON actor.id = member.user_id
    WHERE team.team_id = candidate.team_id AND team.state = 'active'
      AND member.user_id = s.user_id AND member.state = 'active' AND participant.state = 'active' AND actor.team_enabled
  ) THEN jsonb_build_object('state', candidate.state, 'target', jsonb_build_object(
    'team_id', candidate.team_id, 'team_session_id', candidate.team_session_id))
    ELSE jsonb_build_object('state', 'restricted', 'target', NULL) END
  FROM (
    SELECT distinct_group.*, count(*) OVER () AS group_count FROM (
      SELECT DISTINCT managed.* FROM (${managedConversations('s.session_id', 's.user_id')}) managed LIMIT 2
    ) distinct_group
  ) candidate
  LIMIT 1
)`

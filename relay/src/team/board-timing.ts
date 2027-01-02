import type pg from 'pg'
import { requireTeamAccess } from './access.js'
import { TeamRepositoryError } from './repository.js'

// E supplies the actor from the verified token and the live pilot policy.
// The task and session must still belong together. Never return native IDs.
export async function boardTiming(
  pool: pg.Pool,
  actor: number,
  team: string,
  task: string,
  allowed: (actor: number, team: string, daemon: string) => Promise<boolean>,
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await requireTeamAccess(client, actor, true)
    const scope = await client.query(
      `SELECT 1 FROM collaboration_teams t
 JOIN collaboration_team_memberships m ON m.team_id=t.team_id AND m.user_id=$1 AND m.state='active'
 JOIN team_tasks k ON k.team_id=t.team_id AND k.task_id=$3 AND k.state<>'deleted'
 WHERE t.team_id=$2 AND t.state='active' FOR SHARE OF t,m,k`,
      [actor, team, task],
    )
    if (!scope.rowCount) throw new TeamRepositoryError('team_not_found', 'task unavailable')
    const { rows } = await client.query<{
      daemon_id: string
      team_session_id: string
      call_id: string
      accepted_at: Date | null
      finished_at: Date | null
    }>(
      `
 SELECT o.daemon_id,c.team_session_id,c.call_id,c.accepted_at,c.finished_at
 FROM collaboration_sessions s
 JOIN collaboration_session_participants p ON p.team_session_id=s.team_session_id AND p.user_id=$1 AND p.state='active'
 JOIN collaboration_calls c ON c.team_session_id=s.team_session_id
 JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.team_id=s.team_id
 WHERE s.team_id=$2 AND c.task_id=$3
 ORDER BY c.created_at DESC,c.call_id DESC LIMIT 500 FOR SHARE OF s,p`,
      [actor, team, task],
    )
    for (const daemon of new Set(rows.map((r) => r.daemon_id))) {
      if (!(await allowed(actor, team, daemon)))
        throw new TeamRepositoryError('team_access_denied', 'board unavailable')
    }
    await client.query('COMMIT')
    return rows.map(({ daemon_id, ...timing }) => timing)
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

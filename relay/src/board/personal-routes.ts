import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { actor, personalBoardScope } from '../pilot/routes.js'
import { historySessionSQL } from '../session-history/postgres-reader.js'
import { visibleDesktopSession } from '../session-lifecycle/visibility.js'
import { personalTeamBindingSQL } from '../team/personal-session-binding.js'

// Same visibility gates as personal history, plus active, unarchived roots only.
// Never join project buckets or derive pagination from an account-wide count.
const page = `SELECT s.id::text AS board_row, s.session_id, s.daemon_id, s.source,
  s.agent_type, s.status, s.title, s.last_activity_at, s.turn_started_at
 FROM sessions s
 WHERE s.daemon_id = ANY($2::text[]) AND s.source = ANY($3::text[])
   AND s.source IN ('terminal','daemon') AND s.daemon_id <> 'app-review-demo-host'
   AND s.session_id NOT LIKE 'app-review-demo-%'
   AND ${historySessionSQL('s', '$1')} AND ${visibleDesktopSession('s')}
   AND NOT s.is_subagent AND s.archived_at IS NULL
   AND NOT EXISTS (SELECT FROM deleted_sessions x WHERE x.session_id=s.session_id)
   AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.user_id=$1
     AND a.session_id=s.session_id AND a.state='denied')
   AND ${personalTeamBindingSQL} IS NULL
 ORDER BY coalesce(s.last_activity_at,s.created_at) DESC NULLS LAST,s.id DESC LIMIT 101`

export function registerPersonalBoard(app: FastifyInstance, pool: pg.Pool) {
  app.get('/api/pilot/board/personal', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const deny = () => reply.code(404).send()
    try {
      const user = await actor(req, pool)
      if (!user) return deny()
      const scope = await personalBoardScope(pool, user)
      if (!scope || !scope.hosts.length || !scope.sources.length) return deny()
      const { rows } = await pool.query(page, [user, scope.hosts, scope.sources])
      if ((await actor(req, pool)) !== user || !(await personalBoardScope(pool, user, scope))) return deny()
      return {
        userId: user,
        revision: scope.revision,
        sessions: rows.slice(0, 100),
        has_more: rows.length > 100,
      }
    } catch {
      return reply.code(503).send()
    }
  })
}

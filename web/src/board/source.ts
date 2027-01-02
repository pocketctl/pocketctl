import { scopeKey, validScope, scopedPersonal } from './access'
import type { Meter, WorkLink } from './meter'
import { sessionRow, type WorkspaceReader } from './workspace'
import {
  organizationRequest,
  listProjects,
  listOrganizedSessions,
  getSessionSummary,
} from '../services/sessionOrganization'
import {
  listTeamTasks,
  listTeamSessions,
  listTeamCalls,
  listTeamEvents,
  listTeamMembers,
  getTeamSession,
} from '../services/teamClient'
import { getTaskPlanExecution } from '../services/teamPlanClient'
import { locate, type OriginItem } from './target'
import { listAttentionInbox } from '../services/attentionInboxClient'
import {
  active,
  distinct,
  key,
  type Evidence,
  type Item,
  type Room,
  type Snapshot,
  type Timing,
} from './model'

function deny(): never {
  throw Object.assign(Error(), { status: 403 })
}

// Never use the account-wide project, summary, workspace or inbox readers here.
async function personalPage(g: Grant) {
  if (!scopedPersonal(g)) deny()
  const page = await organizationRequest<{
    userId: number
    revision: string
    has_more: boolean
    sessions: {
      session_id: string
      daemon_id: string
      board_row: string
      source: string
      agent_type: string | null
      status: string
      title?: string
      last_activity_at?: string
      turn_started_at?: string
    }[]
  }>('/api/pilot/board/personal', { signal: AbortSignal.timeout(8000) })
  if (
    page?.userId !== g.userId ||
    page.revision !== g.revision ||
    typeof page.has_more !== 'boolean' ||
    !Array.isArray(page.sessions) ||
    page.sessions.length > 100 ||
    !scopedPersonal(g)
  )
    deny()
  const sessions = page.sessions.map((s) => {
    if (
      !s?.session_id ||
      !g.hosts.includes(s.daemon_id) ||
      !['terminal', 'daemon'].includes(s.source) ||
      typeof s.board_row !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(s.board_row)
    )
      deny()
    return {
      session_id: s.session_id,
      daemon_id: s.daemon_id,
      source: s.source,
      boardRow: s.board_row,
      title: s.title,
      agent_type: s.agent_type || '',
      status: s.status,
      last_activity_at: s.last_activity_at,
      turn_started_at: s.turn_started_at,
    }
  })
  return { sessions, more: page.has_more }
}

/** E supplies current server-confirmed scope. No grant or unknown scope = closed. */
export interface Grant {
  userId: number
  hosts: string[]
  allow: string[]
  revision: string
  personal: boolean
  personalBoard?: boolean
  personalBoardKey?: string
  personalBoardExpiresAt?: number
  teams: { id: string; stats: boolean }[]
}
export interface BoardSource {
  read: (expanded?: string) => Promise<Snapshot>
  verify: (item: Item) => Promise<Awaited<ReturnType<typeof locate>> | 'list'>
  session: (id: string, team?: string, host?: string, row?: string) => Promise<boolean>
}
export interface Extensions {
  personalTiming?: (host: string, id: string, row: string) => Promise<Meter>
  links?: () => Promise<WorkLink[] | { links: WorkLink[]; partial: boolean }>
  timing?: (team: string, task: string) => Promise<Timing[]>
  workspace?: () => WorkspaceReader
  evidence?: (
    userId: number,
    team: string,
    task: string,
  ) => Promise<{ userId: number; team: string; task: string; refs: Evidence[] }>
}
// No cache crosses a read or identity. At most four task workers can run.
async function each<T>(items: T[], work: (value: T) => Promise<void>) {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) await work(items[next++])
    }),
  )
}
export function boardSource(
  authorize: () => Promise<Grant | null>,
  actor: () => number | undefined,
  extensions: Extensions = {},
): BoardSource {
  async function grant() {
    const g = await authorize()
    if (!validScope(g) || !g.allow.includes('board.read') || g.userId !== actor())
      throw Object.assign(new Error(), { status: 403 })
    if (!g.personal && !g.teams.length && !scopedPersonal(g))
      throw Object.assign(new Error(), { status: 403, code: 'board_scope' })
    return g
  }
  return {
    async verify(item) {
      const g = await grant()
      if (!g.personal || !active(item) || !g.hosts.includes(item.daemon.id)) return
      if (!g.allow.includes('continuity.read')) return 'list'
      const i: OriginItem = item
      if (!i.source_event_id || !i.source_event_key || !i.request_turn_id) return 'list'
      return locate(i, g.userId)
    },
    async session(id, team, host, row) {
      const g = await grant()
      if (team) {
        if (!g.teams.some((t) => t.id === team)) return false
        const s = await getTeamSession(id)
        return s.id === id && s.team_id === team && scopeKey(await grant()) === scopeKey(g)
      }
      if (!host || !g.hosts.includes(host)) return false
      if (!g.personal) {
        if (!row || !scopedPersonal(g)) return false
        const page = await personalPage(g)
        return (
          page.sessions.some((s) => s.session_id === id && s.daemon_id === host && s.boardRow === row) &&
          scopeKey(await grant()) === scopeKey(g) &&
          scopedPersonal(g)
        )
      }
      const s = await getSessionSummary(id)
      return (
        actor() === g.userId &&
        s.user_id === g.userId &&
        s.session_id === id &&
        s.daemon_id === host &&
        !s.team_binding &&
        (!row || sessionRow(s, g.userId, host, id) === row) &&
        scopeKey(await grant()) === scopeKey(g)
      )
    },
    async read(expanded = '') {
      const g = await grant()
      const data: Snapshot = { personal: [], items: [], tasks: [], names: new Map(), stats: [], gaps: [] }
      const gaps = new Set<string>()
      const restricted = scopedPersonal(g)
      let rejected = false
      async function optional<T>(area: string, fn: () => Promise<T>) {
        if (rejected || actor() !== g.userId) throw Object.assign(new Error(), { status: 403 })
        try {
          return await fn()
        } catch (e) {
          const status = (e as { status?: number })?.status
          // A standalone file review may have no Workspace. This exception
          // applies only to discovery, never a previously scoped endpoint.
          if (area === 'workspaceList' && (status === 403 || status === 404)) {
            gaps.add('evidence')
            return undefined
          }
          if (
            status === 401 ||
            status === 403 ||
            (status === 404 && ['calls', 'tools', 'time', 'evidence'].includes(area))
          ) {
            rejected = true
            throw e
          }
          gaps.add(area === 'workspaceList' ? 'workspaceReadError' : area)
          return undefined
        }
      }
      if (restricted) {
        const page = await personalPage(g)
        data.restrictedUntil = g.personalBoardExpiresAt
        data.personal = page.sessions
        gaps.add('restricted')
        if (page.more) gaps.add('sessions')
      } else if (g.personal) {
        const projects = await optional('sessions', () => listProjects())
        await each(['ungrouped', ...(projects?.projects.map((p) => p.id) || [])], async (bucket) => {
          const page = await optional('sessions', () =>
            listOrganizedSessions({ view: 'active', bucket, limit: 100 }),
          )
          if (page?.has_more || page?.next_cursor) gaps.add('sessions')
          if (page)
            data.personal.push(
              ...page.sessions
                .filter((s) => g.hosts.includes(s.daemon_id) && (s.user_id == null || s.user_id === g.userId))
                .map((s) => ({
                  ...s,
                  boardRow:
                    typeof s.board_row === 'string' && /^[1-9]\d*$/.test(s.board_row)
                      ? s.board_row
                      : undefined,
                  resources: undefined,
                  links: undefined,
                  meter: undefined,
                })),
            )
        })
        data.personal = distinct(data.personal, (s) => key(s.daemon_id, s.session_id))
      }
      if (restricted || g.personal) {
        const summaries = new Map<string, ReturnType<typeof getSessionSummary>>()
        function summary(id: string) {
          if (restricted) deny()
          if (!summaries.has(id)) summaries.set(id, getSessionSummary(id))
          return summaries.get(id)!
        }
        if (!restricted && extensions.workspace && g.allow.includes('workspace.read')) {
          const client = extensions.workspace()
          const bindings = await optional('workspaceList', () => client.list())
          const selected = (bindings || []).filter((b) =>
            data.personal.some(
              (s) => s.daemon_id === b.daemon_id && s.session_id === b.session_id && !s.team_binding,
            ),
          )
          if (selected.length > 4) gaps.add('evidence')
          await each(selected.slice(0, 4), async (b) => {
            const s = data.personal.find((s) => s.daemon_id === b.daemon_id && s.session_id === b.session_id)!
            if (!b.row || !b.workspace_id) {
              gaps.add('evidence')
              return
            }
            const info = await optional('evidence', () => summary(s.session_id))
            if (
              !info ||
              sessionRow(info, g.userId, s.daemon_id, s.session_id) !== b.row ||
              (s.boardRow && s.boardRow !== b.row) ||
              ('id' in s && String(s.id) !== b.row)
            ) {
              gaps.add('evidence')
              return
            }
            const result = await optional('evidence', () =>
              client.inspect(b, g.userId, g.allow.includes('verify.read')),
            )
            if (!result || result.partial) gaps.add('evidence')
            if (result) {
              s.boardRow = b.row
              s.resources = [...(s.resources || []), ...result.refs]
            }
          })
        }
        const roots = data.personal.filter(
          (s) =>
            !s.session_id.startsWith('app-review-demo-') &&
            s.daemon_id !== 'app-review-demo-host' &&
            !s.team_binding &&
            !s.team_id &&
            !s.team_session_id &&
            !s.shared &&
            !s.share_id &&
            !s.archived_at &&
            !s.is_subagent,
        )
        // Organized sessions may omit the decimal row. Resolve only endpoints
        // already present in this read, using the shared summary cache.
        const linkedRoots = new Set<(typeof roots)[number]>()
        if (extensions.links && roots.length > 1 && (!restricted || g.allow.includes('handoff.read'))) {
          const response = await optional('evidence', extensions.links)
          const links = Array.isArray(response) ? response : (response?.links ?? [])
          if (!Array.isArray(response) && response?.partial) gaps.add('evidence')
          const find = (p: WorkLink['target']) =>
            roots.find((s) => s.session_id === p?.session_id && s.daemon_id === p.daemon_id)
          const candidates = links.slice(0, 8).filter((link) => {
            if (link.userId !== g.userId || !link.request_id || link.revision !== g.revision) return false
            if (!find(link.source) || !find(link.target) || find(link.source) === find(link.target))
              return false
            if (
              links.some(
                (other) =>
                  other.request_id === link.request_id && JSON.stringify(other) !== JSON.stringify(link),
              )
            )
              return false
            if (link.review_scope !== undefined)
              return (
                link.mode === 'review' &&
                link.phase === 'accepted' &&
                ['files', 'material_only'].includes(link.review_scope) &&
                !link.workspace_id &&
                !link.snapshot_id
              )
            return find(link.source)?.resources?.some(
              (e) =>
                e.workspace &&
                e.workspace.id === link.workspace_id &&
                e.workspace.requirement === link.requirement_ref &&
                e.workspace.revision === link.revision,
            )
          })
          if (links.length > 8) gaps.add('evidence')
          const endpoints = distinct(
            candidates.flatMap((l) => [find(l.source)!, find(l.target)!]),
            (s) => key(s.daemon_id, s.session_id),
          )
          await each(endpoints, async (s) => {
            if (s.boardRow) return
            const live = await optional('evidence', () => summary(s.session_id))
            if (live) s.boardRow = sessionRow(live, g.userId, s.daemon_id, s.session_id)
          })
          for (const link of candidates) {
            const main = find(link.source)!,
              target = find(link.target)!
            if (
              !main.boardRow ||
              !target.boardRow ||
              main.boardRow !== link.source.row ||
              target.boardRow !== link.target.row
            )
              continue
            main.links = distinct([...(main.links ?? []), link], (l) => l.request_id)
            linkedRoots.add(main)
            linkedRoots.add(target)
          }
        }
        if (extensions.personalTiming) {
          const priority = (s: (typeof roots)[number]) =>
            key('personal', s.daemon_id, s.session_id) === expanded
              ? 3
              : linkedRoots.has(s) || s.resources
                ? 2
                : s.boardRow
                  ? 1
                  : 0
          const selected = roots
            .filter(priority)
            .sort((a, b) => priority(b) - priority(a))
            .slice(0, 4)
          if (selected.length < roots.length) gaps.add('time')
          await each(selected, async (s) => {
            if (!s.boardRow) {
              const live = await optional('time', () => summary(s.session_id))
              if (live) s.boardRow = sessionRow(live, g.userId, s.daemon_id, s.session_id)
            }
            const row = s.boardRow
            if (!row) {
              gaps.add('time')
              return
            }
            const m = await optional('time', async () => {
              try {
                return await extensions.personalTiming!(s.daemon_id, s.session_id, row)
              } catch (error) {
                // An empty personal root may lack timing authority. Its visibility
                // must still survive the closing page check. Never relax Team reads.
                if (!restricted || (error as { status?: number })?.status !== 404) throw error
                gaps.add('time')
              }
            })
            if (!m) return
            if (
              m.userId !== g.userId ||
              m.row !== row ||
              m.daemon_id !== s.daemon_id ||
              m.session_id !== s.session_id
            )
              throw Object.assign(Error(), { status: 403 })
            if (m.partial || m.truncated) gaps.add('time')
            s.meter = m
          })
        }
      }
      if (g.personal) {
        const inbox = await optional('inbox', () =>
          listAttentionInbox({
            scope: { type: 'global' },
            states: ['open', 'snoozed', 'submitting', 'result_unknown'],
            limit: 50,
          }),
        )
        if (!inbox?.capabilities.enabled || inbox.capabilities.mode === 'off') gaps.add('inbox')
        else {
          if (inbox.next_cursor) gaps.add('inbox')
          data.items = distinct(inbox.items, (i) => i.item_id).filter(
            (i) =>
              g.hosts.includes(i.daemon.id) &&
              active(i) &&
              inbox.capabilities.providers[i.provider]?.projection,
          )
        }
      }
      for (const team of distinct(g.teams, (t) => t.id)) {
        const id = team.id
        const tasks = await optional('tasks', () => listTeamTasks(id, false))
        if (!tasks) continue
        const sessions = await optional('sessions', () => listTeamSessions(id))
        const members = await optional('members', () => listTeamMembers(id))
        for (const m of members || [])
          if (m.team_id === id && m.state === 'active')
            data.names.set(key(id, m.user_id), m.display_label + ' #' + m.user_id)
        if (team.stats && g.allow.includes('team.stats')) data.stats.push(id)
        const visible = distinct(
          tasks.filter((t) => t.team_id === id && t.state !== 'deleted'),
          (t) => t.id,
        )
        if (visible.length > 40) gaps.add('tasks')
        const roomReads = new Map<string, Promise<Room | undefined>>()
        async function readRoom(session: Room['session']): Promise<Room | undefined> {
          const calls = await optional('calls', () => listTeamCalls(session.id))
          if (!calls) return
          if (calls.length >= 100) gaps.add('calls')
          const page = await optional('tools', () =>
            listTeamEvents(session.id, Math.max(0, session.latest_event_seq - 100), 100),
          )
          if (
            session.latest_event_seq > 100 ||
            page?.next_cursor != null ||
            page?.reset_required ||
            page?.retained_after_seq
          )
            gaps.add('tools')
          return { session, calls, events: page && !page.reset_required ? page.events : [] }
        }
        await each(visible.slice(0, 40), async (task) => {
          const rooms: Room[] = []
          const plan = await optional('attempts', () => getTaskPlanExecution(task.id))
          if (plan && plan.task_id !== task.id) throw new Error()
          const times = extensions.timing
            ? await optional('time', () => extensions.timing!(id, task.id))
            : undefined
          if (!times || times.length >= 500) gaps.add('time')
          // Group chat sessions can contain calls for multiple tasks. Only an explicit
          // attempt or a server-qualified call link can attribute work to this task.
          for (const session of distinct(
            (sessions || []).filter((s) => s.team_id === id && task.session_ids.includes(s.id)),
            (s) => s.id,
          )) {
            if (!roomReads.has(session.id)) roomReads.set(session.id, readRoom(session))
            const room = await roomReads.get(session.id)
            if (!room) continue
            const { calls, events } = room
            const linked = calls.filter(
              (c) =>
                plan?.attempts.some((a) => a.call_id === c.id) ||
                times?.some((t) => t.team_session_id === session.id && t.call_id === c.id),
            )
            if (linked.length < calls.length) gaps.add('calls')
            rooms.push({ session, calls: linked, events })
          }
          if (task.session_ids.some((s) => !rooms.some((r) => r.session.id === s))) gaps.add('sessions')
          const packet = extensions.evidence
            ? await optional('evidence', () => extensions.evidence!(g.userId, id, task.id))
            : undefined
          const evidence =
            packet && packet.userId === g.userId && packet.team === id && packet.task === task.id
              ? packet.refs
              : undefined
          if (packet && !evidence) gaps.add('evidence')
          data.tasks.push({ task, plan, rooms, times, evidence })
        })
      }
      if (!data.personal.length && !data.tasks.length && (gaps.has('tasks') || gaps.has('sessions')))
        throw new Error()
      if (restricted && data.personal.length) {
        // The policy can stay unchanged while a row is deleted, reassigned or taken over by a team.
        const check = await personalPage(g)
        const current = new Set(
          check.sessions.map((s) => key(s.daemon_id, s.session_id, s.boardRow, s.source)),
        )
        if (data.personal.some((s) => !current.has(key(s.daemon_id, s.session_id, s.boardRow!, s.source!))))
          deny()
      }
      const latest = await grant()
      if (restricted && !scopedPersonal(latest)) deny()
      if (scopeKey(g) !== scopeKey(latest)) throw Object.assign(new Error(), { status: 409 })
      data.gaps = [...gaps]
      return data
    },
  }
}

import { intervals, measurement, type Meter, type WorkLink } from './meter'
import type { Session } from '../types/session'
import type { TeamTask, TeamSessionSummary, TeamCallSummary, TeamEvent } from '../types/team'
import type { TaskPlanExecution } from '../types/teamPlan'
import type { AttentionInboxItem } from '../types/attentionInbox'

export type Personal = Session & {
  boardRow?: string
  resources?: Evidence[]
  meter?: Meter
  links?: WorkLink[]
  turn_started_at?: string
  team_binding?: unknown
  team_id?: string
  team_session_id?: string
  shared?: boolean
  share_id?: string
  archived_at?: string
}
export type Item = Pick<
  AttentionInboxItem,
  'item_id' | 'revision' | 'session' | 'daemon' | 'request_id' | 'kind' | 'state' | 'expires_at'
>
export interface Room {
  session: TeamSessionSummary
  calls: TeamCallSummary[]
  events: TeamEvent[]
}
export interface Timing {
  call_id: string
  team_session_id: string
  accepted_at: string | null
  finished_at: string | null
}
export interface Evidence {
  source: 'handoff' | 'resource' | 'check' | 'review'
  id: string
  workspace?: {
    id: string
    requirement: string
    revision: string
    snapshot: string
    repo: string
    tree: string
    state: string
    check: string
    receipt?: {
      request: string
      invocation?: string
      action?: string
      call?: string
      start?: string
      end?: string
      native?: string
      relay?: string
    }
    platform?: { pipeline: string; report: string; check: string; at: string }
    truncated?: boolean
    tool?: string
  }
  version?: { branch: string; commit: string; at: string; observed: boolean }
  observation?: {
    tool: string
    platform: string
    pipeline: string
    check?: string
    at?: string
    commit: string
  }
  summary: string
}
export interface TaskData {
  task: TeamTask
  rooms: Room[]
  plan?: TaskPlanExecution
  times?: Timing[]
  evidence?: Evidence[]
}
export interface Snapshot {
  restrictedUntil?: number
  personal: Personal[]
  items: Item[]
  tasks: TaskData[]
  names: Map<string, string>
  gaps: string[]
  stats: string[]
}
export const key = (...parts: (string | number)[]) => JSON.stringify(parts)
export const distinct = <T>(values: T[], id: (value: T) => string) => [
  ...new Map(values.map((v) => [id(v), v])).values(),
]
const unique = <T>(values: T[]) => [...new Set(values)]
export function active(item: Item, now = Date.now()) {
  return (
    ['open', 'snoozed', 'submitting', 'result_unknown'].includes(item.state) &&
    (!item.expires_at || Date.parse(item.expires_at) > now)
  )
}
export function matches(a: Item, b: Item) {
  return (
    active(a) &&
    active(b) &&
    a.item_id === b.item_id &&
    a.revision === b.revision &&
    a.session.id === b.session.id &&
    a.daemon.id === b.daemon.id &&
    a.request_id === b.request_id &&
    a.kind === b.kind &&
    a.state === b.state
  )
}
export type State = 'running' | 'queued' | 'ended' | 'failed' | 'verify' | 'idle' | 'unknown'
function state(raw: string): State {
  if (['running', 'busy', 'retry', 'accepted'].includes(raw)) return 'running'
  if (['pending', 'reserved', 'dispatched'].includes(raw)) return 'queued'
  if (['failed', 'blocked', 'error', 'killed', 'cancelled'].includes(raw)) return 'failed'
  if (['uncertain', 'unknown'].includes(raw)) return 'verify'
  if (['completed', 'exited', 'ended'].includes(raw)) return 'ended'
  return raw === 'idle' ? 'idle' : 'unknown'
}
export interface Row {
  id: string
  title: string
  team?: string
  task?: TeamTask
  people: string[]
  sites: { host: string; agent: string; label: string }[]
  sessions: { id: string; title: string }[]
  items: Item[]
  waiting: boolean
  status: State
  action: string
  updated?: string
  attempts: TaskPlanExecution['attempts'] | undefined
  calls: {
    id: string
    state: string
    session?: string
    site?: string
    start?: string | null
    end?: string | null
    ms?: number
  }[]
  tools: TeamEvent[]
  tokens?: bigint
  ms?: number
  evidence: Evidence[]
  boardRow?: string
  meter?: Meter
  links?: WorkLink[]
  span?: number
  wait?: number
  personalStatus?: string
  turn?: string
  result?: string
}
function teamRow({ task, rooms, plan, times, evidence }: TaskData): Row {
  const attempts = plan && distinct(plan.attempts, (a) => key(a.step_id, a.attempt_id))
  const links = distinct(
    rooms.flatMap(({ session, calls }) => calls.map((c) => ({ session, c }))),
    (x) => x.c.id,
  ).sort((a, b) => Date.parse(b.c.updated_at) - Date.parse(a.c.updated_at))
  const byCall = new Map(links.map((x) => [x.c.id, x]))
  const ids = unique([...(attempts || []).flatMap((a) => (a.call_id ? [a.call_id] : [])), ...byCall.keys()])
  const calls = ids.map((id) => {
    const link = byCall.get(id)
    const stamp = link && times?.find((t) => t.call_id === id && t.team_session_id === link.session.id)
    const start = stamp?.accepted_at,
      end = stamp?.finished_at
    const elapsed = start && end ? Date.parse(end) - Date.parse(start) : NaN
    const binding = link?.session.agent_bindings.find((b) => b.offer_id === link.c.offer_id)
    return {
      id,
      session: link?.session.id,
      site: binding && binding.daemon_id + ' / ' + binding.provider,
      state: link?.c.state || attempts?.find((a) => a.call_id === id)?.call_state || 'unknown',
      start,
      end,
      ms: elapsed >= 0 ? elapsed : undefined,
    }
  })
  const events = distinct(
    rooms.flatMap(({ session, events }) =>
      events.filter(
        (e) =>
          e.team_session_id === session.id && e.call_id && byCall.get(e.call_id)?.session.id === session.id,
      ),
    ),
    (e) => key(e.call_id!, e.id),
  ).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const tools = events.filter(
    (e) =>
      e.kind === 'status' &&
      ['reading_files', 'editing_files', 'searching', 'running_command', 'using_tool'].includes(e.content),
  )
  const states = calls.map((c) => state(c.state))
  for (const attempt of attempts || []) if (!attempt.call_id) states.push(state(attempt.state))
  const status = states.includes('running')
    ? 'running'
    : states.includes('verify')
      ? 'verify'
      : states.includes('queued')
        ? 'queued'
        : states.length && states.every((s) => s === 'ended' || s === 'failed')
          ? states.includes('failed')
            ? 'failed'
            : 'ended'
          : 'unknown'
  const tokens = plan?.budget?.usage.observed_tokens
  const sites = links.flatMap(({ session, c }) =>
    session.agent_bindings
      .filter((b) => b.offer_id === c.offer_id)
      .map((b) => ({ host: b.daemon_id, label: b.daemon_id, agent: b.provider })),
  )
  return {
    id: key(task.team_id, task.id),
    team: task.team_id,
    task,
    title: task.title,
    people: unique(task.holder_user_ids).map((u) => key(task.team_id, u)),
    sites: distinct(sites, (s) => key(s.host, s.agent)),
    sessions: rooms.map((r) => ({ id: r.session.id, title: r.session.title })),
    items: [],
    waiting: links.some((x) => x.c.outcome === 'waiting_owner'),
    status,
    action: events[0]?.kind === 'status' ? events[0].content : events[0]?.kind || task.state,
    updated: events[0]?.created_at || task.updated_at,
    attempts,
    calls,
    tools,
    tokens: tokens && /^\d+$/.test(tokens) ? BigInt(tokens) : undefined,
    ms: sum(calls.map((c) => c.ms)),
    span: intervals(calls.map((c) => ({ start: c.start ?? null, end: c.end ?? null }))).span,
    evidence: evidence || [],
    result: events.find((e) => e.kind === 'agent_message')?.content,
  }
}
export function rows(data: Snapshot): Row[] {
  const native = new Set(
    data.tasks.flatMap((t) =>
      t.rooms.flatMap((r) => r.calls.map((c) => c.native_session_id).filter(Boolean)),
    ),
  )
  const personal = distinct(data.personal, (s) => key(s.daemon_id, s.session_id)).filter(
    (s) =>
      s.session_id &&
      s.daemon_id &&
      !s.session_id.startsWith('pending-') &&
      !s.team_binding &&
      !s.team_id &&
      !s.team_session_id &&
      !s.shared &&
      !s.share_id &&
      !s.is_subagent &&
      !s.archived_at &&
      !native.has(s.session_id),
  )
  const result = personal.map((s): Row => {
    const counts = s.meter && measurement(s.meter)
    const items = data.items.filter(
      (i) => i.session.id === s.session_id && i.daemon.id === s.daemon_id && active(i),
    )
    return {
      id: key('personal', s.daemon_id, s.session_id),
      title: s.title || s.session_id,
      people: ['me'],
      sites: [{ host: s.daemon_id, label: s.daemon_alias || s.hostname || s.daemon_id, agent: s.agent_type }],
      sessions: [{ id: s.session_id, title: s.title || s.session_id }],
      items,
      waiting: items.some((i) => i.state === 'open' || i.state === 'snoozed'),
      status: state(s.status),
      personalStatus: s.status,
      action: s.exit_reason || s.status,
      updated: s.last_activity_at,
      turn: s.turn_started_at,
      attempts: undefined,
      calls: [],
      tools: [],
      meter: s.meter && counts ? { ...s.meter, turns: counts.turns } : undefined,
      links: s.links,
      tokens: counts?.tokens,
      ms: counts?.ms,
      span: counts?.span,
      wait: counts?.wait,
      boardRow: s.boardRow,
      evidence: s.resources || [],
    }
  })
  return result
    .concat(distinct(data.tasks, (t) => key(t.task.team_id, t.task.id)).map(teamRow))
    .sort(
      (a, b) =>
        Number(b.waiting) - Number(a.waiting) ||
        (Date.parse(b.updated || '') || 0) - (Date.parse(a.updated || '') || 0),
    )
}
function sum(values: (number | undefined)[]) {
  const known = values.filter((v): v is number => v !== undefined)
  return known.length ? known.reduce((a, b) => a + b) : undefined
}
// Cohort of tasks updated in the local calendar window. Measures are lifetime
// observations for these tasks, never prorated between holders or dates.
export function stats(input: Row[], team: string, days: 1 | 7 | 30, now = new Date()) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  const cohort = distinct(input, (r) => r.id).filter(
    (r) =>
      r.team === team &&
      r.task &&
      Date.parse(r.task.updated_at) >= +start &&
      Date.parse(r.task.updated_at) <= +now,
  )
  return unique(cohort.flatMap((r) => (r.people.length === 1 ? r.people : ['shared']))).map((person) => {
    const tasks = cohort.filter((r) => (r.people.length === 1 ? r.people[0] === person : person === 'shared'))
    const tokens = tasks.flatMap((r) => (r.tokens === undefined ? [] : [r.tokens]))
    const calls = distinct(
      tasks.flatMap((r) => r.calls),
      (c) => c.id,
    )
    return {
      person,
      tasks,
      done: tasks.filter((r) => r.task?.state === 'completed').length,
      exceptions: tasks.some((r) => r.calls.length)
        ? tasks.filter((r) => r.calls.some((c) => ['failed', 'verify'].includes(state(c.state)))).length
        : undefined,
      ms: sum(calls.map((c) => c.ms)),
      windowMs: sum(
        calls.map((c) => {
          if (c.ms === undefined || !c.start || !c.end || Date.parse(c.end) > +now) return
          return Math.max(0, Date.parse(c.end) - Math.max(+start, Date.parse(c.start)))
        }),
      ),
      calls: calls.length || undefined,
      tools:
        distinct(
          tasks.flatMap((r) => r.tools),
          (e) => key(e.call_id!, e.id),
        ).length || undefined,
      tokens: tokens.length ? tokens.reduce((a, b) => a + b) : undefined,
    }
  })
}

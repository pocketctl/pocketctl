import { teamReplyText, withoutBuiltInTranscript } from './teamReplyText'
import type { TeamCallSummary, TeamEvent } from '../types/team'

export const teamActivityLabels = new Map<string, string>([
  ['thinking', 'workspace.agent_thinking'],
  ['using_tool', 'workspace.agent_using_tool'],
  ['reading_files', 'workspace.agent_reading_files'],
  ['editing_files', 'workspace.agent_editing_files'],
  ['searching', 'workspace.agent_searching'],
  ['running_command', 'workspace.agent_running_command'],
])

interface TimelineEvent extends TeamEvent {
  shownAt: string
  occurrences: number
  active?: boolean
  activityOutcome?: string
  noFinalText?: boolean
  completedAt?: string
}

// Each call groups only its own fragments. Prompt completion times are the
// exception: several interleaved calls can finish against the same prompt.
function replyTimes(events: readonly TeamEvent[], calls: readonly TeamCallSummary[]) {
  const promptByCall = new Map(calls.map(call => [call.id, call.event_id]))
  const times = new Map<string, string>()
  for (const event of events) {
    if (event.kind !== 'status' || event.content !== 'completed' || !event.call_id) continue
    const prompt = event.prompt_event_id ?? promptByCall.get(event.call_id)
    if (prompt) times.set(prompt, event.created_at)
  }
  return times
}

export function teamTimeline(events: readonly TeamEvent[], calls: readonly TeamCallSummary[] = [], pendingWaits = new Set<string>()) {
  const rows: TimelineEvent[] = []
  const grouped = new Map<string, TimelineEvent>()
  const anchorById = new Map<string, string>()
  const completedByCall = new Map<string, string>()
  const latestReplyByPrompt = replyTimes(events, calls)
  const latest = new Map<string, TeamEvent>()
  const lastActivity = new Map<string, string>()
  const terminal = new Map<string, TeamEvent>()
  const lastTool = new Map<string, number>()
  for (const event of events) {
    if (!event.call_id) continue
    latest.set(event.call_id, event)
    if (event.kind !== 'status') continue
    if (['completed', 'failed', 'interrupted', 'abandoned'].includes(event.content)) terminal.set(event.call_id, event)
    if (teamActivityLabels.has(event.content)) lastActivity.set(event.call_id, event.id)
    if (teamActivityLabels.has(event.content) && event.content !== 'thinking') lastTool.set(event.call_id, event.event_seq)
  }
  const answerAnchor = new Map<string, string>()
  for (const event of events) {
    // Older, unphased providers emit intermediate narration before invoking tools.
    if (event.kind === 'agent_message' && event.call_id && event.event_seq < (lastTool.get(event.call_id) ?? 0)) continue
    if (event.kind === 'status' && event.content === 'completed' && event.call_id) {
      completedByCall.set(event.call_id, event.created_at)
    }
    const activity = event.kind === 'status' && teamActivityLabels.has(event.content)
    const groupable = event.call_id && !pendingWaits.has(event.id) && (event.kind === 'agent_message' || event.kind === 'status')
    const key = groupable ? JSON.stringify([event.team_session_id, event.call_id, event.author_offer_id,
      event.kind, event.kind === 'status' ? event.content : null]) : null
    let row = key ? grouped.get(key) : undefined
    if (row) {
      if (event.kind === 'agent_message') row.content += teamReplyText(event.content)
      row.occurrences++
      row.shownAt = event.created_at
    } else {
      row = { ...event, content: event.kind === 'agent_message' ? teamReplyText(event.content) : event.content, shownAt: event.created_at, occurrences: 1 }
      rows.push(row)
      if (key) grouped.set(key, row)
    }
    if (activity && event.call_id) {
      row.active = !terminal.has(event.call_id) && latest.get(event.call_id)?.id === event.id
      row.activityOutcome = lastActivity.get(event.call_id) === event.id ? terminal.get(event.call_id)?.content : undefined
    }
    anchorById.set(event.id, row.id)
  }
  const completedRows = new Map<string, TimelineEvent>()
  for (const row of rows) {
    if (row.kind === 'agent_message') {
      row.content = withoutBuiltInTranscript(teamReplyText(row.content))
      if (row.call_id) {
        row.completedAt = completedByCall.get(row.call_id)
        if (row.content.trim()) answerAnchor.set(row.call_id, row.id)
      }
    } else if (row.kind === 'status' && row.content === 'completed' && row.call_id) {
      completedRows.set(row.call_id, row)
    }
  }
  const visible = rows.filter(row => row.kind !== 'agent_message' || row.content.trim())
  const visibleIds = new Set(visible.map(row => row.id))
  for (const event of events) {
    if (event.kind !== 'agent_message' || visibleIds.has(anchorById.get(event.id) ?? '')) continue
    const anchor = event.call_id && answerAnchor.get(event.call_id)
    const completed = event.call_id && terminal.get(event.call_id)?.content === 'completed' && completedRows.get(event.call_id)
    if (anchor) anchorById.set(event.id, anchor)
    else if (completed) {
      completed.noFinalText = true
      anchorById.set(event.id, completed.id)
    } else anchorById.delete(event.id)
  }
  return { latest, terminal, rows: visible, anchorById, latestReplyByPrompt }
}

// One projector per open detail. Inputs are immutable server snapshots. Keep a
// single prefix only, and rebuild on retention, replay corrections or new waits.
export function createTeamTimeline() {
  let previous: readonly TeamEvent[] = []
  let prompts: readonly TeamCallSummary[] = []
  let waits = new Set<string>()
  let view = teamTimeline([])

  return (events: readonly TeamEvent[], calls: readonly TeamCallSummary[] = [], pendingWaits = new Set<string>()) => {
    const sameWaits = waits.size === pendingWaits.size && [...waits].every(id => pendingWaits.has(id))
    const samePrompts = calls === prompts || (prompts.length === calls.length && prompts.every((call, i) =>
      call.id === calls[i].id && call.event_id === calls[i].event_id))
    const prefix = events === previous || (events.length >= previous.length && previous.every((event, i) => events[i] === event))
    if (!prefix || !sameWaits || !previous.length) {
      view = teamTimeline(events, calls, pendingWaits)
    } else if (events.length > previous.length) {
      const tail = events.slice(previous.length)
      const changed = new Set(tail.map(event => event.call_id).filter(Boolean))
      const affected = (event: TeamEvent) => !!event.call_id && changed.has(event.call_id)
      const replay = changed.size ? previous.filter(affected).concat(tail) : tail
      const patch = teamTimeline(replay, calls, pendingWaits)
      const rows = replay.length === tail.length ? view.rows.concat(patch.rows)
        : view.rows.filter(row => !affected(row)).concat(patch.rows).sort((a,b) => a.event_seq - b.event_seq)
      const anchorById = new Map(view.anchorById)
      // A later tool invocation may hide earlier narration, including its anchor.
      for (const event of replay) {
        const anchor = patch.anchorById.get(event.id)
        if (anchor) anchorById.set(event.id, anchor)
        else anchorById.delete(event.id)
      }
      const latest = new Map(view.latest), terminal = new Map(view.terminal)
      patch.latest.forEach((event, id) => latest.set(id, event))
      patch.terminal.forEach((event, id) => terminal.set(id, event))
      const latestReplyByPrompt = !samePrompts || patch.latestReplyByPrompt.size
        ? replyTimes(events, calls) : view.latestReplyByPrompt
      view = { rows, latest, terminal, anchorById, latestReplyByPrompt }
    } else if (!samePrompts) {
      view = { ...view, latestReplyByPrompt: replyTimes(events, calls) }
    }
    previous = events
    prompts = calls
    waits = pendingWaits
    return view
  }
}

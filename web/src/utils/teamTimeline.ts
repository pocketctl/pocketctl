import { teamReplyText } from './teamReplyText'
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
  completedAt?: string
}

export function teamTimeline(events: readonly TeamEvent[], calls: readonly TeamCallSummary[] = [], pendingWaits = new Set<string>()) {
  const rows: TimelineEvent[] = []
  const grouped = new Map<string, TimelineEvent>()
  const anchorById = new Map<string, string>()
  const completedByCall = new Map<string, string>()
  const promptByCall = new Map(calls.map(call => [call.id, call.event_id]))
  const latestReplyByPrompt = new Map<string, string>()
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
      const promptId = event.prompt_event_id ?? promptByCall.get(event.call_id)
      if (promptId) latestReplyByPrompt.set(promptId, event.created_at)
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
    if (event.kind === 'agent_message' && event.call_id) answerAnchor.set(event.call_id, row.id)
    anchorById.set(event.id, row.id)
  }
  for (const row of rows) {
    if (row.kind === 'agent_message') {
      row.content = teamReplyText(row.content)
      if (row.call_id) row.completedAt = completedByCall.get(row.call_id)
    }
  }
  for (const event of events) {
    if (event.kind !== 'agent_message' || !event.call_id || anchorById.has(event.id)) continue
    const anchor = answerAnchor.get(event.call_id)
    if (anchor) anchorById.set(event.id, anchor)
  }
  return { latest, terminal, rows: rows.filter(row => row.kind !== 'agent_message' || row.content.trim()), anchorById, latestReplyByPrompt }
}

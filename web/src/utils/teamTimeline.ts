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
  completedAt?: string
}

export function teamTimeline(events: readonly TeamEvent[], calls: readonly TeamCallSummary[] = []) {
  const rows: TimelineEvent[] = []
  const grouped = new Map<string, TimelineEvent>()
  const anchorById = new Map<string, string>()
  const completedByCall = new Map<string, string>()
  const promptByCall = new Map(calls.map(call => [call.id, call.event_id]))
  const latestReplyByPrompt = new Map<string, string>()
  for (const event of events) {
    if (event.kind === 'status' && event.content === 'completed' && event.call_id) {
      completedByCall.set(event.call_id, event.created_at)
      const promptId = event.prompt_event_id ?? promptByCall.get(event.call_id)
      if (promptId) latestReplyByPrompt.set(promptId, event.created_at)
    }
    const activity = event.kind === 'status' && teamActivityLabels.has(event.content)
    const groupable = event.call_id && !activity && (event.kind === 'agent_message' || event.kind === 'status')
    const key = groupable ? JSON.stringify([event.team_session_id, event.call_id, event.author_offer_id,
      event.kind, event.kind === 'status' ? event.content : null]) : null
    let row = key ? grouped.get(key) : undefined
    if (row) {
      if (event.kind === 'agent_message') row.content += event.content
      row.occurrences++
      row.shownAt = event.created_at
    } else {
      row = { ...event, shownAt: event.created_at, occurrences: 1 }
      rows.push(row)
      if (key) grouped.set(key, row)
    }
    anchorById.set(event.id, row.id)
  }
  for (const row of rows) {
    if (row.kind === 'agent_message' && row.call_id) row.completedAt = completedByCall.get(row.call_id)
  }
  return { rows, anchorById, latestReplyByPrompt }
}

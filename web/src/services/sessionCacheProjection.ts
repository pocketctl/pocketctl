import { sessionComposerAccess } from '../utils/sessionComposerPolicy'
import { groupReasoning } from '../utils/reasoningGrouping'
import { buildToolCallGrouping } from '../utils/toolGrouping'
/** Allowlisted display fields; deliberately exclude runtime, grants, approvals and local sends. */
const pick = (row: any, fields: string[]) => Object.fromEntries(fields.filter(key => row?.[key] !== undefined).map(key => [key, row[key]]))
export function navigationSessions(rows: any[]): any[] {
  return rows.filter(row => row?.session_id && !row.team_id && !row.share_id && !row.shared).slice(0, 500).map(row => ({
    ...pick(row, ['session_id', 'title', 'daemon_id', 'hostname', 'daemon_alias', 'agent_type', 'agent', 'is_subagent', 'project_id', 'created_at', 'last_activity_at', 'archived_at', 'pinned', 'pinned_at', 'manual_rank']),
    ...composerDisplayHint(row),
    status: 'unknown', daemon_online: false, __cached: true,
  }))
}
function composerDisplayHint(row: any) {
  const hint = row.__cached ? row.composer_hint : sessionComposerAccess(row)
  return hint === 'writable' || hint === 'readonly' ? { composer_hint: hint } : {}
}
/** Budget visible text separately from collapsed tools: hundreds of calls must not evict the conversation. */
export function historyPreview(rows: any[], options: { includeStreaming?: boolean } = {}): any[] {
  const grouping = buildToolCallGrouping(rows)
  const reasoning = groupReasoning(rows)
  const projected: any[] = []
  for (const row of rows) {
    if (row.__msg_id && !row.__echo_reconciled || (row.streaming && !options.includeStreaming) || grouping.continuations.has(row)) continue
    if (row.type === 'cached_tool_group') { projected.push(row); continue }
    if (row.type === 'tool_call' && row.tool !== 'AskUserQuestion') {
      const completed = (grouping.groups.get(row) || [row]).filter(item => item.status === 'completed')
      if (completed.length) projected.push({ id: 'cache-tools-' + row.id, call_id: row.call_id, type: 'cached_tool_group', turn_id: row.turn_id,
        count: completed.length, tools: [...new Set(completed.map(item => String(item.tool)))].slice(0, 5) })
    } else if (row.role === 'user' || row.type === 'agent_text' || row.type === 'agent_reasoning') {
      projected.push({ ...pick(row, ['id', 'type', 'role', 'turn_id', 'retry_of_turn_id', 'reading_event_id']),
        ...(row.type === 'agent_text' && row.turn_id?.startsWith('turn:v1:codex:') ? {
          ...pick(row, ['source_turn_id', 'actor_scope', 'flow_scope', 'content_class', 'streamId']),
          truncatedPreview: String(row.content || '').length > 16000,
        } : {}),
        ...(row.type === 'agent_reasoning' ? {
          ...pick(row, ['source_turn_id', 'actor_scope', 'flow_scope', 'content_class', 'streamId', 'messageId', 'partId']),
          previewReasoningRun: String(reasoning.continuationHeads.get(String(row.id))?.id ?? row.id),
        } : {}),
        content: row.streaming ? String(row.content || '').slice(-768 * 1024) : String(row.content || '').slice(0, 16000),
        streaming: !!row.streaming })
    }
  }
  const kept: any[] = []
  let texts = 0, tools = 0, bytes = 0
  const encoder = new TextEncoder()
  for (let i = projected.length - 1; i >= 0; i--) {
    const row = projected[i], tool = row.type === 'cached_tool_group'
    if (tool ? tools >= 40 : texts >= 80) continue
    let size = encoder.encode(JSON.stringify(row)).byteLength
    if (row.streaming && bytes + size > 768 * 1024) {
      // A long in-progress response should keep its newest readable suffix.
      const room = 768 * 1024 - bytes - encoder.encode(JSON.stringify({ ...row, content: '' })).length
      if (room < 6) break
      row.content = row.content.slice(-Math.floor(room / 6)).replace(/^[\uDC00-\uDFFF]/, '')
      size = encoder.encode(JSON.stringify(row)).byteLength
    }
    if (bytes + size > 768 * 1024) break
    kept.push(row); bytes += size
    if (tool) tools++; else texts++
  }
  return kept.reverse()
}
// Older display snapshots retain the canonical turn and reading event ID, but
// omit part IDs. Pair one row from each producer, preserving the reading anchor.
export function restoreCodexPreviewRows(rows: any[], anchorId?: string): any[] {
  const unmatched = new Map<string, { source: string; row: any }[]>()
  const hidden = new Set<any>()
  for (const row of rows) {
    if (row.type !== 'user_text' || !String(row.turn_id).startsWith('turn:v1:codex:')
      || typeof row.content !== 'string' || row.content.length >= 16000) continue
    const event = String(row.reading_event_id || '')
    const source = /^codex:[^:]+:user:/.test(event) ? 'native' : /^jsonl:[^:]+:\d+:\d+$/.test(event) ? 'rollout' : ''
    if (!source) continue
    const key = JSON.stringify([row.turn_id, row.content])
    const pending = unmatched.get(key) || []
    if (pending.length && pending[0].source !== source) {
      const other = pending.shift()!.row
      hidden.add(row.id === anchorId ? other : row)
    } else {
      pending.push({ source, row })
      unmatched.set(key, pending)
    }
  }
  return hidden.size ? rows.filter(row => !hidden.has(row)) : rows
}

export function cacheReadDenied(error: any): boolean {
  return [401, 403, 404].includes(error?.status) || /unauthorized|forbidden|not.found|access.denied|access.revoked|permission.denied|session.deleted/i.test(String(error?.code || error?.message || error || ''))
}

// One root timeline per host/session. Pair occurrences, never a set of strings.
// The rollout has no part_id. Require its native turn and a completed App
// Server stream from that exact turn. Keep both raw events and reading keys.
export function codexReplyRows(rows: any[]): any[] {
  const waiting = new Map<string, { source: string; index: number }[]>()
  const seen = new Set<string>()
  const hidden = new Set<number>()
  const aliases = new Map<number, string>()
  for (const [index, row] of rows.entries()) {
    if (row.type !== 'agent_text' || row.streaming || !row.content || !row.source_turn_id ||
        row.actor_scope !== 'root' || row.flow_scope !== 'main' || row.content_class !== 'dialogue' ||
        !String(row.turn_id).startsWith('turn:v1:codex:') || row.truncatedPreview) continue
    const event = String(row.reading_event_id || '')
    const native = /^codex:\d+:part:/.test(event) && /^codex:(?:\d+:)?stream:agent_text:/.test(row.streamId || '') &&
      row.streamId.includes(':' + row.source_turn_id + ':')
    const rollout = /^jsonl:[^:]+:\d+:\d+$/.test(event)
    if (!native && !rollout) continue
    const identity = JSON.stringify([row.turn_id, row.source_turn_id, event])
    if (seen.has(identity)) { hidden.add(index); continue }
    seen.add(identity)
    const source = native ? 'native' : 'rollout'
    const key = JSON.stringify([row.turn_id, row.source_turn_id, row.content])
    const pending = waiting.get(key) || []
    if (pending.length && pending[0].source !== source) {
      aliases.set(pending.shift()!.index, event)
      hidden.add(index)
    } else {
      pending.push({source, index})
      waiting.set(key, pending)
    }
  }
  if (!hidden.size) return rows
  return rows.flatMap((row, index) => hidden.has(index) ? [] :
    [aliases.has(index) ? { ...row, readingAlias: aliases.get(index) } : row])
}

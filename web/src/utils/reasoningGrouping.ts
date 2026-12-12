import { reactive } from 'vue'
import type { TurnMessage } from './turnProjection'

export interface ReasoningMessage extends TurnMessage {
  content?: string
  streaming?: boolean
  reading_event_id?: string
  streamId?: string
  partId?: string
  messageId?: string
  // Previews can omit intervening cards. Only join rows from the same recorded run.
  previewReasoningRun?: string
}

function sharesBoundary(a: ReasoningMessage, b: ReasoningMessage): boolean {
  return (a.turn_id ?? a.turnId ?? '') === (b.turn_id ?? b.turnId ?? '')
    && (a.source_turn_id ?? a.sourceTurnId ?? '') === (b.source_turn_id ?? b.sourceTurnId ?? '')
    && (a.actor_scope ?? a.actorScope ?? '') === (b.actor_scope ?? b.actorScope ?? '')
    && (a.flow_scope ?? a.flowScope ?? '') === (b.flow_scope ?? b.flowScope ?? '')
    && (a.content_class ?? a.contentClass ?? '') === (b.content_class ?? b.contentClass ?? '')
    && a.previewReasoningRun === b.previewReasoningRun
}

// Input is one agent's source-ordered timeline, before tool visibility filtering.
export function groupReasoning<T extends ReasoningMessage>(messages: readonly T[]) {
  const groups = new Map<T, T[]>()
  const continuationHeads = new Map<string, T>()
  let run: T[] | undefined
  for (const message of messages) {
    if (message.type !== 'agent_reasoning') {
      run = undefined
    } else if (run && sharesBoundary(run[0], message)) {
      run.push(message)
      continuationHeads.set(String(message.id), run[0])
    } else {
      run = [message]
      groups.set(message, run)
    }
  }
  return { groups, continuationHeads }
}

function replayIdentity(message: ReasoningMessage): string | undefined {
  if (message.streamId) return 'stream:' + message.streamId
  if (message.partId) return 'part:' + message.partId
  if (message.reading_event_id) return 'event:' + message.reading_event_id
}

function identity(message: ReasoningMessage): string {
  return replayIdentity(message) ?? 'row:' + message.id
}

function historyIdentity(message: ReasoningMessage): string | undefined {
  if (message.type === 'agent_reasoning') return replayIdentity(message)
  if (message.type === 'agent_text' && message.streamId) return 'text:' + message.streamId
}

// A part can span two backward pages. Keep its current row and latest text
// at the earliest known position, including when a tool follows that position.
export function prependStreamHistory<T extends ReasoningMessage>(older: T[], current: T[]): T[] {
  if (!older.some(historyIdentity)) return older.concat(current)
  const currentParts = new Map<string, T>()
  for (const message of current) {
    const key = historyIdentity(message)
    if (key) currentParts.set(key, message)
  }
  const moved = new Set<T>()
  const prefix = older.map(message => {
    const key = historyIdentity(message)
    const existing = key && currentParts.get(key)
    if (!existing) return message
    moved.add(existing)
    return existing
  })
  return prefix.concat(current.filter(message => !moved.has(message)))
}

// Keep the user's disclosure choice when an older page introduces a new first member.
export function reasoningDisclosure() {
  const opened = reactive(new Set<string>())
  return {
    isOpen: (group: ReasoningMessage[]) => group.some(m => opened.has(identity(m))),
    toggle(group: ReasoningMessage[]) {
      const wasOpen = group.some(m => opened.has(identity(m)))
      for (const message of group) {
        if (wasOpen) opened.delete(identity(message))
        else opened.add(identity(message))
      }
    },
    reset: () => opened.clear(),
  }
}

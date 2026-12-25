import { receiptStatus } from '../session-message-receipts.js'
import { createHash, randomUUID } from 'crypto'

export interface QueueItem {
  id: string
  content: string
  request_id?: string
  state: 'pending' | 'dispatching' | 'running' | 'unknown' | 'failed'
  started_at?: number
  turn_id?: string
  terminal?: string
  evidence_conflict?: boolean
  steer?: boolean
  expected_turn_id?: string
  receipt_version?: 2
}
export interface QueueState {
  version: number
  items: QueueItem[]
  blocked: string
  busy: boolean
  busy_turn_id?: string
  idle_after_turn?: string
  cursor: string
  // Retain content-free idempotency tombstones after execution/cancellation.
  seen: Record<string, string>
  intents?: Record<string,{action:'enqueue'|'steer';target?:string;request_id?:string;settled_turn?:string}>
  conflicted_request_id?: string
  early_terminals?: Array<{turn:string;status:string;conflict?:boolean}>
  dispatch_cursor?: string
  terminal_overflow?: boolean
  awaiting_terminal?: string
  manual_hold?: boolean
  owner_daemon_id?: string
}
export function emptyQueue(busy: boolean, cursor: string): QueueState {
  return { version: 0, items: [], blocked: '', busy, cursor, seen: {} }
}

// Keep metadata out of public snapshots. Prefixing keys also makes arbitrary
// old item IDs (including __proto__) safe on a plain JSON object.
export function lookupQueueItem(state: QueueState, item_id: string) {
  const item = state.items.find(i=>i.id===item_id)
  const request_id = item?.request_id ?? state.intents?.['id:'+item_id]?.request_id
  return {item_id,status:item?'present':Object.hasOwn(state.seen,item_id)?'seen':'unknown',
    ...(request_id ? {request_id} : {})}
}

export function mutateQueue(state: QueueState, command: any, steer = false): void {
  if (command.action === 'enqueue') {
    if (typeof command.item_id !== 'string' || !command.item_id || command.item_id.length > 128
      || typeof command.content !== 'string' || !command.content.trim() || command.content.length > 32768
      || command.content.trimStart().startsWith('/')) {
      throw Error('invalid_request')
    }
    const hash = createHash('sha256').update(command.content).digest('hex')
    const key = 'id:'+command.item_id
    const intent = state.intents?.[key]
    if (Object.hasOwn(state.seen, command.item_id)) {
      if ((intent && (intent.action !== (steer ? 'steer':'enqueue') || intent.target !== command.expected_turn_id))
          || (!intent && steer)) throw Error('request_id_conflict')
      if (state.seen[command.item_id] !== hash) throw Error('request_id_conflict')
      return
    }
    if (state.items.length >= 50 || Object.keys(state.seen).length >= 10000) throw Error('queue_limit')
    state.intents ??= {}
    state.intents[key] = {action:steer?'steer':'enqueue',target:command.expected_turn_id}
    state.items.push({ id: command.item_id, content: command.content, state: 'pending' })
    Object.defineProperty(state.seen, command.item_id, { value: hash, enumerable: true, configurable: true, writable: true })
  } else {
    if (command.version !== state.version) throw Error('queue_changed')
    if (command.action === 'cancel') {
      const item = state.items.find(i => i.id === command.item_id)
      if (!item || !['pending', 'failed'].includes(item.state)) throw Error('already_started')
      state.items = state.items.filter(i => i !== item)
    } else if (command.action === 'reorder') {
      const movable = state.items.filter(i => i.state === 'pending')
      const ids = command.item_ids
      if (!Array.isArray(ids) || ids.length !== movable.length || new Set(ids).size !== ids.length
        || ids.some(id => !movable.some(i => i.id === id))) throw Error('queue_changed')
      let n = 0
      const sorted = ids.map(id => movable.find(i => i.id === id)!)
      state.items = state.items.map(i => i.state === 'pending' ? sorted[n++] : i)
    } else if (command.action === 'resume') {
      if (state.conflicted_request_id || state.items.some(i => ['unknown', 'dispatching', 'running'].includes(i.state))) throw Error('execution_unresolved')
      if (state.items.some(i=>i.steer)) throw Error('execution_unresolved')
      delete state.manual_hold
      state.blocked = ''
      for (const item of state.items) {
        item.state = 'pending'
        delete item.steer
        delete item.expected_turn_id
        delete item.request_id
        delete item.turn_id
        delete item.terminal
        delete item.started_at
      }
    } else throw Error('invalid_request')
  }
  state.version++
}

// The durable claim precedes routing. A retried draft has a stable item ID,
// and an existing pending item is protected by the same CAS as cancellation.
export function claimSteer(state: QueueState, command: any, available: boolean): QueueItem | undefined {
  const draft = command.content !== undefined
  if (draft && Object.hasOwn(state.seen, command.item_id)) {
    mutateQueue(state, { ...command, action: 'enqueue' },true) // checks the original content hash
    return
  }
  if (command.expected_turn_id !== undefined && (!command.expected_turn_id ||
      command.expected_turn_id !== state.busy_turn_id)) throw Error('queue_changed')
  if (!available || state.manual_hold || state.blocked || state.items.some(i => ['dispatching', 'unknown'].includes(i.state))) {
    throw Error('queue_unavailable')
  }
  if (draft) mutateQueue(state, { ...command, action: 'enqueue' },true)
  else if (command.version !== state.version) throw Error('queue_changed')
  const item = state.items.find(i => i.id === command.item_id)
  if (!item || item.state !== 'pending') throw Error('already_started')
  item.steer = true
  item.expected_turn_id = state.busy_turn_id
  item.state = 'dispatching'
  item.request_id = randomUUID()
  state.intents ??= {}
  state.intents['id:'+item.id] = { action:'steer',target:command.expected_turn_id,request_id:item.request_id }
  item.started_at = Date.now()
  state.version++
  return { ...item }
}

// Stopping holds only work already retained. An empty, persisted queue
// (including one left by a previous version) cannot suspend future prompts.
export function releaseEmptyHold(state: QueueState): void {
  if (!state.items.length && state.blocked && !['error', 'killed', 'execution_unresolved'].includes(state.blocked)) {
    state.blocked = ''
    delete state.manual_hold
    state.version++
  }
}

// Retain the request and its proven turn in the existing bounded, content-free
// intent journal. A later contradiction must not resurrect an executed item.
function settleItem(state: QueueState, item: QueueItem, turn?: string) {
  state.intents ??= {}
  const intent = state.intents['id:'+item.id] ??= {action:item.steer ? 'steer' : 'enqueue'}
  intent.request_id = item.request_id
  intent.settled_turn = turn
  state.items = state.items.filter(i => i !== item)
}

export function reduceQueueEvent(state: QueueState, event: any): void {
  applyQueueEvent(state, event)
  // Proof for a different item, including a previously routed successor,
  // may settle that item but cannot clear an earlier evidence conflict.
  if (state.conflicted_request_id) state.blocked = 'execution_unresolved'
}

function applyQueueEvent(state: QueueState, event: any): void {
  // Preserve an explicit hold persisted by a pre-manual_hold writer.
  if (state.blocked === 'stopped' && state.items.length) state.manual_hold = true
  const p = event.payload
  if (!p || p.agent_id || p.is_subagent || p.actor_scope === 'subagent') return
  // Remember a root idle only if it follows this turn in ledger order.
  // Adoption republishes the native runtime snapshot as a managed discovery.
  // Do not use replayed session status or inferred child activity as evidence.
  if ((event.event_type === 'session_status' && !p.resync) ||
      (event.event_type === 'session_discovered' && p.agent === 'codex' && p.control_mode === 'managed')) {
    if (state.busy_turn_id && (!p.turn_id || p.turn_id === state.busy_turn_id)) {
      if (p.status === 'idle' || p.status === 'completed') state.idle_after_turn = state.busy_turn_id
      else delete state.idle_after_turn
    }
    return
  }
  if (p.resync) return
  const live = (i:QueueItem) => ['dispatching','running','unknown'].includes(i.state)
  const active = state.items.find(i=>!i.steer && i.request_id && live(i))
  if (event.event_type === 'turn_status' && p.turn_id) {
    if (['running','waiting_approval','waiting_question','interrupt_requested'].includes(p.turn_status)) {
      state.busy = true
      delete state.idle_after_turn
      state.busy_turn_id = p.turn_id
      // Only legacy producers lack correlated native turn evidence.
      if (active && !active.turn_id && !active.receipt_version) active.turn_id = p.turn_id
    } else if (['completed','failed','interrupted','abandoned'].includes(p.turn_status)) {
      if (!state.busy_turn_id || state.busy_turn_id === p.turn_id) {
        state.busy = false
        delete state.busy_turn_id
        delete state.idle_after_turn
        if (state.items.length && p.turn_status !== 'completed' && !active) state.blocked = p.turn_status
      }
      if (active && active.turn_id === p.turn_id) {
        active.terminal = p.turn_status
        if (state.awaiting_terminal === p.turn_id && !active.evidence_conflict) {
          delete state.awaiting_terminal
          active.state = 'running'
          if (!state.items.some(i => i.state === 'unknown')) state.blocked = state.manual_hold ? 'stopped' : ''
        }
      }
      if (active && active.state !== 'running') {
        // The service compacts at each ledger page boundary. Do not discard
        // the first terminal while processing a page with a late proof.
        const prior = (state.early_terminals ??= []).find(t => t.turn === p.turn_id)
        if (!prior) state.early_terminals.push({turn:p.turn_id,status:p.turn_status})
        else if (prior.status !== p.turn_status) prior.conflict = true
      }
    }
  }

  const item = state.items.find(i=>i.request_id && i.request_id === p.request_id && (live(i) || i.state === 'failed'))
  if (!item && p.request_id && (!p.msg_id || p.msg_id === p.request_id) &&
      (event.event_type === 'user_message_receipt' || event.event_type === 'queue_dispatch_started')) {
    const prior = Object.values(state.intents ?? {}).find(intent => intent.request_id === p.request_id)
    const status = receiptStatus(p)
    if (prior && (p.reason === 'evidence_conflict' || (prior.settled_turn && status === 'rejected') ||
        (prior.settled_turn && p.turn_id && prior.settled_turn !== p.turn_id &&
         (status === 'accepted' || event.event_type === 'queue_dispatch_started')))) {
      state.conflicted_request_id ??= p.request_id
    }
  }
  if (item && (!p.msg_id || p.msg_id === item.request_id)) {
    const unknown = () => { item.state = 'unknown'; state.blocked = 'execution_unresolved' }
    if (item.state === 'failed') {
      // Never let a manual resume replace the request ID once the earlier
      // rejection has been contradicted by matching native evidence.
      if (event.event_type !== 'queue_dispatch_started' && p.reason !== 'evidence_conflict'
        && !(event.event_type === 'user_message_receipt' && receiptStatus(p) === 'accepted')) return
      item.evidence_conflict = true
    }
    if (item.evidence_conflict || p.reason === 'evidence_conflict') {
      item.evidence_conflict = true
      unknown()
      return
    }
    // The proof remains binding even while the terminal is unavailable.
    const proved = item.state === 'running' || !!(item.turn_id && item.turn_id === state.awaiting_terminal)
    if (event.event_type === 'queue_dispatch_started') {
      const exact = item.receipt_version === 2 || p.receipt_version === 2
      if (proved && p.turn_id && item.turn_id && p.turn_id !== item.turn_id) {
        item.evidence_conflict = true
        unknown()
        return
      }
      if ((exact && (p.receipt_version !== 2 || !p.turn_id || p.msg_id !== item.request_id))
        || (item.steer && (exact || p.turn_id) && p.turn_id !== item.expected_turn_id)) {
        if (item.state !== 'running') unknown()
        return
      }
      if (item.steer) settleItem(state, item, p.turn_id)
      else {
        if (p.turn_id && item.turn_id !== p.turn_id) {
          item.turn_id = p.turn_id
          const terminal = state.early_terminals?.find(t => t.turn === p.turn_id)
          if (terminal?.conflict) {
            item.evidence_conflict = true
            unknown()
            return
          }
          item.terminal = terminal?.status
          if (!terminal && state.terminal_overflow) state.awaiting_terminal = p.turn_id
        }
        if (state.awaiting_terminal) { unknown(); return }
        item.state = 'running'
        delete state.early_terminals
        delete state.terminal_overflow
      }
      if (state.blocked === 'execution_unresolved' && !state.items.some(i=>i.state==='unknown'))
        state.blocked = state.manual_hold ? 'stopped' : ''
    } else if (event.event_type === 'user_message_receipt') {
      const status = receiptStatus(p)
      if (status === 'rejected' && !proved) {
        item.state = 'failed'
        state.blocked = p.reason || 'rejected'
      } else if (status === 'rejected' || (status === 'accepted' && p.turn_id && item.turn_id && p.turn_id !== item.turn_id)) {
        item.evidence_conflict = true
        unknown()
      } else if (status === 'unknown' && item.state !== 'running') unknown()
    } else if (event.event_type === 'error' && item.state !== 'running') unknown()
  }
  if (active?.state === 'running' && active.terminal) {
    settleItem(state, active, active.turn_id)
    delete state.dispatch_cursor
    if (active.terminal !== 'completed') state.blocked = active.terminal
  }
  if (state.manual_hold && !state.blocked) state.blocked='stopped'
}

export const DISPATCH_TIMEOUT_MS = 30_000

export function claimQueue(state: QueueState, online: boolean, now = Date.now()): QueueItem | undefined {
  for (const item of state.items) {
    if (item.state === 'dispatching' && now - (item.started_at ?? now) > DISPATCH_TIMEOUT_MS) {
      item.state = 'unknown'
      state.blocked = 'execution_unresolved'
      state.version++
    }
  }
  if (!online || state.busy || state.manual_hold || state.blocked || state.items.some(i => i.state !== 'pending')) return
  const item = state.items[0]
  if (!item) return
  item.state = 'dispatching'
  item.request_id = randomUUID()
  const intent = state.intents?.['id:'+item.id]
  if (intent) intent.request_id = item.request_id
  state.dispatch_cursor = state.cursor
  delete state.terminal_overflow
  delete state.awaiting_terminal
  delete state.early_terminals
  item.started_at = now
  state.version++
  return { ...item }
}

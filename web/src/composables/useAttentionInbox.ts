import { computed, reactive, shallowReactive, ref, type ComputedRef, type Ref } from 'vue'
import {
  AttentionInboxApiError,
  listAttentionInbox,
  lookupInteraction, type InteractionLookup, type InteractionTarget,
  mutateAttentionItem,
  mutateAttentionRecovery,
  submitAttentionAction,
  type ListAttentionInboxInput,
  type MutateAttentionItemInput,
  type MutateAttentionRecoveryInput,
  type SubmitAttentionActionInput,
} from '../services/attentionInboxClient'
import type {
  AttentionActionID,
  AttentionInboxAction,
  AttentionInboxActionResponse,
  AttentionInboxCapabilities,
  AttentionInboxCounts,
  AttentionInboxItem,
  AttentionInboxItemResponse,
  AttentionInboxScope,
  AttentionInboxSnapshot,
  AttentionMetadataOperation,
  AttentionRecoveryItem,
  AttentionRecoveryResponse,
} from '../types/attentionInbox'
import { useWebSocket } from './useWebSocket'
import { createClientId } from '../utils/clientId'

export type AttentionLifecycleFilter = 'active' | 'snoozed' | 'handled'

export function interactionTarget(item: AttentionInboxItem): InteractionTarget {
  return { sessionId: item.session.id, requestId: item.request_id, kind: item.kind,
    ...(item.source_event_id && {host:item.daemon.id}),
    ...(item.request_turn_id && {turn:item.request_turn_id}),
    ...(item.source_event_key && {eventKey:item.source_event_key}) }
}

function key(target: InteractionTarget) {
  return JSON.stringify([target.sessionId, target.kind, target.requestId])
}

type Decision = { phase: 'syncing' | 'detail' | 'actions' | 'unknown' | 'handled'; item?: AttentionInboxItem
  request_verified?: boolean; verified_for_turn?: string; request_turn_id?: string
  source_event_id?: string; source_event_key?: string }

interface AttentionInboxAPI {
  lookup?(target: InteractionTarget): Promise<InteractionLookup>
  list(input: ListAttentionInboxInput): Promise<AttentionInboxSnapshot>
  mutate(input: MutateAttentionItemInput): Promise<AttentionInboxItemResponse>
  mutateRecovery?(input: MutateAttentionRecoveryInput): Promise<AttentionRecoveryResponse>
  submit(input: SubmitAttentionActionInput): Promise<AttentionInboxActionResponse>
}

interface AttentionInboxWebSocket {
  connect(): unknown
  onEvent(handler: (event: any) => void): () => unknown
}

interface AttentionInboxStoreDependencies {
  api: AttentionInboxAPI
  webSocket: AttentionInboxWebSocket
  uuid: () => string
}

export interface AttentionInboxStore {
  capabilities: Ref<AttentionInboxCapabilities>
  isAvailable: ComputedRef<boolean>
  isLoading: Ref<boolean>
  errorMessage: Ref<string>
  start(): Promise<void>
  stop(): void
  refresh(scope?: AttentionInboxScope): Promise<void>
  loadMore(scope?: AttentionInboxScope): Promise<void>
  hasMore(scope: AttentionInboxScope): boolean
  itemsFor(scope: AttentionInboxScope, filter: AttentionLifecycleFilter): AttentionInboxItem[]
  itemById(itemID: string): AttentionInboxItem | undefined
  recoveryItemsFor(scope: AttentionInboxScope, filter: AttentionLifecycleFilter): AttentionRecoveryItem[]
  recoveryById(recoveryID: string): AttentionRecoveryItem | undefined
  actionableCount(scope: AttentionInboxScope): number
  attentionCount(scope: AttentionInboxScope): number
  allowedActions(item: AttentionInboxItem): AttentionInboxAction[]
  markingSeen(itemID: string): boolean
  markSeen(itemID: string): Promise<boolean>
  snooze(itemID: string, until: Date, valid?: () => boolean): Promise<boolean>
  restore(itemID: string, valid?: () => boolean): Promise<boolean>
  markRecoverySeen(recoveryID: string): Promise<boolean>
  snoozeRecovery(recoveryID: string, until: Date, valid?: () => boolean): Promise<boolean>
  restoreRecovery(recoveryID: string, valid?: () => boolean): Promise<boolean>
  decision(target: InteractionTarget): Decision
  verify(target: InteractionTarget): Promise<void>
  beginDetail(target: InteractionTarget): boolean
  submit(itemID: string, actionID: AttentionActionID, answers?: string[][], valid?: () => boolean): Promise<boolean>
}

const disabledCapabilities: AttentionInboxCapabilities = {
  schema_version: 1,
  mode: 'off',
  enabled: false,
  remote_response_enabled: false,
  providers: {
    codex: { projection: false, remote_response: false },
    opencode: { projection: false, remote_response: false },
    'claude-code': { projection: false, remote_response: false },
  },
  recovery: { mode: 'off', projection: false, visible: false },
}

const allStates = ['open', 'snoozed', 'submitting', 'result_unknown', 'resolved', 'expired'] as const

function scopeKey(scope: AttentionInboxScope): string {
  return scope.type === 'global' ? 'global' : `daemon:${scope.daemonId}`
}

function prioritySort(left: AttentionInboxItem, right: AttentionInboxItem): number {
  const stateRank = { open: 0, result_unknown: 0, submitting: 1, snoozed: 2, resolved: 3, expired: 3 }
  const riskRank = { critical: 0, high: 1, medium: 2, low: 3 }
  const stateDelta = stateRank[left.state] - stateRank[right.state]
  if (stateDelta !== 0) return stateDelta
  const riskDelta = riskRank[left.risk.level] - riskRank[right.risk.level]
  if (riskDelta !== 0) return riskDelta
  const timeDelta = Date.parse(right.updated_at) - Date.parse(left.updated_at)
  if (timeDelta !== 0) return timeDelta
  return right.item_id.localeCompare(left.item_id)
}

function lifecycleMatches(item: AttentionInboxItem, filter: AttentionLifecycleFilter): boolean {
  if (filter === 'active') return item.state === 'open' || item.state === 'submitting' || item.state === 'result_unknown'
  if (filter === 'snoozed') return item.state === 'snoozed'
  return item.state === 'resolved' || item.state === 'expired'
}

function recoveryLifecycleMatches(item: AttentionRecoveryItem, filter: AttentionLifecycleFilter): boolean {
  if (filter === 'active') return item.state === 'open'
  if (filter === 'snoozed') return item.state === 'snoozed'
  return item.state === 'resolved'
}

export function createAttentionInboxStore(dependencies: AttentionInboxStoreDependencies): AttentionInboxStore {
  const capabilities = ref<AttentionInboxCapabilities>(disabledCapabilities)
  const items = ref(new Map<string, AttentionInboxItem>())
  const recoveryItems = ref(new Map<string, AttentionRecoveryItem>())
  const cursors = new Map<string, string | null>()
  const counts = reactive(new Map<string, AttentionInboxCounts>())
  const scopes = new Map<string, AttentionInboxScope>()
  const isLoading = ref(false)
  const errorMessage = ref('')
  const inFlight = new Set<string>()
  const seenWrites = shallowReactive(new Map<string, Promise<boolean>>())
  const explicitWrites = new Set<string>()
  const routes = reactive(new Map<string, InteractionLookup>())
  const attempts = reactive(new Map<string, { target: InteractionTarget; uuid: string; revision?: number; itemID?: string; notDelivered?: boolean }>())
  const reads = new Map<string, number>()

  // Eligibility is a projection of the original request and the current
  // native turn. A turn-only transition does not bump the item's revision.
  const turns = new Map<string, { active?: string; ended: Set<string>; stopped: Set<string> }>()

  function fenced(item: AttentionInboxItem): boolean {
    const known = turns.get(item.session.id)
    if (item.provider !== 'codex' || !known) return false
    const origin = item.request_turn_id
    if (!origin) return true
    if (known.stopped.has(origin)) return true
    if (known.active && item.request_verified && item.verified_for_turn === known.active &&
        !known.ended.has(known.active)) return false
    return known.ended.has(origin) || !!known.active && known.active !== origin
  }

  function sameSource(a: AttentionInboxItem, b: AttentionInboxItem): boolean {
    return a.item_id === b.item_id && a.daemon.id === b.daemon.id && a.session.id === b.session.id &&
      a.provider === b.provider && a.kind === b.kind && a.request_id === b.request_id &&
      (!a.source_event_id || a.source_event_id === b.source_event_id) &&
      (!a.source_event_key || a.source_event_key === b.source_event_key) &&
      (!a.request_turn_id || a.request_turn_id === b.request_turn_id)
  }

  function onTurn(event: any) {
    if (event.agent_id || event.actor_scope === 'subagent' || event.resync || !event.session_id || !event.turn_id) return
    const affected = [...items.value.values()].filter(item => item.session.id === event.session_id &&
      (!event.daemon_id || item.daemon.id === event.daemon_id) && item.provider === 'codex' &&
      ['open', 'snoozed', 'result_unknown'].includes(item.state))
    if (!affected.length) return
    const state = turns.get(event.session_id) ?? { active: undefined, ended: new Set<string>(), stopped: new Set<string>() }
    if (event.turn_status === 'running') {
      if (state.ended.has(event.turn_id)) return
      state.active = event.turn_id
    } else if (['completed','failed','interrupt_requested','interrupted','abandoned'].includes(event.turn_status)) {
      state.ended.add(event.turn_id)
      if (!['completed','failed'].includes(event.turn_status)) state.stopped.add(event.turn_id)
    } else return
    turns.set(event.session_id, state)
    for (const item of affected) {
      if (!fenced(item)) continue
      const target = interactionTarget(item)
      routes.set(key(target), { route: 'syncing' })
      if (item.state !== 'result_unknown') {
        upsert({ ...item, state: 'result_unknown', allowed_actions: [] })
        void verify(target)
      }
    }
  }

  function decision(target: InteractionTarget): Decision {
    const id = key(target)
    const route = routes.get(id)
    const item = route?.route === 'actions' ? itemById(route.item.item_id) : undefined
    if (item && ((target.host && item.daemon.id !== target.host) ||
      (target.turn && item.request_turn_id && item.request_turn_id !== target.turn) ||
      (target.eventKey && item.source_event_key && item.source_event_key !== target.eventKey))) return {phase:'syncing'}
    if (item?.state === 'resolved' || item?.state === 'expired') return { phase: 'handled', item }
    if (attempts.has(id) || item?.state === 'submitting' || item?.state === 'result_unknown') return { phase: 'unknown', item }
    if (route?.route === 'detail') {
      if ((route.request_turn_id && target.turn !== route.request_turn_id) ||
          (route.source_event_key && target.eventKey !== route.source_event_key)) return { phase: 'syncing' }
      const { route: _, ...proof } = route
      return { phase: 'detail', ...proof }
    }
    if (route?.route !== 'actions' || !item || item.revision !== route.item.revision || !allowedActions(item).length) return { phase: 'syncing', item }
    return { phase: 'actions', item }
  }

  const projectionDelays = [250, 750, 2000, 4000, 8000]
  async function verify(target: InteractionTarget, round = 0): Promise<void> {
    const id = key(target)
    const serial = ++requestSequence
    reads.set(id, serial)
    let result: InteractionLookup | undefined
    try { result = await dependencies.api.lookup?.(target) } catch { /* fail closed */ }
    if (reads.get(id) !== serial) return
    if (decision(target).phase === 'handled') { reads.delete(id); return }
    let waiting = result?.route === 'syncing'
    if (result?.route === 'actions' && result.item?.session && key(interactionTarget(result.item)) === id) {
      const before = itemById(result.item.item_id)
      if ((before && !sameSource(before, result.item)) ||
          (target.host && result.item.daemon.id !== target.host) ||
          (target.turn && result.item.request_turn_id && target.turn !== result.item.request_turn_id) ||
          (target.eventKey && result.item.source_event_key && target.eventKey !== result.item.source_event_key) ||
          (['open','snoozed'].includes(result.item.state) && fenced(result.item))) {
        routes.set(id,{route:'syncing'})
        reads.delete(id)
        return
      }
      upsert(result.item)
      // The lookup may attach exact source identifiers absent on the list DTO.
      // Retain them only for this exact revision; never merge across updates.
      const match=itemById(result.item.item_id)
      if (match && match.revision===result.item.revision && result.item.source_event_id &&
          key(interactionTarget(match))===id && match.daemon.id===result.item.daemon.id) {
        if (match.state !== result.item.state) adjustLoadedCounts(match,result.item)
        items.value.set(match.item_id,result.item)
      }
      const latest = itemById(result.item.item_id)
      if (latest?.revision === result.item.revision) routes.set(id, result)
      else waiting = !!latest && latest.revision > result.item.revision
    } else if (target.eventKey || target.turn || !waiting || routes.get(id)?.route !== 'actions') {
      routes.set(id, result?.route === 'detail' ? result : { route: 'syncing' })
    }
    // Projection may lag the native request. Only repeat the read, and invalidate
    // this chain on logout, a manual check, or a newer WS projection.
    if (waiting && round < projectionDelays.length && decision(target).phase === 'syncing') {
      setTimeout(() => {
        if (reads.get(id) === serial) void verify(target, round + 1)
      }, projectionDelays[round])
    } else reads.delete(id)
  }

  function beginDetail(target: InteractionTarget): boolean {
    if (decision(target).phase !== 'detail') return false
    attempts.set(key(target), { target, uuid: dependencies.uuid() })
    return true
  }
  const removedRevisions = new Map<string, number>()
  const removedRecoveryRevisions = new Map<string, number>()
  const latestScopeRequest = new Map<string, number>()
  let started = false
  let generation = 0
  let requestSequence = 0
  let unsubscribe: (() => unknown) | null = null

  const isAvailable = computed(() => capabilities.value.enabled)

  function matchesScope(item: AttentionInboxItem, scope: AttentionInboxScope): boolean {
    return scope.type === 'global' || item.daemon.id === scope.daemonId
  }

  function recoveryMatchesScope(item: AttentionRecoveryItem, scope: AttentionInboxScope): boolean {
    return scope.type === 'global' || item.daemon.id === scope.daemonId
  }

  function recoveryContribution(item: AttentionRecoveryItem | undefined): { open: number; snoozed: number } {
    return { open: item?.state === 'open' ? 1 : 0, snoozed: item?.state === 'snoozed' ? 1 : 0 }
  }

  function adjustRecoveryLoadedCounts(
    previous: AttentionRecoveryItem | undefined,
    current: AttentionRecoveryItem | undefined,
    skippedKeys: ReadonlySet<string> = new Set(),
  ): void {
    for (const [key, scope] of scopes) {
      if (skippedKeys.has(key)) continue
      adjustRecoveryCount(
        key,
        previous && recoveryMatchesScope(previous, scope) ? previous : undefined,
        current && recoveryMatchesScope(current, scope) ? current : undefined,
      )
    }
  }

  function adjustRecoveryCount(
    key: string,
    previous: AttentionRecoveryItem | undefined,
    current: AttentionRecoveryItem | undefined,
  ): void {
    const exact = counts.get(key)
    if (!exact) return
    const before = recoveryContribution(previous)
    const after = recoveryContribution(current)
    counts.set(key, {
      ...exact,
      recovery_open: Math.max(0, (exact.recovery_open ?? 0) - before.open + after.open),
      recovery_snoozed: Math.max(0, (exact.recovery_snoozed ?? 0) - before.snoozed + after.snoozed),
      ...(exact.attention_required !== undefined ? {
        attention_required: Math.max(0, exact.attention_required - before.open + after.open),
      } : {}),
    })
  }

  function upsertRecovery(item: AttentionRecoveryItem, skippedKeys: ReadonlySet<string> = new Set()): void {
    const removedRevision = removedRecoveryRevisions.get(item.recovery_id)
    if (removedRevision !== undefined && removedRevision >= item.revision) return
    const existing = recoveryItems.value.get(item.recovery_id)
    if (existing && existing.revision >= item.revision) return
    if (removedRevision !== undefined) removedRecoveryRevisions.delete(item.recovery_id)
    adjustRecoveryLoadedCounts(existing, item, skippedKeys)
    const next = new Map(recoveryItems.value)
    next.set(item.recovery_id, item)
    recoveryItems.value = next
  }

  function removeRecovery(
    recoveryID: string,
    lastRevision?: number,
    skippedKeys: ReadonlySet<string> = new Set(),
  ): void {
    const existing = recoveryItems.value.get(recoveryID)
    if (lastRevision !== undefined) {
      removedRecoveryRevisions.set(recoveryID, Math.max(lastRevision, removedRecoveryRevisions.get(recoveryID) ?? 0))
    }
    if (!existing || (lastRevision !== undefined && existing.revision > lastRevision)) return
    adjustRecoveryLoadedCounts(existing, undefined, skippedKeys)
    const next = new Map(recoveryItems.value)
    next.delete(recoveryID)
    recoveryItems.value = next
  }

  function contribution(item: AttentionInboxItem | undefined): AttentionInboxCounts {
    return {
      actionable: item && (item.state === 'open' || item.state === 'result_unknown') && item.allowed_actions.length > 0 ? 1 : 0,
      open: item?.state === 'open' ? 1 : 0,
      snoozed: item?.state === 'snoozed' ? 1 : 0,
      submitting: item?.state === 'submitting' ? 1 : 0,
      result_unknown: item?.state === 'result_unknown' ? 1 : 0,
    }
  }

  function adjustCount(key: string, previous: AttentionInboxItem | undefined, current: AttentionInboxItem | undefined): void {
    const exact = counts.get(key)
    if (!exact) return
    const before = contribution(previous)
    const after = contribution(current)
    counts.set(key, {
      ...exact,
      actionable: Math.max(0, exact.actionable - before.actionable + after.actionable),
      open: Math.max(0, exact.open - before.open + after.open),
      snoozed: Math.max(0, exact.snoozed - before.snoozed + after.snoozed),
      submitting: Math.max(0, exact.submitting - before.submitting + after.submitting),
      result_unknown: Math.max(0, exact.result_unknown - before.result_unknown + after.result_unknown),
      ...(exact.attention_required !== undefined ? {
        attention_required: Math.max(0, exact.attention_required - before.actionable + after.actionable),
      } : {}),
    })
  }

  function adjustLoadedCounts(
    previous: AttentionInboxItem | undefined,
    current: AttentionInboxItem | undefined,
    skippedKeys: ReadonlySet<string> = new Set(),
  ): void {
    for (const [key, scope] of scopes) {
      if (skippedKeys.has(key)) continue
      adjustCount(
        key,
        previous && matchesScope(previous, scope) ? previous : undefined,
        current && matchesScope(current, scope) ? current : undefined,
      )
    }
  }

  function reconcileNonDelivery(item: AttentionInboxItem): boolean {
    const id = key(interactionTarget(item))
    const attempt = attempts.get(id)
    if (!attempt?.notDelivered || attempt.itemID !== item.item_id || attempt.revision === undefined ||
        item.revision <= attempt.revision || item.state !== 'open' || item.submitted_at !== null ||
        item.last_error?.code !== 'daemon_unreachable') return false
    attempts.delete(id)
    routes.set(id, {route:'actions', item})
    return true
  }

  function upsert(item: AttentionInboxItem, adjustCounts = true, skippedCountKeys: ReadonlySet<string> = new Set()): void {
    const removedRevision = removedRevisions.get(item.item_id)
    if (removedRevision !== undefined && removedRevision >= item.revision) return
    const existing = items.value.get(item.item_id)
    // Metadata writes can omit source fields. Preserve only an unchanged
    // source, never a proof received for another turn or a prior revision.
    if (existing?.request_turn_id && item.source_event_id === existing.source_event_id &&
        item.source_event_key === existing.source_event_key && !item.request_turn_id) {
      item = { ...item, request_turn_id: existing.request_turn_id }
    }
    if ((item.state === 'open' || item.state === 'snoozed') && fenced(item)) {
      item = { ...item, state: 'result_unknown', allowed_actions: [] }
    }
    if (existing && existing.revision >= item.revision && !(existing.revision === item.revision &&
        item.provider === 'codex' && item.state === 'result_unknown' &&
        ['open','snoozed'].includes(existing.state) && sameSource(existing,item))) return
    if (removedRevision !== undefined) removedRevisions.delete(item.item_id)
    if (item.state === 'resolved' || item.state === 'expired') {
      const id = key(interactionTarget(item))
      routes.set(id, {route:'actions', item})
      attempts.delete(id)
    }
    if (adjustCounts) adjustLoadedCounts(existing, item, skippedCountKeys)
    const next = new Map(items.value)
    next.set(item.item_id, item)
    items.value = next
    reconcileNonDelivery(item)
  }

  function remove(itemID: string, lastRevision?: number, skippedCountKeys: ReadonlySet<string> = new Set()): void {
    const existing = items.value.get(itemID)
    if (lastRevision !== undefined) {
      removedRevisions.set(itemID, Math.max(lastRevision, removedRevisions.get(itemID) ?? 0))
    }
    if (!existing || (lastRevision !== undefined && existing.revision > lastRevision)) return
    adjustLoadedCounts(existing, undefined, skippedCountKeys)
    const next = new Map(items.value)
    next.delete(itemID)
    items.value = next
  }

  function syncLiveUpdates(): void {
    if (!started) return
    if (!capabilities.value.enabled) {
      unsubscribe?.()
      unsubscribe = null
      return
    }
    if (unsubscribe) return
    unsubscribe = dependencies.webSocket.onEvent(onEvent)
    dependencies.webSocket.connect()
  }

  async function refresh(scope: AttentionInboxScope = { type: 'global' }): Promise<void> {
    const requestGeneration = generation
    const key = scopeKey(scope)
    const requestID = ++requestSequence
    latestScopeRequest.set(key, requestID)
    const baselineRevisions = new Map(
      [...items.value.values()]
        .filter(item => matchesScope(item, scope))
        .map(item => [item.item_id, item.revision] as const),
    )
    const baselineRecoveryRevisions = new Map(
      [...recoveryItems.value.values()]
        .filter(item => recoveryMatchesScope(item, scope))
        .map(item => [item.recovery_id, item.revision] as const),
    )
    scopes.set(key, scope.type === 'global' ? { type: 'global' } : { type: 'daemon', daemonId: scope.daemonId })
    isLoading.value = true
    try {
      const snapshot = await dependencies.api.list({ scope, states: [...allStates], limit: 50 })
      if (requestGeneration !== generation || latestScopeRequest.get(key) !== requestID) return
      capabilities.value = snapshot.capabilities
      counts.set(key, snapshot.counts)
      cursors.set(key, snapshot.next_cursor)
      const snapshotRecoveryItems = snapshot.recovery_items ?? []
      const snapshotIDs = new Set(snapshot.items.map(item => item.item_id))
      const skippedCountKeys = new Set([key])
      for (const item of snapshot.items) {
        const removedRevision = removedRevisions.get(item.item_id)
        if (removedRevision !== undefined && removedRevision >= item.revision) {
          adjustCount(key, item, undefined)
          continue
        }
        const current = items.value.get(item.item_id)
        if (current && current.revision > item.revision) {
          adjustCount(key, item, current)
        } else {
          upsert(item, true, skippedCountKeys)
        }
      }
      for (const current of [...items.value.values()]) {
        if (!matchesScope(current, scope) || snapshotIDs.has(current.item_id)) continue
        const baselineRevision = baselineRevisions.get(current.item_id)
        if (baselineRevision !== undefined && current.revision <= baselineRevision) {
          remove(current.item_id, undefined, skippedCountKeys)
        } else {
          adjustCount(key, undefined, current)
        }
      }
      const snapshotRecoveryIDs = new Set(snapshotRecoveryItems.map(item => item.recovery_id))
      for (const recovery of snapshotRecoveryItems) {
        const removedRevision = removedRecoveryRevisions.get(recovery.recovery_id)
        if (removedRevision !== undefined && removedRevision >= recovery.revision) {
          adjustRecoveryCount(key, recovery, undefined)
          continue
        }
        const current = recoveryItems.value.get(recovery.recovery_id)
        if (current && current.revision > recovery.revision) {
          adjustRecoveryCount(key, recovery, current)
        } else {
          upsertRecovery(recovery, skippedCountKeys)
        }
      }
      for (const current of [...recoveryItems.value.values()]) {
        if (!recoveryMatchesScope(current, scope) || snapshotRecoveryIDs.has(current.recovery_id)) continue
        const baselineRevision = baselineRecoveryRevisions.get(current.recovery_id)
        if (baselineRevision !== undefined && current.revision <= baselineRevision) {
          removeRecovery(current.recovery_id, undefined, skippedCountKeys)
        } else {
          adjustRecoveryCount(key, undefined, current)
        }
      }
      syncLiveUpdates()
      errorMessage.value = ''
    } catch (error) {
      errorMessage.value = error instanceof AttentionInboxApiError ? error.message : 'Attention Inbox is unavailable'
    } finally {
      isLoading.value = false
    }
  }

  async function loadMore(scope: AttentionInboxScope = { type: 'global' }): Promise<void> {
    const requestGeneration = generation
    const key = scopeKey(scope)
    const cursor = cursors.get(key)
    if (!cursor || inFlight.has(`page:${key}`)) return
    const requestID = ++requestSequence
    latestScopeRequest.set(key, requestID)
    inFlight.add(`page:${key}`)
    try {
      const snapshot = await dependencies.api.list({ scope, states: [...allStates], cursor, limit: 50 })
      if (requestGeneration !== generation || latestScopeRequest.get(key) !== requestID) return
      capabilities.value = snapshot.capabilities
      counts.set(key, snapshot.counts)
      cursors.set(key, snapshot.next_cursor)
      const skippedCountKeys = new Set([key])
      for (const item of snapshot.items) {
        const removedRevision = removedRevisions.get(item.item_id)
        if (removedRevision !== undefined && removedRevision >= item.revision) {
          adjustCount(key, item, undefined)
          continue
        }
        const current = items.value.get(item.item_id)
        if (current && current.revision > item.revision) adjustCount(key, item, current)
        else upsert(item, true, skippedCountKeys)
      }
      for (const recovery of snapshot.recovery_items ?? []) {
        const removedRevision = removedRecoveryRevisions.get(recovery.recovery_id)
        if (removedRevision !== undefined && removedRevision >= recovery.revision) {
          adjustRecoveryCount(key, recovery, undefined)
          continue
        }
        const current = recoveryItems.value.get(recovery.recovery_id)
        if (current && current.revision > recovery.revision) adjustRecoveryCount(key, recovery, current)
        else upsertRecovery(recovery, skippedCountKeys)
      }
      errorMessage.value = ''
    } catch (error) {
      errorMessage.value = error instanceof AttentionInboxApiError ? error.message : 'Unable to load more items'
    } finally {
      if (generation === requestGeneration) inFlight.delete(`page:${key}`)
    }
  }

  function onEvent(event: any): void {
    if (event?.type === 'turn_status') return onTurn(event)
    if (event?.type === 'attention_item_changed' && event.item) {
      const item = event.item as AttentionInboxItem
      const existing = items.value.get(item.item_id)
      const uncertainScopes = new Map<string, AttentionInboxScope>()
      if (!existing) {
        for (const [key, scope] of scopes) {
          if (counts.has(key) && cursors.get(key) && matchesScope(item, scope)) uncertainScopes.set(key, scope)
        }
      }
      upsert(item, true, new Set(uncertainScopes.keys()))
      const target = interactionTarget(item)
      const id = key(target)
      if (item.state === 'open' && (!existing || item.revision > existing.revision) &&
          (reads.has(id) || routes.has(id)) && decision(target).phase === 'syncing') {
        void verify(target)
      }
      for (const scope of uncertainScopes.values()) void refresh(scope)
      return
    }
    if (event?.type === 'attention_item_removed' && typeof event.item_id === 'string') {
      const wasLoaded = items.value.has(event.item_id)
      remove(event.item_id, typeof event.last_revision === 'number' ? event.last_revision : undefined)
      if (!wasLoaded) {
        for (const [key, scope] of scopes) {
          if (counts.has(key) && cursors.get(key)) void refresh(scope)
        }
      }
      return
    }
    if (event?.type === 'attention_recovery_changed' && event.recovery) {
      upsertRecovery(event.recovery as AttentionRecoveryItem)
      return
    }
    if (event?.type === 'attention_recovery_removed' && typeof event.recovery_id === 'string') {
      removeRecovery(
        event.recovery_id,
        typeof event.last_revision === 'number' ? event.last_revision : undefined,
      )
      return
    }
    if (event?.type === 'connection_restored') {
      for (const { target } of attempts.values()) void verify(target)
      const loadedScopes = [...scopes.values()]
      void (async () => {
        for (const scope of loadedScopes) await refresh(scope)
      })()
    }
  }

  async function start(): Promise<void> {
    if (started) return
    started = true
    await refresh({ type: 'global' })
  }

  function stop(): void {
    unsubscribe?.()
    unsubscribe = null
    started = false
    generation += 1
    capabilities.value = disabledCapabilities
    items.value = new Map()
    recoveryItems.value = new Map()
    cursors.clear()
    counts.clear()
    scopes.clear()
    latestScopeRequest.clear()
    inFlight.clear()
    seenWrites.clear()
    explicitWrites.clear()
    routes.clear()
    turns.clear()
    attempts.clear()
    reads.clear()
    removedRevisions.clear()
    removedRecoveryRevisions.clear()
    isLoading.value = false
    errorMessage.value = ''
  }

  function allowedActions(item: AttentionInboxItem): AttentionInboxAction[] {
    if (item.state !== 'open' || fenced(item) || attempts.has(key(interactionTarget(item)))) return []
    if (item.expires_at && !(Date.parse(item.expires_at) > Date.now())) return []
    if (capabilities.value.mode !== 'on') return []
    if (!capabilities.value.remote_response_enabled) return []
    if (!capabilities.value.providers[item.provider]?.remote_response) return []
    return item.allowed_actions
  }

  function itemsFor(scope: AttentionInboxScope, filter: AttentionLifecycleFilter): AttentionInboxItem[] {
    return [...items.value.values()]
      .filter(item => scope.type === 'global' || item.daemon.id === scope.daemonId)
      .filter(item => lifecycleMatches(item, filter))
      .sort(prioritySort)
  }

  function itemById(itemID: string): AttentionInboxItem | undefined {
    return items.value.get(itemID)
  }

  function recoveryItemsFor(scope: AttentionInboxScope, filter: AttentionLifecycleFilter): AttentionRecoveryItem[] {
    return [...recoveryItems.value.values()]
      .filter(item => recoveryMatchesScope(item, scope))
      .filter(item => recoveryLifecycleMatches(item, filter))
      .sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at)
        || right.recovery_id.localeCompare(left.recovery_id))
  }

  function recoveryById(recoveryID: string): AttentionRecoveryItem | undefined {
    return recoveryItems.value.get(recoveryID)
  }

  function actionableCount(scope: AttentionInboxScope): number {
    const exact = counts.get(scopeKey(scope))
    if (exact) return exact.actionable
    return [...items.value.values()].filter(item =>
      (scope.type === 'global' || item.daemon.id === scope.daemonId)
      && (item.state === 'open' || item.state === 'result_unknown')
      && allowedActions(item).length > 0,
    ).length
  }

  function attentionCount(scope: AttentionInboxScope): number {
    const exact = counts.get(scopeKey(scope))
    if (exact) return exact.attention_required ?? exact.actionable + (exact.recovery_open ?? 0)
    return actionableCount(scope) + recoveryItemsFor(scope, 'active').length
  }

  function hasMore(scope: AttentionInboxScope): boolean {
    return Boolean(cursors.get(scopeKey(scope)))
  }

  function acceptError(itemID: string, error: unknown, report = true): void {
    if (error instanceof AttentionInboxApiError && error.code === 'item_not_found') {
      remove(itemID, Number.MAX_SAFE_INTEGER)
      if (report) errorMessage.value = ''
      return
    }
    if (error instanceof AttentionInboxApiError && error.item) upsert(error.item)
    if (report) errorMessage.value = error instanceof Error ? error.message : 'Attention Inbox request failed'
  }

  // Only a metadata intent may wait for its own automatic seen write.
  // Decisions have a separate, non-replaying path.
  function mark(id: string, write: () => Promise<boolean>): Promise<boolean> {
    const pending = seenWrites.get(id)
    if (pending) return pending
    if (explicitWrites.has(id)) return Promise.resolve(false)
    const task = write().finally(() => {
      if (seenWrites.get(id) === task) seenWrites.delete(id)
    })
    seenWrites.set(id, task)
    return task
  }

  async function change(id: string, operation: 'snooze' | 'restore', until?: Date,
    valid = () => true, recovery = false): Promise<boolean> {
    const token = recovery ? 'recovery:' + id : id
    if (explicitWrites.has(token) || !valid()) return false
    const original = recovery ? recoveryById(id) : itemById(id)
    const expected = operation === 'restore' ? 'snoozed' : 'open'
    if (!original || original.state !== expected) return false
    const epoch = generation
    const mode = capabilities.value.mode
    explicitWrites.add(token)
    try {
      const seen = seenWrites.get(token)
      if (seen && !await seen) return false
      if (epoch !== generation || !valid() || !isAvailable.value || mode !== capabilities.value.mode) return false
      if (original.kind === 'recovery') {
        const latest = recoveryById(id)
        if (latest?.state !== expected || original.daemon.id !== latest.daemon.id ||
            original.created_at !== latest.created_at) return false
        return await mutateRecovery(id, operation, until?.toISOString())
      }
      const latest = itemById(id)
      if (latest?.state !== expected || !sameSource(original, latest) || fenced(latest) ||
          attempts.has(key(interactionTarget(latest))) ||
          (latest.expires_at && !(Date.parse(latest.expires_at) > Date.now()))) return false
      return await mutate(id, operation, until?.toISOString())
    } finally {
      if (generation === epoch) explicitWrites.delete(token)
    }
  }

  async function mutate(itemID: string, operation: AttentionMetadataOperation, snoozedUntil?: string): Promise<boolean> {
    const current = itemById(itemID)
    if (!current || inFlight.has(itemID)) return false
    const requestGeneration = generation
    inFlight.add(itemID)
    try {
      const response = await dependencies.api.mutate({
        itemId: itemID, expectedRevision: current.revision, operation, snoozedUntil,
      })
      const latest = itemById(itemID)
      if (requestGeneration !== generation || !latest || !sameSource(current, latest) ||
          !sameSource(current, { ...response.item, request_turn_id: response.item.request_turn_id ?? current.request_turn_id }) ||
          response.item.revision < latest.revision) return false
      upsert(response.item)
      if (operation !== 'mark_seen' && itemById(itemID)?.state !== (operation === 'restore' ? 'open' : 'snoozed')) return false
      return true
    } catch (error) {
      if (requestGeneration !== generation) return false
      const latest = itemById(itemID)
      if (latest && sameSource(current, latest) && latest.revision === current.revision) acceptError(itemID, error, false)
      return false
    } finally {
      if (requestGeneration === generation) inFlight.delete(itemID)
    }
  }

  async function submit(itemID: string, actionID: AttentionActionID, answers?: string[][], valid = () => true): Promise<boolean> {
    const current = itemById(itemID)
    if (!valid() || explicitWrites.has(itemID) || !current || inFlight.has(itemID) || !allowedActions(current).some(action => action.id === actionID)) return false
    const requestGeneration = generation
    const target = interactionTarget(current)
    const id = key(target)
    // Preserve legacy providers and pre-identity clients. For a bound Codex
    // source, read it again just before the POST, with the click already
    // locked against opposite decisions from another view.
    if (current.provider === 'codex' && (current.source_event_id || current.request_turn_id || current.source_event_key)) {
      inFlight.add(itemID)
      let result: InteractionLookup | undefined
      try { result = await dependencies.api.lookup?.(target) } catch { /* no dispatch without evidence */ }
      finally { if (generation === requestGeneration) inFlight.delete(itemID) }
      if (!valid() || generation !== requestGeneration || itemById(itemID) !== current || !allowedActions(current).some(a => a.id === actionID)) return false
      if (result?.route !== 'actions' || !sameSource(current, result.item) ||
          result.item.revision !== current.revision || !allowedActions(result.item).some(a => a.id === actionID)) {
        if (result?.route === 'actions' && sameSource(current,result.item) && result.item.revision > current.revision) {
          upsert(result.item)
        } else {
          upsert({ ...current, state:'result_unknown', allowed_actions:[] })
          routes.set(id,{route:'syncing'})
        }
        return false
      }
    }
    const uuid = dependencies.uuid()
    attempts.set(id, {target, uuid, itemID, revision: current.revision})
    routes.set(id, {route:'actions', item: current})
    inFlight.add(itemID)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const response = await Promise.race([
        dependencies.api.submit({
          itemId: itemID, expectedRevision: current.revision, actionId: actionID,
          answers: actionID === 'answer' ? answers : undefined, idempotencyKey: uuid,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timeout')), 15000)
        }),
      ])
      if (requestGeneration !== generation || response.item.item_id !== itemID ||
          key(interactionTarget(response.item)) !== id) return false
      // A receipt is not a native result. Only the item can resolve this attempt.
      upsert(response.item)
      errorMessage.value = ''
      return true
    } catch (error) {
      const attempt = attempts.get(id)
      if (requestGeneration !== generation || attempt?.uuid !== uuid) return false
      if (error instanceof AttentionInboxApiError && error.status === 503 && error.code === 'daemon_unreachable') {
        attempt.notDelivered = true
        // The authoritative restore can arrive via WebSocket before this response.
        const latest = itemById(itemID)
        if (latest && reconcileNonDelivery(latest)) return false
      }
      if (error instanceof AttentionInboxApiError && error.status >= 400 && error.status < 500) {
        acceptError(itemID, error)
        if (['stale_revision','action_not_allowed','answers_invalid','invalid_request'].includes(error.code)) attempts.delete(id)
      }
      void verify(target)
      return false
    } finally {
      clearTimeout(timer)
      if (requestGeneration === generation) inFlight.delete(itemID)
    }
  }

  async function mutateRecovery(
    recoveryID: string,
    operation: AttentionMetadataOperation,
    snoozedUntil?: string,
  ): Promise<boolean> {
    const current = recoveryById(recoveryID)
    if (!current || !dependencies.api.mutateRecovery || inFlight.has(`recovery:${recoveryID}`)) return false
    const requestGeneration = generation
    inFlight.add(`recovery:${recoveryID}`)
    try {
      const response = await dependencies.api.mutateRecovery({
        recoveryId: recoveryID, expectedRevision: current.revision, operation, snoozedUntil,
      })
      if (requestGeneration !== generation) return false
      const latest = recoveryById(recoveryID)
      if (!latest || latest.daemon.id !== current.daemon.id || response.recovery.daemon.id !== current.daemon.id ||
          response.recovery.recovery_id !== recoveryID || response.recovery.revision < latest.revision) return false
      upsertRecovery(response.recovery)
      if (operation !== 'mark_seen' && recoveryById(recoveryID)?.state !== (operation === 'restore' ? 'open' : 'snoozed')) return false
      return true
    } catch (error) {
      if (requestGeneration !== generation) return false
      if (error instanceof AttentionInboxApiError && error.recovery &&
          recoveryById(recoveryID) === current && error.recovery.recovery_id === recoveryID &&
          error.recovery.daemon.id === current.daemon.id) upsertRecovery(error.recovery)
      return false
    } finally {
      if (requestGeneration === generation) inFlight.delete(`recovery:${recoveryID}`)
    }
  }

  return {
    capabilities, isAvailable, isLoading, errorMessage,
    start, stop, refresh, loadMore, hasMore, itemsFor, itemById,
    recoveryItemsFor, recoveryById, actionableCount, attentionCount, allowedActions,
    markingSeen: id => seenWrites.has(id),
    markSeen: id => mark(id, () => mutate(id, 'mark_seen')),
    snooze: (id, until, valid) => change(id, 'snooze', until, valid),
    restore: (id, valid) => change(id, 'restore', undefined, valid),
    markRecoverySeen: id => mark('recovery:' + id, () => mutateRecovery(id, 'mark_seen')),
    snoozeRecovery: (id, until, valid) => change(id, 'snooze', until, valid, true),
    restoreRecovery: (id, valid) => change(id, 'restore', undefined, valid, true),
    submit, decision, verify, beginDetail,
  }
}

let singleton: AttentionInboxStore | null = null

export function useAttentionInbox(): AttentionInboxStore {
  if (!singleton) {
    const socket = useWebSocket()
    singleton = createAttentionInboxStore({
      api: {
        list: listAttentionInbox,
        lookup: lookupInteraction,
        mutate: mutateAttentionItem,
        mutateRecovery: mutateAttentionRecovery,
        submit: submitAttentionAction,
      },
      webSocket: { connect: socket.connect, onEvent: socket.onEvent as (handler: (event: any) => void) => () => unknown },
      uuid: createClientId,
    })
  }
  return singleton
}

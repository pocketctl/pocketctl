import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { actTeamInteraction, setTeamApprovalPolicy, listTeamInteractions, TeamApiError } from '../services/teamClient'
import type { TeamPrivateInteraction, TeamSharedApproval, TeamApprovalPolicy, TeamInteractionList } from '../types/team'
import { sameTeamSnapshot } from '../utils/teamSnapshot'
import { useAuth } from './useAuth'
import { getRelayOrigin } from './useEnv'
import { useLocale } from './useLocale'
import { useWebSocket } from './useWebSocket'

function lostAccess(failure: unknown): boolean {
  return failure instanceof TeamApiError && ([401, 403, 404].includes(failure.status) ||
    ['team_feature_disabled', 'request_identity_changed'].includes(failure.code))
}

function mergeRows<T>(current: T[], incoming: T[], removed: string[], key: (row: T) => string, older: boolean) {
  const rows = new Map(current.map(row => [key(row), row]))
  for (const id of removed) rows.delete(id)
  for (const row of incoming) {
    if (!older || !rows.has(key(row))) rows.set(key(row), row)
  }
  return Array.from(rows.values())
}

export function useTeamInteractions(session: Readonly<Ref<string>>, enabled: Readonly<Ref<boolean>>, idlePolling?: Readonly<Ref<boolean>>) {
  const { user, accessToken } = useAuth()
  const { t } = useLocale()
  const { connected, onEvent } = useWebSocket()
  const items = ref<TeamPrivateInteraction[]>([])
  const sharedApprovals = ref<TeamSharedApproval[]>([])
  const grouped = ref(false)
  const policies = ref<TeamApprovalPolicy[]>([])
  const more = ref(false)
  const loadingMore = ref(false)
  let legacyLimit = 100
  let liveCursor: string | undefined
  let olderCursor: string | undefined
  const feedback = ref('')
  const stale = ref(false)
  const error = ref('')
  const busy = ref('')
  const keys = new Map<string, string>()
  const canLoad = computed(() => !!(enabled.value && session.value && user.value?.id && accessToken.value))
  let scopeGeneration = 0
  let origin = getRelayOrigin()
  let reads = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  let mounted = false
  let detach: (() => void) | undefined

  function identity() {
    const scope = scopeGeneration
    return { userId: user.value!.id, origin, isCurrent: () => scope === scopeGeneration }
  }

  function clearHistory() {
    liveCursor = olderCursor = undefined
    legacyLimit = 100
    policies.value = []; grouped.value = false; more.value = false
    items.value = []
    sharedApprovals.value = []
  }

  function clear() {
    clearHistory()
    ++scopeGeneration
    origin = getRelayOrigin()
    reads = Promise.resolve()
    clearTimeout(timer)
    loadingMore.value = false
    feedback.value = ''
    stale.value = false
    busy.value = ''
    error.value = ''
    keys.clear()
  }

  function schedule() {
    clearTimeout(timer)
    // Never extend the refresh interval of visible private data, pending
    // decisions, failed reads, or a legacy source without an incremental cursor.
    const idle = idlePolling?.value && liveCursor && !stale.value && !busy.value &&
      !items.value.length && !policies.value.length && !sharedApprovals.value.some(row => row.state === 'pending')
    if (mounted && canLoad.value) timer = setTimeout(refresh, idle ? 10_000 : 2_000)
  }

  function mergeHistory(result: TeamInteractionList, older: boolean) {
    const incoming = result.items ?? []
    const shared = result.shared_approvals ?? []
    if (!incoming.length && !shared.length && !result.removed_item_ids?.length && !result.removed_event_ids?.length) return
    // A live event can change visibility without an explicit private item deletion.
    // An older page, on the other hand, may only fill gaps in the current view.
    const replaced = new Set(result.removed_event_ids)
    for (const row of shared) replaced.add(row.event_id)
    for (const item of incoming) if (item.event_id) replaced.add(item.event_id)
    const occupied = new Set(older ? sharedApprovals.value.map(row => row.event_id) : [])
    if (older) for (const item of items.value) if (item.event_id) occupied.add(item.event_id)
    const retained = older ? items.value : items.value.filter(item => !item.event_id || !replaced.has(item.event_id))
    const additions = older ? incoming.filter(item => !item.event_id || !occupied.has(item.event_id)) : incoming
    items.value = mergeRows(retained, additions, result.removed_item_ids ?? [], item => item.item_id, older)
    const privateEvents = new Set(items.value.map(item => item.event_id))
    sharedApprovals.value = mergeRows(sharedApprovals.value, shared, result.removed_event_ids ?? [], row => row.event_id, older)
      .filter(row => !privateEvents.has(row.event_id))
  }

  async function read(older: boolean, scope: number) {
    if (!mounted || !canLoad.value || scope !== scopeGeneration || (older && !more.value)) return
    clearTimeout(timer)
    try {
      const limit = liveCursor ? 100 : Math.min(5000, legacyLimit + (older ? 100 : 0))
      const cursor = older && olderCursor ? { before: olderCursor } : liveCursor ? { after: liveCursor } : undefined
      let result = await listTeamInteractions(session.value, identity(), limit, cursor)
      if (scope !== scopeGeneration) return
      if (result.reset_required) {
        // Discard the invalidated view before retrying, even if that read fails.
        clearHistory()
        stale.value = true
        result = await listTeamInteractions(session.value, identity(), 100)
        if (scope !== scopeGeneration) return
        if (result.reset_required) throw new Error('Approval history reset pending')
      }
      if (!result.sync_cursor || !liveCursor) {
        legacyLimit = result.sync_cursor ? 100 : limit
        liveCursor = result.sync_cursor
        olderCursor = result.next_before || undefined
        grouped.value = !!result.approval_groups_v1
        if (!sameTeamSnapshot(policies.value, result.approval_calls ?? [])) policies.value = result.approval_calls ?? []
        items.value = result.items
        sharedApprovals.value = result.shared_approvals ?? []
        more.value = liveCursor ? !!olderCursor : !!result.more_approvals && legacyLimit < 5000
        stale.value = false
      } else {
        mergeHistory(result, older)
        if (older) {
          olderCursor = result.next_before || undefined
          more.value = !!olderCursor
        } else {
          liveCursor = result.sync_cursor
          if (result.approval_calls && !sameTeamSnapshot(policies.value, result.approval_calls)) policies.value = result.approval_calls
          stale.value = false
        }
      }
    } catch (failure) {
      if (scope !== scopeGeneration) return
      if (lostAccess(failure)) {
        clear()
        schedule()
        return
      }
      stale.value = true
    } finally {
      if (scope === scopeGeneration) schedule()
    }
  }

  function enqueueRead(older: boolean) {
    clearTimeout(timer)
    const scope = scopeGeneration
    // Serialize page reads with live deltas; a page must never advance the live cursor.
    reads = reads.then(() => read(older, scope))
    return reads
  }

  function refresh() {
    return enqueueRead(false)
  }

  if (idlePolling) watch(idlePolling, idle => {
    if (!idle && mounted && canLoad.value) void refresh()
  })
  watch([session, enabled, () => user.value?.id, () => !!accessToken.value], () => {
    clear()
    void refresh()
  }, { flush: 'sync' })
  onMounted(() => {
    mounted = true
    detach = onEvent('connection_restored', refresh)
    void refresh()
  })
  onBeforeUnmount(() => {
    mounted = false
    detach?.()
    clear()
  })

  async function act(item: TeamPrivateInteraction, action: 'once' | 'reject') {
    const current = items.value.find(row => row.item_id === item.item_id && row.revision === item.revision)
    if (!canLoad.value || stale.value || !connected.value || busy.value || !current ||
        (current.shared_state && current.shared_state !== 'pending') || !['open', 'snoozed'].includes(current.state) ||
        !current.allowed_actions.some(option => option.id === action)) return
    const request = [item.item_id, item.revision, action].join(':')
    const key = keys.get(request) ?? crypto.randomUUID()
    keys.set(request, key)
    const scope = scopeGeneration
    busy.value = item.item_id
    error.value = ''
    try {
      await actTeamInteraction(session.value, item.item_id, key, item.revision, action, identity())
    } catch (failure) {
      if (scope !== scopeGeneration) return
      if (lostAccess(failure)) {
        clear()
        schedule()
        return
      }
      error.value = failure instanceof Error ? failure.message : t('attention.state_unknown')
    } finally {
      if (scope === scopeGeneration) {
        await refresh()
        if (scope === scopeGeneration) busy.value = ''
      }
    }
  }
  async function manage(call: string, operation: (scope: number) => Promise<void>) {
    if (!canLoad.value || !connected.value || busy.value || stale.value) return
    const scope = scopeGeneration
    busy.value = call; error.value = ''; feedback.value = ''
    try { await operation(scope) }
    catch (failure) {
      if (scope === scopeGeneration) {
        if (lostAccess(failure)) clear()
        else error.value = failure instanceof Error ? failure.message : t('attention.state_unknown')
      }
    } finally {
      if (scope === scopeGeneration) { await refresh(); if (scope === scopeGeneration) busy.value = '' }
    }
  }
  function setPolicy(policy: TeamApprovalPolicy, mode: TeamApprovalPolicy['mode']) {
    return manage(policy.call_id, async () => { await setTeamApprovalPolicy(session.value,policy,mode,identity()) })
  }
  function batch(call: string, snapshot: TeamPrivateInteraction[]) {
    return manage(call, async scope => {
      let submitted=0, skipped=0, failed=0
      for (const row of snapshot) {
        if (scope !== scopeGeneration) return
        const current=items.value.find(x=>x.item_id===row.item_id && x.call_id===call && x.revision===row.revision)
        if (!current || stale.value || !connected.value || !current.allowed_actions.some(a=>a.id==='once')) { skipped++; continue }
        const name=[row.item_id,row.revision,'once'].join(':')
        const key=keys.get(name) ?? crypto.randomUUID()
        keys.set(name,key)
        try {
          const result=await actTeamInteraction(session.value,row.item_id,key,row.revision,'once',identity()) as {outcome:string}
          if (result.outcome==='submitted' || result.outcome==='already_submitted') submitted++
          else skipped++
        } catch (failure) {
          if (lostAccess(failure)) throw failure
          if (failure instanceof TeamApiError && failure.code==='stale_revision') skipped++
          else failed++
        }
      }
      if (scope === scopeGeneration) feedback.value=t('workspace.approval_batch_result',{submitted,skipped,failed})
    })
  }
  async function loadMore() {
    if (!more.value || loadingMore.value || !canLoad.value) return
    loadingMore.value = true
    const scope = scopeGeneration
    try { await enqueueRead(true) }
    finally { if (scope === scopeGeneration) loadingMore.value = false }
  }
  return { items, sharedApprovals, stale, error, busy, connected, act, grouped, policies, setPolicy, batch, feedback, more, loadingMore, loadMore }
}

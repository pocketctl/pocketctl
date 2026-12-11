import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { actTeamInteraction, setTeamApprovalPolicy, listTeamInteractions, TeamApiError } from '../services/teamClient'
import type { TeamPrivateInteraction, TeamSharedApproval, TeamApprovalPolicy } from '../types/team'
import { useAuth } from './useAuth'
import { getRelayOrigin } from './useEnv'
import { useLocale } from './useLocale'
import { useWebSocket } from './useWebSocket'

function lostAccess(failure: unknown): boolean {
  return failure instanceof TeamApiError && ([401, 403, 404].includes(failure.status) ||
    ['team_feature_disabled', 'request_identity_changed'].includes(failure.code))
}

export function useTeamInteractions(session: Readonly<Ref<string>>, enabled: Readonly<Ref<boolean>>) {
  const { user, accessToken } = useAuth()
  const { t } = useLocale()
  const { connected, onEvent } = useWebSocket()
  const items = ref<TeamPrivateInteraction[]>([])
  const sharedApprovals = ref<TeamSharedApproval[]>([])
  const grouped = ref(false)
  const policies = ref<TeamApprovalPolicy[]>([])
  const more = ref(false)
  const loadingMore = ref(false)
  let loadedLimit = 100
  let limit = 100
  const feedback = ref('')
  const stale = ref(false)
  const error = ref('')
  const busy = ref('')
  const keys = new Map<string, string>()
  const canLoad = computed(() => !!(enabled.value && session.value && user.value?.id && accessToken.value))
  let scopeGeneration = 0
  let readGeneration = 0
  let awaitingReceiptRead = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let mounted = false
  let detach: (() => void) | undefined

  function identity() {
    const scope = scopeGeneration
    return { userId: user.value!.id, origin: getRelayOrigin(), isCurrent: () => scope === scopeGeneration }
  }

  function clear() {
    loadedLimit = 100
    loadingMore.value = false
    ++scopeGeneration
    ++readGeneration
    clearTimeout(timer)
    policies.value = []; grouped.value = false; more.value = false; limit = 100; feedback.value = ''
    items.value = []
    sharedApprovals.value = []
    stale.value = false
    awaitingReceiptRead = false
    busy.value = ''
    error.value = ''
    keys.clear()
  }

  function schedule() {
    clearTimeout(timer)
    if (mounted && canLoad.value) timer = setTimeout(refresh, 2000)
  }

  async function refresh() {
    clearTimeout(timer)
    const read = ++readGeneration
    if (!mounted || !canLoad.value) return
    try {
      const result = await listTeamInteractions(session.value, identity(), limit)
      if (read !== readGeneration) return
      loadedLimit = limit
      grouped.value = !!result.approval_groups_v1
      policies.value = result.approval_calls ?? []
      more.value = !!result.more_approvals && limit < 5000
      items.value = result.items
      sharedApprovals.value = result.shared_approvals ?? []
      stale.value = false
    } catch (failure) {
      if (read !== readGeneration) return
      if (lostAccess(failure)) {
        clear()
        schedule()
        return
      }
      stale.value = true
    } finally {
      if (read === readGeneration) {
        loadingMore.value = false
        if (awaitingReceiptRead) {
          awaitingReceiptRead = false
          busy.value = ''
        }
        schedule()
      }
    }
  }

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
        awaitingReceiptRead = true
        await refresh()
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
    limit = Math.min(5000, loadedLimit + 100)
    await refresh()
  }
  return { items, sharedApprovals, stale, error, busy, connected, act, grouped, policies, setPolicy, batch, feedback, more, loadingMore, loadMore }
}

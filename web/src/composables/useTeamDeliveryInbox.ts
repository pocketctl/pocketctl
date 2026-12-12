import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useAuth } from './useAuth'
import { getRelayOrigin } from './useEnv'
import { useWebSocket } from './useWebSocket'
import { listDeliveryInbox } from '../services/teamDeliveryClient'
import { deliveryCacheScope } from '../services/teamDeliveryCache'
import { TeamApiError } from '../services/teamClient'
import type { DeliveryReminder } from '../types/teamDelivery'

interface InboxScope {
  userId: number
  token: string
  origin: string
  connection: WebSocket | boolean
}

interface Revocation {
  scope?: string
  team?: string
  session?: string
  task?: string
  filesOnly?: boolean
}

function createInbox(scope: InboxScope, allowInitialRefresh: boolean) {
  const items = shallowRef<DeliveryReminder[]>([])
  const available = ref(false)
  const error = ref('')
  let generation = 0
  let inFlight: Promise<void> | undefined
  let changedDuringRead = false
  let disposed = false
  let online = navigator.onLine !== false
  let timer: ReturnType<typeof setInterval>

  function invalidate(filter?: Revocation) {
    generation++
    inFlight = undefined
    changedDuringRead = false
    error.value = ''
    if (filter?.task || filter?.team || filter?.session) {
      items.value = items.value.filter(item => (!filter.task || item.task_id !== filter.task)
        && (!filter.team || item.team_id !== filter.team) && (!filter.session || item.team_session_id !== filter.session))
    } else {
      items.value = []
      available.value = false
    }
  }

  function refresh(allowRefresh = true): Promise<void> {
    if (disposed || !online) return Promise.resolve()
    // Relay preferences are backed by localStorage. Never take an old token
    // to a new origin while waiting for the auth watcher to rebind.
    if (scope.origin !== getRelayOrigin()) { invalidate(); return Promise.resolve() }
    if (inFlight) return inFlight
    const epoch = generation
    const isCurrent = () => epoch === generation && scope.origin === getRelayOrigin()
    inFlight = listDeliveryInbox({ userId: scope.userId, origin: scope.origin, isCurrent }, allowRefresh)
      .then(result => {
        if (!isCurrent() || changedDuringRead) return
        items.value = result.items
        available.value = true
        error.value = ''
      })
      .catch(failure => {
        if (!isCurrent()) return
        if (failure instanceof TeamApiError && [401, 403, 404].includes(failure.status)) invalidate()
        else error.value = '任务交付提醒暂未刷新'
      })
      .finally(() => {
        if (epoch !== generation) return
        inFlight = undefined
        // A mutation may have committed after the poll took its snapshot.
        if (changedDuringRead) { changedDuringRead = false; return refresh() }
      })
    return inFlight
  }

  function revokeTeam(team: string) {
    invalidate({ team })
    void refresh()
  }
  function revoked(event: Event) {
    const detail = (event as CustomEvent<Revocation>).detail
    if (detail?.filesOnly || (detail?.scope && detail.scope !== deliveryCacheScope(scope.userId, scope.origin))) return
    invalidate(detail)
  }
  function changed() {
    if (inFlight) changedDuringRead = true
    else void refresh()
  }
  function check() { void refresh() }
  function schedule() {
    clearInterval(timer)
    timer = setInterval(check, document.visibilityState === 'hidden' ? 60_000 : 15_000)
  }
  function visible() {
    schedule()
    if (document.visibilityState === 'visible') check()
  }
  function disconnected() { online = false; invalidate() }
  function reconnected() { online = true; check() }
  const stopRevocations = useWebSocket().onEvent?.('team_collaboration_access_revoked', message => {
    if (message.team_session_id) invalidate({ session: message.team_session_id })
  })
  window.addEventListener('team-delivery-cache-revoked', revoked)
  window.addEventListener('team-delivery-changed', changed)
  window.addEventListener('offline', disconnected)
  window.addEventListener('online', reconnected)
  window.addEventListener('focus', check)
  document.addEventListener('visibilitychange', visible)
  schedule()
  // Token and profile are assigned separately during login. Coalesce the
  // synchronous assignments before issuing a read under the new credentials.
  void Promise.resolve().then(() => refresh(allowInitialRefresh))

  function dispose() {
    disposed = true
    invalidate()
    clearInterval(timer)
    stopRevocations?.()
    window.removeEventListener('team-delivery-cache-revoked', revoked)
    window.removeEventListener('team-delivery-changed', changed)
    window.removeEventListener('offline', disconnected)
    window.removeEventListener('online', reconnected)
    window.removeEventListener('focus', check)
    document.removeEventListener('visibilitychange', visible)
  }
  return { scope, items, available, error, refresh, revokeTeam, dispose, subscribers: 0 }
}

// Auth and the Relay connection are tab-wide. Only global inboxes subscribe.
// A disabled daemon-scoped view cannot access the shell's global snapshot.
type Inbox = ReturnType<typeof createInbox>
let active: Inbox | undefined
export function useTeamDeliveryInbox(enabled: () => boolean = () => true) {
  const { user, accessToken } = useAuth()
  const { connected, ws } = useWebSocket()
  const mounted = ref(false)
  const subscription = shallowRef<Inbox>()
  watch([
    () => mounted.value && enabled(), () => user.value?.id, () => accessToken.value,
    getRelayOrigin, () => connected?.value ? ws?.value ?? true : false,
  ], ([subscribe, userId, token, origin, connection], previous, onCleanup) => {
    if (!subscribe || !userId || !token) return
    if (!active || active.scope.userId !== userId || active.scope.token !== token
        || active.scope.origin !== origin || active.scope.connection !== connection) {
      // A successful 401 refresh rebinds this watcher. Its replacement GET
      // must not initiate another token refresh on a persistent denial.
      const rotated = previous[1] === userId && previous[2] && previous[2] !== token
      active = createInbox({ userId, token, origin, connection }, !rotated)
    }
    const inbox = active
    inbox.subscribers++
    subscription.value = inbox
    onCleanup(() => {
      subscription.value = undefined
      if (--inbox.subscribers === 0) {
        inbox.dispose()
        if (active === inbox) active = undefined
      }
    })
  }, { flush: 'sync' })
  onMounted(() => { mounted.value = true })
  onBeforeUnmount(() => { mounted.value = false })

  return {
    items: computed(() => subscription.value?.items.value ?? []),
    available: computed(() => subscription.value?.available.value ?? false),
    error: computed(() => subscription.value?.error.value ?? ''),
    refresh: () => subscription.value?.refresh() ?? Promise.resolve(),
    revokeTeam: (team: string) => subscription.value?.revokeTeam(team),
  }
}

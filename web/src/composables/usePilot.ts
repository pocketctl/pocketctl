import { computed, onBeforeUnmount, provide, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { scopeKey, validScope } from '../board/access'
import type { Grant } from '../board/source'
import { getRelayOrigin } from './useEnv'
import { useAuth } from './useAuth'
import { handoffKey } from '../services/sessionHandoff'
import { handoffTransport } from '../services/handoffTransport'
import { organizationRequest } from '../services/sessionOrganization'

interface Scope extends Grant { hosts:string[]; allow:string[]; revision:string }
export const pilotKey: InjectionKey<ReturnType<typeof installPilot>> = Symbol('pilot')

export function installPilot(connected: Ref<boolean>) {
  const { user, accessToken } = useAuth()
  const router = useRouter()
  const current = shallowRef<Scope | null>(null)
  let epoch = 0
  let origin = getRelayOrigin()
  let pending: Promise<Scope | null> | undefined
  const failure = shallowRef<'denied' | 'unavailable' | null>(null)
  const identity = computed(() => current.value ? JSON.stringify([epoch,origin,scopeKey(current.value)]) : '')
  const has = (cap:string) => !!current.value?.allow.includes(cap)

  function invalidate() {
    epoch++
    pending = undefined
    current.value = null
    failure.value = null
    origin = getRelayOrigin()
  }
  function refresh(): Promise<Scope | null> {
    if (origin !== getRelayOrigin()) invalidate()
    const token = accessToken.value
    const uid = user.value?.id
    if (!token || !uid || !connected.value) {
      invalidate()
      failure.value = 'unavailable'
      return Promise.reject(Object.assign(Error(), {status:503}))
    }
    // Share only unfinished work within this login and connection. Never reuse
    // a settled answer for the next read or its closing authorization check.
    if (pending) return pending
    const start = epoch
    pending = organizationRequest<Scope>('/api/pilot/capabilities',{
      cache:'no-store', signal:AbortSignal.timeout(8000),
    }).then(scope => {
      if (start !== epoch || origin !== getRelayOrigin() || token !== accessToken.value ||
          uid !== user.value?.id || !connected.value) throw Error('changed')
      if (scope?.userId === uid && scope.revision === '' && scope.allow?.length === 0) {
        failure.value = 'denied'
        current.value = null
        return null
      }
      if (!validScope(scope) || scope.userId !== uid) throw Error('unknown scope')
      failure.value = null
      current.value = scope
      return scope
    }).catch(error => {
      if (start !== epoch) throw Object.assign(Error(), {status:409})
      current.value = null
      if ([401,403].includes(error?.status)) {
        failure.value = 'denied'
        return null
      }
      failure.value = 'unavailable'
      throw Object.assign(Error(), {status:503})
    }).finally(() => {
      if (start === epoch) pending = undefined
    })
    return pending
  }
  function background() {
    void refresh().catch(() => {}) // refresh already cleared the invalid scope
  }
  watch([connected,accessToken,()=>user.value?.id],()=>{
    invalidate()
    background()
  },{immediate:true,flush:'sync'})
  const timer = window.setInterval(background,10000)
  window.addEventListener('focus',background)
  onBeforeUnmount(()=>{
    invalidate()
    window.clearInterval(timer)
    window.removeEventListener('focus',background)
  })
  provide(handoffKey,handoffTransport({
    get scope(){return identity.value},
    available:source=>(has('handoff') || has('handoff.read')) && !!current.value?.hosts.includes(source.daemon_id),
    open(target,source){
      if (!current.value?.hosts.includes(target.daemon_id)) return
      void router.push({path:'/session/'+encodeURIComponent(target.session_id),
        query:{daemon_id:target.daemon_id,handoff_from:source.session_id}})
    }
  }))
  return {identity,has,refresh,current,failure}
}

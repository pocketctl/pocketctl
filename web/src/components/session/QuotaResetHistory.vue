<template>
  <section class="history">
    <button type="button" class="toggle" :aria-expanded="expanded" @click="toggle">
      {{ t(codex ? 'quota_reset.history' : 'quota_reset.recent') }}
      <span aria-hidden="true">{{ expanded ? '−' : '+' }}</span>
    </button>
    <div v-if="expanded" role="status">
      <p v-if="!online || stale">{{ t('quota_reset.history_stale') }}</p>
      <p v-else-if="loading">{{ t('quota_reset.history_loading') }}</p>
      <p v-else-if="!rows">{{ t(authRequired ? 'quota_reset.history_auth' : 'quota_reset.history_error') }}</p>
      <p v-else-if="!rows.length">{{ t('quota_reset.history_empty') }}</p>
      <ul v-else>
        <li v-for="(event,index) in rows" :key="index">
          <span>{{ t('quota_reset.' + labels[event.kind]) }}</span>
          <time :datetime="new Date(event.occurred_at * 1000).toISOString()">{{ format(event.occurred_at) }}</time>
        </li>
      </ul>
      <button v-if="codex && online && !stale" type="button" class="reload" :aria-disabled="loading" @click="!loading && read()">{{ t('quota_reset.history_reload') }}</button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { useWebSocket } from '../../composables/useWebSocket'
import { useAuth } from '../../composables/useAuth'
import { getRelayWs } from '../../composables/useEnv'
import { useLocale } from '../../composables/useLocale'
import type { RecentReset } from '../../composables/useZcodeQuota'

const props = defineProps<{
  provider: 'codex' | 'zcode'
  daemonId: string
  homeId?: string
  scopeId: string
  online: boolean
  stale: boolean
  recent?: RecentReset[]
  phase: string
}>()
const labels = { granted:'granted', used:'used', FIVE_HOUR:'five_card', WEEK:'week_card' }
const { t, locale } = useLocale()
const { user } = useAuth()
const { send, onEvent } = useWebSocket()
const codex = computed(() => props.provider === 'codex')
const expanded = ref(false), loading = ref(false), authRequired = ref(false)
const history = ref<{kind:'granted'|'used'; occurred_at:number}[]>()
const rows = computed(() => codex.value ? history.value : props.recent)
const identity = () => JSON.stringify([user.value?.id, getRelayWs(), props.provider, props.daemonId, props.homeId, props.scopeId])
const format = (n:number) => new Date(n*1000).toLocaleString(locale.value === 'zh' ? 'zh-CN' : 'en-US', {dateStyle:'medium', timeStyle:'short'})
let stop: (()=>void) | undefined
let timer: ReturnType<typeof setTimeout> | undefined
function cancel() {
  stop?.()
  stop = undefined
  clearTimeout(timer)
  loading.value = false
}
function close() {
  cancel()
  expanded.value = false
  history.value = undefined
  authRequired.value = false
}
function toggle() {
  if (expanded.value) return close()
  expanded.value = true
  if (codex.value) read()
}
function read() {
  cancel()
  history.value = undefined
  authRequired.value = false
  if (!props.online || props.stale || !user.value?.id || !codex.value) return
  const id = crypto.randomUUID(), owner = identity()
  loading.value = true
  stop = onEvent((msg:any) => {
    if (identity() !== owner || msg.request_id !== id || msg.daemon_id !== props.daemonId ||
        !['invocation_result','error'].includes(msg.type)) return
    cancel()
    authRequired.value = msg.error === 'quota_authentication_required'
    const result = msg.invocation
    if (msg.error || result?.kind !== 'codex_reset_history' || result.scope_id !== props.scopeId ||
        !Array.isArray(result.events) || result.events.length > 512 ||
        !result.events.every((e:any) => ['granted','used'].includes(e?.kind) && Number.isSafeInteger(e.occurred_at)
          && e.occurred_at > 0 && e.occurred_at <= 253402300799)) return
    history.value = result.events.map(({kind,occurred_at}:any) => ({kind,occurred_at}))
  })
  timer = setTimeout(cancel, 22000)
  if (!send({type:'read_codex_reset_history', daemon_id:props.daemonId, codex_home_id:props.homeId ?? '',
    quota_scope_id:props.scopeId, request_id:id})) cancel()
}
watch(identity, close, {flush:'sync'})
watch(() => props.phase, phase => { if (phase === 'success') close() })
watch(() => props.online, online => { if (!online) close() })
onUnmounted(cancel)
</script>
<style scoped>
.history { margin-top:12px; border:1px solid var(--border); border-radius:12px; overflow:hidden }
button { background:transparent; color:inherit; font:inherit; border:0; padding:10px 14px; min-height:44px; cursor:pointer }
.toggle, li { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap }
.toggle { width:100%; font-size:14px; text-align:start }
.toggle span { color:var(--muted); font-size:18px }
ul { margin:0; padding:0; max-height:260px; overflow:auto }
li, p { margin:0; border-top:1px solid var(--border); padding:12px 14px; font-size:13px }
time, p { font-size:12px; color:var(--muted); font-variant-numeric:tabular-nums }
.reload[aria-disabled=true] { opacity:.55; cursor:wait }
.reload { color:var(--accent); font-size:13px }
</style>

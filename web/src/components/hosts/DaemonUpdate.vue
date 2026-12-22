<template>
  <section class="daemon-update" :aria-label="t('hosts.daemon_version')">
    <div class="version-row">
      <span>{{ t('hosts.daemon_version') }}</span>
      <strong>{{ current || '—' }}<template v-if="target"> → {{ target }}</template></strong>
      <button v-if="canStart" class="btn" type="button" @click="proposed = target; confirming = true">{{ t('update.start') }}</button>
      <button v-else-if="active" class="btn" type="button" :aria-expanded="expanded" @click="expanded=!expanded">{{ t('update.progress') }}</button>
    </div>
    <p v-if="status" role="status">{{ status }}</p>
    <code v-if="job?.phase === 'awaiting_authorization'">pocketctl daemon update-transaction authorize {{ job.id }}</code>
    <p v-if="expanded && job"><span>{{ t('update.task') }} </span><code>{{ job.id }}</code></p>
    <p v-if="job?.detail && !sessionProgress && (expanded || job.finished || job.phase === 'needs_attention' || job.phase === 'rolling_back')">{{ detail }}</p>
    <div v-if="job?.recovery && !job.finished" class="session-recovery" role="status">
      <p v-if="job.recovery.total">{{ t('update.recovery.progress', {restored: job.recovery.restored, total: job.recovery.total}) }}</p>
      <p v-for="(entry, index) in job.recovery.pending" :key="index">
        <template v-if="entry.id"><code>{{ entry.id }}</code> · </template>{{ t('update.recovery.' + entry.reason) }}
      </p>
      <p v-if="job.recovery.server_changed">{{ t('update.recovery.server') }}</p>
    </div>
    <p v-if="error" role="alert">{{ t('update.request_error') }} <button type="button" @click="refresh">{{ t('update.refresh') }}</button></p>
    <div v-if="confirming" class="confirm-update" role="group">
      <p>{{ t('update.confirm', { host: name, current: current || '—', target: proposed || '—' }) }}</p>
      <button class="btn" type="button" :disabled="sending" @click="confirming=false">{{ t('common.cancel') }}</button>
      <button class="btn primary" type="button" :disabled="sending || !canStart" @click="start">{{ t('update.start') }}</button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAuth } from '../../composables/useAuth'
import { useLocale } from '../../composables/useLocale'
import { getRelayOrigin } from '../../composables/useEnv'

interface Job {
  recovery?: {
    total: number
    restored: number
    pending: {id: string; reason: string}[]
    server_changed: boolean
  } | null
  id: string
  phase: string
  detail: string
  target_version: string
  source_version: string
  finished: boolean
}

interface Snapshot {
  online: boolean
  supported: boolean
  current_version: string | null
  latest_version: string | null
  update_available: boolean
  job: Job | null
}

const props = defineProps<{ host: string; name: string; version?: string; online: boolean }>()
const { t } = useLocale()
const { user, apiGetAuth, apiRequest } = useAuth()
const data = ref<Snapshot | null>(null)
const proposed = ref<string | null>(null)
const expanded = ref(false)
const confirming = ref(false)
const sending = ref(false)
const error = ref(false)
const job = computed(() => data.value?.job)
const active = computed(() => !!job.value && !job.value.finished)
const current = computed(() => data.value?.current_version || props.version)
const target = computed(() => {
  if (active.value) return job.value!.target_version
  return data.value?.update_available ? data.value.latest_version : null
})
const canStart = computed(() => props.online && data.value?.online && data.value.supported
  && data.value.update_available && !active.value)
const sessionProgress = computed(() => {
  const task = job.value
  return !!task && !task.finished && ['queued', 'preparing', 'switching'].includes(task.phase)
    && ['checking_sessions', 'waiting_for_sessions', 'waiting_for_interaction', 'waiting_for_compatible_sessions',
      'waiting_for_idle_host', 'candidate_start_requested'].includes(task.detail)
})
const status = computed(() => {
  if (sessionProgress.value) return detail.value
  const task = job.value
  if (task) {
    const version = task.phase === 'succeeded' ? task.target_version : task.source_version
    return t('update.' + task.phase, { version })
  }
  const snapshot = data.value
  if (!snapshot) return ''
  if (!snapshot.online) return t('update.offline')
  if (!snapshot.supported) return t('update.unsupported')
  if (!snapshot.latest_version) return t('update.release_unknown')
  return snapshot.update_available ? '' : t('update.current')
})
const detail = computed(() => {
  const raw = job.value?.detail || ''
  const key = 'update.reason.' + raw
  const localized = t(key)
  return localized === key ? raw : localized
})
const path = computed(() => '/api/daemons/' + encodeURIComponent(props.host) + '/update')
const scope = computed(() => [getRelayOrigin(), user.value?.id, props.host].join('/'))
let timer: ReturnType<typeof setTimeout> | undefined
let revision = 0
let disposed = false

async function refresh() {
  const seq = ++revision
  clearTimeout(timer)
  if (!user.value) return
  const result = await apiGetAuth(path.value)
  if (disposed || seq !== revision) return
  error.value = !result.ok
  if (result.ok) data.value = result.data as Snapshot
  timer = setTimeout(refresh, active.value ? 3000 : 60000)
}

async function start() {
  const tag = proposed.value
  if (!tag || tag !== target.value || sending.value || !canStart.value) return
  const owner = scope.value
  const storageKey = ['pocketctl-daemon-update', owner, tag, job.value?.id || 'first'].join('/')
  sending.value = true
  try {
    const key = localStorage.getItem(storageKey) || crypto.randomUUID()
    localStorage.setItem(storageKey, key)
    const result = await apiRequest(path.value, { request_id: key, target_version: tag }, true)
    if (result.ok) localStorage.removeItem(storageKey)
    if (disposed || owner !== scope.value) return
    confirming.value = false
    await refresh()
    if (!result.ok) error.value = true
  } catch {
    if (!disposed && owner === scope.value) error.value = true
  } finally {
    if (owner === scope.value) sending.value = false
  }
}

watch(scope, () => {
  data.value = null
  expanded.value = false
  confirming.value = false
  sending.value = false
  void refresh()
})
watch(() => props.online, refresh)
onMounted(refresh)
onBeforeUnmount(() => {
  disposed = true
  clearTimeout(timer)
})
</script>
<style scoped>
.daemon-update{padding:12px 14px;border-top:1px solid var(--border);font-size:13px}
.session-recovery{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.version-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.version-row strong,.daemon-update code{overflow-wrap:anywhere}
.version-row .btn{margin-inline-start:auto}
.daemon-update p{margin:6px 0}.confirm-update .btn{margin-inline-end:8px}
</style>

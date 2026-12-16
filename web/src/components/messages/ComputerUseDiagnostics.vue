<template>
  <div class="runtime" @click.stop>
    <button type="button" :disabled="diagnostics.state.pending" @click="check">
      {{ label(report ? 'again' : 'check') }}
    </button>
    <small>{{ label('note') }}</small>
    <p role="status" v-if="diagnostics.state.notice">{{ label(diagnostics.state.notice) }}</p>
    <details v-if="report" :open="expanded || report.plugin !== 'ready' || report.can_retry || report.home === 'different' || diagnostics.state.desktopBlocked || report.chrome === 'unavailable'">
      <summary>{{ label('title') }}</summary>
      <div v-for="key in fields" :key="key" class="field">
        <span>{{ ['chrome','desktop'].includes(key) ? t('cu.'+key) : label(key) }}</span>
        <b>{{ display(key) }}</b>
      </div>
      <p>{{ label(hint) }}</p>
      <button type="button" @click="copy">{{ label(copied ? 'copied' : 'copy') }}</button>
      <textarea v-if="manual" readonly :aria-label="label('copy')" :value="JSON.stringify(report, null, 2)" @focus="selectAll" />
      <template v-if="report.can_retry && canRetry">
        <p v-if="confirming">{{ label('confirm') }}</p>
        <button type="button" class="new-runtime" :disabled="busy" @click="retry">
          {{ label(confirming ? 'create' : 'retry') }}
        </button>
        <button v-if="confirming" type="button" @click="confirming=false">{{ label('cancel') }}</button>
      </template>
    </details>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { ComputerUseDiagnostics } from '../../composables/useComputerUseDiagnostics'
const props = defineProps<{ diagnostics: ComputerUseDiagnostics; canRetry: boolean; busy: boolean }>()
const { t } = useLocale()
const label = (key: string) => t('cu.env.' + key)
const fields = ['origin','codex_version','generation','home','codex_home','profile','plugin','plugin_version',
  'desktop','chrome','last','unpaired_results'] as const
const report = computed(() => props.diagnostics.state.report)
const expanded = ref(false)
const copied = ref(false), manual = ref(false), confirming = ref(false)
watch([report, () => props.canRetry, () => props.busy], () => {
  copied.value = manual.value = confirming.value = false
})
function display(key: typeof fields[number]) {
  const v = String(report.value?.[key] ?? 'unknown')
  if (v === 'unknown') return label('unknown')
  if (['last','desktop','chrome'].includes(key)) return t('cu.'+v)
  if (['codex_version','plugin_version','generation','unpaired_results'].includes(key)) return v
  return label(v)
}
const hint = computed(() => {
  const r = report.value
  if (r?.home === 'different') return 'homeHint'
  if (r && ['failed','starting','missing','disabled'].includes(r.plugin)) return 'pluginHint'
  if (r?.last === 'desktop_pipe_failed') return 'pipeHint'
  return r?.chrome === 'unavailable' || r?.last === 'browser_host_unavailable' ? 'hostHint' : 'snapshot'
})
function check() { expanded.value = true; props.diagnostics.request() }
function retry() {
  if (!confirming.value) confirming.value = true
  else { confirming.value = false; props.diagnostics.request(true) }
}
async function copy() {
  if (!report.value) return
  try { await navigator.clipboard.writeText(JSON.stringify(report.value, null, 2)); copied.value = true }
  catch { manual.value = true }
}
function selectAll(event: FocusEvent) { (event.target as HTMLTextAreaElement).select() }
</script>
<style scoped>
.runtime { display: grid; gap: 7px; padding-top: 9px; border-top: 1px solid var(--border); }
summary { cursor: pointer; color: var(--fg-secondary); }
details > :not(summary) { margin-top: 8px; }
details button { width: 100%; }
.field { display: flex; gap: 6px; justify-content: space-between; }
.field b { font-weight: 500; color: var(--fg); text-align: right; }
p { margin: 0; }
button, textarea { background: var(--surface); color: var(--fg); padding: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); cursor: pointer; }
textarea { width: 100%; box-sizing: border-box; height: 86px; }
.new-runtime { background: var(--accent); color: white; }
button:disabled { opacity: .55; cursor: default; }
</style>

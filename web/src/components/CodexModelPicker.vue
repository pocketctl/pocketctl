<template>
  <div ref="root" class="codex-model-picker">
    <button ref="trigger" type="button" class="model-trigger" aria-haspopup="dialog" :aria-expanded="open"
      :aria-label="title" :title="title" :disabled="disabled || saving" @click="open ? close() : show()">
      <span class="model-name">{{ model || t('session.dsh.model') }}</span>
      <span v-if="effort" class="model-effort">{{ label(effort) }}</span>
    </button>
    <div v-if="open" ref="panel" class="model-panel" role="dialog" :aria-label="t('session.model_picker.title')" tabindex="-1" @keydown="onKeydown">
      <template v-if="models.length && choosing">
        <button class="back" type="button" @click="back">‹　{{ t('session.model_picker.choose') }}</button>
        <div class="options">
          <button v-for="option in models" :key="option.alias" class="option" type="button"
            :aria-pressed="option.alias === draftModel" @click="selectModel(option)">
            {{ option.alias }} <span v-if="option.alias === draftModel" aria-hidden="true">✓</span>
          </button>
        </div>
      </template>
      <template v-else-if="models.length">
        <button ref="modelButton" class="model-setting" type="button" :disabled="saving" @click="choose">
          <span>{{ draftModel || t('session.model_picker.choose') }}</span><span aria-hidden="true">›</span>
        </button>
        <div v-if="levels.length" class="scale">
          <label class="scale-heading">
            <span>{{ t('session.dsh.effort') }}</span><strong>{{ effortIndex < 0 ? t('session.model_picker.select_effort') : label(draftEffort) }}</strong>
            <input type="range" min="0" :max="levels.length - 1" step="1" :value="Math.max(0, effortIndex)"
              :aria-label="t('session.dsh.effort')" :aria-valuetext="effortIndex < 0 ? t('session.model_picker.select_effort') : label(draftEffort)"
              :disabled="saving || levels.length < 2" :style="{ '--fill': fill }" @input="selectEffort(levels[Number(($event.target as HTMLInputElement).value)])">
          </label>
          <div class="ticks">
            <button v-for="level in levels" :key="level" type="button" :aria-pressed="level === draftEffort"
              :disabled="saving" @click="selectEffort(level)">{{ label(level) }}</button>
          </div>
        </div>
        <div class="picker-actions">
          <button type="button" :disabled="saving" @click="close()">{{ t('common.cancel') }}</button>
          <button class="confirm" type="button" :disabled="saving || (!unchanged && effortIndex < 0)" @click="confirm">{{ t('session.model_picker.confirm') }}</button>
        </div>
      </template>
      <div v-else-if="!pending" class="picker-actions">
        <button type="button" @click="close()">{{ t('common.cancel') }}</button>
        <button type="button" @click="load">{{ t('common.retry') }}</button>
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="pending" role="status">{{ t(saving ? 'session.dsh.saving' : 'common.loading') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '../composables/useLocale'
import { codexEffortLabel, codexModelOptions, type CodexModelOption, type CodexModelResult } from '../utils/codexModelSettings'

const props = defineProps<{
  sessionId: string
  model: string
  effort: string
  disabled: boolean
  disabledReason?: string
  send: (payload: Record<string, unknown>) => boolean
}>()
const emit = defineEmits<{ confirmed: [model: string, effort: string] }>()
const { t } = useLocale()
const label = (effort: string) => codexEffortLabel(effort, t)
const title = computed(() => [t('session.model_picker.title'), props.model, label(props.effort), props.disabledReason].filter(Boolean).join(' · '))
const root = ref<HTMLElement>()
const panel = ref<HTMLElement>()
const trigger = ref<HTMLButtonElement>()
const modelButton = ref<HTMLButtonElement>()
const open = ref(false)
const choosing = ref(false)
const error = ref('')
const draftModel = ref('')
const draftEffort = ref('')
const models = ref<CodexModelOption[]>([])
const levels = computed(() => models.value.find(option => option.alias === draftModel.value)?.efforts || [])
const effortIndex = computed(() => levels.value.indexOf(draftEffort.value))
const fill = computed(() => Math.max(0, effortIndex.value) * 100 / Math.max(1, levels.value.length - 1) + '%')
const unchanged = computed(() => draftModel.value === props.model && draftEffort.value === props.effort)
const pending = ref<{ id: string; apply: boolean; previousModel: string; previousEffort: string } | null>(null)
const saving = computed(() => pending.value?.apply === true)
let timer: ReturnType<typeof setTimeout> | undefined

function finishRequest() {
  clearTimeout(timer)
  pending.value = null
}
function close(restoreFocus = true) {
  if (saving.value) return
  finishRequest()
  open.value = false
  document.removeEventListener('click', outside, true)
  if (restoreFocus) trigger.value?.focus({ preventScroll: true })
}
function outside(event: MouseEvent) {
  if (!(event.target instanceof Node) || root.value?.contains(event.target)) return
  event.preventDefault()
  event.stopPropagation()
  close()
}
function request(apply: boolean) {
  if (!open.value || props.disabled || pending.value) return
  const id = crypto.randomUUID()
  error.value = ''
  pending.value = { id, apply, previousModel: props.model, previousEffort: props.effort }
  const content = apply ? ['/model', draftModel.value, draftEffort.value].join(' ') : '/model'
  if (!props.send({ type: 'invoke_command', session_id: props.sessionId, request_id: id, invocation_id: 'command:model', content })) {
    finishRequest()
    error.value = t('session.command_unreachable')
    return
  }
  timer = setTimeout(() => {
    finishRequest()
    error.value = t('session.model_picker.timeout')
  }, 22_000)
}
function load() { request(false) }
function show() {
  if (props.disabled) return
  open.value = true
  choosing.value = false
  models.value = []
  draftModel.value = props.model
  draftEffort.value = props.effort
  document.addEventListener('click', outside, true)
  load()
  nextTick(() => panel.value?.focus({ preventScroll: true }))
}
function choose() {
  choosing.value = true
  nextTick(() => {
    const selected = panel.value?.querySelector<HTMLButtonElement>('.option[aria-pressed="true"]')
    const first = panel.value?.querySelector<HTMLButtonElement>('.option')
    const target = selected || first
    target?.focus({ preventScroll: true })
  })
}
function back() {
  choosing.value = false
  nextTick(() => modelButton.value?.focus({ preventScroll: true }))
}
function selectModel(option: CodexModelOption) {
  if (draftModel.value !== option.alias) {
    draftModel.value = option.alias
    if (!option.efforts.includes(draftEffort.value)) draftEffort.value = option.defaultEffort
    error.value = ''
  }
  back()
}
function selectEffort(level: string) {
  draftEffort.value = level
  error.value = ''
}
function confirm() {
  if (pending.value || props.disabled) return
  if (unchanged.value) close()
  else if (effortIndex.value >= 0) request(true)
}
function receive(msg: { session_id?: string; request_id?: string; error?: string; invocation?: CodexModelResult }) {
  if (!pending.value || msg.session_id !== props.sessionId || msg.request_id !== pending.value.id) return false
  const { apply, previousModel, previousEffort } = pending.value
  finishRequest()
  if (msg.error) error.value = msg.error
  else if (!apply) {
    models.value = codexModelOptions(msg.invocation || {})
    if (!models.value.length) error.value = t('session.model_picker.no_catalog')
    nextTick(() => modelButton.value?.focus({ preventScroll: true }))
  } else if (msg.invocation?.kind === 'text' && msg.invocation.model === draftModel.value && msg.invocation.effort === draftEffort.value) {
    // A newer session notification from another client can arrive before this receipt.
    if (props.model === previousModel && props.effort === previousEffort) emit('confirmed', draftModel.value, draftEffort.value)
    close()
  } else error.value = t('session.model_picker.unconfirmed')
  return true
}
defineExpose({ receive })

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (!saving.value) choosing.value ? back() : close()
    return
  }
  const controls = Array.from(panel.value?.querySelectorAll<HTMLElement>('button:enabled,input:enabled') || [])
  const first = controls[0], last = controls.at(-1)
  const current = controls.indexOf(document.activeElement as HTMLElement)
  if (choosing.value && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault()
    controls[(current + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length]?.focus()
  } else if (event.key === 'Tab' && (current < 0 || (event.shiftKey ? current === 0 : current === controls.length - 1))) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target?.focus()
  }
}
watch(() => props.disabled, disabled => { if (disabled && open.value && !saving.value) close(false) })
onBeforeUnmount(() => {
  finishRequest()
  document.removeEventListener('click', outside, true)
})
</script>

<style scoped>
.codex-model-picker { min-width: 0; max-width: 100%; }
.model-trigger { max-width: 100%; display: flex; align-items: center; gap: 7px; padding: 5px 9px; border: 0; border-radius: 20px; background: var(--surface-hover); color: var(--fg); cursor: pointer; }
.model-trigger:hover:not(:disabled) { background: var(--accent-muted); }
.model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 600 12px/1.5 var(--font-mono); }
.model-effort { flex: none; padding-left: 7px; border-left: 1px solid var(--border); color: var(--fg-secondary); font-size: 11px; }
.model-panel { position: absolute; bottom: calc(100% + 6px); right: 8px; z-index: 35; width: min(310px, calc(100% - 16px)); max-height: min(390px, 60dvh); overflow: auto; padding: 8px; border: 1px solid var(--border-light); border-radius: 16px; background: var(--surface); color: var(--fg); box-shadow: var(--shadow-lg); }
.model-panel button { font: inherit; color: inherit; background: transparent; border: 0; cursor: pointer; }
.codex-model-picker button:disabled { cursor: default; opacity: .5; }
.model-setting, .back, .option { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 37px; padding: 6px 10px; border-radius: 8px; text-align: left; overflow-wrap: anywhere; }
.model-panel .model-setting { min-height: 40px; font: 600 14px var(--font-mono); }
.model-setting:hover, .back:hover, .option:hover { background: var(--surface-hover); }
.model-setting span:last-child { font-size: 18px; color: var(--fg-secondary); }
.scale { margin: 4px 3px; border-top: 1px solid var(--border-light); padding: 12px 8px 6px; font-size: 12px; color: var(--fg-secondary); }
.scale-heading { display: grid; grid-template-columns: 1fr auto; }
.scale-heading strong { color: var(--accent); }
.scale input { appearance: none; grid-column: 1 / -1; width: 100%; height: 6px; margin: 15px 0 9px; border-radius: 6px; background: linear-gradient(to right, var(--accent) var(--fill), var(--border-light) var(--fill)); cursor: pointer; }
.scale input::-webkit-slider-thumb { appearance: none; width: 17px; height: 17px; border: 2px solid var(--accent); border-radius: 50%; background: var(--surface); }
.scale input::-moz-range-thumb { width: 14px; height: 14px; border: 2px solid var(--accent); border-radius: 50%; background: var(--surface); }
.ticks, .picker-actions { display: flex; justify-content: space-between; align-items: center; gap: 2px; }
.ticks button { font-size: 11px; padding: 4px 0; }
.ticks button[aria-pressed=true] { font-weight: 650; color: var(--fg); }
.picker-actions { justify-content: flex-end; gap: 8px; padding: 6px 3px 2px; border-top: 1px solid var(--border-light); }
.picker-actions button { padding: 6px 12px; border-radius: 8px; font-weight: 600; font-size: 12px; }
.picker-actions .confirm { background: var(--accent); color: white; }
.model-panel .back { border-bottom: 1px solid var(--border-light); font-weight: 600; }
.options { max-height: min(245px, 42dvh); overflow-y: auto; overscroll-behavior: contain; }
.model-panel .option { font: 13px/1.5 var(--font-mono); }
.option[aria-pressed=true] { color: var(--accent); background: var(--accent-muted); }
.model-panel p { margin: 6px 8px; color: var(--fg-secondary); font-size: 12px; }
.model-panel [role=alert] { color: var(--warning); }
@media(max-width: 768px) { .option, .back, .model-setting, .model-trigger, .picker-actions button { min-height: 44px; } }
</style>

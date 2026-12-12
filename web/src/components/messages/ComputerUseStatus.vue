<template>
  <details class="computer-use">
    <summary>{{ t('cu.title') }} <small>{{ t('cu.' + state.last) }}</small></summary>
    <div class="cu-body">
      <strong>{{ host }}</strong>
      <span>{{ t('cu.last') }}</span>
      <div v-for="field in fields" :key="field" class="cu-row">
        <span>{{ t('cu.' + field) }}</span><b>{{ t('cu.' + state[field]) }}</b>
      </div>
      <template v-if="state.canCheck && writable">
        <p>{{ t(canContinue ? 'cu.review' : 'cu.checkHint') }}</p>
        <button type="button" :disabled="busy || diagnostics?.state.pending" @click="$emit('draft', canContinue)">
          {{ t(canContinue ? 'cu.fallback' : 'cu.check') }}
        </button>
        <small v-if="busy">{{ t('cu.busy') }}</small>
      </template>
      <ComputerUseDiagnostics v-if="writable && diagnostics" :diagnostics="diagnostics" :can-retry="state.canCheck" :busy="busy" />
    </div>
  </details>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import ComputerUseDiagnostics from './ComputerUseDiagnostics.vue'
import type { ComputerUseDiagnostics as Diagnostics } from '../../composables/useComputerUseDiagnostics'
import { useLocale } from '../../composables/useLocale'
import { computerUseSummary } from '../../utils/computerUse'
const { t } = useLocale()
const props = defineProps<{ host: string; messages: any[]; writable: boolean; busy: boolean; diagnostics?: Diagnostics }>()
defineEmits<{ draft: [desktop: boolean] }>()
const fields = ['plugin', 'desktop', 'chrome'] as const
const state = computed(() => computerUseSummary(props.messages))
const canContinue = computed(() => state.value.canContinue && !props.diagnostics?.state.desktopBlocked)
</script>
<style scoped>
.computer-use { padding: 9px 10px; color: var(--fg); font-size: 13px; overflow-wrap: anywhere; }
summary { cursor: pointer; }
summary small { display: block; margin: 4px 0 0 13px; }
small,.cu-body { color: var(--fg-tertiary); line-height: 1.45; }
.cu-body { display: grid; gap: 8px; margin-top: 10px; font-size: 12px; }
.cu-row { display: flex; gap: 6px; justify-content: space-between; }
.cu-row b,strong { color: var(--fg); font-weight: 500; }
p { margin: 0; }
button { background: var(--accent); color: white; padding: 9px; border: 0; border-radius: var(--radius-sm); cursor: pointer; }
button:disabled { opacity: .55; cursor: default; }
</style>

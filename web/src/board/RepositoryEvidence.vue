<script setup lang="ts">
import { computed } from 'vue'
import type { Evidence } from './model'
import type { WorkLink } from './meter'
import { copy } from './copy'
import { useLocale } from '../composables/useLocale'
const props = defineProps<{ entries: Evidence[]; links?: WorkLink[] }>()
const { locale } = useLocale()
const t = (id: string) => copy(locale.value, id)
const date = (v?: string) =>
  v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString(locale.value) : t('unknown')
const repos = computed(() =>
  props.entries.flatMap((e) => (e.workspace && e.version ? [{ w: e.workspace, v: e.version }] : [])),
)
function outcome(state: string) {
  return t(
    (
      {
        failed: 'platformFailed',
        passed: 'passed',
        result_unknown: 'unknownResult',
        noCheck: 'missingPlatform',
      } as Record<string, string>
    )[state] || state,
  )
}
</script>
<template>
  <div v-if="repos.length" class="repositories">
    <p v-if="repos.some(({ w }) => w.truncated)" class="warn">{{ t('truncated') }}</p>
    <details v-for="{ w, v } in repos" :key="JSON.stringify([w.id, w.snapshot, w.repo])" class="repository">
      <summary>
        <b>{{ w.repo }}</b> · {{ w.requirement }} · {{ v.branch || t('unknown') }} ·
        <code>{{ v.commit?.slice(0, 10) || t('unknown') }}</code>
        <span>{{ t(w.tree || 'unknown') }} · {{ date(v.at) }}</span>
        <span
          >{{ t('queryResult') }} ·
          {{ t(w.tool === 'passed' ? 'toolOK' : w.tool === 'failed' ? 'platformFailed' : 'unknown') }}</span
        >
        <span :class="{ warn: w.check !== 'passed' }">{{ t('platform') }} · {{ outcome(w.check) }}</span>
      </summary>
      <p>{{ t('currentVersion') }} · {{ t(w.state) }} · {{ w.id }} · {{ w.revision }}</p>
      <code>{{ v.commit || t('unknown') }}</code>
      <p>{{ t('snapshot') }} · {{ w.snapshot }}</p>
      <template v-for="link in props.links" :key="link.request_id">
        <p
          v-if="
            link.mode === 'review' &&
            link.workspace_id === w.id &&
            link.snapshot_id &&
            link.snapshot_id !== w.snapshot
          "
          class="warn"
        >
          {{ t('historic') }} · {{ link.versions?.find((r) => r.repository_id === w.repo)?.branch }}
          {{ link.versions?.find((r) => r.repository_id === w.repo)?.commit_sha || t('unknown') }}
        </p>
      </template>
      <template v-if="w.receipt">
        <p>
          {{ t('receipt') }} · {{ w.receipt.request }} · {{ w.receipt.invocation || t('unknown') }}<br />
          {{ t('actionKey') }} · {{ w.receipt.action || t('unknown') }}<br />
          {{ t('callKey') }} · {{ w.receipt.call || t('unknown') }}
        </p>
        <p>{{ t('toolTime') }} · {{ date(w.receipt.start) }} → {{ date(w.receipt.end) }}</p>
        <p v-if="w.receipt.native">{{ t('nativeKey') }} · {{ w.receipt.native }}</p>
        <p v-if="w.receipt.relay">{{ t('relayEvent') }} · {{ w.receipt.relay }}</p>
      </template>
      <p v-if="w.platform">
        {{ t('pipeline') }} · {{ w.platform.pipeline }} · {{ t('report') }} · {{ w.platform.report }} ·
        {{ w.platform.check }} · {{ date(w.platform.at) }}
      </p>
      <p>{{ t('hostObserved') }}</p>
    </details>
  </div>
</template>
<style scoped>
.repositories {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
  gap: 12px;
}
.repository {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 0 14px;
  overflow-wrap: anywhere;
  min-width: 0;
  align-self: start;
}
summary {
  cursor: pointer;
  padding: 14px 0;
  line-height: 1.65;
}
summary:focus-visible {
  outline: 2px solid var(--accent);
}
span {
  display: block;
  font-size: 13px;
}
p {
  color: var(--fg-secondary);
  font-size: 12px;
  line-height: 1.6;
}
.warn {
  color: var(--warning);
}
code {
  font-size: 12px;
  white-space: normal;
}
</style>

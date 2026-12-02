<template>
  <details class="zcode-quota-guide" :open="expanded">
    <summary tabindex="0">{{ t(showSyncSetup ? 'zcode_quota.guide_setup' : 'zcode_quota.guide_title') }}</summary>
    <div v-if="showSyncSetup">
      <p>{{ t('zcode_quota.guide_sync') }}</p>
      <code>pocketctl agent zcode sync enable</code>
      <p>{{ t('zcode_quota.guide_restart') }}</p>
    </div>
    <ol>
      <li>{{ t('zcode_quota.guide_bind') }}<code>pocketctl agent zcode quota bind</code></li>
      <li>{{ t('zcode_quota.guide_verify') }}<code>pocketctl agent zcode quota status</code></li>
    </ol>
    <p>{{ t('zcode_quota.guide_cards') }}</p>
  </details>
</template>

<script setup lang="ts">
import { useLocale } from '../../composables/useLocale'

defineProps<{ expanded?: boolean; showSyncSetup?: boolean }>()
const { t } = useLocale()
</script>

<style scoped>
.zcode-quota-guide { flex-basis: 100%; min-width: 0; margin: 8px 0; color: var(--fg); font-size: 13px; line-height: 1.5; }
summary { padding: 8px 0; color: var(--accent); cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
ol { margin: 4px 0; padding-inline-start: 22px; }
li + li { margin-top: 8px; }
p { margin: 6px 0; }
code { display: block; margin: 4px 0; font-size: 12px; overflow-wrap: anywhere; user-select: all; }
@media (max-width: 768px) { summary { min-height: 44px; box-sizing: border-box; padding: 12px 0; } }
</style>

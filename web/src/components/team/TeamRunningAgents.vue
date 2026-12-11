<template>
  <div class="running-agents" role="list" :aria-label="t('workspace.running_agents')">
    <div v-for="agent in agents" :key="agent.id" class="running-agent" role="listitem">
      <strong>{{ agent.name }}</strong>
      <span>{{ agent.status }}</span>
      <time v-if="Number.isFinite(agent.start)">{{ fmtDuration(Math.max(0, Math.floor((now - agent.start) / 1000))) }}</time>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { fmtDuration } from '../../utils/executionDuration'

defineProps<{ agents: { id: string; name: string; status: string; start: number }[] }>()
const { t } = useLocale()
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval>
onMounted(() => { timer = setInterval(() => { now.value = Date.now() }, 1000) })
onBeforeUnmount(() => clearInterval(timer))
</script>

<style scoped>
.running-agents { display: grid; gap: 4px; max-height: 7em; overflow-y: auto; padding: 8px 12px; border-bottom: 1px solid var(--border); }
.running-agent { display: flex; align-items: baseline; gap: 8px; font-size: 12px; color: var(--fg-secondary); }
.running-agent strong { overflow-wrap: anywhere; color: var(--fg); font-weight: 600; }
.running-agent time { margin-inline-start: auto; white-space: nowrap; color: var(--accent); font-variant-numeric: tabular-nums; }
</style>

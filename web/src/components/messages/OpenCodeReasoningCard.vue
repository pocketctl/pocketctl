<template>
  <details class="reasoning-card" :open="disclosure.isOpen(messages)">
    <summary @click.prevent="disclosure.toggle(messages)">
      <span class="reasoning-icon" aria-hidden="true">◇</span>
      <span>{{ messages.length > 1 ? t('session.reasoning_group', { count: messages.length }) : t('session.opencode_reasoning') }}</span>
      <span v-if="messages.some(m => m.streaming)" class="reasoning-live">{{ t('session.opencode_reasoning_live') }}</span>
    </summary>
    <div v-if="disclosure.isOpen(messages)" class="reasoning-content"><p v-for="message in messages" :key="message.id">{{ message.content }}</p></div>
  </details>
</template>

<script setup lang="ts">
import { useLocale } from '../../composables/useLocale'

defineProps<{ messages: ReasoningMessage[]; disclosure: ReturnType<typeof reasoningDisclosure> }>()
import type { ReasoningMessage, reasoningDisclosure } from '../../utils/reasoningGrouping'

const { t } = useLocale()
</script>

<style scoped>
.reasoning-card { width: min(720px, 100%); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--surface); color: var(--fg-secondary); overflow: hidden; }
.reasoning-card summary { display: flex; align-items: center; gap: 8px; padding: 9px 12px; cursor: pointer; color: var(--fg-tertiary); font-size: 12px; font-weight: 600; user-select: none; list-style: none; }
.reasoning-card summary::-webkit-details-marker { display: none; }
.reasoning-card summary::after { content: '›'; margin-left: auto; font-size: 16px; transform: rotate(90deg); transition: transform .15s ease; }
.reasoning-card[open] summary::after { transform: rotate(-90deg); }
.reasoning-icon { color: var(--accent); font-size: 13px; }
.reasoning-live { font-weight: 400; color: var(--accent); }
.reasoning-content { padding: 0 12px 12px; border-top: 1px solid var(--border); padding-top: 10px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; line-height: 1.6; }
.reasoning-content p { margin: 0; }
.reasoning-content p + p { margin-top: 10px; }
</style>

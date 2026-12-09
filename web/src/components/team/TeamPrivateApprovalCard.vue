<template>
  <section class="team-approval private-approval" :aria-label="ownerLabel">
    <small>{{ ownerLabel }}</small>
    <strong>{{ item.title }}</strong>
    <pre v-if="preview">{{ preview }}</pre>
    <p role="status">{{ stateLabel }}</p>
    <div v-if="actions.length" class="approval-actions">
      <button v-for="action in actions" :key="action.id" type="button" :class="{ primary: action.id === 'once' }"
        :disabled="!connected || locked || stale" @click="emit('act', action.id)">{{ t('attention.action.' + action.id) }}</button>
    </div>
    <RouterLink v-if="nativeRoute" :to="nativeRoute" class="native-session-link">{{ t('workspace.open_own_native_session') }}</RouterLink>
    <p v-if="!connected && actions.length">{{ t('workspace.private_approval_offline') }}</p>
  </section>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useLocale } from '../../composables/useLocale'
import type { AttentionInboxAction } from '../../types/attentionInbox'
import type { TeamPrivateInteraction } from '../../types/team'
import { teamApprovalStateKey } from '../../utils/teamApprovalState'
import { decisionReason } from '../../utils/teamApprovalGroups'
import { teamProviderLabel } from '../../utils/teamProvider'

const props = defineProps<{ item: TeamPrivateInteraction; stale: boolean; nativeRoute: RouteLocationRaw | null; connected: boolean; busy: boolean; locked: boolean }>()
const emit = defineEmits<{ act: [action: 'once' | 'reject'] }>()
const { t } = useLocale()
const ownerLabel = computed(() => t('workspace.private_owner_approval', { provider: teamProviderLabel(props.item.provider) }))
function previewText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

const preview = computed(() => {
  const { context, summary } = props.item
  if (context.tool?.toLowerCase().split('__').at(-1) === 'webreader') return decisionReason(props.item)
  const input = context.input
  const fields = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const detail = previewText(context.command) || previewText(fields.command) || previewText(input) || previewText(context.description)
  const files = Array.isArray(context.files) ? context.files : []
  const lines = [previewText(context.tool), detail, previewText(fields.file_path), ...files.slice(0, 8).map(previewText)]
  if (files.length > 8) lines.push('…')
  const text = [...new Set(lines.filter(Boolean))].join('\n') || previewText(summary)
  return text.length > 1200 ? text.slice(0, 1199) + '…' : text
})
const actions = computed(() => (!props.item.shared_state || props.item.shared_state === 'pending') && ['open', 'snoozed'].includes(props.item.state)
  ? props.item.allowed_actions.filter((action): action is AttentionInboxAction & { id: 'once' | 'reject' } => action.id === 'once' || action.id === 'reject')
  : [])
const stateLabel = computed(() => {
  if (props.stale) return t('workspace.approval_refresh_pending')
  if (props.busy) return t('attention.state_submitting')
  if (props.item.shared_state) return t(teamApprovalStateKey(props.item.shared_state))
  const state = props.item.state
  return t('attention.state_' + (state === 'result_unknown' ? 'unknown' : state))
})
</script>
<style>
.team-approval { margin: 8px 0; padding: 12px 16px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); display: grid; gap: 8px; color: var(--fg); }
.team-approval small, .team-approval p { color: var(--fg-secondary); margin: 0; font-size: 12px; }
</style>
<style scoped>
.private-approval pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.native-session-link { justify-self: start; display: inline-flex; align-items: center; color: var(--accent); }
.approval-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.approval-actions button { min-height: 36px; padding: 7px 14px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--fg); cursor: pointer; }
.approval-actions .primary { color: white; background: var(--accent); border-color: var(--accent); }
.approval-actions button:disabled { opacity: .55; cursor: default; }
@media(max-width: 768px) { .approval-actions button, .native-session-link { min-height: 44px; } }
</style>

<template>
  <template v-for="group in approvalGroups(cards)" :key="group.id">
    <details v-if="group.history" class="approval-history">
      <summary>{{ teamProviderLabel((group.first.owner ?? group.first.shared!).provider) }} · {{ t('session.tool_group_heading') }} · {{ t(group.cards.length > 1 ? 'attention.state_resolved' : teamApprovalStateKey(approvalState(group.first))) }}<template v-if="group.cards.length > 1"> · ×{{ group.cards.length }}</template></summary>
      <div v-for="card in group.cards" :key="card.owner?.item_id ?? card.shared?.event_id" :class="card.owner ? 'private-approval' : 'shared-approval'">
        <span>{{ teamProviderLabel((card.owner ?? card.shared!).provider) }}</span>
        <span v-if="card.owner && decisionReason(card.owner)"> · {{ decisionReason(card.owner) }}</span>
         · <span role="status">{{ t(teamApprovalStateKey(approvalState(card))) }}</span>
        <RouterLink v-if="card.owner?.session?.id" :to="nativeRoute(card.owner.session.id)">{{ t('workspace.open_own_native_session') }}</RouterLink>
      </div>
    </details>
    <TeamPrivateApprovalCard v-else-if="group.first.owner" :item="group.first.owner" :native-route="group.first.owner.session?.id ? nativeRoute(group.first.owner.session.id) : null"
      :stale="stale" :connected="connected" :busy="busy===group.id" :locked="!!busy" @act="emit('act',group.first.owner!,$event)" />
    <TeamSharedApprovalCard v-else-if="group.first.shared" :approval="group.first.shared" :stale="stale" />
  </template>
</template>
<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { useLocale } from '../../composables/useLocale'
import type { TeamPrivateInteraction } from '../../types/team'
import { approvalGroups, approvalState, decisionReason, type ApprovalCard } from '../../utils/teamApprovalGroups'
import { teamApprovalStateKey } from '../../utils/teamApprovalState'
import { teamProviderLabel } from '../../utils/teamProvider'
import TeamPrivateApprovalCard from './TeamPrivateApprovalCard.vue'
import TeamSharedApprovalCard from './TeamSharedApprovalCard.vue'

defineProps<{cards: ApprovalCard[]; nativeRoute: (id: string) => RouteLocationRaw; stale: boolean; connected: boolean; busy?: string | null}>()
const emit = defineEmits<{act: [item: TeamPrivateInteraction, action: 'once' | 'reject']}>()
const {t} = useLocale()
</script>
<style scoped>
.approval-history { margin-block: 8px; color: var(--fg-secondary); font-size: 13px; text-align: start; }
.approval-history summary { cursor: pointer; padding-block: 7px; }
.approval-history > div { margin: 6px 0 6px 14px; overflow-wrap: anywhere; }
.approval-history a { margin-inline-start: 8px; }
</style>

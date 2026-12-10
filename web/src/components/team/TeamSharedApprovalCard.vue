<template>
  <section class="team-approval shared-approval">
    <strong>{{ t('workspace.approval_title', { provider: teamProviderLabel(approval.provider) }) }}</strong>
    <p role="status">{{ t(stale ? 'workspace.approval_refresh_pending' : teamApprovalStateKey(approval.state)) }}</p>
  </section>
</template>

<script setup lang="ts">
import { useLocale } from '../../composables/useLocale'
import type { TeamSharedApproval } from '../../types/team'
import { teamApprovalStateKey } from '../../utils/teamApprovalState'
import { teamProviderLabel } from '../../utils/teamProvider'

defineProps<{ approval: TeamSharedApproval; stale: boolean }>()
const { t } = useLocale()
</script>

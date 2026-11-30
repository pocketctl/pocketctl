<template>
 <section class="delivery-section" :aria-label="copyText('执行预算')">
  <template v-if="budget">
   <dl><dt>{{ copyText('调用次数') }}</dt><dd>{{ budget.invocation_count }} / {{ budget.invocation_limit }}</dd>
    <dt>{{ copyText('在途调用') }}</dt><dd>{{ budget.in_flight }} / {{ budget.policy.max_concurrent_calls ?? copyText('未设置并发限制') }}</dd>
    <dt>{{ copyText('时长上限') }}</dt><dd>{{ budget.policy.max_duration_seconds ? copyText('{0} 秒', [budget.policy.max_duration_seconds]) : copyText('未设置') }}{{ budget.duration_exhausted?copyText(' · 已达到'):'' }}</dd>
    <dt>{{ copyText('开始计时') }}</dt><dd>{{ budget.started_at?new Date(budget.started_at).toLocaleString():copyText('未知') }}</dd>
    <dt>{{ copyText('Token 用量') }}</dt><dd>{{ budget.usage.observed_tokens ?? copyText('未知') }}{{ budget.usage.coverage==='partial'?copyText(' · 部分已归因'):'' }}</dd>
    <dt>{{ copyText('Token 提醒阈值') }}</dt><dd>{{ budget.policy.token_warning_limit ?? copyText('未设置') }}{{ budget.usage.token_warning_exceeded?copyText(' · 已达到'):'' }}</dd>
    <dt>{{ copyText('子 Agent 用量归属') }}</dt><dd>{{ copyText('未知') }}</dd><dt>{{ copyText('费用估算') }}</dt><dd>{{ copyText('不可用') }}</dd>
   </dl>
   <p>{{ copyText('调用次数、并发与时长限制仅控制新步骤预留。已发出的调用继续运行；暂停和恢复不会重置预算。') }}</p>
   <p>{{ copyText('Token 仅观察和提醒，包含可明确关联的部分事实，数据可能晚到。缺失数据不代表零用量；不支持 Token 或费用硬上限。') }}</p>
  </template><p v-else>{{ copyText('计划尚未激活，没有执行预算。') }}</p>
 </section>
</template>
<script setup lang="ts">
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
const { copyText } = useTeamDeliveryText()

import type { TaskBudget } from '../../types/teamPlan'
defineProps<{budget:TaskBudget|null}>()
</script>
<style scoped>
dl{display:grid;grid-template-columns:minmax(100px,1fr) 2fr;gap:8px;margin:12px 0}dd{margin:0;overflow-wrap:anywhere}dt,p{color:var(--fg-secondary)}
</style>

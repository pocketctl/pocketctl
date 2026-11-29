<template>
 <section class="delivery-section" :aria-label="copyText('恢复上下文')">
  <h4>{{ copyText('恢复上下文') }}</h4><p>{{ copyText('只读取已保存的任务资料与诊断，不创建调用，也不探测原生进程。') }}</p>
  <p v-if="loading" role="status">{{ copyText('正在读取…') }}</p>
  <template v-else-if="context">
   <p>{{ copyText('{0} · 规格 v{1}', [context.scope==='attempt'?copyText('第 {0} 次尝试', [context.attempt?.attempt_no]):copyText('任务范围'), context.spec.revision]) }}<span v-if="context.attempt"> · Context v{{ context.attempt.context_version }}</span></p>
   <h4>{{ copyText('任务目标') }}</h4><p class="copy">{{ context.spec.goal }}</p><h4>{{ copyText('验收要求') }}</h4><p class="copy">{{ context.spec.acceptance }}</p>
   <h4>{{ copyText('未决事项') }}</h4><p v-for="item in context.diagnostics" :key="item.code">{{ taskDiagnosticLabel(item.code) }}</p><p v-if="!context.diagnostics.length">{{ copyText('暂无已记录的诊断；不代表执行已完成。') }}</p>
   <h4>{{ copyText('冻结输入') }}</h4><p v-if="!context.inputs.length">{{ context.attempt?copyText('本次尝试没有上游输入。'):copyText('选择具体尝试后查看其冻结输入。') }}</p>
   <article v-for="source in context.inputs" :key="source.submission_id"><p>{{ copyText('{0} · 交付 v{1} · 规格 v{2}', [source.step_id, source.submission_version, source.spec_revision]) }}</p>
    <details><summary>{{ copyText('来源身份与文件完整性') }}</summary><p class="copy">{{ copyText('提交：{0}', [source.submission_id]) }}<br>{{ copyText('验收：{0}', [source.decision_id]) }}</p>
     <p v-for="file in source.artifacts" :key="file.id" class="copy">{{ copyText('{0} · {1} 字节 · {2}', [file.name, file.byte_size, file.revoked?copyText('已撤销'):copyText('已冻结')]) }}<br>SHA-256：{{ file.sha256 }}</p></details>
   </article>
   <h4>{{ copyText('最近验收意见') }}</h4><p v-if="!context.decisions.length">{{ copyText('暂无已保存的验收意见。') }}</p>
   <p v-for="decision in context.decisions" :key="decision.decision_id" class="copy">v{{ decision.version }} · {{ decision.decision==='accepted'?copyText('已验收'):copyText('要求修改') }}<br>{{ decision.reason }}</p>
  </template>
 </section>
</template>
<script setup lang="ts">
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
const { copyText } = useTeamDeliveryText()

import { taskDiagnosticLabel as taskDiagnosticLabelSource, type TaskContext } from '../../types/teamPlan'
const taskDiagnosticLabel = (...args: Parameters<typeof taskDiagnosticLabelSource>) => copyText(taskDiagnosticLabelSource(...args))
defineProps<{context:TaskContext|null;loading:boolean}>()
</script>
<style scoped>
p{color:var(--fg-secondary)}.copy{white-space:pre-wrap;overflow-wrap:anywhere}article{padding:8px 0;border-bottom:1px solid var(--border)}details{font-size:12px}summary{cursor:pointer}
</style>

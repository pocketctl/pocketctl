<template>
  <details class="code-receipt">
    <summary>{{ copyText('第 {0} 次 · 代码执行回执', [attempt.attempt_no]) }}</summary>
    <dl>
      <dt>{{ copyText('执行机器') }}</dt><dd>{{ workspace.daemon_id }}</dd>
      <dt>{{ copyText('租约代次') }}</dt><dd>{{ workspace.lease_generation }}</dd>
      <dt>{{ copyText('原调用') }}</dt><dd>{{ attempt.call_id || '—' }}</dd>
      <dt>{{ copyText('最后收到的回执') }}</dt><dd>{{ workspace.last_receipt ? copyText(phases[workspace.last_receipt.phase]) : copyText('尚无回执') }}
        <time v-if="workspace.last_receipt" :datetime="workspace.last_receipt.at">{{ workspace.last_receipt.at }}</time></dd>
    </dl>
    <p v-if="workspace.result_unknown">{{ copyText('原机器失联，结果待核对。请先查询原调用。') }}</p>
    <template v-if="workspace.conflict">
      <h5>{{ copyText('合并冲突文件') }}</h5>
      <div v-for="file in workspace.conflict.paths" :key="file.path">
        <code>{{ file.path }}</code>
        <p>{{ file.attribution === 'ambiguous' ? copyText('多个冻结输入涉及此文件，请核对后选择负责步骤。') : file.attribution === 'single' ? copyText('此文件关联一个冻结输入。') : copyText('无法从冻结输入确定负责步骤。') }}</p>
        <ul><li v-for="input in file.inputs" :key="input.attempt_id">
          {{ title(input.step_id) }} · <code>{{ input.attempt_id }}</code> · <code>{{ input.submission_id }}</code>
          <button v-if="canSelect(input.attempt_id)" class="btn" @click="emit('select', input.attempt_id)">{{ copyText('核对此上游步骤') }}</button>
        </li></ul>
      </div>
      <p v-if="workspace.conflict.truncated">{{ copyText('仅显示部分冲突记录。') }}</p>
    </template>
  </details>
</template>
<script setup lang="ts">
import type {CodeAttemptWorkspace,TaskStepAttempt} from '../../types/teamPlan'
import {useTeamDeliveryText} from '../../composables/useTeamDeliveryText'
defineProps<{attempt:TaskStepAttempt;workspace:CodeAttemptWorkspace;title:(id:string)=>string;canSelect:(id:string)=>boolean}>()
const emit=defineEmits<{select:[id:string]}>()
const {copyText}=useTeamDeliveryText()
const phases={prepared:'工作区已就绪',prepare_failed:'工作区准备失败',completed:'执行已完成',failed:'执行失败'}
</script>
<style scoped>
.code-receipt{margin-top:8px;overflow-wrap:anywhere}summary{cursor:pointer}dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px}dd{margin:0}time{margin-inline-start:8px}h5{margin:12px 0 4px}
</style>

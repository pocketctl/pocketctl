<template>
 <section class="task-steps" :aria-label="copyText('执行步骤')">
  <div class="delivery-toolbar"><h4>{{ page==='steps'?copyText('执行步骤'):page==='budget'?copyText('执行预算'):page==='delivery'?copyText('步骤交付'):copyText('恢复上下文') }}</h4><button class="btn" :disabled="loading || !available || revoked" @click="load">{{ copyText('刷新步骤') }}</button></div>
  <p v-if="!available">{{ copyText('恢复连接并确认当前权限后才能读取步骤。') }}</p>
  <p v-if="notice" role="status">{{ copyText(notice || '') }}</p>
  <p v-if="error" role="alert">{{ copyText(error || '') }}</p><p v-if="loading" role="status">{{ copyText('正在读取计划…') }}</p>
  <template v-if="execution && plan">
   <TeamTaskPlanEditor :task-id="taskId" :current-user-id="currentUserId" :available="available && !revoked" :execution="execution" :members="members" @changed="operationChanged" @revoked="clear(); revoked=true; emit('revoked')" />
   <button v-if="page!=='steps'" class="btn" @click="page='steps'">{{ copyText('返回执行步骤') }}</button>
   <template v-if="page==='steps'">
   <p v-if="!plan.plan">{{ copyText('尚无执行计划。此任务沿用原有交付流程。') }}</p>
   <template v-else>
    <p>{{ execution.runtime?copyText('生效计划'):copyText('未激活草稿') }} v{{ plan.plan.revision }} · {{ execution.runtime?runtimeLabel:copyText('尚未调度') }}</p>
    <p v-if="execution.runtime">{{ t('team.accepted_steps') }} · {{ plan.plan.steps.filter(step => latest(step.step_id)?.state === 'accepted').length }} / {{ plan.plan.steps.length }}</p>
    <p v-if="execution.runtime">{{ copyText('暂停或取消只影响后续预留。已经发出的调用继续运行。') }}</p>
    <p v-if="!execution.execution_enabled">{{ copyText('服务端未开放新步骤执行；仍可查阅已有记录。') }}</p>
    <p v-if="execution.scheduler.last_error_code">{{ copyText('调度待处理：{0}', [taskDiagnosticLabel(execution.scheduler.last_error_code)]) }}</p>
    <TeamTaskPlanControls ref="controls" :task-id="taskId" :current-user-id="currentUserId" :available="available && !revoked" :execution="execution" :plan="plan" :draft="newDraft||undefined" :members="members" :offers="management?.display_offers" @changed="operationChanged" @revoked="clear(); revoked=true; emit('revoked')" />
    <article v-for="step in plan.plan.steps" :key="step.step_id" class="step">
     <header><h4>{{ step.title }}</h4><span class="step-state">{{ taskStepLabel(latest(step.step_id)?.state) }}</span></header><p>{{ step.required?copyText('必需步骤'):copyText('可选步骤') }} · {{ step.depends_on.length?copyText('依赖：{0}', [step.depends_on.map(title).join('、')]):copyText('无前置依赖') }}</p>
     <details><summary>{{ copyText('目标与验收') }}</summary><dl><dt>{{ copyText('任务目标') }}</dt><dd>{{ step.instruction }}</dd><dt>{{ copyText('验收标准') }}</dt><dd>{{ step.acceptance }}</dd></dl></details>
     <p v-if="latest(step.step_id)?.call_state">{{ copyText('原调用：{0} · 步骤状态可能稍后同步', [callLabel(latest(step.step_id)?.call_state)]) }}</p>
     <div class="task-tools" v-for="attempt in execution.attempts.filter(a=>a.step_id===step.step_id)" :key="attempt.attempt_id"><button class="btn" @click="selected=attempt.attempt_id; page='delivery'">{{ copyText('第 {0} 次 · 查看步骤交付', [attempt.attempt_no]) }}</button><button :key="attempt.attempt_id" class="btn" :aria-pressed="selected===attempt.attempt_id" :disabled="contextLoading" @click="select(attempt.attempt_id)">{{ copyText('第 {0} 次 · {1} · 查看上下文', [attempt.attempt_no, taskStepLabel(attempt.state)]) }}</button>
      <TeamCodeAttemptReceipt v-if="attempt.code_workspace" :attempt="attempt" :workspace="attempt.code_workspace" :title="title" :can-select="canSelectInput" @select="id=>controls?.selectInput(id)" />
     </div>
    </article>
   </template>
   <button class="btn" @click="page='budget'">{{ copyText('查看执行预算') }}</button>
   <button class="btn" :disabled="contextLoading" @click="select()">{{ copyText('恢复任务上下文') }}</button>
   </template>
   <TeamTaskDeliveryPanel v-if="page==='delivery' && selected" :key="selected" :task-id="taskId" :attempt-id="selected" :current-user-id="currentUserId" @revoked="clear(); revoked=true; emit('revoked')" />
   <TeamTaskBudget v-if="page==='budget'" :budget="execution.budget" />
   <TeamTaskRecovery v-if="page==='recovery'" :context="context" :loading="contextLoading" />
  </template>
 </section>
</template>
<script setup lang="ts">
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
const { copyText } = useTeamDeliveryText()

import { useLocale } from '../../composables/useLocale'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { getRelayOrigin } from '../../composables/useEnv'
import type { TeamMember } from '../../types/team'
import type { DeliveryManagement } from '../../types/teamDelivery'
import { getDeliveryManagement } from '../../services/teamDeliveryClient'
import { TeamApiError } from '../../services/teamClient'
import { getTaskContext, getTaskPlan, getTaskPlanExecution } from '../../services/teamPlanClient'
import { canCreateTaskStepVersion, taskDiagnosticLabel as taskDiagnosticLabelSource, taskStepLabel as taskStepLabelSource, type TaskContext, type TaskPlanExecution, type TaskPlanSnapshot } from '../../types/teamPlan'
const taskDiagnosticLabel = (...args: Parameters<typeof taskDiagnosticLabelSource>) => copyText(taskDiagnosticLabelSource(...args))
const taskStepLabel = (...args: Parameters<typeof taskStepLabelSource>) => copyText(taskStepLabelSource(...args))
import TeamTaskDeliveryPanel from './TeamTaskDeliveryPanel.vue'
import TeamTaskPlanEditor from './TeamTaskPlanEditor.vue'
import TeamCodeAttemptReceipt from './TeamCodeAttemptReceipt.vue'
import TeamTaskPlanControls from './TeamTaskPlanControls.vue'
import TeamTaskBudget from './TeamTaskBudget.vue'
import TeamTaskRecovery from './TeamTaskRecovery.vue'

const controls=ref<InstanceType<typeof TeamTaskPlanControls>|null>(null)
function canSelectInput(id:string) {return !!execution.value && canCreateTaskStepVersion(execution.value,id)}
const { t } = useLocale()
const props=defineProps<{taskId:string;currentUserId:number;available:boolean;members?:TeamMember[]}>()
const emit=defineEmits<{revoked:[]}>()
const plan=ref<TaskPlanSnapshot|null>(null),execution=ref<TaskPlanExecution|null>(null),context=ref<TaskContext|null>(null)
const management=ref<DeliveryManagement|null>(null)
const newDraft=ref<TaskPlanSnapshot|null>(null)
const notice=ref('')
const loading=ref(false),contextLoading=ref(false),error=ref(''),selected=ref(''),revoked=ref(false)
const page=ref<'steps'|'budget'|'recovery'|'delivery'>('steps')
let generation=0,contextGeneration=0
const runtimeLabel=computed(()=>({active:copyText('运行中'),paused:copyText('已暂停'),cancelled:copyText('已取消')} as Record<string,string>)[execution.value?.runtime?.state||'']||copyText('状态待核对'))
function latest(step:string){return execution.value?.attempts.filter(a=>a.step_id===step).reduce<(TaskPlanExecution['attempts'][number])|undefined>((last,a)=>!last||a.attempt_no>last.attempt_no?a:last,undefined)}
function title(id:string){return plan.value?.plan?.steps.find(s=>s.step_id===id)?.title||id}
function callLabel(value?:string|null){return ({pending:copyText('等待派发'),dispatched:copyText('已派发'),accepted:copyText('已接收'),completed:copyText('执行结束'),failed:copyText('执行失败'),blocked:copyText('执行阻塞'),cancelled:copyText('已取消'),uncertain:copyText('结果待核对')} as Record<string,string>)[value||'']||copyText('未知')}
function clear(){notice.value='';generation++;contextGeneration++;plan.value=null;newDraft.value=null;management.value=null;execution.value=null;context.value=null;selected.value='';loading.value=false;contextLoading.value=false}
function failure(e:unknown){
 if(e instanceof TeamApiError&&([401,403].includes(e.status)||e.status===404&&e.code==='team_not_found')){clear();revoked.value=true;error.value=copyText('你已无权访问此任务。');emit('revoked')}
 else error.value=e instanceof TeamApiError&&e.status===404?copyText('此 Relay 暂不支持步骤读取。'):e instanceof Error?e.message:copyText('读取失败，请刷新重试。')
}
async function select(attempt?:string){if(!props.available||revoked.value)return;const g=generation,c=++contextGeneration;context.value=null;selected.value=attempt||'';contextLoading.value=true;page.value='recovery'
 try{const result=await getTaskContext(props.taskId,attempt);if(g!==generation||c!==contextGeneration)return;if(result.task.task_id!==props.taskId||result.attempt?.attempt_id!==(attempt||undefined))throw Error(copyText('上下文身份不匹配，请刷新。'));context.value=result}
 catch(e){if(g===generation&&c===contextGeneration)failure(e)}finally{if(g===generation&&c===contextGeneration)contextLoading.value=false}}
async function operationChanged(failure?:string){await load();if(execution.value&&!revoked.value){if(failure)error.value=failure;else notice.value=copyText('原计划操作已确认，已刷新步骤状态。')}}
async function load(){if(!props.available||revoked.value)return;clear();page.value='steps';const g=generation;loading.value=true;error.value=''
 try{const result=await getTaskPlanExecution(props.taskId);if(g!==generation)return;const draft=await getTaskPlan(props.taskId,result.runtime?.plan_revision);if(g!==generation)return
  if(result.task_id!==props.taskId||draft.task_id!==props.taskId||result.runtime&&draft.plan?.revision!==result.runtime.plan_revision)throw Error(copyText('计划版本发生变化，请刷新。'))
  if(result.runtime?.state==='paused'&&result.can_control&&result.execution_enabled&&draft.revision>result.runtime.plan_revision){
   const latest=await getTaskPlan(props.taskId);if(g!==generation)return
   if(latest.task_id!==props.taskId||latest.plan?.revision!==latest.revision)throw Error(copyText('新草稿版本不匹配，请刷新。'))
   const directory=await getDeliveryManagement(props.taskId);if(g!==generation)return
   management.value=directory;newDraft.value=latest
  }
  execution.value=result;plan.value=draft
 }catch(e){if(g===generation)failure(e)}finally{if(g===generation)loading.value=false}}
watch([()=>props.taskId,()=>props.currentUserId,()=>getRelayOrigin()],()=>{clear();revoked.value=false;error.value='';void load()},{immediate:true})
watch(()=>props.available,()=>{clear();if(props.available)void load()})
onBeforeUnmount(clear)
</script>
<style scoped>
.delivery-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px}.step{padding:16px 0;border-bottom:1px solid var(--border)}p{color:var(--fg-secondary)}h4{margin:0}.copy{white-space:pre-wrap;overflow-wrap:anywhere}.btn{margin:8px 8px 0 0}summary{cursor:pointer}[role=alert]{color:var(--error)}
</style>

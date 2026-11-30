<template>
 <TeamTemplateEditorPanel v-if="managementOpen" :team-id="props.session.team_id" :current-user-id="currentUserId??0" @close="managementOpen=false;load()" />
 <ActionList v-else :width="560" prefer-above mobile-sheet :title="copyText('从模板创建')" @close="emit('close')">
  <div class="task-workform">
  <nav class="task-tools">
  <button type="button" :disabled="busy" @click="emit('back')">{{ copyText('返回分派') }}</button>
  <button v-if="list&&!revoked" type="button" :disabled="busy||loading||!!pending" @click="managementOpen=true">{{ copyText('管理协作模板') }}</button>
  </nav>
  <p v-if="loading" role="status">{{ copyText('正在读取模板与会话设置…') }}</p>
  <div v-if="pending" class="template-recovery" role="status">
   <p>{{ copyText('创建结果尚未确认。原版本、角色绑定和请求已保留，请先查询原结果，避免重复创建。') }}</p>
   <button type="button" :disabled="busy||loading||!online||revoked" @click="resolve">{{ copyText('查询原创建结果') }}</button>
   <button v-if="missing&&!confirmRetry" type="button" :disabled="busy||loading||!online" @click="confirmRetry=true">{{ copyText('重试原创建') }}</button>
   <div v-if="confirmRetry"><p>{{ copyText('使用相同版本、角色绑定、材料和请求身份重试。') }}</p><button type="button" :disabled="busy||loading||!online" @click="retry">{{ copyText('确认重试原创建') }}</button><button type="button" :disabled="busy" @click="confirmRetry=false">{{ copyText('取消重试') }}</button></div>
  </div>
  <form v-if="!revoked" class="template-form" @submit.prevent="confirm=true">
   <fieldset :disabled="locked||confirm">
    <legend>{{ copyText('协作模板') }}</legend>
    <label>{{ copyText('模板') }}<ActionSelect><select :disabled="locked||confirm" v-model="templateId" :aria-label="copyText('协作模板')" @change="revision=list?.items.find(t=>t.template_id===templateId)?.revision??1"><option value="">{{ copyText('请选择模板') }}</option><option v-for="t in list?.items" :key="t.template_id" :value="t.template_id">{{ copyText('{0} · 最新 v{1}', [t.name, t.revision]) }}</option></select></ActionSelect></label>
    <label>{{ copyText('固定版本') }}<ActionSelect><select :disabled="locked||confirm" v-model="revision" :aria-label="copyText('模板版本')"><option v-for="n in (list?.items.find(t=>t.template_id===templateId)?.revision??1)" :key="n" :value="n">v{{n}}</option></select></ActionSelect></label>
    <button type="button" :disabled="!templateId" @click="select">{{ copyText('读取所选版本') }}</button>
    <button v-if="list?.next_cursor" type="button" @click="load(true)">{{ copyText('加载更多模板') }}</button>
   </fieldset>
   <p v-if="list&&!list.items.length">{{ copyText('此团队还没有协作模板。') }}</p>
   <template v-if="selected">
    <p>{{ copyText('{0} · 固定 v{1}。模板更新不会修改已有任务。', [selected.definition.name, selected.revision]) }}</p>
    <fieldset :disabled="locked||confirm"><legend>{{ copyText('角色绑定') }}</legend>
     <label v-for="role in selected.definition.roles" :key="role.role_id">{{role.label}} · {{role.kind==='agent'?copyText('执行 Agent'):copyText('验收人')}}
      <ActionSelect><select :disabled="locked||confirm" v-if="role.kind==='agent'" :value="roles[role.role_id]??''" @change="bindRole(role,$event)" :aria-label="role.label+copyText(' 执行 Agent')"><option value="">{{ copyText('请选择在线 Agent') }}</option><option v-for="b in bindings" :key="b.offer_id" :value="b.offer_id" :disabled="b.availability!=='online'">{{b.provider}} · {{b.daemon_id}} {{b.availability!=='online'?copyText('（不可用）'):''}}</option></select>
       <select :disabled="locked||confirm" v-else :value="roles[role.role_id]??''" @change="bindRole(role,$event)" :aria-label="role.label+copyText(' 验收人')"><option value="">{{ copyText('请选择验收人') }}</option><option v-for="m in reviewers" :key="m.user_id" :value="m.user_id">{{ copyText('{0} · 成员 {1}{2}', [m.display_label, m.user_id, m.user_id===currentUserId?copyText(' · 我'):'']) }}</option></select></ActionSelect>
     </label>
     <p>{{ copyText('仅选择当前会话可用 Agent 和有权限的成员。执行权限审批仍由 Agent 所有者处理。') }}</p>
    </fieldset>
    <fieldset :disabled="locked||confirm"><legend>{{ copyText('目标与验收') }}</legend><label>{{ copyText('任务说明') }}<textarea v-model="goal" :aria-label="copyText('任务说明')" rows="4" maxlength="32000" required /></label><label>{{ copyText('验收要求') }}<textarea v-model="acceptance" :aria-label="copyText('验收要求')" rows="3" maxlength="16000" required /></label></fieldset>
    <details open><summary>{{ copyText('步骤与依赖 · {0} 步', [selected.definition.steps.length]) }}</summary><ol><li v-for="s in selected.definition.steps" :key="s.step_id"><strong>{{s.title}}</strong> · {{s.required?copyText('必需'):copyText('可选')}}<p>{{s.instruction}}</p><p>{{ copyText('验收：{0}', [s.acceptance]) }}</p><p>{{ copyText('执行：{0}；验收人：{1}', [roleLabel(s.agent_role), roleLabel(s.reviewer_role)]) }}</p><p>{{ copyText('依赖：{0}；必需检查：{1}', [s.depends_on.map(stepLabel).join('、')||copyText('无'), s.required_checks.join('、')||copyText('无')]) }}</p></li></ol></details>
    <details v-if="selected.definition.budget_suggestion"><summary>{{ copyText('预算建议') }}</summary><p>{{ copyText('调用上限 {0}', [selected.definition.budget_suggestion.invocation_limit]) }}</p><p v-if="selected.definition.budget_suggestion.policy?.max_concurrent_calls">{{ copyText('并发上限 {0}', [selected.definition.budget_suggestion.policy.max_concurrent_calls]) }}</p><p v-if="selected.definition.budget_suggestion.policy?.max_duration_seconds">{{ copyText('停止新派发时限 {0} 秒', [selected.definition.budget_suggestion.policy.max_duration_seconds]) }}</p><p v-if="selected.definition.budget_suggestion.policy?.token_warning_limit">{{ copyText('Token 提醒 {0}，非硬限制', [selected.definition.budget_suggestion.policy.token_warning_limit]) }}</p><p>{{ copyText('仅供激活时参考，本次不会设置执行预算。') }}</p></details>
    <p>{{ copyText('共享材料：Context v{0}。本次只保存草稿，执行需在计划页面另行激活。', [pending?.input.context_version??session?.current_context_version??copyText('未知')]) }}</p>
   </template>
   <div v-if="confirm" class="template-recovery" role="group" :aria-label="copyText('确认创建草稿')"><p>{{ copyText('确认使用 {0} v{1} 和当前角色绑定创建草稿？只保存计划，不发起执行。', [selected?.definition.name, selected?.revision]) }}</p><button type="button" :disabled="!!disabledReason" data-primary @click="submit">{{ copyText('确认创建草稿') }}</button><button type="button" :disabled="busy" @click="confirm=false">{{ copyText('取消') }}</button></div>
   <button v-else type="submit" data-primary :disabled="!!disabledReason">{{ copyText('创建计划草稿') }}</button>
  </form>
  <p v-if="disabledReason">{{ copyText(disabledReason || '') }}</p><p v-if="error" role="alert">{{ copyText(error || '') }}</p>
  <button v-if="!revoked" type="button" :disabled="busy||loading||!online" @click="load()">{{ copyText('重新读取模板与会话') }}</button>
  </div>
 </ActionList>
</template>
<script setup lang="ts">
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
const { copyText } = useTeamDeliveryText()

import '../../assets/team-delivery.css'
import {ref} from 'vue'
import TeamTemplateEditorPanel from './TeamTemplateEditorPanel.vue'
import ActionList from '../ActionList.vue'
import ActionSelect from '../ActionSelect.vue'
import {useTeamTemplateTask} from '../../composables/useTeamTemplateTask'
import type {TeamSession} from '../../types/team'
const managementOpen=ref(false)
const props=defineProps<{session:TeamSession;currentUserId?:number}>(),emit=defineEmits<{close:[];back:[];created:[task:string]}>()
const {list,selected,templateId,revision,goal,acceptance,roles,session,pending,busy,loading,online,revoked,error,missing,confirm,confirmRetry,bindings,reviewers,locked,disabledReason,load,select,setRole,submit,resolve,retry}=useTeamTemplateTask(props,task=>emit('created',task))
function bindRole(role:{role_id:string;kind:string},event:Event){const value=(event.target as HTMLSelectElement).value;setRole(role.role_id,role.kind==='reviewer'&&value?Number(value):value)}
const roleLabel=(id:string)=>selected.value?.definition.roles.find(r=>r.role_id===id)?.label??id
const stepLabel=(id:string)=>selected.value?.definition.steps.find(s=>s.step_id===id)?.title??id
</script>

<template>
 <ActionList :width="640" prefer-above mobile-sheet :title="copyText('管理协作模板')" @close="emit('close')">
  <div class="task-workform">
  <button class="btn" :disabled="busy" @click="emit('close')">{{ copyText('返回模板创建') }}</button>
  <p>{{ copyText('模板只定义角色、步骤和验收要求。创建任务时另行选择 Agent 与验收人；不会扩大权限或自动执行。') }}</p>
  <p v-if="loading" role="status">{{ copyText('读取模板目录与原保存记录…') }}</p>
  <p v-if="notice" role="status">{{ copyText(notice || '') }}</p><p v-if="error" role="alert">{{ copyText(error || '') }}</p>
  <section v-if="pending && ready" :aria-label="copyText('原模板保存')">
   <p>{{ copyText('保存结果尚未确认。原内容和版本已保留，请先核对。') }}</p>
   <button class="btn" :disabled="busy||loading||!online||revoked" @click="resolve">{{ copyText('查询原保存结果') }}</button>
   <button v-if="missing && page?.can_manage && !retryConfirm" class="btn" :disabled="busy||!online" @click="retryConfirm=true">{{ copyText('重试原保存') }}</button>
   <div v-if="retryConfirm"><p>{{ copyText('只重试原版本、原内容和原请求。不会覆盖其他人保存的新版本。') }}</p><button class="btn" :disabled="busy||!online" @click="retry">{{ copyText('确认重试原保存') }}</button><button class="btn" :disabled="busy" @click="retryConfirm=false">{{ copyText('取消重试') }}</button></div>
  </section>
  <template v-if="page && !revoked">
   <p v-if="!page.can_manage">{{ copyText('当前不能保存模板；仍可读取目录和查询本人原保存结果。') }}</p>
   <section :aria-label="copyText('模板目录')" class="task-directory"><h4>{{ copyText('模板目录') }}</h4><button class="btn" :disabled="!canEdit" @click="create">{{ copyText('新建模板') }}</button>
    <p v-if="!page.items.length">{{ copyText('此团队还没有协作模板。') }}</p>
    <ul class="template-directory"><li v-for="item in page.items" :key="item.template_id"><button class="btn" :disabled="!canEdit" @click="edit(item.template_id,item.revision)">{{ copyText('{0} · v{1} · 编辑新版本', [item.name, item.revision]) }}</button></li></ul>
    <button v-if="page.next_cursor" class="btn" :disabled="locked" @click="load(true)">{{ copyText('加载更多模板') }}</button>
   </section>
   <form v-if="templateId && ready" @submit.prevent="prepare">
    <p>{{ copyText('{0}。旧版本和已有任务保持不变。', [revision===0?copyText('新模板 · 将保存 v1'):copyText('基于 v{0} · 将另存 v{1}', [revision, revision+1])]) }}</p>
    <fieldset :disabled="!canEdit||!!confirmation"><legend>{{ copyText('名称、目标与验收') }}</legend>
     <label>{{ copyText('模板名称') }}<input v-model="definition.name" maxlength="120" required></label>
     <label>{{ copyText('默认任务说明') }}<textarea v-model="definition.goal" maxlength="32000" rows="3" required /></label>
     <label>{{ copyText('默认验收要求') }}<textarea v-model="definition.acceptance" maxlength="16000" rows="3" required /></label>
    </fieldset>
    <fieldset :disabled="!canEdit||!!confirmation"><legend>{{ copyText('协作角色') }}</legend>
     <div v-for="(role,index) in definition.roles" :key="role.role_id" class="editor-card">
      <label>{{ copyText('角色 {0} 名称', [index+1]) }}<input v-model="role.label" maxlength="120" required></label>
      <label>{{ copyText('角色 {0} 类型', [index+1]) }}<ActionSelect><select v-model="role.kind" :disabled="!canEdit||!!confirmation"><option value="agent">{{ copyText('执行 Agent') }}</option><option value="reviewer">{{ copyText('验收人') }}</option></select></ActionSelect></label>
      <button type="button" class="btn" :disabled="definition.steps.some(s=>s.agent_role===role.role_id||s.reviewer_role===role.role_id)" @click="definition.roles=definition.roles.filter(r=>r.role_id!==role.role_id)">{{ copyText('删除角色 {0}', [index+1]) }}</button>
     </div>
     <p>{{ copyText('被步骤使用的角色需先修改步骤关联，才能删除。') }}</p><button type="button" class="btn" :disabled="definition.roles.length>=32" @click="addRole">{{ copyText('添加角色') }}</button>
    </fieldset>
    <fieldset :disabled="!canEdit||!!confirmation"><legend>{{ copyText('步骤与依赖') }}</legend>
     <details v-for="(step,index) in definition.steps" :key="step.step_id" open class="editor-card"><summary>{{ copyText('步骤 {0} · {1}', [index+1, step.title||copyText('未命名')]) }}</summary>
      <label>{{ copyText('步骤 {0} 名称', [index+1]) }}<input v-model="step.title" maxlength="120" required></label>
      <label>{{ copyText('步骤 {0} 工作说明', [index+1]) }}<textarea v-model="step.instruction" maxlength="16000" rows="2" required /></label>
      <label>{{ copyText('步骤 {0} 验收要求', [index+1]) }}<textarea v-model="step.acceptance" maxlength="8000" rows="2" required /></label>
      <label><input type="checkbox" v-model="step.required">{{ copyText('必需步骤') }}</label>
      <label>{{ copyText('步骤 {0} 执行角色', [index+1]) }}<ActionSelect><select v-model="step.agent_role" :disabled="!canEdit||!!confirmation"><option value="">{{ copyText('请选择角色') }}</option><option v-for="role in definition.roles.filter(r=>r.kind==='agent')" :key="role.role_id" :value="role.role_id">{{role.label||copyText('未命名角色')}}</option></select></ActionSelect></label>
      <label>{{ copyText('步骤 {0} 验收角色', [index+1]) }}<ActionSelect><select v-model="step.reviewer_role" :disabled="!canEdit||!!confirmation"><option value="">{{ copyText('请选择角色') }}</option><option v-for="role in definition.roles.filter(r=>r.kind==='reviewer')" :key="role.role_id" :value="role.role_id">{{role.label||copyText('未命名角色')}}</option></select></ActionSelect></label>
      <fieldset><legend>{{ copyText('前置步骤') }}</legend><label v-for="other in definition.steps.filter(s=>s.step_id!==step.step_id)" :key="other.step_id"><input type="checkbox" :value="other.step_id" v-model="step.depends_on">{{other.title||copyText('未命名步骤')}}</label></fieldset>
      <label>{{ copyText('步骤 {0} 必需检查项（每行一项）', [index+1]) }}<textarea :value="step.required_checks.join('\n')" @input="step.required_checks=($event.target as HTMLTextAreaElement).value.split('\n')" rows="2" /></label>
      <button type="button" class="btn" :disabled="definition.steps.some(s=>s.depends_on.includes(step.step_id))" @click="definition.steps=definition.steps.filter(s=>s.step_id!==step.step_id)">{{ copyText('删除步骤 {0}', [index+1]) }}</button>
     </details>
     <p>{{ copyText('依赖不能形成循环；必需步骤不能依赖可选步骤。被引用的步骤需先解除依赖才能删除。') }}</p><button type="button" class="btn" :disabled="definition.steps.length>=32" @click="addStep">{{ copyText('添加步骤') }}</button>
    </fieldset>
    <fieldset :disabled="!canEdit||!!confirmation"><legend>{{ copyText('预算建议') }}</legend>
     <label><input type="checkbox" :checked="!!definition.budget_suggestion" @change="toggleBudget(($event.target as HTMLInputElement).checked)">{{ copyText('保存预算建议') }}</label>
     <template v-if="definition.budget_suggestion"><label>{{ copyText('建议调用上限') }}<input type="number" v-model.number="definition.budget_suggestion.invocation_limit" :min="Math.max(1,definition.steps.length)" max="128"></label>
      <label>{{ copyText('建议并发上限') }}<input type="number" min="1" max="32" :value="definition.budget_suggestion.policy?.max_concurrent_calls" @input="budget('max_concurrent_calls',$event)"></label>
      <label>{{ copyText('建议停止新派发时限（秒）') }}<input type="number" min="1" max="604800" :value="definition.budget_suggestion.policy?.max_duration_seconds" @input="budget('max_duration_seconds',$event)"></label>
      <label>{{ copyText('建议 Token 提醒') }}<input type="number" min="1" max="1000000000000" :value="definition.budget_suggestion.policy?.token_warning_limit" @input="budget('token_warning_limit',$event)"></label></template>
     <p>{{ copyText('仅供激活时参考，不自动设置执行预算。Token 提醒不是硬限制。') }}</p>
    </fieldset>
    <p v-if="!canSave&&!pending">{{ copyText('请填写名称、目标、验收与完整步骤，核对角色、依赖、必需检查及预算范围；最多 32 个角色/步骤、100 个版本。') }}</p>
    <div v-if="confirmation" role="group" :aria-label="copyText('确认保存模板')"><p>{{ copyText('确认保存 {0} v{1}？会保留旧版本和已有任务。本次不创建任务或发起调用。', [confirmation.input.definition.name, confirmation.input.expected_revision+1]) }}</p><button type="button" class="btn" :disabled="!canSave" data-primary @click="save">{{ copyText('确认保存新版本') }}</button><button type="button" class="btn" :disabled="busy" @click="confirmation=null">{{ copyText('取消保存') }}</button></div>
    <button v-else type="submit" data-primary class="btn" :disabled="!canSave">{{ copyText('保存模板新版本') }}</button>
   </form>
  </template>
  <button v-if="!revoked" class="btn" :disabled="busy||loading||!online" @click="load()">{{ copyText('重新读取模板目录') }}</button>
  </div>
 </ActionList>
</template>
<script setup lang="ts">
import { useTeamDeliveryText } from '../../composables/useTeamDeliveryText'
const { copyText } = useTeamDeliveryText()

import '../../assets/team-delivery.css'
import ActionList from '../ActionList.vue'
import ActionSelect from '../ActionSelect.vue'
import {useTeamTemplateEditor} from '../../composables/useTeamTemplateEditor'
const props=defineProps<{teamId:string;currentUserId:number}>(),emit=defineEmits<{close:[]}>()
const {page,definition,templateId,revision,pending,confirmation,retryConfirm,missing,loading,busy,ready,revoked,online,error,notice,locked,canEdit,canSave,load,create,edit,prepare,save,resolve,retry}=useTeamTemplateEditor(props)
function addRole(){definition.value.roles.push({role_id:`role_${crypto.randomUUID().replace(/-/g,'')}`,label:'',kind:'agent'})}
function addStep(){definition.value.steps.push({step_id:`step_${crypto.randomUUID().replace(/-/g,'')}`,title:'',instruction:'',acceptance:'',required:true,depends_on:[],agent_role:'',reviewer_role:'',required_checks:[]})}
function toggleBudget(value:boolean){if(value)definition.value.budget_suggestion={invocation_limit:Math.max(4,definition.value.steps.length)};else delete definition.value.budget_suggestion}
function budget(key:'max_concurrent_calls'|'max_duration_seconds'|'token_warning_limit',event:Event){const b=definition.value.budget_suggestion;if(!b)return;const raw=(event.target as HTMLInputElement).value;b.policy??={};if(raw==='')delete b.policy[key];else b.policy[key]=Number(raw)}
</script>

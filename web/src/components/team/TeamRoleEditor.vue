<template>
<TeamOverlay :title="create?t('roles.add'):source.role?t('roles.edit'):t('roles.set')" @close="close">
  <div class="role-editor">
    <strong>Codex · {{ source.host_display_name || source.daemon_id }}</strong>
    <template v-if="added">
      <p>{{ added.role?.name }} {{ t('roles.shared') }}</p>
    </template>
    <template v-else>
      {{ t('roles.templates') }}
      <div class="choices"><button v-for="item in templates" :key="item.avatar" :aria-pressed="preset===item.avatar" :disabled="busy" @click="choose(item)">{{item.name || t('roles.custom')}}</button></div>
      {{ t('roles.avatar') }}
      <div class="choices"><button v-for="item in templates" :key="item.avatar" :aria-label="item.name||t('roles.custom')" :aria-pressed="fields.avatar===item.avatar" :disabled="busy" @click="fields.avatar=item.avatar"><TeamRoleAvatar :avatar="item.avatar"/></button></div>
      <label>{{ t('roles.name') }}<input v-model="fields.name" :disabled="busy" :placeholder="t('roles.name')"></label>
      <label>{{ t('roles.instructions') }}<textarea v-model="fields.prompt" rows="4" maxlength="2000" :disabled="busy"/></label>
      <small>{{create?t('roles.cost'):t('roles.change')}}</small>
    </template>
    <p v-if="problem" role="alert">{{problem}}</p>
  </div>
  <template #footer>
    <button class="role-action" :disabled="busy" @click="close">{{added?t('roles.done'):t('roles.back')}}</button>
    <button v-if="!added" class="role-action primary" :disabled="busy||!ready||!fields.name.trim()||!fields.prompt.trim()" @click="save">{{create?t('roles.add'):t('roles.save')}}</button>
    <button v-else-if="canJoin" class="role-action primary" :disabled="busy" @click="join">{{ t('roles.join') }}</button>
  </template>
</TeamOverlay>
</template>
<script setup lang="ts">
import {ref,onMounted} from 'vue'
import { useLocale } from '../../composables/useLocale'
import TeamOverlay from './TeamOverlay.vue'
import TeamRoleAvatar from './TeamRoleAvatar.vue'
import type {TeamAgentOffer,TeamSession} from '../../types/team'
import {loadRolePrompt,saveTeamRole,setTeamSessionAgentBinding} from '../../services/teamClient'
const {t}=useLocale()
const props=defineProps<{source:TeamAgentOffer;create:boolean;room:TeamSession;canJoin:boolean}>()
const emit=defineEmits<{close:[];saved:[]}>()
const templates=[
 {name:t('roles.architect'),avatar:'layers',prompt:t('roles.architect_prompt')},
 {name:t('roles.reviewer'),avatar:'shield',prompt:t('roles.reviewer_prompt')},
 {name:t('roles.tester'),avatar:'flask',prompt:t('roles.tester_prompt')},
 {name:'',avatar:'pen',prompt:''}
]
const fields=ref({...templates[props.create?1:0]}),preset=ref(fields.value.avatar),busy=ref(false),problem=ref(''),added=ref<TeamAgentOffer>(),ready=ref(false)
let original=fields.value.prompt,key='',prior=''
function close(){if(!busy.value)emit('close')}
function choose(item:typeof templates[number]){
  if(fields.value.prompt!==original&&!confirm(t('roles.replace')))return
  fields.value={...item};preset.value=item.avatar;original=item.prompt
}
function failure(e:unknown){
 const code=(e as {code:string}).code
 problem.value=({role_name_taken:t('roles.duplicate'),role_busy:t('roles.busy'),revision_conflict:t('roles.conflict'),team_agent_quota_exceeded:t('roles.full'),invalid_request:t('roles.invalid'),capability_not_supported:t('roles.unsupported')} as Record<string,string>)[code]||t('roles.failure')
}
onMounted(async()=>{
 busy.value=true
 try{
   const r=props.source.role
   if(r&&!props.create){
     const result=await loadRolePrompt(props.source.id)
     if(result.revision!==props.source.revision)throw {code:'revision_conflict'}
     fields.value={name:r.name,avatar:r.avatar,prompt:result.prompt};original=result.prompt
     preset.value=templates.find(t=>t.prompt===original)?.avatar||'pen'
   }
   ready.value=true
 }catch(e){failure(e)}finally{busy.value=false}
})
async function save(){
 busy.value=true;problem.value=''
 try{
  const next=JSON.stringify(fields.value)
  if(prior!==next){key=crypto.randomUUID();prior=next}
  const result=await saveTeamRole(props.source,props.create,fields.value,key)
  emit('saved')
  if(props.create)added.value=result
  else emit('close')
 }catch(e){failure(e)}finally{busy.value=false}
}
async function join(){
 if(!added.value)return
 busy.value=true
 try{await setTeamSessionAgentBinding(props.room,added.value.id,true);emit('saved');emit('close')}
 catch(e){failure(e)}finally{busy.value=false}
}
</script>
<style scoped>
.role-editor,.role-editor label{display:grid;gap:10px;font-size:14px;min-width:0}
.choices{display:flex;gap:6px;flex-wrap:wrap}
.choices button,input,textarea{font:inherit;color:inherit;border:1px solid var(--border);background:transparent;border-radius:9px;padding:9px}
.choices button{font-size:13px;flex:auto;cursor:pointer}
.choices button[aria-pressed=true]{color:var(--accent);border-color:currentColor;background:color-mix(in srgb,currentColor 7%,transparent)}
input,textarea{width:100%;box-sizing:border-box;line-height:1.6}
small{line-height:1.7;color:var(--fg-secondary)}[role=alert]{color:var(--danger,#d94343)}
.role-action{cursor:pointer;border-radius:9px;border:1px solid var(--border);background:transparent;padding:9px 15px;color:inherit;font:inherit;font-size:14px}
.role-action.primary{background:var(--accent);color:#fff;border-color:transparent;font-weight:600}
.role-action:disabled{cursor:default;opacity:.48}
</style>

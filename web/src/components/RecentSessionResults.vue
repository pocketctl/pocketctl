<template>
  <section class="results">
    <button v-for="item in rows" :key="item.return_ref" :disabled="busy" @click="open(item)">
      <strong>{{item.title||item.session_id}}</strong>
      <span>{{item.hostname}} · {{t(item.failure?'continuity.resultFailed':'continuity.resultDone')}} · {{new Date(item.created_at).toLocaleString(locale)}}</span>
    </button>
    <p v-if="busy" role="status">{{t('continuity.loading')}}</p>
    <button v-else-if="failed" @click="load()">{{ t('continuity.resultUnavailable') }} · {{ t('continuity.retry') }}</button>
    <button v-else-if="next" @click="load(next)">{{t('continuity.moreResults')}}</button>
    <p v-else-if="!rows.length">{{t('continuity.noResults')}}</p>
  </section>
</template>
<script setup lang="ts">
import {onMounted,onBeforeUnmount,ref} from 'vue'
import {useRouter} from 'vue-router'
import {organizationRequest} from '../services/sessionOrganization'
import {useLocale} from '../composables/useLocale'
type Result={session_id:string,row:string,daemon_id:string,event_id:string,return_ref:string,title:string,hostname:string,failure:boolean,created_at:string}
const {t,locale}=useLocale(),router=useRouter()
const props=defineProps<{host?:string}>()
const rows=ref<Result[]>([]),next=ref(''),busy=ref(false),failed=ref(false)
let live=true
onBeforeUnmount(()=>{live=false})
onMounted(()=>load())
async function load(before=''){
  if(busy.value)return
  busy.value=true
  try{
    const q=new URLSearchParams()
    if(props.host)q.set('daemon_id',props.host)
    if(before)q.set('before',before)
    const res=await organizationRequest<{results:Result[],next:string}>('/api/session-results?'+q)
    rows.value=before?[...rows.value,...res.results]:res.results
    next.value=res.next
    failed.value=false
  }catch{rows.value=[];failed.value=true}finally{busy.value=false}
}
async function open(item:Result){
  if(busy.value)return
  busy.value=true
  try{
    const target=await organizationRequest<Result>('/api/session-returns/'+encodeURIComponent(item.return_ref))
    if(!live||target.row!==item.row||target.session_id!==item.session_id||target.daemon_id!==item.daemon_id)throw Error()
    const {row,event_id,daemon_id}=target
    await router.push({path:'/session/'+encodeURIComponent(target.session_id),query:{row,event_id,daemon_id}})
  }catch{rows.value=[];failed.value=true}finally{busy.value=false}
}
</script>
<style scoped>
.results{overflow:auto;min-height:0}
.results button{display:grid;text-align:start;gap:4px;background:transparent;color:var(--fg);padding:14px;width:100%;border:0;border-bottom:1px solid var(--border);cursor:pointer;overflow-wrap:anywhere}
.results span,.results p{font-size:13px;color:var(--fg-secondary)}
</style>

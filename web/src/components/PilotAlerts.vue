<template>
  <button v-if="visible" class="ss-menu-item action-item" @click.stop.prevent="open">
    {{ zh ? '个人提醒（本地模拟）' : 'Personal alerts (local simulation)' }}
  </button>
  <Teleport to="body">
    <dialog ref="dialog" class="pilot-alerts" @close="reset">
      <button @click="dialog?.close()">{{ zh ? '关闭' : 'Close' }}</button>
      <p>{{ zh ? '仅本地模拟飞书，不会外发' : 'Local Feishu simulation only' }}</p>
      <p role="status" v-if="failed">{{ zh ? '当前不可用，请重新核对' : 'Unavailable. Check again.' }}</p>
      <SessionPilot v-if="state" :scope-key="key" :locale="zh?'zh':'en'" :busy="busy" :im="state.status" @action="act" />
      <button v-if="state" :disabled="busy" @click="open">{{ zh ? '核对提醒' : 'Check alerts' }}</button>
      <button v-for="notice in notices" :key="notice.href" @click="follow(notice.href)">{{ notice.kind }} ↗</button>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import {computed,inject,ref,watch} from 'vue'
import {useRouter} from 'vue-router'
import {useLocale} from '../composables/useLocale'
import {useAuth} from '../composables/useAuth'
import {pilotKey} from '../composables/usePilot'
import {getRelayOrigin} from '../composables/useEnv'
import SessionPilot from '../agent-integration/SessionPilot.vue'

const props=defineProps<{origin:{daemon_id:string;session_id:string}}>()
const pilot=inject(pilotKey,null)
const {accessToken}=useAuth()
const router=useRouter()
const {locale}=useLocale()
const zh=computed(()=>locale.value==='zh')
const visible=computed(()=>pilot?.has('im.subscribe') && pilot.current.value?.hosts.includes(props.origin.daemon_id))
const key=computed(()=>JSON.stringify([pilot?.identity.value,props.origin]))
const dialog=ref<HTMLDialogElement>()
const failed=ref(false)
const busy=ref(false)
type State={sessionId:string;daemonId:string;row:string;status:'bound'|'unbound'|'subscribed'}
const state=ref<State>()
const notices=ref<{kind:string;href:string}[]>([])
let generation=0
function reset(){generation++;state.value=undefined;notices.value=[];failed.value=false;busy.value=false}
watch(key,()=>{dialog.value?.close();reset()},{flush:'sync'})
async function request(path:string, body?:object){
  const before=generation
  const res=await fetch(getRelayOrigin()+'/api/'+path,{method:body?'POST':'GET',cache:'no-store',
    headers:{Authorization:'Bearer '+accessToken.value,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(8000)})
  const data=await res.json()
  if(!res.ok || generation!==before || data.ok===false)throw Error('unavailable')
  return data
}
async function open(){
  reset()
  const n=generation
  if(!dialog.value?.open)dialog.value?.showModal()
  busy.value=true
  try{
    const live=await request('pilot/im-status/'+encodeURIComponent(props.origin.session_id))
    if(live.daemonId!==props.origin.daemon_id||live.sessionId!==props.origin.session_id)throw Error()
    state.value=live
    notices.value=await request('pilot/local-inbox')
  }catch{if(n===generation)failed.value=true}
  finally{if(n===generation)busy.value=false}
}
async function act(action:string){
  if(busy.value||!state.value||!['bind','subscribe','unsubscribe','unlink'].includes(action))return
  busy.value=true
  const n=generation
  try{
    if(action==='bind'){
      const {state}=await request('im/begin',{})
      await request('im/bind',{state,code:'local-test'})
    }else await request('im/'+action,state.value)
    if(n===generation)await open()
  }catch{if(n===generation){failed.value=true;busy.value=false}}
}
function follow(href:string){
  if(!/^\/app\/im\/return\/[a-f0-9-]{36}$/.test(href))return
  dialog.value?.close()
  void router.push(href.slice(4))
}
</script>
<style scoped>
.pilot-alerts{max-width:min(92vw,30rem);background:var(--bg,#181b21);color:var(--text,#eee);border:1px solid #80808066;border-radius:14px;padding:18px}
.pilot-alerts::backdrop{background:#0007}
.pilot-alerts button{color:inherit;padding:8px}
</style>

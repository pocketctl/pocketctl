<template><p role="status">{{ failed?t('pilot.unavailable'):'…' }}</p></template>
<script setup lang="ts">
import {ref,watch} from 'vue'
import {useRoute,useRouter} from 'vue-router'
import {useAuth} from '../composables/useAuth'
import {useLocale} from '../composables/useLocale'
import {getRelayOrigin} from '../composables/useEnv'
const {accessToken}=useAuth()
const route=useRoute()
const router=useRouter()
const {t}=useLocale()
const failed=ref(false)
watch([()=>route.params.token,accessToken],async([token,auth],_,invalidate)=>{
  let active=true
  invalidate(()=>{active=false})
  if(!auth||typeof token!=='string')return
  try{
    const res=await fetch(getRelayOrigin()+'/api/im/open',{method:'POST',cache:'no-store',redirect:'error',
      headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify({token})})
    const r=await res.json()
    if(!res.ok||!r.sessionId||!r.event_id)throw Error()
    if(active)await router.replace({path:'/session/'+encodeURIComponent(r.sessionId),
      query:{daemon_id:r.daemonId,event_id:r.event_id,turn_id:r.turn_id,request_id:r.request_id||undefined}})
  }catch{if(active)failed.value=true}
},{immediate:true})
</script>

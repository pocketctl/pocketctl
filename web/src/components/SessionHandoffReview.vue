<script setup lang="ts">
import { inject } from 'vue'
import { useRouter } from 'vue-router'
import { pilotKey } from '../composables/usePilot'
import { useAuth } from '../composables/useAuth'
import { getRelayOrigin } from '../composables/useEnv'
import ReviewNote from '../agent-integration/ReviewNote.vue'
import type { RecordView } from '../types/sessionHandoff'

const props=defineProps<{entry:RecordView; locale:'en'|'zh'; scope:string}>()
const emit=defineEmits<{close:[]}>()
const pilot=inject(pilotKey,null)
const {accessToken}=useAuth()
const router=useRouter()
function available(){
  return pilot?.identity.value===props.scope && pilot.has('review') &&
    props.entry.mode==='review' && props.entry.phase==='accepted' && !!props.entry.target
}
function sameTarget(target?:Pick<NonNullable<RecordView['target']>,'row'|'session_id'|'daemon_id'>){
  const t=props.entry.target
  return t && target && t.row===target.row && t.daemon_id===target.daemon_id && t.session_id===target.session_id
}
async function lookup(request:string,body:{row:string;event_id?:string}){
  const token=accessToken.value, relay=getRelayOrigin()
  if(!available() || !token || request!==props.entry.request_id || body.row!==props.entry.source.row)return null
  const response=await fetch(relay+'/api/pilot/reviews/'+encodeURIComponent(request),{
    method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  if(!response.ok)return null
  const result=await response.json()
  if(!available() || token!==accessToken.value || relay!==getRelayOrigin() ||
     (result?.note && !sameTarget(result.note.target)))return null
  return result
}
function open(note:{target:{row:string;session_id:string;daemon_id:string};event_id:string;turn_id:string;native_event_id:string}){
  const t=props.entry.target
  if(!t || !available() || !sameTarget(note.target))return
  emit('close')
  void router.push({path:'/session/'+encodeURIComponent(t.session_id),query:{
    row:t.row,daemon_id:t.daemon_id,event_id:note.event_id,turn_id:note.turn_id,
    native_event_id:note.native_event_id,handoff_from:props.entry.source.session_id
  }})
}
</script>
<template>
  <ReviewNote :request="entry.request_id" :row="entry.source.row" :scope-key="available()?scope:''"
    :locale="locale" :lookup="lookup" @origin="open" />
</template>

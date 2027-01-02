<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { pilotKey } from '../composables/usePilot'
import { handoffKey, type Origin, type RecordView } from '../services/sessionHandoff'
import SessionHandoffReview from './SessionHandoffReview.vue'

const props = defineProps<{ origin:Origin; locale:'zh'|'en' }>()
const pilot = inject(pilotKey, null)
const client = inject(handoffKey, null)
const entries = ref<RecordView[]>([])
const scope = computed(() => pilot?.has('review') && client?.scope && client.available(props.origin)
  ? JSON.stringify([client.scope,props.origin.daemon_id,props.origin.session_id]) : '')
const generation = ref(0)
const busy = ref(false)
const failure = ref<'unavailable'|'denied'>()
const zh = computed(()=>props.locale==='zh')

// Invalidate immediately, but query only the final account/host pair of this render.
watch(scope,()=>{
  generation.value++
  entries.value=[]
  failure.value=undefined
  busy.value=false
},{flush:'sync'})
onBeforeUnmount(()=>{generation.value++})

async function read(){
  if(!client || !scope.value || busy.value)return
  const ticket=generation.value
  const {daemon_id,session_id}=props.origin
  busy.value=true
  try{
    const result=await client.catalog({daemon_id,session_id})
    if(ticket!==generation.value)return
    if(result.source.daemon_id!==daemon_id || result.source.session_id!==session_id)throw Error('changed')
    entries.value=result.history.filter(r=>r.mode==='review' && r.operation==='deliver' &&
      r.phase==='accepted' && r.target && r.source.row===result.source.row &&
      r.source.session_id===session_id && r.source.daemon_id===daemon_id)
    failure.value=undefined
  }catch(error){
    if(ticket!==generation.value)return
    entries.value=[]
    failure.value=error instanceof Error && error.message==='denied'?'denied':'unavailable'
  }finally{
    if(ticket===generation.value)busy.value=false
  }
}
watch(generation,read,{immediate:true,flush:'post'})
</script>
<template>
  <div v-if="scope && client && (failure || entries.length)" class="pilot-reviews">
    <template v-if="failure">
      <p role="status">{{ failure==='denied'
        ? (zh?'无法核实交接访问权限。':'Cannot verify handoff access.')
        : (zh?'暂时无法读取交接记录。请刷新原记录，无需重新投递。':'Cannot load handoff history. Refresh this record without resending.') }}</p>
      <button type="button" :disabled="busy" @click="read">{{ busy
        ? (zh?'正在核对…':'Checking…') : (zh?'刷新交接记录':'Refresh handoff history') }}</button>
    </template>
    <SessionHandoffReview v-for="entry in entries" :key="entry.request_id" :entry="entry"
      :scope="client.scope" :locale="locale" />
  </div>
</template>
<style scoped>
.pilot-reviews { max-height:32vh; overflow:auto; overflow-wrap:anywhere; padding:8px 16px; }
p { margin:0 0 4px; color:var(--fg-secondary); font-size:13px }
button { min-height:44px; padding:0 12px; border:0; border-radius:var(--radius-sm); color:var(--accent); background:var(--accent-muted); cursor:pointer }
button:disabled { opacity:.55; cursor:default }
</style>

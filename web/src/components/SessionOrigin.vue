<template>
  <Teleport to="body">
    <dialog ref="dialog" class="origin-view" @cancel.prevent="emit('close',false)">
      <header><strong>{{t(deciding?'continuity.openItem':'continuity.readonly')}}</strong><button @click="emit('close',false)">{{t(fromProgress?'continuity.close':'continuity.back')}}</button></header>
      <section ref="panel" v-show="!deciding" @wheel="gesture" @touchmove="gesture" @scroll="sample">
        <p v-if="!page" role="status">{{ t(error || 'continuity.locating') }}</p>
        <p v-else-if="page.coverage==='partial'">{{t('continuity.partial')}}</p>
        <article v-for="e in page?.events" :key="e.id" :data-key="e.key" :class="{hit:e.id===page?.target}">
          <small>{{ e.type }} · {{ new Date(e.at).toLocaleString(locale) }} {{e.turn_id}} {{e.request_id}}</small>
          <strong v-if="e.id===page?.target && ['expired','resolved','canceled','result_unknown','submitting','snoozed'].includes(page.state)">{{t('continuity.'+(page.state==='canceled'?'prior':page.state))}}</strong>
          <pre>{{e.text}}{{e.truncated?'…':''}}</pre>
        </article>
      </section>
      <AttentionInboxDetail v-if="deciding && candidate" :item="candidate" :actions="inbox.allowedActions(candidate)"
        :read-only="false" :busy="busy" mobile @submit="submit" @snooze="mutate(true)" @restore="mutate(false)"
        @open-session="deciding=false" @close="deciding=false" @verify="verify" />
      <footer v-show="!deciding">
        <button v-if="candidate" data-open-original @click="deciding=true">{{t('continuity.openItem')}}</button>
        <button v-else-if="canRecheck" data-recheck-original :disabled="busy" @click="load(cursor,true)">{{t('continuity.recheckOriginal')}}</button>
        <button v-if="reading && page?.next" @click="load(page.next)">{{t('continuity.nextPage')}}</button><button v-if="error" @click="load(cursor,refreshing)">{{t('continuity.retry')}}</button><button @click="emit('close',true)">{{t('continuity.latest')}}</button></footer>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import {computed,nextTick,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {organizationRequest} from '../services/sessionOrganization'
import {useLocale} from '../composables/useLocale'
import AttentionInboxDetail from './attention-inbox/AttentionInboxDetail.vue'
import type {Decision} from '../composables/useWorkProgress'
import {useAttentionInbox} from '../composables/useAttentionInbox'
import type {AttentionActionID,AttentionInboxKind} from '../types/attentionInbox'
const props=defineProps<{session:string,query:string,host?:string,fromProgress?:boolean,
  original?:Decision,liveTurn?:string,fence?:(turn?:string)=>string,writable?:boolean,reading?:boolean,offset?:number}>()
const emit=defineEmits<{close:[latest:boolean],changed:[],read:[keys:string[]],position:[anchor:{key:string,offset:number}]}>()
const {t,locale}=useLocale()
const dialog=ref<HTMLDialogElement>(),panel=ref<HTMLElement>(),error=ref('')
type Page={target:string,session_id:string,daemon_id:string,state:string,revision?:string,next?:string,
  coverage:string,events:{id:string,type:string,at:string,text:string,truncated:boolean,request_id?:string,
    turn_id?:string,key?:string,native_event_id?:string}[]}
const page=ref<Page>()
const deciding=ref(false),busy=ref(false),verified=ref(false)
const inbox=useAttentionInbox()
const hit=computed(()=>page.value?.events.find(e=>e.id===page.value?.target))
const canRecheck=computed(()=>props.writable && hit.value?.request_id && inbox.capabilities.value.mode==='on' &&
  ['open','snoozed','submitting','result_unknown'].includes(page.value?.state||''))
const cursor=ref<string>(),refreshing=ref(false)
const target=computed(()=>{
  const e=hit.value
  if(!props.writable || !e?.request_id || !e.turn_id || !props.host || !page.value ||
    !['question_request','approval_request'].includes(e.type) || !['open','snoozed'].includes(page.value.state))return
  const eventKey=e.native_event_id||e.key
  if(!eventKey)return
  return {host:props.host,turn:e.turn_id,eventKey,sessionId:props.session,requestId:e.request_id,
    kind:e.type.slice(0,-8) as AttentionInboxKind}
})
const guard=computed(()=>props.fence?.(hit.value?.turn_id))
function currentCandidate(){
  const q=target.value,o=props.original
  if(!q||!verified.value||inbox.capabilities.value.mode!=='on')return
  const state=inbox.decision(q),item=state.item
  // Opening the card binds its revision. A later, explicitly refreshed
  // source may advance it only if /around and /lookup agree. Keep the
  // original item, event, session, host and turn fences in either case.
  const revision=page.value?.revision
  if(!refreshing.value && o && revision && revision!==o.revision)return
  if(!item || (state.phase!=='actions' && item.state!=='snoozed') ||
     item.daemon.id!==q.host || item.session.id!==q.sessionId || item.request_id!==q.requestId ||
     item.kind!==q.kind || item.request_turn_id!==q.turn || item.source_event_key!==q.eventKey ||
     item.source_event_id!==page.value?.target || String(item.revision)!==(revision||o?.revision))return
  if(guard.value==='stop' || guard.value==='verify' &&
    (!item.request_verified || !props.liveTurn || item.verified_for_turn!==props.liveTurn))return
  if(o && (item.item_id!==o.item_id || o.kind!==q.kind || q.turn!==o.turn_id || q.eventKey!==o.key ||
     o.request_id!==q.requestId || item.source_event_id!==o.id))return
  return item
}
const candidate=computed(currentCandidate)
watch(candidate,item=>{if(!item)deciding.value=false})
async function verify(){
  const q=target.value
  verified.value=false
  if(!q)return
  await inbox.verify(q)
  if(target.value===q)verified.value=true
}
watch([target,guard,()=>props.liveTurn],verify,{flush:'sync'})
async function execute(fn:(id:string)=>Promise<boolean>){
  const item=candidate.value
  if(!item || busy.value || inbox.itemById(item.item_id)?.revision!==item.revision)return
  busy.value=true
  const q=target.value
  const token=version
  let changed=false
  try{
    if(!q)return
    await inbox.verify(q)
    // Read the route and eligibility again, including expiration checks
    // that need not invalidate Vue's cached display computation.
    const fresh=currentCandidate()
    if(token!==version || target.value!==q || !fresh || fresh.item_id!==item.item_id ||
       fresh.revision!==item.revision || inbox.itemById(item.item_id)?.revision!==item.revision)return
    changed=await fn(item.item_id)
  }finally{
    busy.value=false
    if(token===version){
      verified.value=false;deciding.value=false;emit('changed')
      // A successful mutation is followed by a read only. On failure let
      // the user check again; never retry an approval or an answer.
      if(changed)void load(cursor.value,true)
    }
  }
}
function submit(action:AttentionActionID,answers?:string[][]){
  void execute(id=>inbox.submit(id,action,answers))
}
function mutate(later:boolean){
  void execute(id=>later?inbox.snooze(id,new Date(Date.now()+1800000)):inbox.restore(id))
}
// Only a trusted scroll in a dedicated reading window can offer a prefix.
// Looking up evidence, opening a request and programmatic jumps never do.
let until=0
const visibleEnd=new Map<string,number>()
function gesture(e:Event){
  if(!e.isTrusted||!props.reading)return
  until=Date.now()+500
  sample()
}
function sample(){
  const p=panel.value
  if(!props.reading||!p||Date.now()>until||document.hidden)return
  const {top,bottom}=p.getBoundingClientRect()
  const keys:string[]=[]
  let positioned=false
  for(const row of p.querySelectorAll<HTMLElement>('article[data-key]')){
    const k=row.dataset.key,r=row.getBoundingClientRect()
    if(!k||r.top>=bottom||r.bottom<=top)continue
    if(!positioned){
      emit('position',{key:k,offset:r.top-top})
      positioned=true
    }
    if(top-r.top>(visibleEnd.get(k)||0)+2)continue
    visibleEnd.set(k,Math.max(visibleEnd.get(k)||0,bottom-r.top))
    if(r.bottom<=bottom+1)keys.push(k)
  }
  if(keys.length)emit('read',keys)
}
let version=0
async function load(next?:string,refresh=false){
  const token=++version
  cursor.value=next;refreshing.value=refresh
  until=0;visibleEnd.clear()
  page.value=undefined;error.value=''
  const q=new URLSearchParams(props.query)
  if(next){q.delete('native_event_id');q.set('event_id',next)}
  if(props.host && !q.has('daemon_id'))q.set('daemon_id',props.host)
  try{
    const value=await organizationRequest<Page>('/api/sessions/'+encodeURIComponent(props.session)+'/around?'+q)
    if(token!==version)return
    if(!value || value.session_id!==props.session || props.host && value.daemon_id!==props.host){error.value='continuity.missing';return}
    page.value=value
    await nextTick()
    const p=panel.value,hit=p?.querySelector<HTMLElement>('.hit')
    if(p && hit && props.reading)p.scrollTop+=hit.getBoundingClientRect().top-p.getBoundingClientRect().top-(next?0:props.offset??0)
    else hit?.scrollIntoView({block:'center'})
  }catch(e:any){if(token===version)error.value=[403,404,410].includes(e.status)?'continuity.missing':'continuity.failed'}
}
onMounted(()=>{dialog.value?.showModal();void load()})
watch(()=>props.host,(host,old)=>{
  if(!old && host && (!page.value||page.value.daemon_id===host))return
  void load()
})
onBeforeUnmount(()=>{version++;dialog.value?.close()})
</script>
<style scoped>
.origin-view :deep(.attention-detail){max-height:72dvh;overflow:auto}
footer{flex-wrap:wrap}
.origin-view{width:min(620px,96vw);max-height:88dvh;border:1px solid #9995;border-radius:16px;padding:0;background:var(--bg,#fff);color:var(--text,#243247)}
.origin-view::backdrop{background:#10182770}
header,footer{display:flex;justify-content:space-between;align-items:center;padding:10px;gap:8px}
section{overflow:auto;max-height:60dvh;padding:0 10px;overscroll-behavior:contain}
button{padding:9px;border:0;border-radius:8px;background:#3583fb18;color:#3079df;cursor:pointer}
article{border-bottom:1px solid #9993;padding:12px;overflow-wrap:anywhere}article.hit{background:#4288ff17;border-inline-start:3px solid #4288ff}
pre{white-space:pre-wrap;font:inherit;margin:6px 0}small{opacity:.7}
</style>

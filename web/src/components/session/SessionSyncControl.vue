<template>
  <button v-if="concurrentSessions" type="button" class="sync-control" :class="{ inline: !origin }" aria-haspopup="dialog"
    :aria-label="limit==null?t('sync.title'):t('sync.usage',{used,limit})" :title="limit==null?t('sync.title'):t('sync.usage',{used,limit})" @click="open">
    <svg v-if="!origin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10a9 9 0 0 1 15.4-4.4L21 9M21 3v6h-6M21 14a9 9 0 0 1-15.4 4.4L3 15m0 6v-6h6"/></svg>
    <template v-if="!origin">{{ t((concurrentSessions?.syncing ?? concurrentSessions?.used) ? 'sync.active':'sync.idle') }} <strong>{{ used }}/{{ limit ?? t("quota.unlimited") }}</strong></template>
    <template v-else>{{ t('sync.manage') }} ›</template>
  </button>
  <Teleport to="body">
    <dialog ref="dialog" class="sync-panel" :class="{ confirm: target }" :aria-label="t(target?'sync.ask':'sync.title')"
      @cancel.prevent="back" @click.self="back" @keydown.stop @close="clearRequest();stopClock()">
      <section v-if="target">
        <h2>{{ t('sync.ask') }}</h2>
        <div class="subject"><strong>{{ name(target) }}</strong><small>{{ meta(target) }}</small></div>
        <p>{{ t('sync.body') }}</p><strong>{{ t('sync.warning') }}</strong>
        <p v-if="failed" class="danger" role="alert">{{ t('sync.failed') }}</p>
        <footer>
          <button type="button" :disabled="busy" @click="back">{{ t('common.cancel') }}</button>
          <button type="button" class="destructive" :disabled="busy" @click="stop">{{ t(busy?'sync.waiting':failed?'sync.retry':'sync.stop') }}</button>
        </footer>
      </section>
      <section v-else>
        <header><h2>{{ t('sync.title') }}</h2><button type="button" :aria-label="t('sync.close')" @click="back">×</button></header>
        <div class="spread"><span>{{ limit==null?t('quota.current'):quotaStatus?.plan==='pro'?'Pro':t('quota.free') }} · {{ t('quota.shared') }}</span><strong>{{ used }} / {{ limit ?? t("quota.unlimited") }}</strong></div>
        <p v-if="limit!=null && used>limit" class="quota-hint">{{ t('quota.lower') }}</p>
        <p v-else-if="waiting" class="quota-hint">{{ t('quota.auto') }}</p>
        <div v-if="limit!=null" class="capacity" aria-hidden="true"><span v-for="i in Math.min(limit || 0,50)" :key="i" :class="{filled:i<=used, pending:i<=used && (items[i-1]?.kind==='reserved' || items[i-1]?.online===false)}" /></div>
        <div v-if="released" class="result spread" role="status">{{ t('sync.success') }}<button @click="view(released)">{{ t('sync.history') }}</button></div>
        <div v-if="failed" role="alert">{{ t('sync.unavailable') }} <button @click="load">{{ t('sync.retry') }}</button></div>
        <p v-else-if="busy" role="status">{{ t('common.loading') }}</p>
        <template v-else>
          <article v-for="(item,index) in items" :key="item.session_id || index">
            <div class="spread"><strong>{{ name(item) }}</strong><span class="state">{{ status(item) }}</span></div>
            <small v-if="item.session_id">{{ meta(item) }} · {{ t('sync.'+item.kind) }}</small>
            <p v-if="hint(item)">{{ hint(item) }}</p>
            <div v-if="item.kind==='team' && item.team_target" class="actions spread">
              <button @click="viewTeam(item.team_target)">{{ t('quota.chat') }} ›</button>
              <span>{{ releaseText(item) }}</span>
            </div>
            <div v-if="item.session_id && item.kind!=='team'" class="actions spread">
              <button @click="view(item)">{{ t('sync.view') }} ›</button>
              <button v-if="item.can_stop && item.online && (item.kind==='terminal'||item.kind==='desktop')" class="danger" @click="target=item">{{ t('sync.stop') }}</button>
            </div>
          </article>
          <div v-if="!items.length" class="empty"><strong>{{ t('sync.empty') }}</strong><p>{{ t('sync.emptyBody') }}</p></div>
          <p>{{ t(!released && items.some(i=>i.can_stop)?'sync.notice':'sync.private') }}</p>
          <footer v-if="!team && (origin || limit==null || used<limit)">
            <button class="primary" @click="finish">{{ t(origin==='form'?'sync.back':origin==='resume'?'sync.draft':'sync.new') }}</button>
          </footer>
        </template>
      </section>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import { ref, computed, onBeforeUnmount, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useWebSocket } from '../../composables/useWebSocket'
import { useLocale } from '../../composables/useLocale'
import { useQuota } from '../../composables/useQuota'
import { createClientId } from '../../utils/clientId'
import { agentDisplayName } from '../../utils/agentDisplay'

interface TeamTarget {team_id:string; team_session_id:string}
interface Item {
  team_target?:TeamTarget;release_at?:string;releasing?:boolean
  session_id:string; daemon_id:string; title:string; status:string; host:string; agent_type:string
  kind:'terminal'|'desktop'|'team'|'remote'|'reserved'; online:boolean; can_stop:boolean
}
const props=defineProps<{origin?:'form'|'resume';waiting?:boolean;team?:boolean}>()
const emit=defineEmits<{new:[]}>()
const { concurrentSessions,quotaStatus }=useQuota()
const {send,onEvent}=useWebSocket()
const {t}=useLocale()
const router=useRouter()
const limit=computed(()=>concurrentSessions.value?.limit)
const used=computed(()=>(concurrentSessions.value?.used||0)+(concurrentSessions.value?.reserved||0))
const dialog=ref<HTMLDialogElement>()
const items=ref<Item[]>([])
const target=ref<Item>()
const released=ref<Item>()
const busy=ref(false)
const failed=ref(false)
const name=(s:Item)=>s.kind==='reserved'?t('sync.reserved'):s.title||s.session_id.slice(0,8)
const meta=(s:Item)=>[s.host||s.daemon_id,agentDisplayName(s.agent_type)].filter(Boolean).join(' · ')
const status=(s:Item)=>t(s.kind==='reserved'?'sync.hold':!s.online?'sync.offline':s.status==='idle'?'sync.resting':s.status.startsWith('waiting')?'sync.pending':'sync.running')
function hint(s:Item) {
  if(s.kind==='reserved')return t('sync.holdHint')
  if(s.kind==='team')return t('sync.teamHint')
  if(!s.online)return t('sync.offlineHint')
  if(s.kind==='remote')return t('sync.remoteHint')
  return s.can_stop?'':t('sync.upgrade')
}
let dispose:(()=>void)|undefined
let timer:ReturnType<typeof setTimeout>|undefined
function clearRequest(){
  clearTimeout(timer)
  dispose?.()
  dispose=undefined
  busy.value=false
}
onBeforeUnmount(clearRequest)
function request(type:string,id:string|undefined,done:(reply:any)=>void) {
  clearRequest()
  const request_id=createClientId()
  busy.value=true
  failed.value=false
  function fail(){clearRequest();failed.value=true}
  dispose=onEvent(type+'_result',(msg:any)=>{
    if(msg.request_id!==request_id)return
    if(!msg.ok || (id && msg.session_id!==id))return fail()
    clearRequest()
    done(msg)
  })
  timer=setTimeout(fail,12000)
  if(!send({type,session_id:id,request_id})) fail()
}
const clock=ref(Date.now())
let ticker:ReturnType<typeof setInterval>|undefined
function stopClock(){clearInterval(ticker)}
onBeforeUnmount(stopClock)
function releaseText(item:Item){
  if(!item.release_at)return t('quota.managed')
  const seconds=Math.ceil((Date.parse(item.release_at)-clock.value)/1000)
  return item.releasing||seconds<=0?t('quota.quota_confirm'):t('quota.release',{seconds})
}
function viewTeam(target:TeamTarget){
  const route={name:'team-session',params:{teamId:target.team_id,id:target.team_session_id}}
  if(props.origin)window.open(router.resolve(route).href,'_blank','noopener')
  else {dialog.value?.close();void router.push(route)}
}
defineExpose({open})
function open(){
  stopClock()
  clock.value=Date.now()
  ticker=setInterval(()=>{clock.value=Date.now()},1000)
  target.value=released.value=undefined
  items.value=[]
  dialog.value?.showModal()
  load()
}
function load(){
  request('session_sync_list',undefined,msg=>{items.value=msg.items})
}
// A host may disconnect or a reservation may settle with the same total.
// Replace an in-flight list request so its older reply cannot win.
watch([used, () => concurrentSessions.value?.reserved, () => concurrentSessions.value?.syncing], () => {
  if (dialog.value?.open && !target.value) load()
})
function back(){
  if(target.value){
    if(!busy.value){target.value=undefined;load()}
  }else dialog.value?.close()
}
function stop(){
  const item=target.value
  if(!item?.can_stop || busy.value)return
  request('session_sync_stop',item.session_id,()=>{
    released.value=item
    target.value=undefined
    load()
  })
}
function view(item:Item){
  const location = {path:'/session/'+encodeURIComponent(item.session_id),query:{
    host:item.daemon_id, syncEnd:item.kind==='remote' && item.online ? '1' : undefined,
  }}
  // Keep the form and its draft mounted while inspecting another session.
  if (props.origin) {
    window.open(router.resolve(location).href, '_blank', 'noopener')
    return
  }
  dialog.value?.close()
  void router.push(location)
}
function finish(){dialog.value?.close();if(!props.origin)emit('new')}
</script>

<style scoped>
.quota-hint{padding:10px 12px;background:color-mix(in srgb,var(--warning,#b77509) 9%,transparent);border-radius:8px}
.actions span{font-size:12px;color:var(--fg-secondary)}
.sync-control{display:inline-flex;align-items:center;gap:4px;flex:none;white-space:nowrap;color:var(--accent);background:none;border:0;padding:0;cursor:pointer;font:inherit;font-weight:500}
.sync-control.inline{position:relative;font-size:12px;line-height:1.3;height:26px;padding-left:10px;margin-left:auto}
.inline::before{content:'';position:absolute;left:0;height:13px;width:1px;background:var(--border)}
.sync-control strong{font-variant-numeric:tabular-nums}
.sync-panel{position:fixed;inset:0;margin:auto;border:1px solid var(--border);padding:0;width:min(500px,100% - 28px);max-height:calc(100dvh - 48px);border-radius:20px;color:var(--fg);background:var(--surface,var(--bg));box-shadow:0 12px 44px #13182028;font-size:14px;line-height:1.5;overscroll-behavior:contain}
.sync-panel::backdrop{background:#11192875}
.sync-panel.confirm{width:min(420px,100% - 36px)}
.sync-panel section{padding:20px 22px}
.sync-panel header,.sync-panel .spread,.sync-panel footer,.capacity{display:flex;align-items:center;justify-content:space-between;gap:10px}
.sync-panel h2{font-size:18px;margin:0}
.sync-panel header{margin-bottom:18px}
.sync-panel button{border:0;background:none;color:var(--accent);font:inherit;cursor:pointer;white-space:nowrap;padding:0;min-height:36px}
.sync-panel header button{font-size:22px;width:32px;color:var(--fg-secondary)}
.sync-panel .danger{color:var(--error)}
.capacity{gap:5px;margin:8px 0 18px}
.capacity span{height:4px;border-radius:6px;background:var(--border);flex:1}
.capacity .filled{background:var(--accent)}
.capacity .pending{background:var(--warning)}
.sync-panel article,.subject,.result{border:1px solid var(--border);border-radius:12px;padding:14px 15px;margin:12px 0;overflow-wrap:anywhere}
.sync-panel .result{background:var(--success-bg);color:var(--success)}
.sync-panel article:has(.actions){padding-bottom:5px}
.sync-panel small,.sync-panel p{display:block;font-size:13px;color:var(--fg-secondary);margin:6px 0}
.sync-panel p{margin-top:12px}
.sync-panel .state{flex:none;font-size:12px;color:var(--fg-secondary)}
.sync-panel .actions{border-top:1px solid var(--border);margin-top:12px}
.sync-panel footer{margin-top:18px}
.sync-panel footer button{flex:1;font-weight:600;border:1px solid var(--border);min-height:42px;border-radius:9px}
.sync-panel footer .primary{color:#fff;background:#1a7f37}
.sync-panel footer .destructive{background:#c83138;color:white}
.sync-panel .empty{padding:20px 0;text-align:center}
@media(max-width:760px){
  .sync-control.inline{font-size:13px;height:28px;margin-left:0}
  .sync-control.inline::after{content:'';position:absolute;inset:-8px 0}
  .sync-panel:not(.confirm){margin:auto 0 0;width:100%;max-width:100%;border-radius:22px 22px 0 0;max-height:calc(100dvh - 16px);padding-bottom:env(safe-area-inset-bottom)}
  .sync-panel:not(.confirm)::before{content:'';display:block;margin:12px auto 0;width:34px;height:4px;border-radius:3px;background:var(--border)}
  .sync-panel section{padding:14px 18px 20px}
  .sync-panel .actions button{min-height:44px}
}
@media(max-width:359px){.sync-control.inline svg{display:none}}
</style>

<script setup lang="ts">
import { inject, computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { pilotKey } from '../composables/usePilot'
import SessionHandoffReview from './SessionHandoffReview.vue'
import SessionHandoffFiles from './SessionHandoffFiles.vue'
import { draftChanges, type DraftChange } from '../services/handoffDraft'
import { reviewContent } from '../services/handoffFiles'
import type { FilePreview } from '../types/sessionHandoff'
import { useLocale } from '../composables/useLocale'
import { copy, type Action, type Catalog, type HandoffClient, type Mode, type Origin, type RecordView, type Section } from '../services/sessionHandoff'

const props = defineProps<{client:HandoffClient, origin:Origin}>()
type CheckCode=DraftChange|'target'|'generation'|'denied'|'unavailable'|'recovered'|'closed'
const emit = defineEmits<{close:[];diagnostic:[codes:CheckCode[]]}>()
const reasons=ref<CheckCode[]>([])
function diagnose(...codes:CheckCode[]){
  reasons.value=codes
  emit('diagnostic',[...codes])
}
function dismiss(){
  active=false
  clearDraft(false)
  data.value=undefined
  diagnose('closed')
  emit('close')
}
const { locale } = useLocale()
const c = computed(()=>copy[locale.value])
const pilot=inject(pilotKey,null)
const feedback=ref('')
const dialog = ref<HTMLDialogElement>()
const data = ref<Catalog>()
const busy = ref(false)
const error = ref('')
// Keep the operation identity across a lost response, never its preview in storage.
const unresolved=ref<Pick<Action,'operation'|'request_id'> & {claimedSource?:RecordView['source']}>()
const rejectedId=ref('')
const checking=ref(false)
const preview = ref(false)
const body = ref('')
// Only retain the edited value, never a backup of the original message.
const draftKey=ref<string>()
let draftEvents:Partial<Record<Section,string>>={}
const resetRequired=ref(false)
const reviewAgain=ref(false)
const textConfirmed=ref(false)
const verifying=ref(false)
const offline=ref(false)
let verification=0
const manualRevision=ref(0)
const mode = ref<Mode>('execute')
const selected = reactive<Partial<Record<Section,string>>>({})
const manual = reactive<Partial<Record<Section,string>>>({})
const sections: Section[] = ['goal','decisions','done','attempts','open','resources','next']
const destination = ref('')
const safe = ref(false)
const cross = ref(false)
const scope = props.client.scope
let active = true
const valid = () => active && props.client.scope===scope && props.client.available(props.origin)
const choices = computed(()=>[
  ...(data.value?.targets || []).map(t=>({key:'s'+t.row,label:t.title+' · '+t.session_id,value:t})),
  ...(data.value?.create || []).map(g=>({key:'g'+g.id,label:c.value.create,value:g}))
].filter(x=>x.value.modes.includes(mode.value)).sort((a,b)=>
  Number(a.value.daemon_id!==props.origin.daemon_id)-Number(b.value.daemon_id!==props.origin.daemon_id)))
const target = computed(()=>choices.value.find(x=>x.key===destination.value)?.value)
const remote = computed(()=>target.value && target.value.daemon_id!==props.origin.daemon_id)
const history = computed(()=>data.value?.history || [])
const pending = computed(()=>history.value.find(r=>['waiting','result_unknown'].includes(r.phase)))
// Only this dialog's explicit creation/check can continue a creation.
// A catalog history entry never binds an independently selected target.
const continuation=ref<string>()
const materials = (key: Section)=>data.value?.materials.filter(x=>x.section===key) || []
const verifiedDone=computed(()=>materials('done').find(m=>m.reviewable===true))
async function recheckDone(){
  if(busy.value || preview.value || unresolved.value || pending.value)return
  await run()
  // Never turn a manually entered note into a verified event on refresh.
  if(valid() && verifiedDone.value && selected.done==='manual' && !manual.done)
    selected.done=verifiedDone.value.event_id
}
const picks = computed(()=>sections.filter(k=>selected[k]).map(section=>{
  const item=materials(section).find(m=>m.event_id===selected[section])
  return {section,event_id:item?.event_id,reviewable:item?.reviewable,text:item?.text ?? manual[section] ?? ''}
}))
function enter(record:RecordView){
  if (!valid() || record.phase!=='accepted' || !record.target) return
  props.client.open(record.target,record.source)
  emit('close')
}
const complete = ref(false)
const manualReview=computed(()=>mode.value==='review' && picks.value.some(p=>!p.event_id || (p.section==='done' && !p.reviewable)))
const attach=ref(false)
const packet=ref<FilePreview>()
const confirmed=ref(false)
const loadingFiles=ref(false)
const fileError=ref('')
let sample=0
const eligible=computed(()=>(!pilot || pilot.has('review')) && data.value?.file_review===true && !!props.client.reviewFiles &&
  mode.value==='review' && !manualReview.value && !remote.value && target.value?.agent==='codex' &&
  picks.value.some(p=>p.section==='done' && p.reviewable===true && p.event_id))
const size=computed(()=>body.value.length+(packet.value?.suffix.length??0))
function invalidateFiles(message=''){
  ++sample
  packet.value=undefined
  confirmed.value=false
  loadingFiles.value=false
  fileError.value=message
}
function cancelFiles(){
  attach.value=false
  invalidateFiles()
}
function expireConfirmation(){
  safe.value=false
  cross.value=false
  textConfirmed.value=false
  if(draftKey.value!==undefined)reviewAgain.value=true
  invalidateFiles(attach.value?c.value.fileReturn:'')
}
watch(body,()=>{confirmed.value=false;textConfirmed.value=false;cross.value=false},{flush:'sync'})
watch(manual,()=>{manualRevision.value++},{flush:'sync'})
watch(selected,expireConfirmation,{flush:'sync'})
watch(preview,show=>{if(!show)expireConfirmation()},{flush:'sync'})
watch(destination,()=>{
  invalidateFiles()
  textConfirmed.value=false
},{flush:'sync'})
onBeforeUnmount(cancelFiles)
async function loadFiles(){
  feedback.value=''
  invalidateFiles()
  const source=data.value?.source
  const t=target.value
  if(verifying.value || offline.value || !valid() || !source || !t || !('row' in t) || !attach.value || !eligible.value || !props.client.reviewFiles)return
  const n=sample
  loadingFiles.value=true
  try{
    const result=await props.client.reviewFiles(source)
    if(n===sample && valid() && eligible.value && target.value===t && source===data.value?.source)packet.value=result
  }catch(e){
    if(n!==sample || !valid())return
    const reason=e instanceof Error?e.message:''
    if(reason==='denied'){discardContext('denied');error.value=c.value.fileDenied;return}
    fileError.value=reason==='changed'?c.value.fileChanged:
      reason==='overflow'?c.value.fileOverflow:reason==='unavailable'?c.value.fileUnavailable:c.value.fileNetwork
  }finally{if(n===sample)loadingFiles.value=false}
}
function chooseFiles(enabled:boolean){
  if(!enabled)return cancelFiles()
  attach.value=true
  void loadFiles()
}
const remoteReview=computed(()=>remote.value && mode.value==='review' && !!target.value && 'row' in target.value)
const needsTextConfirmation=computed(()=>(remoteReview.value || reviewAgain.value) && !attach.value)
const ready = computed(()=>!verifying.value && !offline.value && valid() &&
  (!needsTextConfirmation.value || textConfirmed.value) && (!pilot || pilot.has('handoff')) && !loadingFiles.value && (!attach.value || (eligible.value && target.value &&
  ('id' in target.value || (packet.value && confirmed.value)))) && !manualReview.value && target.value && (!remote.value || cross.value) &&
  (mode.value==='review'||safe.value) && body.value.trim() && size.value<=32000)
watch(mode,()=>{destination.value=''},{flush:'sync'})
watch([destination,mode],([next],[previous])=>{
  continuation.value=undefined
  safe.value=false
  cross.value=false
  // A newly created target is selected by the matching creation receipt.
  if(previous && next!==previous && !busy.value)expireConfirmation()
},{flush:'sync'})
const selectionKey=computed(()=>JSON.stringify(sections.filter(k=>selected[k])
  .map(k=>[k,selected[k],selected[k]==='manual'?manualRevision.value:null])))
const rebuilding=computed(()=>resetRequired.value || (draftKey.value!==undefined && draftKey.value!==selectionKey.value))
function edit(){
  if(verifying.value || offline.value || !valid())return
  if(draftKey.value!==selectionKey.value){
    reviewAgain.value=rebuilding.value
    body.value=picks.value.map(m=>c.value[m.section]+'\n'+m.text).join('\n\n')
    draftKey.value=selectionKey.value
    draftEvents={...selected}
    resetRequired.value=false
  }
  preview.value=true
}
function clearDraft(warn:boolean){
  ++verification
  verifying.value=offline.value=false
  resetRequired.value=warn
  draftKey.value=undefined
  draftEvents={}
  body.value=''
  preview.value=false
  destination.value=''
  continuation.value=undefined
  for(const k of sections){delete selected[k];delete manual[k]}
  reviewAgain.value=false
  expireConfirmation()
  if(!warn)cancelFiles()
}
function ensureCatalog(next:Catalog,transition:'return'|'request'){
  const prior=data.value
  const changes=draftChanges(prior??next,next,selected,draftEvents,attach.value && draftKey.value!==undefined,transition)
  if(changes.length){
    diagnose(...changes)
    throw Error('changed')
  }
}
async function refresh(){
  const snapshot=await props.client.catalog(props.origin)
  if(!valid()) return
  if(snapshot.source.session_id!==props.origin.session_id||snapshot.source.daemon_id!==props.origin.daemon_id)
    throw Error('denied')
  ensureCatalog(snapshot,'request')
  data.value=snapshot
}
function creationLinked(r:RecordView){
  return r.phase==='created' && history.value.some(x=>x.create_request_id===r.request_id)
}
async function run(action?:Action, check?:RecordView){
  if(busy.value||verifying.value||offline.value||!valid()) return
  feedback.value=''
  busy.value=true
  reasons.value=[]
  checking.value=!!check || !!unresolved.value?.claimedSource
  error.value=''
  if(action?.operation==='deliver')invalidateFiles()
  // If a status read also fails, keep the same ID visible and block new writes.
  if(action)unresolved.value={operation:action.operation,request_id:action.request_id}
  else if(check && check===pending.value)
    unresolved.value={operation:check.operation,request_id:check.request_id,claimedSource:check.source}
  try {
    const request=action ?? check ?? unresolved.value
    try{
      if(action)await props.client.submit(action)
      else if(check)await props.client.check(check.source,check.request_id)
      else if(unresolved.value?.claimedSource)
        await props.client.check(unresolved.value.claimedSource,unresolved.value.request_id)
    }catch(e){
      if(e instanceof Error && ['denied','changed'].includes(e.message)){
        if(action)unresolved.value=undefined
        throw e
      }
      // The response can disappear after claim. Only read the catalog here.
      // A missing record never implies that it is safe to submit again.
      if(check || unresolved.value?.claimedSource)throw e
    }
    if(!valid())return
    await refresh()
    if(!valid())return
    rejectedId.value=''
    if(!request)return
    const stored=history.value.find(x=>x.request_id===request.request_id && x.operation===request.operation)
    if(!stored)throw Error('unconfirmed')
    unresolved.value=undefined
    if(stored.phase==='created' && stored.target){
      // History is newest first. A different tab may have already delivered
      // to this target independently while the create response was lost.
      if(history.value[0]!==stored || creationLinked(stored)){
        clearDraft(true)
        diagnose('cursor')
        return
      }
      const t=stored.target
      if(!data.value?.targets.some(x=>x.row===t.row && x.session_id===t.session_id &&
        x.daemon_id===t.daemon_id && x.revision===t.revision && x.modes.includes(stored.mode)))throw Error('changed')
      mode.value=stored.mode
      destination.value='s'+t.row
      continuation.value=stored.request_id
      if(attach.value)void loadFiles()
    }
    if(stored.operation==='deliver'){
      continuation.value=undefined
      if(stored.phase==='failed' && attach.value){
        invalidateFiles(c.value.fileRejected)
      }else if(stored.phase==='failed'){
        destination.value=''
        safe.value=false
        cross.value=false
        preview.value=false
        expireConfirmation()
      }
    }
    complete.value=stored.phase==='accepted'
  } catch(e){
    if(!valid()) return
    const reason=e instanceof Error ? e.message : ''
    error.value=reason==='denied'?c.value.denied:reason==='changed'?c.value.changed:c.value.result_unknown
    if(!unresolved.value && attach.value && action?.operation==='deliver' && reason==='changed'){
      invalidateFiles(c.value.fileChanged)
      error.value=''
      return
    }
    if(unresolved.value && reason!=='denied' && reason!=='changed'){
      expireConfirmation()
      return
    }
    if(action && !unresolved.value && (reason==='denied'||reason==='changed')){
      rejectedId.value=action.request_id
      error.value=c.value.submitRejected
    }else if(!reasons.value.length)diagnose(reason==='denied'?'denied':reason==='changed'?'unverifiable':'unavailable')
    clearDraft(true)
    data.value=undefined
  } finally { busy.value=false;checking.value=false }
}
// A visible preview may outlive its source projection or another tab's write.
// Check the existing remote recipient before assigning a submission ID.
// The server still owns authorization and the atomic cursor claim.
async function checkPreview(t:RecordView['source']){
  const ticket=++verification
  verifying.value=true
  reasons.value=[]
  try{
    const fresh=await props.client.catalog(props.origin)
    if(ticket!==verification || !valid())return false
    ensureCatalog(fresh,'return')
    const current=fresh.targets.find(x=>x.row===t.row && x.session_id===t.session_id && x.daemon_id===t.daemon_id)
    if(!current || current.revision!==t.revision || !current.modes.includes('review')){
      diagnose('target')
      throw Error('changed')
    }
    data.value=fresh
    return true
  }catch(e){
    if(ticket!==verification || !valid())return false
    const why=e instanceof Error?e.message:''
    if(why==='changed' || why==='denied'){
      if(!reasons.value.length)diagnose(why==='denied'?'denied':'unverifiable')
      clearDraft(true)
      data.value=undefined
      error.value=c.value.notSubmitted
    }else{
      destination.value=''
      expireConfirmation()
      diagnose('unavailable')
      offline.value=true
    }
    return false
  }finally{
    if(ticket===verification)verifying.value=false
  }
}
async function submit(){
  const t=target.value
  if(!valid()||busy.value||draftKey.value!==selectionKey.value||unresolved.value||!data.value||!t||!ready.value||pending.value||complete.value||!preview.value) return
  if(remoteReview.value && 'row' in t){
    if(!await checkPreview(t) || !ready.value || pending.value || !data.value || document.hidden)return
  }
  const base={cursor:data.value.cursor,source:data.value.source,mode:mode.value,cross_host:cross.value,request_id:crypto.randomUUID()}
  if('row' in t){
    const {row,revision,daemon_id,session_id}=t
    let content=body.value
    let file
    if(attach.value){
      if(!eligible.value || !packet.value || !confirmed.value)return
      try{content=reviewContent(body.value,packet.value)}
      catch{invalidateFiles(c.value.fileChanged);return}
      file={version:packet.value.snapshot.version}
    }
    void run({...base,...(file?{file_review:file}:{}),operation:'deliver',confirmed:true,target:{row,revision,daemon_id,session_id},
      selected:picks.value.map(({section,event_id})=>({section,event_id})),content,
      stopped_or_isolated:safe.value,create_request_id:continuation.value})
  } else void run({...base,operation:'create',grant:t.id})
}
// A returning tab must not send until the latest check has finished.
// A transport failure locks the draft in memory. An identity mismatch destroys it.
function lockDraft(){
  ++verification
  feedback.value=''
  expireConfirmation()
  destination.value=''
  verifying.value=true
}
function discardContext(...codes:CheckCode[]){
  if(codes.length)diagnose(...codes)
  clearDraft(true)
  data.value=undefined
  error.value=c.value.draftReset
}
watch([()=>props.client.scope,()=>props.origin.session_id,()=>props.origin.daemon_id,
  ()=>props.client.available(props.origin)],([next,id,host],[,oldId,oldHost])=>{
  active=false
  discardContext(id!==oldId || host!==oldHost?'source':next!==scope?'generation':'denied')
  emit('close')
},{flush:'sync'})
async function revalidate(){
  const old=data.value
  if(!old || busy.value || unresolved.value || pending.value)return
  if(!valid())return discardContext(props.client.scope!==scope?'generation':'denied')
  reasons.value=[]
  lockDraft()
  const ticket=verification
  offline.value=false
  try{
    const fresh=await props.client.catalog(props.origin)
    if(ticket!==verification || !active)return
    if(!valid())return discardContext(props.client.scope!==scope?'generation':'denied')
    ensureCatalog(fresh,'return')
    data.value=fresh
    if(draftKey.value!==undefined)diagnose('recovered')
  }catch(e){
    if(ticket!==verification || !active)return
    if(!valid())return discardContext(props.client.scope!==scope?'generation':'denied')
    if(e instanceof Error && e.message==='denied')return discardContext('denied')
    if(e instanceof Error && e.message==='changed'){
      if(!reasons.value.length)diagnose('unverifiable')
      return discardContext()
    }
    diagnose('unavailable')
    offline.value=true
  }finally{if(ticket===verification)verifying.value=false}
}
function onVisibility(){
  if(!document.hidden)void revalidate()
  else if(data.value && !busy.value && !unresolved.value && !pending.value)lockDraft()
}
onBeforeUnmount(()=>document.removeEventListener('visibilitychange',onVisibility))
onMounted(()=>{document.addEventListener('visibilitychange',onVisibility);dialog.value?.showModal(); window.addEventListener('focus',revalidate); void run()})
onBeforeUnmount(()=>window.removeEventListener('focus',revalidate))
onBeforeUnmount(()=>{active=false; dialog.value?.close()})
</script>
<template>
  <Teleport to="body">
    <dialog ref="dialog" :data-handoff-check="reasons.join(' ')" :aria-label="c.title" @cancel.prevent="dismiss" @click.stop>
      <header><strong>{{ c.title }}</strong><button type="button" @click="dismiss">{{ c.close }}</button></header>
      <main>
        <small>{{ c.source }} · {{ origin.daemon_id }} / {{ origin.session_id }}</small>
        <p v-if="reasons.length && !offline" role="status">{{ reasons.map(code=>c.diagnostics[code]).join(' ') }}</p>
        <small v-if="rejectedId">{{ rejectedId }}</small>
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="busy" role="status">{{ checking || !unresolved ? c.loading : unresolved.operation==='create' ? c.creating : c.sending }}</p>
        <template v-if="unresolved && !busy">
          <small>{{ c[unresolved.operation] }} · {{ unresolved.request_id }}</small>
          <p>{{ unresolved.operation==='create' ? c.awaitCreate : c.awaitDelivery }}</p>
          <button @click="run()">{{ c.check }}</button>
        </template>
        <button v-else-if="!busy && !data && error" @click="run()">{{ c.refresh }}</button>
        <p v-if="verifying" role="status">{{ c.loading }}</p>
        <template v-else-if="offline">
          <p role="alert">{{ c.draftOffline }}</p>
          <button @click="revalidate">{{ c.retryDraft }}</button>
        </template>
        <template v-else-if="data && !unresolved">
          <section v-if="history.length" aria-live="polite">
            <b>{{ c.history }}</b>
            <article v-for="r in history" :key="r.request_id">
              {{ c[r.operation] }} · <strong>{{ creationLinked(r) ? c.createdLinked : c[r.phase] }}</strong>
              <span v-if="r.reason"> · {{ c[r.reason] }}</span>
              <small>{{ r.request_id }} · {{ r.target?.daemon_id }} / {{ r.target?.session_id }} {{ r.evidence }}</small>
              <small v-if="r===pending">{{ r.operation==='create' ? c.awaitCreate : c.awaitDelivery }}</small>
              <small v-if="r.create_request_id">{{ c.create }} · {{ r.create_request_id }}</small>
              <small v-if="r.phase==='failed' && r.operation==='deliver'">{{ c.noDelivery }}</small>
              <button v-if="r===pending || r.phase==='failed'" :disabled="busy" @click="run(undefined,r)">{{ c.check }}</button>
              <button v-if="r.phase==='accepted' && r.target" class="primary" :disabled="busy" @click="enter(r)">{{ c.enter }}</button>
              <template v-if="r.phase==='accepted' && r.operation==='deliver' && r.mode==='review' && r.target && pilot?.has('review')">
                <button type="button" :aria-expanded="feedback===r.request_id" @click="feedback=feedback===r.request_id?'':r.request_id">
                  {{ feedback===r.request_id ? c.hideNote : c.viewNote }}
                </button>
                <SessionHandoffReview v-if="feedback===r.request_id" :entry="r" :scope="scope" :locale="locale==='zh'?'zh':'en'" @close="emit('close')" />
              </template>
            </article>
          </section>
          <small v-if="pilot && !pilot.has('handoff')">{{ c.historyOnly }}</small>
          <button v-else-if="complete"  @click="complete=false;clearDraft(false)">{{ c.again }}</button>
          <fieldset v-else-if="!pending && !unresolved" :disabled="busy">
            <template v-if="!preview">
              <template v-for="k in sections" :key="k">
                <label>
                  <span><input type="checkbox" :checked="!!selected[k]" @change="selected[k]=selected[k]?'':materials(k)[0]?.event_id || 'manual'"> {{ c[k] }}</span>
                  <select v-if="selected[k] && materials(k).length" v-model="selected[k]" :aria-label="c[k]">
                    <option v-for="m in materials(k)" :key="m.event_id" :value="m.event_id">{{ m.event_id }} · {{ m.text }}</option>
                    <option value="manual">{{ c.manual }}</option>
                  </select>
                  <textarea v-if="selected[k]==='manual'" v-model="manual[k]" :placeholder="c.manual" />
                </label>
                <template v-if="k==='done' && selected.done && !verifiedDone">
                  <small role="status">{{ c.noVerifiedAnswer }}</small>
                  <button type="button" data-testid="recheck-done" @click="recheckDone">{{ c.recheckDone }}</button>
                </template>
              </template>
              <p v-if="rebuilding" role="alert">{{ c.draftReset }}</p>
              <button class="primary" :disabled="!picks.length || picks.some(x=>!x.text.trim())" @click="edit">{{ rebuilding?c.rebuild:c.preview }}</button>
            </template>
            <template v-else>
              <p v-if="reviewAgain" role="status">{{ c.draftCheck }}</p>
              <small>{{ c.closeWarning }}</small>
              <button @click="preview=false">{{ c.edit }}</button>
              <label>{{ c.preview }} <textarea v-model="body" rows="6" /></label>
              <small>{{ size }} / 32000 · {{ attach ? c.fileNote : c.note }}</small>
              <p v-if="size>32000" role="alert">{{ c.long }}</p>
              <div><label v-for="m in (['execute','review'] as const)" :key="m"><input v-model="mode" type="radio" :value="m"> {{ c[m] }}</label></div>
              <p v-if="manualReview" role="alert">{{ c.manualReview }}</p>
              <small v-if="mode==='review'">{{ c.reviewNote }}</small>
              <label>{{ c.target }}
                <select v-model="destination">
                  <option disabled value="">{{ choices.length?c.target:c.empty }}</option>
                  <option v-for="x in choices" :key="x.key" :value="x.key">{{ x.label }} · {{ x.value.agent }} · {{ x.value.daemon_id }} · {{ x.value.cwd }}</option>
                </select>
              </label>
              <small v-if="target">{{ target.agent }} · {{ target.daemon_id }} · {{ target.cwd }}</small>
              <label v-if="remote"><input v-model="cross" type="checkbox">{{ c.cross }}</label>
              <label v-if="mode==='execute'"><input v-model="safe" type="checkbox">{{ c.safe }}</label>
              <small v-if="mode==='review' && pilot?.has('host.inspect') && data.file_review!==true">{{ c.inspectOnly }}</small>
              <template v-if="eligible || attach">
                <label class="attachment"><input data-testid="attach-review-files" type="checkbox" :checked="attach"
                  @change="chooseFiles(($event.target as HTMLInputElement).checked)"> {{ c.attach }}</label>
                <small v-if="!attach">{{ c.materialOnly }}</small>
                <p v-else-if="!eligible" role="alert">{{ c.fileTarget }}</p>
                <small v-else-if="target && 'id' in target">{{ c.fileCreate }}</small>
                <template v-else-if="target && 'row' in target">
                  <p v-if="loadingFiles" role="status">{{ c.fileLoading }}</p>
                  <p v-if="fileError" role="alert">{{ fileError }} <span v-if="fileError===c.fileUnavailable">{{ c.fileOverflow }}</span></p>
                  <button v-if="!loadingFiles" data-testid="reload-review-files" @click="loadFiles">{{ c.fileReload }}</button>
                  <SessionHandoffFiles v-if="packet" :packet="packet" :zh="locale==='zh'"
                    :recipient="target.title+' · '+target.daemon_id+' / '+target.session_id" :confirmed="confirmed"
                    :disabled="size>32000 || !body.trim()" @confirm="confirmed=$event" />
                </template>
              </template>
              <label v-if="needsTextConfirmation"><input type="checkbox" data-testid="confirm-draft" v-model="textConfirmed"> {{ c.confirmDraft }}</label>
              <small v-if="target && 'id' in target">{{ c.prepare }}</small>
              <button class="primary" :disabled="!ready" @click="submit">{{ target && 'id' in target?c.create:c.deliver }}</button>
            </template>
          </fieldset>
        </template>
      </main>
    </dialog>
  </Teleport>
</template>
<style scoped>
dialog{margin:auto;box-sizing:border-box;width:min(540px,96vw);max-height:90dvh;overflow-y:auto;overscroll-behavior:contain;padding:0;border:1px solid var(--border,#d7dee7);border-radius:16px;background:var(--surface,#fff);color:var(--fg,#192437);font:14px/1.5 system-ui;overflow-wrap:anywhere}
dialog::backdrop{background:#0c173654}
header,main{grid-template-columns:minmax(0,1fr);padding:16px;display:grid;gap:12px}
header{position:sticky;z-index:1;top:0;background:inherit;border-bottom:1px solid var(--border,#dee4ee);display:flex;align-items:center;justify-content:space-between;font-size:17px}
fieldset,label,article{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0;margin:0;padding:6px 0;border:0}
fieldset>label,div>label{display:block;line-height:32px}
div{display:flex;gap:14px;flex-wrap:wrap}
small{display:block;color:var(--fg-secondary,#64748b)}
button,textarea,select{box-sizing:border-box;max-width:100%;color:inherit;font:inherit;border:1px solid var(--border,#ccd6e3);border-radius:9px;background:transparent;padding:9px 12px;min-height:42px}
textarea,select{width:100%;display:block;font-size:16px}
button{cursor:pointer}
.attachment{cursor:pointer}
button,input,select,textarea{scroll-margin-block:80px}
button:disabled{opacity:.5;cursor:default}
.primary{background:var(--accent,#245bc4);color:white;border:0}
[role=alert]{color:var(--danger,#c03131)}
@media(max-width:600px){dialog{margin:auto auto 0;width:100%;max-width:100%;border-radius:16px 16px 0 0;padding-bottom:env(safe-area-inset-bottom)}}
</style>

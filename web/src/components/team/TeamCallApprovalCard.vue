<template>
  <section class="call-card team-approval" :aria-label="t('workspace.claude_approvals')">
    <strong>{{ t('workspace.claude_approvals') }} · {{ t('workspace.approval_pending_count',{n:pending.length}) }}</strong>
    <small v-if="counts.length">{{ counts.join(' · ') }}</small>
    <div v-if="policy && policy.mode!=='off'" class="policy">
      <span>{{ t('workspace.approval_auto_progress',{n:policy.approved}) }}</span>
      <small v-if="policy.mode==='search'">{{ t('workspace.approval_budget',{n:policy.remaining ?? 0,time:expiry}) }}</small>
      <button type="button" :disabled="locked" @click="emit('policy',policy,'off')">{{ t('workspace.approval_stop') }}</button>
    </div>
    <div class="actions" v-if="ownedPending.length || policy && policy.mode!=='all'">
      <button v-if="ownedPending.length" type="button" :disabled="locked" @click="review(false)">{{ t('workspace.approval_review') }}</button>
      <button v-if="searchCount" type="button" :disabled="locked" @click="review(true)">{{ t('workspace.approval_review_search',{n:searchCount}) }}</button>
      <button v-if="policy?.mode==='off' && searchCount" type="button" :disabled="locked" @click="confirmPolicy('search')">{{ t('workspace.approval_search_grant') }}</button>
      <button v-if="policy && policy.mode!=='all'" type="button" :disabled="locked" @click="confirmPolicy('all')">{{ t('workspace.approval_all') }}</button>
    </div>
    <details v-if="exceptions.length"><summary>{{ t('workspace.approval_other',{n:exceptions.length}) }}</summary>
      <div v-for="card in exceptions" :key="key(card)">{{ label(card) }} · {{ t(teamApprovalStateKey(approvalState(card))) }}
        <span v-if="card.owner?.auto_state==='failed'"> · {{ t('workspace.approval_auto_failed') }}</span>
      </div>
    </details>
    <details v-if="approved.length" class="approval-history"><summary>{{ t('workspace.approval_history',{n:approved.length}) }}</summary>
      <div v-for="card in approved" :key="key(card)">{{ label(card) }} · {{ t(card.owner?.auto_state==='sent' || card.shared?.automatic ? 'workspace.approval_automatic' : 'workspace.approval_allowed') }}
        <RouterLink v-if="card.owner?.session?.id" :to="nativeRoute(card.owner.session.id)">{{ t('workspace.open_own_native_session') }}</RouterLink>
      </div>
    </details>
    <dialog ref="dialog" @close="mode=null" @click.self="dialog?.close()">
      <form v-if="mode==='review'" @submit.prevent="submitBatch">
        <strong>{{ t('workspace.approval_review') }}</strong>
        <div v-for="entry in reviewRows" :key="entry.id" class="review-row">
          <label><input type="checkbox" v-model="selected" :value="entry.id" :disabled="!entry.available" />
            {{ entry.current ? summary(entry.current) : '' }} <small v-if="!entry.available">{{ t('workspace.approval_changed') }}</small>
          </label>
          <details v-if="entry.current"><summary>{{ t('workspace.approval_details') }}</summary>
            <TeamPrivateApprovalCard :item="entry.current" :native-route="entry.current.session?.id ? nativeRoute(entry.current.session.id) : null" :stale="stale" :connected="connected" :busy="false" :locked="locked || !entry.available" @act="entry.current && emit('act',entry.current,$event)" />
          </details>
        </div>
        <div class="actions"><button type="button" @click="dialog?.close()">{{ t('common.cancel') }}</button>
          <button :disabled="locked || !selection.length">{{ t('workspace.approval_allow_selected',{n:selection.length}) }}</button></div>
      </form>
      <form v-else-if="mode" @submit.prevent="submitPolicy">
        <strong>{{ t(mode==='all'?'workspace.approval_all':'workspace.approval_search_grant') }}</strong>
        <p>{{ t(mode==='all'?'workspace.approval_all_confirm':'workspace.approval_search_confirm') }}</p>
        <div class="actions"><button type="button" @click="dialog?.close()">{{ t('common.cancel') }}</button>
          <button :disabled="locked">{{ t('workspace.approval_confirm') }}</button></div>
      </form>
    </dialog>
  </section>
</template>
<script setup lang="ts">
import { computed,ref } from 'vue'
import type {RouteLocationRaw} from 'vue-router'
import {useLocale} from '../../composables/useLocale'
import type {TeamApprovalPolicy,TeamPrivateInteraction} from '../../types/team'
import {approvalState,decisionReason,type ApprovalCard} from '../../utils/teamApprovalGroups'
import {teamApprovalStateKey} from '../../utils/teamApprovalState'
import TeamPrivateApprovalCard from './TeamPrivateApprovalCard.vue'
const props=defineProps<{cards:ApprovalCard[];policy?:TeamApprovalPolicy;connected:boolean;stale:boolean;busy:string;nativeRoute:(id:string)=>RouteLocationRaw}>()
const emit=defineEmits<{act:[TeamPrivateInteraction,'once'|'reject'];batch:[TeamPrivateInteraction[]];policy:[TeamApprovalPolicy,TeamApprovalPolicy['mode']]}>()
const {t}=useLocale()
const dialog=ref<HTMLDialogElement>(),mode=ref<'all'|'search'|'review'|null>(null)
const snapshot=ref<Array<Pick<TeamPrivateInteraction,'item_id'|'revision'>>>([]), selected=ref<string[]>([])
const captured=ref<TeamApprovalPolicy>()
const locked=computed(()=>!!props.busy || props.stale || !props.connected)
const pending=computed(()=>props.cards.filter(c=>approvalState(c)==='pending'))
const approved=computed(()=>props.cards.filter(c=>approvalState(c)==='allowed'))
const exceptions=computed(()=>props.cards.filter(c=>!['pending','allowed'].includes(approvalState(c)) || approvalState(c)==='pending' && c.owner?.auto_state==='failed'))
const ownedPending=computed(()=>pending.value.flatMap(c=>c.owner ? [c.owner] : []))
const actionable=computed(()=>ownedPending.value.filter(i=>i.allowed_actions.some(a=>a.id==='once')))
const itemsNow=computed(()=>new Map(ownedPending.value.map(i=>[i.item_id,i])))
const searchCount=computed(()=>actionable.value.filter(i=>i.context.tool==='WebSearch').length)
const counts=computed(()=>{
  const counts=new Map<string,number>()
  for(const item of actionable.value){const tool=item.context.tool || item.title;counts.set(tool,(counts.get(tool) ?? 0)+1)}
  return Array.from(counts,([tool,n])=>tool+' ×'+n)
})
const expiry=computed(()=>props.policy?.expires_at ? new Date(props.policy.expires_at).toLocaleTimeString(): '')
function key(card:ApprovalCard){return card.owner?.item_id ?? card.shared!.event_id}
function label(card:ApprovalCard){return card.owner ? summary(card.owner) : 'Claude Code'}
function summary(item:TeamPrivateInteraction){
  let input=item.context.input
  if(typeof input==='string' && input.trimStart().startsWith('{'))try{input=JSON.parse(input)}catch{/* plain preview */}
  const fields=(input && typeof input==='object'?input:{}) as Record<string,unknown>
  const detail=[fields.query,fields.url,item.context.command,fields.command,fields.file_path,decisionReason(item)].find(v=>typeof v==='string' && v && v!==item.context.tool)
  return [item.context.tool || item.title,detail].filter(Boolean).join(' · ')
}
const reviewRows=computed(()=>snapshot.value.map(({item_id,revision})=>{
  const current=itemsNow.value.get(item_id)
  return {id:item_id,current,available:current?.revision===revision && current.allowed_actions.some(a=>a.id==='once')}
}))
const selection=computed(()=>reviewRows.value.flatMap(row=>row.available && row.current && selected.value.includes(row.id) ? [row.current] : []))
function review(search:boolean){
  const rows=search ? actionable.value.filter(i=>i.context.tool==='WebSearch') : ownedPending.value
  snapshot.value=rows.map(({item_id,revision})=>({item_id,revision}))
  selected.value=search?snapshot.value.map(i=>i.item_id):[]
  mode.value='review'
  dialog.value?.showModal()
}
function confirmPolicy(value:'all'|'search'){captured.value=props.policy;mode.value=value;dialog.value?.showModal()}
function submitPolicy(){if(captured.value && (mode.value==='all'||mode.value==='search'))emit('policy',captured.value,mode.value);dialog.value?.close()}
function submitBatch(){emit('batch',selection.value);dialog.value?.close()}
</script>
<style scoped>
.call-card { text-align:start; }
.call-card small { color:var(--fg-secondary); }
.actions,.policy { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
button,summary { cursor:pointer; }
button { border:1px solid var(--border); border-radius:6px; padding:7px 12px; background:var(--surface); color:var(--fg); }
button:disabled { opacity:.5; }
dialog { width:min(32rem,90vw); max-height:80vh; overflow:auto; padding:20px; border:1px solid var(--border); border-radius:12px; color:var(--fg); background:var(--surface); }
dialog::backdrop { background:#0006; }
form { display:grid; gap:14px; }
.review-row { border-bottom:1px solid var(--border); padding-block:8px; overflow-wrap:anywhere; }
.review-row label,.review-row summary { display:block; padding:6px 0; }
.approval-history div { margin:6px 0; overflow-wrap:anywhere; }
@media(max-width:768px){button,summary {min-height:44px;}dialog { width:100%; max-width:100%; margin:auto 0 0; box-sizing:border-box; }}
</style>

<template>
  <section class="card share-manager" :class="{'share-session':sessionId}">
    <ShareOptions v-if="sessionId&&editing" :key="scope" :session-id="sessionId" :title="title" :changed="error==='changed'"
      :blocked="blocked" :existing="!!selected" @submit="generate" @cancel="editing=false" @reload="error=''" >
      <div class="feedback">
        <div v-if="pending" role="status">{{ t('sharing.create_unknown') }} <button class="btn" :disabled="busy" @click="recover">{{ t('sharing.reconcile') }}</button></div>
        <div v-else-if="error" role="alert">{{ t('sharing.errors.'+error) }} <button v-if="!loaded" class="btn" @click="load">{{ t('sharing.retry') }}</button></div>
      </div>
    </ShareOptions>
    <template v-else>
    <header class="card-head"><h3>{{ t(sessionId?'sharing.share':'sharing.manage') }}</h3><button class="btn small" :disabled="busy||loading" @click="load">{{ t('sharing.refresh') }}</button></header>
    <div class="card-body">
      <template v-if="!sessionId">
        <p class="share-disclosure">{{ t('sharing.disclosure') }}</p>
        <details class="share-details"><summary>{{ t('sharing.details') }}</summary><p>{{ t('sharing.scope') }}</p></details>
      </template>
      <div v-if="loading" role="status" class="share-empty">{{ t('sharing.loading') }}</div>
      <div v-if="error" role="alert" class="notice amber">{{ t(`sharing.errors.${error}`) }} <button v-if="!pending&&!editing" class="btn small" :disabled="busy||loading" @click="load">{{ t('sharing.retry') }}</button></div>
      <div v-if="pending" role="status" class="notice amber"><p>{{ t(pending.kind!=='revoke'?'sharing.create_unknown':'sharing.revoke_unknown') }}</p><button class="btn" :disabled="busy" @click="reconcile">{{ t('sharing.reconcile') }}</button></div>
      <p v-if="message" role="status" class="share-feedback">{{ t(`sharing.messages.${message}`) }}</p>
      <template v-if="loaded">
        <template v-if="sessionId">
          <section v-if="selected" class="share-selected">
            <div class="row between"><strong>{{ selected.title }}</strong><span class="badge green">{{ remaining(selected) }}</span></div>
            <p>{{ summary(selected) }}</p>
            <strong class="share-expiry">{{ formatTime(selected.expires_at) }} · {{ t('sharing.expires') }}</strong>
            <p>{{ t('sharing.no_renew') }}</p>
            <input v-if="url" readonly :value="url" :aria-label="t('sharing.link')" @focus="($event.target as HTMLInputElement).select()">
            <div class="row between"><a v-if="url" :href="url" target="_blank" rel="noopener noreferrer">{{ t('sharing.read') }}</a>
              <button class="text-btn" :disabled="blocked" @click="edit">{{ t('sharing.new') }}</button></div>
          </section>
          <div class="row between share-list-heading"><h3>{{ t('sharing.current') }} · {{ links.length }}</h3><button class="text-btn" @click="emit('manage')">{{ t('sharing.all') }} ›</button></div>
        </template>
        <p v-else class="sub">{{ t('sharing.active') }} {{ links.length }} · {{ t('sharing.generated_only') }}</p>
        <div v-if="!links.length&&!sessionId" class="share-empty">{{ t('sharing.empty') }}</div>
        <section v-for="group in groups" :key="group.rows[0]?.session_id" class="share-group">
          <header v-if="!sessionId"><h3>{{ group.title }}</h3></header>
          <div v-for="link in group.rows" :key="link.id" class="share-row">
            <div class="grow"><strong>{{ link.title }} · {{ link.id.slice(0,8) }}</strong><span v-if="sessionId&&link.id===selected?.id" class="badge blue">{{ t('sharing.selected') }}</span><p>{{ summary(link) }}</p><p>{{ formatTime(link.created_at) }} → {{ formatTime(link.expires_at) }}</p><span class="share-remaining">{{ remaining(link) }}</span></div>
            <div class="row wrap"><button v-if="sessionId" class="btn small" :disabled="blocked||link.id===selected?.id" @click="selectedId=link.id">{{ t('sharing.use') }}</button><button v-else class="btn small" :disabled="blocked" @click="copy(link)">{{ t('sharing.copy') }}</button><button class="btn small danger" :disabled="blocked" @click="confirm=link">{{ t('sharing.revoke') }}</button></div>
          </div>
        </section>
      </template>
      <dialog v-if="confirm" class="share-confirm" role="alertdialog" aria-modal="true" :aria-label="t('sharing.confirm_title')" tabindex="-1" ref="confirmPanel" @cancel.prevent="!busy && (confirm=null)">
        <h3>{{ t('sharing.confirm_title') }}</h3><p>{{ confirm.title }} · {{ summary(confirm) }} · {{ confirm.id.slice(0,8) }} · {{ formatTime(confirm.expires_at) }}</p><p>{{ t('sharing.confirm_copy') }}</p><div class="row"><button class="btn" :disabled="busy" @click="confirm=null">{{ t('sharing.cancel') }}</button><button class="btn danger" :disabled="busy" @click="revokeConfirmed">{{ t('sharing.revoke') }}</button></div>
      </dialog>
    </div>
    <div v-if="sessionId&&selected" class="copy-action"><button class="btn primary" :disabled="blocked" @click="copy(selected)">{{ t('sharing.copy') }}</button></div>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, nextTick, ref, toRef, watch } from 'vue'
import { useShareLinks } from '../../composables/useShareLinks'
import { useLocale } from '../../composables/useLocale'
import ShareOptions from './ShareOptions.vue'
import {shareLinksAPI, type ShareSettings, type ShareLink} from '../../services/shareLinks'
const props=defineProps<{sessionId?:string;title?:string}>()
const emit=defineEmits<{manage:[]}>()
const {t,locale}=useLocale()
const {scope,links,selected,selectedId,groups,loading,loaded,busy,error,message,pending,now,load,mutate,reconcile,copy}=useShareLinks(toRef(props,'sessionId'))
const confirm=ref<ShareLink|null>(null),confirmPanel=ref<HTMLDialogElement>()
const blocked=computed(()=>busy.value||loading.value||!loaded.value||!!pending.value||!!confirm.value)
const formatTime=(value:string)=>new Date(value).toLocaleString(locale.value,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const editing=ref(false),url=ref('')
function edit(){editing.value=true;message.value='';error.value=''}
watch(scope,()=>{editing.value=false;confirm.value=null;url.value=''})
watch([loaded,selected,pending,busy],()=>{
  if(!editing.value&&props.sessionId&&loaded.value&&!selected.value&&!pending.value&&!busy.value)edit()
},{immediate:true})
watch([()=>selected.value?.id,editing,scope],async ([id,editing],_,cleanup)=>{
  url.value=''
  if(!props.sessionId||!id||editing)return
  let stale=false
  cleanup(()=>{stale=true})
  try{const record=await shareLinksAPI.url(id);if(!stale&&record.status==='active')url.value=record.url||''}
  catch{if(!stale)error.value='copy'}
},{immediate:true})
const summary=(link:ShareLink)=>[t('sharing.'+(link.access||'public')),
  link.turn_count?t('sharing.count',{n:link.turn_count}):'',t('sharing.'+(link.redacted===undefined?'legacy':link.redacted?'masked':'raw'))].filter(Boolean).join(' · ')
async function generate(settings:ShareSettings){if(await mutate('configure',undefined,settings))editing.value=false}
async function recover(){if(await reconcile())editing.value=false}
function remaining(link:ShareLink){
  const minutes=Math.max(0,Math.ceil((Date.parse(link.expires_at)-now.value)/60000))
  if(minutes<60)return `${minutes} ${t('sharing.minutes')}`
  const [amount,unit]=minutes>=1440?[Math.ceil(minutes/1440),'day'] as const:[Math.ceil(minutes/60),'hour'] as const
  return new Intl.RelativeTimeFormat(locale.value).format(amount,unit)
}
let confirmOpener:HTMLElement|null=null
watch(confirm,async value=>{if(value){confirmOpener=document.activeElement as HTMLElement;await nextTick();confirmPanel.value?.showModal()}else{confirmPanel.value?.close();await nextTick();if(confirmOpener?.isConnected)confirmOpener.focus()}})
async function revokeConfirmed(){const id=confirm.value?.id;if(!id)return;await mutate('revoke',id);confirm.value=null}
</script>
<style scoped>
.share-manager .card-head h3{font-size:14px;font-weight:600}.share-manager .grow{flex:1;min-width:0}.share-manager button:disabled{opacity:.45;cursor:default}.share-manager h3,.share-manager strong{overflow-wrap:anywhere}.share-manager{color:var(--text-primary,var(--ink));overflow:hidden}.share-disclosure,.share-details{font-size:12px;color:var(--text-secondary,var(--muted));line-height:1.7}.share-details{margin:12px 0}.share-selected{border:1px solid var(--brand,var(--border));border-radius:12px;padding:18px;margin:16px 0}.share-expiry{display:block;font-size:18px;font-variant-numeric:tabular-nums;margin:12px 0}.share-selected p,.share-row p{font-size:12px;color:var(--text-secondary,var(--muted));margin:8px 0}.share-list-heading{margin:22px 0 12px}.share-group{border:1px solid var(--line,var(--border));border-radius:12px;margin:12px 0;overflow:hidden}.share-group>header{padding:14px 16px;border-bottom:1px solid var(--line,var(--border));background:var(--soft)}.share-group h3{font-size:14px}.share-row{display:flex;align-items:center;gap:14px;padding:14px 16px;border-bottom:1px solid var(--line,var(--border))}.share-row:last-child{border-bottom:0}.share-row strong{font-size:13px;margin-right:6px}.share-remaining,.share-feedback{color:var(--green);font-size:12px}.share-empty{text-align:center;padding:28px 16px}.share-confirm{margin:auto;width:min(460px,calc(100vw - 32px));max-height:85dvh;overflow:auto;color:var(--ink);background:var(--panel);border:1px solid var(--red);padding:22px;border-radius:12px}.share-confirm::backdrop{background:#101d3f65}.share-confirm p{font-size:13px;line-height:1.6}.share-session{border:0;box-shadow:none}.share-manager .notice{margin:12px 0}@media(max-width:600px){.share-row{flex-wrap:wrap}.share-row>.row{width:100%;justify-content:flex-end}.share-manager button{min-height:44px}}
.share-session .card-head h3{font-size:18px}.feedback:not(:empty){margin:0 24px 8px;color:var(--red);font-size:12px}
.share-selected input{box-sizing:border-box;width:100%;border-radius:8px;border:1px solid var(--line);height:36px;font-size:12px;padding:0 10px;color:var(--muted);background:var(--soft);margin-bottom:10px}
.share-selected a{font-size:12px;color:var(--brand)}
.copy-action{padding:16px 22px;border-top:1px solid var(--line)}.share-session .copy-action button.btn.primary{width:100%;min-height:42px;background:var(--brand);border-color:var(--brand);color:var(--on-brand,#fff)}
</style>

<template>
  <article class="recap" data-testid="session-progress" :class="{folded}" :data-through="data.through">
    <header>
      <button class="title" @click="show()"><b>{{title}}</b> <small>{{when}}</small></button>
      <button type="button" :aria-expanded="!folded" :aria-label="t(folded?'continuity.expand':'continuity.collapse')" @click="folded=!folded">{{folded?'⌄':'⌃'}}</button>
    </header>
    <template v-if="!folded">
      <section v-if="pending.length" class="brief-pending">
        <b>{{counts}}</b>
        <button v-for="p in (expanded?pending:pending.slice(0,1))" :key="p.id" :data-request="p.id" @click="open(p)">
          {{ t('continuity.'+p.kind) }} · {{p.title || p.request_id}} ›
        </button>
        <button v-if="pending.length>1" class="link" :aria-expanded="expanded" @click="expanded=!expanded">
          {{expanded?t('continuity.collapse'):t('continuity.items',{n:pending.length-1})}}
        </button>
      </section>
      <button v-for="e in preview" :key="e.id+e.kind" class="result" :data-fact="e.kind" :class="{failure:e.kind.endsWith('Failed')}" @click="e.kind==='edit'?show(true):open(e)">
        <strong>{{ label(e,true) }}</strong> <span v-if="e.text" class="clip">{{e.text}}</span>
      </button>
      <small v-if="data.history_partial ?? data.partial">{{t('continuity.partial')}}</small>
      <button v-if="data.newer" class="link" @click="emit('update')">{{t('continuity.newer')}}</button>
      <footer>
        <button @click="show()">{{t('continuity.details')}}</button>
        <button v-if="hasAnchor" @click="emit('left')">{{t('continuity.left')}}</button>
        <button v-else-if="hasUnread" @click="emit('first')">{{t('continuity.resume')}}</button>
        <button @click="emit('latest')">{{t('continuity.latest')}}</button>
      </footer>
    </template>
    <button v-else class="brief" @click="folded=false">{{counts || (preview[0]?label(preview[0]):t('continuity.partial'))}}</button>
    <Teleport to="body">
      <dialog ref="panel" class="progress-panel">
        <header><b>{{ filesOnly?t('continuity.edits'):title }}</b><button @click="panel?.close()">{{t('continuity.close')}}</button></header>
        <section>
          <p>{{when}} · {{t('continuity.synced')}} <span v-if="data.through!==frozen">{{t('continuity.updated')}}</span></p>
          <p v-if="data.history_partial ?? data.partial">{{t('continuity.partial')}}</p>
          <button v-if="data.newer" class="link" @click="emit('update')">{{t('continuity.newer')}}</button>
          <template v-if="!filesOnly">
            <b v-if="counts">{{counts}}</b>
            <button class="evidence" v-for="p in pending" :key="p.id" @click="open(p)">{{t('continuity.'+p.state)}} · {{p.title || p.request_id}} ›</button>
          </template>
          <button v-for="e in filesOnly?files:data.entries" :key="e.id+e.kind" :data-fact="e.kind" class="evidence" @click="open(e)">
            <strong :class="{failure:e.kind.endsWith('Failed')}">{{label(e)}} ›</strong>
            <small>{{new Date(e.at).toLocaleString(locale)}}</small>
            <small v-if="e.root">{{e.root}}</small>
            <span v-if="e.text">{{e.text}}</span>
            <span v-for="(step,index) in e.details" :key="index">{{ step }}</span>
            <small v-if="e.kind==='edit'">{{t(e.patch?'continuity.patch':'continuity.noPatch')}}</small>
          </button>
        </section>
      </dialog>
    </Teleport>
  </article>
</template>
<script setup lang="ts">
import {computed,ref,onBeforeUnmount} from 'vue'
import {useLocale} from '../composables/useLocale'
import type {WorkSummary,WorkEntry,Decision} from '../composables/useWorkProgress'
const props=defineProps<{data:WorkSummary,frozen:string,hasAnchor:boolean,hasUnread:boolean,live:boolean}>()
const emit=defineEmits<{open:[e:WorkEntry|Decision],left:[],first:[],latest:[],update:[]}>()
const {locale,t}=useLocale()
const folded=ref(false),expanded=ref(false),filesOnly=ref(false),panel=ref<HTMLDialogElement>()
const pending=computed(()=>props.live?props.data.pending:[])
const files=computed(()=>props.data.entries.filter(e=>e.kind==='edit'))
const title=computed(()=>t('continuity.'+(props.data.basis==='recent'?(props.data.round?'round':'records'):props.data.basis)))
const when=computed(()=>{
  const v=props.data,r=new Date(v.returned)
  const time=(d:Date)=>d.toLocaleTimeString(locale.value,{hour:'2-digit',minute:'2-digit'})
  if(!v.left||v.basis!=='away')return time(r)
  const l=new Date(v.left),n=Math.floor((+r-+l)/60000)
  return time(l)+' – '+time(r)+(n>0?' · '+t('continuity.minutes',{n}):'')
})
const counts=computed(()=>{
  const rows=pending.value
  const parts=Array.from(new Set(rows.map(p=>p.state))).map(s=>t('continuity.'+s)+' '+rows.filter(p=>p.state===s).length)
  // Older Relays cap the list at 32 without a dedicated truncation flag.
  if(rows.length && (props.data.pending_truncated ?? rows.length===32)){
    parts.unshift(t('continuity.pendingPreview',{n:rows.length}))
  }
  return parts.join(' · ')
})
const preview=computed(()=>{
  // Prior turn completions remain in details. A newer question must not look finished.
  const list=props.data.entries.filter(e=>e.kind!=='turnDone')
  if(!list.length)return pending.value.length?[]:props.data.entries.slice(0,1)
  const main=list.filter(e=>e.kind!=='edit'&&e.kind!=='reply').slice(0,2)
  const file=files.value[0],reply=list.find(e=>e.kind==='reply')
  if(file)main.push(file)
  if(reply&&main.length<4)main.push(reply)
  return main
})
function label(e:WorkEntry,brief=false){
  const {fileCount,editCount,planTotal,planCompleted}=props.data
  if(brief && e.kind==='edit' && editCount){
    const n=(key:string,count:number)=>t('continuity.'+key+(count===1?'One':'Many'),{n:count})
    return [fileCount?n('file',fileCount):'',n('change',editCount)].filter(Boolean).join(' · ')
  }
  const ratio=e.kind.startsWith('plan') && planTotal && planCompleted!==undefined ? ' · '+planCompleted+'/'+planTotal:''
  return t('continuity.'+e.kind)+(e.count?' · '+e.count:'')+ratio+(e.exit!==undefined?' · '+t('continuity.exitCode',{code:e.exit}):'')
}
function open(e:WorkEntry|Decision){emit('open',e)}
function show(only=false){filesOnly.value=only;panel.value?.showModal()}
defineExpose({show})
onBeforeUnmount(()=>panel.value?.close())
</script>
<style scoped>
.recap,.progress-panel{background:var(--surface,var(--bg,#fff));color:var(--fg);border:1px solid color-mix(in srgb,var(--accent,#3675df) 20%,var(--border,#bcc8da));border-radius:14px;box-shadow:0 2px 7px #152c4806;font-size:14px;line-height:1.5;text-align:left}
.recap{margin:8px 0 16px;padding:6px 14px;min-width:0;overflow-wrap:anywhere}
header,footer{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
button{font:inherit;color:inherit;min-height:34px;min-width:0;text-align:left;background:none;border:0;padding:4px 0;cursor:pointer;overflow-wrap:anywhere}
button:hover{opacity:.76}
header>button:last-child{padding:0 6px}
.title,footer,.link,.progress-panel header button{color:var(--accent,#3579dc)}
small,.clip{color:var(--fg-secondary,#788498);font-size:12px}
.brief-pending{padding:7px 10px 4px;background:#efad2115;border-radius:9px;margin:4px 0}
.brief-pending b,.failure{color:var(--danger,#c24633)}
.brief-pending button,.result,.evidence,.clip{display:block;width:100%}
.clip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.brief,.brief-pending b,footer button{font-size:13px}
footer{border-top:1px solid var(--border,#9994);flex-wrap:wrap;margin-top:4px}
.progress-panel{width:min(94vw,580px);max-height:84dvh;padding:0;overflow:hidden}
.progress-panel header{padding:10px 14px}
.progress-panel section{overflow:auto;max-height:65dvh;padding:0 14px;overscroll-behavior:contain}
.progress-panel::backdrop{background:#10182766}
.evidence{border-bottom:1px solid #8884;padding:10px 0}
.evidence span,.evidence small{display:block;white-space:pre-wrap;overflow-wrap:anywhere}
</style>

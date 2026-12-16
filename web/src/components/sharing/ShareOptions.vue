<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { shareLinksAPI, type Access, type ShareMatch, type ShareSettings, type ShareTurn } from '../../services/shareLinks'

const props=defineProps<{sessionId:string; title?:string; blocked:boolean; existing:boolean; changed:boolean}>()
const emit=defineEmits<{submit:[settings:ShareSettings];cancel:[];reload:[]}>()
const {t,locale}=useLocale()
const label=(key:string,params?:Record<string,number>)=>t('sharing.'+key,params)
const page=ref<'share'|'pick'|'scope_title'>('share')
const title=ref((props.title||'').slice(0,256)), access=ref<Access>('self'), ttl=ref(900)
const redact=ref(true), confirmed=ref(false)
const turns=shallowRef<ShareTurn[]>([]), selected=ref(new Set<string>()), draft=ref(new Set<string>())
const loading=ref(true), failed=ref(false), titleMatches=ref<ShareMatch[]>([]), titleError=ref(false), titlePending=ref(false)
const deferred=computed(()=>!!turns.value[0]?.deferred)
const pageSize=20
const prompts=shallowRef(new Map<string,string>()), results=shallowRef(new Set<string>())
const reviewed=shallowRef(new Map<string,ShareMatch[]>())
const scanning=ref(false), scanFailed=ref(false), scanRetry=ref(0), previewFailed=ref(false)
const reviewComplete=computed(()=>!deferred.value || chosen.value.every(t=>reviewed.value.has(t.id)))
const details=shallowRef(new Map<string,ShareTurn>())
const pending=ref(new Set<string>()), detailFailed=ref(new Set<string>())
const cursors=new Map<string,(string|undefined)[]>(), next=ref(new Map<string,string>())
const turnPage=ref(1)
const long=computed(()=>turns.value.length>pageSize)
const query=ref(''), expanded=ref(new Set<string>()), range=ref(false), start=ref(1), end=ref(1)
const scroll=ref<HTMLElement>(), search=ref<HTMLInputElement>()
const filtered=computed(()=>{
  const term=query.value.trim().toLowerCase()
  return turns.value.map((turn,index)=>({turn,n:index+1})).filter(({turn,n})=>!term||
    (/^\d+$/.test(term)?Number(term)===n:deferred.value?results.value.has(turn.id):[turn.question,turn.answer,...turn.tools].some(s=>s.toLowerCase().includes(term))))
})
const pageCount=computed(()=>Math.ceil(filtered.value.length/pageSize))
const visibleTurns=computed(()=>filtered.value.slice((turnPage.value-1)*pageSize,turnPage.value*pageSize))
const chosen=computed(()=>turns.value.filter(turn=>selected.value.has(turn.id)))
const matches=computed(()=>[
  ...titleMatches.value.map(hit=>({...hit,where:label('title')})),
  ...turns.value.flatMap((turn,i)=>selected.value.has(turn.id)?(reviewed.value.get(turn.id)??turn.matches).map(hit=>({...hit,where:label('turn',{n:i+1})})):[])
])
const validRange=computed(()=>Number.isInteger(start.value)&&Number.isInteger(end.value)&&start.value>0&&end.value>=start.value&&end.value<=turns.value.length)
const valid=computed(()=>!props.blocked&&!props.changed&&!loading.value&&!failed.value&&title.value.trim()&&chosen.value.length&&
  (redact.value?!titleError.value&&!titlePending.value:confirmed.value))
const controller=new AbortController()
async function load(){
  loading.value=true
  failed.value=false
  emit('reload')
  try {
    turns.value=await shareLinksAPI.turns(props.sessionId,controller.signal)
    prompts.value=new Map()
    reviewed.value=new Map()
    details.value=new Map()
    cursors.clear()
    next.value.clear()
    selected.value=new Set(turns.value.map(turn=>turn.id))
  }catch{failed.value=true}
  finally{loading.value=false}
}
onMounted(load)
onBeforeUnmount(()=>controller.abort())
const retry=ref(0)
watch([title,redact,retry],([text,mask],_,cleanup)=>{
  titleMatches.value=[]
  titleError.value=false
  titlePending.value=!!(mask&&text.trim())
  if(!titlePending.value)return
  let stale=false
  const timer=setTimeout(async()=>{
    try{const result=await shareLinksAPI.title(props.sessionId,text);if(!stale)titleMatches.value=result.matches}
    catch{if(!stale)titleError.value=true}
    finally{if(!stale)titlePending.value=false}
  },200)
  cleanup(()=>{stale=true;clearTimeout(timer)})
},{immediate:true})
watch([title,access,redact,selected],()=>{confirmed.value=false},{flush:'sync'})
function submit(){
  if(valid.value)emit('submit',{title:title.value.trim(),access:access.value,ttl_seconds:ttl.value,redact:redact.value,
    confirmed:confirmed.value,turns:chosen.value.map(({id,version})=>({id,version}))})
}
function pick(){
  draft.value=new Set(selected.value)
  range.value=false
  start.value=1
  end.value=turns.value.length
  expanded.value.clear()
  query.value=''
  turnPage.value=1
  page.value='pick'
}
function done(){
  if(!draft.value.size)return
  if(draft.value.size!==selected.value.size||[...draft.value].some(id=>!selected.value.has(id)))selected.value=new Set(draft.value)
  page.value='share'
}
function toggle(set:Set<string>,id:string){if(set.has(id))set.delete(id);else set.add(id)}
async function replace(from:number,to:number){
  draft.value=new Set(turns.value.slice(from-1,to).map(t=>t.id))
  query.value=''
  range.value=false
  turnPage.value=Math.ceil(from/pageSize)
  await nextTick()
  scroll.value?.querySelector(`[data-turn="${from}"]`)?.scrollIntoView({block:'start'})
}
watch(page,async()=>{await nextTick();scroll.value?.scrollTo(0,0);if(page.value==='pick')search.value?.focus({preventScroll:true})})
watch(query,()=>{turnPage.value=1},{flush:'sync'})
watch([query,turnPage],()=>{if(scroll.value)scroll.value.scrollTop=0},{flush:'post'})
watch([page,query,scanRetry],([view,text],_,cleanup)=>{
  scanning.value=false
  scanFailed.value=false
  const term=text.trim()
  if(!deferred.value)return
  const review=view==='scope_title'
  if(review?reviewComplete.value:view!=='pick'||!term||/^\d+$/.test(term))return
  const request=new AbortController()
  scanning.value=true
  results.value=new Set()
  const timer=setTimeout(async()=>{
    try{
      const hits=await shareLinksAPI.scan(props.sessionId,review?chosen.value:turns.value,review?'review':'search',request.signal,term)
      if(request.signal.aborted)return
      if(review)reviewed.value=hits
      else results.value=new Set(hits.keys())
    }catch{if(!request.signal.aborted)scanFailed.value=true}
    finally{if(!request.signal.aborted)scanning.value=false}
  },review?0:250)
  cleanup(()=>{request.abort();clearTimeout(timer)})
},{flush:'sync'})
watch([page,visibleTurns,scanRetry],async([view,list],_,cleanup)=>{
  previewFailed.value=false
  if(view!=='pick'||!deferred.value)return
  const missing=list.map(r=>r.turn).filter(t=>!prompts.value.has(t.id))
  if(!missing.length)return
  const request=new AbortController()
  cleanup(()=>request.abort())
  try{
    const data=await shareLinksAPI.turnPage(props.sessionId,missing,'preview',request.signal)
    if(!request.signal.aborted)prompts.value=new Map([...prompts.value,...data.turns.map(t=>[t.id,t.question] as const)])
  }catch{if(!request.signal.aborted)previewFailed.value=true}
})
async function detail(turn:ShareTurn,direction=0){
  const {id}=turn
  if(!turn.deferred||pending.value.has(id))return
  const history=cursors.get(id)??[undefined]
  const path=direction===1?[...history,next.value.get(id)]:direction===-1?history.slice(0,-1):history
  pending.value.add(id)
  detailFailed.value.delete(id)
  try{
    const data=await shareLinksAPI.turnPage(props.sessionId,[turn],'detail',controller.signal,path.at(-1))
    if(!turns.value.includes(turn))return
    cursors.set(id,path)
    if(data.next)next.value.set(id,data.next)
    else next.value.delete(id)
    details.value=new Map(details.value).set(id,data.turns[0])
  }catch{detailFailed.value.add(id)}
  finally{pending.value.delete(id)}
}
function expand(turn:ShareTurn){
  toggle(expanded.value,turn.id)
  if(expanded.value.has(turn.id)&&!details.value.has(turn.id))void detail(turn)
}
const modes:Access[]=['self','public']
</script>

<template>
  <section class="options" @keydown.esc="e=>{if(page!=='share'){e.preventDefault();page='share'}}">
    <h3>{{ label(page) }}</h3>
    <slot/>
    <template v-if="page==='share'">
      <div class="body fields" ref="scroll">
        <div>
          <label for="share-title">{{ label('title') }}<small>{{ label('keep_title') }}</small></label>
          <div class="editor"><input v-model="title" maxlength="256" id="share-title" type="text" autocomplete="off" :disabled="blocked">
            <svg viewBox="0 0 24 24"><path d="M4 20l4-1L21 6l-3-3L5 16z M15 6l3 3"/></svg></div>
          <small v-if="!title.trim()" role="alert">{{ label('required') }}</small>
        </div>
        <div>
          <div class="caption">{{ label('content') }}<small>{{ label('frozen') }}</small></div>
          <button v-if="failed||changed" class="outlined" @click="load">{{ label('load_failed') }} {{ label('retry') }}</button>
          <button v-else class="outlined choose" :disabled="blocked||loading||!turns.length" @click="pick">
            <svg viewBox="0 0 24 24"><path d="M3 4h13v11H8l-5 4z M19 9h2v12l-4-3h-6"/></svg>
            {{ loading?label('load_turns'):!turns.length?label('empty_turns'):chosen.length===turns.length?label('all_turns',{n:turns.length}):label('chosen',{n:chosen.length,total:turns.length}) }}
            <span aria-hidden="true">›</span>
          </button>
        </div>
        <div>
          <div class="caption">{{ label('access') }}</div>
          <div class="share-segments" role="group" :aria-label="label('access')">
            <button v-for="mode in modes" :key="mode" :aria-pressed="access===mode" :disabled="blocked" @click="access=mode">
              <svg viewBox="0 0 24 24"><path v-if="mode==='self'" d="M5 10H19V21H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3"/><template v-else><circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="4" ry="10"/><path d="M2 12h20"/></template></svg>
              {{ label(mode) }}
            </button>
          </div>
          <small>{{ label(access+'_note') }}</small>
        </div>
        <div>
          <div class="caption">{{ label('expiry') }}</div>
          <div class="share-segments" role="group" :aria-label="label('expiry')">
            <button v-for="seconds in [900,86400,604800]" :key="seconds" :disabled="blocked" :aria-pressed="ttl===seconds" @click="ttl=seconds">{{ label(String(seconds)) }}</button>
          </div>
        </div>
        <div class="privacy">
          <div class="spread"><strong><svg viewBox="0 0 24 24"><path d="M12 2l9 4v6q0 6-9 10-9-4-9-10V6z M8 12l3 3 5-6"/></svg>{{ label('redact') }}</strong>
            <button role="switch" :disabled="blocked" :aria-label="label('redact')" :aria-checked="redact" @click="redact=!redact"><i/></button>
          </div>
          <div v-if="redact" class="line">
            <template v-if="titleError">{{ label('load_failed') }}<button @click="retry++">{{ label('retry') }}</button></template>
            <template v-else-if="!loading&&!failed&&!titlePending">{{ reviewComplete?label('matches',{n:matches.length}):label('on_demand') }}<button @click="page='scope_title'">{{ label('review') }} ›</button></template>
          </div>
          <label v-else class="line"><input v-model="confirmed" type="checkbox" :disabled="blocked">{{ label('confirm_'+access) }}</label>
        </div>
      </div>
      <footer>
        <button v-if="existing" @click="emit('cancel')" :disabled="blocked">{{ label('cancel') }}</button>
        <button class="primary" :disabled="!valid" @click="submit">
          <svg viewBox="0 0 24 24"><path d="M9 15l6-6 M10 6l3-3a6 6 0 0 1 8 8l-3 3M14 18l-3 3a6 6 0 0 1-8-8l3-3"/></svg>
          {{ label('generate') }}
        </button>
      </footer>
    </template>
    <template v-else-if="page==='pick'">
      <div class="filters">
        <template v-if="long">
          <input ref="search" type="search" v-model="query" :placeholder="label('search')" :aria-label="label('search')">
          <div class="line"><button @click="replace(turns.length-9,turns.length)">{{ label('last') }}</button><button :aria-expanded="range" @click="range=!range">{{ label('range') }}</button></div>
          <div v-if="range" class="line">
            <input v-model.number="start" type="number" min="1" :max="turns.length" :aria-label="label('start')">–
            <input v-model.number="end" type="number" min="1" :max="turns.length" :aria-label="label('end')">
            <button :disabled="!validRange" @click="replace(start,end)">{{ label('apply') }}</button>
          </div>
        </template>
        <div class="spread"><label class="line"><input type="checkbox" :checked="draft.size===turns.length" :indeterminate="draft.size>0&&draft.size<turns.length" @change="draft=draft.size===turns.length?new Set():new Set(turns.map(t=>t.id))">{{ label('select_all') }}</label><small aria-live="polite">{{ label('chosen',{n:draft.size,total:turns.length}) }}</small></div>
      </div>
      <div class="body picker" ref="scroll">
        <div v-for="{turn,n} in visibleTurns" :key="turn.id" :data-turn="n" class="turn">
          <div class="line">
            <label class="line"><input type="checkbox" :checked="draft.has(turn.id)" @change="toggle(draft,turn.id)"><b>{{ label('turn',{n}) }}</b><span v-if="long||deferred">{{ prompts.get(turn.id)??(deferred?label('loading_page'):turn.question) }}</span></label>
            <button v-if="long||deferred" :aria-expanded="expanded.has(turn.id)" :aria-label="label('details_turn')" @click="expand(turn)">{{ expanded.has(turn.id)?'⌃':'⌄' }}</button>
          </div>
          <div v-if="(!long&&!deferred)||expanded.has(turn.id)" class="detail">
            <small>{{ new Date(turn.time).toLocaleString(locale) }}</small>
            <p v-if="pending.has(turn.id)" role="status">{{ label('loading_page') }}</p>
            <button v-if="detailFailed.has(turn.id)" @click="detail(turn)">{{ label('load_failed') }} {{ label('retry') }}</button>
            <template v-for="item in [details.get(turn.id)??turn]" :key="item.id">
              <p v-if="item.question"><b>{{ item.question }}</b></p><p>{{ item.answer }}</p>
              <details v-if="item.tools.length"><summary>{{ label('tools') }} · {{ item.tools.length }}</summary><p v-for="(tool,i) in item.tools" :key="i">{{ tool }}</p></details>
            </template>
            <div class="line" v-if="!pending.has(turn.id)">
              <button v-if="(cursors.get(turn.id)?.length??0)>1" @click="detail(turn,-1)">{{ label('previous') }}</button>
              <button v-if="next.has(turn.id)" @click="detail(turn,1)">{{ label('next') }}</button>
            </div>
          </div>
        </div>
        <p v-if="scanning" role="status">{{ label('loading_page') }}</p>
        <button v-else-if="scanFailed||previewFailed" @click="scanRetry++">{{ label('load_failed') }} {{ label('retry') }}</button>
        <p v-else-if="!filtered.length">{{ label('no_results') }}</p>
      </div>
      <nav v-if="pageCount>1" class="turn-pages" :aria-label="label('turn_pages')">
        <button :disabled="turnPage===1" @click="turnPage--">{{ label('previous') }}</button>
        <select v-model.number="turnPage" :aria-label="label('turn_pages')">
          <option v-for="n in pageCount" :key="n" :value="n">{{ label('page',{n,total:pageCount}) }}</option>
        </select>
        <button :disabled="turnPage===pageCount" @click="turnPage++">{{ label('next') }}</button>
      </nav>
      <footer><button @click="page='share'">{{ label('cancel') }}</button><button class="primary" :disabled="!draft.size" @click="done">{{ label('done') }}</button></footer>
    </template>
    <template v-else>
      <div class="body" ref="scroll">
        <p>{{ label('warning') }}</p>
        <p v-if="scanning" role="status">{{ label('loading_page') }}</p>
        <button v-else-if="scanFailed" @click="scanRetry++">{{ label('load_failed') }} {{ label('retry') }}</button>
        <p v-else-if="reviewComplete&&!matches.length">{{ label('none') }}</p>
        <div class="hit" v-for="(match,i) in matches" :key="i"><small>{{ match.where }}</small><p>{{ match.original }} → <b>{{ match.replacement }}</b></p></div>
      </div>
      <footer><button class="primary" @click="page='share'">{{ label('back') }}</button></footer>
    </template>
  </section>
</template>
<style scoped>
.options{--pad:26px;--size:12px;--accent:var(--brand,#0969da);background:var(--panel);color:var(--ink);font-size:var(--size);display:flex;flex-direction:column;max-height:calc(100dvh - 48px);min-height:0;line-height:1.55}
.options h3{font-size:18px;line-height:26px;margin:0;padding:22px 58px 12px var(--pad);flex:none}
.options :is(input,button,label,summary,small,p){font-size:var(--size);font-family:inherit;line-height:1.5}
.options :is(button,summary,label){cursor:pointer}
.options button{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:none;padding:0;color:var(--accent);border:0;font-weight:500}
.options button:disabled{cursor:default;opacity:.5}
.options svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linejoin:round;stroke-linecap:round;flex:none}
.body,.filters{padding:12px var(--pad) 20px}
.body{min-height:0;overflow-y:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.fields{display:grid;gap:16px;grid-auto-rows:max-content}
.fields label:not(.line),.caption,.spread,.line,.share-segments,strong{display:flex;align-items:center;gap:8px}
.fields label:not(.line),.caption,.spread{justify-content:space-between;font-weight:600}
.caption,.fields label:not(.line){margin-bottom:8px}
.options small{color:var(--muted);font-weight:400}
.editor{position:relative}
.editor svg{position:absolute;right:14px;top:14px;color:var(--muted);pointer-events:none}
.options input:not([type=checkbox]),.options .outlined,.share-segments button,footer button{border:1px solid var(--line);border-radius:9px;color:inherit;background:var(--panel);padding:0 12px;height:44px;width:100%;min-width:0}
.editor input[type=text]{padding-right:40px}
.options input[type=checkbox]{accent-color:var(--accent);width:16px;height:16px;flex:none;margin:0}
.options input[type=number]{width:24%;padding:0 6px}
.options .choose{justify-content:flex-start;gap:10px;font-weight:400}
.choose span{margin-left:auto;font-size:20px;color:var(--muted)}
.share-segments button{height:40px;flex:1;white-space:nowrap;min-width:0}
.share-segments button[aria-pressed=true]{background:color-mix(in srgb,var(--accent) 10%,var(--panel));border-color:var(--accent);color:var(--accent);font-weight:600}
.share-segments + small,.fields small[role=alert]{display:block;margin-top:6px}
.privacy,.turn,.hit,footer{border-top:1px solid var(--line)}
.privacy{padding-top:14px}
.privacy svg,.hit b,summary{color:var(--accent)}
.privacy .line{gap:12px;min-height:32px;margin-top:4px}
.options [role=switch]{width:40px;height:24px;border-radius:14px;background:var(--muted);justify-content:flex-start;padding:3px}
.options [role=switch][aria-checked=true]{background:var(--accent);justify-content:flex-end}
.options i{background:#fff;width:18px;height:18px;border-radius:50%}
footer{display:flex;gap:12px;padding:16px var(--pad) 20px}
footer button{font-weight:600;height:42px}
footer .primary{background:var(--accent);color:white;border-color:var(--accent)}
.filters{padding-block:6px;flex:none}
.filters .line,.turn>.line{min-height:40px}
.picker{padding-top:0;min-height:0;height:50dvh}
.turn-pages{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;padding:0 var(--pad);border-top:1px solid var(--line)}
.turn-pages button,.turn-pages select{min-height:44px;min-width:44px}
.turn-pages select{font:inherit;font-variant-numeric:tabular-nums;color:inherit;background:var(--panel);border:0;cursor:pointer}
.turn label{flex:1;min-width:0;min-height:44px}
.turn b{flex:none}
.turn span{white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.turn>.line>button{width:40px;min-height:44px;font-size:18px}
.detail{padding:0 0 12px 24px;overflow-wrap:anywhere}
.detail button{min-height:44px;color:var(--accent);font-size:inherit}
.options p{white-space:pre-wrap;margin:6px 0 10px}
.hit{padding:12px 0}
@media(max-width:600px){
.options{--pad:18px;--size:14px;max-height:90dvh}
.share-segments button,footer button{height:46px;padding:0 4px}
.options footer{padding-bottom:max(16px,env(safe-area-inset-bottom))}
.filters .line button{min-height:44px}
}
@media(max-height:550px){.filters{max-height:28dvh;overflow:auto}.picker{min-height:54px}.options h3{padding-block:12px}footer{padding-block:8px}}
</style>

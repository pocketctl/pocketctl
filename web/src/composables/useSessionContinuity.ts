import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import {createClientId} from '../utils/clientId'
import { organizationRequest } from '../services/sessionOrganization'

export type ReadTarget = {id:string, key:string|null}
export interface ReturnView {
  session_id:string
  row:string
  daemon_id:string
  ref:string
  from:string|null
  through:string
  latest:string
  returned:string
  left:string|null
  basis:string
  read:string|null
  scanning?:boolean
  messages:ReadTarget[]
  team:boolean
}
type LocalAnchor={key:string,offset:number,following:boolean,groups?:Record<string,boolean>}
type Owner={session:string,host:string,scope:string}
type Options={
  owner:()=>Owner|null
  authorized:()=>boolean
  visible:()=>boolean
  replay:()=>number|undefined
  catchUp:()=>boolean
  prepareSaved?:(key:string)=>Promise<void>
  prepareUnread:(target:ReadTarget)=>Promise<void>
  canOpenUnreadWindow?:(target:ReadTarget)=>boolean
  container:Ref<HTMLElement|null>
  following:Ref<boolean>
  groups:Ref<Record<string,boolean>>
  showOrigin:(query:string,offset?:number)=>void
  inset:()=>number
}
export function useSessionContinuity(o:Options){
  const view=ref<ReturnView>()
  const saved=ref<LocalAnchor>()
  const first=computed(()=>view.value?.read ? view.value.messages[0] : undefined)
  const active=ref(true)
  const syncFailed=ref(false)
  let mounted=false, generation=0, version=0, lastAction=0, pending=false, lastStatus=0
  let scanTimer:number,scanAttempts=0
  let saveTimer:number, timer:number, frame:number, readingUntil=0, sampling=false, checking=false
  const synced=ref('')
  let lastSync='', storage='', visit='', busy=false, owner:Owner|null=null
  let long:{key:string,end:number}|undefined
  const storageKey=(b:Owner,row?:string)=>'pt-reading:'+JSON.stringify([b.scope,b.host,b.session,row])
  function send<T>(b:Owner,kind:string,body:object,keepalive=false){
    return organizationRequest<T>('/api/sessions/'+encodeURIComponent(b.session)+'/'+kind,{
      method:'POST',body:JSON.stringify({daemon_id:b.host,...body}),keepalive
    })
  }
  const rows=()=>Array.from(o.container.value?.querySelectorAll<HTMLElement>('[data-reading-key]')||[])
  function rect(row:HTMLElement){
    return Array.from(row.children).find(el=>!el.matches('.recap,.read-divider,.turn-group-header')&&el.getBoundingClientRect().height)?.getBoundingClientRect()??row.getBoundingClientRect()
  }
  const node=(key:string)=>rows().find(n=>n.dataset.readingKey===key || n.dataset.readingAlias===key)
  // A remote reading window and the page behind it have independent geometry.
  // Preserve the former until the user actually moves the main viewport.
  let holdAnchor=false, initialLanding=false, userInteracted=false
  let catchUpRange='', interactionSync=''
  function windowPosition({key,offset}:Pick<LocalAnchor,'key'|'offset'>){
    if(!storage || !view.value || !key || !Number.isFinite(offset) || !ready() ||
        document.hidden || !document.hasFocus())return
    holdAnchor=true
    userInteracted=true
    const groups=saved.value?.groups??Object.fromEntries(Object.entries(o.groups.value).slice(-64))
    try{localStorage.setItem(storage,JSON.stringify({key,offset,following:false,groups}))}catch{}
  }
  function local(){
    const c=o.container.value
    if(!c || !view.value || !storage || holdAnchor || !o.visible())return
    const {top,bottom}=c.getBoundingClientRect()
    const n=rows().find(n=>rect(n).height>0 && rect(n).bottom>top+3 && rect(n).top<bottom)
    if(n?.dataset.readingKey){
      // Store only expansion flags, never tool input or output.
      const groups=Object.fromEntries(Object.entries(o.groups.value).slice(-64))
      const a={key:n.dataset.readingKey,offset:rect(n).top-top,following:o.following.value,groups}
      try{localStorage.setItem(storage,JSON.stringify(a))}catch{}
    }
  }
  // A stable key owns the initial landing, not a cached scrollTop. Vue
  // replaces preview nodes during replay and may insert progress above A.
  let releaseLanding:(()=>void)|undefined
  function maintainLanding(target:LocalAnchor,c:HTMLElement){
    const epoch=generation
    let raf=0
    const align=()=>{
      raf=0
      if(epoch!==generation || !holdAnchor || userInteracted || !ready() ||
          !o.visible() || c!==o.container.value)return
      const n=node(target.key)
      if(!n || !rect(n).height)return
      const delta=rect(n).top-c.getBoundingClientRect().top-target.offset
      if(Math.abs(delta)>0.75)c.scrollTop+=delta
      o.following.value=false
    }
    const schedule=()=>{if(!raf)raf=requestAnimationFrame(align)}
    const resize=typeof ResizeObserver==='undefined'?null:new ResizeObserver(schedule)
    const watchLayout=()=>{
      resize?.disconnect()
      resize?.observe(c)
      for(const child of c.children)resize?.observe(child)
      schedule()
    }
    const mutation=new MutationObserver(watchLayout)
    mutation.observe(c,{childList:true,subtree:true,characterData:true})
    watchLayout()
    releaseLanding=()=>{
      mutation.disconnect()
      resize?.disconnect()
      cancelAnimationFrame(raf)
      releaseLanding=undefined
    }
  }
  function jump(target:ReadTarget|LocalAnchor|undefined){
    releaseLanding?.()
    if(!target)return false
    readingUntil=0
    long=undefined
    const c=o.container.value,n=target.key&&node(target.key)
    if(n && c){
      o.following.value=false
      c.scrollTop+=rect(n).top-c.getBoundingClientRect().top-('offset'in target?target.offset:36)
      return true
    }
    // A remote anchor keeps its own position even if the hidden transcript
    // was just loaded at the bottom. A jump never opts into live following.
    if(view.value && target.key)o.following.value=false
    if('id'in target && view.value)o.showOrigin(new URLSearchParams({event_id:target.id,row:view.value.row}).toString())
    else if('offset' in target && target.key && view.value)o.showOrigin(new URLSearchParams({native_event_id:target.key,row:view.value.row}).toString(),target.offset)
    return false
  }
  function record(state:'hidden'|'active'){
    const v=view.value
    if(!v||!owner)return
    const cursor=o.replay()
    if(o.authorized() && cursor!==undefined && Number.isSafeInteger(cursor)){
      if(BigInt(cursor)>=BigInt(v.latest))lastSync=v.latest
      else if(!lastSync && BigInt(cursor)>=BigInt(v.through))lastSync=v.through
    }
    synced.value=lastSync
    if(!lastSync)return
    const interacted=lastAction>0 && !!interactionSync
    const interaction_synced=interacted?interactionSync:undefined
    interactionSync=''
    lastAction=0
    const body={ref:v.ref,visit,state,version:++version,synced:lastSync,interacted,interaction_synced}
    void send(owner,'view/checkpoint',body,state==='hidden').catch(()=>{})
  }
  function finish(clear=false){
    releaseLanding?.()
    clearTimeout(saveTimer)
    clearTimeout(scanTimer);scanAttempts=0
    if(!clear){local();record('hidden')}
    else if(storage){try{localStorage.removeItem(storage)}catch{}}
    holdAnchor=initialLanding=userInteracted=false
    catchUpRange=interactionSync=''
    generation++;version=lastAction=readingUntil=0
    busy=pending=checking=false
    saved.value=view.value=long=undefined
    owner=null
    visit=lastSync=storage=synced.value=''
    syncFailed.value=false
  }
  function ready(){return mounted&&active.value&&o.authorized()&&!!o.container.value?.clientHeight}
  function accept(v:ReturnView){
    if(!owner||v.session_id!==owner.session||owner.host!==v.daemon_id)return false
    const prior=view.value
    if(prior && (prior.ref!==v.ref||BigInt(prior.read||0)>BigInt(v.read||0)||BigInt(prior.latest)>BigInt(v.latest)))return false
    view.value=v
    clearTimeout(scanTimer)
    // One bounded continuation at a time. A scan never acknowledges a message.
    if(v.scanning && !v.messages.length) {
      const t=generation
      scanTimer=window.setTimeout(()=>{if(generation===t)void status()},Math.min(2000,125*++scanAttempts))
    }else scanAttempts=0
    syncFailed.value=false
    return true
  }
  function failure(e:any){
    if([403,404,410].includes(e?.status))finish(true)
    else syncFailed.value=true
  }
  // replay_end and /view/open are independent. Metadata (including
  // command_list) can be persisted in between. Only a completed forward
  // replay can close the gap. This never dispatches a user action.
  function confirmCoverage(){
    record('active')
    const v=view.value, cursor=o.replay()
    if(ready() && v && cursor!==undefined && BigInt(cursor)<BigInt(v.latest)){
      const range=JSON.stringify([v.ref,cursor,v.latest])
      if(catchUpRange!==range && o.catchUp())catchUpRange=range
    }
  }
  watch(o.replay, () => {
    if(ready() && view.value)record('active')
  },{flush:'post'})
  async function landOnUnread(t:number){
    if(!initialLanding || busy && !storage || t!==generation)return
    if(userInteracted || !o.visible()){initialLanding=false;return}
    const target=first.value
    if(!target){if(!view.value?.scanning)initialLanding=false;return}
    initialLanding=false
    await nextTick()
    if(t!==generation || userInteracted || !ready() || !o.visible())return
    if(target.key && !node(target.key))await o.prepareUnread(target)
    if(t!==generation || userInteracted || !ready() || !o.visible() || first.value?.id!==target.id)return
    if(target.key && (node(target.key) || o.canOpenUnreadWindow?.(target)))jump(target)
  }
  async function status(){
    const b=owner,v=view.value,t=generation
    if(!ready()||checking||!b||!v)return
    checking=true
    try{
      const next=await send<ReturnView>(b,'view/status',{ref:v.ref})
      if(t===generation&&ready() && accept(next)){
        lastStatus=Date.now();confirmCoverage()
        await landOnUnread(t)
      }
    }catch(e){if(t===generation)failure(e)}
    finally{if(t===generation)checking=false}
  }
  async function start(){
    if(!ready()||busy)return
    if(view.value){await status();return}
    owner=o.owner()
    if(!owner)return
    busy=true
    const t=generation
    try{
      visit ||= createClientId()
      const v=await send<ReturnView>(owner,'view/open',{visit})
      if(t!==generation||!ready()||!accept(v))return
      storage=storageKey(owner,v.row)
      try{saved.value=JSON.parse(localStorage.getItem(storage)||'null')||undefined}catch{}
      holdAnchor=!!saved.value && !saved.value.following
      if(saved.value?.groups && !lastAction && o.visible()){
        for(const [call,value] of Object.entries(saved.value.groups)){
          if(typeof value==='boolean' && call && call.length<=512)o.groups.value[call]=value
        }
      }
      await nextTick()
      if(t!==generation||!ready())return
      if(o.visible()&&!userInteracted){
        const prior=saved.value
        if(prior&&!prior.following){
          await o.prepareSaved?.(prior.key)
          if(t!==generation || !ready() || !o.visible() || userInteracted)return
          if(jump(prior))maintainLanding(prior,o.container.value!)
        }
        else if(!prior && v.read){
          initialLanding=true
          await landOnUnread(t)
        }
      }
      if(t!==generation||!ready())return
      lastStatus=Date.now()
      confirmCoverage()
    }catch(e){if(t===generation)failure(e)}
    finally{if(t===generation)busy=false}
  }
  async function advance(keys?:string[]){
    const v=view.value,b=owner,t=generation
    if(!v||!b||!ready()||pending||(!keys&&!lastSync))return
    pending=true
    try{
      const next=await send<ReturnView>(b,'read-progress',{ref:v.ref,...keys?{seen:keys}:{explicit:true,through:lastSync}})
      if(t===generation)accept(next)
    }catch(e:any){if(t===generation){if(e?.status===409)void status();else failure(e)}}
    finally{if(t===generation)pending=false}
  }
  function readWindow(keys:string[]){
    if(document.hidden||!document.hasFocus())return
    const visible=new Set(keys)
    const contiguous:string[]=[]
    for(const m of view.value?.messages||[]){
      if(!m.key||!visible.has(m.key))break
      contiguous.push(m.key)
    }
    if(contiguous.length)void advance(contiguous)
  }
  function sample(){
    const c=o.container.value,v=view.value
    if(!c||!v||!ready()||!o.visible()||pending||Date.now()>readingUntil||!document.hasFocus())return
    const {top,bottom}=c.getBoundingClientRect(),lower=bottom-o.inset()
    const seen:string[]=[]
    const elements=rows()
    for(const m of v.messages){
      const n=m.key && elements.find(n=>n.dataset.readingKey===m.key || n.dataset.readingAlias===m.key)
      if(!m.key||!n)break
      const r=rect(n)
      if(!r.height || r.bottom<=top || r.top>=lower)break
      const offset=Math.max(0,top-r.top)
      if(offset>2 && (m.key!==long?.key||offset>long.end+2))break
      if(r.bottom>lower+1){long={key:m.key,end:lower-r.top};break}
      seen.push(m.key)
    }
    if(seen.length)void advance(seen)
  }
  // Floating navigation controls live outside the transcript. A jump cancels
  // delayed landing, but is never a reading gesture or proof of visibility.
  function cancelLanding(){
    releaseLanding?.()
    userInteracted=true
    initialLanding=false
    readingUntil=0
    long=undefined
  }
  function interact(e:Event){
    if(e.isTrusted){
      releaseLanding?.()
      userInteracted=true
      if(o.visible() && ready()){lastAction=Date.now();interactionSync=lastSync}
    }
  }
  function gesture(e:Event){
    if(!e.isTrusted || !o.visible())return
    releaseLanding?.()
    holdAnchor=false
    userInteracted=true
    lastAction=readingUntil=Date.now()+600
    interactionSync=lastSync
    sample()
  }
  function scrolling(){
    if(active.value && view.value && lastAction){
      clearTimeout(saveTimer)
      saveTimer=window.setTimeout(()=>{if(ready()&&o.visible())local()},1000)
    }
    if(sampling||Date.now()>readingUntil)return
    sampling=true
    frame=requestAnimationFrame(()=>{sampling=false;sample()})
  }
  const identity=computed(()=>{const b=o.owner();return b?storageKey(b):''})
  watch(identity,(id,old)=>{finish(!id&&!!old);if(id)void nextTick(start)},{flush:'sync'})
  watch(()=>o.authorized(),ok=>{if(ok)void nextTick(start)},{flush:'post'})
  function hide(){if(active.value){finish();active.value=false}}
  function resume(){if(!document.hidden){active.value=true;void nextTick(start)}}
  function visibility(){if(document.hidden)hide();else resume()}
  onMounted(()=>{
    mounted=true
    document.addEventListener('visibilitychange',visibility)
    window.addEventListener('pagehide',hide)
    window.addEventListener('pageshow',resume)
    if(document.hidden)active.value=false
    else void nextTick(start)
    timer=window.setInterval(()=>{if(ready() && Date.now()-lastStatus>29000){local();void start()}},30000)
  })
  onBeforeUnmount(()=>{
    finish();mounted=false
    document.removeEventListener('visibilitychange',visibility)
    window.removeEventListener('pagehide',hide)
    window.removeEventListener('pageshow',resume)
    cancelAnimationFrame(frame);clearInterval(timer)
  })
  return {windowPosition,readWindow,view,saved,synced,first,jump,cancelLanding,allowInitialLanding:()=>!userInteracted,interact,gesture,scrolling,status,start,finish,syncFailed,mark:()=>advance()}
}

import {computed, onBeforeUnmount, ref, watch, type Ref} from 'vue'
import {organizationRequest} from '../services/sessionOrganization'
import type {ReturnView} from './useSessionContinuity'

export interface Decision {id:string,request_id:string,key?:string,turn_id?:string,kind:string,state:string,title:string,revision:string,item_id:string}
export interface WorkEntry {id:string,at:string,kind:string,text?:string,count?:number,details?:string[],patch?:boolean,exit?:number,root?:string,change?:string}
export interface WorkSummary {
  session_id:string,row:string,ref:string,through:string,basis:string,left?:string,returned:string,
  fileCount?:number,editCount?:number,planTotal?:number,planCompleted?:number
  partial:boolean,history_partial?:boolean,pending_truncated?:boolean
  round:boolean,newer:boolean,boundary?:string,entries:WorkEntry[],pending:Decision[]
}
export function useWorkProgress(view:Ref<ReturnView|undefined>,allowed:()=>boolean,after:()=>void){
  let generation=0, timer:number
  const current=ref<WorkSummary>(),failed=ref(false)
  const data=computed(()=>{
    const v=current.value
    return v && (v.entries.length||(v.history_partial??v.partial)||v.pending.length)?v:undefined
  })
  let inFlight:{identity:string,promise:Promise<void>}|undefined
  function load(extend=false){
    const v=view.value
    if(!v||!allowed()||document.hidden)return Promise.resolve()
    const identity=JSON.stringify([v.ref,v.session_id,v.row,v.daemon_id,v.latest,v.through,current.value?.through,failed.value])
    if(!extend && inFlight?.identity===identity)return inFlight.promise
    // An explicit range extension is a separate operation. A WS mutation
    // also invalidates reuse, even before the debounced refresh fires.
    inFlight=undefined
    const promise=fetchSummary(extend).finally(()=>{if(inFlight?.promise===promise)inFlight=undefined})
    if(!extend)inFlight={identity,promise}
    return promise
  }
  async function fetchSummary(extend:boolean){
    const v=view.value
    if(!v||!allowed()||document.hidden)return
    const revision=++generation
    const old=current.value
    const live=old?.ref===v.ref&&!extend&&!failed.value
    const query=new URLSearchParams({daemon_id:v.daemon_id,ref:v.ref,through:extend?v.latest:old?.through||v.through})
    if(live)query.set('live','1')
    try{
      const res=await organizationRequest<WorkSummary>('/api/sessions/'+encodeURIComponent(v.session_id)+'/changes?'+query)
      if(revision!==generation||v.ref!==view.value?.ref||v.ref!==res?.ref||!allowed())return
      failed.value=false
      if(live){
        // latest also advances for daemon metadata without any new work.
        old.newer=res.newer ?? (BigInt(v.latest)>BigInt(old.through))
        old.pending=res.pending
        old.pending_truncated=res.pending_truncated
      }else{
        current.value=res
        if(!old && data.value && res.basis==='away')after()
      }
    }catch(e:any){
      if(revision!==generation)return
      failed.value=true
      if(current.value)current.value.pending=[]
      if([403,404,410].includes(e?.status))current.value=undefined
    }
  }
  function changed(){
    inFlight=undefined
    clearTimeout(timer)
    timer=window.setTimeout(()=>void load(),200)
  }
  watch(view,(next,old)=>{
    if(next?.ref!==old?.ref){
      inFlight=undefined;generation++;current.value=undefined;failed.value=false
      if(next)void load()
    }else if(next)changed()
  },{flush:'sync'})
  watch(allowed,valid=>{
    if(!valid){inFlight=undefined;generation++;if(current.value)current.value.pending=[]}
    else if(view.value)void load()
  })
  onBeforeUnmount(()=>{generation++;clearTimeout(timer)})
  return {data,failed,load,changed}
}

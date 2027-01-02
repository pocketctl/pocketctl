import { it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { verifiedAnswer,readCodexFinal } from './codex-final.js'
const sha=(s:string)=>createHash('sha256').update(s)
const short=(s:string)=>sha(s).digest('hex').slice(0,16)
const turn='turn:v1:codex:'+sha('s||native|n').digest('base64url')
const i={user:1,session:'s',host:'h',event:'12',row:'2',native:'n',turn,authorize:async()=>true}
const common={session_id:'s',turn_id:turn,source_turn_id:'n'}
const part='codex:4:part:'+short(['s','n','p','agent_text'].join('\0'))+':'
const base={...common,stream_id:'codex:4:stream:agent_text:s:n:p',part_id:'p',streaming:true}
const delta={...base,revision:1,text:'完成',event_id:part+'1:'+short('完成')}
const whole={...base,revision:1,final:true,total_bytes:6,text:'完成',content_hash:short('完成'),event_id:part+'final:'+short('完成')}
const compact={...whole,text:undefined,replace:true,chunk_seq:1,byte_offset:6,revision:2,previous_event_id:delta.event_id}
const done={id:'13',event_type:'turn_status',payload:{...common,turn_status:'completed',event_id:'turn:'+sha(turn).digest('base64url').slice(0,16)+':status:completed'}}
const answer=(id:string,payload:Record<string,unknown>)=>({id,event_type:'agent_text',payload})
const valid=[answer('11',delta),answer('12',compact),done]

it('reads verified full, repeated or compact final, never an unfinished turn',()=>{
 expect(verifiedAnswer(i,valid)).toBe('完成')
 expect(verifiedAnswer(i,[answer('12',whole),done])).toBe('完成')
 expect(verifiedAnswer(i,[valid[0],answer('12',{...compact,text:'完成'}),done])).toBe('完成')
 for(const rows of [valid.slice(0,2),valid.slice(1),[valid[1],valid[0],done],[valid[0],...valid],
   [...valid,{...done,id:'14'}],[...valid,answer('14',whole)]])expect(verifiedAnswer(i,rows)).toBeNull()
})
it('requires exact native identities, part chain, byte count, digest and permitted content',()=>{
 for(const change of [{secret:true},{actor_scope:'subagent'},{agent_id:'other'},{session_id:'else'},
  {turn_id:'t'},{source_turn_id:'stale'},{message_phase:'commentary'},{content_class:'reasoning'},
  {flow_scope:'auxiliary'},{tool_use_id:'tool'},{revision:9},{stream_id:'other'},{part_id:'other'},
  {byte_offset:1},{event_id:'stale'},{text:'错字'}]){
   for(const index of [0,1]){
    const rows=valid.map((r,j)=>index===j?{...r,payload:{...r.payload,...change}}:r)
    expect(verifiedAnswer(i,rows),JSON.stringify([index,change])).toBeNull()
   }
 }
 expect(verifiedAnswer({...i,event:'11'},valid)).toBeNull()
 expect(verifiedAnswer({...i,session:'another'},valid)).toBeNull()
})
it('denies revoked access before reading event bodies',async()=>{
 let called=false
 const db={query(){called=true;throw Error()}} as any
 expect(await readCodexFinal(db,{...i,authorize:async()=>false})).toBeNull()
 expect(called).toBe(false)
})

const telemetry={...common,actor_scope:'root',flow_scope:'auxiliary',content_class:'telemetry',
 event_id:'codex:4:usage:s:n:1234567890abcdef',usage:{total_tokens:7},usage_meta:{version:1}}
const ordered=[
 answer('10',{...compact,seq:42}),answer('11',{...delta,seq:40}),
 answer('12',{...telemetry,seq:43}),{...done,payload:{...done.payload,seq:45}}]
it('uses the managed sequence despite concurrent inserts and separates native usage',()=>{
 expect(verifiedAnswer({...i,event:'10'},ordered)).toBe('完成')
 expect(verifiedAnswer(i,[...valid.slice(0,2),answer('13',telemetry),{...done,id:'14'}])).toBe('完成')
})
it('rejects mixed or conflicting sequences and disguised usage',()=>{
 for(const change of [{seq:42},{seq:undefined},{seq:0},{seq:39.5},{seq:46,text:'x'},{event_id:'codex:5:usage:s:n:1234567890abcdef'},
   {final:true},{text:''},{content_class:'dialogue'},{turn_id:'other'},{actor_scope:'subagent'},{secret:true},{stream_id:'stream'},{approval_id:'a'}]){
  const rows=ordered.map((r,j)=>j===2?{...r,payload:{...r.payload,...change}}:r)
  expect(verifiedAnswer({...i,event:'10'},rows),JSON.stringify(change)).toBeNull()
 }
 expect(verifiedAnswer({...i,event:'10'},ordered.map((r,j)=>j===1?{...r,payload:{...r.payload,seq:44}}:r))).toBeNull()
})

it('bounds the full turn even for fine-grained provider deltas',()=>{
 function stream(n:number){
   const rows=Array.from({length:n},(_,index)=>answer(String(index+1),{...base,text:'a',
     revision:index+1,chunk_seq:index,byte_offset:index,event_id:part+(index+1)+':'+short('a'.repeat(index+1)),
     previous_event_id:index?part+index+':'+short('a'.repeat(index)):undefined}))
   const event=String(n+1),hash=short('a'.repeat(n))
   return verifiedAnswer({...i,event},[...rows,answer(event,{...compact,chunk_seq:n,revision:n+1,total_bytes:n,byte_offset:n,
     previous_event_id:rows[n-1].payload.event_id,content_hash:hash,event_id:part+'final:'+hash}),{...done,id:String(n+2)}])
 }
 expect(stream(268)).toBe('a'.repeat(268))
 expect(stream(510)).toBe('a'.repeat(510))
 expect(stream(511)).toBeNull()
})

it('allows an exact native JSONL mirror alongside managed output, never as proof',()=>{
 const mirror={...common,actor_scope:'root',turn_origin:'native',turn_confidence:'native',
   event_id:'jsonl:68a69a7d1909ab78:14:0',flow_scope:'main',content_class:'dialogue',text:'完成',seq:44}
 const cumulative={...telemetry,turn_origin:'native',turn_confidence:'native',seq:46,
   event_id:'jsonl:68a69a7d1909ab78:16:0',usage_meta:{mode:'cumulative',provider:'codex',agent_type:'codex',version:1}}
 const rows=[...ordered,answer('14',mirror),answer('15',cumulative)]
 const read=(rs:typeof rows)=>verifiedAnswer({...i,event:'10'},rs)
 expect(read(rows)).toBe('完成')
 expect(read(rows.slice(0,4))).toBe('完成')
 expect(read(rows.slice(1))).toBeNull()
 expect(verifiedAnswer({...i,event:'14'},rows)).toBeNull()
 for(const [idx,changes] of [[4,[{text:'另一个'},{final:true},{source_turn_id:'bad'},{secret:true},{agent_id:'x'},
   {message_phase:'commentary'},{stream_id:'bad'},{event_id:'jsonl:bad:14:0'}]],
   [5,[{text:'other'},{actor_scope:'subagent'},{usage_meta:{mode:'delta'}},{streaming:false}]]] as const)
   for(const change of changes)expect(read(rows.map((r,j)=>j===idx?{...r,payload:{...r.payload,...change}}:r))).toBeNull()
})

it('binds completed native history to one whole answer without inventing a live turn',()=>{
 const proof=sha(['codex-history-v1','completed','s','n',turn,'p',whole.event_id,'完成'].join('\0')).digest('hex')
 const item={...whole,seq:6,resync:true,turn_origin:'native',turn_confidence:'native',codex_history_completion:proof}
 expect(verifiedAnswer(i,[answer('12',item)])).toBe('完成')
 for(const change of [{resync:false},{codex_history_completion:undefined},{turn_origin:'derived'},
  {codex_history_completion:'0'.repeat(64)},{revision:2},{message_phase:'commentary'},{seq:undefined},
  {turn_id:'another'},{session_id:'other'},{text:'wrong'},{part_id:'x'},{source_turn_id:'late'}]){
  expect(verifiedAnswer(i,[answer('12',{...item,...change})])).toBeNull()
 }
 for(const state of ['running','failed','interrupted']){
  const conflict={...done,id:'11',payload:{...done.payload,seq:5,turn_status:state,event_id:done.payload.event_id.replace('completed',state)}}
  expect(verifiedAnswer(i,[conflict,answer('12',item)])).toBeNull()
 }
 expect(verifiedAnswer(i,[answer('12',item),answer('13',item)])).toBeNull()
 const replay={...common,resync:true,turn_origin:'native',turn_confidence:'native',actor_scope:'root'}
 const life={...replay,content_class:'lifecycle',flow_scope:'auxiliary'}
 const start={id:'13',event_type:'turn_status',payload:{...life,seq:8,turn_reason:'task_started_event',
    turn_status:'running',event_id:done.payload.event_id.replace('completed','running')}}
 const mirror=answer('14',{...replay,seq:9,event_id:'jsonl:0123456789abcdef:14:0',flow_scope:'main',content_class:'dialogue',text:'完成'})
 const finish={...done,id:'15',payload:{...done.payload,...life,seq:10,turn_reason:'task_complete_event'}}
 const first=answer('12',item)
 expect(verifiedAnswer(i,[first,start,mirror,finish])).toBe('完成')
 // Desktop R5: the independent rollout completed before hydration (seq 14).
 const late=answer('22',{...item,seq:14})
 expect(verifiedAnswer({...i,event:'22'},[start,mirror,finish,late])).toBe('完成')
 for(const chain of [[mirror,finish,late],[start,finish,late],[start,mirror,late],
   [start,finish,{...mirror,id:'16',payload:{...mirror.payload,seq:11}},late],
   [start,{...mirror,payload:{...mirror.payload,resync:false}},finish,late],
   [start,{...mirror,payload:{...mirror.payload,text:'不同'}},finish,late],
   [start,mirror,{...finish,payload:{...finish.payload,resync:false}},late],
   [start,mirror,finish,answer('22',{...whole,seq:14})],
   [start,mirror,finish,answer('22',{...item,seq:14,codex_history_completion:'e'.repeat(64)})]])
   expect(verifiedAnswer({...i,event:'22'},chain)).toBeNull()
 for(const chain of [[first,start,mirror],[first,start,finish],[first,start,{...mirror,payload:{...mirror.payload,text:'不同'}},finish],
   [first,{...start,payload:{...start.payload,resync:false}},mirror,finish],
   [first,start,mirror,{...finish,payload:{...finish.payload,turn_reason:'native:failed'}}]])expect(verifiedAnswer(i,chain)).toBeNull()
})

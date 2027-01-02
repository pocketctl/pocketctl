import { compactCompletedText } from '../replay-page.js'
import { watchTransition } from '../session-watch/progress.js'

type Source={id:string,type:string,at:Date,source?:string,payload:Record<string,any>}
type Entry={id:string,at:Date,kind:string,text?:string,count?:number,details?:string[],exit?:number,patch?:boolean,change?:string,root?:string}
const string=(value:unknown)=>typeof value==='string'?value.trim():''
const root=(p:Source['payload'])=>!p.is_subagent && !p.agent_id && (!p.actor_scope || p.actor_scope==='root') &&
  !p.resync && p.turn_reason!=='daemon_restart_reconcile' && p.content_class!=='telemetry' &&
  p.memory_source?.source_path!=='historical_resync' && p.memory_source?.source_gap_reason!=='historical_replay'
const keyOf=(e:Source)=>string(e.payload.replay_reading_event_id)||string(e.payload.event_id)
const clip=(s:string,n=200)=>s.length<=n?s:s.slice(0,n)+'…'
function steps(e:Source){
  const p=e.payload
  const values=p.plan??p.todos
  if(p.status==='cleared'||!Array.isArray(values))return []
  return values.map(item=>({name:string(item?.step??item?.content),status:item?.status}))
    .filter(item=>item.name && ['pending','in_progress','completed'].includes(item.status))
}

function trustedPlan(e:Source){
  const values=e.payload.plan??e.payload.todos
  if(!Array.isArray(values))return
  const list=steps(e)
  if(list.length!==values.length||!list.length||new Set(list.map(item=>item.name)).size!==list.length)return
  return list
}
function planSource(e:Source){
  const outer=string(e.source), inner=string(e.payload.source_session_id)
  if(outer && inner && outer!==inner)return null
  return outer||inner||string(e.payload.session_id)||null
}

function planChanges(prior:Source|undefined,now:Source):Entry[]{
  const {id,at}=now
  const old=new Map((prior?trustedPlan(prior)??[]:[]).map(step=>[step.name,step.status]))
  const next=steps(now)
  const entries:Entry[]=[]
  const fresh=(trustedPlan(now)??[]).filter(n=>n.status==='completed' &&
    old.has(n.name) && old.get(n.name)!=='completed')
  if(fresh.length)entries.push({id,at,kind:'planDone',count:fresh.length,details:fresh.slice(0,100).map(item=>clip(item.name))})
  const active=next.filter(n=>n.status==='in_progress')
  if(active.length)entries.push({id,at,kind:'planActive',text:clip(active[0].name),details:active.slice(0,100).map(item=>clip(item.name))})
  if(next.length&&!entries.length)entries.push({id,at,kind:'plan',details:next.slice(0,100).map(item=>clip(item.name))})
  return entries
}

function nativeCommand(p:Source['payload']){
  if(p.tool!=='commandExecution' && p.call_meta?.tool_name!=='commandExecution')return ''
  const input=p.input
  let cmd=string(input?.command)
  if(!cmd && typeof input==='string'){
    try{cmd=string(JSON.parse(input).command)}catch{return ''}
  }
  // Codex reports the argv wrapper, not just the original command. Only
  // unwrap a single literal argument. Do not interpret any shell syntax.
  const shell=/^\/(?:usr\/)?bin\/(?:ba|z)?sh -l?c '([^'\n]+)'$/.exec(cmd)
  return shell ? shell[1] : cmd
}

// Codex may project a single call both from the App Server and its JSONL
// observation. Only pair the two representations when all identities and
// the literal command agree; two native starts remain ambiguous.
function commandStart(calls:Source[]|undefined,result:Source['payload']){
  if(calls?.length===1)return calls[0]
  if(calls?.length!==2 || result.call_meta?.evidence_kind!=='codex_native_item' ||
    result.tool!=='commandExecution' || !string(result.call_id) || !string(result.turn_id))return
  const native=calls.find(c=>c.payload.tool==='commandExecution' && c.payload.call_meta?.evidence_kind==='codex_native_item')
  const observer=calls.find(c=>c.payload.tool==='exec_command' && c.payload.call_meta?.evidence_kind==='native_tool_lifecycle'
    && string(c.payload.event_id).startsWith('jsonl:'))
  if(!native || !observer || ![native.payload,observer.payload,result].every(p=>
    p.call_id===result.call_id && p.call_meta?.invocation_id===result.call_id))return
  const command=nativeCommand(native.payload)
  const input=observer.payload.input
  try{
    if(command && (typeof input==='string'?JSON.parse(input):input)?.cmd===command)return native
  }catch{ /* Missing or unreadable observation cannot confirm identity. */ }
}

function testCommand(p:Source['payload']){
  const cmd=nativeCommand(p)
  // Do not infer command semantics from arbitrary shell text, e.g. echo, pipelines or logs.
  if(/[\n;&|<>$`]/.test(cmd))return false
  return /^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|go test|cargo test|swift test|xcodebuild test|python3? -m unittest|(?:python3? -m )?pytest|(?:npx )?(?:jest|vitest)(?: run)?)(?:\s|$)/.test(cmd)
}
export function summarize(sources:Source[],low:string|null,missing=false){
  const items:Source[]=compactCompletedText(sources,256*1024)
  const after=(id:string)=>!low||BigInt(id)>BigInt(low)
  const entries:Entry[]=[]
  let boundary:string|undefined,reply:Entry|undefined,partial=missing
  const starts=new Map<string,Source[]>(),ends=new Map<string,Source>()
  const uncertain=new Set<string>(),prior=new Map<string,Source>(),plans=new Map<string,Source>()
  const files=new Map<string,Source>(),turns=new Map<string,Source>()
  const recorded=new Set<string>()
  let first=0
  if(!low){
    const latest=items.slice().reverse().find(e=>root(e.payload) && string(e.payload.turn_id))
    if(latest)first=items.findIndex(e=>e.payload.turn_id===latest.payload.turn_id)
    else first=Math.max(0,items.length-16)
  }
  for(const e of items.slice(first)){
    const {payload:p,type,at,id}=e
    if(!p||!root(p))continue
    const identity=keyOf(e)
    if(identity){
      const stable=JSON.stringify([type,e.source,p.source_session_id,identity,p.revision])
      if(recorded.has(stable))continue
      recorded.add(stable)
    }
    const inRange=after(id)
    if(inRange&&!boundary && identity && ['agent_text','user_text','agent_file_change','agent_plan','agent_todo','tool_call','approval_request','question_request'].includes(type))boundary=identity
    if(type==='agent_plan'||type==='agent_todo'){
      const source=planSource(e)
      const k=JSON.stringify([type,p.runtime,source??e.id,p.session_id,p.part_id,p.agent,p.provider,p.plan_id])
      const prev=plans.get(k)
      if(prev && Number(prev.payload.revision)>Number(p.revision))continue
      if(!inRange)prior.set(k,e)
      else if(prior.has(k)){
        // Codex revisions are monotonic timestamps, not contiguous numbers.
        // Check every link, not just the two endpoints of the time window.
        const before=prev?trustedPlan(prev)??[]:[], current=trustedPlan(e)??[]
        if(!prev || !keyOf(prev) || string(p.previous_event_id)!==keyOf(prev) ||
          !Number.isSafeInteger(p.revision) || !Number.isSafeInteger(prev.payload.revision) ||
          p.revision<=prev.payload.revision || !before.length || before.length!==current.length ||
          before.some((item,i)=>item.name!==current[i].name ||
            (item.status==='completed' && current[i].status!=='completed')))prior.delete(k)
      }
      plans.set(k,e)
    }
    if(type==='tool_call'||type==='tool_result'){
      const invocation=string(p.call_meta?.invocation_id)||string(p.call_id)
      if(!invocation)continue
      const k=JSON.stringify([p.runtime,e.source,p.source_session_id,p.turn_id,invocation])
      if(type==='tool_call'){starts.set(k,[...(starts.get(k)||[]),e]);continue}
      if(!inRange || p.streaming&&!p.final)continue
      const old=ends.get(k)?.payload
      if(old){
        const a=old.call_meta?.revision,b=p.call_meta?.revision
        if(Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a>b)continue
        if(!(b>a || old.event_id && old.event_id===p.previous_event_id))uncertain.add(k)
      }
      ends.set(k,e)
    }
    if(!inRange)continue
    if(type==='agent_file_change' && identity && string(p.path) && p.status==='completed' &&
        ['create','add','update','modify','delete','move','rename'].includes(p.change_kind)){
      const key=JSON.stringify([p.runtime,e.source,p.source_session_id,p.turn_id,p.repository_id,p.cwd,p.change_set_id||identity,p.change_index||0,p.path])
      files.set(key,e)
    }
    if(type==='turn_status' && string(p.turn_id)){
      const transition=watchTransition(type,p)
      if(transition?.kind==='terminal')turns.set(p.turn_id,e)
    }
    if(type==='agent_text'&&p.message_phase==='final_answer' && string(p.text)){
      if(p.streaming || p.stream_id){
        if(!p.final||p.chunk_seq!==0||p.byte_offset!==0||p.total_bytes!==Buffer.byteLength(p.text)){partial=true;continue}
      }
      reply={id,at,kind:'reply',text:clip(p.text)}
    }
  }
  for(const [k,e] of ends){
    const {id,at,payload:p}=e
    // A repeated invocation key recorded after the result cannot be its start.
    const calls=starts.get(k)?.filter(call=>BigInt(call.id)<BigInt(id))
    const start=commandStart(calls,p)
    const test=start&&start.payload.tool===p.tool&&testCommand(start.payload)
    const outcome=uncertain.has(k)?'unknown':p.call_meta?.outcome
    const kind=(test?'test':'command')+(outcome==='failure'?'Failed':outcome==='success'?'Done':'Unknown')
    const completeOutput=!p.streaming && !p.stream_id ||
      p.final===true && p.chunk_seq===0 && p.byte_offset===0 &&
      typeof p.output==='string' && Buffer.byteLength(p.output)===p.total_bytes
    const excerpt=outcome==='failure' && completeOutput && !p.redacted ?
      string(p.output)||string(p.error):''
    entries.push({id,at,kind,...excerpt?{text:clip(excerpt,180)}:{},...Number.isSafeInteger(p.exit_code)&&!uncertain.has(k)?{exit:p.exit_code}:{}})
  }
  for(const e of turns.values()){
    const state=e.payload.turn_status
    entries.push({id:e.id,at:e.at,kind:state==='failed'?'turnFailed':state==='completed'?'turnDone':'turnStopped'})
  }
  for(const [k,e] of plans)if(after(e.id))entries.push(...planChanges(prior.get(k),e))
  const paths=new Set<string>()
  let qualified=true
  for(const {id,at,source,payload:p} of files.values()){
    const root=string(p.repository_id)||string(p.cwd)
    if(!root || !string(p.repository_id) && !root.startsWith('/') || p.path.split('/').includes('..'))qualified=false
    paths.add(JSON.stringify([p.runtime,source,p.source_session_id,root,p.path]))
    entries.push({id,at,kind:'edit',text:clip(p.path,1024),...(root?{root:clip(root,512)}:{}),
      change:p.change_kind,patch:!!string(p.diff)})
  }
  const updated=[...plans.values()].filter(e=>after(e.id))
  const snapshot=updated.length===1?updated[0]:undefined
  const list=snapshot && planSource(snapshot)?trustedPlan(snapshot):undefined
  if(reply)entries.push(reply)
  const weight=(e:Entry)=>e.kind.endsWith('Failed')?0:e.kind.startsWith('plan')?1:e.kind==='edit'?2:e.kind==='reply'?4:3
  entries.sort((a,b)=>weight(a)-weight(b)||Number(BigInt(b.id)-BigInt(a.id)))
  // The history input is bounded. Keep every captured edit accessible even
  // if the compact non-file preview budget was exhausted.
  const visible=entries.filter((e,i)=>i<80||e.kind==='edit')
  if(visible.length<entries.length)partial=true
  return {...(files.size?{editCount:files.size}:{}),
    ...(!partial && files.size && qualified?{fileCount:paths.size}:{}),
    ...(!partial && list?{planTotal:list.length,planCompleted:list.filter(i=>i.status==='completed').length}:{}),
    boundary,round:!low && items.slice(first).some(e=>root(e.payload)&&string(e.payload.turn_id)),partial,entries:visible}
}

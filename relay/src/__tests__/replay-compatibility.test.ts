import {createHash} from 'node:crypto'
import {test,expect} from 'vitest'
import {assertReplayCompatible} from '../materialization/replay-compatibility.js'

test.each(['turn_status','session_meta','agent_reasoning'])('legacy %s unknown envelope follows the native decoder system role',type=>{
 const original={type,session_id:'s',event_id:'e',turn_id:'t'}
 const proof={version:1,producer:'codex',session_id:'s',event_id:'e',turn_id:'t',sequence:'1',invocation_id:'t',source_role:'system',skill_state:'unknown',lineage_complete:false,derived_from_event_ids:[]}
 expect(()=>assertReplayCompatible(original,{...original,memory_source:proof},'codex')).not.toThrow()
 expect(()=>assertReplayCompatible(original,{...original,memory_source:{...proof,source_role:'assistant'}},'codex')).toThrow('replay_provenance_conflict')
 expect(()=>assertReplayCompatible(original,{...original,memory_source:proof},'opencode')).toThrow('replay_provenance_conflict')
})
test('request identity allows transport changes but never content changes',()=>{
 const original={type:'agent_text',session_id:'s',request_id:'r',text:'canonical',seq:1}
 expect(()=>assertReplayCompatible(original,{...original,seq:2,resync:true})).not.toThrow()
 expect(()=>assertReplayCompatible(original,{...original,seq:2,text:'changed'})).toThrow('replay_payload_conflict')
})

const observed={version:1,producer:'codex',session_id:'s',event_id:'e',turn_id:'t',sequence:'1',invocation_id:'t',source_role:'tool',skill_state:'unknown',lineage_complete:false,derived_from_event_ids:[]}
const legacy={type:'tool_result',session_id:'s',event_id:'e',turn_id:'t',output:'original',memory_source:{...observed,producer:'unknown'}}
test('legacy unknown producer placeholder accepts identical bound observation without changing canonical proof',()=>{
 const before=JSON.stringify(legacy)
 expect(()=>assertReplayCompatible(legacy,{...legacy,seq:99,resync:true,memory_source:observed},'codex')).not.toThrow()
 expect(JSON.stringify(legacy)).toBe(before)
})
test.each([
 {producer:'opencode'},{skill_state:'non_skill',lineage_complete:true},{skill_state:'skill'},
 {sequence:'2'},{invocation_id:'different'},{source_role:'assistant'},{session_id:'other'},
 {event_id:'other'},{turn_id:'other'},{parent_invocation_id:'parent'},
 {skill_invocation_id:'skill'},{derived_from_event_ids:['derived']},{extra:true},
])('legacy unknown placeholder rejects altered provenance %j',change=>{
 expect(()=>assertReplayCompatible(legacy,{...legacy,memory_source:{...observed,...change}},'codex')).toThrow('replay_provenance_conflict')
})
test.each([{producer:'claude'},{lineage_complete:true},{sequence:'2'},{extra:true},null])('only exact historical unknown placeholder is compatible: %j',change=>{
 const canonical={...legacy,memory_source:change===null?null:{...legacy.memory_source,...change}}
 expect(()=>assertReplayCompatible(canonical,{...legacy,memory_source:observed},'codex')).toThrow('replay_provenance_conflict')
})

test('a live terminal witness may be absent on replay without changing canonical content',()=>{
 const echo={type:'user_text',session_id:'s',event_id:'e',text:'original'}
 const live={...echo,local_submit_id:'codex-tui:'+'a'.repeat(64)}
 expect(()=>assertReplayCompatible(live,echo)).not.toThrow()
 expect(()=>assertReplayCompatible(echo,live)).not.toThrow()
 expect(()=>assertReplayCompatible(live,{...echo,text:'changed'})).toThrow('replay_payload_conflict')
 expect(()=>assertReplayCompatible(live,{...live,local_submit_id:'different'})).toThrow('replay_payload_conflict')
})

test.each(['unknown','codex'])('history diagnostics preserve an older %s observation',producer=>{
 const saved={...legacy,memory_source:{...observed,producer}}
 const history={...observed,source_path:'historical_resync',source_gap_reason:'historical_replay'}
 expect(()=>assertReplayCompatible(saved,{...legacy,resync:true,memory_source:history},'codex')).not.toThrow()
 expect(()=>assertReplayCompatible(saved,{...legacy,resync:true,memory_source:{...history,lineage_complete:true}},'codex')).toThrow('replay_provenance_conflict')
 expect(saved.memory_source).toEqual({...observed,producer})
})

test('resync keeps the first observation path and its diagnostic',()=>{
 const saved={...legacy,memory_source:{...observed,source_path:'readonly_observation',source_gap_reason:'no_live_dispatch_binding'}}
 const replay={...legacy,resync:true,memory_source:{...observed,source_path:'historical_resync',source_gap_reason:'historical_replay'}}
 expect(()=>assertReplayCompatible(saved,replay,'codex')).not.toThrow()
 expect(()=>assertReplayCompatible(saved,{...replay,memory_source:observed},'codex')).not.toThrow()
 const malformed={...saved,memory_source:{...saved.memory_source,source_gap_reason:'invalid diagnostic'}}
 expect(()=>assertReplayCompatible(malformed,replay,'codex')).toThrow('replay_provenance_conflict')
 expect(()=>assertReplayCompatible(saved,{...replay,memory_source:{...replay.memory_source,sequence:'2'}},'codex')).toThrow('replay_provenance_conflict')
})

test('only an exact historical replay may omit live managed TUI correlation',()=>{
 const digest=(...v:string[])=>createHash('sha256').update(v.join('\0')).digest('hex')
 const request='codex-tui:'+digest('s','native-turn','msg'), id='input:'+digest('s',request,'msg')
 const row={type:'user_text',session_id:'s',turn_id:'t',source_turn_id:'native-turn',event_id:'e',part_id:'part',text:'original'}
 const ack={...observed,event_id:id,invocation_id:id,source_role:'user',source_path:'managed_dispatch',
   accepted_input_event_id:id,skill_state:'non_skill',lineage_complete:true}
 const saved={...row,msg_id:'msg',request_id:request,memory_source:ack}
 const replay={...row,resync:true,memory_source:{...observed,source_role:'user',source_path:'historical_resync',source_gap_reason:'historical_replay'}}
 expect(()=>assertReplayCompatible(saved,replay,'codex')).not.toThrow()
 for(const altered of [{text:'other'},{msg_id:'new'},{event_id:'other'},{part_id:'other'},{source_turn_id:'another-turn'},{resync:false},
   {memory_source:{...replay.memory_source,producer:'claude'}},{memory_source:{...replay.memory_source,skill_state:'non_skill'}}]){
   expect(()=>assertReplayCompatible(saved,{...replay,...altered},'codex')).toThrow()
 }
 expect(()=>assertReplayCompatible({...saved,request_id:'unrelated'},replay,'codex')).toThrow()
 expect(()=>assertReplayCompatible(replay,saved,'codex')).toThrow()
})

const desktop = { agent_type: 'codex-desktop', source: 'observer', control_mode: 'legacy_read_only' }
const completed = { type:'turn_status', session_id:'s', turn_id:'t', event_id:'e', seq:1,
  turn_status:'completed', memory_source:{...observed,source_role:'system'} }
const diagnosed = { ...completed, seq:20, memory_source:{...completed.memory_source,
  source_path:'readonly_observation', source_gap_reason:'native_metadata_unavailable'} }

test('only the registered Desktop observer may add diagnostics to a legacy unknown completion', () => {
  const original = structuredClone(completed)
  expect(() => assertReplayCompatible(completed, diagnosed, desktop)).not.toThrow()
  expect(completed).toEqual(original)
  for (const registration of ['codex', undefined, {...desktop,agent_type:'codex'}, {...desktop,source:'daemon'},
    {...desktop,control_mode:'managed'}]) {
    expect(() => assertReplayCompatible(completed, diagnosed, registration)).toThrow('replay_provenance_conflict')
  }
})

test.each([
  {source_path:'managed_dispatch'}, {source_gap_reason:'no_live_dispatch_binding'}, {producer:'opencode'},
  {source_role:'assistant'}, {session_id:'other'}, {event_id:'other'}, {turn_id:'other'}, {invocation_id:'other'},
  {sequence:'2'}, {parent_invocation_id:'root'}, {derived_from_event_ids:['root']}, {skill_state:'skill'},
  {lineage_complete:true}, {extra:'untrusted'},
])('Desktop diagnostics cannot alter evidence %j', change => {
  const raw = {...diagnosed, memory_source:{...diagnosed.memory_source,...change}}
  expect(() => assertReplayCompatible(completed, raw, desktop)).toThrow('replay_provenance_conflict')
})

test('Desktop diagnostic compatibility is directional and restricted to the same completion', () => {
  expect(() => assertReplayCompatible(diagnosed, completed, desktop)).toThrow('replay_provenance_conflict')
  for (const field of [{turn_status:'failed'}, {type:'session_meta'}]) {
    expect(() => assertReplayCompatible({...completed,...field}, {...diagnosed,...field}, desktop)).toThrow('replay_provenance_conflict')
  }
  for (const change of [{source_path:'managed_dispatch'}, {skill_state:'non_skill',lineage_complete:true}, {extra:'untrusted'}]) {
    const saved = {...completed, memory_source:{...completed.memory_source,...change}}
    expect(() => assertReplayCompatible(saved, diagnosed, desktop)).toThrow('replay_provenance_conflict')
  }
  expect(() => assertReplayCompatible(completed, {...diagnosed,turn_status:'running'}, desktop)).toThrow('replay_payload_conflict')
})

test('managed Codex duplicate historical self-link is equivalent only for the exact initial full final',()=>{
 const hash=(s:string)=>createHash('sha256').update(s).digest('hex').slice(0,16)
 const text='result',part=hash(['s','n','p','agent_text'].join('\0'))
 const original={type:'agent_text',session_id:'s',source_turn_id:'n',turn_id:'t',part_id:'p',final:true,streaming:true,
  revision:1,chunk_seq:0,byte_offset:0,text,total_bytes:6,content_hash:hash(text),
  stream_id:'codex:1:stream:agent_text:s:n:p',event_id:'codex:1:part:'+part+':final:'+hash(text)}
 const registration={agent_type:'codex',control_mode:'managed',source:'terminal'}
 const repeated={...original,resync:true,revision:2,previous_event_id:original.event_id,replace:true}
 expect(()=>assertReplayCompatible(original,repeated,registration)).not.toThrow()
 for(const change of [{text:'other'},{part_id:'other'},{revision:3},{previous_event_id:'other'},{resync:false},
   {replace:false},{message_phase:'commentary'},{secret:true},{stream_id:'other'},{source_turn_id:'other'},{memory_source:{}}])
  expect(()=>assertReplayCompatible(original,{...repeated,...change},registration)).toThrow()
 expect(()=>assertReplayCompatible(original,repeated,{...registration,source:'observer'})).toThrow()
 expect(()=>assertReplayCompatible({...original,text:undefined},{...repeated,text:undefined},registration)).toThrow()
})

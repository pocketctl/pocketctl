import {expect,test} from 'vitest'
import {summarize} from './summary.js'

const plan=(id:number,status:string,extra:Record<string,unknown>={})=>({
  id:String(id),at:new Date(id),type:'agent_plan',
  payload:{runtime:'codex',source_session_id:'s1',part_id:'list',event_id:'p'+id,revision:id,
    previous_event_id:id>1?'p'+(id-1):undefined,plan:['check','api'].map(step=>({step,status})),...extra}
})
test.each([{source_session_id:'s2',revision:1},{runtime:'other'},{part_id:'new'},{revision:1},
  {previous_event_id:undefined},{previous_event_id:'other'}, {plan:[{step:'check',status:'completed'},{step:'check',status:'completed'}]}
])('P1-09 no inferred progress for %j',extra=>{
  expect(summarize([plan(1,'pending'),plan(2,'completed',extra)],'1').entries.some(e=>e.kind==='planDone')).toBe(false)
})
test.each([{status:'cleared'},{plan:[]},{plan:[{step:'rename',status:'pending'}]},{revision:1}])('P1-09 reset %j is not continuous',extra=>{
  expect(summarize([plan(1,'pending'),plan(2,'pending',extra),plan(3,'completed')],'1').entries.some(e=>e.kind==='planDone')).toBe(false)
})
test('P1-09 two unambiguous advances linked through a revision',()=>{
  const data=summarize([plan(1,'pending'),plan(2,'in_progress'),plan(3,'completed')],'1')
  expect(data.entries.find(e=>e.kind==='planDone')?.count).toBe(2)
})

test('P2-01 separate files and edits, expose bounded objective evidence',()=>{
  const edit=(id:number,root?:string)=>({id:String(id),at:new Date(id),type:'agent_file_change',payload:{
    event_id:'f'+id,path:'src/file',cwd:root,status:'completed',change_kind:'update',change_set_id:'set'+id}})
  const failed={id:'6',type:'tool_result',at:new Date(),payload:{event_id:'bad',call_id:'c',call_meta:{outcome:'failure'},output:'fatal '+ 'x'.repeat(400)}}
  const entries=[plan(1,'pending'),plan(2,'completed'),edit(3,'/a'),edit(4,'/a'),edit(5,'/b'),failed]
  const data=summarize(entries,'1')
  expect(data).toMatchObject({fileCount:2,editCount:3,planTotal:2,planCompleted:2})
  expect(data.entries[0].text).toMatch(/^fatal /)
  expect(data.entries[0].text!.length).toBeLessThan(220)
  expect(data.entries.filter(e=>e.kind==='edit')).toHaveLength(3)
  expect(summarize([...entries,edit(7)],'1')).not.toHaveProperty('fileCount')
  expect(summarize(entries,'1',true)).not.toHaveProperty('fileCount')
})


test('P1-09 compares canonical source identities when the payload omits its source',()=>{
  const first={...plan(1,'pending',{source_session_id:undefined}),source:'A'}
  const second={...plan(2,'completed',{source_session_id:undefined}),source:'B'}
  expect(summarize([first,second],'1').entries.some(e=>e.kind==='planDone')).toBe(false)
  expect(summarize([first,{...second,source:'A'}],'1').entries.find(e=>e.kind==='planDone')?.count).toBe(2)
})

test('P1-09 does not trust a plan with duplicate names beyond the display budget',()=>{
  const rows=Array.from({length:101},(_,i)=>({step:'Step '+(i%100),status:'pending'}))
  const after=rows.map((row,i)=>i===0?{...row,status:'completed'}:row)
  const result=summarize([plan(1,'pending',{plan:rows}),plan(2,'pending',{plan:after})],'1')
  expect(result.entries.some(e=>e.kind==='planDone')).toBe(false)
  expect(result.planTotal).toBeUndefined()
})


test('P1-09 verifies all 101 steps before limiting the displayed names',()=>{
  const before=Array.from({length:101},(_,i)=>({step:'Unique '+i,status:'pending'}))
  const after=before.map(item=>({...item,status:'completed'}))
  const result=summarize([plan(1,'pending',{plan:before}),plan(2,'done',{plan:after})],'1')
  expect(result).toMatchObject({planTotal:101,planCompleted:101})
  expect(result.entries.find(e=>e.kind==='planDone')).toMatchObject({count:101})
  expect(result.entries.find(e=>e.kind==='planDone')?.details).toHaveLength(100)
})

test('P2-01 a later reissued tool call does not erase earlier failed test evidence',()=>{
  const source='logical-source'
  const invocation={call_id:'call',turn_id:'T3',tool:'commandExecution'}
  const start={id:'1',at:new Date(1),type:'tool_call',source,payload:{...invocation,
    event_id:'start',input:{command:"/bin/sh -lc 'python3 -m unittest test_refund.py'"}}}
  const output='retry limit mismatch'
  const end={id:'2',at:new Date(2),type:'tool_result',source,payload:{...invocation,
    event_id:'end',call_meta:{outcome:'failure'},streaming:true,stream_id:'tool-result',
    final:true,chunk_seq:0,byte_offset:0,total_bytes:Buffer.byteLength(output),output}}
  const later={...start,id:'3',at:new Date(3),payload:{...start.payload,event_id:'reissued'}}
  expect(summarize([start,end,later],null).entries).toContainEqual(
    expect.objectContaining({id:'2',kind:'testFailed',text:output}))
  expect(summarize([start,later,{...end,id:'4'}],null).entries).toContainEqual(
    expect.objectContaining({id:'4',kind:'commandFailed'}))
})

test('Codex JSONL exec_command preceding the matching native start preserves exact failed test evidence',()=>{
  const call={call_id:'same',turn_id:'T3'}
  const source='thread'
  const command='python3 -m unittest test_refund.py'
  const row=(id:number,type:string,payload:Record<string,unknown>)=>({
    id:String(id),at:new Date(id),source,type,payload:{...call,...payload},
  })
  const meta=(evidence_kind:string,revision=0,outcome='unknown')=>({evidence_kind,revision,outcome,invocation_id:call.call_id})
  const jsonl=(cmd:string)=>row(1,'tool_call',{event_id:'jsonl:1:2:0',tool:'exec_command',
    input:JSON.stringify({cmd,yield_time_ms:1000}),call_meta:meta('native_tool_lifecycle')})
  const native=row(2,'tool_call',{event_id:'codex:1:command:thread:turn:same:inProgress',tool:'commandExecution',
    input:{command:"/bin/sh -lc '"+command+"'"},call_meta:meta('codex_native_item')})
  const end=row(3,'tool_result',{event_id:'codex:1:command:thread:turn:same:failed',tool:'commandExecution',
    output:'retry limit mismatch',call_meta:meta('codex_native_item',1,'failure')})
  const shadow=row(4,'tool_result',{event_id:'jsonl:1:3:0',call_meta:meta('native_tool_lifecycle')})
  for(const starts of [[jsonl(command),native],[native,jsonl(command)]]) {
    const actual=summarize([...starts,end,shadow],'0').entries
    expect(actual).toEqual([expect.objectContaining({kind:'testFailed',id:'3',text:'retry limit mismatch'})])
  }
  for(const extra of [jsonl('echo '+command),jsonl(''),row(1,'tool_call',{tool:'exec_command',input:{cmd:command}})]) {
    expect(summarize([extra,native,end,shadow],'0').entries[0].kind).toBe('commandFailed')
  }
})

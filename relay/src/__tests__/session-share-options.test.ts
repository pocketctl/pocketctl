import { expect, test } from 'vitest'
import { parseSettings, projectSelection, redact } from '../session-share/selection.js'
import { ShareConflict } from '../session-share/store.js'
import { shareDetail, shareFragment } from '../session-share/render.js'

const settings = {title:' My session ',access:'self',redact:true,ttl_seconds:900,turns:[{id:'9007199254740993',version:'b'.repeat(64)}]}
test('only explicit known grants are valid and raw content requires confirmation',()=>{
  for (const ttl_seconds of [900,86400,604800]) expect(parseSettings({...settings,ttl_seconds})?.title).toBe('My session')
  for (const invalid of [{title:'  '},{access:'all'},{ttl_seconds:1},{turns:[]},{turns:[...settings.turns,...settings.turns]},{redact:false},{redact:1}])
    expect(parseSettings({...settings,...invalid})).toBeNull()
  expect(parseSettings({...settings,redact:false,confirmed:true})?.redact).toBe(false)
})
const event = (id:number,event_type:string,fields:Record<string,unknown>) => ({id,event_type,payload:{turn_id:'private-turn',...fields}})
const rows = [
  event(1,'user_text',{text:'a@example.net', extra:'hidden'}),
  event(2,'agent_text',{text:'sk-12', stream_id:'s',chunk_seq:0,byte_offset:0}),
  event(3,'agent_text',{text:'34567',stream_id:'s',chunk_seq:1,byte_offset:5,final:true}),
  event(4,'tool_call',{call_id:'c',tool:'cat',input:{token:'secret-test',file:'/Users/alice/secret'}}),
  event(5,'tool_result',{call_id:'c',output:'13812345678'}),
  event(6,'turn_status',{turn_status:'completed'}),
]
test('mask assembled streams, tool values and raw details before rendering',()=>{
  const clean = projectSelection(rows,true)
  const html = shareFragment(clean,{}) + shareDetail(clean,'raw-1',false) + shareDetail(clean,'item-4',false)
  expect(html).not.toMatch(/a@example|sk-12|34567|private-turn|secret-test|alice|13812345678|"hidden"/)
  for (const kind of ['邮箱','密钥','本机路径','手机号']) expect(html).toContain(kind+'已隐藏')
  expect(shareDetail(projectSelection(rows,false),'raw-1',false)).toContain('sk-1234567')
  expect(redact('C:\\Users\\dev\\test token=abcdef')).not.toMatch(/dev|abcdef/)
})
test('unfinished, ambiguous or mismatched events cannot be selected',()=>{
  for (const bad of [rows.slice(0,-1),[...rows,event(7,'turn_status',{turn_status:'running'})],
    [...rows,event(8,'agent_text',{actor_scope:'subagent'})],[...rows,event(9,'tool_result',{type:'session_document_chunk'})]])
    expect(()=>projectSelection(bad,true)).toThrow(ShareConflict)
})

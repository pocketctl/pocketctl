import { expect, test } from 'vitest'
import { codexReplyRows, historyPreview } from '../sessionCacheProjection'

const shared = {type:'agent_text', role:'agent', content:'相同内容', turn_id:'turn:v1:codex:one', source_turn_id:'T3',
  actor_scope:'root',flow_scope:'main',content_class:'dialogue',streaming:false}
const native = {...shared,id:'n',streamId:'codex:stream:agent_text:s:T3:A',reading_event_id:'codex:1:part:A:final:abcd'}
const rollout = {...shared,id:'r',reading_event_id:'jsonl:f:1:0'}
for (const rows of [[native,rollout],[rollout,native]]) {
  test('pair across replay and cache, first '+rows[0].id,()=>{
    const raw=[rows[0],{id:'result',type:'tool_result'},rows[1],rows[1]]
    const projected=codexReplyRows(raw)
    expect(projected.map(x=>x.id)).toEqual([rows[0].id,'result'])
    expect(projected[0].readingAlias).toBe(rows[1].reading_event_id)
    expect(raw).toHaveLength(4)
    expect(codexReplyRows(historyPreview(rows))).toHaveLength(1)
  })
}
test('two distinct same-turn parts survive, no inference from content alone',()=>{
  const b={...native,streamId:native.streamId+'B',reading_event_id:'codex:1:part:B:final:abcd'}
  const c={...rollout,reading_event_id:'jsonl:f:2:0'}
  expect(codexReplyRows([native,b,rollout,c])).toHaveLength(2)
  for(const change of [{streaming:true},{actor_scope:'child'},{source_turn_id:'T4'},{turn_id:'turn:v1:codex:two'},{streamId:''},{content:'other'}]) {
    expect(codexReplyRows([{...native,...change},rollout])).toHaveLength(2)
  }
})

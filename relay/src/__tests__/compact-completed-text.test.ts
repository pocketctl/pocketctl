import { describe, expect, test } from 'vitest'
import { compactCompletedText } from '../replay-page.js'
const part = (id: number, seq: number, text: string, offset: number, extra: Record<string, unknown> = {}) =>
  ({id, payload:{type:'agent_text',session_id:'s',turn_id:'turn',stream_id:'output',event_id:'e'+id,chunk_seq:seq,byte_offset:offset,text,streaming:true,...extra}})
const stream = [part(10,0,'你',0),part(11,1,'好',3),part(14,2,'!',6,{final:true,total_bytes:7,usage:{input_tokens:2}})]
describe('Web completed text replay', () => {
  test('retains physical boundaries, stable reading identity, UTF-8 and terminal metadata', () => {
    const result=compactCompletedText(stream,8000)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({id:14,replay_first_id:10,payload:{text:'你好!',event_id:'e14',replay_reading_event_id:'e10',chunk_seq:0,byte_offset:0,final:true,total_bytes:7,usage:{input_tokens:2}}})
    expect(stream[0].payload.text).toBe('你')
  })
  test('keeps open, interrupted, revised, incompatible and over-budget streams verbatim', () => {
    const middle = (extra:object)=>[stream[0],{...stream[1],payload:{...stream[1].payload,...extra}},stream[2]]
    for(const input of [stream.slice(0,2),middle({chunk_seq:5}),middle({byte_offset:1}),middle({turn_id:'other'}),
      middle({previous_event_id:'x'}),middle({usage:{input_tokens:1}}),middle({type:'tool_result'}),middle({unknown:true}),
      [stream[0],stream[2]], [stream[0],stream[1],{...stream[2],payload:{...stream[2].payload,total_bytes:6}}]]) {
      expect(compactCompletedText(input,8000)).toEqual(input)
    }
    expect(compactCompletedText(stream,60)).toEqual(stream)
  })
})

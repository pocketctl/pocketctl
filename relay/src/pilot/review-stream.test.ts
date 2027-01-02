import { expect,test } from 'vitest'
import { createHash } from 'node:crypto'
import { completeReviewFinal } from './review-stream.js'

const hash=(s:string)=>createHash('sha256').update(s).digest('hex').slice(0,16)
const key='codex:3:part:'+hash(['s','n','a','agent_text'].join('\0'))
const common={part_id:'a',turn_id:'t',source_turn_id:'n',stream_id:'codex:3:stream:agent_text:s:n:a',streaming:true}
const first={...common,text:'核',event_id:key+':1:'+hash('核'),revision:1}
const next={...common,text:'对',event_id:key+':2:'+hash('核对'),revision:2,previous_event_id:first.event_id,chunk_seq:1,byte_offset:3}
const end={...common,final:true,replace:true,event_id:key+':final:'+hash('核对'),revision:3,content_hash:hash('核对'),
  chunk_seq:2,previous_event_id:next.event_id,byte_offset:6,total_bytes:6}

test('only a complete native stream on the original turn can supply omitted final text',()=>{
  expect(completeReviewFinal('s','n',end,[first,next]).text).toBe('核对')
  for (const parts of [[first],[next],[next,first],[first,first,next],[first,{...next,secret:true}],
    [first,{...next,text:'准'}],[{...first,source_turn_id:'other'},next],[first,{...next,byte_offset:1}]]){
    expect(completeReviewFinal('s','n',end,parts).text).toBeUndefined()
  }
  expect(completeReviewFinal('other','n',end,[first,next]).text).toBeUndefined()
  expect(completeReviewFinal('s','n',{...end,text:'changed'},[first,next]).text).toBe('changed')
})

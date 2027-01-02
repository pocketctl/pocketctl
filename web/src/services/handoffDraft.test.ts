import { expect, test } from 'vitest'
import { draftChanges } from './handoffDraft'

const page={
  source:{daemon_id:'host',session_id:'session',row:'4',revision:'first'},
  cursor:'initial',file_review:true,
  materials:[{section:'done',event_id:'15',turn_id:'turn',request_id:'request',reviewable:true,text:'Private /example/token'}]
}
const picked={done:'15'}
const compare=(next:typeof page)=>draftChanges(page,next,picked,picked,true,'return')

test('the same selection survives unrelated events, regardless of ordering',()=>{
  expect(compare({...page,materials:[{...page.materials[0],event_id:'16'},...page.materials]})).toEqual([])
})
test('all concurrent changes are reported as fixed codes only',()=>{
  const next={...page,source:{...page.source,revision:'other'},cursor:'new',materials:[],file_review:false}
  expect(compare(next)).toEqual(['revision','cursor','materials','files'])
  expect(draftChanges(page,next,{},picked,false,'request')).toEqual(['revision','materials'])
})
test.each(['row','daemon_id','session_id'])('refuses a different %s before comparing private material',field=>{
  expect(compare({...page,source:{...page.source,[field]:field==='row'?'5':'other'}})).toEqual(['source'])
})
test.each(['text','turn_id','request_id','event_id','section','reviewable'])('tracks %s even when deselected while editing',field=>{
  const item={...page.materials[0],[field]:field==='reviewable'?false:'different'}
  expect(draftChanges(page,{...page,materials:[item]}, {},picked,true,'return')).toEqual(['materials'])
})
test('missing or ambiguous proof never counts as a matching event',()=>{
  expect(compare({...page,materials:[]})).toEqual(['materials'])
  expect(compare({...page,materials:[...page.materials,...page.materials]})).toEqual(['materials'])
  expect(compare({...page,cursor:''})).toEqual(['unverifiable'])
  expect(compare({...page,source:{...page.source,revision:''}})).toEqual(['unverifiable'])
})
test('a changed history cursor blocks passive recovery but not a deliberate request lookup',()=>{
  const next={...page,cursor:'following'}
  expect(compare(next)).toEqual(['cursor'])
  expect(draftChanges(page,next,picked,picked,true,'request')).toEqual([])
  expect(compare({...page,file_review:false})).toEqual(['files'])
})

test.each(['0','-1','1.5','01','NaN','9223372036854775808'])('rejects invalid source row %s even on both snapshots',row=>{
  const bad={...page,source:{...page.source,row}}
  expect(draftChanges(bad,bad,picked,picked,true,'request')).toEqual(['unverifiable'])
})
test('blank cursors and cross-section event collisions cannot restore edits',()=>{
  expect(compare({...page,cursor:'   '})).toEqual(['unverifiable'])
  expect(compare({...page,materials:[...page.materials,{...page.materials[0],section:'goal'}]})).toEqual(['materials'])
})

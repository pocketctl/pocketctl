import {expect,test} from 'vitest'
import {codexTurn,verifiesThread} from './native.js'
import {previewDigest} from './service.js'

test('native thread read binds one exact preview to the Relay input, not an assistant echo',async()=>{
  const text='确认内容 🌊\n'+'文'.repeat(540)
  const digest=await previewDigest(text)
  const turn=codexTurn('thread','native')
  const echo={text,request_id:'request',msg_id:'request',source_turn_id:'native',turn_id:turn,event_id:'native-input:request'}
  const item={type:'userMessage',clientId:'request',content:[{type:'text',text}]}
  const target={ID:'native',Items:[item,{...item,type:'agentMessage'}]}
  const snapshot={ID:'thread',Turns:[target]}
  const check=(data=snapshot,p=echo)=>verifiesThread(data,'thread','request',turn,digest,p)
  expect(check()).toBe(true)
  expect(check({...snapshot,Turns:[{...target,Items:[{...item,clientId:'unrelated'}]}]})).toBe(false)
  expect(check({...snapshot,Turns:[{...target,Items:[item,{...item,content:[]}]}]})).toBe(false)
  expect(check({...snapshot,ID:'another'})).toBe(false)
  expect(check({...snapshot,Turns:[target,target]})).toBe(false)
  expect(check({...snapshot,Turns:[{...target,ID:'later'}]})).toBe(false)
  for(const d of [{msg_id:'wrong'},{request_id:'wrong'},{turn_id:'previous'},
    {event_id:'123'},{text:text+' removed'},{source_turn_id:'other'}])expect(check(snapshot,{...echo,...d})).toBe(false)
})

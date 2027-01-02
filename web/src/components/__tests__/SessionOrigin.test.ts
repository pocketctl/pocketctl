import {mount,flushPromises} from '@vue/test-utils'
import {expect, test, vi} from 'vitest'
import SessionOrigin from '../SessionOrigin.vue'
import {organizationRequest} from '../../services/sessionOrganization'

vi.mock('../../services/sessionOrganization',()=>({organizationRequest:vi.fn()}))
const hit={id:'12',key:'native',type:'question_request',turn_id:'T1',request_id:'Q1',text:'one?',at:new Date().toISOString()}
const item={item_id:'original',revision:3,kind:'question',request_id:'Q1',request_turn_id:'T1',
  daemon:{id:'host'},session:{id:'s'},source_event_id:'12',source_event_key:'native',state:'open'}
const inbox=vi.hoisted(()=>({verify:vi.fn(),itemById:vi.fn(),decision:vi.fn(),submit:vi.fn(),snooze:vi.fn(),restore:vi.fn(),allowedActions:()=>[{id:'answer'}],capabilities:{value:{mode:'on'}}}))
vi.mock('../../composables/useAttentionInbox',()=>({useAttentionInbox:()=>inbox}))
test.each(['same','revision','turn','event','item','host'])('P1-05 original Q1, changed %s',async change=>{
  const q={...item,...({revision:{revision:4},turn:{request_turn_id:'T2'},event:{source_event_id:'99'},item:{item_id:'wrong'},host:{daemon:{id:'H2'}}} as any)[change]}
  inbox.submit.mockClear()
  inbox.itemById.mockReturnValue(q)
  inbox.decision.mockReturnValue({phase:'actions',item:q})
  vi.mocked(organizationRequest).mockResolvedValue({target:'12',session_id:'s',daemon_id:'host',events:[hit],state:'open'})
  const wrapper=mount(SessionOrigin,{props:{session:'s',query:'event_id=12',host:'host',writable:true,
    original:{id:'12',item_id:'original',revision:'3',request_id:'Q1',turn_id:'T1',key:'native',kind:'question',state:'open',title:'one?'}},
    global:{stubs:{teleport:true,AttentionInboxDetail:{template:'<button id="answer" @click="$emit(\'submit\',\'answer\',[[\'yes\']])">answer</button>'}}}})
  await flushPromises()
  expect(wrapper.text()).toContain('one?')
  expect(inbox.submit).not.toHaveBeenCalled()
  expect(wrapper.find('[data-open-original]').exists()).toBe(change==='same')
  if(change==='same'){
    await wrapper.get('[data-open-original]').trigger('click')
    await flushPromises()
    await wrapper.get('#answer').trigger('click')
    await flushPromises()
    expect(inbox.submit).toHaveBeenCalledWith('original','answer',[['yes']])
    await wrapper.setProps({writable:false})
    expect(wrapper.find('#answer').exists()).toBe(false)
  }
  wrapper.unmount()
})

test.each(['snooze','failed lookup','failed submit','replaced','late receipt'])('P1-05 recheck the same source after %s without replay',async action=>{
  vi.clearAllMocks()
  let current={...item}
  let available=true
  inbox.itemById.mockImplementation(()=>current)
  inbox.decision.mockImplementation(()=>available?{phase:'actions',item:current}:{phase:'syncing'})
  inbox.verify.mockResolvedValue(undefined)
  vi.mocked(organizationRequest).mockImplementation(async<T>()=>({target:'12',session_id:'s',daemon_id:'host',events:[hit],
    state:current.state,revision:String(current.revision)} as T))
  inbox.snooze.mockImplementation(async()=>{current={...item,revision:4,state:'snoozed'};return true})
  inbox.restore.mockImplementation(async()=>{current={...item,revision:5};return true})
  inbox.submit.mockImplementation(async()=>{
    if(action==='late receipt')current={...item,revision:4,state:'submitting'}
    return action==='late receipt'
  })
  const wrapper=mount(SessionOrigin,{props:{session:'s',query:'event_id=12',host:'host',writable:true,
    original:{id:'12',item_id:'original',revision:'3',request_id:'Q1',turn_id:'T1',key:'native',kind:'question',state:'open',title:'one?'}},
    global:{stubs:{teleport:true,AttentionInboxDetail:{props:['item'],template:`<div>
      <button id="answer" @click="$emit('submit','answer',[['yes']])">answer</button>
      <button id="later" @click="$emit('snooze')">later</button>
      <button v-if="item.state==='snoozed'" id="restore" @click="$emit('restore')">restore</button></div>`}}}})
  await flushPromises()
  const click=async(selector:string)=>{await wrapper.get(selector).trigger('click');await flushPromises()}
  try {
    await click('[data-open-original]')
    if(action==='snooze'){
      await click('#later')
      await click('[data-open-original]')
      await click('#restore')
      expect(inbox.snooze).toHaveBeenCalledOnce()
      expect(inbox.restore).toHaveBeenCalledOnce()
      expect(wrapper.find('[data-open-original]').exists()).toBe(true)
      expect(inbox.submit).not.toHaveBeenCalled()
    }else{
      available=action!=='failed lookup'
      await click('#answer')
      expect(wrapper.find('[data-open-original]').exists()).toBe(false)
      available=true
      if(action==='replaced')current={...item,item_id:'replacement',revision:4}
      if(action==='late receipt')current={...item,state:'resolved',revision:5}
      await click('[data-recheck-original]')
      expect(wrapper.find('[data-open-original]').exists()).toBe(!['replaced','late receipt'].includes(action))
      expect(inbox.submit).toHaveBeenCalledTimes(action==='failed lookup'?0:1)
      expect(wrapper.find('#answer').exists()).toBe(false)
      if(action==='late receipt')expect(wrapper.find('article strong').exists()).toBe(true)
    }
  } finally {wrapper.unmount()}
})

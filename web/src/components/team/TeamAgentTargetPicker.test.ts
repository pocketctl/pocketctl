import { mount } from '@vue/test-utils'
import { teamMentionTarget, type TeamMention } from '../../utils/teamMentions'
import { expect, test } from 'vitest'
import TeamAgentTargetPicker from './TeamAgentTargetPicker.vue'
import type { TeamSessionAgentBinding, TeamMember } from '../../types/team'
const agents:TeamSessionAgentBinding[]=[1,2,3].map(id=>({id:'b'+id,offer_id:'o'+id,owner_user_id:id,provider:'codex',daemon_id:'mac-'+id,state:'active',revision:1,native_session_id:null,availability:id===3?'offline':'online',read_only_question:id===1}))
const members=[1,2,3].map(id=>({user_id:id,display_label:'Lin'+id,state:'active'} as TeamMember))
function setup(){
  return mount(TeamAgentTargetPicker,{props:{text:'',modelValue:[],bindings:agents,agentLabel:id=>`Codex · Lin${id.slice(1)} · mac-${id.slice(1)}`,members,participantIds:[1,2],height:64,disabled:false,placeholder:'消息'}})
}
test('plain text and email stay in group chat, @ lists active participants and callable agents',async()=>{
  const w=setup(), input=w.get('textarea')
  for(const text of ['hello','hello@abc.com']){await input.setValue(text);expect(w.find('[role=listbox]').exists()).toBe(false)}
  await input.setValue('请@')
  expect(w.get('[role=listbox]').text()).toContain('Lin1')
  expect(w.get('[role=listbox]').text()).not.toContain('Lin3')
  expect(w.get('[role=listbox]').text()).toContain('Codex · Lin2 · mac-2')
  await input.trigger('keydown',{key:'Escape'})
  expect(w.find('[role=listbox]').exists()).toBe(false)
  await input.trigger('keydown',{key:'Enter'})
  expect(w.emitted('send')).toHaveLength(1)
})
test('selecting a member at the caret preserves the suffix without invoking an agent',async()=>{
  const w=setup(),input=w.get('textarea')
  await w.setProps({text:'请@Lin2 看一下'})
  input.element.setSelectionRange(6,6)
  await input.trigger('click')
  await input.trigger('keydown',{key:'Enter'})
  expect(w.emitted('update:text')?.at(-1)).toEqual(['请@Lin2 看一下'])
  const member = {id:'2', kind:'member' as const, token:'@Lin2', start:1}
  expect(w.emitted('update:modelValue')?.at(-1)).toEqual([[member]])
  expect(teamMentionTarget([member])).toEqual({mode:'discussion', offerIDs:[]})
  expect(w.emitted('send')).toBeUndefined()
})
test('composing Chinese never sends or selects until composition completes',async()=>{
  const w=setup(),input=w.get('textarea')
  await input.trigger('compositionstart');await input.setValue('@Lin')
  await input.trigger('keydown',{key:'Enter',isComposing:true})
  expect(w.find('[role=listbox]').exists()).toBe(false);expect(w.emitted('send')).toBeUndefined()
  await input.trigger('compositionend');expect(w.find('[role=listbox]').exists()).toBe(true)
})
test('replacing the read-only mention removes its route',async()=>{
  const w=setup(), input=w.get('textarea')
  await input.setValue('@mac-1')
  const options=w.findAll('[role=option]')
  expect(options).toHaveLength(2)
  await options[1].trigger('click')
  const text=w.emitted<[string]>('update:text')!.at(-1)![0]
  const mentions=w.emitted<[TeamMention[]]>('update:modelValue')!.at(-1)![0]
  expect(text).toContain('Codex · Lin1 · mac-1')
  expect(teamMentionTarget(mentions)).toEqual({mode:'readonly_offer',offerIDs:['o1']})
  await w.setProps({modelValue:mentions,text})
  await input.setValue('普通群聊')
  expect(w.emitted('update:modelValue')?.at(-1)).toEqual([[]])
})
test('keeps repeated mentions inline and routes once per selected agent',async()=>{
  const w=setup(), input=w.get('textarea')
  let text=''
  for (const id of [1,2,1]) {
    await input.setValue(text+'@mac-'+id)
    await w.get('[data-kind=agent]').trigger('click')
    text=w.emitted<[string]>('update:text')!.at(-1)![0]
    const mentions=w.emitted<[TeamMention[]]>('update:modelValue')!.at(-1)![0]
    await w.setProps({modelValue:mentions,text})
  }
  expect(input.element.value).toBe('@Codex · Lin1 · mac-1 @Codex · Lin2 · mac-2 @Codex · Lin1 · mac-1 ')
  expect(teamMentionTarget(w.props('modelValue')).offerIDs).toEqual(['o1','o2'])
  await input.setValue(text.replace('@Codex · Lin2 · mac-2 ', ''))
  expect(teamMentionTarget(w.emitted<[TeamMention[]]>('update:modelValue')!.at(-1)![0]).offerIDs).toEqual(['o1'])
})

test('gathers two read-only choices without offering write execution in the second mention',async()=>{
  const w=setup(),input=w.get('textarea')
  await w.setProps({bindings:agents.map(b=>({...b,read_only_question:true}))})
  let text=''
  for (const n of [1,2]) {
    await input.setValue(text+'@mac-'+n)
    if (n===2) expect(w.find('[data-kind=agent]').exists()).toBe(false)
    await w.get('[data-kind=question]').trigger('click')
    text=w.emitted<[string]>('update:text')!.at(-1)![0]
    await w.setProps({modelValue:w.emitted<[TeamMention[]]>('update:modelValue')!.at(-1)![0],text})
  }
  expect(teamMentionTarget(w.props('modelValue'))).toEqual({mode:'readonly_offer',offerIDs:['o1','o2']})
})

test('two roles on the same host target different read-only offers by default', async () => {
  const w = setup()
  const bindings = ['架构师', '评审员'].map((name, i) => ({
    ...agents[0], id: 'b' + i, offer_id: 'offer' + i, role: {name, avatar: 'layers', revision: 1},
  }))
  await w.setProps({ bindings, agentLabel: id => bindings.find(b => b.offer_id === id)!.role.name })
  const input = w.get('textarea')
  await input.setValue('@')
  const items = w.findAll('[role=option]')
  expect(items.slice(0,2).map(item => item.attributes('data-kind'))).toEqual(['question','question'])
  expect(items[1].text()).toContain('评审员')
  expect(items[1].text()).toContain('mac-1')
  await items[1].trigger('click')
  expect(w.emitted('update:modelValue')?.at(-1)).toEqual([[{kind:'question', id:'offer1', token:'@评审员', start:0}]])
})

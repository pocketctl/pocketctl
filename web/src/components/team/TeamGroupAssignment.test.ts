import { flushPromises, mount } from '@vue/test-utils'
import { expect, test, vi } from 'vitest'
import type { TeamEvent, TeamMember, TeamSession } from '../../types/team'
import TeamGroupAssignment from './TeamGroupAssignment.vue'
const request = vi.hoisted(() => vi.fn())
vi.mock('../../services/teamClient', () => ({ teamRequest: request }))
vi.mock('../../composables/useAuth', () => ({ useAuth: () => ({ user: { value: { id: 1 } } }) }))
vi.mock('../../composables/useEnv', () => ({ getRelayOrigin: () => 'http://test.local' }))

test('selects a machine grant and requires review of the saved revision before confirmation', async () => {
  const grant = {
    repository: 'team/project',
    base_sha: 'a'.repeat(40),
    grant_revision: 'f'.repeat(64),
    paths: ['web'],
    tools: ['git'],
  }
  const session = {
    id: 's',
    current_context_version: 0,
    agent_bindings: [
      {
        id: 'b',
        offer_id: 'offer',
        provider: 'codex',
        daemon_id: 'Mac-A',
        owner_user_id: 1,
        availability: 'online',
        code_workspaces: [grant],
      },
    ],
    participants: [{ user_id: 1, state: 'active' }],
  } as TeamSession
  const source = {
    id: 'post',
    team_session_id: 's',
    kind: 'member_message',
    content: 'Implement the project',
  } as TeamEvent
  const draft = {
    assignment_id: 'assignment',
    source_text: source.content,
    mode: 'independent',
    proposal: source.content,
    context_version: 0,
    references_snapshot: [],
    revision: 1,
    items: [],
  }
  request.mockImplementation(async (_url: string, opts: { method?: string; body?: Record<string, unknown> }) => ({
    assignment: opts.method === 'PATCH' ? { ...draft, ...opts.body, revision: 2 } : draft,
  }))
  const wrapper = mount(TeamGroupAssignment, {
    props: {
      session,
      source,
      members: [{ user_id: 1, role: 'admin', state: 'active', display_label: 'Lin' } as TeamMember],
      events: [source],
      actor: 1,
      canEdit: true,
    },
    global: { stubs: { ActionSelect: {template:"<span><slot/></span>"}, TeamOverlay: { template: '<div><slot/><slot name="footer"/></div>' } } },
  })
  await flushPromises()
  const select = (label: string) =>
    wrapper
      .findAll('label')
      .find((l) => l.text().startsWith(label))!
      .get('select')
  await select('怎样实施').setValue('plan')
  await select('执行工作区').setValue(grant.grant_revision)
  await wrapper
    .findAll('label')
    .find((l) => l.text() === '验收条件')!
    .get('textarea')
    .setValue('Web check')
  const button = (label: string) => wrapper.findAll('button').find((b) => b.text().startsWith(label))!
  expect(button('确认按')).toBeUndefined()
  const checks = wrapper.findAll('label').find(l=>l.text().startsWith('必需检查'))!.get('textarea')
  checks.element.value = 'unit\nintegration'
  await checks.trigger('input')
  await button('保存并核对').trigger('click')
  await flushPromises()
  expect(request.mock.calls.at(-1)?.[1].body.items[0].required_checks).toEqual(['unit','integration'])
  expect(request.mock.calls.at(-1)?.[1].body.items[0].code).toEqual({ ...grant, kind: 'develop' })
  expect(button('确认按').text()).toContain('v2')
  expect(button('确认按').attributes('disabled')).toBeUndefined()
  expect(wrapper.text()).toContain('Web check')
  expect(wrapper.find('textarea').exists()).toBe(false)
  await button('返回修改').trigger('click')
  await wrapper
    .findAll('label')
    .find((l) => l.text() === '职责')!
    .get('textarea')
    .setValue('Updated scope')
  expect(button('确认按')).toBeUndefined()
  wrapper.unmount()
})

test('shows the current delivery outcome for each confirmed item', async () => {
  const {setLocale} = (await import('../../composables/useLocale')).useLocale()
  setLocale('zh')
  const outcomes = [['accepted','已验收'], ['changes_requested','需修改'], ['pending_review','待验收']]
  request.mockResolvedValue({assignment:{assignment_id:'a',source_text:'spec',mode:'independent',proposal:'spec',context_version:0,
    references_snapshot:[],revision:2,confirmed_by:1,items:outcomes.map(([delivery_state],i)=>({item_id:String(i),offer_id:'o',
      reviewer_user_id:1,instruction:'Step '+i,acceptance:'Review',depends_on:[],required_checks:[],call_state:'completed',delivery_state,submission_version:1}))}})
  const wrapper=mount(TeamGroupAssignment,{props:{session:{id:'s',agent_bindings:[],participants:[]} as unknown as TeamSession,
    source:{id:'e',team_session_id:'s'} as TeamEvent,members:[],events:[],actor:1,canEdit:true},
    global:{stubs:{TeamOverlay:{template:'<div><slot/><slot name="footer"/></div>'}}}})
  await flushPromises()
  expect(wrapper.findAll('.review-item').map(i=>i.text())).toEqual(outcomes.map(([,label])=>expect.stringContaining(label)))
  wrapper.unmount()
})
test.each([
 ['read_access_changed','执行者的材料读取权限已变化'],
 ['source_unavailable','共享来源已不可用'],
 ['verification_unavailable','暂时无法核对共享材料'],
])('keeps the original editable assignment when material confirmation fails with %s', async (reason, message) => {
  const draft={assignment_id:'draft',source_text:'原帖',proposal:'分工方案',mode:'independent',context_version:1,revision:3,
    references_snapshot:[],items:[{item_id:'i',offer_id:'o',instruction:'核对接口',acceptance:'检查文件',reviewer_user_id:1,required_checks:[],depends_on:[]}]}
  request.mockImplementation(async (url:string) => {
    if(url.endsWith('/confirm')) throw Object.assign(new Error('upstream'),{material:{reason,affected_item_ids:['i'],affected_materials:[{reference_index:2,source_kind:'claim_version'}]}})
    return {assignment:draft}
  })
  const wrapper=mount(TeamGroupAssignment,{props:{session:{id:'s',current_context_version:1,agent_bindings:[],participants:[]} as unknown as TeamSession,
    source:{id:'p',kind:'member_message',content:'原帖'} as TeamEvent,events:[],members:[],actor:1,canEdit:true},
    global:{stubs:{TeamOverlay:{template:'<div><slot/><slot name="footer"/></div>'},ActionSelect:{template:'<span><slot/></span>'}}}})
  await flushPromises()
  const click=async(text:string)=>{await wrapper.findAll('button').find(b=>b.text().startsWith(text))!.trigger('click');await flushPromises()}
  await click('保存并核对');await click('确认按')
  const alert=wrapper.get('[role="alert"]')
  expect(alert.text()).toContain(message)
  expect(alert.text()).toContain('核对接口')
  expect(alert.text()).toContain('材料 3 · claim_version')
  expect(wrapper.get<HTMLTextAreaElement>('textarea[aria-label="定稿方案"]').element.value).toBe('分工方案')
  wrapper.unmount()
})

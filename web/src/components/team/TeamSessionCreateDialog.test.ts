import {flushPromises,mount} from '@vue/test-utils'
import {beforeEach,describe,expect,test,vi} from 'vitest'
import {createMemoryHistory,createRouter} from 'vue-router'
import TeamSessionCreateDialog from './TeamSessionCreateDialog.vue'
vi.mock('../../composables/useLocale',async()=>{const table=(await import('../../i18n/zh.json')).default as Record<string,string>;return {useLocale:()=>({locale:{value:'zh'},t:(key:string)=>table[key]||key})}})
const api=vi.hoisted(()=>({getTeamAgentCapabilities:vi.fn(),getTeamSessionDefaults:vi.fn(),createTeamContext:vi.fn(),createTeamSession:vi.fn(),getTeamContext:vi.fn(),getTeamSession:vi.fn(),listTeamAgentOffers:vi.fn(),listTeamMembers:vi.fn(),listTeamTasks:vi.fn(),setTeamSessionParticipant:vi.fn()}))
vi.mock('../../services/teamClient',()=>api)
const session={id:'created-session',team_id:'team',title:'New session',revision:1,participants:[{user_id:7,state:'active'}],agent_bindings:[]}
beforeEach(()=>{
 vi.clearAllMocks()
 api.getTeamSessionDefaults.mockResolvedValue({round_budget:3,auto_reply:true})
 api.listTeamAgentOffers.mockResolvedValue([{id:'online',owner_user_id:7,daemon_id:'mine',provider:'codex',state:'active',managed_callable:true},{id:'offline',owner_user_id:8,daemon_id:'offline',provider:'claude-code',state:'active',managed_callable:false}])
 api.listTeamMembers.mockResolvedValue([{id:'member-7',user_id:7,display_label:'Lin'},{id:'member-8',user_id:8,display_label:'Zoe'}])
 api.listTeamTasks.mockResolvedValue([{id:'open',title:'Open task',state:'open'},{id:'archived',title:'Archived task',state:'archived'}])
 api.createTeamSession.mockResolvedValue(session);api.createTeamContext.mockResolvedValue({});api.getTeamContext.mockResolvedValue(null)
 api.setTeamSessionParticipant.mockResolvedValue({...session,revision:2,participants:[...session.participants,{user_id:8,state:'active'}]})
 api.getTeamSession.mockResolvedValue({...session,revision:2,participants:[...session.participants,{user_id:8,state:'active'}]})
})
async function render(agentConfigEnabled=false){const router=createRouter({history:createMemoryHistory(),routes:[{path:'/teams',component:{template:'<div />'}},{path:'/team/:teamId/session/:id',name:'team-session',component:{template:'<div />'}}]});await router.push('/teams');await router.isReady();const wrapper=mount(TeamSessionCreateDialog,{props:{teamId:'team',agentConfigEnabled},global:{plugins:[router],stubs:{teleport:true}}});await flushPromises();return{wrapper,router}}
describe('Team shared-session creation',()=>{
 test('shows the host default and saved model and effort beside the selected Agent',async()=>{
  api.getTeamAgentCapabilities.mockResolvedValue({
   revision:'cap', default_config:{model:'first-model', reasoning_effort:'high', permission_profile:'manual'},
   models:[{id:'first-model',reasoning_efforts:['high']},{id:'second-model',reasoning_efforts:[]}],
   permission_profiles:['manual'],overridable_fields:['model','reasoning_effort'],
  })
  const {wrapper}=await render(true)
  try {
   const row=wrapper.get('.offer-choice')
   await row.get('input').setValue(true); await flushPromises()
   expect(row.get('.offer-agent').text()).toContain('first-model · 高')
   await row.get('button').trigger('click'); await flushPromises()
   await wrapper.get('select[aria-label="配置来源"]').setValue('custom')
   await wrapper.get('select[aria-label="模型"]').setValue('second-model')
   const done=wrapper.findAll('button').find(button=>button.text()==='完成')!
   await done.trigger('click'); await flushPromises()
   expect(row.get('.offer-agent').text()).toContain('second-model · 由模型决定')
   await row.get('input').setValue(false)
   expect(row.text()).not.toContain('second-model')
   await row.get('input').setValue(true)
   expect(row.text()).toContain('second-model')
   await wrapper.get('[data-testid="team-session-title"]').setValue('Model preview')
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(api.createTeamSession.mock.calls[0][1].agentConfigs.online).toEqual({mode:'custom',override:{model:'second-model',reasoning_effort:null},capability_revision:'cap'})
  } finally { wrapper.unmount() }
 })
 test('keeps creation available when the selected Agent has no configuration inventory',async()=>{
  api.getTeamAgentCapabilities.mockRejectedValue(new Error('capability_not_supported'))
  const {wrapper}=await render(true)
  try {
   const row=wrapper.get('.offer-choice')
   await row.get('input').setValue(true);await flushPromises()
   expect(row.text()).toContain('模型配置暂不可用')
   await wrapper.get('[data-testid="team-session-title"]').setValue('Host defaults')
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(api.createTeamSession.mock.calls[0][1].agentConfigs).toEqual({})
  } finally { wrapper.unmount() }
 })
 test('identifies the same member’s Codex offers by host in the selection list',async()=>{
  const codex={owner_user_id:7,provider:'codex',state:'active'}
  api.listTeamAgentOffers.mockResolvedValue([
   {...codex,id:'offer-a',daemon_id:'daemon-a',host_display_name:'Build Mac',managed_callable:true},
   {...codex,id:'offer-b',daemon_id:'daemon-b',host_display_name:'mini.local',managed_callable:false},
   {...codex,id:'offer-c',daemon_id:'legacy-daemon',managed_callable:true},
  ])
  const {wrapper}=await render()
  try{
   const rows=wrapper.findAll('.offer-choice')
   expect(rows.map(row=>row.get('span > small').text())).toEqual(['Lin · Build Mac','Lin · mini.local','Lin · legacy-daemon'])
   expect(rows[1].get('input').attributes('disabled')).toBeDefined()
   await rows[0].get('input').setValue(true)
   await wrapper.get('[data-testid="team-session-title"]').setValue('Host selection')
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(api.createTeamSession).toHaveBeenCalledWith('team',expect.objectContaining({offerIDs:['offer-a']}))
  }finally{wrapper.unmount()}
 })
 test('retains actual members, callable Agent gates and linked task selection',async()=>{
  const {wrapper,router}=await render()
  try{
   expect(wrapper.findAll('.team-form-field select option').map(option=>option.attributes('value'))).toEqual(['','open'])
   expect(wrapper.findAll('.offer-choice input')[1].attributes('disabled')).toBeDefined()
   await wrapper.get('[data-testid="team-session-title"]').setValue('New session');await wrapper.get('[data-testid="team-session-goal"]').setValue('Discuss scope')
   await wrapper.get('select').setValue('open');await wrapper.findAll('.offer-choice input')[0].setValue(true);await wrapper.findAll('.person-choice input')[1].setValue(true)
   expect(wrapper.get('button[form="team-shared-session-create-form"]').attributes('type')).toBe('submit')
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(api.createTeamSession).toHaveBeenCalledWith('team',expect.objectContaining({title:'New session',offerIDs:['online'],taskID:'open',participantUserIDs:expect.arrayContaining([8])}))
   expect(api.createTeamSession).toHaveBeenCalledWith('team',expect.objectContaining({settings:{auto_reply:true,round_budget:3,remember_reply:true}}))
   expect(api.setTeamSessionParticipant).not.toHaveBeenCalled()
   expect(api.createTeamContext).toHaveBeenCalledWith('created-session',expect.objectContaining({goal:'Discuss scope',expectedRevision:0}))
   expect(router.currentRoute.value.name).toBe('team-session')
  }finally{wrapper.unmount()}
 })
 test('retries incomplete setup without creating another session or re-adding members',async()=>{
  api.createTeamContext.mockRejectedValueOnce(new Error('Temporary failure'))
  const {wrapper,router}=await render()
  try{
   await wrapper.get('[data-testid="team-session-title"]').setValue('New session');await wrapper.get('[data-testid="team-session-goal"]').setValue('Discuss scope')
   await wrapper.findAll('.offer-choice input')[0].setValue(true);await wrapper.findAll('.person-choice input')[1].setValue(true)
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(wrapper.get('[data-testid="team-session-title"]').attributes('disabled')).toBeDefined()
   expect(wrapper.text()).toContain('重试剩余设置');expect(wrapper.text()).toContain('打开已创建的会话')
   await wrapper.get('form').trigger('submit');await flushPromises()
   expect(api.createTeamSession).toHaveBeenCalledTimes(1);expect(api.setTeamSessionParticipant).not.toHaveBeenCalled()
   expect(api.getTeamContext).toHaveBeenCalledWith('created-session');expect(api.createTeamContext).toHaveBeenCalledTimes(2)
   expect(router.currentRoute.value.name).toBe('team-session')
  }finally{wrapper.unmount()}
 })
})

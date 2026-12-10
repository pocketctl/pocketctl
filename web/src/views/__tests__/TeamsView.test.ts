import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ref } from 'vue'
import { beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../composables/useAuth', () => ({ useAuth: () => ({ user: ref({ id: 7 }) }) }))
vi.mock('../../composables/useLocale', async () => {
  const table = (await import('../../i18n/zh.json')).default as Record<string, string>
  return { useLocale: () => ({ t: (key: string, params?: Record<string, string | number>) => {
    let value = table[key] ?? key
    for (const [name, replacement] of Object.entries(params ?? {})) value = value.split(`{{${name}}}`).join(String(replacement))
    return value
  } }) }
})

const api = vi.hoisted(() => ({
  getTeamCapabilities: vi.fn(), listTeams: vi.fn(), getTeam: vi.fn(), listTeamMembers: vi.fn(),
  listTeamAgentOffers: vi.fn(), listTeamInvitations: vi.fn(), listTeamAgentCandidates: vi.fn(),
  getTeamSessionDefaults: vi.fn(), getTeamAgentCapabilities: vi.fn(),
  listTeamSessions: vi.fn(), listTeamTasks: vi.fn(), listMyTeamAgentCandidates: vi.fn(), createTeamWorkspace: vi.fn(),
}))
vi.mock('../../services/teamClient', () => api)

const teams = [
  { id: 'ctm_a', name: 'Alpha', creator_user_id: 7, state: 'active', revision: 2, member_count: 1, created_at: '', updated_at: '' },
  { id: 'ctm_b', name: 'Beta', creator_user_id: 8, state: 'active', revision: 3, member_count: 2, created_at: '', updated_at: '' },
] as const
const offlineAgent = { daemon_id: 'daemon-offline', hostname: 'Mac mini', provider: 'codex', installed: true, online: false, managed_callable: false, dispatch_supported: true, availability: 'offline', occupied_team_id: null } as const
const occupiedAgent = { ...offlineAgent, daemon_id: 'daemon-used', hostname: 'Studio', online: true, availability: 'occupied', occupied_team_id: 'ctm_other' } as const

async function render() {
  const triggerTeamCreate=ref(0)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/teams', component: { template: '<div />' } }] })
  await router.push('/teams'); await router.isReady()
  const View = (await import('../TeamsView.vue')).default
  const wrapper = mount(View, { global: { provide:{triggerTeamCreate},plugins: [router], stubs: {
    TeamTasksPanel: { name:'TeamTasksPanel',props: ['teamId'],emits:['access-denied'], template: '<div data-testid="tasks-stub">{{ teamId }}</div>' },
    TeamMembersPanel: { name: 'TeamMembersPanel', emits: ['refresh'], props: ['team'], template: '<div data-testid="members-stub">{{ team.id }}</div>' },
  } } })
  await flushPromises()
  return { wrapper, router, triggerTeamCreate }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getTeamCapabilities.mockResolvedValue({ schema_version: 1, contract_version: 'team-collaboration.v1', collaboration: true, autorun: false, memory_bridge: false, writes_enabled: true })
  api.listTeams.mockResolvedValue([...teams])
  api.getTeam.mockImplementation(async (id: string) => teams.find(team => team.id === id))
  api.listTeamMembers.mockImplementation(async (id: string) => [{ id: `member-${id}`, team_id: id, user_id: 7, display_label: `member-${id}`, state: 'active', revision: 1, joined_at: '', ended_at: null }])
  api.listTeamAgentOffers.mockResolvedValue([]); api.listTeamInvitations.mockResolvedValue([]); api.listTeamAgentCandidates.mockResolvedValue([]); api.listTeamSessions.mockResolvedValue([])
  api.listMyTeamAgentCandidates.mockResolvedValue([offlineAgent, occupiedAgent])
  api.getTeamSessionDefaults.mockResolvedValue({ auto_reply: false, round_budget: 3 })
  api.getTeamAgentCapabilities.mockResolvedValue({ default_config: { model: 'codex-model', reasoning_effort: null } })
  api.listTeamTasks.mockResolvedValue([])
  api.createTeamWorkspace.mockResolvedValue({ team: { ...teams[0], id: 'ctm_new', name: 'New team' }, warnings: [] })
})

describe('TeamsView', () => {
  test('workspace permission denial removes the cached directory and visible member data', async () => {
    const { wrapper } = await render()
    await wrapper.get('[data-testid="team-tab-members"]').trigger('click')
    api.getTeam.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }))
    wrapper.findComponent({ name: 'TeamMembersPanel' }).vm.$emit('refresh')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Alpha')
    expect(wrapper.find('[data-testid="members-stub"]').exists()).toBe(false)
    wrapper.unmount()
  })
  test('task-list access denial removes the inaccessible Team workspace',async()=>{
    const {wrapper}=await render()
    api.listTeams.mockResolvedValue([])
    wrapper.findComponent({name:'TeamTasksPanel'}).vm.$emit('access-denied')
    await flushPromises()
    expect(wrapper.find('[data-testid="tasks-stub"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Alpha')
    wrapper.unmount()
  })
  test('closing writes preserves entitled readers access to Team history',async()=>{
    api.getTeamCapabilities.mockResolvedValue({collaboration:false,reads_enabled:true,writes_enabled:false})
    const {wrapper}=await render()
    expect(wrapper.get('[data-testid="tasks-stub"]').text()).toBe('ctm_a')
    expect(wrapper.find('[data-testid="team-create-open"]').exists()).toBe(false)
    wrapper.unmount()
  })

  test.each([true, false])('creation from the team page respects agent config capability=%s', async (enabled) => {
    api.getTeamCapabilities.mockResolvedValue({ collaboration: true, writes_enabled: true, agent_config_v2: enabled })
    api.listTeamAgentOffers.mockResolvedValue([{ id: 'offer-online', provider: 'codex', daemon_id: 'daemon-online', owner_user_id: 7, state: 'active', managed_callable: true }])
    const { wrapper } = await render()
    await wrapper.get('[data-testid="team-tab-sessions"]').trigger('click')
    await wrapper.get('.sessions-panel .panel-intro button').trigger('click')
    await flushPromises()
    await wrapper.get('.offer-choice input').setValue(true)
    await flushPromises()
    expect(wrapper.findAll('.offer-choice button').map(button => button.text())).toEqual(enabled ? ['模型、思考强度与权限'] : [])
    if (enabled) {
      expect(api.getTeamAgentCapabilities).toHaveBeenCalledWith('', 'offer-online', 'ctm_a')
    } else {
      expect(api.getTeamAgentCapabilities).not.toHaveBeenCalled()
    }
    wrapper.unmount()
  })
  test('shows the access notice without loading Team data for an account that is not enabled', async () => {
    api.getTeamCapabilities.mockResolvedValue({ collaboration: false, writes_enabled: false })
    const { wrapper } = await render()
    expect(wrapper.find('[data-testid="team-disabled"]').exists()).toBe(true)
    expect(api.listTeams).not.toHaveBeenCalled()
    expect(api.getTeam).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  test('has one workspace with three internal tabs and isolates data while switching teams', async () => {
    const { wrapper } = await render()
    expect(wrapper.findAll('[role="tab"]')).toHaveLength(3)
    expect(wrapper.get('[data-testid="tasks-stub"]').text()).toBe('ctm_a')
    await wrapper.get('select[aria-label="切换团队"]').setValue('ctm_b'); await flushPromises()
    await wrapper.get('[data-testid="team-tab-members"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[data-testid="members-stub"]').text()).toBe('ctm_b')
    expect(api.listTeamMembers).toHaveBeenLastCalledWith('ctm_b')
  })

  test('loads a member workspace without requesting creator-only invitations', async () => {
    api.listTeams.mockResolvedValue([{ ...teams[1] }])
    api.listTeamInvitations.mockRejectedValue(new Error('team creator authority required'))
    const { wrapper } = await render()
    await wrapper.get('[data-testid="team-tab-members"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[data-testid="members-stub"]').text()).toBe('ctm_b')
    expect(api.listTeamMembers).toHaveBeenCalledWith('ctm_b')
    expect(api.listTeamInvitations).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('team creator authority required')
  })

  test('creates with optional invitations and an honestly labeled offline agent', async () => {
    const { wrapper } = await render()
    await wrapper.get('[data-testid="team-create-open"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[data-testid="team-create-dialog"]').text()).toContain('离线')
    expect(wrapper.get('[data-testid="team-create-dialog"]').text()).toContain('已占用')
    expect(wrapper.get('[data-testid="team-agent-daemon-used:codex"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-testid="team-create-name"]').setValue('New team')
    await wrapper.get('[data-testid="team-create-emails"]').setValue('member@example.test')
    await wrapper.get('[data-testid="team-agent-daemon-offline:codex"]').setValue(true)
    await wrapper.get('[data-testid="team-create-dialog"] form').trigger('submit'); await flushPromises()
    expect(api.createTeamWorkspace).toHaveBeenCalledWith(expect.objectContaining({
      name: 'New team', invitationEmails: ['member@example.test'], agents: [offlineAgent],
    }))
    expect(wrapper.find('[data-testid="team-create-dialog"]').exists()).toBe(false)
  })
  test('does not open the mobile creation flow when team writes are disabled', async () => {
    api.getTeamCapabilities.mockResolvedValue({collaboration:true,writes_enabled:false,sessions_enabled:true})
    const {triggerTeamCreate,wrapper}=await render()
    triggerTeamCreate.value++
    await flushPromises()
    expect(api.listMyTeamAgentCandidates).not.toHaveBeenCalled()
    wrapper.unmount()
  })

})

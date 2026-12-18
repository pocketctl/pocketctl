import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import NewSessionDialog from '../NewSessionDialog.vue'
import zh from '../../i18n/zh.json'
import en from '../../i18n/en.json'

const mobile = vi.hoisted(() => ({ enabled: false }))
vi.mock('../../composables/useResponsiveLayout', () => ({ useResponsiveLayout: () => ({ isMobile: { value: mobile.enabled } }) }))

const quota = vi.hoisted(() => ({ account: 1, value: undefined as any, current: undefined as any, api: vi.fn(async () => ({ ok: false, data: null as any })) }))
vi.mock('../../composables/useAuth', () => ({ useAuth: () => ({ apiGetAuth: quota.api, user: { value: { id: quota.account } } }) }))

const ws = vi.hoisted(() => ({
  send: vi.fn(),
  connect: vi.fn(),
  handlers: new Map<string, (message: any) => void>(),
}))

vi.mock('../../composables/useWebSocket', () => ({
  useWebSocket: () => ({
    connected: () => true,
    connect: ws.connect,
    send: ws.send,
    onEvent: (type: string, handler: (message: any) => void) => {
      ws.handlers.set(type, handler)
      return () => ws.handlers.delete(type)
    },
  }),
}))

vi.mock('../../composables/useLocale', () => ({
  useLocale: () => ({ t: (key: string) => key }),
}))

vi.mock('../../composables/useQuota', async () => {
  const { ref } = await import('vue')
  return {
    useQuota: () => {
      quota.current ??= ref(quota.value)
      quota.current.value = quota.value
      return {
      concurrentSessions: quota.current,
      applyQuotaPayload: (data: any) => { quota.current.value = data.quota.resources.concurrent_sessions },
      quotaReached: () => !!quota.current.value && quota.current.value.limit !== null && quota.current.value.used + (quota.current.value.reserved || 0) >= quota.current.value.limit,
    } },
  }
})

const routerPush = vi.fn()
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
}))

describe('NewSessionDialog permission serialization', () => {
  test.each([false,true])('DSH creation cards serialize default model effort and native permission (mobile=%s)', async isMobile => {
    mobile.enabled=isMobile
    const wrapper=mount(NewSessionDialog,{props:{daemons:[{daemon_id:'daemon-1',daemon_online:true}]},global:{stubs:{Teleport:true}}})
    await wrapper.findAll('button.agent-pill').find(b=>b.text()==='DeepSeek Harness')!.trigger('click')
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'dsh',models:[{alias:'p/flash',name:'Flash',is_default:true,supported_reasoning_efforts:['off','low','high','max']}],permission_mutable_modes:['read-only','workspace-write']})
    await nextTick()
    await wrapper.findAll('.selection-row')[0]!.trigger('click')
    await wrapper.findAll('.effort-choices button').find(b=>b.text()==='max')!.trigger('click')
    await wrapper.find('.selection-panel .done').trigger('click')
    await wrapper.findAll('.selection-row')[1]!.trigger('click')
    expect(wrapper.find('.selection-panel').text()).not.toContain('danger-full-access')
    await wrapper.findAll('.selection-panel .choice')[1]!.trigger('click')
    await wrapper.find('.selection-panel .done').trigger('click')
    await wrapper.find('.btn-start').trigger('click')
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({type:'session_create',agent:'dsh',model:'p/flash',effort:'max',permission:{agent:'dsh',preset:'read-only'},worktree:undefined}))
    wrapper.unmount()
  })

  test('DSH blocks creation until connected and recovers after retry', async () => {
    const wrapper = mount(NewSessionDialog, {props:{daemons:[{daemon_id:'daemon-1',daemon_online:true}]}})
    await wrapper.findAll('button.agent-pill').find(b=>b.text()==='DeepSeek Harness')!.trigger('click')
    expect(wrapper.get('.btn-start').attributes('disabled')).toBeDefined()
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'dsh',reason:'dsh_not_configured'})
    await nextTick()
    expect(wrapper.text()).toContain('new_session.dsh_not_configured')
    await wrapper.get('.btn-start').trigger('click')
    expect(ws.send.mock.calls.some(([msg])=>msg.type==='session_create')).toBe(false)
    await wrapper.get('[role="alert"] button').trigger('click')
    expect(ws.send).toHaveBeenLastCalledWith(expect.objectContaining({type:'list_models',agent:'dsh'}))
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'dsh',models:[{alias:'p/model',name:'Model'}],permission_mutable_modes:['read-only']})
    await nextTick()
    expect(wrapper.get('.btn-start').attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('new_session.dsh_not_configured')
    wrapper.unmount()
  })

  test('disables forbidden permissions and keeps default-model effort options scoped to host capabilities', async () => {
    const wrapper=mount(NewSessionDialog,{props:{daemons:[{daemon_id:'daemon-1',daemon_online:true}]}})
    await wrapper.findAll('button.agent-pill')[1].trigger('click')
    ws.handlers.get('codex_home_list')?.({daemon_id:'daemon-1',codex_homes:[{id:'primary',label:'Primary'}]})
    await nextTick()
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'codex',models:[{alias:'default',name:'Default',supported_reasoning_efforts:['high']}],creation_capabilities:{version:1,supported:true,managed_runtime:true,default_model:'default',permission_presets:['request_approval','custom'],approval_policies:['on-request'],sandbox_modes:['read-only','workspace-write']}})
    await nextTick()
    expect(wrapper.get('.permission-field option[value="full_access"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('.codex-effort-field select').findAll('option').map(option=>option.attributes('value'))).toEqual(['','high'])
    await wrapper.get('.permission-field select').setValue('custom')
    expect(wrapper.get('.permission-custom-grid select').findAll('option').map(option=>option.attributes('value'))).toEqual(['on-request'])
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'codex',models:[],creation_capabilities:{version:1,supported:false,managed_runtime:false,permission_presets:[],approval_policies:[],sandbox_modes:[]}})
    await nextTick()
    expect(wrapper.get('.btn-start').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  test('uses host model effort capabilities and sends the selected effort with native permissions', async () => {
    const wrapper = mount(NewSessionDialog, { props: { daemons: [{ daemon_id:'daemon-1', daemon_online:true, hostname:'host' }] } })
    await wrapper.findAll('button.agent-pill')[1].trigger('click')
    ws.handlers.get('codex_home_list')?.({ daemon_id:'daemon-1',codex_homes:[{id:'primary',label:'primary',primary:true}] })
    await nextTick()
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'codex',models:[
      {alias:'reasoning',name:'Reasoning model',supported_reasoning_efforts:['low','high'],default_reasoning_effort:'low'},
      {alias:'limited',name:'Limited model',supported_reasoning_efforts:['low']},
    ]})
    await nextTick()
    await wrapper.get('.model-field select').setValue('reasoning')
    expect(wrapper.get('button.agent-pill[aria-pressed="true"]').text()).toBe('Codex CLI')
    expect(wrapper.get('.codex-effort-field select').findAll('option').map(option=>option.attributes('value'))).toEqual(['','low','high'])
    await wrapper.get('.codex-effort-field select').setValue('high')
    await wrapper.get('.btn-start').trigger('click')
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({type:'session_create',agent:'codex',model:'reasoning',effort:'high',codex_home_id:'primary',permission:expect.objectContaining({agent:'codex'})}))
    wrapper.unmount()
  })

  test('clears effort when switching to a model with different capabilities', async () => {
    const wrapper = mount(NewSessionDialog, { props: { daemons:[{daemon_id:'daemon-1',daemon_online:true}] } })
    await wrapper.findAll('button.agent-pill')[1].trigger('click')
    ws.handlers.get('codex_home_list')?.({daemon_id:'daemon-1',codex_homes:[{id:'primary',label:'primary',primary:true}]})
    await nextTick()
    ws.handlers.get('model_list')?.({daemon_id:'daemon-1',agent:'codex',models:[{alias:'a',name:'A',supported_reasoning_efforts:['high']},{alias:'b',name:'B',supported_reasoning_efforts:['low']}]})
    await nextTick()
    await wrapper.get('.model-field select').setValue('a')
    await wrapper.get('.codex-effort-field select').setValue('high')
    await wrapper.get('.model-field select').setValue('b')
    expect((wrapper.get('.codex-effort-field select').element as HTMLSelectElement).value).toBe('')
    expect(wrapper.get('.codex-effort-field select').findAll('option').map(option=>option.attributes('value'))).toEqual(['','low'])
    wrapper.unmount()
  })
  beforeEach(() => {
    mobile.enabled = false
    quota.value = undefined
    localStorage.clear()
    ws.send.mockClear()
    ws.connect.mockClear()
    ws.handlers.clear()
    routerPush.mockClear()
    vi.stubGlobal('crypto', { randomUUID: () => 'request-1' })
  })

  afterEach(() => vi.unstubAllGlobals())

  test.each(['model-field', 'codex-effort-field', 'permission-field'])(
    'retains the dialog and requires explicit consent after using the %s menu',
    async field => {
      const wrapper = mount(NewSessionDialog, {
        attachTo: document.body,
        props: { daemons: [{ daemon_id: 'mac', daemon_online: true, hostname: 'macmini' }] },
      })
      try {
        await wrapper.findAll('.agent-pill')[1]!.trigger('click')
        ws.handlers.get('codex_home_list')?.({ daemon_id: 'mac', codex_homes: [{ id: 'primary', primary: true }] })
        ws.handlers.get('model_list')?.({ daemon_id: 'mac', agent: 'codex',
          models: [{ alias: 'reasoning', name: 'Reasoning', is_default: true, supported_reasoning_efforts: ['high'] }] })
        await flushPromises()
        await wrapper.get('textarea').setValue('keep this draft')
        await wrapper.get('.' + field + ' .action-select-trigger').trigger('click')
        const menu = wrapper.get('[role="listbox"]')
        expect(menu.element.parentElement).not.toBe(wrapper.get('.modal-dialog').element)
        await menu.findAll('[role="option"]')[1]!.trigger('click')
        const creates = () => ws.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'session_create')
        await wrapper.get('.btn-start').trigger('click')
        expect(wrapper.get('.modal-body[role="status"]').text()).toContain('new_session.creating')
        expect(creates()).toHaveLength(1)
        expect(creates()[0].force).toBeUndefined()
        ws.handlers.get('session_create_failed')?.({ request_id: creates()[0].request_id,
          daemon_id: 'mac', reason: 'cwd_in_use', error: 'directory already in use' })
        await nextTick()
        const alert = wrapper.get('.modal-error[role="alert"]')
        expect(alert.text()).toContain('new_session.failed_cwd_in_use_desc')
        expect(alert.text()).toContain('new_session.advice_cwd_in_use')
        expect(alert.get('details').text()).toContain('directory already in use')
        expect(wrapper.get('textarea').element.value).toBe('keep this draft')
        expect(wrapper.get('.btn-start').attributes('disabled')).toBeDefined()
        await wrapper.get('.cwd-in-use-confirm input').setValue(true)
        expect(creates()).toHaveLength(1)
        await wrapper.get('.btn-start').trigger('click')
        expect(creates()).toHaveLength(2)
        expect(creates()[1]).toMatchObject({ agent: 'codex', force: true, prompt: 'keep this draft' })
        ws.handlers.get('session_created')?.({ request_id: creates()[1].request_id, daemon_id: 'mac', session_id: 'done' })
        expect(wrapper.emitted('close')).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    },
  )

  test.each(['cwd', 'host', 'worktree', 'agent', 'dismiss'])('does not reuse force consent after changing %s', async change => {
    const daemons = ['one', 'two'].map(daemon_id => ({ daemon_id, daemon_online: true }))
    const w = mount(NewSessionDialog, { props: { daemons, preSelectedDaemonId: 'one' } })
    await w.get('.btn-start').trigger('click')
    ws.handlers.get('session_create_failed')?.({ request_id: 'request-1', reason: 'cwd_in_use' })
    await nextTick()
    await w.get('.cwd-in-use-confirm input').setValue(true)
    if (change === 'cwd') await w.get('.dir-input input').setValue('/new')
    if (change === 'host') await w.findAll('.host-option')[1]!.trigger('click')
    if (change === 'agent') await w.findAll('.agent-pill')[2]!.trigger('click')
    if (change === 'dismiss') await w.get('.err-close').trigger('click')
    if (change === 'worktree') {
      await w.get('.advanced-toggle').trigger('click')
      await w.findAll('.advanced-body input')[1]!.setValue(true)
    }
    expect(w.find('.modal-error').exists()).toBe(false)
    expect(w.find('.cwd-in-use-confirm').exists()).toBe(false)
    await w.get('.btn-start').trigger('click')
    const commands = ws.send.mock.calls.map(([m]) => m).filter(m => m.type === 'session_create')
    expect(commands).toHaveLength(2)
    expect(commands[1].force).toBeUndefined()
    w.unmount()
  })

  test.each(['no_cli', 'bad_cwd', 'cwd_not_authorized', 'invalid_permission', 'unsupported_effort',
    'start_fail', 'concurrent_session_quota_exceeded', 'invalid_project', 'codex_managed_required',
    'codex_project_skills_invalid', 'remote_permission_denied', 'unsupported_agent', 'observer_read_only',
    'demo_read_only', 'quota_grant_invalid', 'quota_reservation_binding_conflict', 'session_unavailable', 'unrecognized'])(
    'shows a reason and a suggested correction for %s without resending', async reason => {
      const w = mount(NewSessionDialog, { props: { daemons: [{ daemon_id: 'one', daemon_online: true }] } })
      await w.get('.btn-start').trigger('click')
      ws.handlers.get('session_create_failed')?.({ request_id: 'request-1', reason, error: '<b>diagnostic</b>' })
      await nextTick()
      const alert = w.get('.modal-error[role="alert"]')
      for (const selector of ['.err-desc', '.err-advice']) {
        const key = alert.get(selector).text()
        expect(key.includes('_unknown')).toBe(reason === 'unrecognized')
        for (const copy of [zh, en]) expect((copy as Record<string, string>)[key]).toBeTruthy()
      }
      expect(alert.get('details').text()).toContain('<b>diagnostic</b>')
      expect(alert.find('b').exists()).toBe(false)
      expect(w.find('.cwd-in-use-confirm').exists()).toBe(false)
      expect(ws.send.mock.calls.filter(([msg]) => msg.type === 'session_create')).toHaveLength(1)
      w.unmount()
    },
  )

  test('does not bind a previous directory conflict to the default draft on reopen', async () => {
    const props = { daemons: [{ daemon_id: 'mac', daemon_online: true }] }
    let w = mount(NewSessionDialog, { props })
    await w.get('.dir-input input').setValue('/original')
    await w.get('.btn-start').trigger('click')
    w.unmount()
    localStorage.setItem('pocketctl_cwd:mac:claude-code', '/other')
    w = mount(NewSessionDialog, { props })
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_create_status', request_id: 'request-1' }))
    ws.handlers.get('session_create_failed')?.({ request_id: 'request-1', reason: 'cwd_in_use' })
    await nextTick()
    expect(w.get('.err-desc').text()).toBe('new_session.failed_previous_cwd_desc')
    expect(w.find('.cwd-in-use-confirm').exists()).toBe(false)
    expect(w.find('.err-detail').exists()).toBe(false)
    expect(ws.send.mock.calls.filter(([m]) => m.type === 'session_create')).toHaveLength(1)
    w.unmount()
  })

  test('keeps the draft and explains a failed send without claiming that the host is offline', async () => {
    const w = mount(NewSessionDialog, { props: { daemons: [{ daemon_id: 'mac', daemon_online: true }] } })
    await w.get('textarea').setValue('draft')
    ws.send.mockReturnValueOnce(false)
    await w.get('.btn-start').trigger('click')
    expect(w.get('.err-desc').text()).toBe('new_session.failed_connection_desc')
    expect(w.get('textarea').element.value).toBe('draft')
    expect(w.get('.btn-start').attributes('disabled')).toBeUndefined()
    w.unmount()
  })

  test('keeps the original request after timeout and dialog reopen, and ignores unrelated receipts', async () => {
    vi.useFakeTimers()
    const props = { daemons: [{ daemon_id: 'daemon-1', daemon_online: true }], projectId: 'p1' }
    let wrapper = mount(NewSessionDialog, { props })
    try {
      await wrapper.get('textarea').setValue('private initial prompt')
      await wrapper.get('.btn-start').trigger('click')
      const command = ws.send.mock.calls.find(([m]) => m.type === 'session_create')![0]
      ws.handlers.get('session_created')?.({ session_id: 'unrelated', daemon_id: 'daemon-1' })
      ws.handlers.get('session_created')?.({ session_id: 'other-host', request_id: command.request_id, daemon_id: 'daemon-2' })
      ws.handlers.get('session_id_changed')?.({ session_id: 'other-session' })
      ws.handlers.get('error')?.({ error: 'unrelated failure' })
      expect(routerPush).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(wrapper.text()).toContain('new_session.result_pending')
      expect(ws.send.mock.calls.some(([m]) => m.type === 'abort_create')).toBe(false)
      const stored = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
      expect(stored().map(key => localStorage.getItem(key)).join()).not.toContain('private initial prompt')
      wrapper.unmount()

      quota.account = 2
      wrapper = mount(NewSessionDialog, { props })
      expect(wrapper.find('textarea').exists()).toBe(true)
      wrapper.unmount()
      quota.account = 1
      wrapper = mount(NewSessionDialog, { props: { ...props, projectId: 'p2' } })
      expect(wrapper.find('textarea').exists()).toBe(true)
      wrapper.unmount()
      wrapper = mount(NewSessionDialog, { props })
      expect(ws.send).toHaveBeenCalledWith({
        type: 'session_create_status', request_id: command.request_id, daemon_id: 'daemon-1', project_id: 'p1'
      })
      ws.handlers.get('session_create_pending')?.({ request_id: command.request_id, reason: 'request_unknown' })
      await nextTick()
      await wrapper.get('.btn-start').trigger('click')
      expect(ws.send.mock.calls.filter(([m]) => m.type === 'session_create')).toHaveLength(1)
      ws.handlers.get('session_created')?.({ request_id: command.request_id, daemon_id: 'daemon-1', session_id: 'real' })
      expect(routerPush).toHaveBeenCalledWith({ path: '/session/real', query: { host: 'daemon-1' } })
      expect(stored().some(key => key.startsWith('pocketctl-create:'))).toBe(false)
    } finally {
      quota.account = 1
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  test('reopens a multi-host workspace on the original offline host and project', async () => {
    const hosts = [{ daemon_id: 'first', daemon_online: true }, { daemon_id: 'second', daemon_online: true }]
    localStorage.setItem('pocketctl_relay_url', 'ws://localhost/primary')
    let wrapper = mount(NewSessionDialog, { props: { daemons: hosts, preSelectedDaemonId: 'second', projectId: 'p2' } })
    await wrapper.get('.btn-start').trigger('click')
    const command = ws.send.mock.calls.find(([msg]) => msg.type === 'session_create')![0]
    wrapper.unmount()
    localStorage.setItem('pocketctl_relay_url', 'ws://localhost/another-relay')
    wrapper = mount(NewSessionDialog, { props: { daemons: hosts, preSelectedDaemonId: 'second', projectId: 'p2' } })
    expect(wrapper.find('textarea').exists()).toBe(true)
    wrapper.unmount()
    localStorage.setItem('pocketctl_relay_url', 'ws://localhost/primary')
    ws.send.mockClear()
    wrapper = mount(NewSessionDialog, { props: { daemons: [hosts[0], { ...hosts[1], daemon_online: false }] } })
    expect(ws.send).toHaveBeenCalledWith({ type: 'session_create_status', request_id: command.request_id, daemon_id: 'second', project_id: 'p2' })
    ws.handlers.get('session_create_failed')?.({ request_id: command.request_id, daemon_id: 'second', reason: 'daemon_offline', dispatched: false })
    await nextTick()
    expect(wrapper.text()).toContain('new_session.failed_offline_desc')
    expect(wrapper.find('textarea').exists()).toBe(true)
    wrapper.unmount()
  })

  test('requires a separate intent after an ambiguous legacy failure', async () => {
    let serial = 0
    vi.stubGlobal('crypto', { randomUUID: () => `request-${++serial}` })
    const wrapper = mount(NewSessionDialog, { props: { daemons: [{ daemon_id: 'host', daemon_online: true }] } })
    await wrapper.get('.btn-start').trigger('click')
    const first = ws.send.mock.calls.find(([msg]) => msg.type === 'session_create')![0]
    ws.handlers.get('session_create_failed')?.({ request_id: first.request_id, reason: 'timeout' })
    await nextTick()
    expect(wrapper.text()).toContain('new_session.result_pending')
    await wrapper.get('.btn-cancel').trigger('click')
    await wrapper.get('.btn-start').trigger('click')
    const requests = ws.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'session_create')
    expect(requests).toHaveLength(2)
    expect(requests[1].request_id).not.toBe(first.request_id)
    wrapper.unmount()
  })

  test('mobile project selection is included in the existing create command', async () => {
    mobile.enabled = true
    const wrapper = mount(NewSessionDialog, { props: {
      daemons: [{daemon_id:'mobile-host',daemon_online:true}], projectId:'project-one',
      projects:[{id:'project-one',name:'One'},{id:'project-two',name:'Two'}],
    } })
    await flushPromises()
    expect((wrapper.get('.mobile-create-project select').element as HTMLSelectElement).value).toBe('project-one')
    await wrapper.get('.mobile-create-project select').setValue('project-two')
    await wrapper.get('.btn-start').trigger('click')
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({type:'session_create',daemon_id:'mobile-host',project_id:'project-two'}))
    wrapper.unmount()
  })

  test('offers Codex CLI only and sends the codex wire value', async () => {
    const wrapper = mount(NewSessionDialog, {
      props: {
        daemons: [{ daemon_id: 'daemon-1', daemon_online: true, hostname: 'host' }],
      },
    })

    const agentButtons = wrapper.findAll('button.agent-pill')
    expect(agentButtons.map(button => button.text())).toEqual(['Claude Code', 'Codex CLI', 'OpenCode', 'DeepSeek Harness', 'ZCode Runtime'])
    expect(wrapper.text()).not.toContain('Codex Desktop')

    await agentButtons[1].trigger('click')
    const homeRequest = ws.send.mock.calls.map(([message]) => message)
      .find(message => message.type === 'list_codex_homes')
    expect(homeRequest).toBeTruthy()
    ws.handlers.get('codex_home_list')?.({
      type: 'codex_home_list', daemon_id: 'daemon-1', request_id: homeRequest!.request_id,
      codex_homes: [
        { id: 'codex-home-primary', label: '~/.codex', primary: true },
        { id: 'codex-home-a', label: '~/.codex-a' },
      ],
    })
    await nextTick()
    expect(wrapper.find('select.input-field').exists()).toBe(true)
    await wrapper.find('button.btn-start').trigger('click')

    const createMessages = ws.send.mock.calls
      .map(([message]) => message)
      .filter(message => message.type === 'session_create')
    expect(createMessages).toHaveLength(1)
    expect(createMessages[0].agent).toBe('codex')
    expect(createMessages[0].codex_home_id).toBe('codex-home-primary')
    expect(createMessages.some(message => message.agent === 'codex-desktop')).toBe(false)
    wrapper.unmount()
  })

  test.each(['codex-desktop', 'zcode', 'unknown-agent'])(
    'rejects programmatic selection and forged create payload for %s',
    async (agent) => {
      const wrapper = mount(NewSessionDialog, {
        props: {
          daemons: [{ daemon_id: 'daemon-1', daemon_online: true, hostname: 'host' }],
        },
      })
      const vm = wrapper.vm as any
      ws.send.mockClear()

      vm.selectAgent(agent)
      await nextTick()
      expect(vm.form.agent).toBe('claude-code')
      expect(ws.send.mock.calls.map(([message]) => message)).not.toContainEqual(
        expect.objectContaining({ type: 'list_models', agent }),
      )

      vm.form.agent = agent
      await nextTick()
      expect(wrapper.get('button.btn-start').attributes('disabled')).toBeDefined()
      vm.startSession()

      expect(ws.send.mock.calls.map(([message]) => message.type)).not.toContain('session_create')
      wrapper.unmount()
    },
  )

  test('omits permission after switching from Claude to OpenCode', async () => {
    const wrapper = mount(NewSessionDialog, {
      props: {
        daemons: [{ daemon_id: 'daemon-1', daemon_online: true, hostname: 'host' }],
      },
    })

    const permission = wrapper.find('select.input-field')
    await permission.setValue('plan')

    const agentButtons = wrapper.findAll('button.agent-pill')
    await agentButtons[2].trigger('click')
    expect(wrapper.find('select.input-field').exists()).toBe(false)

    await agentButtons[0].trigger('click')
    const restoredClaudePermission = wrapper.find('select.input-field')
    expect(restoredClaudePermission.element).toBeInstanceOf(HTMLSelectElement)
    expect((restoredClaudePermission.element as HTMLSelectElement).value).toBe('manual')

    await wrapper.find('button.btn-start').trigger('click')
    const claudeCreateMessage = ws.send.mock.calls.map(([message]) => message)
      .find(message => message.type === 'session_create' && message.agent === 'claude-code')
    expect(JSON.parse(JSON.stringify(claudeCreateMessage))).toMatchObject({
      agent: 'claude-code',
      permission: { agent: 'claude-code', mode: 'manual' },
    })

    ws.handlers.get('session_create_failed')?.({ request_id: 'request-1', reason: 'start_fail' })
    await nextTick()

    await agentButtons[2].trigger('click')
    ws.handlers.get('model_list')?.({
      daemon_id: 'daemon-1', agent: 'opencode',
      models: [{ alias: 'opencode/deepseek-v4-flash-free', name: 'DeepSeek V4 Flash Free' }],
    })
    await nextTick()
    await wrapper.find('select.model-select').setValue('opencode/deepseek-v4-flash-free')
    await wrapper.find('button.btn-start').trigger('click')

    const opencodeCreateMessage = ws.send.mock.calls.map(([message]) => message)
      .find(message => message.type === 'session_create' && message.agent === 'opencode')
    expect(opencodeCreateMessage).toBeDefined()
    expect(JSON.parse(JSON.stringify(opencodeCreateMessage))).not.toHaveProperty('permission')
    expect(opencodeCreateMessage.model).toBe('opencode/deepseek-v4-flash-free')

    wrapper.unmount()
  })

  test('creates managed ZCode with its dedicated wire identity and no forged permission', async () => {
    const wrapper = mount(NewSessionDialog, {
      props: { daemons: [{ daemon_id: 'daemon-1', daemon_online: true, hostname: 'host' }] },
    })
    const zcode = wrapper.findAll('button.agent-pill').find(button => button.text() === 'ZCode Runtime')
    expect(zcode).toBeDefined()
    await zcode!.trigger('click')
    expect((wrapper.vm as any).form.agent).toBe('zcode-managed')
    expect(wrapper.find('.permission-field').exists()).toBe(false)
    await wrapper.find('button.btn-start').trigger('click')
    const create = ws.send.mock.calls.map(([message]) => message)
      .find(message => message.type === 'session_create' && message.agent === 'zcode-managed')
    expect(create).toBeDefined()
    expect(JSON.parse(JSON.stringify(create))).not.toHaveProperty('permission')
    wrapper.unmount()
  })
})

test('host and agent model replies cannot cross tabs; host-scoped cwd and offline creation', async () => {
 localStorage.clear();ws.handlers.clear();ws.send.mockClear()
 const hosts=[{daemon_id:'d1',daemon_online:true},{daemon_id:'d2',daemon_online:true}]
 const w=mount(NewSessionDialog,{props:{daemons:hosts,preSelectedDaemonId:'d1'}})
 const vm=w.vm as any
 ws.handlers.get('model_list')?.({daemon_id:'d2',agent:'claude-code',models:[{alias:'wrong',name:'Wrong'}]})
 await nextTick();expect(w.text()).not.toContain('Wrong')
 vm.form.cwd='/home/one';vm.startSession()
 expect(localStorage.getItem('pocketctl_cwd:d1:claude-code')).toBe('/home/one')
 ws.handlers.get('session_create_failed')?.({request_id:ws.send.mock.calls.find(([m])=>m.type==='session_create')![0].request_id,reason:'start_fail'});await nextTick()
 vm.selectHost(hosts[1]);await nextTick();expect(vm.form.cwd).toBe('~/');expect(vm.form.model).toBe('')
 await w.setProps({daemons:[hosts[0],{...hosts[1],daemon_online:false}]})
 expect(w.get('button.btn-start').attributes('disabled')).toBeDefined();w.unmount()
})


test.each([
  [{ used: 1, reserved: 1, limit: 3, over_limit: false }, '2/3', false],
  [{ used: 2, reserved: 1, limit: 3, over_limit: false }, '3/3', true],
  [{ used: 4, reserved: 2, limit: null, over_limit: false }, '6/∞', false],
])('preserves concurrent quota outside the scrolling form: %j', async (value, count, reached) => {
  quota.value = value
  const w = mount(NewSessionDialog, { props: { daemons: [{ daemon_id: 'quota-host', daemon_online: true }] } })
  const banner = w.get('.quota-banner')
  expect(banner.get('strong').text()).toBe(count)
  expect(banner.text().includes('sync.newLimit')).toBe(reached)
  expect(w.get('button.btn-start').attributes('disabled') !== undefined).toBe(reached)
  expect(banner.element.closest('.modal-body')).toBeNull()
  expect(banner.element.closest('.modal-dialog')).not.toBeNull()
  if (reached) {
    ws.send.mockClear()
    await w.get('button.btn-start').trigger('click')
    expect(ws.send.mock.calls.some(([m]) => m.type === 'session_create')).toBe(false)
  }
  w.unmount(); quota.value = undefined
})


test('fetches quota when opening a fresh dialog instead of hiding an empty banner', async () => {
  quota.value = undefined
  quota.api.mockResolvedValueOnce({ ok: true, data: { quota: { resources: {
    bound_hosts: { used: 1, limit: 2 }, concurrent_sessions: { used: 1, reserved: 1, limit: 4, over_limit: false },
  } } } })
  const w = mount(NewSessionDialog, { props: { daemons: [] } })
  expect(w.find('.quota-banner').exists()).toBe(true)
  await flushPromises()
  expect(quota.api).toHaveBeenCalledWith('/api/user/profile')
  expect(w.get('.quota-banner strong').text()).toBe('2/4')
  w.unmount()
})
test('shows an unavailable state and retry when quota cannot be loaded', async () => {
  quota.value = undefined
  const w = mount(NewSessionDialog, { props: { daemons: [] } })
  await flushPromises()
  expect(w.get('.quota-banner').text()).toContain('quota.load_failed')
  expect(w.find('.quota-banner strong').exists()).toBe(false)
  expect(w.find('.quota-retry').exists()).toBe(true)
  w.unmount()
})

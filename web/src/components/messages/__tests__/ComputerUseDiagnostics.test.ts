import { mount } from '@vue/test-utils'
import { effectScope, reactive, ref } from 'vue'
import { expect, test, vi } from 'vitest'
import { useComputerUseDiagnostics } from '../../../composables/useComputerUseDiagnostics'
import ComputerUseDiagnostics from '../ComputerUseDiagnostics.vue'
import ComputerUseStatus from '../ComputerUseStatus.vue'
import { useLocale } from '../../../composables/useLocale'

test('runtime checks accept only matching private reports and confirm before creating an empty session', async () => {
  const id = ref('one')
  const connected = ref(true)
  const sent: any[] = []
  const open = vi.fn()
  const scope = effectScope()
  const d = scope.run(() => useComputerUseDiagnostics({
    session:()=>id.value, scope:()=>id.value, connected:()=>connected.value, writable:()=>true, idle:()=>true,
    send:cmd=>{sent.push(cmd);return true}, open,
  }))!
  const wrapper = mount(ComputerUseDiagnostics, {props:{diagnostics:reactive(d),canRetry:true,busy:false}})
  try {
    await wrapper.get('button').trigger('click')
    d.request()
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('computer_use_check')
    const reply = {type:'computer_use_report',session_id:'one',request_id:sent[0].request_id,
      computer_use_report:{generation:'42',home:'match',origin:'terminal',plugin:'ready',
      plugin_version:'private',codex_version:'0.177.3',last:'desktop_pipe_failed',token:'private',can_retry:true}}
    d.receive({...reply,request_id:'old'})
    expect(d.state.report).toBeNull()
    d.receive(reply)
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('0.177.3')
    expect(d.state.desktopBlocked).toBe(true)
    expect(JSON.stringify(d.state.report)).not.toContain('private')
    await wrapper.get('button.new-runtime').trigger('click')
    expect(sent).toHaveLength(1)
    await wrapper.get('button.new-runtime').trigger('click')
    expect(sent[1]).toEqual({type:'computer_use_retry',session_id:'one',generation:'42',request_id:expect.any(String)})
    d.receive({type:'session_created',session_id:'new',request_id:sent[1].request_id})
    expect(open).toHaveBeenCalledWith('new')
    d.request()
    id.value='two'
    d.receive({...reply,request_id:sent[2].request_id})
    expect(d.state.report).toBeNull()
    d.request(true)
    expect(sent).toHaveLength(3)
    expect(d.state.desktopBlocked).toBe(false)
    id.value = 'one'
    d.request()
    d.receive({...reply, request_id:sent[3].request_id})
    d.request(true)
    connected.value=false
    connected.value=true
    expect(d.state.notice).toBe('uncertain')
    expect(d.state.report).toBeNull()
    d.receive({type:'session_created',session_id:'late',request_id:sent[4].request_id})
    expect(open).toHaveBeenCalledTimes(1)
  } finally {wrapper.unmount(); scope.stop()}
})

test('a dedicated host error, denial or unknown report cannot cause a runtime retry', () => {
  const send = vi.fn((_cmd: Record<string, unknown>)=>true)
  const scope = effectScope()
  const d = scope.run(() => useComputerUseDiagnostics({
    session:()=> 's',scope:()=> 's',writable:()=>true,idle:()=>true,send,open:vi.fn(),
  }))!
  try {
    for(const last of ['browser_host_unavailable','denied','unknown']){
      d.request()
      const cmd:any = send.mock.calls.at(-1)?.[0]
      d.receive({type:'computer_use_report',session_id:'s',request_id:cmd.request_id,
        computer_use_report:{generation:'11',plugin:'ready',last,can_retry:true}})
      d.request(true)
      expect(send.mock.calls.at(-1)?.[0]).toBe(cmd)
    }
  } finally { scope.stop() }
})

test('unattached runtime informs the owner without a retry or a fabricated plugin status', async () => {
  const sent: any[] = []
  const scope = effectScope()
  const d = scope.run(() => useComputerUseDiagnostics({
    session:()=> 's',scope:()=> 's',writable:()=>true,idle:()=>true,send:cmd=>{sent.push(cmd); return true},open:vi.fn(),
  }))!
  const wrapper = mount(ComputerUseDiagnostics,{props:{diagnostics:reactive(d),canRetry:true,busy:false}})
  try {
    for (const [reason,notice] of [['runtime_not_attached','detached'],['busy','busy'],['daemon_offline','offline'],['private','error']]) {
      d.request()
      const command=sent.at(-1)
      d.receive({type:'computer_use_report',session_id:'s',request_id:command.request_id,reason})
      await wrapper.vm.$nextTick()
      expect(d.state.notice).toBe(notice)
      expect(d.state.report).toBeNull()
      expect(wrapper.get('[role="status"]').text()).not.toContain('cu.env.')
      d.request(true)
      expect(sent.at(-1)).toBe(command)
    }
    d.request()
    d.receive({type:'computer_use_report',session_id:'s',request_id:sent.at(-1).request_id,
      computer_use_report:{generation:'16',plugin:'ready',desktop:'ok',chrome:'unavailable',last:'desktop_ok'}})
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toMatch(/DOM/)
    expect(wrapper.text()).toContain("ChatGPT")
    expect(d.state.desktopBlocked).toBe(false)
    expect(wrapper.find('button.new-runtime').exists()).toBe(false)
  } finally { wrapper.unmount();scope.stop() }
})

test('opening Computer Use checks only the current thread and shows runtime readiness without GUI proof', async () => {
  const { t } = useLocale()
  const session = ref('one')
  const connected = ref(true)
  const sent: any[] = []
  const scope = effectScope()
  const d = scope.run(() => useComputerUseDiagnostics({
    session: () => session.value, scope: () => session.value, connected: () => connected.value,
    writable: () => true, idle: () => false, send: cmd => { sent.push(cmd); return true }, open: vi.fn(),
  }))!
  const wrapper = mount(ComputerUseStatus, { props: {
    host: 'M3', messages: [], writable: true, busy: true, diagnostics: d,
  } })
  const toggle = async (open: boolean) => {
    const details = wrapper.get('details')
    const element = details.element as HTMLDetailsElement
    element.open = open
    await details.trigger('toggle')
  }
  const reply = (plugin: string, id = session.value) => d.receive({
    type: 'computer_use_report', request_id: sent.at(-1).request_id, session_id: id,
    computer_use_report: { generation: '43', origin: 'terminal', plugin },
  })
  const rows = () => wrapper.findAll('.cu-row b').map(row => row.text())
  try {
    expect(sent).toHaveLength(0)
    await toggle(true)
    await toggle(true)
    expect(sent).toEqual([{ type: 'computer_use_check', session_id: 'one', request_id: expect.any(String) }])
    reply('ready', 'sibling')
    expect(d.state.report).toBeNull()
    reply('ready')
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.runtime details').attributes('open')).toBeUndefined()
    expect(rows()).toEqual([t('cu.noResult'), t('cu.env.ready'), t('cu.unknown'), t('cu.unknown')])
    expect(wrapper.get('summary').text()).toContain(t('cu.env.ready'))
    expect(wrapper.find('.new-runtime').exists()).toBe(false)
    expect(wrapper.emitted('draft')).toBeUndefined()
    for (const value of ['failed', 'disabled', 'starting', 'missing', 'unknown', 'ready']) {
      await wrapper.get('.runtime button').trigger('click')
      reply(value)
      await wrapper.vm.$nextTick()
      expect(rows()[1]).toBe(t('cu.env.' + value))
      expect(wrapper.get('.runtime details').attributes('open')).toBeDefined()
    }
    await toggle(false)
    session.value = 'two'
    await wrapper.vm.$nextTick()
    expect(rows()[1]).toBe(t('cu.unknown'))
    await toggle(true)
    expect(sent.at(-1).session_id).toBe('two')
    reply('ready')
    connected.value = false
    await wrapper.vm.$nextTick()
    expect(rows()[1]).toBe(t('cu.unknown'))
    const count = sent.length
    await wrapper.setProps({ writable: false })
    await toggle(false)
    await toggle(true)
    expect(sent).toHaveLength(count)
  } finally { wrapper.unmount(); scope.stop() }
})

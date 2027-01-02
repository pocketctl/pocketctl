import { shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { nextTick, reactive, ref } from 'vue'
import SessionDetail from '../SessionDetail.vue'

const websocketMock = vi.hoisted(() => ({
  handlers: new Map<string, (message: any) => void>(),
  send: vi.fn((_payload: any) => true),
}))
const routeMock = vi.hoisted(() => ({ current: null as any }))

vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(),
  useRoute: () => routeMock.current,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

vi.mock('../../composables/useWebSocket', () => ({
  useWebSocket: () => ({
    connect: vi.fn(), send: websocketMock.send,
    sendUserMessage: vi.fn((payload: Record<string, unknown>) => websocketMock.send({ type: 'user_message', ...payload })),
    connected: ref(true), reconnecting: ref(false),
    onEvent: vi.fn((type: string, handler: (message: any) => void) => {
      websocketMock.handlers.set(type, handler)
      return () => websocketMock.handlers.delete(type)
    }),
  }),
}))

vi.mock('../../composables/useLocale', () => ({ useLocale: () => ({ locale: ref('en'), t: (key: string) => key }) }))
vi.mock('../../composables/useSessionRename', () => ({
  useSessionRename: () => ({
    renamingId: ref(''), renameInput: ref(''), startRename: vi.fn(), commitRename: vi.fn(), cancelRename: vi.fn(),
  }),
}))

const mounted: Array<ReturnType<typeof shallowMount>> = []
beforeEach(() => {
  routeMock.current = reactive({ params: { id: 'thr_1' }, query: {} as Record<string, string> })
})
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  websocketMock.handlers.clear()
  websocketMock.send.mockClear()
  vi.unstubAllGlobals()
})

function mountSession() {
  const wrapper = shallowMount(SessionDetail, { global: { stubs: { CodexModelPicker: false } } })
  mounted.push(wrapper)
  websocketMock.handlers.get('replay_end')?.({ type: 'replay_end', session_id: 'thr_1', req_id: 1 })
  return wrapper
}

function useMobileViewport() {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: true,
    media: '(max-width: 768px)',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
}

function setTerminalSession(overrides: Record<string, unknown>) {
  websocketMock.handlers.get('session_list')?.({ sessions: [session(overrides)] })
  websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'completed' })
}

function session(overrides: Record<string, unknown>) {
  return {
    session_id: 'thr_1', daemon_id: 'd1', agent_type: 'codex', source: 'terminal', status: 'completed',
    daemon_online: true, cwd: '/repo', title: 'Codex',
    ...overrides,
  }
}


function latest(type:string) {return websocketMock.send.mock.calls.map(([payload])=>payload).filter(p=>p.type===type).at(-1)}
async function ready(skillMentions = false, modelCommand = false) {
 const wrapper=mountSession()
 setTerminalSession({source:'daemon',status:'idle',control_mode:'managed',capabilities:['message_acceptance_receipt']})
 await nextTick()
 const request=latest('list_invocations')
 expect(request).toBeDefined()
 websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:request.request_id,invocation:{kind:'catalog',...(skillMentions ? { skill_mentions: true } : {}),commands:[
 {id:'skill:a',name:'review-code',kind:'skill',source:'project',display_path:'.claude/skills/review/SKILL.md',description:'Review changes'},
 {id:'skill:b',name:'review-code',kind:'skill',source:'project',display_path:'.codex/skills/review/SKILL.md',description:'Review changes'},
 {id:'command:compact',name:'compact',kind:'command',source:'codex'},
 ...(modelCommand ? [{id:'command:model',name:'model',kind:'command',source:'codex'}] : []),
 ...(skillMentions ? [
   {id:'skill:release',name:'release-notes',kind:'skill',source:'user',description:'Summarize a release'},
   {id:'skill:private',name:'private-skill',kind:'skill',source:'project',unavailable:'Disabled here'},
   {id:'skill:password',name:'1password',kind:'skill',source:'user'},
   {id:'skill:pdf',name:'pdf:pdf',kind:'skill',source:'plugin'},
   {id:'skill:market',name:'Market',kind:'skill',source:'user'},
   {id:'skill:market-research',name:'Market Research',kind:'skill',source:'user'},
   {id:'skill:seo',name:'SEO (Site Audit + Content Writer + Competitor Analysis)',kind:'skill',source:'user'},
 ] : [])]}})
 await nextTick();return wrapper
}

describe('inline Codex skill mentions', () => {
  async function draftAt(wrapper: Awaited<ReturnType<typeof ready>>, marked: string) {
    const textarea = wrapper.get<HTMLTextAreaElement>('.chat-textarea')
    await textarea.trigger('focus')
    await textarea.setValue(marked.replace('|', ''))
    textarea.element.setSelectionRange(marked.indexOf('|'), marked.indexOf('|'))
    await textarea.trigger('select')
    return textarea
  }

  function popover(wrapper: Awaited<ReturnType<typeof ready>>) {
    return wrapper.findComponent({ name: 'CommandPopover' })
  }

  test('selects a duplicate source at the caret and sends the untouched draft in a new turn', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '  用$rev|iew 和这个 API  ')
    const options = popover(wrapper).props('commands')
    expect(options.map((item: { id: string }) => item.id)).toEqual(['skill:a', 'skill:b'])
    await popover(wrapper).vm.$emit('select', options[1])
    await nextTick()
    expect(textarea.element.value).toBe('  用$review-code 和这个 API  ')
    expect(textarea.element.selectionStart).toBe('  用$review-code'.length)
    expect(popover(wrapper).exists()).toBe(false)
    expect(wrapper.text()).toContain('.codex/skills/review/SKILL.md')
    expect(latest('user_message')).toBeUndefined()
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toMatchObject({
      content: '  用$review-code 和这个 API  ', invocation_id: 'skill:b', input_mode: 'new_turn',
    })
    expect(latest('invoke_command')).toBeUndefined()
    expect(websocketMock.send.mock.calls.filter(([message]) => message.type === 'list_invocations')).toHaveLength(1)
  })

  test('binds a unique exact name and permits repeating that name', async () => {
    const wrapper = await ready(true)
    await draftAt(wrapper, 'compare $release-notes and $release-notes |')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toMatchObject({
      content: 'compare $release-notes and $release-notes ', invocation_id: 'skill:release',
    })
  })

  test.each([
    ['check $review-code |', 'session.skill_mention_choose_source'],
    ['compare $review-code and $release-notes |', 'session.skill_mention_multiple'],
    ['check $private-skill |', 'session.skill_mention_unavailable'],
  ])('keeps the draft when %s cannot be bound', async (draft, notice) => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, draft)
    await wrapper.get('.send-btn').trigger('click')
    expect(textarea.element.value).toBe(draft.replace('|', ''))
    expect(wrapper.text()).toContain(notice)
    expect(latest('user_message')).toBeUndefined()
  })

  test.each(['cost $100|', 'shell $$release|', 'escape \\$release|', 'joinedx$release|'])(
    'leaves %s as plain text',
    async draft => {
      const wrapper = await ready(true)
      await draftAt(wrapper, draft)
      expect(popover(wrapper).exists()).toBe(false)
      await wrapper.get('.send-btn').trigger('click')
      expect(latest('user_message').content).toBe(draft.replace('|', ''))
      expect(latest('user_message').invocation_id).toBeUndefined()
    },
  )

  test('does not bind a qualified name with an additional word suffix', async () => {
    const wrapper = await ready(true)
    await draftAt(wrapper, '$pdf:pdf_extra|')
    expect(popover(wrapper).props('commands')).toEqual([])
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').content).toBe('$pdf:pdf_extra')
    expect(latest('user_message').invocation_id).toBeUndefined()
  })

  test('replaces a catalog name prefix across spaces and preserves the following sentence', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '用$Market Res| 检查这份草稿')
    const options = popover(wrapper).props('commands')
    expect(options.map((item: { id: string }) => item.id)).toEqual(['skill:market-research'])
    await popover(wrapper).vm.$emit('select', options[0])
    expect(textarea.element.value).toBe('用$Market Research 检查这份草稿')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').invocation_id).toBe('skill:market-research')
  })

  test('does not replace a following word that shares only a partial match', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$Market| reports please')
    const options = popover(wrapper).props('commands')
    await popover(wrapper).vm.$emit('select', options.find((item: { id: string }) => item.id === 'skill:market-research'))
    expect(textarea.element.value).toBe('$Market Research reports please')
  })

  test.each([
    ['$1|', '$1password ', 'skill:password'],
    ['$pdf:p|', '$pdf:pdf ', 'skill:pdf'],
  ])('completes a native skill name from %s', async (draft, completed, id) => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, draft)
    expect(popover(wrapper).props('commands').map((item: { id: string }) => item.id)).toEqual([id])
    await textarea.trigger('keydown', { key: 'Enter' })
    expect(textarea.element.value).toBe(completed)
    expect(latest('user_message')).toBeUndefined()
    await textarea.trigger('keydown', { key: 'Enter' })
    expect(latest('user_message')).toMatchObject({ content: completed, invocation_id: id })
  })

  test('binds a manually typed punctuated native name exactly', async () => {
    const wrapper = await ready(true)
    await draftAt(wrapper, 'Run $SEO (Site Audit + Content Writer + Competitor Analysis), please|')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').invocation_id).toBe('skill:seo')
  })

  test('keeps slash completion authoritative and hides skill mentions on older daemons', async () => {
    let wrapper = await ready(true)
    await draftAt(wrapper, '/compact $release|')
    expect(popover(wrapper).props('commands').map((item: { id: string }) => item.id)).toEqual(['command:compact'])
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('invoke_command').content).toBe('/compact $release')
    wrapper = await ready()
    await draftAt(wrapper, 'check $review-code|')
    expect(popover(wrapper).exists()).toBe(false)
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').invocation_id).toBeUndefined()
  })

  test('dismisses the picker with Escape and leaves an empty result available for editing', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$missing|')
    expect(popover(wrapper).props('commands')).toEqual([])
    await textarea.trigger('keydown', { key: 'Escape' })
    await textarea.trigger('select')
    expect(popover(wrapper).exists()).toBe(false)
    expect(textarea.element.value).toBe('$missing')
    expect(latest('user_message')).toBeUndefined()
    await draftAt(wrapper, '$|')
    expect(popover(wrapper).props('commands').every((item: { kind: string }) => item.kind === 'skill')).toBe(true)
  })

  test('does not select or submit while composing input or while the turn is active', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$release|')
    await textarea.trigger('compositionstart')
    expect(popover(wrapper).exists()).toBe(false)
    await textarea.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(latest('user_message')).toBeUndefined()
    await textarea.trigger('compositionend')
    expect(popover(wrapper).exists()).toBe(true)
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await nextTick()
    await draftAt(wrapper, '$release-notes|')
    expect(popover(wrapper).exists()).toBe(false)
    await textarea.trigger('keydown', { key: 'Enter' })
    expect(textarea.element.value).toBe('$release-notes')
    expect(latest('user_message')).toBeUndefined()
  })

  test('retains a selected duplicate source after a known rejection', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, 'check $review|')
    await popover(wrapper).vm.$emit('select', popover(wrapper).props('commands')[1])
    await wrapper.get('.send-btn').trigger('click')
    const first = latest('user_message')
    websocketMock.handlers.get('user_message_nack')?.({ msg_id: first.msg_id, reason: 'quota_exceeded' })
    await nextTick()
    expect(textarea.element.value).toBe('check $review-code ')
    expect(wrapper.text()).toContain('.codex/skills/review/SKILL.md')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toMatchObject({ content: first.content, invocation_id: 'skill:b' })
    expect(latest('user_message').msg_id).not.toBe(first.msg_id)
  })

  test('shows a refresh action when the daemon rejects an outdated skill', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$release-notes|')
    await wrapper.get('.send-btn').trigger('click')
    const first = latest('user_message')
    websocketMock.handlers.get('user_message_receipt')?.({
      session_id: 'thr_1', msg_id: first.msg_id, status: 'rejected', reason: 'skill_mention_unavailable',
    })
    await nextTick()
    expect(textarea.element.value).toBe('$release-notes')
    expect(wrapper.text()).toContain('session.skill_mention_refresh_needed')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').msg_id).toBe(first.msg_id)
    const catalog = latest('list_invocations')
    await wrapper.get('.invocation-hint button').trigger('click')
    expect(latest('list_invocations').request_id).not.toBe(catalog.request_id)
  })

  test('keeps newer text and restores a rejected duplicate source on request', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, 'check $review|')
    await textarea.trigger('keydown', { key: 'ArrowDown' })
    await textarea.trigger('keydown', { key: 'Tab' })
    expect(textarea.element.value).toBe('check $review-code ')
    expect(latest('user_message')).toBeUndefined()
    await wrapper.get('.send-btn').trigger('click')
    const first = latest('user_message')
    await textarea.setValue('A newer draft')
    websocketMock.handlers.get('user_message_nack')?.({ msg_id: first.msg_id, reason: 'quota_exceeded' })
    await nextTick()
    expect(textarea.element.value).toBe('A newer draft')
    const restore = wrapper.get('.message-delivery button')
    expect(restore.attributes('disabled')).toBeDefined()
    await textarea.setValue('')
    await restore.trigger('click')
    expect(textarea.element.value).toBe(first.content)
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toMatchObject({ content: first.content, invocation_id: 'skill:b' })
  })

  test('retrying a prior skill prompt preserves the source and waits for an explicit send', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$review|')
    await popover(wrapper).vm.$emit('select', popover(wrapper).props('commands')[1])
    await wrapper.get('.send-btn').trigger('click')
    const first = latest('user_message')
    websocketMock.handlers.get('user_text')?.({
      type: 'user_text', session_id: 'thr_1', msg_id: first.msg_id, text: first.content, turn_id: 'turn-1',
    })
    const vm = wrapper.vm as unknown as { processEvent: (event: any) => void; retryLastPrompt: () => void }
    vm.processEvent({ type: 'agent_text', text: 'Done', turn_id: 'turn-1' })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await nextTick()
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'completed' })
    await textarea.setValue('A newer draft')
    vm.retryLastPrompt()
    expect(textarea.element.value).toBe('A newer draft')
    expect(latest('user_message').msg_id).toBe(first.msg_id)
    await textarea.setValue('')
    vm.retryLastPrompt()
    await nextTick()
    expect(textarea.element.value).toBe(first.content)
    expect(latest('user_message').msg_id).toBe(first.msg_id)
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toMatchObject({
      content: first.content, invocation_id: 'skill:b', input_mode: 'new_turn',
    })
    expect(latest('user_message').retry_of_turn_id).toBeUndefined()
  })

  test('rechecks the capability after host recovery and never sends a chosen ID to a downgraded daemon', async () => {
    const wrapper = await ready(true)
    const textarea = await draftAt(wrapper, '$release|')
    await textarea.trigger('keydown', { key: 'Enter' })
    const initialRequest = latest('list_invocations')
    websocketMock.handlers.get('daemon_status')?.({ daemon_id: 'd1', status: 'offline' })
    await nextTick()
    websocketMock.handlers.get('daemon_status')?.({ daemon_id: 'd1', status: 'online' })
    websocketMock.handlers.get('daemon_status')?.({ daemon_id: 'd1', status: 'online' })
    setTerminalSession({ source: 'daemon', status: 'idle', control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    const newRequest = latest('list_invocations')
    expect(newRequest.request_id).not.toBe(initialRequest.request_id)
    expect(websocketMock.send.mock.calls.filter(([message]) => message.type === 'list_invocations')).toHaveLength(2)
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toBeUndefined()
    expect(wrapper.get<HTMLTextAreaElement>('.chat-textarea').element.value).toBe('$release-notes ')
    websocketMock.handlers.get('invocation_result')?.({
      session_id: 'thr_1', request_id: newRequest.request_id, invocation: { kind: 'catalog', commands: [] },
    })
    await nextTick()
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message')).toBeUndefined()
    expect(wrapper.text()).toContain('session.skill_mention_unavailable')
    await draftAt(wrapper, 'ordinary draft|')
    await wrapper.get('.send-btn').trigger('click')
    expect(latest('user_message').invocation_id).toBeUndefined()
  })
})
describe('new Codex invocation composer',()=>{
 test.each([false,true])('confirmed model settings close without another dialog and preserve newer draft (%s)',async newerDraft=>{
  const wrapper=await ready()
  await wrapper.get('.chat-textarea').setValue('/model new-model high')
  await wrapper.get('.send-btn').trigger('click')
  const request=latest('invoke_command')
  if(newerDraft) await wrapper.get('.chat-textarea').setValue('My next task')
  websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:request.request_id,invocation:{kind:'text',text:'后续回合使用 new-model high',model:'new-model',effort:'high'}})
  await nextTick()
  expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe(newerDraft?'My next task':'')
  expect(wrapper.text()).not.toContain('后续回合使用 new-model high')
  expect(latest('user_message')).toBeUndefined()
 })
 test('selection retains arguments and native identity; only Send executes',async()=>{
  const wrapper=await ready()
  await wrapper.get('.chat-textarea').setValue('/review-code check API')
  const popover=wrapper.findComponent({name:'CommandPopover'})
  popover.vm.$emit('select',popover.props('commands')[1]);await nextTick()
  expect(latest('invoke_command')).toBeUndefined()
  expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('/review-code check API')
  await wrapper.get('.send-btn').trigger('click')
  const request=latest('invoke_command');expect(request.invocation_id).toBe('skill:b')
  expect(latest('user_message')).toBeUndefined()
  websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:request.request_id,invocation:{kind:'skill',entry_id:'skill:b'}})
  await nextTick()
  expect(latest('user_message')).toMatchObject({content:'/review-code check API',invocation_id:'skill:b'})
  expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('')
 })
 test('preflight failure preserves draft and an unrelated response cannot execute it',async()=>{
  const wrapper=await ready();await wrapper.get('.chat-textarea').setValue('/review-code task');await wrapper.get('.send-btn').trigger('click')
  const request=latest('invoke_command')
  websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:'other-tab',invocation:{kind:'skill',entry_id:'skill:a'}})
  expect(latest('user_message')).toBeUndefined()
  websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:request.request_id,error:'请选择具体来源'})
  await nextTick();expect(wrapper.text()).toContain('请选择具体来源')
  expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('/review-code task')
 })
 test('model operations use quota-admitted user_message and restore rejected drafts',async()=>{
  const wrapper=await ready();await wrapper.get('.chat-textarea').setValue('/compact');await wrapper.get('.send-btn').trigger('click')
  const request=latest('invoke_command')
  websocketMock.handlers.get('invocation_result')?.({session_id:'thr_1',request_id:request.request_id,invocation:{kind:'turn_command',entry_id:'command:compact'}})
  await nextTick();const command=latest('user_message');expect(command.invocation_id).toBe('command:compact')
  websocketMock.handlers.get('user_message_nack')?.({msg_id:command.msg_id,reason:'quota_exceeded'})
  await nextTick();expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('/compact');expect(wrapper.text()).toContain('quota_exceeded')
 })
})

describe('Codex catalog connection recovery', () => {
  const emit = (type: string, payload: Record<string, unknown>) =>
    websocketMock.handlers.get(type)?.({ type, ...payload })
  const queries = () => websocketMock.send.mock.calls.filter(([msg]) => msg.type === 'list_invocations')
  const reply = (id: string, code: string) => emit('invocation_result', {
    session_id: 'thr_1', request_id: id, code, error: code === 'daemon_unreachable' ? 'daemon offline or reconnecting' : code,
  })
  async function interrupted() {
    const wrapper = mountSession()
    setTerminalSession({ source: 'terminal', control_mode: 'managed', capabilities: ['codex_terminal_submit_v1', 'message_acceptance_receipt'] })
    await nextTick()
    const id = latest('list_invocations').request_id
    reply(id, 'daemon_unreachable')
    await nextTick()
    return { wrapper, id }
  }
  test('manual refresh accepts an unsupported catalog and ignores an older offline response', async () => {
    const { wrapper, id } = await interrupted()
    await wrapper.get('.chat-textarea').setValue('unfinished draft')
    const count = queries().length
    const button = wrapper.get('.invocation-hint button')
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(queries()).toHaveLength(count + 1)
    reply(latest('list_invocations').request_id, 'invocations_unsupported')
    reply(id, 'daemon_unreachable')
    await nextTick()
    expect(wrapper.find('.invocation-hint').exists()).toBe(false)
    expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('unfinished draft')
    expect(latest('user_message')).toBeUndefined()
  })

  test.each(['daemon_status', 'daemon_list'])('%s recovers the current host once', async type => {
    const { wrapper } = await interrupted()
    const online = (id: string) => emit(type, type === 'daemon_status'
      ? { daemon_id: id, status: 'online' }
      : { daemons: [{ daemon_id: id, daemon_online: true }] })
    const count = queries().length
    online('another-host')
    await nextTick()
    expect(wrapper.find('.invocation-hint').exists()).toBe(true)
    online('d1')
    online('d1')
    await nextTick()
    expect(wrapper.find('.invocation-hint').exists()).toBe(false)
    expect(queries()).toHaveLength(count + 1)
  })

  test('manual proof restores an explicitly offline host even if its online event was missed', async () => {
    const { wrapper } = await interrupted()
    emit('daemon_status', { daemon_id: 'd1', status: 'offline' })
    await nextTick()
    expect(wrapper.find('.chat-textarea').exists()).toBe(true)
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    await wrapper.get('.invocation-hint button').trigger('click')
    reply(latest('list_invocations').request_id, 'invocations_unsupported')
    await nextTick()
    expect(wrapper.find('.host-offline-notice').exists()).toBe(false)
    expect(wrapper.find('.chat-textarea').exists()).toBe(true)
  })

  test('automatic recovery reuses a manual check and supersedes its older offline response', async () => {
    const { wrapper } = await interrupted()
    await wrapper.get('.invocation-hint button').trigger('click')
    const count = queries().length
    emit('daemon_status', { daemon_id: 'd1', status: 'online' })
    reply(latest('list_invocations').request_id, 'daemon_unreachable')
    await nextTick()
    expect(queries()).toHaveLength(count)
    expect(wrapper.find('.invocation-hint').exists()).toBe(false)
  })

  test('switching sessions discards the pending refresh and its response', async () => {
    const { wrapper } = await interrupted()
    await wrapper.get('.invocation-hint button').trigger('click')
    const id = latest('list_invocations').request_id
    routeMock.current.params.id = 'thr_2'
    await nextTick()
    reply(id, 'daemon_unreachable')
    await nextTick()
    expect(wrapper.find('.invocation-hint').exists()).toBe(false)
  })

  test('a background catalog reply preserves the error and draft from an explicit command', async () => {
    const wrapper = await ready()
    await wrapper.get('.chat-textarea').setValue('/compact')
    await wrapper.get('.send-btn').trigger('click')
    reply(latest('invoke_command').request_id, 'daemon_unreachable')
    emit('connection_restored', {})
    reply(latest('list_invocations').request_id, 'invocations_unsupported')
    await nextTick()
    expect(wrapper.text()).toContain('session.command_unreachable')
    expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('/compact')
  })

  test('refresh can be retried after the socket refuses the request', async () => {
    const { wrapper } = await interrupted()
    websocketMock.send.mockReturnValueOnce(false)
    await wrapper.get('.invocation-hint button').trigger('click')
    expect(wrapper.get('.invocation-hint').text()).toContain('session.catalog_check_unconfirmed')
    expect(wrapper.get('.invocation-hint button').attributes('disabled')).toBeUndefined()
    await wrapper.get('.invocation-hint button').trigger('click')
    reply(latest('list_invocations').request_id, 'invocations_unsupported')
    await nextTick()
    expect(wrapper.find('.invocation-hint').exists()).toBe(false)
  })

  test('a timeout releases refresh and another offline reply keeps the retry available', async () => {
    vi.useFakeTimers()
    try {
      const { wrapper } = await interrupted()
      await wrapper.get('.invocation-hint button').trigger('click')
      await vi.advanceTimersByTimeAsync(25000)
      expect(wrapper.get('.invocation-hint').text()).toContain('session.catalog_check_unconfirmed')
      await wrapper.get('.invocation-hint button').trigger('click')
      reply(latest('list_invocations').request_id, 'daemon_unreachable')
      await nextTick()
      expect(wrapper.get('.invocation-hint button').attributes('disabled')).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
})

describe('Codex composer model settings', () => {
  const emit = (type: string, message: Record<string, unknown>) =>
    websocketMock.handlers.get(type)?.({ type, session_id: 'thr_1', ...message })
  const requests = () => websocketMock.send.mock.calls.map(([payload]) => payload).filter(p => p.type === 'invoke_command')
  const models = [
    { alias: 'full', supported_reasoning_efforts: ['low', 'high', 'ultra'], default_reasoning_effort: 'low' },
    { alias: 'light', supported_reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' },
  ]
  const reply = (invocation: Record<string, unknown>) =>
    emit('invocation_result', { request_id: latest('invoke_command').request_id, invocation })
  async function openPicker() {
    const wrapper = await ready(false, true)
    emit('session_meta', { model: 'full', effort: 'ultra' })
    await wrapper.get('.chat-textarea').setValue('Unsent prompt')
    await wrapper.get('.model-trigger').trigger('click')
    expect(requests()).toHaveLength(1)
    expect(requests()[0]).toMatchObject({content: '/model', invocation_id: 'command:model'})
    reply({ kind: 'choose', models })
    await nextTick()
    return wrapper
  }

  test('stages the supported default, retries the same choice and confirms a single timeline transition', async () => {
    const w = await openPicker()
    await w.get('.model-setting').trigger('click')
    await w.findAll('.option')[1].trigger('click')
    expect(w.get('input[type=range]').attributes('aria-valuetext')).toBe('session.effort.high')
    await w.get('input[type=range]').setValue('0')
    expect(requests()).toHaveLength(1)
    expect(w.get('.model-trigger').text()).toBe('fullUltra')
    await w.get('.confirm').trigger('click')
    const save = latest('invoke_command')
    expect(save.content).toBe('/model light low')
    expect(w.get('.confirm').element).toHaveProperty('disabled', true)
    await w.get('.confirm').trigger('click')
    expect(requests()).toHaveLength(2)
    emit('invocation_result', { request_id: 'another-client', invocation: { kind: 'text', model: 'light', effort: 'low' } })
    emit('invocation_result', { request_id: save.request_id, error: 'Try again' })
    await nextTick()
    expect(w.get('[role=alert]').text()).toBe('Try again')
    expect(w.get('.model-trigger').text()).toBe('fullUltra')
    await w.get('.confirm').trigger('click')
    expect(latest('invoke_command').content).toBe(save.content)
    reply({ kind: 'text', model: 'light', effort: 'low' })
    await nextTick()
    expect(w.find('.model-panel').exists()).toBe(false)
    expect(w.get('.model-trigger').text()).toBe('lightsession.effort.low')
    expect(w.findAll('.model-switch-notice')).toHaveLength(0)
    const event = { model: 'light', previous_model: 'full', effort: 'low', previous_effort: 'ultra', event_id: 'switch1' }
    emit('session_model_changed', event)
    emit('session_model_changed', event)
    emit('replay_batch', { events: [{ type: 'session_model_changed', session_id: 'thr_1', ...event }] })
    emit('replay_end', { has_more: false })
    await nextTick()
    expect(w.findAll('.model-switch-notice')).toHaveLength(1)
    expect(w.get('.model-switch-notice').text()).toContain('full · Ultra → light · session.effort.low')
    expect(w.get('.chat-textarea').element).toHaveProperty('value', 'Unsent prompt')
    expect(latest('user_message')).toBeUndefined()
  })

  test('unchanged, back, Escape, outside and cancel dismiss without mutation', async () => {
    const w = await openPicker()
    await w.get('.confirm').trigger('click')
    expect(w.find('.model-panel').exists()).toBe(false)
    for (const exit of ['escape', 'outside', 'cancel']) {
      await w.get('.model-trigger').trigger('click')
      reply({ kind: 'choose', models })
      await nextTick()
      await w.get('.model-setting').trigger('click')
      await w.get('.model-panel').trigger('keydown', { key: 'Escape' })
      expect(w.find('.model-setting').exists()).toBe(true)
      await w.get('input[type=range]').setValue('0')
      if (exit === 'escape') await w.get('.model-panel').trigger('keydown', { key: 'Escape' })
      else if (exit === 'outside') { document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })); await nextTick() }
      else await w.get('.picker-actions button').trigger('click')
      expect(w.find('.model-panel').exists()).toBe(false)
      expect(w.get('.model-trigger').text()).toBe('fullUltra')
    }
    expect(requests().every(req => req.content === '/model')).toBe(true)
  })

  test('older daemon choices require an explicit effort if none is retained or reported as default', async () => {
    const w = await openPicker()
    await w.get('.confirm').trigger('click')
    await w.get('.model-trigger').trigger('click')
    reply({ kind: 'choose', options: [{ arguments: 'light' }, { arguments: 'light high' }, { arguments: 'light low' }] })
    await nextTick()
    await w.get('.model-setting').trigger('click')
    await w.get('.option').trigger('click')
    expect(w.get('.confirm').element).toHaveProperty('disabled', true)
    await w.get('.ticks button').trigger('click')
    await w.get('.confirm').trigger('click')
    expect(latest('invoke_command').content).toBe('/model light high')
  })

  test('only an eligible personal session can operate the picker', async () => {
    const w = await ready(false, true)
    emit('session_status', { status: 'running' })
    await nextTick()
    expect(w.get('.model-trigger').element).toHaveProperty('disabled', true)
    emit('session_status', { status: 'completed' })
    emit('daemon_status', { daemon_id: 'd1', online: false })
    await nextTick()
    expect(w.get('.model-trigger').element).toHaveProperty('disabled', true)
    for (const scope of [{source:'terminal'}, {team_id:1}, {is_subagent:true}, {control_mode:'legacy_read_only'}, {agent_type:'claude-code'}]) {
      setTerminalSession({source:'daemon',control_mode:'managed',capabilities:['message_acceptance_receipt'], ...scope})
      await nextTick()
      expect(w.find('.model-trigger').exists()).toBe(false)
    }
    expect(requests()).toHaveLength(0)
  })

  test('a late successful receipt leaves newer host settings visible', async () => {
    const w = await openPicker()
    await w.get('input[type=range]').setValue('0')
    await w.get('.confirm').trigger('click')
    emit('session_meta', { model: 'light', effort: 'high' })
    await nextTick()
    reply({ kind: 'text', model: 'full', effort: 'low' })
    await nextTick()
    expect(w.find('.model-panel').exists()).toBe(false)
    expect(w.get('.model-trigger').text()).toBe('lightsession.effort.high')
  })

  test('receiving an effort-only transition labels the notice and duplicate delivery leaves one row', async () => {
    const w = await ready(false, true)
    const event = { previous_model: 'full', model: 'full', previous_effort: 'low', effort: 'ultra', event_id: 'effort1' }
    emit('session_model_changed', event)
    emit('session_model_changed', event)
    await nextTick()
    expect(w.get('.model-switch-notice').text()).toContain('session.model_picker.effort_changed')
    expect(w.get('.model-switch-notice').text()).toContain('full · session.effort.low → Ultra')
    expect(w.findAll('.model-switch-notice')).toHaveLength(1)
  })
})

test.each(['skill','turn_command','text'])('D02 a late %s cannot clear or submit a same-text replacement',async kind=>{
  const wrapper=await ready()
  const input=wrapper.get('.chat-textarea')
  const value=kind==='skill'?'/review-code draft':kind==='text'?'/model new-model high':'/compact'
  await input.setValue(value)
  await wrapper.get('.send-btn').trigger('click')
  const request=latest('invoke_command')
  await input.setValue('replacement')
  await input.setValue(value)
  websocketMock.handlers.get('invocation_result')?.({
    session_id:'thr_1',request_id:request.request_id,
    invocation:{kind,entry_id:kind==='skill'?'skill:b':'command:compact',model:'new-model'},
  })
  await nextTick()
  expect((input.element as HTMLTextAreaElement).value).toBe(value)
  expect(latest('user_message')).toBeUndefined()
})

import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { personalReadCache } from '../../services/personalReadCache'
import SessionDetail from '../SessionDetail.vue'
import { useAuth } from '../../composables/useAuth'
import * as organization from '../../services/sessionOrganization'
import { resetAgentPlanProgressForTests } from '../../composables/useAgentPlanProgress'

const websocketMock = vi.hoisted(() => ({
  handlers: new Map<string, (message: any) => void>(),
  operations: [] as string[],
  send: vi.fn((message: Record<string, unknown>) => {
    websocketMock.operations.push(`send:${String(message.type)}`)
    return true
  }),
}))
const routeMock = vi.hoisted(() => ({ current: null as any, replace: vi.fn() }))

vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(),
  useRoute: () => routeMock.current,
  useRouter: () => ({ push: vi.fn(), replace: routeMock.replace }),
}))

vi.mock('../../composables/useWebSocket', () => ({
  useWebSocket: () => ({
    connected: ref(true), reconnecting: ref(false),
    connect: vi.fn(), send: websocketMock.send, sendUserMessage: vi.fn(() => true),
    onEvent: vi.fn((typeOrHandler: string | ((message: any) => void), handler?: (message: any) => void) => {
      if (typeof typeOrHandler === 'string') {
        websocketMock.operations.push(`on:${typeOrHandler}`)
        websocketMock.handlers.set(typeOrHandler, handler!)
      }
      return vi.fn()
    }),
  }),
}))

vi.mock('../../composables/useLocale', () => ({
  useLocale: () => ({ t: (key: string) => key, locale: ref('zh') }),
}))
vi.mock('../../composables/useSessionRename', () => ({
  useSessionRename: () => ({
    renamingId: ref(''), renameInput: ref(''), startRename: vi.fn(), commitRename: vi.fn(), cancelRename: vi.fn(),
  }),
}))
vi.mock('../../composables/useResponsiveLayout', () => ({
  useResponsiveLayout: () => ({ isMobile: ref(true) }),
}))
vi.mock('../../services/sessionOrganization', () => ({
  listProjects: vi.fn(async () => ({ projects: [], ungrouped_count: 0, archived_count: 0, project_order_revision: 0, ungrouped_revision: 0, ungrouped_order_mode: 'activity' })),
  listOrganizedSessions: vi.fn(async () => ({ sessions: [], has_more: false, next_cursor: null, revision: 0, order_mode: 'activity' })),
  markSessionSeen: vi.fn(async () => undefined),
  getSessionSummary: vi.fn(async () => { throw new Error('No summary in this history fixture') }),
}))

describe('SessionDetail history loading', () => {
  test('cold deep link reserves the editor and retries only readiness at the wait thresholds', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    const input = wrapper.get<HTMLTextAreaElement>('.chat-textarea').element
    expect(input.disabled).toBe(true)
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    expect(wrapper.find('.ended-text').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(299)
    expect(wrapper.get('.composer-wait').text()).toBe('')
    await vi.advanceTimersByTimeAsync(1)
    expect(wrapper.get('.composer-wait').text()).toContain('session.composer_connecting')
    await vi.advanceTimersByTimeAsync(4699)
    expect(wrapper.find('.composer-wait button').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    websocketMock.send.mockClear()
    await wrapper.get('.composer-wait button').trigger('click')
    expect(websocketMock.send.mock.calls.map(([msg]) => msg.type)).toEqual(['list_sessions', 'list_daemons', 'get_session_meta'])
    expect(wrapper.get('.chat-textarea').element).toBe(input)
    expect(wrapper.get('.composer-wait').text()).toBe('')
    wrapper.unmount()
  })

  test('reconnect, partial metadata, revocation, replay and navigation isolate a focused draft', async () => {
    const wrapper = shallowMount(SessionDetail, { attachTo: document.body })
    const vm = wrapper.vm as any
    const sid = 'session-http-lan'
    const emit = (type: string, data: Record<string, unknown>) =>
      websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    const row = { session_id: sid, daemon_id: 'host', agent_type: 'codex', source: 'terminal',
      control_mode: 'managed', capabilities: ['message_acceptance_receipt'], daemon_online: true }
    const list = { sessions: [row, { ...row, session_id: 'other' }] }
    emit('session_list', list)
    await wrapper.vm.$nextTick()
    const input = wrapper.get<HTMLTextAreaElement>('.chat-textarea')
    await input.setValue('这一份草稿')
    input.element.focus()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeUndefined()
    vm.connected = false
    expect(vm.sendPromptText('unauthorized', 'command:compact')).toBe(false)
    vm.connected = true
    emit('connection_restored', {})
    emit('session_meta', { effort: 'high' })
    emit('replay_end', { status: 'idle' })
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.chat-textarea').element).toBe(input.element)
    expect(input.element.disabled).toBe(false)
    expect(document.activeElement).toBe(input.element)
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    emit('session_list', list)
    emit('session_meta', { permission_mutable: true, permission_mutable_modes: ['managed'] })
    emit('session_meta', { effort: 'low' })
    expect(vm.permissionMutable).toBe(true)
    expect(vm.permissionMutableModes).toEqual(['managed'])
    expect(vm.composerState.sendEnabled).toBe(true)
    emit('session_meta', { capabilities: [] })
    expect(vm.sendPromptText('revoked')).toBe(false)
    emit('session_meta', { ...row, resync: true, permission_mutable: false })
    expect(vm.composerState.sendEnabled).toBe(false)
    expect(vm.permissionMutable).toBe(true)
    emit('replay_batch', { direction: 'backward', events: [
      { ...row, type: 'session_meta' }, { session_id: sid, type: 'session_status', status: 'idle' }] })
    emit('replay_end', { status: 'idle' })
    expect(vm.composerState.sendEnabled).toBe(false)
    expect(vm.messageInput).toBe('这一份草稿')
    emit('session_meta', { capabilities: ['message_acceptance_receipt'], agent_type: 'codex-desktop' })
    expect(vm.composerState.sendEnabled).toBe(false)
    routeMock.current.params.id = 'other'
    await wrapper.vm.$nextTick()
    expect(vm.composerState.editable).toBe(true)
    expect(vm.composerState.sendEnabled).toBe(false)
    expect(vm.messageInput).not.toBe('这一份草稿')
    expect(document.activeElement).not.toBe(wrapper.get('.chat-textarea').element)
    routeMock.current.params.id = sid
    await wrapper.vm.$nextTick()
    expect(vm.messageInput).toBe('这一份草稿')
    emit('error', { code: 'access_revoked', operation: 'get_session_meta' })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.chat-textarea').exists()).toBe(false)
    expect(wrapper.text()).toContain('session.access_unavailable')
    expect(vm.messageInput).toBe('')
    wrapper.unmount()
  })

  test('opens daemon exec history for guarded adoption and waits for the managed receipt', async () => {
    const { user } = useAuth()
    const previous = user.value
    user.value = {id:9, email:null, phone:null, display_name:null}
    const wrapper = shallowMount(SessionDetail)
    try {
      const sid = 'session-http-lan'
      const row = {session_id:sid, daemon_id:'host', agent_type:'codex', source:'daemon', daemon_online:true}
      const list = (mode:string, caps:string[]) => websocketMock.handlers.get('session_list')?.({
        sessions:[{...row, control_mode:mode, capabilities:caps}]})
      list('legacy_read_only', ['history_sync'])
      await flushPromises()
      const status = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'session_adopt_status').at(-1)
      expect(status()?.session_id).toBe(sid)
      const reply = (phase:string, ready:boolean) => websocketMock.handlers.get('session_adoption_result')?.({
        session_id:sid, request_id:status()?.request_id, adoption:{version:1, revision:1, session_id:sid,
          phase, reason:phase === 'managed' ? 'managed' : 'active_writer', allowed_actions:ready ? [] : ['wait'],
          remote_ready:ready, local_managed:ready}})
      reply('blocked', false)
      await wrapper.vm.$nextTick()
      expect((wrapper.vm as any).adoptionActions).toEqual(['wait'])
      list('managed', ['message_acceptance_receipt'])
      await flushPromises()
      expect(wrapper.find('.chat-textarea').exists()).toBe(false)
      reply('managed', true)
      await flushPromises()
      expect(wrapper.find('.chat-textarea').exists()).toBe(true)
      expect(websocketMock.send.mock.calls.some(([msg]) => msg.type === 'user_message')).toBe(false)
    } finally {
      wrapper.unmount()
      user.value = previous
    }
  })

  test('a cached writable hint enables drafting with a missing host but never authorizes sending', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name === 'sessions'
      ? [{ session_id: 'session-http-lan', agent_type: 'codex', __cached: true, composer_hint: 'writable' }] as any : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const input = wrapper.get<HTMLTextAreaElement>('.chat-textarea')
    expect(input.element.disabled).toBe(false)
    await input.setValue('local edit')
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan',
      daemon_id: 'host', agent_type: 'codex', control_mode: 'managed', capabilities: ['message_acceptance_receipt'] }] })
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    websocketMock.handlers.get('daemon_status')?.({ daemon_id: 'host', status: 'online' })
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.chat-textarea').element).toBe(input.element)
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeUndefined()
    await input.setValue('')
    wrapper.unmount()
  })

  test('live discovery reclassifies a managed session immediately while historical discovery cannot grant or revoke control', async () => {
    const wrapper = shallowMount(SessionDetail)
    const vm = wrapper.vm as any
    const sid = 'session-http-lan'
    const emit = (type: string, data: object) => websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    const writable = { agent: 'codex', source: 'terminal', control_mode: 'managed', capabilities: ['message_acceptance_receipt'] }
    const observer = { agent: 'codex-desktop', source: 'observer', control_mode: 'legacy_read_only' }
    emit('session_list', { sessions: [{ ...writable, session_id: sid, daemon_online: true }] })
    emit('session_discovered', { ...observer, resync: true })
    expect(vm.composerState.sendEnabled).toBe(true)
    emit('session_discovered', observer)
    expect(vm.sendPromptText('blocked')).toBe(false)
    emit('session_discovered', { ...writable, resync: true })
    expect(vm.composerState.sendEnabled).toBe(false)
    emit('session_discovered', writable)
    expect(vm.composerState.sendEnabled).toBe(true)
    emit('session_discovered', { control_mode: null })
    expect(vm.composerState.sendEnabled).toBe(false)
    emit('session_discovered', { control_mode: 'managed', is_subagent: true })
    expect(vm.composerState.sendEnabled).toBe(false)
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.readonly-hint').text()).toBe('session.subagent_readonly')
    emit('session_discovered', { is_subagent: false, capabilities: [] })
    expect(vm.composerState.sendEnabled).toBe(false)
    wrapper.unmount()
  })

  test('reconnecting while reading preserves historical rows and fetches just the forward gap', async () => {
    const wrapper = shallowMount(SessionDetail)
    const vm = wrapper.vm as any
    const sid = 'session-http-lan'
    const emit = (type: string, data: object) => websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    emit('session_list', { sessions: [{ session_id: sid, daemon_id: 'host', agent_type: 'codex',
      control_mode: 'managed', capabilities: ['message_acceptance_receipt'], daemon_online: true }] })
    emit('replay_batch', { req_id: 1, direction: 'backward', events: [
      { type: 'user_text', text: 'Older question', session_id: sid, event_id: 'first' }] })
    emit('replay_end', { req_id: 1, has_more: false, newest_seq: 20 })
    await flushPromises()
    const pane = wrapper.get('.chat-messages').element
    const message = wrapper.get('[data-history-message-id]').element
    vm.autoScroll = false
    pane.scrollTop = 200
    websocketMock.send.mockClear()
    emit('connection_restored', {})
    await wrapper.vm.$nextTick()
    expect(websocketMock.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'replay', direction: 'forward', last_seq: 20 }))
    expect(wrapper.get('[data-history-message-id]').element).toBe(message)
    expect(pane.scrollTop).toBe(200)
    expect(vm.composerState.sendEnabled).toBe(false)
    wrapper.unmount()
  })

  test('a tool or approval arriving while reading keeps the viewport and offers an explicit jump', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const pane = wrapper.get('.chat-messages').element as HTMLElement
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 2000 })
    pane.scrollTop = 300
    vm.autoScroll = false
    for (const type of ['tool_call', 'approval_request']) {
      websocketMock.handlers.get(type)?.({ type, session_id: 'session-http-lan', tool: 'Read', call_id: 'tool-1', request_id: 'approve-1' })
    }
    await flushPromises()
    expect(pane.scrollTop).toBe(300)
    expect(wrapper.get('.scroll-to-bottom').text()).toContain('session.status.waiting_approval')
    wrapper.unmount()
  })

  test('candidate-confirmation keys reach the input method', async () => {
    const wrapper = shallowMount(SessionDetail)
    const vm = wrapper.vm as any
    for (const key of ['Enter', 'ArrowDown', 'Escape']) {
      for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
        const preventDefault = vi.fn()
        vm.onInputKeydown({ key, ...ime, preventDefault })
        expect(preventDefault).not.toHaveBeenCalled()
      }
    }
    wrapper.unmount()
  })

  test('recent private view appears before replay and requires the original valid lease', async () => {
    const lease = vi.spyOn(personalReadCache, 'canShowMemoryPreview').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockResolvedValue(null)
    const wrapper = shallowMount(SessionDetail)
    const vm = wrapper.vm as any
    const sid = 'session-http-lan'
    websocketMock.handlers.get('session_list')?.({sessions:[{ session_id: sid }, { session_id: 'another' }]})
    websocketMock.handlers.get('replay_batch')?.({session_id:sid,req_id:1,direction:'backward',events:[{type:'user_text',text:'Remember this',session_id:sid}]})
    websocketMock.handlers.get('replay_end')?.({session_id:sid,req_id:1,has_more:false})
    await flushPromises()
    routeMock.current.params.id = 'another'
    await flushPromises()
    routeMock.current.params.id = sid
    await flushPromises()
    expect(vm.renderMessages[0].content).toBe('Remember this')
    expect(vm.canWriteWhenConnected).toBe(false)
    lease.mockReturnValue(false)
    routeMock.current.params.id = 'another'
    await flushPromises()
    routeMock.current.params.id = sid
    await flushPromises()
    expect(vm.renderMessages).toHaveLength(0)
    wrapper.unmount()
  })


  test('retains a live-only prefix through an empty validated delta and continues it exactly once', async () => {
    vi.spyOn(personalReadCache, 'canShowMemoryPreview').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockResolvedValue(null)
    const writes = vi.spyOn(personalReadCache, 'write').mockResolvedValue()
    const sid = 'session-http-lan'
    const wrapper = shallowMount(SessionDetail)
    try {
      const vm = wrapper.vm as any
      const emit = (type: string, payload: object) => websocketMock.handlers.get(type)?.({ type, session_id: sid, ...payload })
      const read = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay').at(-1)!
      const proof = { first: 9, last: 9, count: 1, version: 'b'.repeat(64) }
      emit('session_list', { sessions: [sid, 'other'].map(session_id => ({ session_id })) })
      emit('replay_batch', {req_id:read().req_id, direction:'backward', events:[
        {session_id:sid, type:'user_text', event_id:'q', text:'Question'},
      ]})
      emit('replay_end', {req_id:read().req_id, newest_seq:9, last_seq:9, has_more:false, history_window:proof})
      await flushPromises()
      const text = 'x'.repeat(18000) + 'last visible fragment'
      const chunk = { session_id:sid, type:'agent_text', stream_id:'stream', chunk_seq:0, byte_offset:0, text, streaming:true }
      vm.processEvent(chunk)
      for (let pass = 0; pass < 2; pass++) {
        routeMock.current.params.id = 'other'
        await flushPromises()
        expect(JSON.stringify(writes.mock.calls)).not.toContain('last visible fragment')
        routeMock.current.params.id = sid
        await flushPromises()
        expect(read()).toMatchObject({direction:'forward',last_seq:9,resume_from:[proof]})
        expect(vm.renderMessages[1].content).toBe(text)
        const req_id = read().req_id
        emit('replay_resume_accepted', {req_id})
        if (pass) emit('replay_batch', {req_id,direction:'forward', events:[chunk]})
        emit('replay_end', {req_id,newest_seq:pass ? 10 : 9, count:pass, has_more:false,
          ...(pass ? {history_window:{...proof,first:10,last:10}} : {})})
        await flushPromises()
        expect(vm.renderMessages.map((row:any) => row.content)).toEqual(['Question', text])
      }
      vm.processEvent({...chunk,chunk_seq:1,byte_offset:text.length,text:'!',final:true,total_bytes:text.length+1})
      expect(vm.messages[1]).toMatchObject({content:text+'!',streaming:false})
    } finally { wrapper.unmount() }
  })

  test('merges the replayed prompt before the retained live answer even across separate batches', async () => {
    vi.spyOn(personalReadCache, 'canShowMemoryPreview').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockResolvedValue(null)
    const sid = 'session-http-lan'
    const wrapper = shallowMount(SessionDetail)
    try {
      const vm = wrapper.vm as any
      const emit = (type: string, payload: object) => websocketMock.handlers.get(type)?.({ type, session_id:sid, ...payload })
      const read = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay').at(-1)!
      const proof = { first: 1, last: 1, count: 1, version: 'c'.repeat(64) }
      emit('session_list', { sessions: [sid, 'other'].map(session_id => ({ session_id })) })
      emit('replay_batch', {req_id:read().req_id, direction:'backward', events:[
        {session_id:sid, type:'user_text', event_id:'old', text:'Earlier'},
      ]})
      emit('replay_end', {req_id:read().req_id, newest_seq:1, last_seq:1, has_more:false, history_window:proof})
      await flushPromises()
      const prompt = { session_id:sid, type:'user_text', turn_id:'t2', event_id:'new', text:'Question' }
      const answer = { session_id:sid, type:'agent_text', turn_id:'t2', event_id:'answer', stream_id:'s', chunk_seq:0, byte_offset:0, text:'Answer', streaming:true }
      vm.processEvent(prompt)
      vm.processEvent(answer)
      routeMock.current.params.id = 'other'
      await flushPromises()
      routeMock.current.params.id = sid
      await flushPromises()
      const req_id = read().req_id
      expect(read().direction).toBe('forward')
      emit('replay_resume_accepted', {req_id})
      for (const event of [prompt,answer]) emit('replay_batch', {req_id,direction:'forward',events:[event]})
      emit('replay_end', {req_id,newest_seq:3,last_seq:3,count:2,has_more:false,history_window:{...proof,first:2,last:3,count:2}})
      await flushPromises()
      expect(vm.messages.map((row:any) => row.content)).toEqual(['Earlier','Question','Answer'])
    } finally { wrapper.unmount() }
  })

  test('keeps the DOM and stream assembler on a proven return, retaining unverified fragments in memory only', async () => {
    vi.spyOn(personalReadCache, 'canShowMemoryPreview').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockResolvedValue(null)
    const writes = vi.spyOn(personalReadCache, 'write').mockResolvedValue()
    const sid = 'session-http-lan'
    const wrapper = shallowMount(SessionDetail)
    try {
      const vm = wrapper.vm as any
      const emit = (type: string, payload: object) => websocketMock.handlers.get(type)?.({ type, session_id: sid, ...payload })
      const read = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay').at(-1)!
      const proof = { first: 9, last: 10, count: 2, version: 'b'.repeat(64) }
      emit('session_list', { sessions: [sid, 'other'].map(session_id => ({ session_id })) })
      const chunk = { session_id:sid, type:'agent_text', stream_id:'stream', chunk_seq:0, byte_offset:0, text:'fragment', streaming:true }
      emit('replay_batch', {req_id:read().req_id, direction:'backward', events:[
        {session_id:sid, type:'user_text', event_id:'q', text:'Question'}, chunk,
      ]})
      emit('replay_end', {req_id:read().req_id, newest_seq:10, last_seq:9, has_more:false, history_window:proof})
      await flushPromises()
      const original = vm.messages[1]
      expect(original.content).toBe('fragment')
      routeMock.current.params.id = 'other'
      await flushPromises()
      expect(JSON.stringify(writes.mock.calls)).not.toContain('fragment')
      routeMock.current.params.id = sid
      await flushPromises()
      expect(read()).toMatchObject({direction:'forward',last_seq:10,resume_from:[proof],lazy_tool_results:true})
      const req_id = read().req_id
      expect(vm.renderMessages[1].content).toBe('fragment')
      expect(vm.messages).toHaveLength(0)
      const previewNode = wrapper.findAll('.session-timeline-entry')[1].element
      emit('replay_resume_accepted', {req_id})
      emit('replay_batch', {req_id,direction:'forward',events:[{...chunk,chunk_seq:1,byte_offset:8,text:'!',streaming:false,final:true,total_bytes:9}]})
      emit('replay_end', {req_id,newest_seq:11,last_seq:11,has_more:false,history_window:{...proof,first:11,last:11,count:1}})
      await flushPromises()
      expect(vm.messages[1]).toBe(original)
      expect(vm.messages[1].content).toBe('fragment!')
      expect(wrapper.findAll('.session-timeline-entry')[1].element).toBe(previewNode)
      routeMock.current.params.id = 'other'
      await flushPromises()
      routeMock.current.params.id = sid
      await flushPromises()
      const failed = read()
      emit('replay_end', {req_id:failed.req_id,error:'history_unavailable'})
      await flushPromises()
      expect(read()).toBe(failed)
      expect(vm.renderMessages[1].content).toBe('fragment!')
      expect(vm.historyReadFailed).toBe(true)
      vm.retryHistory()
      expect(read()).toMatchObject({direction:'forward',last_seq:11})
      emit('replay_end', {req_id:read().req_id,history_reset_required:true})
      expect(read().direction).toBe('backward')
      expect(vm.renderMessages).toHaveLength(0)
    } finally { wrapper.unmount() }
  })

  test('sidebar navigation commits immediately but coalesces intermediate replay, list and command requests', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    try {
      const vm = wrapper.vm as any
      const ids = ['session-http-lan', 'B', 'C', 'D']
      const sessions = ids.map(session_id => ({ session_id,agent_type:'codex' }))
      websocketMock.handlers.get('session_list')?.({ sessions })
      await flushPromises()
      vm.sidebarBuckets = { ungrouped: sessions }
      await wrapper.vm.$nextTick()
      websocketMock.send.mockClear()
      for (const row of sessions.slice(1)) {
        expect(vm.currentSidebarRow(row.session_id)).toBeTruthy()
        vm.openSidebarSession(row)
        routeMock.current.params.id = row.session_id
        await wrapper.vm.$nextTick()
        // An outstanding cold request keeps the burst together even when
        // rendering on a busy device delays the second event.
        await vi.advanceTimersByTimeAsync(row.session_id === 'B' ? 310 : 40)
        expect(vm.sessionId).toBe(row.session_id)
      }
      const requests = (type:string) => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === type)
      expect(requests('replay').map(r=>r.session_id)).toEqual(['B'])
      await vi.advanceTimersByTimeAsync(160)
      expect(requests('replay').map(r=>r.session_id)).toEqual(['B','D'])
      expect(requests('list_commands').map(r=>r.session_id)).toEqual(['B','D'])
      expect(requests('list_sessions')).toHaveLength(2)
    } finally { wrapper.unmount() }
  })

  test('fourteen personal rooms resume at their confirmed cursor and recover an invalidated window', async () => {
    vi.spyOn(personalReadCache, 'canShowMemoryPreview').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockResolvedValue(null)
    const first = 'session-http-lan'
    const ids = [first, ...Array.from({ length: 13 }, (_, i) => 'room-' + i)]
    const wrapper = shallowMount(SessionDetail)
    const emit = (type: string, payload: object) => websocketMock.handlers.get(type)?.(payload)
    const lastRead = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay').at(-1)!
    const proof = { first: 10, last: 10, count: 1, version: 'a'.repeat(64) }
    emit('session_list', { sessions: ids.map(session_id => ({ session_id })) })
    for (const id of ids) {
      routeMock.current.params.id = id
      await flushPromises()
      const req_id = lastRead().req_id
      emit('replay_batch', { req_id, session_id: id, direction: 'backward', events: [{session_id:id,type:'user_text',event_id:'q',text:'Question '+id}] })
      emit('replay_end', { req_id, session_id: id, newest_seq:10,last_seq:10,has_more:false,history_window:proof })
      await flushPromises()
    }
    routeMock.current.params.id = first
    await flushPromises()
    const request = lastRead()
    expect(request).toMatchObject({direction:'forward',last_seq:10,resume_from:[proof]})
    expect((wrapper.vm as any).renderMessages.map((row:any)=>row.content)).toEqual(['Question '+first])
    const question = wrapper.get('.session-timeline-entry').element
    emit('replay_resume_accepted', {req_id: request.req_id,session_id:first})
    emit('replay_batch', {req_id:request.req_id,session_id:first,direction:'forward',events:[{session_id:first,type:'agent_text',event_id:'a',text:'New answer'}]})
    emit('replay_end', {req_id:request.req_id,session_id:first,last_seq:11,newest_seq:11,has_more:false,history_window:{...proof,first:11,last:11},status:'idle'})
    await flushPromises()
    expect((wrapper.vm as any).messages.map((m:any)=>m.content)).toEqual(['Question '+first,'New answer'])
    expect(wrapper.get('.session-timeline-entry').element).toBe(question)
    routeMock.current.params.id = ids[1]
    await flushPromises()
    const stale = lastRead()
    emit('replay_end', {req_id:stale.req_id,session_id:ids[1],history_reset_required:true})
    await flushPromises()
    expect(lastRead()).toMatchObject({direction:'backward',session_id:ids[1]})
    expect(lastRead().req_id).not.toBe(stale.req_id)
    wrapper.unmount()
  })

  test('refresh action follows the forward cursor, keeps history and ignores live overlap and late pages', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const sid = 'session-http-lan'
    const emit = (type: string, payload: object) => websocketMock.handlers.get(type)?.({ session_id: sid, ...payload })
    const event = (text: string, seq: number) => ({ type: 'user_text', session_id: sid, text, seq })
    emit('replay_batch', { req_id: 1, direction: 'backward', events: [event('Earlier message', 1)] })
    emit('replay_end', { req_id: 1, last_seq: 1, newest_seq: '10', has_more: false })
    emit('user_text', event('Live arrival', 2))
    emit('session_list', { sessions: [{ session_id: sid, daemon_id: 'd1' }] })
    await wrapper.vm.$nextTick()
    await wrapper.get('.toolbar-more-btn').trigger('click')
    await wrapper.get('[data-toolbar-action="refresh-latest"]').trigger('click')
    const first = websocketMock.send.mock.calls.at(-1)![0]
    expect(first).toMatchObject({ type: 'replay', direction: 'forward', last_seq: 10 })
    emit('replay_batch', { req_id: first.req_id, events: [event('Live arrival', 2), event('Recovered', 3)] })
    emit('replay_end', { req_id: first.req_id, newest_seq: 20, has_more: true })
    const next = websocketMock.send.mock.calls.at(-1)![0]
    expect(next).toMatchObject({ direction: 'forward', last_seq: 20 })
    expect(next.req_id).not.toBe(first.req_id)
    emit('replay_end', { req_id: next.req_id, newest_seq: 20, has_more: false })
    emit('replay_batch', { req_id: first.req_id, events: [event('Late arrival', 4)] })
    expect((wrapper.vm as any).messages.map((m: any) => m.content)).toEqual(['Earlier message', 'Live arrival', 'Recovered'])
    expect((wrapper.vm as any).loadedMinId).toBe(1)
    wrapper.unmount()
  })

  test('cache is a display projection and replay atomically replaces it without duplicating live messages', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name.startsWith('history:') ? [{id:'cached-q',type:'user_text',role:'user',content:'Old question'}, {id:'cached-a',type:'agent_text',content:'Old answer'}] : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    expect(wrapper.find('[data-testid="history-cache-preview"]').exists()).toBe(true)
    expect(vm.messages).toHaveLength(0)
    expect(vm.canWriteWhenConnected).toBe(false)
    websocketMock.handlers.get('replay_batch')?.({ session_id:'session-http-lan', req_id:1, direction:'backward', events:[{type:'user_text',text:'Current question',session_id:'session-http-lan',event_id:'q'}, {type:'agent_text',text:'Current answer',session_id:'session-http-lan',event_id:'a'}] })
    await flushPromises()
    expect(vm.renderMessages[0].content).toBe('Old question')
    vm.processEvent({ type:'agent_text',text:'Live update',session_id:'session-http-lan',event_id:'live' })
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,has_more:false,status:'idle'})
    await flushPromises()
    expect(wrapper.find('[data-testid="history-cache-preview"]').exists()).toBe(false)
    expect(vm.renderMessages.map((m:any)=>m.content)).toEqual(['Current question','Current answer','Live update'])
    wrapper.unmount()
  })

  test('repairs paired Codex rows in an older display preview and retains its anchor', async () => {
    const row = { type: 'user_text', role: 'user', turn_id: 'turn:v1:codex:t', content: '提交代码' }
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name.startsWith('history:') ? {
      version: 2, groups: {}, anchor: { id: 'anchor', top: 20 }, rows: [
        { ...row, id: 'native', reading_event_id: 'codex:33:user:s:t:item:hash' },
        { ...row, id: 'anchor', reading_event_id: 'jsonl:file:404:0' },
        { ...row, id: 'second', reading_event_id: 'jsonl:file:405:0' },
      ],
    } as any : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    expect((wrapper.vm as any).renderMessages.map((m: any) => m.id)).toEqual(['anchor', 'second'])
    wrapper.unmount()
  })

  test('reads the versioned encrypted preview after recreating the detail view', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name.startsWith('history:') ? {
      version: 2,
      rows: [{ id: 'anchor', type: 'agent_text', content: 'Previously visible paragraph' }],
      anchor: { id: 'anchor', top: 27 },
      groups: { previousCall: true },
    } as any : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    expect(vm.renderMessages[0].content).toBe('Previously visible paragraph')
    expect(vm.autoScroll).toBe(false)
    expect(vm.openToolGroups.previousCall).toBe(true)
    expect(vm.canWriteWhenConnected).toBe(false)
    wrapper.unmount()
  })

  test('reveals a deep virtualized anchor when the disk preview arrives after authoritative history', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    let resolve!: (snapshot: any) => void
    vi.spyOn(personalReadCache, 'read').mockImplementation(name => name.startsWith('history:') ? new Promise(r=>{resolve=r}) : Promise.resolve(null))
    const wrapper = shallowMount(SessionDetail)
    try {
      const vm = wrapper.vm as any
      Object.defineProperties(vm.messagesEl, { clientHeight: {value:450}, clientWidth: {value:640} })
      vm.replyWindow.resize()
      const session_id = 'session-http-lan'
      const events = Array.from({length:110}, (_,i) => ({session_id,type:'user_text',text:'Question '+i,event_id:'q'+i}))
      websocketMock.handlers.get('replay_batch')?.({session_id,req_id:1,direction:'backward',events})
      websocketMock.handlers.get('replay_end')?.({session_id,req_id:1,newest_seq:110,last_seq:1,has_more:false})
      await flushPromises()
      expect(vm.visibleReplies.start).toBeGreaterThan(20)
      resolve({version:2,rows:[{id:'old',role:'user',type:'user_text',content:'Question 20',reading_event_id:'q20'}],
        anchor:{id:'old',top:19},groups:{}})
      await flushPromises()
      expect(vm.cachedHistory).toEqual([])
      expect(vm.visibleReplies.start).toBeLessThanOrEqual(20)
      expect(vm.visibleReplies.end).toBeGreaterThan(20)
    } finally { wrapper.unmount() }
  })

  test('late cache cannot replace a completed replay or another route', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    let resolve!: (value:any)=>void
    vi.spyOn(personalReadCache, 'read').mockImplementation(name => name.startsWith('history:') ? new Promise(r=>{resolve=r}) : Promise.resolve(null))
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,has_more:false})
    resolve([{id:'old',type:'agent_text',content:'late cache'}])
    await flushPromises()
    expect((wrapper.vm as any).cachedHistory).toEqual([])
    routeMock.current.params.id='new-session'
    await flushPromises()
    const newResolve=resolve
    routeMock.current.params.id='third-session'
    await flushPromises()
    newResolve([{id:'old',type:'agent_text',content:'wrong session'}])
    await flushPromises()
    expect((wrapper.vm as any).cachedHistory).toEqual([])
    wrapper.unmount()
  })

  test('the session sidebar expands the refreshed group even while its WebSocket snapshot is older', async () => {
    const children = ['one', 'two', 'three'].map(agentId => ({ agentId, title: agentId, kind: 'codex_subagent' }))
    const parent = { session_id: 'parent', daemon_id: 'host', agent_type: 'codex', status: 'idle', children }
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    websocketMock.handlers.get('session_list')?.({ sessions: [{ ...parent, children: [] }] })
    vi.mocked(organization.listOrganizedSessions).mockResolvedValueOnce({
      sessions: [parent], has_more: false, next_cursor: null, revision: 0, order_mode: 'activity',
    })
    websocketMock.handlers.get('session_organization_changed')?.({ session_id: parent.session_id })
    await flushPromises()

    expect(wrapper.findAll('.session-list-item')).toHaveLength(1)
    await wrapper.get('.sl-fold').trigger('click')
    expect(wrapper.findAll('.sl-child-title').map(row => row.text())).toEqual(children.map(child => child.title))
    wrapper.unmount()
  })

  test('sidebar refresh keeps its status row and does not replace loaded projects with a disk preview', async () => {
    const disk = { projects: [{ id: 'old', name: 'Old project', count: 0 }], buckets: {}, ungrouped_count: 0 }
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async key => key.startsWith('organization:') ? disk as any : null)
    let finish!: () => void
    const delayBucket = () => vi.mocked(organization.listOrganizedSessions).mockImplementationOnce(
      () => new Promise(resolve => { finish = () => resolve({ sessions: [], next_cursor: null, has_more: false, revision: 1, order_mode: 'activity' }) }),
    )
    delayBucket()
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan' }] })
    await flushPromises()
    const status = wrapper.get('.session-panel-presence [role="status"]')
    expect(status.text()).toBe('session.cache_updating')
    expect(wrapper.get('.session-list').text()).toContain('Old project')
    finish()
    await flushPromises()
    expect(status.text()).toBe('session.host_filter_presence')
    delayBucket()
    websocketMock.handlers.get('session_discovered')?.({})
    await flushPromises()
    expect(wrapper.get('.session-panel-presence [role="status"]').element).toBe(status.element)
    expect(status.text()).toBe('session.host_filter_presence')
    expect(wrapper.get('.session-list').text()).not.toContain('Old project')
    finish()
    await flushPromises()
    wrapper.unmount()
  })

  test('control failures and old Relay lookup errors keep the draft and visible session', async () => {
    const wrapper = shallowMount(SessionDetail)
    const vm = wrapper.vm as any
    const id = 'session-http-lan'
    const row = { session_id: id, daemon_id: 'host', title: 'Original', status: 'running', agent_type: 'codex',
      source: 'terminal', control_mode: 'managed', capabilities: ['message_acceptance_receipt'], daemon_online: true }
    const emit = (type: string, payload: any) => websocketMock.handlers.get(type)?.({ session_id: id, ...payload })
    emit('session_list', { sessions: [row] })
    await flushPromises()
    await wrapper.get('.chat-textarea').setValue('keep draft')
    expect(vm.messageInput).toBe('keep draft')
    const get = vi.mocked(organization.getSessionSummary)
    get.mockResolvedValueOnce(row)
    emit('error', { error: 'session not found or not owned' })
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith(id)
    for (const code of ['queue_hold_failed', 'session_control_unavailable', 'session_not_found', 'daemon_unreachable']) {
      emit('error', { code, operation: 'session_interrupt', error: 'session not found or not owned' })
    }
    emit('error', { code: 'session_access_denied', operation: 'replay', req_id: -10 })
    emit('error', { code: 'session_access_denied', operation: 'get_session_meta', request_id: 'previous' })
    emit('session_list', { sessions: [row] })
    await flushPromises()
    expect(vm.allSessions).toHaveLength(1)
    expect(vm.accessDenied).toBe(false)
    expect(vm.messageInput).toBe('keep draft')
    get.mockRejectedValueOnce({ status: 503, message: 'not found' })
    emit('error', { error: 'session not found or not owned' })
    await flushPromises()
    expect(vm.accessDenied).toBe(false)
    expect(vm.messageInput).toBe('keep draft')
    get.mockRejectedValueOnce({ status: 404 })
    emit('error', { error: 'session not found or not owned' })
    await flushPromises()
    expect(vm.accessDenied).toBe(true)
    expect(vm.allSessions).toEqual([])
    expect(vm.messageInput).toBe('')
    wrapper.unmount()
  })

  test('only a fresh owner check after reconnect restores a revoked session', async () => {
    const wrapper = shallowMount(SessionDetail)
    const row = { session_id: 'session-http-lan', title: 'Restored' }
    const vm = wrapper.vm as any
    const emit = (type: string, payload: any) => websocketMock.handlers.get(type)?.(payload)
    emit('session_list', { sessions: [row] })
    await flushPromises()
    emit('error', { ...row, code: 'session_access_denied', operation: 'replay' })
    emit('session_list', { sessions: [row] })
    expect(vm.accessDenied).toBe(true)
    expect(vm.allSessions).toEqual([])
    vi.mocked(organization.getSessionSummary).mockResolvedValueOnce(row)
    emit('connection_restored', {})
    await flushPromises()
    emit('session_list', { sessions: [row] })
    expect(vm.accessDenied).toBe(false)
    expect(vm.allSessions).toHaveLength(1)
    emit('session_access_revoked', row)
    expect(vm.accessDenied).toBe(true)
    wrapper.unmount()
  })

  test('a late access check cannot revoke another session after navigation', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    let reject!: (reason: any) => void
    vi.mocked(organization.getSessionSummary).mockReturnValueOnce(new Promise((_, r) => { reject = r }))
    websocketMock.handlers.get('error')?.({session_id:'session-http-lan',error:'session not found or not owned'})
    routeMock.current.params.id = 'other'
    await wrapper.vm.$nextTick()
    reject({ status: 403 })
    await flushPromises()
    expect((wrapper.vm as any).accessDenied).toBe(false)
    wrapper.unmount()
  })

  test('cache denial removes preview while transient replay errors keep it marked stale', async () => {
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name.startsWith('history:') ? [{id:'old',type:'agent_text',content:'cached'}] : null)
    const remove = vi.spyOn(personalReadCache, 'remove').mockResolvedValue()
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,error:'history_unavailable'})
    await flushPromises()
    expect(wrapper.get('[data-testid="history-cache-preview"]').text()).toBe('session.cache_failed')
    websocketMock.handlers.get('error')?.({session_id:'session-http-lan',error:'session not found or not owned'})
    await flushPromises()
    expect((wrapper.vm as any).cachedHistory).toEqual([])
    expect(remove).toHaveBeenCalled()
    wrapper.unmount()
  })

  test('fullscreen immediately precedes actions; sharing only appears in that menu', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions:[{session_id:'session-http-lan'}] })
    await flushPromises()
    expect(wrapper.findComponent({name:'TopbarGithubLink'}).exists()).toBe(false)
    expect(wrapper.get('.toolbar-more-btn').element.previousElementSibling?.tagName.toLowerCase()).toBe('session-fullscreen-toggle-stub')
    expect(wrapper.find('[data-toolbar-action="share"]').exists()).toBe(false)
    await wrapper.get('.toolbar-more-btn').trigger('click')
    await wrapper.get('[data-toolbar-action="share"]').trigger('click')
    expect((wrapper.vm as any).showShareManager).toBe(true)
    expect((wrapper.vm as any).toolbarOverflowOpen).toBe(false)
    wrapper.unmount()
  })

  test('loading older history advertises progress, deduplicates repeated gestures and restores runtime status', async () => {
    const wrapper=shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({sessions:[{session_id:'session-http-lan'}]})
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,has_more:false,status:'idle'})
    await flushPromises()
    const vm=wrapper.vm as any
    vm.hasMore=true; vm.loadedMinId=100
    const before=websocketMock.send.mock.calls.filter(([m])=>m.type==='replay').length
    for(let i=0;i<3;i++) {
      vm.onHistoryTouchStart({touches:[{clientY:100}]})
      vm.onHistoryTouchEnd({changedTouches:[{clientY:160}]})
    }
    await flushPromises()
    expect(websocketMock.send.mock.calls.filter(([m])=>m.type==='replay')).toHaveLength(before+1)
    expect(wrapper.get('.status-pill').classes()).toContain('loading-more')
    expect(wrapper.get('.status-pill').attributes('aria-busy')).toBe('true')
    expect(wrapper.get('.status-pill').text()).toBe('session.history_loading_more')
    const request=websocketMock.send.mock.calls.map(([m])=>m).filter(m=>m.type==='replay').at(-1)!
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,has_more:false,status:'idle'})
    await flushPromises()
    expect(wrapper.get('.status-pill').classes()).not.toContain('loading-more')
    expect(wrapper.get('.status-pill').text()).toBe('session.status.idle')
    wrapper.unmount()
  })

  test('a bounded history fill releases the cached preview independently of the managed composer', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name =>
      name.startsWith('history:') ? { version: 2, rows: [{ id: 'old', type: 'agent_text', content: 'Old preview' }],
        anchor: { id: 'old', top: 0 }, groups: {} } as any : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const sid = 'session-http-lan'
    const emit = (type: string, data: Record<string, unknown>) =>
      websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    emit('session_list', { sessions: [{ session_id: sid, daemon_id: 'd1', daemon_online: true,
      source: 'terminal', agent_type: 'codex', control_mode: 'managed', capabilities: ['message_acceptance_receipt'] }] })
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('.unmanaged-readonly-notice').exists()).toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9000)
    emit('replay_batch', { req_id: 1, direction: 'backward', events: [
      { type: 'user_text', text: 'Latest from Relay', session_id: sid, event_id: 'current' }] })
    emit('replay_end', { req_id: 1, newest_seq: 150, last_seq: 100, has_more: true, status: 'idle' })
    await flushPromises()
    expect(wrapper.find('[data-testid="history-cache-preview"]').exists()).toBe(false)
    expect((wrapper.vm as any).renderMessages.map((row: any) => row.content)).toEqual(['Latest from Relay'])
    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeUndefined()
    await wrapper.get('.toolbar-more-btn').trigger('click')
    await wrapper.get('[data-toolbar-action="refresh-latest"]').trigger('click')
    const request = websocketMock.send.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ direction: 'forward', last_seq: 150 })
    emit('replay_end', { req_id: request.req_id, newest_seq: 150, has_more: false })
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.latest-refresh-feedback').text()).toBe('session.latest_current')
    wrapper.unmount()
  })

  test('manual refresh publishes the accepted page while older history is locating the cached anchor', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.spyOn(personalReadCache, 'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache, 'read').mockImplementation(async name => name.startsWith('history:') ? {
      version: 2, rows: [{ id: 'anchor', type: 'agent_text', content: 'Earlier reading position' }],
      anchor: { id: 'anchor', top: 0 }, groups: {},
    } as any : null)
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const sid = 'session-http-lan'
    const emit = (type: string, data: Record<string, unknown>) =>
      websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    emit('replay_batch', { req_id: 1, direction: 'backward', events: [
      { type: 'user_text', text: 'Already fetched', session_id: sid, event_id: 'latest' }] })
    emit('replay_end', { req_id: 1, newest_seq: 150, last_seq: 100, has_more: true })
    await flushPromises()
    expect((wrapper.vm as any).isLoadingBackward).toBe(true)
    expect(wrapper.find('[data-testid="history-cache-preview"]').exists()).toBe(true)
    await wrapper.get('.toolbar-more-btn').trigger('click')
    await wrapper.get('[data-toolbar-action="refresh-latest"]').trigger('click')
    const request = websocketMock.send.mock.calls.at(-1)![0]
    expect(request).toMatchObject({ direction: 'forward', last_seq: 150 })
    emit('replay_end', { req_id: request.req_id, newest_seq: 150, has_more: false })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="history-cache-preview"]').exists()).toBe(false)
    expect((wrapper.vm as any).renderMessages.map((row: any) => row.content)).toEqual(['Already fetched'])
    wrapper.unmount()
  })

  test('manual refresh retries the newest page after the first read fails without a cursor', async () => {
    const wrapper = shallowMount(SessionDetail)
    const sid = 'session-http-lan'
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: sid, daemon_id: 'd1' }] })
    websocketMock.handlers.get('replay_end')?.({ session_id: sid, req_id: 1, error: 'history_unavailable' })
    await flushPromises()
    await wrapper.get('.toolbar-more-btn').trigger('click')
    await wrapper.get('[data-toolbar-action="refresh-latest"]').trigger('click')
    const requests = websocketMock.send.mock.calls.map(([message]) => message).filter(message => message.type === 'replay')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ session_id: sid, direction: 'backward', req_id: 2 })
    expect(requests[1].last_seq).toBeUndefined()
    wrapper.unmount()
  })

  test('loads a partial reply’s earlier prompt from its history cursor only once', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const sid = 'session-http-lan'
    const emit = (type: string, data: Record<string, unknown>) =>
      websocketMock.handlers.get(type)?.({ session_id: sid, ...data })
    emit('replay_batch', { req_id: 1, direction: 'backward', events: [
      { type: 'agent_text', session_id: sid, text: 'Earlier reply', turn_id: 't', event_id: 'reply' },
      ...Array.from({ length: 24 }, (_, i) => ({ type: 'user_text', session_id: sid, text: 'Next ' + i, event_id: 'next-' + i })),
    ] })
    emit('replay_end', { req_id: 1, last_seq: 80, newest_seq: 104, has_more: true, status: 'idle' })
    await flushPromises()
    const button = wrapper.get('.reply-partial button')
    const pages = () => websocketMock.send.mock.calls.map(([m]) => m).filter(m => m.type === 'replay')
    const previous = pages().length
    await button.trigger('click')
    await button.trigger('click')
    expect(pages()).toHaveLength(previous + 1)
    const request = pages().at(-1)!
    expect(request).toMatchObject({ direction: 'backward', last_seq: 80 })
    emit('replay_batch', { req_id: request.req_id, direction: 'backward', events: [
      { type: 'user_text', session_id: sid, text: 'Earlier question', turn_id: 't', event_id: 'prompt' },
    ] })
    emit('replay_end', { req_id: request.req_id, last_seq: 1, has_more: false })
    await flushPromises()
    expect(wrapper.find('.reply-partial').exists()).toBe(false)
    expect((wrapper.vm as any).messages[0].content).toBe('Earlier question')
    wrapper.unmount()
  })

  test('tool-dense initial pages keep the cached viewport until enough authoritative content is available', async () => {
    vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{callback(0);return 1})
    vi.spyOn(personalReadCache,'valid').mockReturnValue(true)
    vi.spyOn(personalReadCache,'read').mockImplementation(async name=>name.startsWith('history:') ? [{id:'cached',type:'agent_text',content:'Keep this full cached preview'}] : null)
    const wrapper=shallowMount(SessionDetail)
    await flushPromises()
    websocketMock.handlers.get('replay_batch')?.({session_id:'session-http-lan',req_id:1,direction:'backward',events:[{type:'tool_call',session_id:'session-http-lan',call_id:'t1',tool:'Read',input:'{}'},{type:'tool_result',session_id:'session-http-lan',call_id:'t1',output:'done'}]})
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,last_seq:100,has_more:true,status:'idle'})
    await flushPromises()
    expect((wrapper.vm as any).cachedHistory).toHaveLength(1)
    expect((wrapper.vm as any).isLoadingBackward).toBe(true)
    const request=websocketMock.send.mock.calls.map(([m])=>m).filter(m=>m.type==='replay').at(-1)!
    websocketMock.handlers.get('replay_batch')?.({session_id:'session-http-lan',req_id:request.req_id,direction:'backward',events:Array.from({length:25},(_,i)=>({type:'user_text',session_id:'session-http-lan',text:'Older question '+i,event_id:'older-'+i}))})
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,last_seq:1,has_more:false,status:'idle'})
    await flushPromises()
    expect((wrapper.vm as any).cachedHistory).toHaveLength(0)
    expect((wrapper.vm as any).messages.filter((m:any)=>m.role==='user')).toHaveLength(25)
    wrapper.unmount()
  })

  test('Team return routes neither hydrate nor persist history when navigating away', async () => {
    routeMock.current.query.return_team_session='team-session'
    const read=vi.spyOn(personalReadCache,'read').mockResolvedValue(null)
    const write=vi.spyOn(personalReadCache,'write').mockResolvedValue()
    const wrapper=shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({sessions:[{session_id:'session-http-lan'}]})
    websocketMock.handlers.get('replay_batch')?.({session_id:'session-http-lan',req_id:1,events:[{type:'agent_text',text:'private team',session_id:'session-http-lan'}]})
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:1,has_more:false})
    await flushPromises()
    routeMock.current.params.id='next'
    await flushPromises()
    expect(read.mock.calls.some(([name])=>name.startsWith('history:'))).toBe(false)
    expect(write.mock.calls.some(([name])=>name.startsWith('history:'))).toBe(false)
    wrapper.unmount()
  })

  test('fullscreen preserves messages and draft without another replay, and resets on navigation', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const vm = wrapper.vm as any
    vm.messages = [{type:'agent_text',content:'Retain this answer'}]
    vm.messageInput = 'Keep this draft'
    const before = websocketMock.send.mock.calls.length
    wrapper.findComponent({name:'SessionFullscreenToggle'}).vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(wrapper.get('.session-layout').classes()).toContain('session-fullscreen')
    expect(vm.messages[0].content).toBe('Retain this answer')
    expect(vm.messageInput).toBe('Keep this draft')
    expect(websocketMock.send.mock.calls.length).toBe(before)
    routeMock.current.params.id = 'another-session'
    await flushPromises()
    expect(wrapper.get('.session-layout').classes()).not.toContain('session-fullscreen')
    wrapper.unmount()
  })

  test('replayed retry echoes retain one question and separate copy ranges', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const vm=wrapper.vm as any
    for (const event of [
      {type:'user_text',text:'Question',turn_id:'root',event_id:'q'},
      {type:'agent_text',text:'Original answer',turn_id:'root'},
      {type:'user_text',text:'Question',turn_id:'attempt',retry_of_turn_id:'root',msg_id:'retry-id',event_id:'retry-echo'},
      {type:'user_text',text:'Question',turn_id:'attempt',event_id:'native',part_id:'native-part'},
      {type:'agent_text',text:'New answer',turn_id:'attempt'},
    ]) vm.processEvent({...event,session_id:'session-http-lan'})
    await flushPromises()
    expect(wrapper.findAll('[data-user-message-id]')).toHaveLength(1)
    expect(wrapper.findAllComponents({name:'ReplyFooter'}).map(f=>f.props('content'))).toEqual(['Original answer','New answer'])
    expect(vm.messages.filter((m:any)=>m.role==='user')).toHaveLength(2)
    expect(vm.latestPrompt.id).toBe(String(vm.messages.find((m:any)=>m.turn_id==='root').id))
    wrapper.unmount()
  })

  test('groups all answer paragraphs around tools into one reply and keeps two questions separate', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const vm = wrapper.vm as any
    vm.messages = [
      {id:'q1',role:'user',type:'user_text',content:'First question'},
      {id:'a1',role:'agent',type:'agent_text',content:'First paragraph'},
      {id:'t1',role:'agent',type:'tool_call',tool:'Read',content:''},
      {id:'a2',role:'agent',type:'agent_text',content:'Second paragraph'},
      {id:'q2',role:'user',type:'user_text',content:'Second question'},
      {id:'a3',role:'agent',type:'agent_text',content:'Another answer'},
    ]
    await flushPromises()
    expect(wrapper.findAll('.unified-reply')).toHaveLength(2)
    expect(wrapper.findAll('.reply-identity')).toHaveLength(2)
    const footers=wrapper.findAllComponents({name:'ReplyFooter'})
    expect(footers).toHaveLength(2)
    expect(footers[0].props('content')).toBe('First paragraph\n\nSecond paragraph')
    expect(wrapper.findAll('[data-user-message-id]')).toHaveLength(2)
    wrapper.unmount()
  })

  test('only the latest accepted user prompt anchors the stream and a jump stops live following', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const vm = wrapper.vm as any
    vm.processEvent({ type: 'user_text', session_id: 'session-http-lan', text: 'Original question', msg_id: 'question' })
    vm.processEvent({ type: 'agent_text', session_id: 'session-http-lan', text: 'A long reply' })
    vm.messages.push({ id: 'pending', role: 'user', type: 'user_text', content: 'Unsent question', deliveryStatus: 'pending' })
    await flushPromises()
    const anchor = wrapper.findComponent({ name: 'SessionPromptAnchor' })
    expect(anchor.exists()).toBe(true)
    expect(anchor.props('message')?.text).toBe('Original question')
    anchor.vm.$emit('navigate')
    await flushPromises()
    expect(vm.autoScroll).toBe(false)
    vm.messages.at(-1).deliveryStatus = 'accepted'
    await flushPromises()
    expect(anchor.props('message')?.text).toBe('Unsent question')
    routeMock.current.params.id = 'another-session'
    await flushPromises()
    expect(wrapper.findComponent({ name: 'SessionPromptAnchor' }).props('message')).toBeNull()
    wrapper.unmount()
  })

  test('a failed body read shows retry and does not claim that the conversation is empty', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const request = websocketMock.send.mock.calls.map(([msg])=>msg).filter(msg=>msg.type==='replay').at(-1)!
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,error:'history_unavailable',retryable:true,count:0,has_more:false})
    await flushPromises()
    expect(wrapper.text()).toContain('session.history_busy')
    expect(wrapper.find('.chat-empty-state').exists()).toBe(false)
    const vm=wrapper.vm as any
    expect(vm.isLoading).toBe(false)
    wrapper.unmount()
  })
  test('task snapshots finish independently of body cursors and ignore stale responses', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const request = websocketMock.send.mock.calls.map(([msg])=>msg).filter(msg=>msg.type==='replay').at(-1)!
    expect(request.task_snapshot).toBe(true)
    websocketMock.handlers.get('replay_batch')?.({session_id:'session-http-lan',req_id:request.req_id,direction:'backward',events:[{type:'agent_text',session_id:'session-http-lan',text:'Body'}]})
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,last_seq:100,has_more:false,task_snapshot_status:'pending'})
    await flushPromises()
    const vm=wrapper.vm as any
    expect(vm.isLoading).toBe(false)
    const handler=websocketMock.handlers.get('task_snapshot')
    expect(handler).toBeTypeOf('function')
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'partial',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'other-8',part_id:'other',revision:8,plan:[{step:'Historical source',status:'pending'}]}]})
    expect(vm.currentPlan?.items.map((item:any)=>item.step)).toEqual(['Historical source'])
    expect(vm.taskSnapshotError).toBe(false)
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'complete',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'plan-9',part_id:'plan',revision:9,plan:[{step:'Main source',status:'in_progress'}]}]})
    expect(vm.currentPlan?.items.map((item:any)=>item.step)).toEqual(['Historical source','Main source'])
    websocketMock.handlers.get('agent_plan')?.({type:'agent_plan',session_id:'session-http-lan',event_id:'other-10',part_id:'other',revision:10,plan:[{step:'New live revision',status:'completed'}]})
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'partial',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'other-7',part_id:'other',revision:7,plan:[{step:'Stale snapshot',status:'pending'}]}]})
    expect(vm.currentPlan?.items.map((item:any)=>item.step)).toEqual(['New live revision','Main source'])
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'complete',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'plan-clear-10',part_id:'plan',revision:10,status:'cleared',plan:[]}]})
    expect(vm.currentPlan?.items.map((item:any)=>item.step)).toEqual(['New live revision'])
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'complete',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'other-clear-11',part_id:'other',revision:11,status:'cleared',plan:[]}]})
    expect(vm.currentPlan).toBeUndefined()
    handler?.({session_id:'session-http-lan',req_id:request.req_id,status:'complete',events:[{type:'agent_plan',session_id:'session-http-lan',event_id:'other-stale-10',part_id:'other',revision:10,plan:[{step:'Must not resurrect',status:'pending'}]}]})
    expect(vm.currentPlan).toBeUndefined()
    expect(vm.loadedMinId).toBe(100)
    expect(vm.taskSnapshotError).toBe(false)
    handler?.({session_id:'session-http-lan',req_id:Number(request.req_id)-1,status:'error'})
    expect(vm.taskSnapshotError).toBe(false)
    expect(vm.messages.filter((m:any)=>m.type==='agent_text').map((m:any)=>m.content)).toEqual(['Body'])
    wrapper.unmount()
  })
  test('task snapshot errors retain the conversation and expose independent retry', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const request = websocketMock.send.mock.calls.map(([msg])=>msg).filter(msg=>msg.type==='replay').at(-1)!
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,has_more:false,task_snapshot_status:'pending'})
    websocketMock.handlers.get('task_snapshot')?.({session_id:'session-http-lan',req_id:request.req_id,status:'error',retryable:true})
    await flushPromises()
    expect(wrapper.find('[data-testid="task-snapshot-error"]').exists()).toBe(true)
    const count=websocketMock.send.mock.calls.filter(([msg])=>msg.type==='replay').length
    await wrapper.get('[data-testid="task-snapshot-error"] button').trigger('click')
    expect(websocketMock.send).toHaveBeenCalledWith({type:'replay_task_snapshot',session_id:'session-http-lan',req_id:request.req_id})
    expect(websocketMock.send.mock.calls.filter(([msg])=>msg.type==='replay')).toHaveLength(count)
    wrapper.unmount()
  })
  test('a missing snapshot times out and its retry remains available', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    const request = websocketMock.send.mock.calls.map(([msg])=>msg).filter(msg=>msg.type==='replay').at(-1)!
    websocketMock.handlers.get('replay_end')?.({session_id:'session-http-lan',req_id:request.req_id,has_more:false,task_snapshot_status:'pending'})
    await vi.advanceTimersByTimeAsync(3000)
    await wrapper.get('[data-testid="task-snapshot-error"] button').trigger('click')
    expect(websocketMock.send).toHaveBeenCalledWith({type:'replay_task_snapshot',session_id:'session-http-lan',req_id:request.req_id})
    wrapper.unmount()
    vi.useRealTimers()
  })
  beforeEach(() => {
    resetAgentPlanProgressForTests()
    localStorage.removeItem('pocketctl.mobile.showToolCalls')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })))
    routeMock.current = reactive({ params: { id: 'session-http-lan' }, query: {} as Record<string, string> })
    websocketMock.handlers.clear()
    routeMock.replace.mockClear()
    websocketMock.operations.length = 0
    websocketMock.send.mockClear()
    websocketMock.send.mockImplementation((message: Record<string, unknown>) => {
      websocketMock.operations.push(`send:${String(message.type)}`)
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  test('mobile skips hidden-tool pages, excludes live messages from the history target, and stops at visible history', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    function page(events: any[], cursor: number) {
      const request = websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay').at(-1)!
      websocketMock.handlers.get('replay_batch')?.({ session_id: 'session-http-lan', req_id: request.req_id, direction: 'backward', events })
      websocketMock.handlers.get('replay_end')?.({ session_id: 'session-http-lan', req_id: request.req_id, last_seq: cursor, has_more: true, status: 'running' })
    }
    page([{ type: 'tool_call', session_id: 'session-http-lan', tool: 'Read', call_id: 'hidden', input: '{}' }], 100)
    await flushPromises()
    expect(websocketMock.send.mock.calls.filter(([m]) => m.type === 'replay')).toHaveLength(2)
    expect(vm.renderMessages).toHaveLength(0)
    for (let n = 0; n < 20; n++) vm.processEvent({ type: 'user_text', session_id: 'session-http-lan', text: `live-${n}`, msg_id: `live-${n}` })
    page([{ type: 'tool_call', session_id: 'session-http-lan', tool: 'Bash', call_id: 'hidden2', input: '{}' }], 80)
    await flushPromises()
    expect(websocketMock.send.mock.calls.filter(([m]) => m.type === 'replay')).toHaveLength(3)
    page(Array.from({length: 20}, (_, n) => ({ type: 'user_text', session_id: 'session-http-lan', text: `history-${n}`, msg_id: `history-${n}` })), 40)
    await flushPromises()
    expect(websocketMock.send.mock.calls.filter(([m]) => m.type === 'replay')).toHaveLength(3)
    expect(vm.isLoadingBackward).toBe(false)
    expect(vm.messages.filter((m: any) => m.type === 'tool_call')).toHaveLength(2)
    wrapper.unmount()
  })

  test('a replay queued through 4029 handshakes starts its page deadline on admission', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    vm.connected = false
    vm.loadHistory(false)
    const requests = () => websocketMock.send.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'replay')
    const request = requests().at(-1)!
    const count = requests().length
    await vi.advanceTimersByTimeAsync(15_612)
    expect(vm.isLoading).toBe(true)
    vm.connected = true
    await wrapper.vm.$nextTick()
    await vi.advanceTimersByTimeAsync(60)
    expect(requests()).toHaveLength(count)
    websocketMock.handlers.get('replay_end')?.({ session_id: 'session-http-lan', req_id: request.req_id, last_seq: 5197, newest_seq: 62622, has_more: false })
    await flushPromises()
    expect(vm.latestCursor).toBe(62622)
    expect(vm.isLoading).toBe(false)
    expect(vm.historyReadFailed).toBe(false)
    wrapper.unmount()
  })

  test('mobile timeout releases loading and rejects a late page without advancing its cursor', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const request = websocketMock.send.mock.calls.map(([msg]) => msg).find(msg => msg.type === 'replay')!
    await vi.advanceTimersByTimeAsync(10_001)
    const vm = wrapper.vm as any
    expect(vm.isLoading).toBe(false)
    websocketMock.handlers.get('replay_end')?.({ session_id: 'session-http-lan', req_id: request.req_id, last_seq: 100, has_more: true })
    expect(vm.loadedMinId).toBe(0)
    expect(vm.historyFeedback).toBe('session.history_partial_failure')
    wrapper.unmount()
  })

  test('waits for an authoritative personal list before displaying zero sessions and offers a bounded retry', async () => {
    vi.useFakeTimers()
    routeMock.current.params.id = 'default'
    const wrapper = shallowMount(SessionDetail)
    try {
      await flushPromises()
      expect(wrapper.find('.chat-welcome').exists()).toBe(false)
      expect(wrapper.get('.session-panel-heading-copy').text()).not.toContain('session.count_summary')
      expect(wrapper.get('.session-panel-heading-copy h3').text()).toContain('nav.sessions')
      expect(wrapper.find('.ungrouped-heading small').exists()).toBe(false)
      expect(wrapper.find('.archived-entry span').exists()).toBe(false)
      expect(wrapper.find('[data-testid="session-list-loading"]').exists()).toBe(true)
      websocketMock.handlers.get('session_list')?.({ daemon_id: 'd1', sessions: [] })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(wrapper.find('.chat-welcome').exists()).toBe(false)
      websocketMock.send.mockClear()
      await wrapper.get('[data-testid="session-list-retry"]').trigger('click')
      expect(websocketMock.send).toHaveBeenCalledWith({type:'list_sessions'})
      websocketMock.handlers.get('session_list')?.({ sessions: [] })
      await flushPromises()
      expect(wrapper.find('[data-testid="session-list-loading"]').exists()).toBe(false)
      expect(wrapper.get('.archived-entry span').text()).toBe('0')
      expect(wrapper.get('.session-panel-heading-copy').text()).toContain('session.count_summary')
      expect(wrapper.find('.chat-welcome').exists()).toBe(true)
    } finally { wrapper.unmount() }
  })

  test('resolves default from the arriving list without requesting a placeholder session', async () => {
    routeMock.current.params.id = 'default'
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    expect(websocketMock.send.mock.calls.some(([msg]) => msg.session_id === 'default')).toBe(false)
    websocketMock.handlers.get('session_list')?.({ sessions: [] })
    await flushPromises()
    expect(routeMock.replace).not.toHaveBeenCalled()
    expect((wrapper.vm as any).isLoading).toBe(false)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'real-session', daemon_id: 'd1' }] })
    await flushPromises()
    expect(routeMock.replace).toHaveBeenCalledWith({ path: '/session/real-session' })
    routeMock.current.params.id = 'real-session'
    await flushPromises()
    expect(websocketMock.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'replay', session_id: 'real-session' }))
    expect(websocketMock.send.mock.calls.some(([msg]) => msg.session_id === 'default')).toBe(false)
    wrapper.unmount()
  })

  test('direct archive entry selects an archived session and preserves its filter during navigation', async () => {
    routeMock.current.params.id = 'default'
    routeMock.current.query.view = 'archived'
    vi.spyOn(organization, 'listOrganizedSessions').mockResolvedValue({
      sessions: [{ session_id: 'active-session', daemon_id: 'd1' }, { session_id: 'archived-session', daemon_id: 'd1', archived_at: '2026-10-02T00:00:00Z' }],
      has_more: false, next_cursor: null, revision: 1, order_mode: 'activity',
    })
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'active-session', daemon_id: 'd1' }] })
    await flushPromises()
    expect(routeMock.replace).toHaveBeenCalledWith({ path: '/session/archived-session', query: { view: 'archived' } })
    expect(routeMock.replace.mock.calls.every(([location]) => location.path !== '/session/active-session')).toBe(true)
    expect((wrapper.vm as any).sidebarEntries.map((item: any) => item.session_id)).toEqual(['archived-session'])
    wrapper.unmount()
  })

  test('resolves a reused detail route from cached sessions without replaying default', async () => {
    const wrapper = shallowMount(SessionDetail)
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'session-http-lan', daemon_id: 'd1' }] })
    await flushPromises()
    websocketMock.send.mockClear()
    routeMock.current.params.id = 'default'
    await flushPromises()
    expect(routeMock.replace).toHaveBeenCalledWith({ path: '/session/session-http-lan' })
    expect(websocketMock.send.mock.calls.some(([msg]) => msg.session_id === 'default')).toBe(false)
    wrapper.unmount()
  })

  test('keeps a new-session form open when the initial session list arrives', async () => {
    routeMock.current.params.id = 'default'
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    ;(wrapper.vm as any).showNewSession = true
    websocketMock.handlers.get('session_list')?.({ sessions: [{ session_id: 'real-session', daemon_id: 'd1' }] })
    await flushPromises()
    expect(routeMock.replace).not.toHaveBeenCalled()
    expect((wrapper.vm as any).showNewSession).toBe(true)
    ;(wrapper.vm as any).showNewSession = false
    await flushPromises()
    expect(routeMock.replace).toHaveBeenCalledWith({ path: '/session/real-session' })
    wrapper.unmount()
  })

  test('registers replay handlers and loads history without crypto on an HTTP LAN origin', async () => {
    vi.stubGlobal('crypto', undefined)

    const wrapper = shallowMount(SessionDetail)
    await flushPromises()

    const replayHandlerIndex = websocketMock.operations.indexOf('on:replay_batch')
    const replaySendIndex = websocketMock.operations.indexOf('send:replay')
    expect(replayHandlerIndex).toBeGreaterThanOrEqual(0)
    expect(replayHandlerIndex).toBeLessThan(replaySendIndex)

    websocketMock.handlers.get('session_list')?.({
      type: 'session_list',
      sessions: [{ session_id: 'session-http-lan', daemon_id: 'daemon-1', status: 'completed' }],
    })
    websocketMock.handlers.get('replay_batch')?.({
      type: 'replay_batch', session_id: 'session-http-lan', req_id: 1,
      events: [{ type: 'user_text', session_id: 'session-http-lan', text: 'LAN history loaded' }],
    })
    websocketMock.handlers.get('replay_end')?.({
      type: 'replay_end', session_id: 'session-http-lan', req_id: 1, has_more: false,
    })
    await wrapper.vm.$nextTick()

    expect((wrapper.vm as any).messages.map((message: any) => message.content)).toEqual(['LAN history loaded'])
    expect((wrapper.vm as any).isLoading).toBe(false)
    wrapper.unmount()
  })

  test('reconnect rebuilds history once and preserves distinct same-text turns and pending sends', async () => {
    const wrapper = shallowMount(SessionDetail)
    await flushPromises()
    const vm = wrapper.vm as any
    const events = [
      { type: 'user_text', text: 'repeat', msg_id: 'first' },
      { type: 'agent_text', text: 'answer one' },
      { type: 'user_text', text: 'repeat', msg_id: 'second' },
      { type: 'agent_text', text: 'answer two' },
    ].map(event => ({ ...event, session_id: 'session-http-lan' }))
    const replay = async () => {
      const req = websocketMock.send.mock.calls.map(([m]) => m).filter(m => m.type === 'replay').at(-1)!
      websocketMock.handlers.get('replay_batch')?.({ session_id: 'session-http-lan', req_id: req.req_id, events })
      websocketMock.handlers.get('replay_end')?.({ session_id: 'session-http-lan', req_id: req.req_id, has_more: false, status: 'idle' })
      await flushPromises()
    }
    await replay()
    const pending = { id: 'local', type: 'user_text', role: 'user', content: 'not acknowledged', __msg_id: 'pending-send', deliveryStatus: 'pending' }
    vm.messages.push(pending)
    for (let count = 0; count < 2; count++) {
      websocketMock.handlers.get('connection_restored')?.({})
      await replay()
      expect(vm.messages.map((m: any) => m.content)).toEqual(['repeat', 'answer one', 'repeat', 'answer two', 'not acknowledged'])
    }
    events.push({ type: 'user_text', text: 'not acknowledged', msg_id: 'pending-send', session_id: 'session-http-lan' })
    websocketMock.handlers.get('connection_restored')?.({})
    await replay()
    expect(vm.messages.filter((m: any) => m.content === 'not acknowledged')).toHaveLength(1)
    expect(vm.messages.at(-1).__echo_reconciled).toBe(true)
    wrapper.unmount()
  })

  test('keeps replay usable when an auxiliary session request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    websocketMock.send.mockImplementation((message: Record<string, unknown>) => {
      websocketMock.operations.push(`send:${String(message.type)}`)
      if (message.type === 'get_session_meta') throw new Error('auxiliary unavailable')
      return true
    })

    const wrapper = shallowMount(SessionDetail)
    await flushPromises()

    websocketMock.handlers.get('replay_batch')?.({
      type: 'replay_batch', session_id: 'session-http-lan', req_id: 1,
      events: [{ type: 'user_text', session_id: 'session-http-lan', text: 'Replay survived' }],
    })
    websocketMock.handlers.get('replay_end')?.({
      type: 'replay_end', session_id: 'session-http-lan', req_id: 1, has_more: false,
    })
    await wrapper.vm.$nextTick()

    expect((wrapper.vm as any).messages.map((message: any) => message.content)).toEqual(['Replay survived'])
    expect((wrapper.vm as any).isLoading).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      '[session-history] auxiliary request failed',
      expect.objectContaining({ operation: 'get_session_meta' }),
    )
    wrapper.unmount()
  })

  test('shows an accessible loading animation instead of the empty-session state', async () => {
    const wrapper = shallowMount(SessionDetail)
    await wrapper.vm.$nextTick()

    const loading = wrapper.get('[data-testid="session-history-loading"]')
    expect(loading.attributes('role')).toBe('status')
    expect(loading.attributes('aria-live')).toBe('polite')
    expect(loading.text()).toContain('session.loading_history')
    expect(wrapper.find('.chat-welcome').exists()).toBe(false)
    expect(wrapper.find('.chat-empty-state').exists()).toBe(false)
    wrapper.unmount()
  })

  test('offers a retry when the initial replay stays slow', async () => {
    vi.useFakeTimers()
    const wrapper = shallowMount(SessionDetail)
    const initialReplayCount = websocketMock.send.mock.calls
      .filter(([message]) => message.type === 'replay').length

    await vi.advanceTimersByTimeAsync(8_000)
    await wrapper.vm.$nextTick()

    const loading = wrapper.get('[data-testid="session-history-loading"]')
    expect(loading.text()).toContain('session.loading_slow')
    await loading.get('[data-testid="session-history-retry"]').trigger('click')

    const replayCountAfterRetry = websocketMock.send.mock.calls
      .filter(([message]) => message.type === 'replay').length
    expect(replayCountAfterRetry).toBe(initialReplayCount + 1)
    expect(wrapper.get('[data-testid="session-history-loading"]').text()).not.toContain('session.loading_slow')
    wrapper.unmount()
  })
})

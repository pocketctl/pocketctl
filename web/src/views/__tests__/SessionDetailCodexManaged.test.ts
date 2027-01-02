import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { nextTick, reactive, ref } from 'vue'
import SessionDetail from '../SessionDetail.vue'
import { getSessionSummary } from '../../services/sessionOrganization'

const websocketMock = vi.hoisted(() => ({
  handlers: new Map<string, (message: any) => void>(),
  send: vi.fn((_payload: any) => true),
}))
const routeMock = vi.hoisted(() => ({ current: null as any, push: vi.fn() }))

// Mounting the session also refreshes its project list and seen marker.
// Keep these requests local so network failures cannot outlive the test worker.
vi.mock('../../services/sessionOrganization', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/sessionOrganization')>(),
  listProjects: vi.fn(async () => ({
    projects: [], ungrouped_count: 0, archived_count: 0,
    project_order_revision: 0, ungrouped_revision: 0, ungrouped_order_mode: 'activity',
  })),
  listOrganizedSessions: vi.fn(async () => ({ sessions: [], has_more: false, next_cursor: null, revision: 0, order_mode: 'activity' })),
  markSessionSeen: vi.fn(async () => ({ seen: true })),
  getSessionSummary: vi.fn(async (id: string) => ({ session_id: id })),
}))

vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(),
  useRoute: () => routeMock.current,
  useRouter: () => ({ push: routeMock.push, replace: vi.fn(), resolve: (route: {params:{teamId:string;id:string}}) => ({ href: '/app/team/' + route.params.teamId + '/session/' + route.params.id }) }),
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
  routeMock.push.mockClear()
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request in managed Codex fixture') }))
  routeMock.current = reactive({ params: { id: 'thr_1' }, query: {} as Record<string, string> })
})
afterEach(async () => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
  websocketMock.handlers.clear()
  websocketMock.send.mockClear()
  vi.unstubAllGlobals()
})

function mountSession() {
  const wrapper = shallowMount(SessionDetail)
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

async function sendPrompt(wrapper: ReturnType<typeof shallowMount>, content: string) {
  await wrapper.find('.chat-textarea').setValue(content)
  await wrapper.find('.send-btn').trigger('click')
  const message = websocketMock.send.mock.calls
    .map(([payload]) => payload)
    .slice()
    .reverse()
    .find((payload: any) => payload.type === 'user_message' && payload.content === content)
  expect(message).toBeDefined()
  return message!.msg_id as string
}

function deliveryStatus(wrapper: ReturnType<typeof shallowMount>, content: string) {
  const message = wrapper.findAll('message-user-stub')
    .find((node) => node.attributes('content') === content)
  return message?.attributes('data-delivery-status')
}

describe('SessionDetail managed Codex terminal control', () => {
  test('keeps fork navigation, status, conflict and revocation independent of the visible turn', async () => {
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id: 'thr_1', team_binding: null, fork_relations: [
      { session_id: 'parent-id', relation: 'origin', same_cwd: true, status: 'running' },
      { session_id: 'child-id', relation: 'fork', same_cwd: false, status: 'running' },
    ] })
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({ sessions: [session({ status: 'running', control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })] })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await flushPromises()
    expect(wrapper.get('.session-forks').text()).toContain('session.fork_risk')
    await wrapper.get('.fork-links button').trigger('click')
    expect(routeMock.push).toHaveBeenCalledWith('/session/parent-id')
    websocketMock.handlers.get('session_status')?.({ session_id: 'parent-id', status: 'idle' })
    await nextTick()
    expect(wrapper.get('.session-forks').text()).not.toContain('session.fork_risk')
    expect(wrapper.get('.fork-links button').text()).toContain('session.status.idle')
    expect(wrapper.find('.stop-btn').exists()).toBe(true)
    websocketMock.handlers.get('session_access_revoked')?.({ session_id: 'parent-id' })
    await nextTick()
    expect(wrapper.get('.fork-links button').text()).toContain('session.fork_child')
    websocketMock.handlers.get('session_deleted')?.({ session_id: 'child-id' })
    await nextTick()
    expect(wrapper.find('.session-forks').exists()).toBe(false)
  })

  test('keeps historical stop failures out of assistant replies and distinguishes a live service outage', async () => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({ sessions: [session({
      status: 'running', control_mode: 'managed', capabilities: ['message_acceptance_receipt'],
    })] })
    websocketMock.handlers.get('replay_batch')?.({ session_id: 'thr_1', events: [
      { type: 'error', session_id: 'thr_1', error: 'queue_hold_failed', event_id: 'older-error' },
      { type: 'error', session_id: 'thr_1', error: 'model failed', event_id: 'assistant-error' },
    ] })
    websocketMock.handlers.get('replay_end')?.({ session_id: 'thr_1', has_more: false })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await nextTick()
    const errors = (wrapper.vm as any).messages.filter((row: any) => row.type === 'error')
    expect(errors.map((row: any) => row.content)).toEqual(['model failed'])
    await wrapper.get('.stop-btn').trigger('click')
    websocketMock.handlers.get('error')?.({ session_id: 'thr_1', operation: 'session_interrupt', code: 'session_control_unavailable' })
    await nextTick()
    expect(wrapper.get('.stop-error-hint').text()).toBe('session.stop_busy')
  })

  test('scopes stop to the visible Codex turn and only checks an unknown result', async () => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({ sessions: [session({ status: 'running', control_mode: 'managed', capabilities: ['message_acceptance_receipt','targeted_interrupt_v1'] })] })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    websocketMock.handlers.get('turn_status')?.({ session_id: 'thr_1', type: 'turn_status', turn_status: 'running', turn_id: 'turn-a' })
    await nextTick()
    vi.useFakeTimers()
    try {
      const stop = wrapper.get('.stop-btn')
      await stop.trigger('click')
      await stop.trigger('click')
      const stops = () => websocketMock.send.mock.calls.map(([m]) => m).filter(m => m.type === 'session_interrupt' || m.type === 'session_kill')
      expect(stops()).toEqual([{ type: 'session_interrupt', session_id: 'thr_1', request_id: expect.any(String), expected_turn_id: 'turn-a', daemon_id:'d1', interrupt_version:1 }])
      expect(stop.attributes('aria-label')).toBe('session.stopping')
      vi.advanceTimersByTime(10000)
      await nextTick()
      expect(wrapper.text()).toContain('session.stop_unknown')
      await stop.trigger('click')
      expect(stops()).toHaveLength(1)
      websocketMock.handlers.get('session_interrupt_receipt')?.({...stops()[0],status:'forwarded',queue_hold:'held',remaining:2})
      websocketMock.handlers.get('turn_status')?.({session_id:'thr_1',type:'turn_status',turn_id:'turn-b',turn_status:'interrupted'})
      await nextTick()
      expect(stop.attributes('disabled')).toBeDefined()
      expect(wrapper.text()).toContain('session.stop_held')
      websocketMock.handlers.get('turn_status')?.({session_id:'thr_1',type:'turn_status',turn_id:'turn-a',turn_status:'completed'})
      await nextTick()
      expect(wrapper.text()).toContain('session.stop_completed')
      expect(wrapper.text()).toContain('session.stop_held')
      websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'idle' })
      await nextTick()
      expect(wrapper.find('.stop-btn').exists()).toBe(false)
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  test.each(['waiting_approval', 'waiting_question'])('keeps stop available while %s and preserves the draft', async (status) => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({ sessions: [session({
      status, control_mode: 'managed', capabilities: ['message_acceptance_receipt'],
    })] })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status })
    await nextTick()
    await wrapper.get('.chat-textarea').setValue('Keep this draft')
    expect(wrapper.find('.send-btn').exists()).toBe(false)
    await wrapper.get('.stop-btn').trigger('click')
    expect(websocketMock.send.mock.calls.some(([m])=>m.type==='session_interrupt')).toBe(false)
    expect(wrapper.text()).toContain('session.stop_no_target')
    expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('Keep this draft')
    expect(wrapper.find('.stop-btn').exists()).toBe(true)
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'idle' })
    await nextTick()
    expect(wrapper.find('.stop-btn').exists()).toBe(false)
    expect(wrapper.find('.send-btn').exists()).toBe(true)
  })

  test('replayed status without a source timestamp preserves the listed activity time', async () => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({
      sessions: [session({
        status: 'idle',
        last_activity_at: '2026-08-01T02:03:04Z',
        updated_at: '2026-08-01T02:03:04Z',
      })],
    })
    await nextTick()
    const before = wrapper.get('.sl-meta').text()

    websocketMock.handlers.get('session_status')?.({
      type: 'session_status', session_id: 'thr_1', status: 'idle', resync: true,
    })
    await nextTick()

    expect(wrapper.get('.sl-meta').text()).toBe(before)
  })

  test('keeps the mobile composer compact and caps wrapped input at six lines', async () => {
    useMobileViewport()
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    const textarea = wrapper.get('.chat-textarea')
    expect(textarea.attributes('rows')).toBe('1')
    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('48px')

    await textarea.trigger('focus')
    await nextTick()
    expect(wrapper.get('.chat-input-area').classes()).toContain('composer-focused')
    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('48px')

    Object.defineProperty(textarea.element, 'scrollHeight', { configurable: true, value: 160 })
    await textarea.setValue('A wrapped mobile prompt that needs several visible lines before scrolling.')
    await nextTick()

    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('158px')

    Object.defineProperty(textarea.element, 'scrollHeight', { configurable: true, value: 180 })
    await textarea.setValue('A still longer wrapped mobile prompt that must remain internally scrollable.')
    await nextTick()
    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('158px')
  })

  test('keeps mobile focus on action presses and remeasures after the width animation', async () => {
    useMobileViewport()
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    const textarea = wrapper.get('.chat-textarea')
    await textarea.setValue('A message')
    await textarea.trigger('focus')
    const press = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.defineProperty(press, 'button', { value: 0 })
    wrapper.get('.send-btn').element.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
    expect(wrapper.get('.chat-input-area').classes()).toContain('composer-focused')
    Object.defineProperty(textarea.element, 'scrollHeight', { configurable: true, value: 70 })
    await wrapper.get('.chat-input-container').trigger('transitionend', { propertyName: 'grid-template-columns' })
    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('70px')
    Object.defineProperty(textarea.element, 'scrollHeight', { configurable: true, value: 48 })
    await textarea.setValue('')
    await textarea.trigger('blur')
    expect(wrapper.get('.chat-input-area').classes()).not.toContain('composer-focused')
    expect((textarea.element as HTMLTextAreaElement).style.height).toBe('48px')
  })

  test('collapses adjacent historical Codex replies that differ only by a memory citation', async () => {
    const wrapper = mountSession()
    const reply = 'Only the adapter and clients changed.'

    await nextTick()
    setTerminalSession({ control_mode: null, capabilities: [] })
    await nextTick()

    websocketMock.handlers.get('agent_text')?.({ type: 'agent_text', session_id: 'thr_1', text: reply })
    websocketMock.handlers.get('agent_text')?.({
      type: 'agent_text', session_id: 'thr_1',
      text: `${reply}\n\n<oai-mem-citation>internal metadata</oai-mem-citation>`,
    })
    await nextTick()
    // Live agent text is frame-batched; let the pending batch flush before
    // asserting the collapsed rendering.
    await new Promise(resolve => requestAnimationFrame(() => resolve(null)))
    await nextTick()

    expect(wrapper.findAll('message-agent-stub')).toHaveLength(1)
  })

  test('a managed hint without capabilities keeps the composer pending', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed' })
    await nextTick()

    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeDefined()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
  })

  test('labels an unmanaged Codex terminal session as locally controlled instead of ended', async () => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({
      sessions: [session({ status: 'running', control_mode: null, capabilities: [] })],
    })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await nextTick()

    const notice = wrapper.get('.unmanaged-readonly-notice')
    expect(notice.text()).toContain('session.unmanaged_readonly_title')
    expect(notice.text()).toContain('session.unmanaged_readonly_description')
    expect(wrapper.find('.ended-text').exists()).toBe(false)
    expect(wrapper.get('.chat-messages').attributes('style')).toContain('--composer-float-clearance: 96px')
  })

  test('managed Codex keeps composer available after a terminal status', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    expect(wrapper.find('.chat-input-container').exists()).toBe(true)
  })

  test('uses the Codex CLI public name in the local status receipt', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
      agent_version: '1.2.3',
    })
    await nextTick()

    await wrapper.find('.chat-textarea').setValue('/status')
    await wrapper.find('.send-btn').trigger('click')

    expect(wrapper.get('command-receipt-card-stub').attributes('message')).toContain('Codex CLI v1.2.3')
  })

  test('keeps the last message clear of a resized floating composer', async () => {
    let onResize: ResizeObserverCallback | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { onResize = callback }
      observe() {}
      unobserve() {}
      disconnect() {}
    })

    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    expect(onResize).toBeTypeOf('function')
    onResize!([{ contentRect: { height: 220 } } as ResizeObserverEntry], {} as ResizeObserver)
    await nextTick()

    expect(wrapper.get('.chat-messages').attributes('style')).toContain('--composer-float-clearance: 236px')

    onResize!([{ contentRect: { height: 220 }, borderBoxSize: [{ blockSize: 228 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    await nextTick()
    expect(wrapper.get('.chat-messages').attributes('style')).toContain('--composer-float-clearance: 244px')
  })

  test('shows the persisted session-list model before daemon metadata arrives', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
      model: 'gpt-5.6',
    })
    await nextTick()

    expect(wrapper.get('.input-meta .model-pill').text()).toContain('gpt-5.6')
  })

  test('restores the persisted model immediately when switching sessions in place', async () => {
    const wrapper = mountSession()
    websocketMock.handlers.get('session_list')?.({
      sessions: [
        session({ model: 'gpt-5.5' }),
        session({ session_id: 'thr_2', model: 'gpt-5.6-sol', title: 'Second Codex' }),
      ],
    })
    await nextTick()
    expect(wrapper.get('.session-toolbar-host').text()).toContain('gpt-5.5')

    routeMock.current.params.id = 'thr_2'
    await nextTick()

    expect(wrapper.get('.session-toolbar-host').text()).toContain('gpt-5.6-sol')
  })

  test('uses a fresh request id for every session metadata refresh', async () => {
    mountSession()
    const metadataRequests = () => websocketMock.send.mock.calls
      .map(([payload]) => payload)
      .filter((payload: any) => payload.type === 'get_session_meta')

    const firstRequest = metadataRequests().at(-1)
    websocketMock.handlers.get('connection_restored')?.({ type: 'connection_restored' })
    const secondRequest = metadataRequests().at(-1)

    expect(firstRequest).toMatchObject({ session_id: 'thr_1', request_id: expect.any(String) })
    expect(secondRequest).toMatchObject({ session_id: 'thr_1', request_id: expect.any(String) })
    expect(secondRequest.request_id).not.toBe(firstRequest.request_id)
  })

  test('renders a model switch notice in the conversation before the next reply', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
      model: 'gpt-5.5',
    })
    await nextTick()

    websocketMock.handlers.get('session_model_changed')?.({
      type: 'session_model_changed', session_id: 'thr_1', previous_model: 'gpt-5.5', model: 'gpt-5.6', event_id: 'model-56',
    })
    await nextTick()

    expect(wrapper.get('.model-switch-notice').text()).toContain('gpt-5.6')
    expect(wrapper.get('.model-switch-notice').text()).toContain('gpt-5.5 → gpt-5.6')
    expect(wrapper.get('.input-meta .model-pill').text()).toContain('gpt-5.6')
  })

  test('replays model notices without replacing the current model badge with an older model', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'], model: 'current-model', effort: 'high' })
    await nextTick()
    websocketMock.handlers.get('replay_batch')?.({
      type: 'replay_batch', session_id: 'thr_1', events: [{
        type: 'session_model_changed', session_id: 'thr_1', seq: 11,
        event_id: 'historical-model', previous_model: 'old-model', model: 'historical-model', effort: 'low',
      }],
    })
    websocketMock.handlers.get('replay_end')?.({ type: 'replay_end', session_id: 'thr_1', has_more: false })
    await nextTick()
    expect(wrapper.get('.model-switch-notice').text()).toContain('old-model → historical-model')
    expect(wrapper.get('.session-toolbar-host').text()).toContain('current-model')
    expect(wrapper.get('.input-meta .model-pill').text()).toContain('current-model')
  })

  test('shows the response end time beside retry after a turn finishes', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    websocketMock.handlers.get('user_text')?.({ type: 'user_text', session_id: 'thr_1', text: 'retry me' })
    websocketMock.handlers.get('agent_text')?.({ type: 'agent_text', session_id: 'thr_1', text: 'done' })
    await new Promise(resolve => requestAnimationFrame(() => resolve(null)))
    websocketMock.handlers.get('session_status')?.({ type: 'session_status', session_id: 'thr_1', status: 'running' })
    websocketMock.handlers.get('session_status')?.({
      type: 'session_status', session_id: 'thr_1', status: 'completed', last_activity_at: '2026-08-27T08:30:00Z',
    })
    await nextTick()

    expect(wrapper.findAllComponents({ name: 'ReplyFooter' }).at(-1)?.props('endedAt')).toContain('session.ended_at')
  })

  test('unmanaged Codex stays read-only after a terminal status', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: null, capabilities: [] })
    await nextTick()

    expect(wrapper.find('.chat-input-container').exists()).toBe(false)
  })

  test('offline managed Codex preserves local editing and shows a host-offline notice', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed', daemon_online: false,
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('session.daemon_offline')
    expect(wrapper.find('.ended-text').exists()).toBe(false)
  })

  test('unregistration invalidates only the original host even if a late online arrives', async () => {
    const wrapper = mountSession()
    setTerminalSession({control_mode: 'managed', capabilities: ['message_acceptance_receipt']})
    await nextTick()
    await wrapper.get('.chat-textarea').setValue('original host')
    const status = async (daemon_id: string, state: string) => {
      websocketMock.handlers.get('daemon_status')?.({ type:'daemon_status', daemon_id, status:state })
      await nextTick()
    }
    await status('other','unregistered')
    expect(wrapper.get<HTMLTextAreaElement>('.chat-textarea').element.value).toBe('original host')
    await status('d1','unregistered')
    expect(wrapper.find('.chat-textarea').exists()).toBe(false)
    await status('d1','online')
    expect(wrapper.find('.chat-textarea').exists()).toBe(false)
    wrapper.unmount()
  })

  test('daemon_status offline preserves the managed Codex composer without ending the session', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()
    await wrapper.get('.chat-textarea').setValue('preserved draft')
    expect(wrapper.get('.session-panel-presence .status-dot').classes()).toContain('online')

    websocketMock.handlers.get('daemon_status')?.({ type: 'daemon_status', daemon_id: 'd1', status: 'offline' })
    await nextTick()

    expect(wrapper.get('.session-panel-presence .status-dot').classes()).not.toContain('online')
    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('session.daemon_offline')
    expect(wrapper.find('.ended-text').exists()).toBe(false)

    websocketMock.handlers.get('daemon_status')?.({ type: 'daemon_status', daemon_id: 'd1', status: 'online' })
    await nextTick()
    expect((wrapper.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('preserved draft')
    expect(wrapper.find('.host-offline-notice').exists()).toBe(false)
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeUndefined()
  })

  test('host-offline notice also replaces a read-only session state', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: null, capabilities: [] })
    await nextTick()
    expect(wrapper.find('.unmanaged-readonly-notice').exists()).toBe(true)

    websocketMock.handlers.get('daemon_status')?.({ type: 'daemon_status', daemon_id: 'd1', status: 'offline' })
    await nextTick()
    expect(wrapper.find('.unmanaged-readonly-notice').exists()).toBe(false)
    expect(wrapper.get('.host-offline-notice').text()).toContain('session.host_offline_notice')
  })

  test('legacy disconnected status does not replace the managed Codex lifecycle', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'disconnected' })
    await nextTick()

    expect(wrapper.get('.chat-textarea').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('session.daemon_offline')
    expect(wrapper.find('.ended-text').exists()).toBe(false)
  })

  test('tracks managed Codex forwarded and accepted receipts independently by msg_id', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    const first = await sendPrompt(wrapper, 'first prompt')
    const second = await sendPrompt(wrapper, 'second prompt')
    expect(deliveryStatus(wrapper, 'first prompt')).toBe('pending')
    expect(deliveryStatus(wrapper, 'second prompt')).toBe('pending')

    websocketMock.handlers.get('user_message_ack')?.({ type: 'user_message_ack', msg_id: first })
    await nextTick()
    expect(deliveryStatus(wrapper, 'first prompt')).toBe('forwarded')
    expect(deliveryStatus(wrapper, 'second prompt')).toBe('pending')

    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt',
      session_id: 'thr_1',
      msg_id: first,
      status: 'accepted',
    })
    await nextTick()
    expect(deliveryStatus(wrapper, 'first prompt')).toBe('accepted')
    expect(deliveryStatus(wrapper, 'second prompt')).toBe('pending')

    websocketMock.handlers.get('user_message_ack')?.({ type: 'user_message_ack', msg_id: second })
    await nextTick()
    expect(deliveryStatus(wrapper, 'second prompt')).toBe('forwarded')
  })

  test('a lost ACK retains the original bubble until a late native receipt, without another send', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountSession()
      setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
      await nextTick()
      const id = await sendPrompt(wrapper, 'Slow original')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(deliveryStatus(wrapper, 'Slow original')).toBe('unknown')
      websocketMock.handlers.get('user_message_nack')?.({ request_id: id, reason: 'timeout' })
      websocketMock.handlers.get('user_message_receipt')?.({ session_id: 'foreign', msg_id: id, status: 'accepted' })
      await nextTick()
      expect(deliveryStatus(wrapper, 'Slow original')).toBe('unknown')
      websocketMock.handlers.get('user_message_receipt')?.({ session_id: 'thr_1', msg_id: id, status: 'accepted' })
      await nextTick()
      expect(deliveryStatus(wrapper, 'Slow original')).toBe('accepted')
      expect(websocketMock.send.mock.calls.filter(([value]) => value.type === 'user_message')).toHaveLength(1)
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  test('does not reuse transport message ids after the session component remounts', async () => {
    const firstWrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()
    const first = await sendPrompt(firstWrapper, 'first mount')
    firstWrapper.unmount()

    const secondWrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()
    const second = await sendPrompt(secondWrapper, 'second mount')

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(second).not.toBe(first)
    expect(first).not.toMatch(/^m-u\d+$/)
    expect(second).not.toMatch(/^m-u\d+$/)
  })

  test('shows the authorized Team conversation in place of personal send and retry controls', async () => {
    const target = { team_id: 'ctm_history', team_session_id: 'css_origin' }
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id: 'thr_1', team_binding: { state: 'active', target } })
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await flushPromises()

    expect(wrapper.get('.team-bound-notice').text()).toContain('session.team_binding_active')
    const link = wrapper.get('.team-return-banner')
    expect(link.attributes('href')).toContain('/team/ctm_history/session/css_origin')
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id: 'thr_1', team_binding: { state: 'active', target } })
    await link.trigger('click')
    await flushPromises()
    expect(routeMock.push).toHaveBeenCalledWith({ name: 'team-session', params: { teamId: 'ctm_history', id: 'css_origin' }, query: { from_native: '1' } })
    routeMock.push.mockClear()
    expect(wrapper.find('textarea.chat-textarea').exists()).toBe(false)
    expect(wrapper.find('.status-copy-btn').exists()).toBe(false)
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    expect(wrapper.find('.team-bound-notice').exists()).toBe(true)
    expect(websocketMock.send.mock.calls.filter(([message]) => message.type === 'user_message')).toHaveLength(0)

    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id: 'thr_1', team_binding: null })
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.find('.team-bound-notice').exists()).toBe(false)
    expect(wrapper.get('textarea.chat-textarea').attributes('disabled')).toBeUndefined()
  })

  test('returns directly to the source Team even while personal history is loading', async () => {
    routeMock.current.query = { team:'ctm_origin', return_team_session:'css_origin' }
    const wrapper = mountSession()
    const link = wrapper.get('.chat-area > .team-return-banner')
    expect(link.attributes('href')).toContain('/team/ctm_origin/session/css_origin')
    expect(wrapper.find('.chat-messages .team-return-banner').exists()).toBe(false)
    await link.trigger('click')
    expect(routeMock.push).toHaveBeenCalledWith({ name:'team-session', params:{teamId:'ctm_origin',id:'css_origin'}, query:{from_native:'1'} })
  })
  test('does not navigate on a stale origin when rechecking a binding returns unbound', async () => {
    const target = {team_id:'ctm_origin',team_session_id:'css_origin'}
    routeMock.current.query = {team:target.team_id, return_team_session:target.team_session_id}
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id:'thr_1', team_binding:{state:'active',target} })
    const wrapper = mountSession()
    await flushPromises()
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id:'thr_1', team_binding:null })
    await wrapper.get('.team-return-banner').trigger('click')
    await flushPromises()
    expect(routeMock.push).not.toHaveBeenCalled()
  })
  test('drops a mismatching origin after the binding loads', async () => {
    routeMock.current.query = { team:'ctm_origin', return_team_session:'css_wrong' }
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id:'thr_1', team_binding:{state:'active',target:{team_id:'ctm_origin',team_session_id:'css_bound'}} })
    const wrapper = mountSession()
    setTerminalSession({ control_mode:'managed', capabilities:['message_acceptance_receipt'] })
    await flushPromises()
    expect(wrapper.find('.team-return-banner').exists()).toBe(false)
    expect(wrapper.find('textarea.chat-textarea').exists()).toBe(false)
  })
  test('shares a foreground summary check and drops the link if the owner loses group access', async () => {
    const target = { team_id: 'ctm_history', team_session_id: 'css_origin' }
    const summary = vi.mocked(getSessionSummary)
    summary.mockResolvedValueOnce({ session_id: 'thr_1', team_binding: { state: 'active', target } })
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await flushPromises()
    const before = summary.mock.calls.length
    summary.mockResolvedValueOnce({ session_id: 'thr_1', team_binding: { state: 'restricted', target: null } })
    const click = wrapper.get('.team-return-banner').trigger('click')
    window.dispatchEvent(new Event('focus'))
    await click
    await flushPromises()
    expect(summary.mock.calls).toHaveLength(before + 1)
    expect(wrapper.find('.team-return-banner').exists()).toBe(false)
    expect(wrapper.find('textarea.chat-textarea').exists()).toBe(false)
    expect(routeMock.push).not.toHaveBeenCalled()
  })

  test.each(['restricted','paused'])('keeps a %s binding read-only without guessing a target', async state => {
    vi.mocked(getSessionSummary).mockResolvedValueOnce({ session_id: 'thr_1', team_binding: { state, target: null } })
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await flushPromises()
    expect(wrapper.get('.team-bound-notice').text()).toContain(state === 'paused' ? 'session.team_binding_paused' : 'session.team_binding_active')
    expect(wrapper.find('.team-return-banner').exists()).toBe(false)
    expect(wrapper.find('textarea.chat-textarea').exists()).toBe(false)
  })

  test('explains a Team binding rejection from an older relay and keeps the prompt from retrying', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await flushPromises()
    const id = await sendPrompt(wrapper, 'group-owned prompt')
    websocketMock.handlers.get('user_message_nack')?.({ msg_id: id, reason: 'collaboration_session_requires_team_dispatch', retryable: false })
    await flushPromises()
    expect(deliveryStatus(wrapper, 'group-owned prompt')).toBe('failed')
    expect(wrapper.text()).toContain('session.team_dispatch_required')
    expect(wrapper.text()).not.toContain('session.send_failed')
    expect(wrapper.find('textarea.chat-textarea').exists()).toBe(false)
    expect(websocketMock.send.mock.calls.filter(([message]) => message.type === 'user_message')).toHaveLength(1)
  })

  test('keeps an unverified managed Codex prompt bubble without retrying it', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      control_mode: 'managed',
      capabilities: ['message_acceptance_receipt'],
    })
    await nextTick()

    const msgId = await sendPrompt(wrapper, 'keep this prompt')
    const sendsBeforeReceipt = websocketMock.send.mock.calls
      .filter(([payload]) => payload.type === 'user_message').length

    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt',
      session_id: 'thr_1',
      msg_id: msgId,
      status: 'rejected',
      reason: 'Codex turn/start: disconnected',
      retryable: false,
    })
    await nextTick()

    expect(deliveryStatus(wrapper, 'keep this prompt')).toBe('unknown')
    expect(wrapper.text()).toContain('session.delivery_unknown')
    expect(websocketMock.send.mock.calls.filter(([payload]) => payload.type === 'user_message')).toHaveLength(sendsBeforeReceipt)
  })

  test('separates acceptance from a subsequent execution failure', async () => {
	const wrapper = mountSession()
	setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
	await nextTick()
	const msgId = await sendPrompt(wrapper, 'accepted then crashed')
	const sent = websocketMock.send.mock.calls.map(([payload]) => payload)
	  .find((payload: any) => payload.type === 'user_message' && payload.msg_id === msgId)
	websocketMock.handlers.get('user_message_receipt')?.({
	  type: 'user_message_receipt', session_id: 'thr_1', request_id: sent.request_id, msg_id: msgId, status: 'accepted',
	})
	await nextTick()
	expect(deliveryStatus(wrapper, 'accepted then crashed')).toBe('accepted')

	websocketMock.handlers.get('error')?.({
	  type: 'error', session_id: 'thr_1', operation: 'user_message', reason: 'execution_failed',
	  request_id: sent.request_id, msg_id: msgId, error: 'Agent process exited with code 17',
	})
	await nextTick()
	expect(deliveryStatus(wrapper, 'accepted then crashed')).toBe('accepted')
	expect(wrapper.text()).toContain('session.prompt_execution_failed')
  })

  test('does not let a late accepted receipt overwrite a correlated execution failure', async () => {
	const wrapper = mountSession()
	setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
	await nextTick()
	const msgId = await sendPrompt(wrapper, 'fast crash')
	websocketMock.handlers.get('error')?.({
	  type: 'error', session_id: 'thr_1', operation: 'user_message', reason: 'execution_failed', msg_id: msgId,
	})
	websocketMock.handlers.get('user_message_receipt')?.({
	  type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId, status: 'accepted',
	})
	await nextTick()
	expect(deliveryStatus(wrapper, 'fast crash')).toBe('accepted')
    expect(wrapper.text()).toContain('session.prompt_execution_failed')
  })

  test('preserves canonical request and message linkage when user_text merges the optimistic bubble', async () => {
	const wrapper = mountSession()
	setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
	await nextTick()
	const msgId = await sendPrompt(wrapper, 'canonical echo')
	websocketMock.handlers.get('user_text')?.({
	  type: 'user_text', session_id: 'thr_1', text: 'canonical echo', request_id: 'req-canonical', msg_id: msgId,
	})
	await nextTick()
	const message = (wrapper.vm as any).messages.find((item: any) => item.__msg_id === msgId)
	expect(message).toMatchObject({ request_id: 'req-canonical', msg_id: msgId })
  })

  test('keeps a canonical-only prompt failed after a late accepted receipt', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()

    websocketMock.handlers.get('user_text')?.({
      type: 'user_text', session_id: 'thr_1', text: 'replayed prompt',
      request_id: 'req-replayed', msg_id: 'msg-replayed',
    })
    websocketMock.handlers.get('error')?.({
      type: 'error', session_id: 'thr_1', operation: 'user_message', reason: 'execution_failed',
      request_id: 'req-replayed', msg_id: 'msg-replayed',
    })
    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt', session_id: 'thr_1', request_id: 'req-replayed',
      msg_id: 'msg-replayed', status: 'accepted',
    })
    await nextTick()

    const rows = (wrapper.vm as any).messages.filter((item: any) => item.content === 'replayed prompt')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ request_id: 'req-replayed', msg_id: 'msg-replayed', deliveryStatus: 'accepted', deliveryDetail:'session.prompt_execution_failed' })
  })

  test('does not migrate equal-text correlation when canonical echoes arrive out of order', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()

    const msgA = await sendPrompt(wrapper, 'same prompt')
    const msgB = await sendPrompt(wrapper, 'same prompt')
    websocketMock.handlers.get('user_text')?.({
      type: 'user_text', session_id: 'thr_1', text: 'same prompt', request_id: 'req-b', msg_id: msgB,
    })
    websocketMock.handlers.get('user_text')?.({
      type: 'user_text', session_id: 'thr_1', text: 'same prompt', request_id: 'req-a', msg_id: msgA,
    })
    websocketMock.handlers.get('error')?.({
      type: 'error', session_id: 'thr_1', operation: 'user_message', reason: 'execution_failed', request_id: 'req-a',
    })
    await nextTick()

    const rows = (wrapper.vm as any).messages.filter((item: any) => item.content === 'same prompt')
    expect(rows).toHaveLength(2)
    expect(rows.find((item: any) => item.__msg_id === msgA)).toMatchObject({ request_id: 'req-a', msg_id: msgA, deliveryStatus:'pending',deliveryDetail:'session.prompt_execution_failed' })
    expect(rows.find((item: any) => item.__msg_id === msgB)).toMatchObject({ request_id: 'req-b', msg_id: msgB, deliveryStatus:'pending' })
  })

  test('shows recovery and read-only receipt failures for prompts without receipt capability', async () => {
	const wrapper = mountSession()
	setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
	await nextTick()
	const msgId = await sendPrompt(wrapper, 'recover me')
	;(wrapper.vm as any).messages.find((item: any) => item.__msg_id === msgId).__expects_receipt = false
	websocketMock.handlers.get('user_message_receipt')?.({
	  type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId,
	  status: 'rejected', reason: 'session_identity_unavailable', retryable: false,
	})
	await nextTick()
	expect(deliveryStatus(wrapper, 'recover me')).toBe('failed')
	expect(wrapper.text()).toContain('session.recovery_failed')

	const secondId = await sendPrompt(wrapper, 'read only')
	websocketMock.handlers.get('user_message_receipt')?.({
	  type: 'user_message_receipt', session_id: 'thr_1', msg_id: secondId,
	  status: 'rejected', reason: 'observer_read_only', retryable: false,
	})
	await nextTick()
	expect(wrapper.text()).toContain('session.control_restricted')
  })

  test('removes an interrupt-pending optimistic bubble and restores its draft without resending', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()

    const msgId = await sendPrompt(wrapper, 'retry after interrupt')
    const sent = websocketMock.send.mock.calls.filter(([payload]) => payload.type === 'user_message')
    expect(sent.at(-1)?.[0]).toMatchObject({ input_mode: 'auto' })

    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId,
      status: 'rejected', reason: 'turn_interrupt_pending', retryable: true,
    })
    await nextTick()

    expect(wrapper.findAll('message-user-stub').find(node => node.attributes('content') === 'retry after interrupt')).toBeUndefined()
    expect((wrapper.find('.chat-textarea').element as HTMLTextAreaElement).value).toBe('retry after interrupt')
    expect(websocketMock.send.mock.calls.filter(([payload]) => payload.type === 'user_message')).toHaveLength(sent.length)
  })

  test('only handles rejected interrupt-pending receipts and never overwrites a newer draft', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()

    const msgId = await sendPrompt(wrapper, 'rejected prompt')
    await wrapper.find('.chat-textarea').setValue('newer draft')
    const receipt = websocketMock.handlers.get('user_message_receipt')!
    receipt({ type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId, status: 'accepted', reason: 'turn_interrupt_pending', retryable: true })
    await nextTick()
    expect(deliveryStatus(wrapper, 'rejected prompt')).toBe('accepted')
    expect((wrapper.find('.chat-textarea').element as HTMLTextAreaElement).value).toBe('newer draft')

    receipt({ type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId, status: 'rejected', reason: 'turn_interrupt_pending', retryable: true })
    await nextTick()
    expect(deliveryStatus(wrapper, 'rejected prompt')).toBe('conflict')
    expect((wrapper.find('.chat-textarea').element as HTMLTextAreaElement).value).toBe('newer draft')
    expect(wrapper.find('.interrupt-pending-retry').exists()).toBe(false)
  })

  test('clears interrupt-pending retry state on session/focus reset and unmount', async () => {
    const wrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    const reject = async (content: string) => {
      const msgId = await sendPrompt(wrapper, content)
      await wrapper.find('.chat-textarea').setValue('newer draft')
      websocketMock.handlers.get('user_message_receipt')?.({
        type: 'user_message_receipt', session_id: routeMock.current.params.id, msg_id: msgId,
        status: 'rejected', reason: 'turn_interrupt_pending', retryable: true,
      })
      await nextTick()
      expect(wrapper.find('.interrupt-pending-retry').exists()).toBe(true)
    }

    await reject('session-A prompt')
    routeMock.current.params.id = 'thr_2'
    await nextTick()
    expect(wrapper.find('.interrupt-pending-retry').exists()).toBe(false)
    wrapper.unmount()
    expect(websocketMock.handlers.has('user_message_receipt')).toBe(false)

    routeMock.current = reactive({ params: { id: 'thr_1' }, query: {} as Record<string, string> })
    const focusWrapper = mountSession()
    setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt'] })
    await nextTick()
    const focusMsgId = await sendPrompt(focusWrapper, 'focused prompt')
    await focusWrapper.find('.chat-textarea').setValue('newer draft')
    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt', session_id: 'thr_1', msg_id: focusMsgId,
      status: 'rejected', reason: 'turn_interrupt_pending', retryable: true,
    })
    await nextTick()
    expect(focusWrapper.find('.interrupt-pending-retry').exists()).toBe(true)
    routeMock.current.query.subagent = 'sub-1'
    await nextTick()
    expect(focusWrapper.find('.interrupt-pending-retry').exists()).toBe(false)
    focusWrapper.unmount()
    expect(websocketMock.handlers.has('user_message_receipt')).toBe(false)
  })

  test('managed OpenCode waits for native acceptance and restores a busy draft', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      agent_type: 'opencode', source: 'daemon', status: 'running', control_mode: 'managed',
      capabilities: ['shared_runtime', 'message_acceptance_receipt'],
    })
    websocketMock.handlers.get('session_status')?.({ session_id: 'thr_1', status: 'running' })
    await nextTick()

    const msgId = await sendPrompt(wrapper, 'keep this input')
    websocketMock.handlers.get('user_message_ack')?.({ session_id: 'thr_1', msg_id: msgId })
    await nextTick()
    expect(deliveryStatus(wrapper, 'keep this input')).toBe('forwarded')

    websocketMock.handlers.get('user_message_receipt')?.({
      type: 'user_message_receipt', session_id: 'thr_1', msg_id: msgId,
      status: 'rejected', reason: 'session_busy', retryable: true,
    })
    await nextTick()
    expect(deliveryStatus(wrapper, 'keep this input')).toBeUndefined()
    expect((wrapper.find('.chat-textarea').element as HTMLTextAreaElement).value).toBe('keep this input')
    expect(wrapper.text()).toContain('session.session_busy')
  })

  test('managed OpenCode routes /model arguments to the daemon', async () => {
    const wrapper = mountSession()
    setTerminalSession({
      agent_type: 'opencode', source: 'daemon', control_mode: 'managed',
      capabilities: ['shared_runtime', 'message_acceptance_receipt'],
    })
    await nextTick()
    await wrapper.find('.chat-textarea').setValue('/model anthropic/claude-sonnet')
    await wrapper.find('.send-btn').trigger('click')

    expect(websocketMock.send.mock.calls.map(([payload]) => payload)).toContainEqual(expect.objectContaining({
      type: 'set_session_model', session_id: 'thr_1', model: 'anthropic/claude-sonnet',
    }))
    expect(websocketMock.send.mock.calls.map(([payload]) => payload).some((payload: any) => payload.type === 'user_message')).toBe(false)
  })
})

describe('managed follow-ups', () => {
  async function busy(steer: boolean, initialSnapshot = true) {
    const wrapper = mountSession()
    const capabilities = ['message_acceptance_receipt', 'message_queue_v1']
    if (steer) capabilities.push('message_steer_v1','input_receipt_v2')
    websocketMock.handlers.get('session_list')?.({sessions:[session({status:'running',control_mode:'managed',capabilities})]})
    websocketMock.handlers.get('session_status')?.({session_id:'thr_1',status:'running'})
    await flushPromises()
    websocketMock.handlers.get('turn_status')?.({type:'turn_status',session_id:'thr_1',turn_id:'t1',turn_status:'running'})
    if (!initialSnapshot) return wrapper
    const query=websocketMock.send.mock.calls.map(([m])=>m).filter(m=>m.action==='read').at(-1)
    websocketMock.handlers.get('message_queue_state')?.({session_id:'thr_1', request_id:query.request_id,queue_lookup_v1:true, items:[],version:2, blocked:''})
    await nextTick()
    return wrapper
  }
  test('a failed initial queue read recovers on refresh without sending or clearing the draft', async () => {
    const w = await busy(true, false)
    const input = w.get('.chat-textarea')
    await input.setValue('keep this draft')
    const reads = () => websocketMock.send.mock.calls.map(([m]) => m).filter(m => m.action === 'read')
    const receive = (msg: object) => websocketMock.handlers.get('message_queue_state')?.({session_id:'thr_1', ...msg})
    const first = reads().at(-1).request_id
    receive({request_id:first, error:'queue_result_unknown'})
    await nextTick()
    expect(w.get('.followup-queue [role="status"]').text()).toContain('session.queue.read_failed')
    expect(w.get('.send-btn').attributes('disabled')).toBeDefined()
    await w.get('.followup-queue button').trigger('click')
    const retry = reads().at(-1).request_id
    expect(retry).not.toBe(first)
    receive({request_id:retry, version:0, items:[]})
    receive({request_id:first, error:'queue_result_unknown'})
    await nextTick()
    expect(w.find('.followup-queue').exists()).toBe(false)
    expect(w.get('.send-btn').attributes('disabled')).toBeUndefined()
    expect((input.element as HTMLTextAreaElement).value).toBe('keep this draft')
    expect(websocketMock.send.mock.calls.some(([m]) => m.action === 'enqueue' || m.action === 'steer')).toBe(false)
  })
  test('Enter queues one follow-up and freezes the submitted draft', async () => {
    const w = await busy(false)
    expect(w.find('.steer-btn').exists()).toBe(false)
    const input = w.get('.chat-textarea')
    await input.setValue('next task')
    await input.trigger('keydown',{key:'Enter'})
    const msg = websocketMock.send.mock.calls.map(([m])=>m).find(m=>m.action==='enqueue')
    expect(msg).toMatchObject({type:'message_queue',session_id:'thr_1',content:'next task'})
    expect(websocketMock.send.mock.calls.some(([m])=>m.type==='user_message')).toBe(false)
    expect((input.element as HTMLTextAreaElement).value).toBe('')
    websocketMock.handlers.get('message_queue_state')?.({session_id:'thr_1',request_id:msg.request_id,version:3,blocked:'',items:[{id:msg.item_id,state:'pending',content:'next task'}]})
    await nextTick()
    expect((input.element as HTMLTextAreaElement).value).toBe('')
    expect(w.get('.followup-queue').text()).toContain('next task')
    await w.get('.queue-cancel').trigger('click')
    expect(websocketMock.send).toHaveBeenCalledWith(expect.objectContaining({action:'cancel',item_id:msg.item_id,version:3}))
  })
  test('a LAN browser without randomUUID can send an immediate follow-up and receive its acknowledgement', async () => {
    const w = await busy(true)
    vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) })
    await w.get('.chat-textarea').setValue('urgent')
    await w.get('.steer-btn').trigger('click')
    const msg = websocketMock.send.mock.calls.map(([m]) => m).find(m => m.action === 'steer')
    expect(msg.item_id).toBeTruthy()
    expect(msg.request_id).not.toBe(msg.item_id)
    expect(msg.expected_turn_id).toBe('t1')
    websocketMock.handlers.get('message_queue_state')?.({session_id:'thr_1', request_id:msg.request_id, version:3, items:[],blocked:''})
    await nextTick()
    expect((w.get('.chat-textarea').element as HTMLTextAreaElement).value).toBe('')
  })
  test('explicit steer uses a separate action and cannot leak to the next session', async () => {
    const w = await busy(true)
    await w.get('.chat-textarea').setValue('redirect')
    await w.get('.steer-btn').trigger('click')
    expect(websocketMock.send).toHaveBeenCalledWith(expect.objectContaining({action:'steer',content:'redirect'}))
    websocketMock.handlers.get('message_queue_state')?.({session_id:'other',version:4,items:[{id:'foreign',content:'foreign',state:'pending'}]})
    await nextTick()
    expect(w.text()).not.toContain('foreign')
  })
})

test('v2 requires native evidence, preserves conflicts and never resends', async () => {
  const wrapper = mountSession()
  setTerminalSession({ control_mode: 'managed', capabilities: ['message_acceptance_receipt','input_receipt_v2'] })
  await nextTick()
  const id = await sendPrompt(wrapper,'stage one')
  const event = { session_id:'thr_1',msg_id:id,request_id:id,receipt_version:2 }
  websocketMock.handlers.get('user_message_ack')?.({...event,reason:'request_in_progress'})
  await nextTick()
  expect(wrapper.text()).toContain('session.delivery_registered')
  for (const [status,evidence,expected] of [
    ['unknown','write_unconfirmed','unknown'], ['accepted','native_ack','accepted'],
    ['unknown','write_unconfirmed','accepted'], ['rejected','not_written','conflict'],
  ]) {
    websocketMock.handlers.get('user_message_receipt')?.({...event,status,evidence})
    await nextTick()
    expect(wrapper.text()).toContain('session.delivery_'+expected)
  }
  expect(websocketMock.send.mock.calls.filter(([m])=>m.type==='user_message')).toHaveLength(1)
})

test('F05 repeated PTY stop never kills, only a separate confirmed force quit can terminate the process',async()=>{
  vi.useFakeTimers()
  const confirm=vi.fn(()=>false)
  vi.stubGlobal('confirm',confirm)
  const wrapper=mountSession()
  try {
    websocketMock.handlers.get('session_list')?.({sessions:[session({agent_type:'dsh',source:'daemon',control_mode:'managed',status:'running',capabilities:['message_acceptance_receipt']})]})
    websocketMock.handlers.get('session_status')?.({session_id:'thr_1',status:'running'})
    await nextTick()
    await wrapper.get('.stop-btn').trigger('click')
    await wrapper.get('.stop-btn').trigger('click')
    const commands=()=>websocketMock.send.mock.calls.map(([m])=>m.type).filter(type=>['session_interrupt','session_kill'].includes(type))
    expect(commands()).toEqual(['session_interrupt'])
    expect(wrapper.find('.force-stop').exists()).toBe(false)
    vi.advanceTimersByTime(2500)
    await nextTick()
    await wrapper.get('.force-stop').trigger('click')
    expect(commands()).toEqual(['session_interrupt'])
    confirm.mockReturnValue(true)
    await wrapper.get('.force-stop').trigger('click')
    expect(commands()).toEqual(['session_interrupt','session_kill'])
  } finally {
    wrapper.unmount()
    vi.useRealTimers()
  }
})

test('F02 appended user text shares its precise terminal turn despite a stale running session',async()=>{
  const wrapper=mountSession()
  websocketMock.handlers.get('session_list')?.({sessions:[session({control_mode:'managed',status:'running',capabilities:['message_acceptance_receipt','input_receipt_v2']})]})
  const emit=(type:string,fields:Record<string,string>)=>websocketMock.handlers.get(type)?.({type,session_id:'thr_1',turn_id:'original',...fields})
  emit('session_status',{status:'running'})
  emit('user_text',{text:'hold',msg_id:'a'})
  emit('turn_status',{turn_status:'running'})
  emit('user_text',{text:'addition',msg_id:'b'})
  emit('turn_status',{turn_status:'interrupted'})
  await nextTick()
  const vm=wrapper.vm as any
  const group={prompt:{turn_id:'original'},messages:[{type:'turn_status',turn_id:'original',turn_status:'running'}]}
  expect(vm.statusForReply(group)).toBe('interrupted')
  expect(vm.statusForReply({prompt:{turn_id:'other'},messages:[]})).not.toBe('interrupted')
  emit('turn_status',{turn_id:'before',turn_status:'completed'})
  await nextTick()
  const prior={prompt:{turn_id:'before'},messages:[
    {type:'agent_text',turn_id:'before',content:'completed prior answer'},
    {type:'turn_status',turn_id:'original',turn_status:'running'},
  ]}
  expect(vm.statusForReply(prior)).toBe('completed')
})

test('F02 an empty token_count in the next denied turn cannot retag the previous answer',()=>{
  const wrapper=mountSession(), vm=wrapper.vm as any
  const emit=(type:string,turn_id:string,extra:Record<string,unknown>)=>vm.processEvent({session_id:'thr_1',type,turn_id,...extra})
  emit('agent_text','allowed',{text:'previous answer'})
  emit('agent_text','allowed',{usage:{output_tokens:4}})
  emit('turn_status','allowed',{turn_status:'completed'})
  emit('turn_status','denied',{turn_status:'running'})
  emit('agent_text','denied',{text:'',usage:{output_tokens:2}})
  emit('turn_status','denied',{turn_status:'interrupted'})
  const answer=vm.messages.find((m:any)=>m.content==='previous answer')
  expect(answer).toMatchObject({turn_id:'allowed',usage:{output_tokens:4}})
  expect(vm.statusForReply({messages:[answer]})).toBe('completed')
})

test('B02 an unnumbered same-text echo cannot confirm an older adapter input',async()=>{
  const wrapper=mountSession()
  setTerminalSession({control_mode:'managed',capabilities:['message_acceptance_receipt']})
  await nextTick()
  const id=await sendPrompt(wrapper,'weak echo')
  const vm=wrapper.vm as any
  const row=vm.messages.find((m:any)=>m.__msg_id===id)
  row.__expects_receipt=false
  vm.processEvent({session_id:'thr_1',type:'user_text',text:'weak echo'})
  expect(row.deliveryStatus).toBe('pending')
  expect(websocketMock.send.mock.calls.find(([m])=>m.msg_id===id)?.[0].daemon_id).toBe('d1')
})

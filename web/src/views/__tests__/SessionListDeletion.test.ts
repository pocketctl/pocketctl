import 'fake-indexeddb/auto'
import { enableAutoUnmount, flushPromises, shallowMount } from '@vue/test-utils'
import { reactive, ref } from 'vue'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import SessionList from '../SessionList.vue'
import { reconcileSessionDeletions } from '../../composables/useSystemNotifications'
import { deliverReconciledSessionDeletion, useWebSocket } from '../../composables/useWebSocket'
import { useAuth } from '../../composables/useAuth'

enableAutoUnmount(afterEach)
const query = reactive({ host: 'host' })
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }), useRoute: () => ({ query }) }))
vi.mock('../../composables/useResponsiveLayout', () => ({ useResponsiveLayout: () => ({ isMobile: ref(true) }) }))
vi.mock('../../composables/useAuth', async () => {
  const { ref } = await import('vue')
  const auth = { user: ref({ id: 7 }), accessToken: ref('token'), doRefreshToken: vi.fn(), logout: vi.fn(), renameSession: vi.fn() }
  return { useAuth: () => auth }
})
vi.mock('../../composables/useEnv', () => ({ getRelayOrigin: () => 'http://example.invalid' }))
vi.mock('../../composables/useWebSocket', async importOriginal => {
  const original = await importOriginal<typeof import('../../composables/useWebSocket')>()
  return { ...original, useWebSocket: () => ({ ...original.useWebSocket(), connect: vi.fn(), send: vi.fn(() => true) }) }
})

const ids = Array.from({ length: 100 }, (_, index) => 'd-' + String(index).padStart(3, '0'))
const active = (session_id: string) => ({ session_id, daemon_id: 'host', title: session_id, status: 'idle', agent_type: 'codex' })
const projects = { projects: [], ungrouped_count: 200, archived_count: 0, project_order_revision: 0, ungrouped_revision: 0, ungrouped_order_mode: 'activity' }
const page = (sessions: ReturnType<typeof active>[]) => ({ sessions, has_more: false, next_cursor: null, revision: 0, order_mode: 'activity' })
const json = (body: unknown) => new Response(JSON.stringify(body))
const counts = { projects: 0, groups: 0 }
const cursors: (string | null)[] = []
let sessions: ReturnType<typeof active>[]
let deletions: string[]
let next: string | null
let slow: { path: string; promise: Promise<Response> } | undefined
function stall(path: string) {
  let finish!: (response: Response) => void
  slow = { path, promise: new Promise(resolve => { finish = resolve }) }
  return (payload: unknown) => finish(json(payload))
}

beforeEach(() => {
  query.host = 'host'
  useAuth().user.value!.id = 7
  useAuth().accessToken.value = 'token'
  vi.mocked(useAuth().doRefreshToken).mockReset()
  useWebSocket().connected.value = true
  sessions = [active(ids[0]), active('kept')]
  deletions = ids
  next = null
  slow = undefined
  cursors.length = 0
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/api/session-projects') counts.projects++
    if (url.pathname === '/api/organized-sessions') counts.groups++
    if (url.pathname === '/api/session-lifecycle/deletions') cursors.push(url.searchParams.get('cursor'))
    if (slow && url.pathname === slow.path) {
      const response = slow.promise
      slow = undefined
      return response
    }
    if (url.pathname === '/api/session-lifecycle/deletions') {
      const cursor = next
      next = null
      return json({ session_ids: deletions, next_cursor: cursor })
    }
    if (url.pathname === '/api/session-projects') return json(projects)
    if (url.pathname === '/api/organized-sessions') return json(page(sessions))
    throw new Error('Unexpected path ' + url.pathname)
  })
})
afterEach(() => vi.unstubAllGlobals())

async function mountList() {
  const wrapper = shallowMount(SessionList)
  await flushPromises()
  counts.projects = counts.groups = 0
  return wrapper
}

test.each([0, 10])('coalesces deletion pages with %i hits in 200 active sessions, including stale snapshots', async hits => {
  sessions = Array.from({ length: 200 }, (_, i) => active(i < hits ? ids[i] : 'kept-' + i))
  const wrapper = await mountList()
  const vm = wrapper.vm as any
  expect(vm.bucketSessions.ungrouped).toHaveLength(200)
  for (const batch of [[], ['single'], ids, ids]) {
    counts.projects = counts.groups = 0
    deletions = batch
    await reconcileSessionDeletions()
    await flushPromises()
    const refreshes = batch.length ? 1 : 0
    expect(counts).toEqual({ projects: refreshes, groups: refreshes })
    expect(vm.bucketSessions.ungrouped).toHaveLength(batch.length === 100 ? 200 - hits : 200)
  }
  expect(cursors).toEqual([null, null, null, null])
  expect(wrapper.find('[data-session-row^="d-"]').exists()).toBe(false)
})

test('invalidates actions synchronously and collapses pages while a project request is outstanding', async () => {
  const wrapper = await mountList()
  const vm = wrapper.vm as any
  const finish = stall('/api/session-projects')
  expect(vm.canActOnSession(ids[0])).toBe(true)
  deliverReconciledSessionDeletion(ids[0])
  expect(vm.canActOnSession(ids[0])).toBe(false)
  next = 'lexicographic-page-cursor'
  await reconcileSessionDeletions()
  await reconcileSessionDeletions()
  expect(cursors).toEqual([null, 'lexicographic-page-cursor', null])
  expect(counts).toEqual({ projects: 1, groups: 0 })
  expect(wrapper.find('[data-session-row="d-000"]').exists()).toBe(false)
  finish(projects)
  await flushPromises()
  expect(counts).toEqual({ projects: 2, groups: 1 })
  expect(vm.bucketSessions.ungrouped.map((row: any) => row.session_id)).toEqual(['kept'])
})

test.each(['search', 'archive'])('does not restore deleted rows with a late %s page', async view => {
  const wrapper = await mountList()
  const vm = wrapper.vm as any
  const finish = stall('/api/organized-sessions')
  const pending = view === 'search' ? vm.loadSearch() : vm.openArchived()
  deliverReconciledSessionDeletion(ids[0])
  finish(page(sessions))
  await pending
  await flushPromises()
  const rows = view === 'search' ? vm.serverSearchResults : vm.archivedSessions
  expect(rows.map((row: any) => row.session_id)).toEqual(['kept'])
  expect(vm.canActOnSession(ids[0])).toBe(false)
})

test.each(['account', 'host', 'connection'])('drops a stale bucket and queued refresh across %s change', async change => {
  const wrapper = await mountList()
  const finish = stall('/api/organized-sessions')
  await reconcileSessionDeletions()
  await flushPromises()
  expect(counts).toEqual({ projects: 1, groups: 1 })
  await reconcileSessionDeletions()
  if (change === 'account') useAuth().user.value!.id = 8
  else if (change === 'host') query.host = 'other'
  else useWebSocket().connected.value = false
  await flushPromises()
  const before = { ...counts }
  finish(page([active('stale')]))
  await flushPromises()
  expect(counts).toEqual(before)
  expect((wrapper.vm as any).bucketSessions.ungrouped).not.toContainEqual(expect.objectContaining({ session_id: 'stale' }))
  if (change === 'account') expect(wrapper.find('[data-session-row="d-000"]').exists()).toBe(true)
})

test('keeps an authenticated scan across token rotation, using the current token for every subsequent page', async () => {
  const auth = useAuth()
  const deleted: string[] = []
  const stop = useWebSocket().onEvent('session_deleted', event => deleted.push(event.session_id!))
  const request = vi.fn().mockImplementationOnce(async () => {
    auth.accessToken.value = 'rotated'
    return json({ session_ids: ['d-000'], next_cursor: 'page-2' })
  }).mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(json({ session_ids: ['d-001'], next_cursor: null }))
  vi.stubGlobal('fetch', request)
  vi.mocked(auth.doRefreshToken).mockImplementation(async () => { auth.accessToken.value = 'refreshed'; return true })
  try {
    await reconcileSessionDeletions()
    expect(request.mock.calls.map(([url, init]) => [url.searchParams.get('cursor'), init.headers.Authorization])).toEqual([
      [null, 'Bearer token'], ['page-2', 'Bearer rotated'], ['page-2', 'Bearer refreshed'],
    ])
    expect(auth.doRefreshToken).toHaveBeenCalledTimes(1)
    expect(deleted).toEqual(['d-000', 'd-001'])
  } finally { stop() }
})

test('rejects an old connection’s deletion page with the same account and token', async () => {
  const { ws, onEvent } = useWebSocket()
  const deleted = vi.fn()
  const stop = onEvent('session_deleted', deleted)
  try {
    const finish = stall('/api/session-lifecycle/deletions')
    const pending = reconcileSessionDeletions()
    ws.value = {} as WebSocket
    finish({ session_ids: ids, next_cursor: 'stale' })
    await pending
    expect(cursors).toEqual([null])
    expect(deleted).not.toHaveBeenCalled()
  } finally { ws.value = null; stop() }
})

test.each([{ tokens: ['a', 'a'] }, { tokens: ['a', 'b', 'a'] }])('bounds repeated or cycling cursors $tokens', async ({ tokens }) => {
  const request = vi.fn()
  for (const next_cursor of tokens) request.mockResolvedValueOnce(json({ session_ids: [], next_cursor }))
  vi.stubGlobal('fetch', request)
  await expect(reconcileSessionDeletions()).rejects.toThrow('deletion cursor did not advance')
  expect(request).toHaveBeenCalledTimes(tokens.length)
})

test('does not apply a previous account’s late deletion page even if the test token is unchanged', async () => {
  const wrapper = await mountList()
  const finish = stall('/api/session-lifecycle/deletions')
  const pending = reconcileSessionDeletions()
  useAuth().user.value!.id = 8
  await flushPromises()
  finish({ session_ids: ids, next_cursor: null })
  await pending
  await flushPromises()
  expect(wrapper.find('[data-session-row="d-000"]').exists()).toBe(true)
  expect(counts).toEqual({ projects: 1, groups: 1 })
})

test('D04 list-only deletion purges drafts from all hosts, stops late writers and keeps other sessions', async () => {
  const { personalReadCache } = await import('../../services/personalReadCache')
  const { draftStore, draftScope, DraftStore } = await import('../../services/sessionDraftStore')
  const { pendingReceiptIds, rememberReceipt, readStopIntent, storeStopIntent } = await import('../../services/sessionReceiptJournal')
  const http = 'http://example.invalid', ws = 'ws://example.invalid/ws'
  const scope = (host: string, session: string) => draftScope(http,ws,7,host,session)
  const id = scope('host',ids[0]), other = scope('old-host',ids[0]), kept = scope('host','kept')
  const receipts = scope('host','')
  const grant = () => personalReadCache.activate({origin:http+'|'+ws,user:7},async () => ({
    key:btoa('1'.repeat(32)), key_id:'test', expires_at:Date.now()+900000, user_id:7,
  }))
  grant()
  try {
    const wrapper = await mountList()
    expect(wrapper.find('[data-session-row="d-000"]').exists()).toBe(true)
    const edit = {version:'v1',text:'task'}
    for (const key of [id,other,kept]) await draftStore.edit(key,'',edit)
    await draftStore.freeze(id,{...edit,kind:'input',request:'r1'})
    await draftStore.edit(id,'v1',{version:'v2',text:'follow up'})
    await draftStore.edit(id,'v1',{version:'copy',text:'parallel edit'})
    expect(await draftStore.read(id)).toMatchObject({edit:{version:'v2'},pending:[{request:'r1'}],copies:[{version:'copy'}]})
    rememberReceipt(receipts,ids[0],'r1')
    rememberReceipt(receipts,'kept','r2')
    storeStopIntent(id,{request:'stop',target:'T1'})
    const secondTab = new DraftStore()
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    let release!: () => void, started!: () => void
    const paused = new Promise<void>(resolve => { started = resolve })
    const resume = new Promise<void>(resolve => { release = resolve })
    const spy = vi.spyOn(crypto.subtle,'decrypt').mockImplementationOnce(async (...args) => {
      started()
      await resume
      return decrypt(...args)
    })
    const lateRead = secondTab.read(id)
    try {
      await paused
      deletions = [ids[0]]
      await reconcileSessionDeletions()
    } finally {
      spy.mockRestore()
      release()
    }
    await expect(lateRead).rejects.toThrow('session removed')
    await flushPromises()
    expect(wrapper.find('[data-session-row="d-000"]').exists()).toBe(false)
    await expect(secondTab.read(id)).rejects.toThrow('session removed')
    await expect(secondTab.edit(id,'v2',{version:'late',text:'late write'})).rejects.toThrow('session removed')
    expect(pendingReceiptIds(receipts,ids[0])).toEqual([])
    expect(readStopIntent(id)).toBeUndefined()
    expect(pendingReceiptIds(receipts,'kept')).toEqual(['r2'])
    grant()
    await expect(new DraftStore().read(other)).rejects.toThrow('session removed')
    expect((await draftStore.read(kept)).edit).toEqual(expect.objectContaining(edit))
  } finally {
    personalReadCache.invalidate()
  }
})

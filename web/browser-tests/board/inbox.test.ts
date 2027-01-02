// Run with the R1 page and docs/reports/2026-12-30-board/inbox.patch applied.
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { describe, it, vi, expect, afterEach } from 'vitest'
import { useAuth } from '../../src/composables/useAuth'
import { createAttentionInboxStore } from '../../src/composables/useAttentionInbox'
import { createSystemNotificationStore } from '../../src/composables/useSystemNotifications'
import { inboxQuery } from '../../src/board/target'
import View from '../../src/views/AttentionInboxView.vue'
import Detail from '../../src/components/attention-inbox/AttentionInboxDetail.vue'
import type { AttentionInboxItem } from '../../src/types/attentionInbox'

function item(n: number) {
  return {
    item_id: 'i' + n,
    state: 'open',
    revision: 3,
    kind: 'approval',
    provider: 'codex',
    allowed_actions: [],
    context: {},
    risk: { level: 'medium', reasons: [] },
    daemon: { id: 'host', display_name: 'Studio' },
    session: { id: 's' + n, title: 'work' + n },
    request_id: 'r' + n,
    source_event_id: String(9007199254741010n + BigInt(n)),
    source_event_key: 'native' + n,
    request_turn_id: 'turn' + n,
    request_verified: true,
    verified_for_turn: 'turn' + n,
    title: 'Decision ' + n,
    summary: 'summary',
    created_at: '2026-12-29T00:00:00Z',
    updated_at: '2026-12-29T00:00:00Z',
    expires_at: null,
  } as unknown as AttentionInboxItem
}
const query = (n: number) => inboxQuery(item(n), 7, '41')!
async function setup(paged = false) {
  const { user } = useAuth()
  user.value = { id: 7 } as NonNullable<typeof user.value>
  let items = [item(1), item(2), item(3)],
    denied = false
  const list = vi.fn(
    async ({ cursor }: any) =>
      ({
        schema_version: 2,
        server_time: new Date().toISOString(),
        scope: { type: 'daemon', daemon_id: 'host' },
        items: paged ? (cursor ? items.slice(1) : items.slice(0, 1)) : items,
        next_cursor: paged && !cursor ? 'after' : null,
        counts: { actionable: 0, open: 3, snoozed: 0, submitting: 0, result_unknown: 0 },
        capabilities: {
          enabled: true,
          mode: 'on',
          providers: { codex: { projection: true, remote_response: false } },
        },
      }) as any,
  )
  const submit = vi.fn(),
    mutate = vi.fn()
  const store = createAttentionInboxStore({
    uuid: () => crypto.randomUUID(),
    api: { list, submit, mutate },
    webSocket: { connect: vi.fn(), onEvent: () => () => {} },
  })
  const notificationStore = createSystemNotificationStore({
    list: async () => ({ notifications: [], next_cursor: null, notification_counts: { unread: 0 } }),
    read: vi.fn(),
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = new URL(url, 'http://localhost'),
        n = Number(u.searchParams.get('request_id')?.slice(1)),
        i = items.find((x) => x.item_id === 'i' + n) ?? item(n)
      if (denied) return Response.json({}, { status: 403 })
      if (u.pathname.endsWith('/around'))
        return Response.json({
          row: '41',
          session_id: i.session.id,
          daemon_id: 'host',
          interaction: {
            id: query(n).event_id,
            key: 'native' + n,
            turn_id: (i as any).request_turn_id,
            request_id: 'r' + n,
            kind: 'approval',
            item_id: 'i' + n,
            revision: String(i.revision),
            state: i.state,
          },
        })
      if (u.pathname.endsWith('/lookup')) return Response.json({ route: 'actions', item: i })
      return Response.json({ invitations: [], items: [] })
    }),
  )
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/inbox', component: View, props: () => ({ store, notificationStore }) }],
  })
  const go = async (q: Record<string, string | undefined>) => {
    await router.push({ path: '/inbox', query: q })
    await flushPromises()
    await flushPromises()
  }
  await go(query(2))
  const root = mount(RouterView, { global: { plugins: [router] } })
  await flushPromises()
  await flushPromises()
  const selected = () =>
    root.findComponent(Detail).exists() ? root.getComponent(Detail).props('item').item_id : null
  return {
    root,
    selected,
    go,
    list,
    submit,
    mutate,
    user,
    deny: () => (denied = true),
    update: async (next: AttentionInboxItem[]) => {
      items = next
      await store.refresh({ type: 'daemon', daemonId: 'host' })
      await flushPromises()
    },
  }
}
afterEach(() => vi.unstubAllGlobals())
describe('R1 real Inbox route', { timeout: 30000 }, () => {
  it('opens the second, then third on the same host without writing', async () => {
    const f = await setup()
    expect(f.selected()).toBe('i2')
    await f.go(query(3))
    expect(f.selected()).toBe('i3')
    for (const q of [
      { ...query(2), row: '42' },
      { ...query(1), event_id: '9007199254741012' },
      { ...query(3), native_event_id: 'wrong' },
      { ...query(1), turn_id: 'old' },
      { ...query(1), revision: '2' },
      { daemon_id: 'host', board: 'list' },
    ]) {
      await f.go(q)
      expect(f.selected()).toBeNull()
    }
    f.deny()
    await f.go(query(1))
    expect(f.selected()).toBeNull()
    expect(f.submit).not.toHaveBeenCalled()
    expect(f.mutate).not.toHaveBeenCalled()
    f.root.unmount()
  })
  it('uses bounded paging and invalidates on account change', async () => {
    const f = await setup(true)
    expect(f.selected()).toBe('i2')
    expect(f.list.mock.calls.length).toBeLessThanOrEqual(3)
    f.user.value = { id: 8 } as NonNullable<typeof f.user.value>
    await flushPromises()
    expect(f.selected()).toBeNull()
    f.root.unmount()
  })
  for (const patch of [
    { revision: 4 },
    { state: 'expired' },
    { state: 'resolved' },
    { request_turn_id: 'replaced' },
    null,
  ]) {
    it('invalidates on ' + JSON.stringify(patch), async () => {
      const f = await setup()
      expect(f.selected()).toBe('i2')
      await f.update([item(1), ...(patch ? [{ ...item(2), ...patch } as AttentionInboxItem] : []), item(3)])
      expect(f.selected()).toBeNull()
      f.root.unmount()
    })
  }
})

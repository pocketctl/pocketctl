import { round41 } from './board-round41'
import { roundFour } from './board-round4'
import { createApp, h, ref } from 'vue'
import { createRouter, createWebHashHistory, RouterView } from 'vue-router'
import ExecutionBoard from '../src/views/ExecutionBoard.vue'
import { boardSource } from '../src/board/source'
import { useLocale } from '../src/composables/useLocale'

const base = Date.now()
const stamp = (mins: number) => new Date(base - mins * 60000).toISOString()
const personal = [
  {
    user_id: 1,
    session_id: 's1',
    title: '核对发布清单',
    daemon_id: 'Mac-mini',
    agent_type: 'codex',
    status: 'running',
    last_activity_at: stamp(1),
    totalTokens: 850,
  },
  {
    user_id: 1,
    session_id: 's2',
    title: '检查移动端布局',
    daemon_id: 'Studio',
    agent_type: 'claude-code',
    status: 'idle',
    last_activity_at: stamp(8),
  },
]
const item = {
  item_id: 'item-1',
  source_event_id: '9007199254741011',
  source_event_key: 'native-a',
  request_turn_id: 'T3',
  request_verified: true,
  verified_for_turn: 'T3',
  revision: 3,
  request_id: 'req-8',
  kind: 'approval',
  session: { id: 's1' },
  daemon: { id: 'Mac-mini' },
  state: 'open',
  provider: 'codex',
}
const task = {
  team_id: 'Core',
  id: 't1',
  title: '修复同步重试',
  holder_user_ids: [7],
  session_ids: ['a', 'b'],
  updated_at: stamp(3),
  state: 'completed',
}
const sessions = ['a', 'b'].map((id) => ({
  id,
  team_id: 'Core',
  title: '同步 / ' + id,
  task_id: 't1',
  latest_event_seq: 2,
  agent_bindings: [{ offer_id: 'o', daemon_id: 'Studio', provider: 'codex' }],
}))
const v42 = new URLSearchParams(location.search).has('round42')
const mode = ref(v42 ? 'complete' : 'normal')
function fixture(path: string): unknown {
  const id = path.split('/')[4]
  if (path.endsWith('/around'))
    return {
      row: '41',
      session_id: 's1',
      daemon_id: 'Mac-mini',
      interaction: {
        id: item.source_event_id,
        key: item.source_event_key,
        request_id: item.request_id,
        kind: item.kind,
        turn_id: 'T3',
        state: 'open',
        item_id: item.item_id,
        revision: '3',
      },
    }
  if (path.includes('/lookup'))
    return {
      route: 'actions',
      item: mode.value === 'expired' ? { ...item, revision: 4, state: 'expired' } : item,
    }
  if (path.includes('attention-inbox'))
    return {
      capabilities: { enabled: true, mode: 'on', providers: { codex: { projection: true } } },
      items: ['empty', 'expired'].includes(mode.value) ? [] : [item],
    }
  if (path.includes('session-projects')) return { projects: [] }
  if (path.includes('organized-sessions'))
    return { sessions: mode.value === 'empty' ? [] : personal, has_more: mode.value !== 'empty' }
  if (path.endsWith('/summary')) return personal.find((x) => path.includes(x.session_id))
  if (path.endsWith('/tasks')) return { tasks: mode.value === 'empty' ? [] : [task, task] }
  if (path.endsWith('/members'))
    return { members: [{ team_id: 'Core', state: 'active', display_label: '林', user_id: 7 }] }
  if (path.endsWith('/sessions')) return { sessions }
  if (path.endsWith('/execution'))
    return {
      task_id: 't1',
      attempts: sessions.map(({ id }) => ({
        step_id: 'fix',
        attempt_id: 'try-' + id,
        call_id: 'call-' + id,
        state: id === 'a' ? 'failed' : 'awaiting_review',
      })),
      budget: { usage: { observed_tokens: '2400' } },
    }
  if (path.endsWith('/calls'))
    return { calls: [{ id: 'call-' + id, offer_id: 'o', state: id === 'a' ? 'failed' : 'completed' }] }
  if (path.endsWith('/events'))
    return {
      events: [
        {
          team_session_id: id,
          call_id: 'call-' + id,
          id: 'ev-' + id,
          created_at: stamp(4),
          kind: 'status',
          content: 'running_command',
        },
      ],
    }
  return { session: sessions.find((s) => s.id === id) }
}
window.fetch = async (url, init) => {
  if (init?.method && init.method !== 'GET') throw Error('read only')
  return Response.json(fixture(new URL(String(url), location.href).pathname))
}
const v41 = location.search.includes('round41')
const source = v42
  ? round41(() => mode.value, 101)
  : v41
    ? round41(() => mode.value)
    : location.search.includes('round4')
      ? roundFour(() => mode.value)
      : boardSource(
          async () => {
            if (mode.value === 'error') throw Error()
            return mode.value === 'revoked'
              ? null
              : {
                  userId: 1,
                  personal: true,
                  allow: ['board.read', 'team.stats', 'continuity.read'],
                  revision: '1',
                  hosts: ['Mac-mini', 'Studio'],
                  teams: [{ id: 'Core', stats: true }],
                }
          },
          () => 1,
          {
            timing: async () =>
              sessions.map(({ id }) => ({
                team_session_id: id,
                call_id: 'call-' + id,
                accepted_at: stamp(6),
                finished_at: stamp(4),
              })),
            evidence: async (userId, team, task) => ({
              userId,
              team,
              task,
              refs: [{ source: 'handoff', id: 'h1', summary: 'a → b · received' }],
            }),
          },
        )
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      component: { render: () => h(ExecutionBoard, { source, identity: 'sample-' + mode.value }) },
    },
    {
      path: '/:pathMatch(.*)*',
      component: {
        render: () =>
          h(
            'button',
            { id: 'return', onClick: () => router.back() },
            '← Board · ' + router.currentRoute.value.fullPath,
          ),
      },
    },
  ],
})
useLocale().setLocale(location.search.includes('en') ? 'en' : 'zh')
createApp({
  render: () => [
    h('div', { style: 'padding:10px;color:var(--warning)' }, [
      '本地样例 / Sample · ',
      ...(v42
        ? ['complete', 'missing', 'stale', 'revoked']
        : v41
          ? ['normal', 'reverse', 'missing', 'conflict', 'failed', 'stale', 'truncated', 'unknown', 'revoked']
          : ['normal', 'expired', 'revoked', 'empty', 'error']
      ).map((m) => h('button', { onClick: () => (mode.value = m) }, m)),
    ]),
    h(RouterView),
  ],
})
  .use(router)
  .mount('#app')

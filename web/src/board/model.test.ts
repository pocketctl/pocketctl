import { describe, it, expect, vi, afterEach } from 'vitest'
import { rows, stats, key, matches, type Snapshot, type Item } from './model'
import { boardSource } from './source'
const now = new Date(2026, 11, 30, 12)
const item = {
  session: { id: 'p' },
  daemon: { id: 'h' },
  item_id: 'in',
  request_id: 'r',
  kind: 'approval',
  state: 'open',
  revision: 1,
} as Item
function sample() {
  const attempt = { step_id: 's', attempt_id: 'a', call_id: 'c', state: 'running' }
  const tool = { kind: 'status', call_id: 'c', team_session_id: 'room', id: 'event', content: 'using_tool' }
  const task = {
    task: {
      id: 't',
      team_id: 'one',
      holder_user_ids: [1],
      state: 'completed',
      updated_at: now.toISOString(),
    },
    rooms: [
      {
        session: { id: 'room', agent_bindings: [] },
        calls: [{ id: 'c', state: 'accepted' }],
        events: [tool, tool, { ...tool, id: 'other', call_id: 'unlinked' }],
      },
      { session: { id: 'other', agent_bindings: [] }, calls: [], events: [] },
    ],
    plan: { attempts: [attempt, attempt], budget: { usage: { observed_tokens: '9007199254740993' } } },
    times: [
      {
        call_id: 'c',
        team_session_id: 'room',
        accepted_at: '2026-12-30T00:00:00Z',
        finished_at: '2026-12-30T00:01:00Z',
      },
    ],
  }
  return {
    personal: [{ session_id: 'p', daemon_id: 'h', status: 'running', totalTokens: 0 }],
    items: [item],
    tasks: [task, task],
    stats: ['one'],
    names: new Map(),
    gaps: [],
  } as unknown as Snapshot
}
describe('execution board', () => {
  it('keeps personal sessions and waiting independent from execution, never infers usage', () => {
    const r = rows(sample()).find((r) => !r.team)!
    expect(r.waiting).toBe(true)
    expect(r.status).toBe('running')
    expect(r.tokens).toBeUndefined()
    expect(r.ms).toBeUndefined()
  })
  it('counts one task, attempt, call and distinct projected tool across repeated reads', () => {
    const list = rows(sample())
    expect(list).toHaveLength(2)
    const r = list.find((r) => r.team)!
    expect(r.sessions).toHaveLength(2)
    expect(r.attempts).toHaveLength(1)
    const g = stats([...list, ...rows(sample())], 'one', 1, now)[0]
    expect(g.tasks).toHaveLength(1)
    expect(g.calls).toBe(1)
    expect(g.tools).toBe(1)
    expect(g.ms).toBe(60000)
    expect(g.tokens).toBe(9007199254740993n)
    expect(stats(list, 'another', 30, now)).toEqual([])
  })
  it('does not split shared costs or fabricate missing metrics', () => {
    const data = sample()
    const task = data.tasks[0]
    task.task.holder_user_ids = [1, 2]
    task.plan = undefined
    task.rooms = []
    task.times = []
    task.task.updated_at = new Date(2026, 11, 24).toISOString()
    expect(stats(rows(data), 'one', 1, now)).toEqual([])
    expect(stats(rows(data), 'one', 7, now)[0]).toMatchObject({
      person: 'shared',
      tools: undefined,
      tokens: undefined,
      ms: undefined,
      calls: undefined,
    })
  })
  it('rejects stale items, replaced requests and terminal states', () => {
    expect(matches(item, item)).toBe(true)
    for (const patch of [
      { revision: 2 },
      { request_id: 'new' },
      { state: 'expired' },
      { state: 'resolved' },
      { expires_at: '2020-01-01' },
    ])
      expect(matches(item, { ...item, ...patch } as Item)).toBe(false)
  })
  afterEach(() => vi.unstubAllGlobals())
  it('rechecks permission after pagination and does not reuse revoked data', async () => {
    const grant = { allow: ['board.read'], revision: '1', hosts: ['h'], personal: true, userId: 1, teams: [] }
    const authorize = vi.fn().mockResolvedValue(grant)
    const api = boardSource(authorize, () => 1)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('session-projects')
            ? { projects: [] }
            : url.includes('organized')
              ? { sessions: sample().personal, has_more: true }
              : { capabilities: { enabled: true, mode: 'on' }, items: [], next_cursor: 'next' },
        ),
      ),
    )
    expect((await api.read()).gaps).toEqual(['sessions', 'inbox'])
    authorize.mockResolvedValueOnce(grant).mockResolvedValue(null)
    await expect(api.read()).rejects.toMatchObject({ status: 403 })
    await expect(api.session('p')).rejects.toMatchObject({ status: 403 })
  })
  it('excludes unrelated calls and events in a shared chat', async () => {
    const grant = {
      allow: ['board.read'],
      revision: '1',
      hosts: ['h'],
      personal: false,
      userId: 1,
      teams: [{ id: 'one', stats: false }],
    }
    const t = sample().tasks[0]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/tasks?') || url.endsWith('/tasks')
            ? { tasks: [{ ...t.task, session_ids: ['room'] }] }
            : url.endsWith('/execution')
              ? { ...t.plan, task_id: 't' }
              : url.endsWith('/sessions')
                ? {
                    sessions: [
                      {
                        team_id: 'one',
                        id: 'room',
                        task_id: 'other',
                        agent_bindings: [],
                        latest_event_seq: 2,
                      },
                    ],
                  }
                : url.includes('/calls')
                  ? { calls: [...t.rooms[0].calls, { id: 'unlinked' }] }
                  : url.includes('/events')
                    ? { events: t.rooms[0].events }
                    : { members: [] },
        ),
      ),
    )
    const result = await boardSource(
      async () => grant,
      () => 1,
      {
        evidence: async (userId, team) => ({
          userId,
          team,
          task: 'other',
          refs: [{ source: 'review', id: 'other', summary: 'restricted' }],
        }),
      },
    ).read()
    expect(rows(result)[0].evidence).toEqual([])
    expect(result.stats).toEqual([])
    expect(rows(result)[0].calls.map((c) => c.id)).toEqual(['c'])
    expect(rows(result)[0].tools).toHaveLength(1)
  })
})

it('clips only measured intervals at local midnight without changing task totals', () => {
  const input = sample()
  const midnight = new Date(2026, 11, 30)
  const t = input.tasks[0].times![0]
  t.accepted_at = new Date(+midnight - 5000).toISOString()
  t.finished_at = new Date(+midnight + 3000).toISOString()
  expect(stats(rows(input), 'one', 1, now)[0]).toMatchObject({ ms: 8000, windowMs: 3000 })
  t.finished_at = null
  expect(stats(rows(input), 'one', 1, now)[0].windowMs).toBeUndefined()
})
it('bounds fan-out and reads each shared room once per authorized refresh', async () => {
  const task = sample().tasks[0].task
  const grant = {
    personal: true,
    userId: 1,
    hosts: ['h'],
    revision: '1',
    allow: ['board.read'],
    teams: [{ id: 'one', stats: true }],
  }
  let live = 0,
    peak = 0
  const fetch = vi.fn(async (url: string) => {
    live++
    peak = Math.max(live, peak)
    await new Promise((r) => setTimeout(r, 1))
    live--
    const path = new URL(url, 'http://localhost').pathname
    return Response.json(
      path.includes('session-projects')
        ? { projects: [] }
        : path.endsWith('organized-sessions')
          ? { sessions: [...sample().personal, { daemon_id: 'denied', session_id: 'x' }] }
          : path.endsWith('/items')
            ? { capabilities: { enabled: true, mode: 'on' }, items: [] }
            : path.endsWith('/tasks')
              ? {
                  tasks: Array.from({ length: 8 }, (_, i) => ({
                    ...task,
                    id: 'task' + i,
                    session_ids: ['room'],
                  })),
                }
              : path.endsWith('/execution')
                ? { task_id: path.split('/').slice(-3)[0], attempts: [] }
                : path.endsWith('/sessions')
                  ? { sessions: [{ team_id: 'one', id: 'room', latest_event_seq: 1 }] }
                  : path.endsWith('/calls')
                    ? { calls: [] }
                    : path.endsWith('/events')
                      ? { events: [] }
                      : { members: [] },
    )
  })
  vi.stubGlobal('fetch', fetch)
  try {
    const source = boardSource(
      async () => grant,
      () => 1,
      {
        timing: async () => {
          await fetch('/timing')
          return []
        },
      },
    )
    for (let round = 1; round <= 2; round++) {
      const value = await source.read()
      expect(value.personal).toHaveLength(1)
      expect(value.stats).toEqual([])
      expect(value.tasks).toHaveLength(8)
      expect(fetch).toHaveBeenCalledTimes(round * 24)
      expect(fetch.mock.calls.filter(([p]) => p.includes('/calls'))).toHaveLength(round)
    }
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(4)
    console.log(
      'Board fixture, 8 tasks, 1 shared room, data requests per load',
      fetch.mock.calls.length / 2,
      'peak',
      peak,
    )
  } finally {
    vi.unstubAllGlobals()
  }
})
it('requires an explicit capability even from an authenticated account', async () => {
  const invalid = vi
    .fn()
    .mockResolvedValue({ userId: 1, personal: true, teams: [], hosts: ['h'], revision: '1' })
  await expect(boardSource(invalid, () => 1).read()).rejects.toMatchObject({ status: 403 })
})

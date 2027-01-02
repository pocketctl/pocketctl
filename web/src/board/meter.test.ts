import { expect, it } from 'vitest'
import { intervals, measurement, type Meter } from './meter'
import { afterEach, vi } from 'vitest'
import { boardSource } from './source'
import { rows, key, stats } from './model'
const interval = (a: number, b: number) => ({
  start: new Date(a).toISOString(),
  end: new Date(b).toISOString(),
})
const a = { ...interval(0, 20000), turn_id: 'a', event_id: '11', state: 'completed' }
const b = { ...interval(10000, 30000), turn_id: 'b', event_id: '12', state: 'completed' }
const m: Meter = {
  userId: 1,
  daemon_id: 'r4-b',
  session_id: 'sample-main',
  row: '4',
  turns: [a, b, b],
  waits: [
    { ...interval(0, 3000), id: 'a' },
    { ...interval(1000, 5000), id: 'b' },
  ],
  tools: 1,
  samples: 1,
  tokens: { total: '100', input: '80', output: '20', cacheRead: '10', cacheCreate: null },
  partial: true,
  truncated: false,
}
it('reconciles overlapping calls, waiting and fresh normalized snapshots without a client counter', () => {
  for (const current of [m, structuredClone(m), structuredClone(m)])
    expect(measurement(current)).toMatchObject({ span: 30000, ms: 40000, wait: 5000, tokens: 100n })
  expect(measurement({ ...m, tokens: { ...m.tokens, total: '3' } }).tokens).toBe(3n)
  expect(measurement({ ...m, tokens: { ...m.tokens, total: null } }).tokens).toBeUndefined()
  expect(measurement({ ...m, truncated: true }).span).toBeUndefined()
  expect(intervals([a, { start: b.start, end: null }])).toMatchObject({ span: undefined, total: 20000 })
  expect(intervals([]).total).toBeUndefined()
})

afterEach(() => vi.unstubAllGlobals())
const grant = { userId: 1, allow: ['board.read'], revision: 'r4', personal: true, hosts: ['r4-b'], teams: [] }
function install() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(
        url.includes('session-projects')
          ? { projects: [] }
          : url.includes('organized-sessions')
            ? {
                sessions: Array.from({ length: 6 }, (_, i) => ({
                  session_id: 's' + i,
                  board_row: String(i + 1),
                  daemon_id: 'r4-b',
                  status: 'idle',
                  totalTokens: 9000,
                })),
              }
            : { capabilities: { mode: 'on', enabled: true }, items: [] },
      ),
    ),
  )
}
it('bounds the first page, prioritizes expanded work, ignores unscoped totals and rejects wrong rows', async () => {
  install()
  const read = vi.fn(async (daemon_id: string, session_id: string, row: string) => ({
    ...m,
    daemon_id,
    session_id,
    row,
  }))
  const source = boardSource(
    async () => grant,
    () => 1,
    { personalTiming: read },
  )
  const first = rows(await source.read())
  expect(read).toHaveBeenCalledTimes(4)
  expect(first.find((r) => r.title === 's5')?.tokens).toBeUndefined()
  const second = rows(await source.read(key('personal', 'r4-b', 's5')))
  expect(second.find((r) => r.title === 's5')?.tokens).toBe(100n)
  read.mockResolvedValueOnce(m)
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
})
it('discards a late response when membership or identity changes during a read', async () => {
  install()
  let actor = 1
  const source = boardSource(
    async () => grant,
    () => actor,
    {
      personalTiming: async (daemon_id, session_id, row) => {
        actor = 2
        return { ...m, daemon_id, session_id, row }
      },
    },
  )
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
})

it('keeps identical sample counts across fresh sign-ins and drops the previous principal', async () => {
  install()
  let actor: number | undefined = 1
  const signIn = () =>
    boardSource(
      async () => (actor === 1 ? grant : null),
      () => actor,
      {
        personalTiming: async (daemon_id, session_id, row) => ({ ...m, daemon_id, session_id, row }),
      },
    )
  const first = signIn()
  const totals = async (source: ReturnType<typeof signIn>) =>
    rows(await source.read()).map((r) => [r.id, r.tokens, r.span, r.ms, r.wait])
  const expected = await totals(first)
  actor = undefined
  await expect(first.read()).rejects.toMatchObject({ status: 403 })
  actor = 2
  await expect(first.read()).rejects.toMatchObject({ status: 403 })
  actor = 1
  expect(await totals(signIn())).toEqual(expected)
})

it('counts three authorized tasks on two hosts once across shared sessions and two members', async () => {
  const teams = [{ id: 't', stats: true }]
  const g = { ...grant, personal: false, hosts: ['a', 'b'], allow: ['board.read', 'team.stats'], teams }
  const now = new Date()
  const updated_at = now.toISOString()
  const tasks = [1, 2, 3].map((n) => ({
    id: 'task' + n,
    team_id: 't',
    state: 'completed',
    updated_at,
    holder_user_ids: n === 3 ? [1, 2] : [n],
    session_ids: ['room'],
  }))
  const calls = tasks.map((t, i) => ({
    id: t.id + '-call',
    state: 'completed',
    updated_at,
    offer_id: i === 1 ? 'b' : 'a',
  }))
  const events = calls.map((c) => ({
    id: c.id + '-tool',
    team_session_id: 'room',
    call_id: c.id,
    kind: 'status',
    content: 'using_tool',
    created_at: updated_at,
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = new URL(url, 'http://localhost').pathname
      const task = path.split('/').slice(-3)[0]
      if (path.endsWith('/tasks'))
        return Response.json({ tasks: [...tasks, tasks[0], { ...tasks[0], team_id: 'private' }] })
      if (path.endsWith('/sessions'))
        return Response.json({
          sessions: [
            {
              id: 'room',
              team_id: 't',
              latest_event_seq: 5,
              agent_bindings: ['a', 'b'].map((daemon_id) => ({
                daemon_id,
                offer_id: daemon_id,
                provider: 'codex',
              })),
            },
          ],
        })
      if (path.endsWith('/execution'))
        return Response.json({ task_id: task, attempts: [], budget: { usage: { observed_tokens: '10' } } })
      if (path.endsWith('/calls')) return Response.json({ calls: [...calls, calls[0], { id: 'unrelated' }] })
      if (path.endsWith('/events'))
        return Response.json({
          events: [...events, events[0], { ...events[1], id: 'foreign', call_id: 'unrelated' }],
        })
      return Response.json({ members: [] })
    }),
  )
  const auth = vi.fn().mockResolvedValue(g)
  const source = boardSource(auth, () => 1, {
    timing: async (_, task) => [
      {
        call_id: task + '-call',
        team_session_id: 'room',
        accepted_at: new Date(+now - 2000).toISOString(),
        finished_at: updated_at,
      },
    ],
  })
  const list = rows(await source.read())
  expect(list).toHaveLength(3)
  expect(new Set(list.flatMap((r) => r.sites.map((s) => s.host)))).toEqual(new Set(['a', 'b']))
  const members = stats(list, 't', 1, now)
  expect(members.map((p) => p.person).sort()).toEqual([key('t', 1), key('t', 2), 'shared'].sort())
  for (const member of members)
    expect(member).toMatchObject({ tokens: 10n, done: 1, calls: 1, tools: 1, ms: 2000 })
  expect(stats(list, 'private', 1, now)).toEqual([])
  auth.mockResolvedValueOnce(g).mockResolvedValueOnce({ ...g, teams: [] })
  await expect(source.read()).rejects.toMatchObject({ status: 403 })
})

it('normalizes safe v1 numbers and exact decimal totals without conflating independent limits', () => {
  const current = {
    ...m,
    truncated: true,
    limits: { turns: false, tokens: true, tools: false, waits: false },
    tokens: { ...m.tokens, total: 0 },
  }
  expect(measurement(current)).toMatchObject({ tokens: 0n, span: 30000 })
  expect(
    measurement({
      ...current,
      tokens: { ...m.tokens, total: null },
      tokens_exact: { total: '9007199254740993' },
    }).tokens,
  ).toBe(9007199254740993n)
  expect(measurement({ ...current, tokens: { ...m.tokens, total: 9007199254740992 } }).tokens).toBeUndefined()
})

it('resolves both ends without a Workspace, keeps review counters separate and drops stale access', async () => {
  const point = (row: string) => ({ row, daemon_id: 'r4-b', session_id: 's' + row })
  const source = point('4'),
    target = point('6')
  const link = {
    source,
    target,
    userId: 1,
    revision: 'r4',
    request_id: 'one',
    mode: 'review',
    phase: 'accepted',
    review_scope: 'material_only',
    opinion: 'confirmed',
  } as const
  const files = { ...link, request_id: 'two', review_scope: 'files', file_status: 'stale' } as const
  const endpoints = [source, target].map((p) => ({ ...p, id: p.row, user_id: 1, status: 'idle' }))
  let missing = false
  const fetch = vi.fn(async (url: string) => {
    const session = endpoints.find((s) => url.includes('/' + s.session_id + '/'))
    if (session) return missing ? new Response(null, { status: 404 }) : Response.json(session)
    return Response.json(
      url.includes('session-projects')
        ? { projects: [] }
        : url.includes('organized-sessions')
          ? { sessions: [...endpoints, { ...source, session_id: 'app-review-demo-example', board_row: '8' }] }
          : { capabilities: { mode: 'on', enabled: true }, items: [] },
    )
  })
  vi.stubGlobal('fetch', fetch)
  const timing = vi.fn(async (daemon_id: string, session_id: string, row: string) => ({
    ...m,
    daemon_id,
    session_id,
    row,
    tokens: { ...m.tokens, total: row === '4' ? 100 : 7 },
  }))
  const board = boardSource(
    async () => grant,
    () => 1,
    {
      personalTiming: timing,
      links: async () => [
        link,
        files,
        link,
        { ...link, userId: 2, request_id: 'wrong' },
        { ...link, request_id: 'old', revision: 'r3' },
        { ...link, request_id: 'other', target: { ...target, row: '5' } },
        { ...link, request_id: 'mixed', workspace_id: 'x' },
        { ...link, request_id: 'gone', target: point('9') },
      ],
    },
  )
  const list = rows(await board.read())
  expect(list.find((r) => r.boardRow === '4')).toMatchObject({ tokens: 100n, links: [link, files] })
  expect(list.find((r) => r.boardRow === '6')?.tokens).toBe(7n)
  expect(timing).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/summary'))).toHaveLength(2)
  for (const partial of [true, false]) {
    const remote = boardSource(
      async () => grant,
      () => 1,
      {
        personalTiming: timing,
        links: async () => ({ links: [link, link, { ...link, request_id: 'old', revision: 'r3' }], partial }),
      },
    )
    const snapshot = await remote.read()
    expect(snapshot.gaps.includes('evidence')).toBe(partial)
    expect(rows(snapshot).find((r) => r.boardRow === '4')?.links).toEqual([link])
  }
  missing = true
  await expect(board.read()).rejects.toMatchObject({ status: 404 })
})

it('does not collapse an authorized personal Board on denied optional workspace listing', async () => {
  install()
  for (const status of [403, 404, 500]) {
    const list = vi.fn().mockRejectedValue({ status })
    const source = boardSource(
      async () => ({ ...grant, allow: ['board.read', 'workspace.read'] }),
      () => 1,
      {
        workspace: () => ({ list, inspect: vi.fn() }),
        personalTiming: async (daemon_id, session_id, row) => ({ ...m, daemon_id, session_id, row }),
      },
    )
    const snapshot = await source.read()
    expect(snapshot.gaps).toContain(status === 500 ? 'workspaceReadError' : 'evidence')
    expect(rows(snapshot).find((r) => r.boardRow === '1')?.tokens).toBe(100n)
  }
  const denied = boardSource(
    async () => ({ ...grant, allow: ['board.read', 'workspace.read'] }),
    () => 1,
    {
      workspace: () => ({ list: vi.fn().mockRejectedValue({ status: 401 }), inspect: vi.fn() }),
    },
  )
  await expect(denied.read()).rejects.toMatchObject({ status: 401 })
})

it('rejects conflicting intervals and never counts unfinished boundaries as completed duration', () => {
  const conflict = { ...a, end: b.end }
  const result = measurement({
    ...m,
    turns: [a, conflict, b],
    waits: [m.waits[0], { ...m.waits[0], end: b.end }],
  })
  expect(result.ms).toBe(20000)
  expect(result.span).toBeUndefined()
  expect(result.wait).toBeUndefined()
  expect(measurement({ ...m, turns: [{ ...a, state: 'unfinished' }] }).ms).toBeUndefined()
})
it('does not show a reliable time or native key for contradictory identities on replay', () => {
  const turn = { ...a, source_turn_id: 'first', native_event_id: 'key' }
  for (const change of [{ source_turn_id: 'other' }, { native_event_id: 'new' }, { event_id: '22' }]) {
    const result = measurement({ ...m, turns: [turn, { ...turn, ...change }, turn] })
    expect(result.ms).toBeUndefined()
    expect(result.turns[0]).toMatchObject({ state: 'unknown', event_id: '' })
    expect(result.turns[0].native_event_id).toBeUndefined()
  }
})

it('keeps only complete, non-conflicting turn deltas across replay and pagination', () => {
  const tokens = { input: 74, output: 85, cacheRead: 0, cacheCreate: 0, total: 159 }
  const turn = { ...a, source_turn_id: 'native', native_event_id: 'key', usage: { samples: 1, tokens } }
  const meter = { ...m, samples: 2, turns: [turn, structuredClone(turn)] }
  expect(measurement(meter).turns).toHaveLength(1)
  expect(measurement(meter).turns[0].usage?.tokens.total).toBe(159)
  for (const change of [
    { usage: undefined },
    { source_turn_id: undefined },
    { usage: { samples: 1, tokens: { ...tokens, total: 200 } } },
    { usage: { samples: 1, tokens: { ...tokens, input: 70, cacheRead: 4 } } },
  ]) {
    expect(
      measurement({ ...meter, turns: [turn, { ...turn, ...change }, turn] }).turns[0].usage,
    ).toBeUndefined()
  }
  expect(measurement({ ...meter, truncated: true }).turns[0].usage).toBeUndefined()
})

// Sanitized synthetic v1 input. No runtime, credentials or database needed.
const r51 = process.argv.includes('--r51')
const r5 = r51 || process.argv.includes('--r5')
const endpoint = (session_id, row) => ({
  daemon_id: r51 ? 'host-' + row : 'host',
  session_id,
  row,
  revision: 'rev-' + row,
})
const source = endpoint('writer', '4'),
  target = endpoint('reader', '6')
function session(point, role) {
  const key = point.row
  const raw = { input: 80, output: 20, cacheRead: 10, cacheCreate: 0, total: 100, reasoning: 5 }
  const tokens = { input: 70, output: 20, cacheRead: 10, cacheCreate: 0, total: 100 }
  const turns = [
    {
      turn_id: 'turn-' + key,
      start: '2026-01-01T00:00:01Z',
      end: '2026-01-01T00:00:04Z',
      state: 'completed',
    },
  ]
  const anchor = { event_id: String(100 + Number(key)), native_event_id: 'status-' + key }
  if (r5) Object.assign(turns[0], anchor, { source_turn_id: 'native-' + key })
  return {
    ...point,
    role,
    generation: 'runtime-' + key,
    turns,
    requests: [
      {
        request_id: r5 && role === 'main' ? null : 'request-' + key,
        ...(r5 ? { anchor } : {}),
        kind: role === 'main' ? 'task' : 'review',
        native_turn: 'native-' + key,
        turn_id: 'turn-' + key,
        provider: [{ id: 'attempt-' + key, status: 'ok', usage: raw }],
        native: [{ id: 'event-' + key, last: raw, cumulative: raw }],
        projection: [
          {
            logical_usage_id: 'fact-' + key,
            accounting_version: 'normalized-v1',
            quality: 'normalized',
            tokens,
          },
        ],
      },
    ],
    timing: {
      ...point,
      userId: 1,
      turns,
      waits: [],
      tokens,
      samples: 1,
      partial: true,
      truncated: false,
      tools: null,
    },
    board: {
      ...(r5 ? { turns } : {}),
      tokens,
      tools: null,
      finishedMs: 3000,
      spanMs: 3000,
      resolvedMs: null,
    },
  }
}
const sessions = [session(source, 'main'), session(target, 'review')]
if (r51) {
  const s = sessions[0]
  const tool = { runtime: 'runtime-4', invocation_id: 'self-test', actor: 'root' }
  s.tool_events = [
    { ...tool, id: 'start', event_id: '21', phase: 'start' },
    { ...tool, id: 'end', event_id: '22', phase: 'result', outcome: 'success' },
  ]
  for (const layer of [s.board, s.timing]) {
    layer.tools = 1
    layer.tool_refs = [{ event_id: '21', outcome: 'success' }]
    layer.tool_outcomes = { success: 1, failure: 0, unknown: 0 }
  }
}
console.log(
  JSON.stringify(
    {
      version: 1,
      source: r51 ? 'loopback' : 'synthetic',
      candidate: 'a'.repeat(40),
      window: { start: '2026-01-01T00:00:00Z', end: '2026-01-01T00:01:00Z' },
      userId: 1,
      grant: 'grant',
      sessions,
      ...(r51
        ? {
            runtime_bindings: [source, target].map((point) => ({
              ...point,
              kind: 'runtime',
              userId: 1,
              grant: 'grant',
              generation: 'runtime-' + point.row,
            })),
          }
        : {}),
      links: [
        {
          userId: 1,
          source,
          target,
          request_id: 'request-6',
          revision: 'grant',
          mode: 'review',
          phase: 'accepted',
          native_received: true,
          review_scope: 'files',
          file_status: 'current',
          opinion: 'confirmed',
        },
      ],
    },
    null,
    2,
  ),
)

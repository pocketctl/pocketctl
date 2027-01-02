import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { audit } from '../audit.mjs'
const sample = JSON.parse(
  execFileSync(process.execPath, [fileURLToPath(new URL('./example.mjs', import.meta.url))]),
)
const fresh = () => structuredClone(sample)
test('task, second turn, real retry, probe and independent review with replay', () => {
  const data = fresh(),
    s = data.sessions[0]
  for (const kind of ['retry', 'probe']) {
    const r = structuredClone(s.requests[0])
    for (const k of ['request_id', 'native_turn', 'turn_id']) r[k] = kind
    r.provider[0].id = kind
    r.native[0].id = kind
    r.projection[0].logical_usage_id = 'delta-' + kind
    r.native[0].cumulative.total = kind === 'retry' ? 200 : 300
    s.requests.push(r)
  }
  const r = s.requests[0]
  r.provider[0].status = 'error'
  r.native.push(structuredClone(r.native[0]))
  r.projection.push(structuredClone(r.projection[0]))
  s.timing.samples = 3
  s.timing.tokens = s.board.tokens = { input: 210, cacheRead: 30, output: 60, total: 300, cacheCreate: 0 }
  const out = audit(data)
  assert.equal(out.code, 0)
  assert.deepEqual(
    out.sessions.map((v) => [v.providerCalls, v.native.total, v.projection.total]),
    [
      [3, 300n, 300n],
      [1, 100n, 100n],
    ],
  )
  assert.equal(out.links[0].adopted, null)
})
test('conflicts, lost projection, mismatched totals and known zero', () => {
  const data = fresh(),
    s = data.sessions[0]
  s.board.tokens.total = 0
  assert.equal(audit(data).code, 1)
  s.board.tokens.total = 100
  s.requests[0].projection = []
  assert.equal(audit(data).code, 1)
  s.timing.samples = 0
  s.board.tokens = s.timing.tokens = null
  assert.equal(audit(data).code, 3)
})
test('revoked, wrong generation, crossed row, conflicting replay and unauthorized child records', () => {
  for (const change of [
    (d) => (d.revoked = true),
    (d) => (d.links[0].revision = 'old'),
    (d) => (d.links[0].target.row = '7'),
    (d) => (d.sessions[0].timing.userId = 2),
    (d) => (d.sessions[0].requests[0].native[0].generation = 'other'),
    (d) => (d.sessions[0].requests[0].provider[0].session_id = 'reader'),
    (d) => (d.sessions[0].requests[0].projection[0].attribution_revoked = true),
    (d) => d.sessions[0].requests[0].native.push({ id: 'event-4', last: null }),
    (d) => (d.sessions[0].tool_events = [{ id: 'tool', actor: 'root', userId: 2 }]),
  ]) {
    const data = fresh()
    change(data)
    assert.throws(() => audit(data))
  }
})
test('unknown and reset cursor, missing cache, cumulative input, and no fabricated turn mapping', () => {
  for (const change of [
    (r) => (r.native_turn = null),
    (r) => (r.native[0].cumulative = null),
    (r) => (r.native[0].last.cacheRead = null),
    (r) => (r.native[0].last.input = null),
    (r) => (r.native[0].last.output = null),
  ]) {
    const d = fresh()
    change(d.sessions[0].requests[0])
    assert.equal(audit(d).code, 3)
  }
  const d = fresh(),
    r = d.sessions[0].requests[0]
  r.native[0].cumulative.total = 2000
  r.native.push({ ...structuredClone(r.native[0]), id: 'other', last: null, cumulative: { total: 100 } })
  const out = audit(d)
  assert.ok(out.sessions[0].gaps.some((k) => k.includes('cursor')))
  assert.equal(out.sessions[0].native.total, null)
})
test('unsafe numbers rejected, decimal strings stay exact, reasoning not added', () => {
  const d = fresh(),
    s = d.sessions[0],
    r = s.requests[0]
  s.board.tokens.total = 9007199254740992
  assert.throws(() => audit(d))
  const total = '9007199254740993'
  const tokens = { input: total, total, output: 0, cacheRead: 0, cacheCreate: 0 }
  s.timing.tokens = s.board.tokens = r.projection[0].tokens = tokens
  r.provider[0].usage = r.native[0].last = { ...tokens, reasoning: 0 }
  r.native[0].cumulative = { total }
  assert.equal(audit(d).sessions[0].timing.total, 9007199254740993n)
  r.native[0].last.reasoning = 1
  assert.equal(audit(d).code, 1)
})
test('only root starts, late failure, parallel turns and overlapping waits', () => {
  const d = fresh(),
    s = d.sessions[0]
  const at = (n) => new Date(1000 * n).toISOString()
  s.turns = s.timing.turns = [
    { turn_id: 'a', start: at(0), end: at(20) },
    { turn_id: 'b', start: at(10), end: at(30) },
  ]
  s.waits = s.timing.waits = [
    { id: 'a', start: at(0), end: at(3) },
    { id: 'b', start: at(2), end: at(5) },
  ]
  const start = { runtime: 'r', id: 'a', phase: 'start', actor: 'root', invocation_id: 'one' }
  s.tool_events = [
    { ...start, id: 'b', phase: 'result', outcome: 'failure' },
    start,
    start,
    { ...start, id: 'c', actor: 'child' },
  ]
  s.timing.tools = 1
  s.timing.tool_outcomes = { success: 0, failure: 1, unknown: 0 }
  Object.assign(s.board, { tools: 1, resolvedMs: 5000, spanMs: 30000, finishedMs: 40000 })
  const out = audit(d)
  assert.equal(out.code, 0)
  assert.equal(out.sessions[0].activity.evidence.outcomes.failure, 1)
  s.board.resolvedMs = 0
  assert.equal(audit(d).code, 1)
})
test('no missing waiting interval may be reported as a known zero', () => {
  const d = fresh()
  d.sessions[0].board.resolvedMs = 0
  assert.equal(audit(d).code, 1)
})
test('nested authorization and wrong request cannot certify a review', () => {
  for (const change of [
    (d) => {
      d.links[0].target.userId = 99
    },
    (d) => {
      d.links[0].denied = true
    },
    (d) => {
      d.sessions[0].requests[0].native[0].request_id = 'other'
    },
    (d) => {
      d.sessions[0].requests[0].provider[0].child_agent_id = 'child'
    },
  ]) {
    const data = fresh()
    change(data)
    assert.throws(() => audit(data))
  }
})
test('compare displayed tool outcomes separately from invocation count', () => {
  const d = fresh(),
    s = d.sessions[0]
  s.tool_events = [
    { id: 'one', runtime: 'r', invocation_id: 'i', phase: 'start', actor: 'root' },
    { id: 'two', runtime: 'r', invocation_id: 'i', phase: 'result', actor: 'root', outcome: 'failure' },
  ]
  s.timing.tools = s.board.tools = 1
  s.timing.tool_outcomes = { success: 0, failure: 1, unknown: 0 }
  s.board.tool_outcomes = { success: 1, failure: 0, unknown: 0 }
  const result = audit(d)
  assert.equal(result.code, 1)
  const a = result.sessions[0].activity
  assert.equal(a.factsToTiming.tools, 0)
  assert.equal(a.timingToBoard.failure, -1)
  assert.equal(a.timingToBoard.resolvedMs, null)
})
function anchored() {
  const d = fresh()
  const s = d.sessions[0],
    r = s.requests[0]
  r.request_id = null
  r.anchor = { event_id: '9007199254740993', native_event_id: 'status:end' }
  const turn = { ...s.turns[0], ...r.anchor, source_turn_id: r.native_turn }
  s.turns = [turn, structuredClone(turn)]
  s.timing.turns = [structuredClone(turn)]
  s.board.turns = [structuredClone(turn)]
  return d
}
test('missing business ID preserves an independently located root turn, never the review ID', () => {
  const d = anchored()
  const result = audit(d)
  assert.equal(result.code, 3)
  const s = result.sessions[0]
  assert.equal(s.requests[0].request_id, null)
  assert.equal(s.requests[0].location, 'turn_verified')
  assert.equal(s.requests[0].anchor.event_id, '9007199254740993')
  assert.equal(s.activity.evidence.finishedMs, 3000)
  assert.deepEqual(s.gaps, ['turn-4.request_id_unknown'])
  assert.equal(result.links[0].request_id, 'request-6')
})
test('mismatched event row, key, native turn and wrong session cannot certify a turn', () => {
  for (const field of ['event_id', 'native_event_id', 'source_turn_id', 'turn_id']) {
    const d = anchored()
    d.sessions[0].timing.turns[0][field] = 'different'
    assert.equal(audit(d).code, 1)
  }
  const d = anchored()
  d.sessions[0].requests[0].anchor.session_id = 'reader'
  assert.throws(() => audit(d))
})
test('an absent anchor layer is a gap, not a match by timestamp', () => {
  const d = anchored()
  delete d.sessions[0].board.turns
  assert.equal(audit(d).sessions[0].requests[0].location, 'unverified')
})
test('self-test with mixed raw cumulative and normalized increments is counted once', () => {
  const d = anchored(),
    r = d.sessions[0].requests[0]
  d.source = 'loopback'
  r.kind = 'self_test'
  r.projection.unshift({ ...r.projection[0], mode: 'cumulative' })
  const s = audit(d).sessions[0]
  assert.equal(s.projection.total, 100n)
  assert.equal(s.requests[0].kind, 'self_test')
  assert.equal(s.cost, null)
})
test('self-test start rows must match root evidence, timing and Board even with equal counts', () => {
  const d = fresh(),
    s = d.sessions[0]
  const start = {
    id: 's',
    event_id: '61',
    runtime: 'codex',
    invocation_id: 'check',
    actor: 'root',
    phase: 'start',
  }
  s.tool_events = [
    start,
    start,
    { ...start, id: 'result', event_id: '62', phase: 'result', outcome: 'success' },
  ]
  s.timing.tools = s.board.tools = 1
  s.timing.tool_refs = [{ event_id: '61', outcome: 'success' }]
  s.board.tool_refs = structuredClone(s.timing.tool_refs)
  assert.equal(audit(d).code, 0)
  s.board.tool_refs[0].event_id = '62'
  assert.equal(audit(d).code, 1)
  s.timing.tool_refs[0].event_id = '62'
  assert.equal(audit(d).code, 1)
  s.timing.tool_refs[0].session_id = 'reader'
  assert.throws(() => audit(d))
})
test('R5.1 reconciles two runtime generations and a tool row, never bills loopback tokens', () => {
  const d = JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(new URL('./example.mjs', import.meta.url)), '--r51']),
  )
  const report = audit(d)
  assert.equal(report.code, 3)
  const [main, review] = report.sessions
  assert.notEqual(main.daemon_id, review.daemon_id)
  assert.notEqual(main.generation, review.generation)
  assert.equal(main.runtimeVerified, true)
  assert.equal(review.runtimeVerified, true)
  assert.equal(main.activity.api.tool_refs[0].event_id, '21')
  assert.equal(main.requests[0].location, 'turn_verified')
  assert.equal(review.requests[0].location, 'turn_verified')
  assert.deepEqual(main.gaps, ['turn-4.request_id_unknown'])
  assert.equal(main.metering, 'simulated')
  assert.equal(main.actualModelTokens, null)
  const [a, b] = d.runtime_bindings
  for (const patch of [
    { generation: b.generation },
    { daemon_id: b.daemon_id },
    { grant: 'old' },
    { denied: true },
    { kind: 'connection' },
  ]) {
    assert.throws(() => audit({ ...d, runtime_bindings: [{ ...a, ...patch }, b] }))
  }
  const missing = audit({ ...d, runtime_bindings: [a] })
  assert.equal(missing.sessions[1].runtimeVerified, false)
  assert.ok(missing.sessions[1].gaps.includes('runtime_binding_missing'))
})
test('runtime reconciliation needs actual tool rows, and source mode is explicit', () => {
  const d = fresh()
  d.runtime_bindings = []
  d.source = 'managed'
  d.sessions[0].timing.tools = 1
  const main = audit(d).sessions[0]
  assert.ok(main.gaps.includes('tool_start_rows_missing'))
  assert.equal(main.actualModelTokens, null)
  assert.equal(main.metering, 'unknown')
  // Offline parser test only. No provider call or live receipt.
  d.source = 'glm'
  const provider = audit(d).sessions[0]
  assert.equal(provider.metering, 'provider_reported')
  assert.equal(provider.actualModelTokens, 100n)
})

function glmFixture() {
  // Local parser fixture only. No provider, secrets or external traffic.
  const d = JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(new URL('./example.mjs', import.meta.url)), '--r51']),
  )
  d.source = 'glm'
  d.sessions[0].requests[0].request_id = 'main'
  return d
}
test('GLM repeated turn exports count once, distinct attempts stay inside the same turn', () => {
  const d = glmFixture()
  const s = d.sessions[0],
    r = s.requests[0]
  const half = { input: 40, cacheRead: 5, cacheCreate: 0, output: 10, reasoning: 2, total: 50 }
  r.provider = [
    { id: 'a', status: 'error', usage: half },
    { id: 'b', status: 'ok', usage: half },
  ]
  r.native[0].last.reasoning = 4
  r.provider.push(structuredClone(r.provider[1]))
  s.requests.push(structuredClone(r))
  const out = audit(d)
  assert.equal(out.code, 0)
  const [main, review] = out.sessions
  assert.equal(main.requests.length, 1)
  assert.equal(main.providerCalls, 2)
  assert.equal(main.provider.cacheRead, 10n)
  assert.equal(main.actualModelTokens, 100n)
  assert.equal(main.cost, null)
  assert.equal(main.activity.evidence.tools, 1)
  assert.equal(review.providerCalls, 1)
  assert.equal(review.actualModelTokens, 100n)
  s.requests[1].provider[0].usage.input = 39
  assert.throws(() => audit(d))
})
test('different request aliases cannot count the same turn or anchor twice', () => {
  for (const same of ['turn_id', 'native_turn', 'event_id', 'native_event_id']) {
    const d = glmFixture()
    const s = d.sessions[0],
      r = s.requests[0]
    const copy = structuredClone(r)
    copy.request_id = 'alias'
    copy.turn_id = 'different'
    copy.native_turn = 'other'
    copy.anchor = { event_id: '999', native_event_id: 'new' }
    if (same in copy.anchor) copy.anchor[same] = r.anchor[same]
    else copy[same] = r[same]
    copy.provider[0].id = 'new'
    copy.native[0].id = 'other'
    copy.projection[0].logical_usage_id = 'other'
    s.requests.push(copy)
    assert.throws(() => audit(d))
  }
})
test('GLM missing independent identity, cache or attempt evidence leaves an explicit gap', () => {
  for (const change of [
    (d) => delete d.runtime_bindings,
    (d) => delete d.sessions[0].requests[0].anchor,
    (d) => delete d.sessions[0].requests[0].provider[0].usage.cacheRead,
  ]) {
    const d = glmFixture()
    change(d)
    assert.equal(audit(d).code, 3)
  }
  const d = glmFixture()
  const main = d.sessions[0]
  main.requests.push({ kind: 'retry', request_id: 'retry', turn_id: 'next', native_turn: 'next' })
  const result = audit(d).sessions[0]
  assert.equal(result.providerCalls, 1)
  assert.equal(result.actualModelTokens, null)
  assert.equal(result.provider.total, 100n)
})

test('R5.3 compares independent visible turn components without substituting the session totals', () => {
  const d = glmFixture()
  d.turn_usage = true
  for (const s of d.sessions) {
    for (const layer of [s.timing, s.board]) {
      layer.turns[0].usage = { samples: 1, tokens: structuredClone(s.requests[0].projection[0].tokens) }
    }
  }
  const report = audit(d)
  assert.equal(report.code, 0)
  assert.equal(report.sessions[0].requests[0].turnUsage.board.total, 100n)
  const s = d.sessions[0]
  const row = s.board.turns[0]
  row.usage.tokens.input = 71
  row.usage.tokens.cacheRead = 9
  assert.equal(audit(d).code, 1)
  delete row.usage
  const missing = audit(d)
  assert.equal(missing.code, 3)
  assert.equal(missing.sessions[0].requests[0].turnUsage.board, null)
  assert.equal(missing.sessions[0].board.total, 100n)
  row.usage = structuredClone(s.timing.turns[0].usage)
  row.usage.samples = 2
  assert.equal(audit(d).code, 1)
  row.usage.samples = 1
  row.event_id = '91'
  assert.equal(audit(d).sessions[0].requests[0].turnUsage.board, null)
})
test('rejects foreign turn usage and distinguishes equal totals with swapped components', () => {
  const d = glmFixture()
  d.turn_usage = true
  for (const s of d.sessions) {
    const tokens = { input: 70, output: 20, cacheRead: 10, cacheCreate: 0, total: 100 }
    s.timing.turns[0].usage = { samples: 1, tokens }
    s.board.turns[0].usage = { samples: 1, tokens: structuredClone(tokens) }
  }
  const [main, review] = d.sessions
  const row = main.board.turns[0]
  row.usage.session_id = review.session_id
  assert.throws(() => audit(d))
  row.usage.session_id = main.session_id
  main.board.turns.push(structuredClone(row))
  assert.equal(audit(d).code, 0)
  main.board.turns[1].usage.tokens = { ...row.usage.tokens, input: 71, cacheRead: 9 }
  const report = audit(d)
  assert.equal(report.code, 1)
  assert.equal(report.sessions[0].requests[0].turnUsage.board, null)
})

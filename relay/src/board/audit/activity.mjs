// Independent interval sweep: no duration or total is taken from Board.
import { isDeepStrictEqual } from 'node:util'
function distinct(rows, key) {
  const map = new Map()
  for (const row of rows || []) {
    const identity = row[key]
    if (
      typeof identity !== 'string' ||
      !identity ||
      (map.has(identity) && !isDeepStrictEqual(map.get(identity), row))
    )
      throw Error('conflicting evidence')
    map.set(identity, row)
  }
  return [...map.values()]
}
function numeric(value) {
  if (value == null) return null
  if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid activity')
  return value
}
function intervals(rows, key) {
  const points = []
  let ms = null,
    complete = true
  for (const r of distinct(rows, key)) {
    const start = Date.parse(r.start),
      end = Date.parse(r.end)
    if (
      !(end >= start) ||
      (key === 'turn_id' &&
        r.state != null &&
        !['completed', 'failed', 'interrupted', 'abandoned'].includes(r.state))
    ) {
      complete = false
      continue
    }
    points.push([start, 1], [end, -1])
    ms = (ms ?? 0) + end - start
  }
  if (!points.length) return { ms: null, span: null, union: null }
  points.sort((a, b) => a[0] - b[0])
  let previous = points[0][0],
    depth = 0,
    union = 0
  for (const [time, change] of points) {
    if (depth) union += time - previous
    depth += change
    previous = time
  }
  return { ms, span: complete ? previous - points[0][0] : null, union }
}
function relayRow(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n)
    throw Error('invalid Relay row')
  return value
}
function toolRefs(rows) {
  if (rows == null) return null
  if (!Array.isArray(rows) || rows.length > 8 || distinct(rows, 'event_id').length !== rows.length)
    throw Error('invalid tool window')
  return rows.map(({ event_id, outcome }) => {
    if (!['success', 'failure', 'unknown'].includes(outcome)) throw Error('invalid outcome')
    return { event_id: relayRow(event_id), outcome }
  })
}
function tools(events) {
  const rows = new Map(),
    refs = new Map()
  const starts = new Map(),
    results = new Map()
  for (const e of distinct(events, 'id')) {
    if (e.actor !== 'root' || !e.runtime || !e.invocation_id) continue
    const key = JSON.stringify([e.runtime, e.invocation_id])
    if (e.phase === 'start') {
      starts.set(key, (starts.get(key) ?? 0) + 1)
      if (e.event_id != null) rows.set(key, relayRow(e.event_id))
    }
    if (e.phase === 'result') {
      if (!results.has(key)) results.set(key, new Set())
      results.get(key).add(e.outcome)
    }
  }
  let calls = 0
  const outcomes = { success: 0, failure: 0, unknown: 0 }
  for (const [key, count] of starts) {
    if (count !== 1) continue
    calls++
    const result = results.get(key)
    const value = result?.size === 1 ? [...result][0] : null
    const outcome = value === 'success' || value === 'failure' ? value : 'unknown'
    outcomes[outcome]++
    if (rows.has(key)) {
      const row = rows.get(key)
      if (refs.has(row)) throw Error('ambiguous start row')
      refs.set(row, outcome)
    }
  }
  return { tools: calls || null, outcomes: calls ? outcomes : null, refs }
}
export function activity(s, fail, notes, gap) {
  const timing = s.timing || {},
    board = s.board || {}
  const summary = (data) => {
    const times = intervals(data.turns, 'turn_id')
    return {
      finishedMs: times.ms,
      spanMs: (data.limits?.turns ?? data.truncated) ? null : times.span,
      resolvedMs: intervals(data.waits, 'id').union,
    }
  }
  const { refs, ...counts } = tools(s.tool_events)
  const evidence = { ...summary(s), ...counts }
  const api = { ...summary(timing), tools: numeric(timing.tools) }
  const displayed = {},
    factsToTiming = {},
    timingToBoard = {}
  function compare(a, b, key) {
    if (a == null || b == null) {
      notes.add(key + '_unknown')
      return null
    }
    if (a !== b) fail(key)
    return b - a
  }
  function reconcile(k, raw, measured, visible) {
    if (measured == null && visible != null) fail('unsupported_board.' + k)
    factsToTiming[k] = compare(raw, measured, 'facts_timing.' + k)
    timingToBoard[k] = compare(measured, visible, 'timing_board.' + k)
  }
  for (const k of Object.keys(api)) {
    displayed[k] = numeric(board[k])
    reconcile(k, evidence[k], api[k], displayed[k])
  }
  api.outcomes = {}
  displayed.outcomes = {}
  for (const k of ['failure', 'success', 'unknown']) {
    api.outcomes[k] = numeric(timing.tool_outcomes?.[k])
    displayed.outcomes[k] = numeric(board.tool_outcomes?.[k])
    reconcile(k, evidence.outcomes?.[k], api.outcomes[k], displayed.outcomes[k])
  }
  api.tool_refs = toolRefs(timing.tool_refs)
  displayed.tool_refs = toolRefs(board.tool_refs)
  if (api.tool_refs || displayed.tool_refs) {
    if (!api.tool_refs || api.tools === null) fail('unsupported_tool_refs')
    else if (api.tool_refs.length !== Math.min(8, api.tools)) gap('tool_refs_incomplete')
    if (!displayed.tool_refs) gap('board_tool_refs_missing')
    else if (!isDeepStrictEqual(api.tool_refs, displayed.tool_refs)) fail('timing_board.tool_refs')
    for (const row of api.tool_refs ?? []) {
      if (!refs.has(row.event_id)) {
        if (refs.size === evidence.tools) fail('wrong_tool_start')
        else gap('tool_start_missing')
      } else if (refs.get(row.event_id) !== row.outcome) fail('wrong_tool_outcome')
    }
  }
  return { activity: { evidence, api, displayed, factsToTiming, timingToBoard }, cost: null }
}

// Offline v1 comparison. Never import the product meter or log untrusted input on errors.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { activity } from './audit/activity.mjs'

function requireValid(value) {
  if (!value) throw Error('invalid or unauthorized export')
}
function id(value) {
  requireValid(typeof value === 'string' && /^[a-zA-Z0-9_.:@+-]{1,256}$/.test(value))
  return value
}
const dimensions = ['total', 'input', 'output', 'cacheRead', 'cacheCreate']
export function integer(value) {
  if (value == null) return null
  requireValid(
    typeof value === 'number'
      ? Number.isSafeInteger(value) && value >= 0
      : typeof value === 'string' && /^(0|[1-9]\d{0,39})$/.test(value),
  )
  return BigInt(value)
}
function counts(usage, inclusive, issue) {
  const keys = inclusive ? [...dimensions, 'reasoning'] : dimensions
  const data = Object.fromEntries(keys.map((k) => [k, integer(usage?.[k])]))
  const { input, output, total, cacheRead, cacheCreate, reasoning } = data
  if (inclusive) {
    if (reasoning != null && output != null && reasoning > output) issue('reasoning_exceeds_output')
    if (input != null && (cacheRead ?? 0n) + (cacheCreate ?? 0n) > input) issue('cache_exceeds_input')
    if (input != null && output != null && total != null && input + output !== total)
      issue('inclusive_total_conflict')
  } else if (total != null) {
    const parts = [input, output, cacheRead, cacheCreate]
    const known = parts.reduce((n, x) => n + (x ?? 0n), 0n)
    if (known > total || (!parts.includes(null) && known !== total)) issue('exclusive_total_conflict')
  }
  return data
}
function aggregate(list, inclusive = false) {
  return Object.fromEntries(
    (inclusive ? [...dimensions, 'reasoning'] : dimensions).map((k) => [
      k,
      !list.length || list.some((row) => row[k] == null) ? null : list.reduce((n, row) => n + row[k], 0n),
    ]),
  )
}
function exclusive(t) {
  const { input, cacheRead, cacheCreate } = t
  return {
    ...t,
    input: [input, cacheRead, cacheCreate].includes(null) ? null : input - cacheRead - cacheCreate,
  }
}
function observed(layer, issue) {
  const t = { ...layer?.tokens }
  for (const k of dimensions)
    if (layer?.tokens_exact?.[k] != null) {
      requireValid(t[k] == null)
      t[k] = layer.tokens_exact[k]
    }
  return counts(t, false, issue)
}
function endpoint(s) {
  requireValid(
    typeof s.row === 'string' && /^[1-9]\d{0,18}$/.test(s.row) && BigInt(s.row) <= 9223372036854775807n,
  )
  return { daemon_id: id(s.daemon_id), session_id: id(s.session_id), row: s.row, revision: id(s.revision) }
}
function unique(items, key) {
  const seen = new Map()
  for (const item of items ?? []) {
    const name = key(item)
    if (seen.has(name)) requireValid(isDeepStrictEqual(seen.get(name), item))
    else seen.set(name, item)
  }
  return [...seen.values()]
}
// One envelope per root turn. Multiple provider attempts belong inside it.
// Matching just one identity with a different envelope is ambiguous, even
// if an exporter has assigned new attempt IDs after reconnecting.
function turnsOnce(records) {
  const seen = new Map()
  const result = []
  for (const r of records) {
    const keys = [
      r.request_id,
      r.turn_id,
      r.native_turn,
      r.anchor?.event_id,
      r.anchor?.native_event_id,
    ].flatMap((value, index) => (value == null ? [] : [index + ':' + id(value)]))
    if (!keys.length) keys.push('session-only')
    const duplicate = keys.find((key) => seen.has(key))
    if (duplicate) requireValid(isDeepStrictEqual(seen.get(duplicate), r))
    else {
      for (const key of keys) seen.set(key, r)
      result.push(r)
    }
  }
  return result
}
export function audit(input) {
  const { version, candidate, window, userId, grant, sessions, links, source = 'unspecified' } = input
  requireValid(
    version === 1 &&
      typeof candidate === 'string' &&
      /^[a-f0-9]{40}$/.test(candidate) &&
      Number.isSafeInteger(userId) &&
      userId > 0,
  )
  requireValid(
    ['unspecified', 'synthetic', 'history', 'glm', 'loopback', 'managed'].includes(source) &&
      Date.parse(window.start) < Date.parse(window.end),
  )
  id(grant)
  function scope(record, s) {
    requireValid(record && !record.revoked && !record.attribution_revoked && !record.denied)
    for (const [k, v] of Object.entries({
      userId,
      owner_user_id: userId,
      grant,
      session_id: s.session_id,
      source_session: s.session_id,
      row: s.row,
      daemon_id: s.daemon_id,
      generation: s.generation,
      revision: s.revision,
    })) {
      if (k in record) requireValid(record[k] === v)
    }
  }
  requireValid(
    Array.isArray(sessions) &&
      sessions.length >= 1 &&
      Array.isArray(links) &&
      !input.revoked &&
      !input.denied &&
      !input.attribution_revoked,
  )
  const users = new Map(),
    requests = new Map(),
    bySession = new Map(),
    providerIds = new Set(),
    rows = new Set()
  for (const s of sessions) {
    const point = endpoint(s)
    requireValid(
      ['main', 'review'].includes(s.role) &&
        !s.revoked &&
        !s.team_id &&
        !s.child_agent_id &&
        !s.is_subagent &&
        s.daemon_id !== 'app-review-demo-host' &&
        !s.session_id.startsWith('app-review-demo-') &&
        !users.has(s.session_id) &&
        !rows.has(s.row),
    )
    rows.add(s.row)
    users.set(s.session_id, s)
    id(s.generation)
    requireValid(Array.isArray(s.requests))
    for (const record of [s, s.timing, s.board, ...s.requests]) {
      if (!record) continue
      scope(record, s)
      for (const k of ['daemon_id', 'session_id', 'row', 'revision', 'generation'])
        if (k in record) requireValid(record[k] === s[k])
    }
    for (const layer of [s, s.timing, s.board]) {
      for (const event of [
        ...(layer?.turns ?? []),
        ...(layer?.waits ?? []),
        ...(layer?.tool_events ?? []),
        ...(layer?.tool_refs ?? []),
      ]) {
        scope(event, s)
        if (event.usage != null) scope(event.usage, s)
      }
    }
    if (s.timing)
      requireValid(
        s.timing.userId === userId &&
          ['daemon_id', 'session_id', 'row'].every((k) => s.timing[k] === point[k]),
      )
    const distinct = turnsOnce(s.requests)
    bySession.set(s, distinct)
    for (const r of distinct) {
      requireValid(['task', 'self_test', 'probe', 'review', 'retry'].includes(r.kind))
      if (r.anchor) {
        scope(r.anchor, s)
        requireValid(
          typeof r.anchor.event_id === 'string' &&
            /^[1-9]\d{0,18}$/.test(r.anchor.event_id) &&
            BigInt(r.anchor.event_id) <= 9223372036854775807n,
        )
        id(r.anchor.native_event_id)
      }
      for (const event of [...(r.provider ?? []), ...(r.native ?? [])]) {
        requireValid(!event.child_agent_id && !event.is_subagent && !event.parent_session_id)
      }
      for (const event of [...(r.provider ?? []), ...(r.native ?? []), ...(r.projection ?? [])]) {
        scope(event, s)
        for (const field of ['turn_id', 'native_turn', 'request_id'])
          if (event[field] != null) requireValid(event[field] === r[field])
      }
      if (r.request_id != null) {
        id(r.request_id)
        requireValid(!requests.has(r.request_id))
        requests.set(r.request_id, { s, r })
      }
    }
  }
  // Optional independent, redacted runtime observations. A socket generation
  // or the link's policy revision cannot establish an agent runtime.
  const bound = new Set()
  if (input.runtime_bindings !== undefined) {
    requireValid(Array.isArray(input.runtime_bindings))
    for (const b of input.runtime_bindings) {
      const s = users.get(b.session_id)
      requireValid(
        s &&
          b.kind === 'runtime' &&
          b.userId === userId &&
          b.grant === grant &&
          b.generation === s.generation &&
          isDeepStrictEqual(endpoint(b), endpoint(s)),
      )
      scope(b, s)
      bound.add(s.row)
    }
  }
  const verified = unique(links, (l) => id(l.request_id)).map((l) => {
    const from = users.get(l.source.session_id),
      to = users.get(l.target.session_id)
    scope(l.source, from)
    scope(l.target, to)
    requireValid(
      !l.denied &&
        !l.attribution_revoked &&
        !l.revoked &&
        !l.source.revoked &&
        !l.target.revoked &&
        l.userId === userId &&
        l.revision === grant &&
        from?.role === 'main' &&
        to?.role === 'review' &&
        isDeepStrictEqual(endpoint(from), endpoint(l.source)) &&
        isDeepStrictEqual(endpoint(to), endpoint(l.target)) &&
        l.mode === 'review' &&
        l.phase === 'accepted' &&
        requests.get(l.request_id)?.s === to &&
        requests.get(l.request_id).r.kind === 'review',
    )
    requireValid(
      ['files', 'material_only', undefined].includes(l.review_scope) &&
        ['current', 'unknown', 'stale', undefined].includes(l.file_status),
    )
    return {
      request_id: l.request_id,
      source: from.row,
      target: to.row,
      scope: l.review_scope ?? 'unknown',
      version: l.file_status ?? 'unknown',
      received: typeof l.native_received === 'boolean' ? l.native_received : null,
      read: l.opinion === 'confirmed' ? true : l.opinion === 'human_review' ? false : null,
      adopted: null,
    }
  })
  const report = sessions.map((s) => {
    const issues = new Set(),
      gaps = new Set(),
      notes = new Set(),
      all = { provider: [], native: [], projection: [] }
    const fail = (code) => issues.add(code),
      gap = (code) => gaps.add(code)
    const delta = (a, b, label) => {
      const diff = {}
      for (const k of Object.keys(b)) {
        const d = a[k] == null || b[k] == null ? null : b[k] - a[k]
        diff[k] = d
        if (d !== null && d !== 0n) fail(label + '.' + k)
        if (d === null) notes.add(label + '.' + k + '_unknown')
      }
      return diff
    }
    if (s.role === 'review' && !verified.some((l) => l.target === s.row)) gap('no_verified_link')
    if (!s.requests.length) gap('no_requests')
    if ((source === 'glm' || input.runtime_bindings !== undefined) && !bound.has(s.row))
      gap('runtime_binding_missing')
    const seenNative = new Set(),
      seenProjection = new Set()
    let previous = null
    const details = bySession.get(s).map((r) => {
      const prefix = (r.request_id ?? r.turn_id ?? 'unmapped') + '.'
      if (!r.request_id) gap(prefix + 'request_id_unknown')
      if (!r.turn_id || !r.native_turn) gap(prefix + 'turn_mapping_unknown')
      const anchor = r.anchor
        ? { event_id: r.anchor.event_id, native_event_id: r.anchor.native_event_id }
        : null
      let location = 'unverified'
      const evidence = {}
      let checkTurn = input.turn_usage === true
      if (anchor && r.turn_id && r.native_turn) {
        const identity = { ...anchor, turn_id: r.turn_id, source_turn_id: r.native_turn }
        let complete = true
        for (const [layer, rows] of [
          ['facts', s.turns],
          ['timing', s.timing?.turns],
          ['board', s.board?.turns],
        ]) {
          const hits = (rows ?? []).filter(
            (t) =>
              t.turn_id === r.turn_id ||
              t.event_id === anchor.event_id ||
              t.native_event_id === anchor.native_event_id ||
              t.source_turn_id === r.native_turn,
          )
          if (!hits.length) {
            complete = false
            gap(prefix + layer + '_turn_missing')
          }
          if (layer !== 'facts' && hits.some((t) => t.usage !== undefined)) {
            checkTurn = true
            if (hits.every((t) => isDeepStrictEqual(t.usage, hits[0].usage))) evidence[layer] = hits[0].usage
            else fail(prefix + layer + '_conflicting_usage')
          }
          for (const t of hits) {
            for (const [key, value] of Object.entries(identity)) {
              if (t[key] === value) continue
              complete = false
              if (t[key] == null) gap(prefix + layer + '_missing_' + key)
              else fail(prefix + layer + '_wrong_' + key)
            }
          }
        }
        if (complete) location = 'turn_verified'
      } else if (['managed', 'loopback', 'glm'].includes(source)) gap(prefix + 'turn_anchor_missing')
      if (r.kind === 'review' && !verified.some((l) => l.request_id === r.request_id && l.received))
        gap(prefix + 'review_receipt_missing')
      const provider = unique(r.provider, (p) => id(p.id)).map((p) => {
        requireValid(['ok', 'error'].includes(p.status) && !providerIds.has(p.id))
        providerIds.add(p.id)
        const value = counts(p.usage, true, fail)
        if (value.total === null) gap(prefix + 'provider_usage_missing')
        if (source === 'glm' && [value.input, value.output, value.cacheRead].includes(null))
          gap(prefix + 'provider_components_unknown')
        all.provider.push(value)
        return { id: p.id, status: p.status, usage: value }
      })
      const native = unique(r.native, (n) => id(n.id)).map((n) => {
        requireValid(!seenNative.has(n.id))
        seenNative.add(n.id)
        const last = counts(n.last, true, fail),
          end = integer(n.cumulative?.total)
        if ([last.input, last.output, last.cacheRead].includes(null))
          gap(prefix + 'native_components_unknown')
        if (last.reasoning === null) notes.add(prefix + 'reasoning_unknown')
        if (end === null || last.total === null) gap(prefix + 'cursor_or_last_missing')
        else if (end < last.total) fail(prefix + 'invalid_cursor')
        else if (previous !== null && end < previous) gap(prefix + 'cursor_reset_or_out_of_order')
        previous = end
        all.native.push(last)
        return { id: n.id, last, end }
      })
      const projection = []
      const increments = (r.projection ?? []).filter((p) => {
        if (p.mode !== 'cumulative') return true
        notes.add(prefix + 'cumulative_excluded')
        return false
      })
      for (const p of unique(increments, (p) => id(p.logical_usage_id))) {
        requireValid(!seenProjection.has(p.logical_usage_id))
        seenProjection.add(p.logical_usage_id)
        if (
          p.accounting_version !== 'normalized-v1' ||
          p.quality !== 'normalized' ||
          p.child_agent_id != null ||
          p.parent_session_id != null ||
          p.attribution_revoked
        ) {
          gap(prefix + 'ineligible_projection')
          continue
        }
        const value = counts(p.tokens, false, fail)
        if (!value.total) {
          gap(prefix + 'missing_positive_delta')
          continue
        }
        all.projection.push(value)
        projection.push({
          logical_usage_id: p.logical_usage_id,
          accounting_version: p.accounting_version,
          quality: p.quality,
          tokens: value,
        })
      }
      if (!provider.length || !native.length || !projection.length) gap(prefix + 'missing_layer')
      const p = aggregate(
          provider.map((x) => x.usage),
          true,
        ),
        n = aggregate(
          native.map((x) => x.last),
          true,
        ),
        q = aggregate(projection.map((x) => x.tokens))
      let turnUsage
      if (checkTurn) {
        // Require an independent observation on each side. Session totals
        // and a matching timestamp cannot stand in for a visible turn.
        const readTurn = (layer) => {
          const row = evidence[layer]
          if (location !== 'turn_verified' || !row) {
            gap(prefix + layer + '_turn_usage_missing')
            return null
          }
          const tokens = observed(row, fail)
          if (row.samples == null || Object.values(tokens).includes(null))
            gap(prefix + layer + '_turn_incomplete')
          if (row.samples != null && row.samples !== projection.length) fail(prefix + layer + '_turn_samples')
          if (!projection.length && tokens.total !== null) fail(prefix + layer + '_turn_without_increment')
          return tokens
        }
        const timing = readTurn('timing'),
          board = readTurn('board')
        if (timing) delta(q, timing, prefix + 'turn_projection_timing')
        if (board) delta(q, board, prefix + 'turn_projection_board')
        if (timing && board) delta(timing, board, prefix + 'turn_timing_board')
        turnUsage = { timing, board }
      }
      if (!r.native_turn || !r.turn_id) notes.add(prefix + 'session_only')
      if (n.cacheCreate === null && q.cacheCreate === 0n) notes.add('cache_write_zero_not_proven_by_native')
      return {
        request_id: r.request_id ?? null,
        kind: r.kind,
        location,
        ...(checkTurn ? { turnUsage } : {}),
        anchor,
        native_turn: r.native_turn == null ? null : id(r.native_turn),
        turn_id: r.turn_id == null ? null : id(r.turn_id),
        provider,
        native,
        projection,
        providerToNative: delta(p, n, prefix + 'provider_native'),
        nativeToProjection: delta(exclusive(n), q, prefix + 'native_projection'),
      }
    })
    const timing = observed(s.timing, fail),
      board = observed(s.board, fail)
    const projection = aggregate(all.projection)
    if (!s.timing || !s.board || timing.total === null || board.total === null) gap('missing_product_usage')
    if (s.timing?.truncated) gap('truncated_window')
    if (s.timing?.samples != null && s.timing.samples !== all.projection.length) fail('sample_count')
    if (!all.projection.length && timing.total !== null) fail('timing_without_projection')
    for (const k of dimensions) {
      if (timing[k] == null && board[k] != null) fail('board_without_timing.' + k)
      if (timing[k] != null && board[k] == null) gap('missing_board_component.' + k)
    }
    const projectionToTiming = delta(projection, timing, 'projection_timing'),
      timingToBoard = delta(timing, board, 'timing_board')
    if (input.runtime_bindings !== undefined && s.timing?.tools > 0 && !s.timing.tool_refs?.length)
      gap('tool_start_rows_missing')
    const measures = activity(s, fail, notes, gap)
    return {
      ...endpoint(s),
      role: s.role,
      generation: s.generation,
      runtimeVerified: input.runtime_bindings === undefined ? null : bound.has(s.row),
      metering: ['loopback', 'synthetic'].includes(source)
        ? 'simulated'
        : source === 'glm'
          ? 'provider_reported'
          : 'unknown',
      actualModelTokens:
        source === 'glm' && details.every((r) => r.provider.length)
          ? aggregate(all.provider, true).total
          : null,
      requests: details,
      providerCalls: all.provider.length || null,
      provider: aggregate(all.provider, true),
      native: aggregate(all.native, true),
      projection,
      timing,
      board,
      projectionToTiming,
      timingToBoard,
      reason: s.timing?.usage_reason == null ? null : id(s.timing.usage_reason),
      partial: typeof s.timing?.partial === 'boolean' ? s.timing.partial : null,
      ...measures,
      issues: [...issues],
      gaps: [...gaps],
      notes: [...notes],
      conclusion: issues.size ? 'mismatch' : gaps.size ? 'incomplete' : 'known_values_match',
    }
  })
  const code = report.some((s) => s.issues.length) ? 1 : report.some((s) => s.gaps.length) ? 3 : 0
  return {
    version,
    source,
    candidate,
    userId,
    grant,
    window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() },
    sessions: report,
    links: verified,
    code,
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = audit(JSON.parse(readFileSync(process.argv[2], 'utf8')))
    console.log(JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2))
    process.exitCode = result.code
  } catch {
    console.error('Invalid, conflicting or unauthorized v1 export. No detail emitted.')
    process.exitCode = 2
  }
}

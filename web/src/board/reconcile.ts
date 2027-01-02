import type { Row } from './model'
import { measurement, tokenValue } from './meter'

type Value = string | number | null
export interface Comparison {
  source: string
  key: string
  expected: Value
  actual: Value
  coverage: 'observed' | 'partial' | 'unknown'
  reason: 'match' | 'different' | 'not_observed' | 'no_reference'
}

// Caller supplies independent expectations, never the previous UI cache. No chat,
// paths, credentials or tool output are serialized. Use only with redacted inputs.
export function reconcile(row: Row, expected: Record<string, Value>): Comparison[] {
  if (row.team || row.task) throw Error('personal row required')
  const result: Comparison[] = []
  function add(source: string, key: string, value?: Value, partial = false) {
    const actual = value ?? null
    const target = expected[key] ?? null
    result.push({
      source,
      key,
      actual,
      expected: target,
      coverage: actual === null ? 'unknown' : partial ? 'partial' : 'observed',
      reason:
        actual === null
          ? 'not_observed'
          : target === null
            ? 'no_reference'
            : actual === target
              ? 'match'
              : 'different',
    })
  }
  const count = (values: (string | undefined)[]) => new Set(values.filter(Boolean)).size || null
  const links = row.links ?? []
  add('handoff', 'created', count(links.map((l) => l.create_id)), true)
  add(
    'handoff',
    'delivered',
    count(links.filter((l) => l.phase === 'accepted').map((l) => l.request_id)),
    true,
  )
  add(
    'native',
    'received',
    count(links.filter((l) => l.native_received === true).map((l) => l.request_id)),
    true,
  )
  add(
    'review',
    'opinions',
    count(links.filter((l) => l.mode === 'review' && l.opinion).map((l) => l.request_id)),
    true,
  )
  add(
    'review',
    'read',
    count(links.filter((l) => l.mode === 'review' && l.opinion === 'confirmed').map((l) => l.request_id)),
    true,
  )
  for (const [request, link] of new Map(links.map((l) => [l.request_id, l]))) {
    add('handoff', request + '/create', link.create_id)
    add('handoff', request + '/phase', link.phase)
    if (link.review_scope) add('review', request + '/scope', link.review_scope)
    if (link.review_scope === 'files') add('review', request + '/version', link.file_status)
    if (link.mode === 'review') add('review', request + '/opinion', link.opinion)
  }
  add('review', 'adopted', null)
  const meter = row.meter
  const measured = meter && measurement(meter)
  add('turn_status', 'turns', measured?.turns.length || null, meter?.partial)
  for (const turn of measured?.turns ?? []) add('turn_status', turn.turn_id + '/event', turn.event_id)
  add('turn_status', 'finishedMs', row.ms, true)
  add('turn_status', 'spanMs', row.span, true)
  add('inbox', 'resolvedMs', row.wait, true)
  add('usage_call_facts', 'tools', meter?.tools, true)
  // Host receipts and usage_call_facts are not model-native tool counters.
  add('model', 'nativeTools', null)
  if (meter?.tool_outcomes)
    for (const k of ['success', 'failure', 'unknown'] as const)
      add('usage_call_facts', 'tools/' + k, meter.tool_outcomes[k], meter.limits?.tools)
  if (meter?.usage_reason) add('normalized-v1', 'usage_reason', meter.usage_reason, true)
  for (const k of ['total', 'input', 'output', 'cacheRead', 'cacheCreate'] as const)
    add('normalized-v1', k, meter ? tokenValue(meter, k) : undefined, true)
  add('billing', 'cost', null)
  for (const e of row.evidence) {
    const w = e.workspace
    if (!w) continue
    const prefix = w.id + '/' + w.repo + '/'
    add('snapshot', prefix + 'commit', e.version?.commit || null)
    add('snapshot', prefix + 'tree', w.tree)
    add('receipt', prefix + 'request', w.receipt?.request)
    add('receipt', prefix + 'invocation', w.receipt?.invocation)
    add('receipt', prefix + 'action', w.receipt?.action)
    add('receipt', prefix + 'call', w.receipt?.call)
    add('receipt', prefix + 'tool', w.tool)
    add('platform', prefix + 'check', w.check === 'noCheck' ? 'missing' : w.check)
  }
  for (const k of Object.keys(expected)) if (!result.some((r) => r.key === k)) add('absent', k, null)
  return result
}

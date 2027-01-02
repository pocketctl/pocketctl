export interface Interval {
  start: string | null
  end: string | null
}
type Dimension = 'input' | 'output' | 'cacheRead' | 'cacheCreate' | 'total'
export interface Meter {
  userId: number
  daemon_id: string
  session_id: string
  row: string
  turns: (Interval & {
    turn_id: string
    state: string
    event_id: string
    source_turn_id?: string
    native_event_id?: string
    usage?: Pick<Meter, 'samples' | 'tokens' | 'tokens_exact'>
  })[]
  waits: (Interval & { id: string })[]
  tools: number | null
  samples: number
  tokens: Record<Dimension, string | number | null>
  tokens_exact?: Partial<Record<Dimension, string>>
  limits?: Record<'turns' | 'tokens' | 'tools' | 'waits', boolean>
  usage_reason?: 'missing' | 'unattributed' | 'truncated' | 'partial' | null
  tool_refs?: { event_id: string; outcome: 'success' | 'failure' | 'unknown' }[] | null
  tool_outcomes?: Record<'success' | 'failure' | 'unknown', number> | null
  partial: boolean
  truncated: boolean
}
// Only the server may supply these already authorized, current links. The
// receiving session remains independently navigable and has its own meter.
export interface WorkLink {
  userId: number
  revision: string
  workspace_id?: string
  requirement_ref?: string
  review_scope?: 'material_only' | 'files'
  file_status?: 'current' | 'stale' | 'unknown'
  source: { daemon_id: string; session_id: string; row: string }
  target: { daemon_id: string; session_id: string; row: string }
  snapshot_id?: string
  versions?: { repository_id: string; branch: string; commit_sha: string }[]
  native_received?: boolean
  create_id?: string
  request_id: string
  mode: 'execute' | 'review'
  phase: 'accepted' | 'waiting' | 'result_unknown' | 'failed'
  opinion?: 'confirmed' | 'human_review'
}
export function intervals(values: Interval[]) {
  const times = values
    .flatMap((v) => {
      const a = Date.parse(v.start ?? ''),
        b = Date.parse(v.end ?? '')
      return b >= a ? [[a, b]] : []
    })
    .sort(([a], [b]) => a - b)
  if (!times.length) return {}
  let end = times[0][0],
    elapsed = 0,
    total = 0
  for (const [a, b] of times) {
    elapsed += Math.max(0, b - Math.max(a, end))
    total += b - a
    end = Math.max(end, b)
  }
  return { total, union: elapsed, span: times.length === values.length ? end - times[0][0] : undefined }
}
// v1 numbers and legacy decimal strings. Never stringify a rounded JSON number.
export function tokenValue(m: Pick<Meter, 'tokens' | 'tokens_exact'>, name: Dimension) {
  const value = m.tokens[name] ?? m.tokens_exact?.[name]
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined
  return typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : undefined
}
const dimensions = ['input', 'output', 'cacheRead', 'cacheCreate', 'total'] as const
type Turn = Meter['turns'][number]

function verifiedUsage(turn: Turn, meter: Meter) {
  const usage = turn.usage
  if (
    !usage?.tokens ||
    !turn.turn_id || turn.state === 'unknown' || !Number.isSafeInteger(meter.samples) ||
    !turn.source_turn_id ||
    !turn.native_event_id ||
    !/^[1-9]\d*$/.test(turn.event_id) ||
    meter.limits?.tokens ||
    meter.limits?.turns ||
    (!meter.limits && meter.truncated) ||
    !Number.isSafeInteger(usage.samples) ||
    usage.samples <= 0 ||
    usage.samples > meter.samples
  )
    return
  const parts = dimensions.map((k) => tokenValue(usage, k))
  if (parts.some((v) => v === undefined)) return
  const [input, output, read, write, total] = parts.map((v) => BigInt(v!))
  if (total > 0n && input + output + read + write === total) return usage
}

export function measurement(m: Meter) {
  const byTurn = new Map<string, Meter['turns'][number]>()
  for (const turn of m.turns) {
    const prior = byTurn.get(turn.turn_id)
    if (
      prior &&
      (prior.native_event_id !== turn.native_event_id ||
        prior.source_turn_id !== turn.source_turn_id ||
        prior.event_id !== turn.event_id ||
        prior.state !== turn.state ||
        prior.start !== turn.start ||
        prior.end !== turn.end)
    ) {
      byTurn.set(turn.turn_id, {
        turn_id: turn.turn_id,
        event_id: '',
        state: 'unknown',
        start: null,
        end: null,
      })
    } else if (prior) {
      const usage = verifiedUsage(turn, m)
      if (
        prior.usage &&
        (!usage ||
          prior.usage.samples !== usage.samples ||
          dimensions.some((k) => tokenValue(prior.usage!, k) !== tokenValue(usage, k)))
      ) {
        byTurn.set(turn.turn_id, { ...prior, usage: undefined })
      }
    } else {
      const closed = ['completed', 'failed', 'interrupted', 'abandoned'].includes(turn.state)
      byTurn.set(turn.turn_id, { ...turn, end: closed ? turn.end : null, usage: verifiedUsage(turn, m) })
    }
  }
  const turns = [...byTurn.values()]
  const byWait = new Map<string, Interval>()
  for (const wait of m.waits) {
    const prior = byWait.get(wait.id)
    byWait.set(
      wait.id,
      prior && (prior.start !== wait.start || prior.end !== wait.end) ? { start: null, end: null } : wait,
    )
  }
  const waits = [...byWait.values()]
  const { total, span } = intervals(turns)
  const tokens = tokenValue(m, 'total')
  return {
    turns,
    ms: total,
    span: (m.limits?.turns ?? m.truncated) ? undefined : span,
    wait: intervals(waits).union,
    tokens: tokens && /^\d+$/.test(tokens) ? BigInt(tokens) : undefined,
  }
}

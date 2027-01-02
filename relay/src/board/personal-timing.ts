import { createHash } from 'node:crypto'
import { isAppReviewDemoDaemon, isAppReviewDemoSession } from '../config/app-review-demo.js'
import type pg from 'pg'
import { historySessionSQL } from '../session-history/postgres-reader.js'
import { visibleDesktopSession } from '../session-lifecycle/visibility.js'
import { personalTeamBindingSQL } from '../team/personal-session-binding.js'

interface Edge {
  turn_id: string
  state: string
  event_id: string
  at: Date
  source_turn_id?: string | null
  native_event_id?: string | null
}

// Mirrors internal/turn.LogicalTurnID and StatusEventID. A status event
// identifies a lifecycle boundary, never a delivery or a business request.
function nativeAnchor(session: string | undefined, edge: Edge): { source_turn_id?: string; native_event_id?: string } {
  const native = edge.source_turn_id
  if (!session || !native || !/^[a-zA-Z0-9_.:@+-]{1,256}$/.test(native)) return {}
  const digest = (s: string) => createHash('sha256').update(s).digest()
  const logical = 'turn:v1:codex:' + digest([session, '', 'native', native].join('|')).toString('base64url')
  if (edge.turn_id !== logical) return {}
  const key = 'turn:' + digest(logical).subarray(0, 12).toString('base64url') + ':status:' + edge.state
  return edge.native_event_id === key ? { source_turn_id: native, native_event_id: key } : {}
}

// Relay arrival timestamps, never model wall time. Ignore duplicate lifecycle
// notifications. Conflicting terminals or a later restart make the interval unknown.
export function projectTurns(edges: Edge[], session?: string) {
  const groups = new Map<string, Edge[]>()
  for (const e of [...edges].sort((a, b) => Number(BigInt(a.event_id) - BigInt(b.event_id)))) {
    if (!e.turn_id || e.turn_id.length > 512) continue
    const list = groups.get(e.turn_id) ?? []
    list.push(e)
    groups.set(e.turn_id, list)
  }
  return [...groups].map(([turn_id, events]) => {
    const start = events.find((e) => e.state === 'running')
    const ends = events.filter((e) => ['completed', 'failed', 'interrupted', 'abandoned'].includes(e.state))
    const end = ends[0]
    const conflict =
      new Set(events.map((e) => e.source_turn_id).filter(Boolean)).size > 1 ||
      new Set(ends.map((e) => e.state)).size > 1 ||
      (!!end &&
        events.some(
          (e) => e.state === 'running' && (BigInt(e.event_id) > BigInt(end.event_id) || e.at > end.at),
        ))
    return {
      turn_id,
      start: conflict ? null : (start?.at.toISOString() ?? null),
      end: conflict ? null : (end?.at.toISOString() ?? null),
      state: conflict ? 'unknown' : (end?.state ?? 'unfinished'),
      event_id: (end ?? events[0]).event_id,
      ...(!conflict ? nativeAnchor(session, end ?? events[0]) : {}),
    }
  })
}

const scope = `SELECT 1 FROM sessions s WHERE s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3
 AND s.id::text=$4 AND ${historySessionSQL('s', '$1')} AND ${visibleDesktopSession('s')}
 AND NOT s.is_subagent AND s.archived_at IS NULL AND ${personalTeamBindingSQL} IS NULL
 AND NOT EXISTS(SELECT FROM deleted_sessions WHERE session_id=$3)
 AND NOT EXISTS(SELECT FROM session_sync_admissions WHERE user_id=$1 AND session_id=$3 AND state='denied')
 AND NOT session_usage_revoked($1,$3)
 AND (SELECT count(*)=1 AND bool_and(current_session=$3) FROM usage_session_authority WHERE owner_user_id=$1 AND daemon_id=$2 AND source_session=$3)`

// Aggregate only the normalized projection. Its primary key includes logical_usage_id
// and accounting_version. Never add raw/cumulative samples to normalized deltas.
// Read one sentinel beyond each independent window. Do not let an
// ineligible record displace a normalized increment in that window.
const root = `owner_user_id=$1 AND daemon_id=$2 AND source_session=$3 AND NOT attribution_revoked`
const eligible = `p.quality='normalized' AND p.total>0 AND p.logical_usage_id<>''
 AND NOT EXISTS (SELECT 1 FROM usage_source_metadata m WHERE m.fact_key=p.source_fact_key
 AND m.owner_user_id=p.owner_user_id AND m.daemon_id=p.daemon_id AND m.source_session=p.source_session
 AND m.metadata->>'mode'='cumulative')`
const usage = `WITH candidates AS NOT MATERIALIZED (
 SELECT p.*, (${eligible}) AS usable FROM usage_token_projection p WHERE ${root}
 AND accounting_version='normalized-v1' AND child_agent_id IS NULL AND parent_session_id IS NULL
), bounded AS (
 SELECT * FROM candidates WHERE usable ORDER BY occurred_at DESC,logical_usage_id LIMIT 501
), tokens AS (
 SELECT * FROM bounded ORDER BY occurred_at DESC,logical_usage_id LIMIT 500
), witnessed AS (
 -- One-to-one fact and event keys only. Never attribute an unbound
 -- session total by time or by the number of visible turns.
 SELECT t.*, COALESCE(e.payload,e.body_header) AS envelope, e.body_storage
 FROM tokens t
 JOIN usage_source_metadata m ON m.fact_key=t.source_fact_key AND m.logical_usage_id=t.logical_usage_id
   AND m.owner_user_id=$1 AND m.daemon_id=$2 AND m.source_session=$3 AND m.metadata->>'mode'='delta'
 JOIN token_usage_facts f ON f.fact_key=t.source_fact_key AND NOT f.session_attribution_revoked
   AND f.user_id=$1 AND f.daemon_id=$2 AND f.session_id=$3
 JOIN events e ON e.id=f.source_event_id AND e.user_id=$1 AND e.session_id=$3
   AND e.logical_source_session_id=$3 AND NOT e.owner_retired AND e.event_type='agent_text'
), by_turn AS (
 SELECT envelope->>'turn_id' AS logical, min(envelope->>'source_turn_id') AS native,
   count(*)::int AS samples, sum(total)::text AS total, sum(input)::text AS input,
   sum(output)::text AS output,sum(cache_read)::text AS "cacheRead",sum(cache_create)::text AS "cacheCreate"
 FROM witnessed GROUP BY envelope->>'turn_id'
 HAVING count(DISTINCT envelope->>'source_turn_id')<=1 AND bool_and((
   envelope->>'event_id'=source_revision_identity AND source_revision_identity<>''
   AND COALESCE(envelope->>'actor_scope','root')='root'
   AND COALESCE(envelope->>'is_subagent','false')='false' AND COALESCE(envelope->>'agent_id','')=''
   AND (body_storage='cold' OR (envelope->>'turn_origin'='native' AND envelope->>'turn_confidence'='native'
     AND envelope->>'source_turn_id'<>''))
   AND input>=0 AND output>=0 AND cache_read>=0 AND cache_create>=0
   AND total=input::numeric+output+cache_read+cache_create
 ) IS TRUE)
), starts AS (
 -- The fact points to the latest event, which may be a result. Match
 -- start_identity to the original call before attributing it to the root.
 SELECT e.id::text AS event_row,COALESCE(e.payload,e.body_header)->>'event_id' AS identity,
   count(*) OVER (PARTITION BY COALESCE(e.payload,e.body_header)->>'event_id') AS occurrences,
   COALESCE(e.payload,e.body_header)#>>'{call_meta,invocation_id}' AS invocation,
   COALESCE(e.payload,e.body_header)->>'actor_scope' AS actor_scope,
   COALESCE(e.payload,e.body_header)->>'is_subagent' AS is_subagent,
   COALESCE(e.payload,e.body_header)->>'agent_id' AS agent_id
 FROM events e WHERE e.session_id=$3 AND e.logical_source_session_id=$3 AND e.user_id=$1
 AND NOT e.owner_retired AND e.event_type='tool_call'
), calls AS (
 SELECT outcome,occurred_at,runtime,invocation_id,e.event_row FROM usage_call_facts f
 JOIN starts e ON e.identity=f.start_identity AND e.occurrences=1
 WHERE ${root} AND has_start AND invocation_id<>''
   AND (e.invocation IS NULL OR e.invocation=f.invocation_id)
   AND COALESCE(e.actor_scope,'root')='root'
   AND COALESCE(e.is_subagent,'false')='false'
   AND COALESCE(e.agent_id,'')=''
 ORDER BY occurred_at DESC,runtime,invocation_id LIMIT 501
), tools AS (
 SELECT * FROM calls ORDER BY occurred_at DESC,runtime,invocation_id LIMIT 500
)
SELECT sum(total)::text AS total,
 CASE WHEN count(*)=count(input) AND min(input)>=0 THEN sum(input)::text END AS input,
 CASE WHEN count(*)=count(output) AND min(output)>=0 THEN sum(output)::text END AS output,
 CASE WHEN count(*)=count(cache_read) AND min(cache_read)>=0 THEN sum(cache_read)::text END AS "cacheRead",
 CASE WHEN count(*)=count(cache_create) AND min(cache_create)>=0 THEN sum(cache_create)::text END AS "cacheCreate",
 (SELECT json_agg(by_turn) FROM by_turn) AS turn_usage,
 count(*)::int AS samples, (SELECT count(*)>500 FROM bounded) AS more_tokens,
 EXISTS(SELECT FROM candidates WHERE NOT usable) AS excluded,
 (SELECT count(*)>500 FROM calls) AS more_tools,
 (SELECT nullif(count(*),0)::int FROM tools) AS tools,
 (SELECT json_agg(json_build_object('event_id',event_row,'outcome',outcome)
    ORDER BY occurred_at DESC,runtime,invocation_id)
  FROM (SELECT * FROM tools ORDER BY occurred_at DESC,runtime,invocation_id LIMIT 8) recent) AS tool_refs,
 (SELECT json_build_object('success',count(*) FILTER(WHERE outcome='success'),
 'failure',count(*) FILTER(WHERE outcome='failure'),'unknown',count(*) FILTER(WHERE outcome='unknown')) FROM tools) AS tool_outcomes
 FROM tokens`

export function counters(values: Record<string, string | null>) {
  const tokens: Record<string, number | null> = {}
  const tokens_exact: Record<string, string> = {}
  for (const [name, value] of Object.entries(values)) {
    const safe = value !== null && Number.isSafeInteger(Number(value))
    tokens[name] = safe ? Number(value) : null
    if (!safe && value !== null) tokens_exact[name] = value
  }
  return { tokens, ...(Object.keys(tokens_exact).length ? { tokens_exact } : {}) }
}

// Caller checks live board.read, host, source and grant revision before and after.
export async function personalTiming(
  pool: pg.Pool,
  userId: number,
  daemon_id: string,
  session_id: string,
  row: string,
) {
  const params = [userId, daemon_id, session_id, row]
  async function check() {
    if (
      isAppReviewDemoSession(session_id) ||
      isAppReviewDemoDaemon(daemon_id) ||
      typeof row !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(row) ||
      !(await pool.query(scope, params)).rowCount
    )
      throw new Error('unavailable')
  }
  await check()
  const { rows } = await pool.query<Edge>(
    `SELECT id::text AS event_id,created_at AS at,
 payload->>'turn_id' AS turn_id,payload->>'turn_status' AS state,
 CASE WHEN payload->>'turn_origin'='native' AND payload->>'turn_confidence'='native'
   AND jsonb_typeof(payload->'source_turn_id')='string'
   THEN payload->>'source_turn_id' END AS source_turn_id,
 payload->>'event_id' AS native_event_id
 FROM events e WHERE user_id=$1 AND session_id=$2 AND logical_source_session_id=$2
 AND NOT owner_retired AND event_type='turn_status' AND payload->>'actor_scope'='root'
 AND payload->>'is_subagent' IS DISTINCT FROM 'true' AND coalesce(payload->>'agent_id','')=''
 AND payload->>'turn_reason' IS DISTINCT FROM 'daemon_restart_reconcile'
 AND payload->>'turn_status' IN ('running','completed','failed','interrupted','abandoned')
 AND created_at IS NOT NULL ORDER BY e.id DESC LIMIT 201`,
    [userId, session_id],
  )
  const {
    turn_usage,
    tools,
    samples,
    more_tokens,
    more_tools,
    excluded,
    tool_outcomes,
    tool_refs,
    ...values
  } = (await pool.query(usage, params.slice(0, 3))).rows[0]
  // Duration of resolved Inbox items, not an inference about agent idleness.
  const waits = (
    await pool.query(
      `SELECT item_id::text AS id,created_at AS start,resolved_at AS "end"
 FROM attention_items WHERE user_id=$1 AND daemon_id=$2 AND session_id=$3 AND state='resolved'
 AND resolved_at>=created_at ORDER BY created_at DESC,item_id LIMIT 101`,
      params.slice(0, 3),
    )
  ).rows
  await check()
  const limits = {
    turns: rows.length > 200,
    tokens: more_tokens as boolean,
    tools: more_tools as boolean,
    waits: waits.length > 100,
  }
  const truncated = Object.values(limits).some(Boolean)
  type Usage = { logical: string; native: string | null; samples: number } & Record<
    'input' | 'output' | 'cacheRead' | 'cacheCreate' | 'total',
    string
  >
  const byTurn = new Map((turn_usage as Usage[] | null)?.map((u) => [u.logical, u]))
  const turns = projectTurns(rows.slice(0, 200).reverse(), session_id)
    .reverse()
    .map((t) => {
      const u = byTurn.get(t.turn_id)
      if (
        limits.tokens ||
        limits.turns ||
        !t.source_turn_id ||
        !t.native_event_id ||
        !u ||
        (u.native !== null && u.native !== t.source_turn_id)
      )
        return t
      const { samples, input, output, cacheRead, cacheCreate, total } = u
      return { ...t, usage: { samples, ...counters({ input, output, cacheRead, cacheCreate, total }) } }
    })
  const usage_reason = limits.tokens
    ? 'truncated'
    : !samples
      ? excluded
        ? 'unattributed'
        : 'missing'
      : excluded || Object.values(values).includes(null)
        ? 'partial'
        : null
  // Coverage is restricted to observable records. Empty waits do not prove zero delay.
  const partial =
    truncated ||
    usage_reason !== null ||
    tools === null ||
    tool_outcomes.unknown > 0 ||
    !waits.length ||
    !turns.length ||
    turns.some((t) => !t.start || !t.end)
  return {
    userId,
    daemon_id,
    session_id,
    row,
    turns,
    tools,
    tool_refs,
    tool_outcomes: tools === null ? null : tool_outcomes,
    ...counters(values),
    samples,
    usage_reason,
    limits,
    waits: waits.slice(0, 100),
    partial,
    truncated,
  }
}

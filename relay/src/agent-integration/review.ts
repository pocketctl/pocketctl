import { randomUUID } from 'node:crypto'

type Identity = { daemon_id: string; session_id: string; row: string; revision: string }
type Ref = { section: string; event_id: string; turn_id?: string; request_id?: string }
type Handoff = {
  request_id: string; source: Identity; target: Identity; mode: 'review'; operation: 'deliver'
  phase: 'accepted'; evidence: 'native_ack' | 'native_echo'; refs: Ref[]
}
type Grant = {
  userId: number; handoff: Handoff; version: string; grant: string
  primary: string; reviewer: string; readOnly: boolean
}
type Answer = {
  request_id: string; reviewer: string; event_id: string; text: string
  outcome: 'completed' | 'result_unknown' | 'failed'; highImpact: boolean
}
type Return = 'accepted' | 'failed' | 'result_unknown'

// Read a user-selected A delivery. No command, tool, workspace or approval channel.
export function manualReview(userId: number, request: string,
  lookup: (user: number, request: string) => Grant | null, now = Date.now) {
  const selected = lookup(userId,request)
  if (!selected) throw Error('denied')
  const frozen = structuredClone(selected)
  const h = frozen.handoff
  if (frozen.userId !== userId || !frozen.grant || !frozen.version || frozen.readOnly !== true ||
      !frozen.primary || !frozen.reviewer || frozen.primary === frozen.reviewer ||
      !request || h.request_id !== request || h.mode !== 'review' || h.operation !== 'deliver' ||
      h.phase !== 'accepted' || !['native_ack','native_echo'].includes(h.evidence) ||
      !h.target || h.target.row === h.source.row || !h.refs.length || h.refs.some(r=>!r.event_id) ||
      [h.source,h.target].some(s=>!s.row || !s.session_id || !s.revision || !s.daemon_id)) throw Error('denied')
  const deadline = now() + 900_000
  let state: 'waiting' | 'submitting' | 'stopped' | Return = 'waiting'
  function active() {
    if (state !== 'waiting') return false
    if (now() >= deadline || JSON.stringify(lookup(userId,request)) !== JSON.stringify(frozen)) {
      state = 'stopped'
      return false
    }
    return true
  }
  return {
    status() { active(); return state },
    materials() { return active() ? structuredClone(h.refs) : null },
    stop() { if (state === 'waiting') state = 'stopped' },
    // Answer comes from the target event reader, not from a browser-provided identity.
    async collect(read: (target: Identity, request: string) => Promise<Answer>,
      appendNote: (source: Identity, note: {
        request_id: string; review_request_id: string; event_id: string; text: string; decision: 'human'
      }) => Promise<Return>) {
      if (!active()) return state
      let answer: Answer
      try { answer = await read({...h.target},request) }
      catch { if (active()) state = 'result_unknown'; return state }
      if (!active()) return state
      if (answer.request_id !== request || answer.reviewer !== frozen.reviewer ||
          !answer.event_id || answer.highImpact !== false) return state = 'stopped'
      if (answer.outcome !== 'completed' || !answer.text.trim()) return state = 'result_unknown'
      state = 'submitting'
      try {
        state = await appendNote({...h.source},{request_id:randomUUID(),review_request_id:request,
          event_id:answer.event_id,text:answer.text,decision:'human'})
      } catch { state = 'result_unknown' }
      return state
    },
  }
}

type Participant = {
  offer_id: string; binding_id: string; execution_id: string; role_name: string
  provider: string; callable: boolean; readOnly: boolean
}
type Call = {
  run_step: number; call_id: string; offer_id: string; state: string; response: string
  disagreement?: string; error?: string; progress?: string
}
type Snapshot = {
  run_id: string; version: string; grant: string; coordinator_offer_id: string
  participants: Participant[]; authorized: boolean; highImpact: boolean
  stop_requested: boolean; deadline: number; calls: Call[]
}

// Observe existing peer_review_v1 snapshots only. No scheduler or execution authority.
export function observePeerRun(initial: Snapshot, now = Date.now) {
  const frozen = structuredClone(initial)
  const until = Math.min(now()+900_000,frozen.deadline)
  let terminal: string | null = null
  const stop = (reason: string) => ({ state: terminal = reason })
  const completed: Call[] = []
  function inspect(s: Snapshot) {
    if (terminal) return { state: terminal }
    if (!s.authorized || s.highImpact !== false || s.stop_requested !== false ||
        !s.grant || !s.version || !s.run_id || s.run_id !== frozen.run_id || s.grant !== frozen.grant ||
        s.version !== frozen.version || s.coordinator_offer_id !== frozen.coordinator_offer_id) return stop('scope_changed')
    if (!Number.isFinite(until) || !Number.isFinite(s.deadline) || now() >= Math.min(until,s.deadline) ||
        s.calls.length > 5) return stop('budget_exhausted')
    const pair = s.participants
    if (pair.length !== 2 || JSON.stringify(pair) !== JSON.stringify(frozen.participants) ||
        !pair.some(p=>p.offer_id === s.coordinator_offer_id) ||
        pair.some(p=>!p.role_name?.trim() || p.provider !== 'codex' || !p.callable || !p.readOnly) ||
        (['offer_id','binding_id','execution_id'] as const).some(k=>!pair[0][k] || !pair[1][k] ||
          pair[0][k] === pair[1][k])) return stop('participant_unavailable')
    if (completed.some((c,i)=>JSON.stringify(c)!==JSON.stringify(s.calls[i]))) return stop('history_changed')
    const ids = new Set<string>()
    const errors = new Set<string>()
    for (const [i,c] of s.calls.entries()) {
      const expected = i===4 ? s.coordinator_offer_id : pair[i%2].offer_id
      if (c.run_step !== i+1 || !c.call_id || ids.has(c.call_id) || c.offer_id !== expected) return stop('invalid_call')
      ids.add(c.call_id)
      if (['pending','dispatched','accepted'].includes(c.state))
        return i === s.calls.length-1 ? {state:'waiting'} : stop('overlap')
      if (c.state !== 'completed' || !c.response?.trim()) return stop('result_unknown')
      if (c.error) {
        const key = JSON.stringify([c.error,c.progress ?? ''])
        if (errors.has(key)) return stop('no_progress')
        errors.add(key)
      }
      if (i === completed.length) completed.push({...c})
    }
    if (completed.length < 5) return {state:'waiting'}
    terminal = 'human_review'
    return {state:terminal, opinions:completed.slice(0,2), critiques:completed.slice(2,4),
      disagreements:completed.flatMap(c=>c.disagreement ? [{call_id:c.call_id,text:c.disagreement}] : []),
      summary:completed[4].response}
  }
  return { inspect, initial:inspect(frozen) }
}

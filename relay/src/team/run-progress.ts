import { createHash } from 'node:crypto'

interface Round {
  instruction: string
  offerId: string
  response: string | null
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// Frozen v1 algorithm for pre-migration Runs and the comparison corpus.
export function legacyProgress(round: Round, hash: string | null, count: number) {
  const normalize = (text: string) => [...new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_/.-]+/gu) ?? [])].sort()
  let evidence: unknown[] = []
  try {
    const parsed = JSON.parse(round.response ?? '{}')
    evidence = [...(Array.isArray(parsed.conclusions) ? parsed.conclusions : []), ...(Array.isArray(parsed.artifacts) ? parsed.artifacts : [])]
  } catch {}
  const progress = digest({target: round.offerId, instruction: normalize(round.instruction), result: normalize(round.response ?? ''), evidence})
  return { hash: progress, count: hash === progress ? count + 1 : evidence.length ? 0 : 1 }
}

interface Check {
  scope: string
  // Pre-existing v2 snapshots lack this label-independent report digest.
  report?: string
  roster: string
  failures: string[]
  result: string
  step: number
}

export interface ProgressSnapshot {
  version: 2
  context: number
  inputSeq: number
  checks: Check[]
  sources: { ref: string; fact: string; step: number }[]
}

export function initialProgress(context: number, inputSeq: number): ProgressSnapshot {
  return { version: 2, context, inputSeq, checks: [], sources: [] }
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:@+-]{0,127}$/.test(value)
}

function ids(value: unknown): string[] | null {
  return Array.isArray(value) && value.length <= 128 && value.every(id) ? [...new Set<string>(value)].sort() : null
}

function reports(response: string | null): Record<string, unknown>[] {
  if (!response || response.length > 128_000) return []
  const trimmed = response.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  try {
    const { artifacts = [], conclusions = [] } = JSON.parse(fenced?.[1] ?? trimmed)
    if (!Array.isArray(artifacts) || !Array.isArray(conclusions) || artifacts.length + conclusions.length > 64) return []
    return [...artifacts, ...conclusions].filter(item => item && typeof item === 'object' && !Array.isArray(item))
  } catch {
    return []
  }
}

// Never evict old facts to admit a replay. step refers to the worker call, not
// an independent verification of a claim. Keep prose and source paths out of DB.
export function compareProgress(previous: ProgressSnapshot, count: number, step: number, response: string | null) {
  const checks = [...previous.checks]
  const sources = [...previous.sources]
  let changed = false
  const candidates = new Map<string, Check | null>()
  const references = new Map<string, string>()
  for (const item of reports(response)) {
    if (!id(item.target) || !id(item.target_version)) continue
    const target = [item.target, item.target_version]
    if (id(item.check_id)) {
      const roster = ids(item.checks)
      const failed = ids(item.failed)
      if (!roster?.length || !failed || failed.some(key => !roster.includes(key))) continue
      if (item.result !== (failed.length ? 'fail' : 'pass')) continue
      if (item.error_code !== undefined && !id(item.error_code)) continue
      const scope = digest([...target, item.check_id])
      const result = digest([roster, failed, item.result, item.error_code])
      const report = digest([...target, result])
      // Contradictory reports in one reply cannot establish a baseline.
      candidates.set(scope, candidates.has(scope) && candidates.get(scope)?.result !== result ? null :
        { scope, report, roster: digest(roster), failures: failed.map(digest), result, step })
    } else if (typeof item.evidence_ref === 'string' && /^(sha256:[a-f0-9]{64}|git:[a-f0-9]{40})$/i.test(item.evidence_ref)) {
      const kind = id(item.diagnosis_id) ? 'diagnosis_id' : id(item.artifact_id) ? 'artifact_id' : null
      if (!kind) continue
      const ref = digest([...target, item.evidence_ref.toLowerCase()])
      const fact = digest([...target, kind, item[kind]])
      if (!references.has(ref) || references.get(ref)! > fact) references.set(ref, fact)
    }
  }
  for (const [scope, candidate] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
    if (!candidate) continue
    const index = checks.findIndex(check => check.scope === scope)
    if (index < 0) {
      // A different label alone is not new evidence. Compare against the
      // prior settled snapshot, preserving distinct suites in the same report.
      if (previous.checks.some(check => check.report === candidate.report)) continue
      if (checks.length >= 32) continue
      checks.push(candidate)
    } else {
      const best = checks[index]
      // Only a strict subset on the same complete roster improves the best
      // result. Switching test sets or regressing and recovering earns nothing.
      if (best.roster !== candidate.roster || candidate.failures.length >= best.failures.length ||
          !candidate.failures.every(key => best.failures.includes(key))) continue
      checks[index] = candidate
    }
    changed = true
  }
  for (const [ref, fact] of [...references].sort(([a], [b]) => a.localeCompare(b))) {
    if (sources.length >= 128 || sources.some(source => source.ref === ref || source.fact === fact)) continue
    sources.push({ ref, fact, step })
    changed = true
  }
  return { snapshot: { ...previous, checks, sources }, count: changed ? 0 : count + 1 }
}

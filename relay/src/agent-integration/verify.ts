import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { Scope } from './im.js'

export interface Resource {
  requirement_ref: string
  repository_id: string
  commit_sha: string
  environment: string
  run_id: string
  task_id?: string
  submission_id?: string
  spec_revision?: number
}
export type Source = 'agent' | 'host' | 'platform' | 'connector'
export type Observation = Resource & {
  check_id: string
  checked_at: string
  result: 'passed' | 'failed' | 'not_run' | 'unverified'
  evidence_id?: string
  connector_id?: string
  report_sha256?: string
}
type Status = 'passed' | 'failed' | 'not_run' | 'missing' | 'stale'
interface Summary {
  check_id: string
  status: Status
  checked_at: string | null
  commit_sha: string | null
  evidence_id?: string
  trusted: boolean
}

interface Reader {
  // Server resolves the grant, current workspace and allowed check ids on every read.
  current(scope: Scope, resource: Resource, checks: string[]): Promise<Resource | null>
  source: Source
  // Exactly the latest authorized observation for this check; never a client-supplied receipt.
  latest(scope: Scope, resource: Resource, check: string): Promise<Observation | null>
  // TeamEvidenceService.readReport, bound to the enabled connector path only.
  readReport?(task: string, evidence: string, user: number): Promise<{sha256: string}>
}
function matches(a: Resource, b: Resource) {
  return a.requirement_ref === b.requirement_ref && a.repository_id === b.repository_id &&
    a.environment === b.environment && a.run_id === b.run_id && a.task_id === b.task_id &&
    a.submission_id === b.submission_id && a.spec_revision === b.spec_revision
}

export function confirmChecks(scope: Scope, resource: Resource, checks: string[], reader: Reader) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resource.commit_sha) ||
      ![resource.requirement_ref,resource.repository_id,resource.environment,resource.run_id].every(s=>s?.trim()) ||
      !checks.length || checks.length > 32 || new Set(checks).size !== checks.length ||
      checks.some(c=> !/^[a-zA-Z0-9_.:-]{1,120}$/.test(c))) throw Error('invalid selection')
  const target = Object.freeze({...resource})
  const origin = Object.freeze({...scope})
  const selected = [...checks]
  const source = reader.source
  const request_id = randomUUID()
  const current = async () => {
    const live = await reader.current(origin,target,[...selected])
    if (!live || reader.source !== source) throw Error('access changed')
    return matches(target,live) && live.commit_sha === target.commit_sha
  }

  async function inspect(check_id: string): Promise<Summary> {
    const row: Summary = { check_id, status:'missing', trusted:false, checked_at:null, commit_sha:null }
    try {
      const report = structuredClone(await reader.latest(origin,target,check_id))
      if (!report || !matches(target,report) || report.check_id !== check_id ||
          !Number.isFinite(Date.parse(report.checked_at)) || Date.parse(report.checked_at)>Date.now()) return row
      row.checked_at = report.checked_at
      row.commit_sha = report.commit_sha
      row.evidence_id = report.evidence_id
      if (report.commit_sha !== target.commit_sha) return {...row,status:'stale'}
      if (report.result === 'not_run') return {...row,status:'not_run'}
      if (report.result !== 'passed' && report.result !== 'failed') return row
      if (source === 'connector') {
        if (!target.task_id?.trim() || !target.submission_id?.trim() || !Number.isSafeInteger(target.spec_revision) ||
            !(target.spec_revision! > 0) || !report.connector_id?.trim() || !report.evidence_id?.trim() ||
            !report.report_sha256 || !/^[a-f0-9]{64}$/.test(report.report_sha256)) return row
        const verified = await reader.readReport?.(target.task_id,report.evidence_id,origin.userId)
        if (verified?.sha256 !== report.report_sha256) return row
        // The run may have published a replacement while its previous report was read.
        const latest=await reader.latest(origin,target,check_id)
        if (!isDeepStrictEqual(report,latest)) return {...row,status:'stale'}
        row.trusted = true
      }
      return {...row,status:report.result}
    } catch { return row }
  }

  // Called on work completion and again on Board refresh. No stored green flag.
  async function read() {
    const rows: Summary[] = []
    for (const check_id of selected) {
      if (!await current()) break
      rows.push(await inspect(check_id))
    }
    if (rows.length !== selected.length || !await current()) {
      return { target, source, trustedPassed:false, rows:selected.map((check_id): Summary =>
        ({check_id,status:'stale',commit_sha:target.commit_sha,checked_at:null,trusted:false})) }
    }
    return { target, source, rows, trustedPassed:rows.every(r=>r.trusted && r.status === 'passed') }
  }

  let returned = false
  async function returnGaps(post: (scope: Scope, data: {
    request_id: string; target: Resource; source: Source; gaps: Summary[]
  }) => Promise<'accepted'|'failed'|'result_unknown'>) {
    const result = await read()
    const gaps = result.rows.filter(row => row.status !== 'passed' || !row.trusted)
    if (returned || !gaps.length || gaps.some(row=>row.status==='stale')) return null
    returned = true
    try { return await post(origin,{request_id,target,source,gaps}) }
    catch { return 'result_unknown' }
  }
  return { onWorkFinished: read, board: read, returnGaps }
}

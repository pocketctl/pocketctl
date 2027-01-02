import { key, type Evidence } from './model'
import { organizationRequest } from '../services/sessionOrganization'

interface Binding {
  row?: string
  daemon_id: string
  session_id: string
  workspace_id: string
  revision: string
  environment: string
  requirement_ref: string
}
interface Version {
  repository_id: string
  branch: string
  expected_branch: string
  commit_sha: string
  source: string
  state: string
  worktree: string
}
interface Snapshot extends Binding {
  snapshot_id: string
  checked_at: string
  versions: Version[]
}
// Reports are already projected by the authorized Relay. Never reconstruct
// current platform identity from raw tool proofs.
export interface Report {
  repository_id: string
  source: string
  status: string
  request_id: string
  commit_sha: string
  invocation_id?: string
  action_id?: string
  call_id?: string
  native_event_id?: string
  relay_event_id?: string
  tool_started_at?: string
  tool_finished_at?: string
  observed_sha?: string
  check_id?: string
  checked_at?: string
  tool_result?: string
  platform_result?: string
  pipeline_id?: string
  report_id?: string
  branch?: string
  environment?: string
  snapshot_id?: string
  revision?: string
  row?: string
  trustedPassed?: boolean
}
export interface Packet {
  userId: number
  snapshot: Snapshot
  reports?: Report[]
  report?: Report
  partial?: boolean
  truncated?: boolean
}
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 512
const decimal = (id: unknown) =>
  validId(id) && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
const sha = (id: unknown) => validId(id) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)
const time = (value?: string) => (value && Number.isFinite(Date.parse(value)) ? value : undefined)

function repositoryResult(s: Snapshot, v: Version, reports: Report[], legacy: boolean, packet: Packet) {
  const all = reports.filter((r) => r.repository_id === v.repository_id)
  const r = all[0]
  const missing = (check: string) => ({ check, tool: undefined, receipt: undefined, platform: undefined })
  // The host scans newest first. A limit can hide an older repository, but
  // cannot hide a newer call for a repository already observed in this scan.
  // Older/incomplete envelopes lack the binding needed to make that distinction.
  if (packet.truncated && (
    legacy || packet.partial !== true || !r || r.row !== s.row ||
    r.revision !== s.revision || r.observed_sha !== v.commit_sha
  )) return missing('truncated')
  if (!r) return missing('noCheck')
  // There is no safe ordering of multiple summaries, even if one looks successful.
  if (
    all.length !== 1 ||
    r.status === 'conflict' ||
    ['request_id', 'action_id', 'call_id'].some((field) => {
      const id = r[field as keyof Report]
      return validId(id) && reports.some((x) => x !== r && x[field as keyof Report] === id)
    })
  )
    return missing('conflict')
  if (r.source !== 'host' || !validId(r.request_id) || r.trustedPassed === true)
    return missing('invalidEvidence')
  if (
    r.status === 'stale' ||
    r.commit_sha !== v.commit_sha ||
    !sha(v.commit_sha) ||
    v.source !== 'host_git' ||
    v.state !== 'ready' ||
    !v.branch ||
    v.branch !== v.expected_branch ||
    ((!legacy || r.snapshot_id !== undefined) && r.snapshot_id !== s.snapshot_id) ||
    ((!legacy || r.branch !== undefined) && r.branch !== v.branch) ||
    ((!legacy || r.environment !== undefined) && r.environment !== s.environment) ||
    (r.revision !== undefined && r.revision !== s.revision) ||
    (r.row !== undefined && r.row !== s.row) ||
    (r.observed_sha !== undefined && r.observed_sha !== v.commit_sha)
  )
    return missing('stale')
  if (r.status === 'result_unknown') return missing('result_unknown')
  if (r.status === 'missing' && !r.tool_result && !r.action_id && !r.call_id)
    return missing(v.worktree === 'dirty' ? 'dirty' : 'noCheck')
  if (r.platform_result !== undefined && r.platform_result !== r.status) return missing('conflict')
  if (
    !legacy &&
    (![r.invocation_id, r.action_id, r.call_id].every(validId) ||
      (r.relay_event_id !== undefined && !decimal(r.relay_event_id)) ||
      (r.native_event_id !== undefined && !validId(r.native_event_id)))
  )
    return missing('invalidEvidence')
  const start = time(r.tool_started_at),
    end = time(r.tool_finished_at)
  if (start && end && Date.parse(end) < Date.parse(start)) return missing('conflict')
  const tool = r.tool_result === 'passed' || r.tool_result === 'failed' ? r.tool_result : undefined
  const receipt = {
    request: r.request_id,
    invocation: r.invocation_id,
    action: r.action_id,
    call: r.call_id,
    start,
    end,
    native: r.native_event_id,
    relay: r.relay_event_id,
  }
  const platform =
    v.worktree === 'clean' &&
    tool === 'passed' &&
    ['passed', 'failed'].includes(r.status) &&
    validId(r.pipeline_id) &&
    validId(r.report_id) &&
    validId(r.check_id) &&
    time(r.checked_at)
      ? { pipeline: r.pipeline_id, report: r.report_id, check: r.check_id, at: r.checked_at! }
      : undefined
  return {
    tool,
    receipt,
    platform,
    check: platform
      ? r.status
      : v.worktree === 'dirty'
        ? 'dirty'
        : r.status === 'missing'
          ? 'noCheck'
          : 'invalidEvidence',
  }
}
export interface WorkspaceReader {
  list(): Promise<Binding[]>
  inspect(binding: Binding, user: number, verify: boolean): Promise<{ refs: Evidence[]; partial: boolean }>
}
export function sessionRow(
  s: { id?: unknown; user_id?: number; daemon_id: string; session_id: string; team_binding?: unknown },
  user: number,
  host: string,
  id: string,
) {
  if (s.user_id !== user || s.daemon_id !== host || s.session_id !== id || s.team_binding) return
  if (typeof s.id !== 'string' && !Number.isSafeInteger(s.id)) return
  if (/^[1-9]\d*$/.test(String(s.id))) return String(s.id)
}

export function projectWorkspace(b: Binding, user: number, packet: Packet) {
  const { snapshot: s } = packet
  if (
    packet.userId !== user ||
    !decimal(b.row) ||
    !b.daemon_id ||
    !b.session_id ||
    !b.workspace_id ||
    !s?.snapshot_id ||
    !s.revision ||
    !s.environment ||
    !s.requirement_ref ||
    (
      [
        'row',
        'workspace_id',
        'revision',
        'session_id',
        'daemon_id',
        'requirement_ref',
        'environment',
      ] as const
    ).some((k) => s[k] !== b[k])
  )
    throw Error('binding changed')
  const refs: Evidence[] = []
  const legacy = !Object.prototype.hasOwnProperty.call(packet, 'reports')
  const input = legacy ? (packet.report ? [packet.report] : []) : packet.reports
  const reports = Array.isArray(input) ? input.filter((r) => r && validId(r.repository_id)) : []
  let partial =
    !!packet.partial || !!packet.truncated || !s.versions.length || reports.length !== s.versions.length
  const seen = new Set<string>()
  for (const v of [...s.versions].sort((a, b) => a.repository_id.localeCompare(b.repository_id))) {
    const repo = v.repository_id
    if (!validId(repo) || seen.has(repo)) throw Error('repository changed')
    seen.add(repo)
    const summary = [s.requirement_ref, repo, s.environment].join(' · ')
    const { tool, receipt, platform, check } = repositoryResult(s, v, reports, legacy, packet)
    const observed = !!platform
    refs.push({
      source: 'resource',
      workspace: {
        id: s.workspace_id,
        requirement: s.requirement_ref,
        revision: s.revision,
        snapshot: s.snapshot_id,
        repo,
        tree: v.worktree,
        state: v.state,
        check,
        tool,
        receipt,
        platform,
        truncated: !!packet.truncated,
      },
      id: key(s.workspace_id, s.snapshot_id, repo),
      summary,
      version: { branch: v.branch, commit: v.commit_sha, at: s.checked_at, observed },
    })
    if (!platform || !receipt || !tool) {
      partial = true
      continue
    }
    refs.push({
      source: 'check',
      id: key(s.workspace_id, repo, receipt.request, platform.report),
      summary,
      observation: {
        tool,
        platform: check,
        pipeline: platform.pipeline,
        check: platform.check,
        at: platform.at,
        commit: v.commit_sha,
      },
    })
  }
  return { refs, partial }
}

// C lists only authorized bindings. Fetch D's current result once per matched workspace,
// never once per personal Session. No confirmation, dispatch or action endpoints.
export function workspaceReader(client: {
  list(): Promise<Binding[]>
  check(id: string): Promise<Snapshot>
}): WorkspaceReader {
  return {
    list: () => client.list(),
    async inspect(b, user, verify) {
      if (!verify)
        return projectWorkspace(b, user, { userId: user, snapshot: await client.check(b.workspace_id) })
      const packet = await organizationRequest<Packet>(
        '/api/pilot/evidence/' + encodeURIComponent(b.session_id) + '?format=board',
      )
      return projectWorkspace(b, user, packet)
    },
  }
}

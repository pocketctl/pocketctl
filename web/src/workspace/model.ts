export interface Binding {
  row?: string
  workspace_id: string
  requirement_ref: string
  title: string
  daemon_id: string
  session_id: string
  environment: string
  cwd: string
  revision: string
}
export interface Version {
  checked_at?: string
  directory_id?: string
  repository_id: string
  directory: string
  origin: string
  expected_branch: string
  branch: string
  commit_sha: string
  state: string
  worktree: string
  source: 'host_git'
}
export interface Snapshot extends Binding {
  versions: Version[]
  checked_at: string
  snapshot_id: string
}
export interface Skill {
  invocation_id: string
  name: string
  mode: 'query' | 'test'
}
export interface Selection {
  workspace_id: string
  snapshot_id: string
  repository_id: string
  invocation_id: string
  request_id: string
}
export interface Call extends Selection {
  skill: Skill
  target: Version
  requirement_ref: string
  daemon_id: string
  session_id: string
  environment: string
  revision: string
  created_at: string
}
export interface Receipt {
  call: Call
  stage: 'requested' | 'received' | 'started' | 'returned' | 'platform' | 'result_unknown' | 'not_executed'
  source: 'request' | 'agent_event' | 'tool_event' | 'host_query'
  verification: 'unverified' | 'host_observed' | 'stale' | 'conflict'
  settlement?: { actor: string, reason: string, at: string, outcome: string }
  proof?: {
    // event_id is a native event key. Only relay_event_id can address /around.
    observed_sha?: string
    tool_started_at?: string
    tool_finished_at?: string
    source_turn_id?: string
    relay_event_id?: string
    check_id?: string
    checked_at?: string
    final?: boolean
    conflict?: boolean
    action_id?: string
    request_id: string
    session_id: string
    invocation_id: string
    repository_id: string
    branch: string
    commit_sha: string
    environment: string
    turn_id: string
    event_id: string
    call_id: string
    pipeline_id: string
    report_id: string
    tool_result: string
    platform_result: string
    maven_gav: string
    running_version: string
  }
}
export interface WorkspaceClient {
  list(): Promise<Binding[]>
  check(id: string): Promise<Snapshot>
  history(id: string): Promise<string[]>
  skills(id: string): Promise<Skill[]>
  preview(selection: Selection): Promise<{call: Call, fingerprint: string}>
  confirm(selection: Selection, fingerprint: string): Promise<Receipt>
  read(id: string, request: string): Promise<Receipt>
  openSession(binding: Binding): Promise<void>
}

// Board and verification consumers get only matched host observations.
// Trusted connector reports stay in Team evidence and are never inferred here.
export function currentEvidence(s: Snapshot, r: Receipt, pipeline: string) {
  const { call: c, proof: p } = r
  const v = s.versions.find(item => item.repository_id === c.repository_id)
  if (!p || !v || !pipeline || r.stage !== 'platform' || r.source !== 'host_query'
    || r.verification !== 'host_observed' || !p.call_id || !p.event_id || !p.turn_id
    || p.final !== true || !p.action_id || !p.report_id || p.tool_result !== 'passed'
    || c.skill.invocation_id !== c.invocation_id || !c.request_id || !c.invocation_id
    || c.target.worktree !== 'clean' || v.directory_id !== c.target.directory_id
    || v.branch !== v.expected_branch || c.target.expected_branch !== v.expected_branch
    || p.pipeline_id !== pipeline || p.conflict || !p.check_id || !p.checked_at
    || !Number.isFinite(Date.parse(p.checked_at)) || !['passed', 'failed'].includes(p.platform_result)
    || c.snapshot_id !== s.snapshot_id || v.worktree !== 'clean'
    || c.target.repository_id !== v.repository_id || c.target.directory !== v.directory
    || (c.skill.mode === 'test' && !r.settlement)
    || c.workspace_id !== s.workspace_id || c.revision !== s.revision
    || c.requirement_ref !== s.requirement_ref || c.daemon_id !== s.daemon_id
    || c.session_id !== s.session_id || p.session_id !== c.session_id
    || p.environment !== s.environment || c.environment !== s.environment
    || p.request_id !== c.request_id || p.invocation_id !== c.invocation_id
    || p.repository_id !== v.repository_id || c.target.origin !== v.origin
    || v.state !== 'ready' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.commit_sha)
    || v.commit_sha !== p.commit_sha || c.target.commit_sha !== v.commit_sha
    || v.branch !== p.branch || c.target.branch !== v.branch) return null
  return { ...p, source: r.source, verification: r.verification }
}

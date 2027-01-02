import type { Scope } from './im.js'
import type { Resource, Observation } from './verify.js'

// C snapshot plus server-authorized mapping to a Team delivery. Never derive
// requirement or environment from a report body or a client-supplied URL.
interface Binding {
  origin:string; branch:string; snapshot_id:string
  workspace_id:string; revision:string; requirement_ref:string; environment:string
  repository_id:string; repository:string; task_id:string; run_id:string; connector_id:string
}
interface Snapshot {
  row:string; snapshot_id:string
  workspace_id:string; revision:string; requirement_ref:string; environment:string
  daemon_id:string; session_id:string
  versions: {repository_id:string; origin:string; branch:string; expected_branch:string; source:string
    state:string; worktree:string; commit_sha:string}[]
}
interface Delivery {
  task_id:string; latest_submission_id:string; spec:{revision:number}
  trusted_evidence: {submission_id:string; spec_revision:number|string; repository:string
    connector_id:string; run_id:string; check_id:string; code_revision:string; evidence_id:string
    report_sha256:string; received_at:string|Date; result:'passed'|'failed'|'unverified'}[]
}
export function teamReader(binding:Binding, ports:{
  load(scope:Scope, binding:Binding, checks:string[]):Promise<{snapshot:Snapshot;delivery:Delivery}|null>
  readReport(task:string,evidence:string,user:number):Promise<{sha256:string}>
}) {
  const b=Object.freeze({...binding})
  async function load(scope:Scope,checks:string[]) {
    const data=await ports.load(scope,b,checks)
    if (!data) return null
    const {snapshot:s,delivery:d}=data
    if (!s.row || s.row!==scope.row || !s.snapshot_id || s.snapshot_id!==b.snapshot_id || s.daemon_id!==scope.daemonId || s.session_id!==scope.sessionId ||
        s.workspace_id!==b.workspace_id || s.revision!==b.revision || s.requirement_ref!==b.requirement_ref ||
        s.environment!==b.environment || d.task_id!==b.task_id || !d.latest_submission_id ||
        !b.repository || !b.connector_id || !b.workspace_id || !b.revision) return null
    const repos=s.versions.filter(v=>v.repository_id===b.repository_id)
    const repo=repos[0]
    if (repos.length!==1 || !b.origin || repo.origin!==b.origin || repo.branch!==b.branch || repo.source!=='host_git' || repo.state!=='ready' || repo.worktree!=='clean' ||
        !repo.expected_branch || repo.branch!==repo.expected_branch) return null
    const resource:Resource={requirement_ref:b.requirement_ref,repository_id:b.repository_id,
      environment:b.environment,run_id:b.run_id,task_id:b.task_id,submission_id:d.latest_submission_id,
      spec_revision:d.spec.revision,commit_sha:repo.commit_sha}
    return {resource,delivery:d}
  }
  return {
    source:'connector' as const,
    current:async (scope:Scope,_target:Resource,checks:string[])=>(await load(scope,checks))?.resource ?? null,
    async latest(scope:Scope,_target:Resource,check:string):Promise<Observation|null> {
      const data=await load(scope,[check])
      if (!data) return null
      const {resource,delivery}=data
      // Delivery service orders by received_at,evidence_id. Never reuse an earlier green result.
      const row=delivery.trusted_evidence.filter(r=>r.submission_id===resource.submission_id &&
        r.repository===b.repository && Number(r.spec_revision)===resource.spec_revision && r.check_id===check).at(-1)
      if (!row || row.run_id!==b.run_id || row.connector_id!==b.connector_id) return null
      return {...resource,commit_sha:row.code_revision,check_id:check,result:row.result,
        checked_at:new Date(row.received_at).toISOString(),evidence_id:row.evidence_id,
        connector_id:row.connector_id,report_sha256:row.report_sha256}
    },
    readReport:ports.readReport.bind(ports),
  }
}

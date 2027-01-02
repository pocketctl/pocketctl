import { describe, expect, it } from 'vitest'
import { currentEvidence, type Receipt, type Snapshot, type Version } from './model'

const target: Version = {
  repository_id: 'api', origin: 'https://gitlab.invalid/demo/api.git', directory: '/pilot/42/api',
  branch: 'main', expected_branch: 'main', commit_sha: 'a'.repeat(40), state: 'ready',
  worktree: 'clean', source: 'host_git',
}
const common = {
  workspace_id: 'ws1', revision: '1', session_id: 'main-a', daemon_id: 'host-a',
  requirement_ref: 'REQ-42', environment: 'qa', snapshot_id: 'sample',
}
const snapshot: Snapshot = {
  ...common, title: 'Inventory sync', cwd: '/pilot/42', checked_at: '2026-12-30T02:00:00Z',
  versions: [target, { ...target, repository_id: 'web', directory: '/pilot/42/web',
    origin: 'https://gitlab.invalid/demo/web.git', commit_sha: 'b'.repeat(40) }],
}
const selection = { repository_id: 'api', request_id: 'req1', invocation_id: 'skill:ci' }
const receipt: Receipt = {
  call: { ...common, ...selection, target, created_at: snapshot.checked_at,
    skill: { name: 'ci', invocation_id: 'skill:ci', mode: 'query' } },
  stage: 'platform', source: 'host_query', verification: 'host_observed',
  proof: { ...selection, session_id: 'main-a', environment: 'qa', branch: 'main', commit_sha: target.commit_sha,
    final: true, action_id: 'act1', turn_id: 'turn1', event_id: 'event1', call_id: 'tool1', pipeline_id: 'ci-42', report_id: 'report-42',
    check_id: 'unit', checked_at: '2026-12-30T02:05:00Z', tool_result: 'passed', platform_result: 'passed', maven_gav: 'example.invalid:api:1.2.3', running_version: '' },
}
describe('Board host observations', () => {
  it('keeps the source distinct from connector reports', () => {
    expect(currentEvidence(snapshot, receipt, 'ci-42')?.verification).toBe('host_observed')
    expect(currentEvidence(snapshot, receipt, 'wrong')).toBeNull()
    expect(currentEvidence(snapshot, { ...receipt, stage: 'requested' }, 'ci-42')).toBeNull()
  })
  it('never substitutes a report ID for a run or infers platform success from the tool', () => {
    expect(currentEvidence(snapshot, receipt, 'report-42')).toBeNull()
    const failed = { ...receipt, proof: { ...receipt.proof!, platform_result: 'failed' } }
    expect(currentEvidence(snapshot, failed, 'ci-42')?.platform_result).toBe('failed')
    expect(currentEvidence({ ...snapshot, snapshot_id: 'changed' }, receipt, 'ci-42')).toBeNull()
  })
  it.each([{final:false}, {action_id:''}, {report_id:''}, {tool_result:'failed'}, {check_id:''}, {checked_at:''}, {conflict:true}, {branch:'other'}, {commit_sha:'a'.repeat(7)}, {commit_sha:'c'.repeat(40)},
    {repository_id:'web'}, {session_id:'wrong'}, {environment:'other'}, {event_id:''}])('rejects %o', patch => {
    expect(currentEvidence(snapshot, { ...receipt, proof: { ...receipt.proof!, ...patch } }, 'ci-42')).toBeNull()
  })
})

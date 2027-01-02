import { expect, it } from 'vitest'
import { projectWorkspace, sessionRow } from './workspace'
const binding = {
  daemon_id: 'a',
  session_id: 's',
  row: '41',
  workspace_id: 'w',
  revision: '1',
  environment: 'qa',
  requirement_ref: '42',
}
const commit_sha = 'a'.repeat(40)
const checked_at = '2026-12-30T10:00:00Z'
const version = {
  repository_id: 'api',
  branch: 'main',
  expected_branch: 'main',
  commit_sha,
  state: 'ready',
  worktree: 'clean',
  source: 'host_git',
}
const snapshot = {
  ...binding,
  snapshot_id: 'one',
  checked_at,
  versions: [version, { ...version, repository_id: 'web' }],
}
it('pins session identity without rounding bigint rows', () => {
  const s = { ...binding, id: '9007199254740993', user_id: 7 }
  expect(sessionRow(s, 7, 'a', 's')).toBe(s.id)
  expect(sessionRow({ ...s, id: Number(s.id) }, 7, 'a', 's')).toBeUndefined()
  expect(sessionRow(s, 8, 'a', 's')).toBeUndefined()
  expect(sessionRow(s, 7, 'b', 's')).toBeUndefined()
  expect(sessionRow({ ...s, team_binding: {} }, 7, 'a', 's')).toBeUndefined()
})
const report = {
  repository_id: 'api',
  commit_sha,
  source: 'host',
  request_id: 'req',
  check_id: 'unit',
  checked_at,
  tool_result: 'passed',
  status: 'failed',
  pipeline_id: 'pipeline',
  report_id: 'report',
}
const packet = { userId: 7, snapshot, report }
it('keeps query and pipeline outcomes separate and shows missing evidence per repository', () => {
  const { refs, partial } = projectWorkspace(binding, 7, packet)
  expect(partial).toBe(true)
  expect(refs.map((r) => r.source)).toEqual(['resource', 'check', 'resource'])
  expect(refs[1].observation).toMatchObject({ tool: 'passed', platform: 'failed', pipeline: 'pipeline' })
  expect(refs[2].version?.observed).toBe(false)
})
it('rejects a changed login, host, session, revision or missing row', () => {
  expect(() => projectWorkspace(binding, 8, packet)).toThrow()
  for (const changed of [
    { daemon_id: 'b' },
    { row: '42' },
    { row: undefined },
    { session_id: 'other' },
    { revision: '2' },
  ]) {
    expect(() => projectWorkspace({ ...binding, ...changed }, 7, packet)).toThrow()
  }
})
it('never presents a previous pass as current', () => {
  for (const changed of [
    { status: 'stale' },
    { commit_sha: 'b'.repeat(40) },
    { source: 'agent' },
    { pipeline_id: '' },
    { report_id: '' },
    { checked_at: '' },
  ]) {
    const result = projectWorkspace(binding, 7, {
      ...packet,
      report: { ...report, status: 'passed', ...changed },
    })
    expect(result.refs.some((r) => r.source === 'check')).toBe(false)
  }
})

const api = {
  ...report,
  action_id: 'act',
  invocation_id: 'git',
  call_id: 'call',
  snapshot_id: snapshot.snapshot_id,
  branch: 'main',
  environment: 'qa',
  revision: '1',
  row: '41',
  trustedPassed: false,
}
const web = {
  ...api,
  repository_id: 'web',
  action_id: 'web-act',
  call_id: 'web-call',
  request_id: 'web-request',
  status: 'missing',
}
const results = (reports: (typeof api)[], truncated = false) =>
  projectWorkspace(binding, 7, { ...packet, reports, truncated }).refs.flatMap((e) =>
    e.workspace ? [e.workspace] : [],
  )
it('keeps local results without platform proof, independent of repository or receipt order', () => {
  const refs = results([web, api])
  expect(refs.map((r) => [r.repo, r.tool, r.check])).toEqual([
    ['api', 'passed', 'failed'],
    ['web', 'passed', 'noCheck'],
  ])
  expect(refs[1].platform).toBeUndefined()
  const reversed = projectWorkspace(binding, 7, {
    ...packet,
    snapshot: { ...snapshot, versions: [...snapshot.versions].reverse() },
    reports: [api, web],
  })
  expect(reversed.refs.flatMap((e) => (e.workspace ? [e.workspace] : []))).toEqual(refs)
  expect(results([web])[0].tool).toBeUndefined()
  expect(results([]).every((x) => !x.receipt)).toBe(true)
  expect(results([api, web], true).every((x) => x.check === 'truncated' && !x.tool)).toBe(true)
})
it('never elects a winner from conflicting summaries or reuses an ID across repositories', () => {
  expect(results([api, api])[0].check).toBe('conflict')
  for (const k of ['action_id', 'call_id', 'request_id'] as const)
    expect(results([api, { ...web, [k]: api[k] }]).every((x) => x.check === 'conflict')).toBe(true)
  const many = Array.from({ length: 5 }, (_, i) => ({
    ...api,
    request_id: 'retry' + i,
    action_id: 'action' + i,
    call_id: 'call' + i,
  }))
  expect(results([...many, web]).map((x) => x.check)).toEqual(['conflict', 'noCheck'])
  expect(results([...many, web])[1].receipt?.request).toBe('web-request')
})
it('invalidates prior success on identity, directory or state changes', () => {
  for (const delta of [
    { row: '3' },
    { revision: 'other' },
    { snapshot_id: 'directory-replaced' },
    { branch: 'next' },
    { environment: 'prod' },
    { commit_sha: 'b'.repeat(40) },
    { observed_sha: 'f'.repeat(40) },
    { source: 'agent' },
    { call_id: '' },
    { invocation_id: '' },
    { relay_event_id: 'native-1' },
    { status: 'result_unknown' },
  ]) {
    const row = results([{ ...api, status: 'passed', ...delta }])[0]
    expect(row.platform).toBeUndefined()
    expect(row.tool).toBeUndefined()
  }
  const dirty = projectWorkspace(binding, 7, {
    ...packet,
    reports: [api],
    snapshot: { ...snapshot, versions: [{ ...version, worktree: 'dirty' }] },
  })
  expect(dirty.refs[0].workspace?.check).toBe('dirty')
  expect(dirty.refs[0].workspace?.platform).toBeUndefined()
})

it('distinguishes unavailable proof from a contradictory platform observation, even on legacy input', () => {
  const project = (delta: Partial<import('./workspace').Report>) =>
    projectWorkspace(binding, 7, { ...packet, reports: [{ ...api, ...delta }] }).refs[0].workspace
  expect(project({ platform_result: 'passed' })?.check).toBe('conflict')
  expect(
    project({ status: 'missing', tool_result: undefined, action_id: undefined, call_id: undefined })?.check,
  ).toBe('noCheck')
  expect(
    projectWorkspace(binding, 7, { ...packet, report: { ...report, snapshot_id: 'previous' } }).refs[0]
      .workspace?.check,
  ).toBe('stale')
})

it('retains only covered host receipts when the newest-first journal scan stops at 64', () => {
  const seen = { ...api, observed_sha: commit_sha, status: 'missing' }
  const inspect = (r: typeof seen) => {
    const value = projectWorkspace(binding, 7, { ...packet, partial: true, truncated: true, reports: [r] })
    expect(value.partial).toBe(true)
    return value.refs.flatMap((e) => (e.workspace ? [e.workspace] : []))
  }
  const [a, b] = inspect(seen)
  expect(a).toMatchObject({ truncated: true, tool: 'passed', receipt: { request: 'req' }, check: 'noCheck' })
  expect(b.check).toBe('truncated')
  expect(b.receipt).toBeUndefined()
  expect(inspect({ ...seen, status: 'result_unknown' })[0].tool).toBeUndefined()
  expect(inspect({ ...seen, observed_sha: 'c'.repeat(40) })[0].receipt).toBeUndefined()
  expect(inspect({ ...seen, row: '43' })[0].receipt).toBeUndefined()
  expect(inspect({ ...seen, revision: '2' })[0].receipt).toBeUndefined()
})

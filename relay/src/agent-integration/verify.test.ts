import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { confirmChecks, type Observation, type Source } from './verify.js'

const scope={userId:1,daemonId:'h',sessionId:'s',row:'1'}
const sha='a'.repeat(40)
const resource={requirement_ref:'REQ-42',repository_id:'api',environment:'qa',run_id:'42',
  commit_sha:sha,task_id:'t',submission_id:'s',spec_revision:1}
const digest=createHash('sha256').update('local receipt').digest('hex')
const sample: Observation={...resource,check_id:'unit',checked_at:new Date().toISOString(),
  evidence_id:'e',connector_id:'ci',result:'passed',report_sha256:digest}
function fixture(source: Source='connector') {
  const state={live:{...resource},report:{...sample} as Observation|null,allowed:true,digest}
  const job=confirmChecks(scope,resource,['unit'],{
    source,current:async()=>state.allowed ? state.live : null,latest:async()=>state.report,
    readReport:async()=>({sha256:state.digest}),
  })
  return {job,state}
}

test('matching synthetic commit and connector become stale when the current commit changes',async()=>{
  const {job,state}=fixture()
  assert.ok((await job.onWorkFinished()).trustedPassed)
  state.live.commit_sha='b'.repeat(40)
  const result=await job.board()
  assert.equal(result.trustedPassed,false)
  assert.equal(result.rows[0].status,'stale')
})
test('ordinary sources never establish trusted acceptance',async()=>{
  for (const source of ['agent','host','platform'] as const) {
    const result=await fixture(source).job.board()
    assert.equal(result.source,source)
    assert.equal(result.trustedPassed,false)
  }
})
test('failed check returned to origin once, ambiguous outcome blocks replay',async()=>{
  const {job,state}=fixture()
  state.report!.result='failed'
  let calls=0
  assert.equal(await job.returnGaps(async (origin,data)=>{
    calls++
    assert.deepEqual(origin,scope)
    assert.equal(data.gaps[0].status,'failed')
    return 'result_unknown'
  }),'result_unknown')
  assert.equal(await job.returnGaps(async()=>{calls++;return 'accepted'}),null)
  assert.equal(calls,1)
})
test('missing, not run, mismatch, digest, stale receipt, revoked',async()=>{
  const {job,state}=fixture()
  for (const report of [null,{...sample,environment:'prod'},{...sample,spec_revision:2},
      {...sample,run_id:'old'},{...sample,check_id:'other'},{...sample,report_sha256:'0'.repeat(64)}]) {
    state.report=report
    assert.equal((await job.board()).rows[0].status,'missing')
  }
  state.report={...sample,result:'not_run'}
  assert.equal((await job.board()).rows[0].status,'not_run')
  state.report={...sample,commit_sha:'b'.repeat(40)}
  assert.equal((await job.board()).rows[0].status,'stale')
  state.allowed=false
  await assert.rejects(job.board(),/access changed/)
})

import { teamReader } from './evidence.js'
test('Workspace and Team delivery adapter rejects later wrong run and dirty tree',async()=>{
  const binding={...resource,origin:'origin',snapshot_id:'snap',branch:'dev',repository:'org/api',workspace_id:'w',revision:'1',connector_id:'ci'}
  const repo={...resource,origin:'origin',worktree:'clean',branch:'dev',expected_branch:'dev',source:'host_git',state:'ready'}
  const row={...binding,code_revision:sha,evidence_id:'e',check_id:'unit',result:'passed' as const,
    received_at:new Date(),report_sha256:digest}
  const delivery={task_id:'t',latest_submission_id:'s',spec:{revision:1},trusted_evidence:[row]}
  const snapshot={...binding,row:'1',daemon_id:'h',session_id:'s',versions:[repo]}
  const reader=teamReader(binding,{load:async()=>({snapshot,delivery}),readReport:async()=>({sha256:digest})})
  const job=confirmChecks(scope,resource,['unit'],reader)
  assert.ok((await job.board()).trustedPassed)
  delivery.trusted_evidence.push({...row,run_id:'43'})
  assert.equal((await job.board()).trustedPassed,false)
  repo.worktree='dirty'
  await assert.rejects(job.board(),/access changed/)
})

test('a report replaced during connector validation cannot prove the current run',async()=>{
  const observed={...sample}
  const job=confirmChecks(scope,resource,['unit'],{
    source:'connector',current:async()=>resource,latest:async()=>observed,
    readReport:async()=>{
      observed.evidence_id='new-report'
      return {sha256:digest}
    },
  })
  const checked=await job.board()
  assert.equal(checked.trustedPassed,false)
  assert.equal(checked.rows[0].status,'stale')
  observed.checked_at=new Date(Date.now()+60000).toISOString()
  assert.equal((await job.board()).rows[0].status,'missing')
})

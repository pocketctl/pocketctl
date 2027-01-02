import { expect,test } from 'vitest'
import type pg from 'pg'
import { pinReviewWorkspace,readReviewWorkspace,type ReviewWorkspaceRead } from './review-workspace.js'
import type { ReviewDelivery } from './review-notes.js'
const db={} as pg.PoolClient
const source={daemon_id:'r4-e',session_id:'sample-main',row:'4',revision:'primary'}
const record:ReviewDelivery={request_id:'review-1',source,target:{...source,row:'7',session_id:'reviewer'},
  operation:'deliver',mode:'review',phase:'accepted',preview_sha256:'f'.repeat(64),refs:[]}
function sample():ReviewWorkspaceRead {
  const context={daemon_id:source.daemon_id,session_id:source.session_id,workspace_id:'two-repos',
    requirement_ref:'R4-local',revision:'r4-g1',environment:'local',snapshot_id:'sample-1'}
  const versions=['api','web'].map((repository_id,i)=>({repository_id,branch:'main',expected_branch:'main',
    origin:'https://example.invalid/'+repository_id,commit_sha:i?'b'.repeat(64):'a'.repeat(40),
    state:'ready',worktree:'clean',source:'host_git'}))
  const checked_at=new Date().toISOString()
  const snapshot={...context,row:'4',versions,checked_at}
  const checks=versions.map((target,i)=>{
    const repository_id=target.repository_id
    const ids={request_id:'request-'+i,invocation_id:'skill:local',repository_id}
    const current={action_id:'action-'+i,pipeline_id:'pipe-'+i,report_id:'report-'+i,check_id:'unit'}
    const result={stage:'platform',source:'host_query',verification:'host_observed',call:{...context,...ids,target},
      proof:{...ids,...current,turn_id:'turn-'+i,source_turn_id:'native-turn-'+i,event_id:'native-'+i,
        relay_event_id:String(10+i),call_id:'call-'+i,session_id:source.session_id,branch:target.branch,
        commit_sha:target.commit_sha,environment:context.environment,checked_at,tool_result:'passed',
        platform_result:i?'failed':'passed',final:true}}
    return {current,result}
  })
  return {snapshot,pin:pinReviewWorkspace(1,record,snapshot)!,checks}
}
async function read(data:ReviewWorkspaceRead) {
  const packet=await readReviewWorkspace(db,1,record,async()=>data)
  if (packet.basis==='material_only') throw Error('no binding')
  return packet
}
test('material-only history stays separate, per-repo checks do not imply a review verdict',async()=>{
  expect((await readReviewWorkspace(db,1,record)).basis).toBe('material_only')
  const s=sample()
  const result=await read(s)
  expect(result).toMatchObject({basis:'current',inspection:'materials',trustedPassed:false})
  expect(result.repositories.map(r=>r.status)).toEqual(['passed','failed'])
  expect(JSON.stringify(result)).not.toMatch(/https|directory|workspace_path|preview_sha/)
  s.checks[1].result.stage='result_unknown'
  expect((await read(s)).repositories[1].status).toBe('result_unknown')
  s.checks.pop()
  expect((await read(s)).repositories.map(r=>r.status)).toEqual(['passed','missing'])
  s.checks[0].current.report_id='replacement'
  expect((await read(s)).repositories[0].status).toBe('stale')
})
test('one changed repository invalidates the original review association, not the history',async()=>{
  for (const patch of [{worktree:'dirty'},{branch:'release'},{commit_sha:'b'.repeat(40)},
    {commit_sha:'c'.repeat(64)},{expected_branch:'release'}]) {
    const s=sample()
    s.snapshot.versions[1]={...s.snapshot.versions[1],...patch}
    const result=await read(s)
    expect(result.basis).toBe('stale')
    expect(result.repositories[1].reviewed_sha).toBe('b'.repeat(64))
    expect(result.repositories[1].status).not.toBe('passed')
  }
  const s=sample()
  s.snapshot.snapshot_id='sample-2'
  expect((await read(s)).repositories.every(r=>r.status==='stale')).toBe(true)
  s.snapshot.versions[0].worktree='dirty'
  expect(pinReviewWorkspace(1,record,s.snapshot)).toBeNull()
})
test('reject cross-account, wrong original request, duplicate check, revocation and mid-read changes',async()=>{
  const s=sample()
  await expect(readReviewWorkspace(db,2,record,async()=>s)).rejects.toThrow('denied')
  for(const patch of [{request_id:'another'},{preview_sha256:'a'.repeat(64)},{source:{...source,row:'9'}}])
    await expect(readReviewWorkspace(db,1,{...record,...patch},async()=>s)).rejects.toThrow('denied')
  let n=0
  await expect(readReviewWorkspace(db,1,record,async()=>++n===1?s:null)).rejects.toThrow('denied')
  n=0
  await expect(readReviewWorkspace(db,1,record,async()=>{
    if (++n===2) s.checks[0].current.pipeline_id='changed'
    return s
  })).rejects.toThrow('changed')
  s.checks[1]=s.checks[0]
  await expect(read(s)).rejects.toThrow('ambiguous')
})

test('repository order, missing current repository, partial and truncated receipts',async()=>{
  const s=sample()
  let reads=0
  const output=await readReviewWorkspace(db,1,record,async()=>{
    if (++reads===2) {s.snapshot.versions.reverse();s.checks.reverse()}
    return s
  })
  expect(output).toMatchObject({basis:'current',partial:false,repositories:[
    {repository_id:'api',check:{status:'passed',row:'4',revision:'r4-g1',request_id:'request-0'}},
    {repository_id:'web',check:{status:'failed',tool_result:'passed',request_id:'request-1'}}]})
  s.checks.shift()
  s.snapshot.versions.shift()
  s.truncated=true
  expect(await read(s)).toMatchObject({basis:'stale',partial:true,truncated:true,repositories:[
    {repository_id:'api',status:'stale'},{repository_id:'web',commit_sha:'',reviewed_sha:'b'.repeat(64),status:'missing'}]})
})

test('same request across repositories, replaced directory, newer unknown or conflicting evidence',async()=>{
  const s=sample()
  s.checks[1].result.call.request_id=s.checks[0].result.call.request_id
  await expect(read(s)).rejects.toThrow('ambiguous')
  const v=sample()
  v.snapshot.versions[0].directory_id='replacement'
  v.checks[1].result.stage='result_unknown'
  const out=await read(v)
  expect(out.basis).toBe('stale')
  expect(out.repositories[1].check?.platform_result).toBeUndefined()
  expect(out.repositories[1].status).toBe('result_unknown')
  let reads=0
  await expect(readReviewWorkspace(db,1,record,async()=>{
    if (++reads===2) v.checks[1].result.proof!.call_id='another'
    return v
  })).rejects.toThrow('changed')
})

test('a newer unknown is not replaced with an older success and tool identities cannot cross repositories',async()=>{
  const s=sample()
  s.checks[0].result.stage='result_unknown'
  const output=await read(s)
  expect(output.repositories.map(r=>r.status)).toEqual(['result_unknown','failed'])
  expect(output.repositories[0].check).not.toHaveProperty('platform_result')
  s.checks[1].result.proof!.call_id=s.checks[0].result.proof!.call_id
  await expect(read(s)).rejects.toThrow('ambiguous')
  const invalid=sample()
  invalid.checks[0].result.source='agent'
  expect((await read(invalid)).repositories[0].status).toBe('missing')
  invalid.checks[1].result.call.invocation_id=''
  await expect(read(invalid)).rejects.toThrow('denied')
})

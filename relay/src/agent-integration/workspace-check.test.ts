import { test,expect } from 'vitest'
import { readWorkspaceCheck,type WorkspaceRead } from './workspace-check.js'
const scope={userId:7,daemonId:'h',sessionId:'s',row:'41'}
const context={daemon_id:'h',session_id:'s',revision:'1',snapshot_id:'snap',environment:'qa',workspace_id:'w',requirement_ref:'r'}
const target={repository_id:'a',origin:'origin',branch:'main',expected_branch:'main',commit_sha:'a'.repeat(64),
  state:'ready',source:'host_git',worktree:'clean'}
const current={action_id:'action',pipeline_id:'pipe',report_id:'report',check_id:'ci'}
const call={...context,target,request_id:'req',repository_id:'a',invocation_id:'i'}
const proof={...current,request_id:'req',invocation_id:'i',action_id:'action',repository_id:'a',session_id:'s',
  turn_id:'t',event_id:'native',call_id:'tool',tool_result:'passed',branch:'main',commit_sha:target.commit_sha,
  environment:'qa',checked_at:new Date().toISOString(),final:true,platform_result:'failed'}
function fixture():WorkspaceRead {
  return structuredClone({userId:7,snapshot:{...context,row:'41',versions:[target]},current,
    result:{call,proof,stage:'platform',source:'host_query',verification:'host_observed'}})
}
test('full 64 digit commit and different native and Relay ids, no inferred acceptance',async()=>{
  const value=fixture()
  const read=()=>readWorkspaceCheck(scope,'req',async()=>value)
  expect(await read()).toMatchObject({status:'failed',tool_result:'passed',native_event_id:'native',relay_event_id:undefined})
  value.result.proof!.platform_result='passed'
  expect(await read()).toMatchObject({status:'passed',trustedPassed:false})
  value.current.pipeline_id='new'
  expect((await read()).status).toBe('stale')
  value.current.pipeline_id='pipe'
  value.result.proof!.report_id=''
  expect((await read()).status).toBe('missing')
  value.snapshot.revision='new'
  expect((await read()).status).toBe('stale')
})
test('revoked, other member, different row and wrong environment cannot project',async()=>{
  const value=fixture()
  await expect(readWorkspaceCheck(scope,'req',async()=>null)).rejects.toThrow('denied')
  for (const changed of [{userId:8},{row:'42'},{daemonId:'else'}])
    await expect(readWorkspaceCheck({...scope,...changed},'req',async()=>value)).rejects.toThrow('denied')
  value.snapshot.environment='prod'
  await expect(readWorkspaceCheck(scope,'req',async()=>value)).rejects.toThrow('denied')
})

test('rechecks grants, original action and independent result identities on every read',async()=>{
  const value=fixture()
  let reads=0
  await expect(readWorkspaceCheck(scope,'req',async()=>++reads===1?value:null)).rejects.toThrow('denied')
  const read=()=>readWorkspaceCheck(scope,'req',async()=>value)
  value.result.proof!.source_turn_id='native-turn'
  value.result.proof!.relay_event_id='9007199254740995'
  expect(await read()).toMatchObject({action_id:'action',invocation_id:'i',call_id:'tool',turn_id:'t',
    source_turn_id:'native-turn',native_event_id:'native',relay_event_id:'9007199254740995',
    tool_result:'passed',platform_result:'failed',status:'failed',trustedPassed:false})
  for (const k of ['action_id','call_id','turn_id','source_turn_id','relay_event_id','event_id'] as const) {
    value.current={...current,[k]:'wrong'}
    expect((await read()).status).toBe('missing')
  }
  for (const k of ['pipeline_id','report_id','check_id','checked_at'] as const) {
    value.current={...current,[k]:'replaced'}
    expect((await read()).status).toBe('stale')
  }
  value.current={...current}
  value.result.proof!.relay_event_id='9223372036854775808'
  expect((await read()).status).toBe('missing')
  reads=0
  const changed=await readWorkspaceCheck(scope,'req',async()=>{
    if (++reads===2) value.current.pipeline_id='new'
    return value
  })
  expect(changed.status).toBe('stale')
  expect(changed).not.toHaveProperty('platform_result')
})

test('Go Call.Fingerprint fixture matches with reordered keys, not a different action',async()=>{
  // From workspacelite TestSerializedContract, cases.pipeline_failed.
  const v={...target,repository_id:'api',directory:'/pilot/42/api',origin:'https://gitlab.invalid/demo/api.git',
    commit_sha:'509804b2414a3b03803a791002dce973edb68e01'}
  const s={...context,workspace_id:'ws1',requirement_ref:'REQ-42',daemon_id:'host-a',session_id:'main-a',
    snapshot_id:'c709e0252b75e0b19828f65b56971b6d39cfb9d516158bc73b349dec9375e687'}
  const request='fixture-pipeline_failed'
  const entry='skill:ci'
  const c={...s,request_id:request,target:v,repository_id:'api',invocation_id:entry,
    skill:{name:'ci',mode:'query',invocation_id:entry},created_at:new Date(Date.now()-1000).toISOString()}
  const p={...proof,request_id:request,repository_id:'api',invocation_id:entry,commit_sha:v.commit_sha,session_id:s.session_id,
    action_id:'c69d1a2e8305e1aa9686101052ce1ab335071a59173eeffc10a59f6dd7f88032',
    checked_at:new Date().toISOString()}
  const read=()=>readWorkspaceCheck({...scope,daemonId:s.daemon_id,sessionId:s.session_id},request,async()=>({
    userId:7,snapshot:{...s,row:'41',versions:[v]},result:{...fixture().result,call:c,proof:p},
    current:{pipeline_id:p.pipeline_id,report_id:p.report_id,check_id:p.check_id}}))
  expect((await read()).status).toBe('failed')
  c.skill.name='other'
  expect((await read()).status).toBe('missing')
})

test('a constrained Git HEAD result cannot stand in for an Agent turn or a platform report',async()=>{
  const v=fixture()
  const t={...target,directory:'/fixture/api',directory_id:'fixture-directory'}
  const now=new Date().toISOString()
  v.snapshot.versions=[t]
  v.result.call={...call,target:t,skill:{name:'local',mode:'query',invocation_id:'i'},created_at:now}
  const {createHash}=await import('node:crypto')
  const fingerprint=createHash('sha256').update(JSON.stringify({
    workspace_id:'w',snapshot_id:'snap',repository_id:'a',invocation_id:'i',request_id:'req',
    skill:{invocation_id:'i',name:'local',mode:'query'},
    target:{directory_id:t.directory_id,repository_id:'a',directory:t.directory,expected_branch:'main',
      origin:t.origin,branch:'main',commit_sha:t.commit_sha,state:'ready',worktree:'clean',source:'host_git'},
    requirement_ref:'r',daemon_id:'h',session_id:'s',revision:'1',environment:'qa',created_at:'0001-01-01T00:00:00Z',
  })).digest('hex')
  v.result.stage='returned'
  v.result.source='tool_event'
  v.result.verification='unverified'
  v.current={pipeline_id:'',report_id:'',check_id:''}
  v.result.proof={...proof,action_id:fingerprint,event_id:'',turn_id:'',pipeline_id:'',report_id:'',
    platform_result:'',tool_started_at:now,tool_finished_at:now,observed_sha:t.commit_sha}
  const read=()=>readWorkspaceCheck(scope,'req',async()=>v)
  const result=await read()
  expect(result).toMatchObject({status:'missing',source:'host',trustedPassed:false,tool_result:'passed'})
  expect(result.native_event_id).toBeUndefined()
  expect(result.platform_result).toBeUndefined()
  v.result.proof.observed_sha='1'.repeat(64)
  expect((await read()).tool_result).toBeUndefined()
})

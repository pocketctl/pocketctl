import { test } from 'vitest'
import assert from 'node:assert/strict'
import { manualReview, observePeerRun } from './review.js'

function setup() {
  const source={daemon_id:'h',session_id:'s',row:'1',revision:'1'}
  const target={...source,row:'2',session_id:'r'}
  const handoff={source,target,request_id:'req',operation:'deliver' as const,phase:'accepted' as const,
    evidence:'native_echo' as const,mode:'review' as const,refs:[{section:'goal',event_id:'e'}]}
  const grant={handoff,primary:'codex-1',reviewer:'claude-2',userId:1,readOnly:true,grant:'scope',version:'sha'}
  const answer={request_id:'req',event_id:'answer',text:'review',reviewer:grant.reviewer,
    highImpact:false,outcome:'completed' as const}
  let time=0
  return {grant,answer,start:()=>manualReview(1,'req',()=>grant,()=>time),expire:()=>time=900000}
}
test('selected references only, same and different agent types, one human note',async()=>{
  for (const reviewer of ['codex-2','claude-2']) {
    const {start,grant,answer}=setup()
    grant.reviewer=answer.reviewer=reviewer
    const job=start()
    assert.deepEqual(job.materials(),grant.handoff.refs)
    let notes=0
    const run=()=>job.collect(async()=>answer,async (s,n)=>{
      notes++
      assert.equal(s.row,'1')
      assert.equal(n.decision,'human')
      assert.equal(n.text,'review')
      return 'accepted'
    })
    await Promise.all([run(),run()])
    assert.equal(notes,1)
    assert.equal(job.status(),'accepted')
  }
})
test('deny write, revoked selection, timeout and ambiguous receipt',async()=>{
  const {start,grant,expire,answer}=setup()
  grant.readOnly=false
  assert.throws(start)
  grant.readOnly=true
  const job=start()
  grant.handoff.refs.push({section:'open',event_id:'other'})
  assert.equal(job.materials(),null)
  const pending=start()
  assert.equal(await pending.collect(async()=>answer,async()=>{throw Error()}),'result_unknown')
  assert.equal(pending.materials(),null)
  const late=start()
  expire()
  assert.equal(late.status(),'stopped')
})
function snapshot() {
  const participants=['a','b'].map(id=>({offer_id:id,binding_id:id,execution_id:id,
    provider:'codex',role_name:id,callable:true,readOnly:true}))
  return {run_id:'run',version:'sha',grant:'g',participants,coordinator_offer_id:'a',
    authorized:true,highImpact:false,stop_requested:false,deadline:900000,
    calls:['a','b','a','b','a'].map((offer_id,i)=>({offer_id,run_step:i+1,call_id:String(i),
      response:'reply',state:'completed',disagreement:i===2?'gap':'',error:''}))}
}
test('two opinions, two critiques and coordinator, preserve disagreement',()=>{
  const result=observePeerRun(snapshot(),()=>0).initial
  assert.equal(result.state,'human_review')
  assert.ok('opinions' in result)
  assert.equal(result.opinions?.length,2)
  assert.equal(result.critiques?.length,2)
  assert.equal(result.disagreements?.[0].text,'gap')
})
test('fail closed on participant, scope, overlap, impact, budget, unknown or no progress',()=>{
  type S=ReturnType<typeof snapshot>
  const cases: [string,(s:S)=>void][]=[
    ['participant_unavailable',s=>s.participants.pop()],
    ['participant_unavailable',s=>s.participants[0].execution_id='b'],
    ['participant_unavailable',s=>s.participants[0].role_name=''],
    ['scope_changed',s=>s.highImpact=true],['scope_changed',s=>s.version='new'],
    ['scope_changed',s=>s.stop_requested=true],['scope_changed',s=>s.authorized=false],
    ['budget_exhausted',s=>s.deadline=0],['budget_exhausted',s=>s.calls.push(s.calls[0])],
    ['overlap',s=>s.calls[1].state='pending'],['result_unknown',s=>s.calls[0].state='uncertain'],
    ['no_progress',s=>s.calls[0].error=s.calls[2].error='same'],
  ]
  for (const [reason,mutate] of cases) {
    const run=observePeerRun({...snapshot(),calls:[]},()=>0)
    const next=snapshot()
    mutate(next)
    assert.equal(run.inspect(next).state,reason)
    assert.equal(run.inspect(snapshot()).state,reason)
  }
})

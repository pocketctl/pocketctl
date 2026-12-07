import { describe, expect, test } from 'vitest'
import { requireCodeGrant, type CodeStep } from '../team/code-step.js'
import { deploymentArtifacts } from '../team/deployment.js'
import { validateTaskPlan } from '../team/plan-contract.js'

const image = 'registry.example/app@sha256:' + '1'.repeat(64)
const file = 'https://builds.example/app.tgz#sha256=' + '2'.repeat(64)
const scope = {repository:'team/app', base_sha:'a'.repeat(40), grant_revision:'b'.repeat(64), paths:['src'], tools:[]}
const stages = ['develop','staging','production'] as const
function plan() {
  return {request_id:'create',expected_revision:0,team_session_id:'room',context_version:0,spec_revision:1,steps:stages.map((kind,i) => ({
    step_id:kind, title:kind, instruction:kind, acceptance:'Verify', required:true, depends_on:i ? [stages[i-1]] : [],
    code:{...scope,kind}, review_policy:{primary_offer_id:'agent-'+i,reviewer_user_id:1,required_checks:i ? ['deploy.'+kind] : []},
  }))}
}

describe('deployment chain', () => {
  test('requires an accepted staging dependency and environment-specific passing checks', () => {
    expect(validateTaskPlan(plan())).toEqual(stages)
    const skip = plan()
    skip.steps[2].depends_on = ['develop']
    expect(() => validateTaskPlan(skip)).toThrow()
    const noCheck = plan()
    noCheck.steps[1].review_policy.required_checks = ['unit']
    expect(() => validateTaskPlan(noCheck)).toThrow()
  })

  test('a staging grant cannot authorize production on the same daemon and repository', () => {
    const agents = [{type:'codex',team_config:{code_workspaces:[{...scope,team_id:'team',offer_id:'agent',deploy_environments:['staging']}]}}]
    const grant = (kind: CodeStep['kind']) => requireCodeGrant({...scope,kind},agents,'codex','team','agent')
    expect(() => grant('develop')).not.toThrow()
    expect(() => grant('staging')).not.toThrow()
    expect(() => grant('production')).toThrow()
  })

  test('checks content digests, environment and actual tests and canonicalizes multiple artifacts', () => {
    const report = {environment:'staging', artifacts:[image,file], tests:[{name:'smoke',result:'passed'}]}
    const read = (overrides: object) => deploymentArtifacts(Buffer.from(JSON.stringify({...report,...overrides})), 'staging')
    expect(read({})).toEqual([file,image])
    for (const invalid of [{environment:'production'},{artifacts:[]},{artifacts:[image,image]}, {artifacts:['registry.example/app:latest']},
      {artifacts:['https://user:password@example/app.tgz#sha256='+'0'.repeat(64)]},{tests:[]},{tests:[{name:'smoke',result:'failed'}]}]) {
      expect(() => read(invalid)).toThrow()
    }
  })
})

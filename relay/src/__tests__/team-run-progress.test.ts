import { describe, expect, test } from 'vitest'
import { compareProgress, initialProgress, legacyProgress } from '../team/run-progress.js'

const target = { target: 'relay', target_version: 'v1' }
const checks = ['a', 'b', 'c']
const failure = { ...target, check_id: 'unit', checks, result: 'fail', failed: checks, error_code: 'E1' }
const improved = { ...failure, failed: ['c'] }
const source = (key: string) => 'sha256:' + key.repeat(64)
const diagnosis = { ...target, diagnosis_id: 'missing-test-data', evidence_ref: source('a') }
const result = (...artifacts: unknown[]) => JSON.stringify({ artifacts })

function compare(responses: string[], varyPrompt = false) {
  let old: {hash: string | null; count: number} = {hash: null, count: 0}
  let next = { snapshot: initialProgress(1, 10), count: 0 }
  const legacy: number[] = [], current: number[] = []
  responses.forEach((response, i) => {
    old = legacyProgress({ instruction: varyPrompt ? 'Try ' + i : 'Repeat status check', offerId: varyPrompt ? 'agent-' + i : 'agent', response }, old.hash, old.count)
    next = compareProgress(next.snapshot, next.count, i + 1, response)
    legacy.push(old.count)
    current.push(next.count)
  })
  return { legacy, current, snapshot: next.snapshot }
}

describe('settled Team worker progress corpus', () => {
  test('G01 identical existing fixtures and changed failure wording', () => {
    for (const text of ['No change.', '{"artifacts":[],"conclusions":[]}']) {
      expect(compare([text, text])).toMatchObject({legacy: [1, 2], current: [1, 2]})
    }
    expect(compare(['failed 1s', 'still broken 2s'], true)).toMatchObject({legacy: [1, 1], current: [1, 2]})
    expect(compare([result('new-check'), result('new-check')])).toMatchObject({legacy: [0, 1], current: [1, 2]})
    expect(compare([result({unknown: 1}), 'bad JSON']).current).toEqual([1, 2])
  })

  test('G02 fenced structured report used to block one round early', () => {
    const fenced = '```json\n' + result(failure) + '\n```'
    expect(compare([fenced, fenced])).toMatchObject({legacy: [1,2], current: [0,1]})
  })

  test('G02 ignores timing, log paths, order and duplicate entries', () => {
    const varied = {...failure, checks: ['b','a','c'], failed: ['b','c','a'], seconds: 2, log: '/private/file', timestamp: 2}
    const observed = compare([result(failure, diagnosis), result(diagnosis, varied, varied), result({...failure, seconds: 3})])
    expect(observed).toMatchObject({legacy: [0, 0, 0], current: [0, 1, 2], snapshot: {checks: [{step: 1}], sources: [{step: 1}]}})
    expect(JSON.stringify(observed.snapshot)).not.toMatch(/private|missing-test-data|relay/)
    const a = result({...target, artifact_id:'build-A', evidence_ref: source('a')})
    const b = result({...target, artifact_id:'build-B', evidence_ref: source('b')})
    expect(compare([a, b, a, b])).toMatchObject({legacy: [0,0,0,0], current: [0,0,1,2]})
  })

  test('G03 improvement, diagnostic and target baselines', () => {
    const observed = compare([result(failure), result(improved), JSON.stringify({conclusions: [diagnosis]}), result({...failure, target: 'web'}), result({...failure, target_version:'v2'}), result(improved)])
    expect(observed).toMatchObject({legacy: [0,0,0,0,0,0], current: [0,0,0,0,0,1]})
    expect(observed.snapshot.checks.map(item => item.step)).toEqual([2,4,5])
    expect(observed.snapshot.sources[0].step).toBe(3)
    expect(compare([result(failure), result({...improved, checks:['c']}), result({...improved, checks:['c','d','e']})]).current).toEqual([0,1,2])
    expect(compare([result(failure),result(improved),result(failure),result(improved)]).current).toEqual([0,0,1,2])
    expect(compare([result(failure),result({...improved, failed:['x']}),result({...improved,result:'pass'})]).current).toEqual([0,1,2])
    expect(compare([result(diagnosis), result({...diagnosis, diagnosis_id:'other'}), result({...diagnosis, evidence_ref:source('b')})]).current).toEqual([0,1,2])
    expect(compare([result(failure),result(improved, failure),result({...failure,error_code:'E2'})]).current).toEqual([0,1,2])
  })

  test('unrecognized source or oversized report cannot crowd out established evidence', () => {
    const reports = Array.from({length:64}, (_, i) => ({...failure, check_id:'suite-' + i}))
    expect(compare([result(...reports), result(...reports.reverse())]).snapshot.checks).toHaveLength(32)
    expect(compare([result(...reports, failure), result({...diagnosis,evidence_ref:'/tmp/changed.log'})]).current).toEqual([1,2])
  })
})

test('G01 label rotation alone never establishes another failure, distinct checks and targets still count', () => {
  const repeat = [1,2,3].map(n => result({...failure, check_id:'unit-'+n}))
  expect(compare(repeat).current).toEqual([0,1,2])
  const other = {...failure, check_id:'lint', checks:['style'], failed:['style']}
  expect(compare([result(failure),result(other),result({...failure,target:'web',check_id:'new'})]).current).toEqual([0,0,0])
  expect(compare([result(failure),result({...improved,check_id:'unit-2'}),
    result({...improved,check_id:'unit-3'}),result({...failure,check_id:'unit-4'})]).current).toEqual([0,0,1,2])
})

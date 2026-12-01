import { describe, expect, test } from 'vitest'
import { workspaceReceipt } from '../team/code-workspace-receipt.js'

const scope = {
  attempt_id: 'merge-attempt', generation: '42', code_workspace: { kind: 'merge', paths: ['web'] },
  frozen_inputs: ['left', 'right'].map(step => ({step_id:step, attempt_id:step+'1', submission_id:step+'-submission'})),
}
function failed(path='web/shared', submissions=['left-submission', 'right-submission']) {
  return { attempt_id: scope.attempt_id, lease_generation: scope.generation, phase: 'prepare_failed',
    conflict: { paths: [{path, submission_ids:submissions}], truncated:false } }
}
describe('leased workspace diagnostics', () => {
  test('uses only authenticated frozen identities and preserves ambiguity', () => {
    expect(workspaceReceipt(failed(),scope,'rejected')?.conflict?.paths[0]).toEqual({
      path:'web/shared', inputs:scope.frozen_inputs, attribution:'ambiguous',
    })
    expect(workspaceReceipt(failed('web/按钮.ts',[]),scope,'rejected')?.conflict?.paths[0].attribution).toBe('unknown')
    expect(workspaceReceipt(failed('web/one',['right-submission']),scope,'rejected')?.conflict?.paths[0].inputs).toEqual([scope.frozen_inputs[1]])
  })
  test('rejects foreign leases, submissions, unsafe paths and unbounded data', () => {
    for (const path of ['/home/user/private','web/../private','web/.git/config','web/.pocketctl-inputs/a','another/x','web/\\hidden','web/a\nb','web/a\u202eb','web/'+ 'x'.repeat(513)]) {
      expect(workspaceReceipt(failed(path),scope,'rejected')).toBeNull()
    }
    expect(workspaceReceipt(failed('web/shared',['foreign']),scope,'rejected')).toBeNull()
    expect(workspaceReceipt(failed('web/shared',['right-submission','right-submission']),scope,'rejected')).toBeNull()
    expect(workspaceReceipt({...failed(),lease_generation:'41'},scope,'rejected')).toBeNull()
    expect(workspaceReceipt({...failed(),attempt_id:'different'},scope,'rejected')).toBeNull()
    expect(workspaceReceipt(failed(),scope,'accepted')).toBeNull()
    expect(workspaceReceipt(failed(),{...scope,code_workspace:{...scope.code_workspace,kind:'develop'}},'rejected')).toBeNull()
    expect(workspaceReceipt({...failed(),conflict:{truncated:false,paths:Array(33).fill(failed().conflict.paths[0])}},scope,'rejected')).toBeNull()
  })
})

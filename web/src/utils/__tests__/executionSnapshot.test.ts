import {test,expect} from 'vitest'
import {executionStatus,originalAtDisconnect} from '../executionSnapshot'

const old={instance:'run1',turn:'t3'}
const current={request_id:'r',session_id:'s',recovery_instance:'run1',recovery_turn:'t3',control_mode:'managed'}
test('P1-10 freeze the last observed turn before disconnect, never a new reply or switched turn',()=>{
 const prior=originalAtDisconnect(old,'t3')
 expect(originalAtDisconnect(undefined,'t3')).toBeUndefined()
 expect(originalAtDisconnect(old,'t4')).toBeUndefined()
 expect(originalAtDisconnect(old,'')).toBeUndefined()
 expect(executionStatus(prior,current,'s','r','t3','busy')).toBe('execution')
 expect(executionStatus(prior,{...current,recovery_turn:'t4'},'s','r','t4','busy')).toBe('resumeReady')
 expect(executionStatus(undefined,current,'s','r','t3','busy')).toBe('resumeReady')
})
test.each([['busy','execution'],['waiting_question','decision'],['waiting_approval','decision'],['idle','resumeReady']])('P1-10 %s verified state', (status,expected)=>{
 expect(executionStatus(old,current,'s','r','t3',status)).toBe(expected)
})
test.each([{request_id:'old'},{recovery_instance:'new'},{resync:true},{session_id:'other'},{recovery_turn:'t4'},{control_mode:'observer'}])('P1-10 do not authenticate stale or read-only %j',extra=>{
 expect(executionStatus(old,{...current,...extra},'s','r','t3','busy')).toBe('resumeReady')
})

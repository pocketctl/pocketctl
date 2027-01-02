export type ExecutionIdentity = {instance:string,turn:string}
export type MetaEvidence = {request_id?:string,session_id?:string,recovery_instance?:string,
  recovery_turn?:string,control_mode?:string,resync?:boolean}

// Freeze before the connection is invalidated. A newly discovered execution
// cannot supply its own evidence of surviving a previous disconnection.
export function originalAtDisconnect(last:ExecutionIdentity|undefined, turn:string) {
  if(!last?.instance || !turn || last.turn!==turn)return
  return {...last}
}

// This label describes a correlated observation only. Never use it to grant
// access, dispatch an input, resume a queue or determine a stop target.
export function executionStatus(previous:ExecutionIdentity|undefined, meta:MetaEvidence|undefined,
  session:string, request:string, turn:string, status:string) {
  if(!session || !request || !turn || !previous || previous.turn!==turn ||
      meta?.request_id!==request || meta.session_id!==session || meta.control_mode!=='managed' ||
      meta.resync || !meta.recovery_instance || meta.recovery_instance!==previous.instance ||
      meta.recovery_turn!==turn)return 'resumeReady'
  if(['waiting_question','waiting_approval'].includes(status))return 'decision'
  return ['busy','running'].includes(status)?'execution':'resumeReady'
}

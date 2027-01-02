import {createHash} from 'node:crypto'
import {isAbsolute} from 'node:path'
export interface Observation {
  role:string;generation:string;source:string
  host:string; session:string; cwd:string; workspace:string; started:string
  sandbox:'workspace-write'|'read-only'; approval:string; idle:boolean; mutable:boolean
}
export function validObservation(r:Observation,host:string,id:string){
  return !!r && !!host && !!id && r.host===host && r.session===id &&
    [r.cwd,r.workspace,r.generation,r.started].every(x=>typeof x==='string' && x.trim().length>0) &&
    isAbsolute(r.cwd) && Number.isFinite(Date.parse(r.started)) && r.mutable===false && typeof r.idle==='boolean' &&
    (r.role==='source' ? r.source==='terminal' : (r.role==='execute'||r.role==='review') && r.source==='daemon') &&
    (r.role==='review' ? r.sandbox==='read-only' && r.approval==='never' :
      r.sandbox==='workspace-write' && (r.approval==='never'||r.approval==='on-request'))
}

// Busy/idle is transient. Directory, sandbox and native process identity are not.
export function observationKey(r:Observation){
  return createHash('sha256').update(JSON.stringify([r.host,r.session,r.generation,r.started,r.source,
    r.role,r.workspace,r.cwd,r.sandbox,r.approval,r.mutable])).digest('hex')
}

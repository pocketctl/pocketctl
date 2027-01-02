import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Observation } from '../pilot/host.js'
import { fileVersion, projectReviewFiles, type FilePin, type FileSnapshot } from './review-files.js'
import { reviewAllowed, type Authorization, type Endpoint, type ReviewDelivery } from './review-notes.js'

// Server-side adapter only. The transport owns authentication and must get
// peer from the live WS registration, never from the response payload.
type Peer = {userId:number; daemon_id:string; connection:string}
type Runtime = Endpoint & {
  source:'terminal'|'daemon'; generation:string; proof:string; connection:string
}
export interface RemoteBinding {
  userId:number; request_id:string; preview_sha256:string; grant:string
  source:Runtime; target:Runtime
  file_version:string|null; file_pin:FilePin|null
}
export type ReviewChallenge = Endpoint & {
  userId:number; source:string; generation:string; request_id:string; expires:number
  operation:'observe'|'observe-files'
}
export interface ReviewReply {
  peer:Peer
  correlation:ReviewChallenge
  observation:Observation
  snapshot?:FileSnapshot
}
export interface RemoteReader {
  // Read the immutable dispatch record AND current grants/connection IDs.
  // Null is denial. Do not manufacture a binding from today's observations.
  binding():Promise<RemoteBinding|null>
  inspect(peer:Peer,query:ReviewChallenge,signal:AbortSignal):Promise<ReviewReply>
}

// Same tuple as pilot/host.observationKey, without importing the local
// inspector (socket, auth bootstrap and development environment).
export function remoteObservationKey(o:Observation) {
  return createHash('sha256').update(JSON.stringify([o.host,o.session,o.generation,o.started,o.source,
    o.role,o.workspace,o.cwd,o.sandbox,o.approval,o.mutable])).digest('hex')
}

const present=(s:unknown):s is string=>typeof s==='string' && !!s.trim()
function matches(endpoint:Endpoint,runtime:Runtime) {
  return runtime && runtime.daemon_id===endpoint.daemon_id && runtime.session_id===endpoint.session_id &&
    runtime.row===endpoint.row && runtime.revision===endpoint.revision &&
    [runtime.proof,runtime.generation,runtime.connection].every(present)
}

function authorize(user:number,r:ReviewDelivery,b:RemoteBinding):Authorization {
  if (!Number.isSafeInteger(user) || user<1 || b.userId!==user || !present(b.grant) ||
      !reviewAllowed(r) || !present(r.request_id) || b.request_id!==r.request_id ||
      b.preview_sha256!==r.preview_sha256 || !matches(r.source,b.source) || !matches(r.target,b.target) ||
      r.daemon_id!==r.target.daemon_id || r.runtime!==r.target.revision ||
      b.source.generation===b.target.generation) throw Error('remote_identity')
  const auth={record:r,userId:user,grant:b.grant,primary:b.source.generation,
    reviewer:b.target.generation,version:b.target.generation,readOnly:true}
  if (b.file_version!==null || b.file_pin!==null) {
    if (!b.file_pin || !present(b.file_version) || b.file_pin.original.version!==b.file_version)
      throw Error('remote_pin')
    // This checks original identity, not delivery. The native echo is read
    // independently by reviewEventPorts and checked by ReviewNotes.
    projectReviewFiles(auth,{pin:b.file_pin,current:null,received_sha256:null},null)
  }
  return auth
}

export const observationTTL=1500
export async function sampleRemoteReview(user:number,record:ReviewDelivery,reader:RemoteReader) {
  const r=structuredClone(record)
  const binding=structuredClone(await reader.binding())
  if (!binding) throw Error('remote_revoked')
  const auth=authorize(user,r,binding)
  const start=Date.now(), expires=start+observationTTL
  const controller=new AbortController()
  const timedOut=new Promise<never>((_,reject)=>{
    controller.signal.addEventListener('abort',()=>reject(Error('remote_timeout')),{once:true})
  })
  const timer=setTimeout(()=>controller.abort(),observationTTL)
  async function read(p:Runtime,files:boolean) {
    const {daemon_id,session_id,row,revision,source,generation,connection}=p
    const peer={userId:user,daemon_id,connection}
    const query:ReviewChallenge={userId:user,daemon_id,session_id,row,revision,source,generation,
      operation:files?'observe-files':'observe',request_id:randomUUID(),expires}
    const response=structuredClone(await reader.inspect({...peer},{...query},controller.signal))
    if (!response || !isDeepStrictEqual(peer,response.peer) ||
        !isDeepStrictEqual(query,response.correlation)) throw Error('remote_correlation')
    const o=response.observation
    if (!o || o.host!==daemon_id || o.session!==session_id || o.generation!==generation ||
        o.source!==source || !present(o.cwd) || !o.cwd.startsWith('/') || !present(o.workspace) ||
        !present(o.started) || !Number.isFinite(Date.parse(o.started)) || o.mutable!==false ||
        typeof o.idle!=='boolean' || remoteObservationKey(o)!==p.proof) throw Error('remote_runtime')
    if (files) {
      if (!response.snapshot || fileVersion(response.snapshot)!==response.snapshot.version)
        throw Error('remote_snapshot')
    } else if (response.snapshot!==undefined) throw Error('remote_scope')
    return response
  }
  try {
    const [a,b]=await Promise.race([Promise.all([
      read(binding.source,!!binding.file_pin),read(binding.target,false),
    ]),timedOut])
    const source=a.observation,target=b.observation
    if (!((source.role==='source' && source.source==='terminal') ||
          (source.role==='execute' && source.source==='daemon')) ||
        source.sandbox!=='workspace-write' || !['on-request','never'].includes(source.approval) ||
        target.source!=='daemon' || target.role!=='review' || source.workspace===target.workspace ||
        target.approval!=='never' || target.sandbox!=='read-only' || target.mutable!==false)
      throw Error('remote_isolation')
    const live=await Promise.race([reader.binding(),timedOut])
    if (!live || live.userId!==binding.userId || live.grant!==binding.grant) throw Error('remote_revoked')
    // A registration can turn over while both probes are in flight. The
    // old pair is unusable, but the still-authorized Board must report
    // incomplete coverage instead of silently treating it as a revocation.
    if (!isDeepStrictEqual(binding,live)) throw Error('remote_changed')
    if (Date.now()<start || Date.now()>=expires) throw Error('remote_timeout')
    return {auth,binding,expires,current:a.snapshot??null}
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

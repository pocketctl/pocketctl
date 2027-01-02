import {createHash} from 'node:crypto'
import {observationKey,validObservation,type Observation} from '../pilot/observation.js'
import {reviewFileMarker,type Identity} from '../session-handoff/types.js'
import type {Entry} from '../session-handoff/service.js'

type Peer = Identity & {connection:string; generation:string}
type Pinned = Peer & {proof:string}
type Current = Peer & {observation:Observation}

export type DispatchPin = {
  user:number; request_id:string; preview_sha256:string; version:string; expires:number
  grant:string; source:Pinned; target:Pinned
}
// Server inputs only. E authenticates both challenges, derives the registered
// peers and resamples the source version. No host probe grants dispatch.
export type DispatchLive = {
  enabled:boolean; capability:'review.dispatch'; user:number; grant:string; request_id:string
  version:string; body:string; empty:boolean; source:Current; target:Current
}

const present=(v:unknown):v is string=>typeof v==='string' && !!v.trim()
const digest=(v:unknown)=>present(v)&&/^[a-f0-9]{64}$/.test(v)
const row=(v:unknown)=>present(v)&&/^[1-9]\d{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n

function endpoint(p:Pinned,id:Identity,l:Current,role:'source'|'review'){
  for(const k of ['daemon_id','session_id','revision','row'] as const)
    if(!present(p[k]) || p[k]!==id[k] || p[k]!==l[k])throw Error('dispatch_identity')
  const o=l.observation
  if(!row(p.row)||!present(p.connection)||p.connection!==l.connection||
     !present(p.generation)||p.generation!==l.generation||
     !validObservation(o,p.daemon_id,p.session_id)||o.role!==role||!o.idle||
     p.generation!==o.generation||p.proof!==observationKey(o))throw Error('dispatch_runtime')
}

// Stateless prerequisite at issue AND consume. Success is neither a durable
// claim nor a receipt. Never pass caller-supplied claims as live evidence.
export function verifyReviewDispatch(p:DispatchPin,r:Entry,l:DispatchLive,now:number):void {
  if(l?.enabled!==true||l.capability!=='review.dispatch'||!Number.isSafeInteger(p.user)||p.user<1||
     p.user!==l.user||!present(p.grant)||p.grant!==l.grant||p.grant!==r.policy)throw Error('dispatch_denied')
  const at=Date.parse(r.confirmed_at??'')
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(p.expires)||!Number.isFinite(at)||
     at>now||now>=p.expires||p.expires-at>30000)throw Error('dispatch_expired')
  if(!present(p.request_id)||p.request_id!==l.request_id||p.request_id!==r.request_id||
     r.operation!=='deliver'||r.mode!=='review'||r.phase!=='waiting'||r.reason!=null||
     r.evidence!=null||r.received_turn_id!=null||!digest(r.submission)||
     !r.target||r.daemon_id!==p.target.daemon_id||r.runtime!==p.target.revision||
     !Array.isArray(r.refs)||!r.refs.length||r.refs.length>7||
     r.refs.some(m=>m.origin!=='event'||!row(m.event_id)||
       (m.section!=='goal' && !(m.section==='done'&&digest(m.final_sha256)&&present(m.native_event_id)&&
         present(m.turn_id)&&present(m.source_turn_id)&&Number.isSafeInteger(m.revision)&&(m.revision??0)>0))))
    throw Error('dispatch_record')
  if(!digest(p.version)||p.version!==l.version)throw Error('dispatch_version')
  if(!present(l.body)||l.body.length>32000||l.body.includes(reviewFileMarker)||!digest(p.preview_sha256)||
     p.preview_sha256!==r.preview_sha256||createHash('sha256').update(l.body).digest('hex')!==p.preview_sha256)
    throw Error('dispatch_preview')
  endpoint(p.source,r.source,l.source,'source')
  endpoint(p.target,r.target,l.target,'review')
  if(l.empty!==true||p.source.daemon_id===p.target.daemon_id||p.source.connection===p.target.connection||
     p.source.row===p.target.row||p.source.session_id===p.target.session_id||p.source.generation===p.target.generation||
     l.source.observation.workspace===l.target.observation.workspace)throw Error('dispatch_isolation')
}

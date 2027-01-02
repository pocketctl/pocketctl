import {catalogStage} from './catalog-trace.js'
export async function previewDigest(text:string){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('')
}
import {reviewFileMarker} from './types.js'
import type { Action, Catalog, FinalProof, Creation, Destination, Identity, Mode, RecordView } from './types.js'

type Pin={generation:string;workspace:string;remote?:{version:string;connection:string}}
export type DispatchContext = {
  source:Identity; target?:Identity; mode:Mode; revision:string
  fileVersion?:string
  grantId?:string; pins?:{origin?:Pin;destination?:Pin}
}
export type Session = Destination & {
  creationConflict?:boolean
  pin?:Pin
  binding?:string
  userId: number
  personal: boolean
  observer: boolean
  control: boolean
  readOnlySandbox: boolean
}
export type Grant = Creation & {pin?:Pin;binding?:string;readOnlySandbox: boolean}
export type Snapshot = {
  fileReview?:boolean
  policyRevision?:string
  source: Session
  handoff: boolean
  materials: (Catalog['materials'][number] & {proof?:FinalProof})[]
  targets: Session[]
  create: Grant[]
}
export type Entry = RecordView & { daemon_id: string; binding?:string; runtime?:string; policy?:string; submission?:string }
export function publicRecord({binding:_,runtime:__,submission:___,policy:____,...record}:Entry){return record}
export type Receipt = {
  type: string
  daemon_id: string
  session_id?: string
  request_id?: string
  msg_id?: string
  turn_id?: string
  status?: string
  verifiedEcho?:boolean
  receipt_version?: number
  evidence?: string
  reason?: string
  dispatched?: boolean
}
export interface Ports {
  // Fresh, viewer-scoped read. Exclude retired rows, revoked directories and Team sessions.
  read(userId: number, origin: Pick<Identity,'daemon_id'|'session_id'>,includeMaterials?:boolean): Promise<Snapshot>
  history(userId: number, row: string): Promise<Entry[]>
  // Atomic durable insert before dispatch. Unique by user/request and one unresolved per source.
  claim(userId: number, record: Entry, cursor?:string): Promise<boolean>
  save(userId: number, previous: Entry, next: Entry): Promise<Entry>
  // Recheck grants, row/revision, idle state and capability at the actual dispatch boundary.
  directory(userId: number, target: Session|Grant): Promise<boolean>
  create(userId: number, grant: Grant, mode: Mode, request_id: string, context:DispatchContext): Promise<Receipt>
  send(userId: number, target: Session, command: {
    type: 'user_message', daemon_id: string, session_id: string, content: string,
    request_id: string, msg_id: string, input_mode: 'new_turn'
  }, context:DispatchContext): Promise<Receipt>
  lookup(userId: number, record: Entry): Promise<Receipt>
}
const identity = ({daemon_id,session_id,row,revision}: Identity) => ({daemon_id,session_id,row,revision})
const same = (a: Identity,b: Identity) => a.row===b.row && a.daemon_id===b.daemon_id && a.session_id===b.session_id
const allowed = (s: Session, user: number) => s.userId===user && s.personal===true && s.observer===false &&
  s.control===true && !!s.row && !!s.revision && !!s.daemon_id && !!s.session_id
const modes = (s: Session|Grant) => s.modes.filter(m=>m==='execute' || (m==='review' && s.readOnlySandbox===true))
const uncertain = (r: Entry): Entry => ({...r,phase:'result_unknown',reason:'unconfirmed'})
const failed = (r: Entry,reason: Entry['reason']): Entry => ({...r,phase:'failed',reason})
const pending = (r: Entry) => r.phase==='waiting'||r.phase==='result_unknown'

function resolve(r: Entry, e: Receipt, targets: Session[]): Entry {
  if(e.daemon_id!==r.daemon_id) return uncertain(r)
  if(r.operation==='create'){
    if(e.request_id!==r.request_id) return uncertain(r)
    if(e.type==='session_create_pending')return {...r,phase:'waiting',reason:undefined}
    if(e.type==='session_create_failed' && (e.dispatched===false || e.status==='definitive_failure')) return failed(r,'rejected')
    const target=targets.find(t=>t.daemon_id===e.daemon_id && t.session_id===e.session_id)
    if(e.type==='session_created' && target && r.binding){
      // A newly created row may arrive before the runtime inspection. Never
      // offer delivery until the original directory and permission are proven.
      if(target.creationConflict || (r.target && !same(r.target,target)))return failed(r,'changed')
      if(!target.binding)return uncertain({...r,target:identity(target)})
      if(target.binding!==r.binding || !modes(target).includes(r.mode))return failed(r,'changed')
    }
    if(e.type==='session_created' && target && !target.session_id.startsWith('pending'))
      return {...r,phase:'created',target:identity(target),reason:undefined}
    return uncertain(r)
  }
  if(e.reason==='evidence_conflict' && r.target && e.session_id===r.target.session_id && e.request_id===r.request_id)
    return {...uncertain(r),reason:'conflict'}
  if(!r.target || e.session_id!==r.target.session_id || e.msg_id!==r.request_id ||
    (e.request_id!==undefined && e.request_id!==r.request_id)) return uncertain(r)
  if(e.type==='handoff_submitted'||e.type==='user_message_ack') return {...r,phase:'waiting',reason:undefined}
  if(e.evidence==='native_echo' && !e.verifiedEcho)return uncertain(r)
  if(e.type!=='user_message_receipt'||(e.receipt_version!==2 && !(e.verifiedEcho && e.evidence==='native_echo'))) return uncertain(r)
  if(e.status==='accepted' && e.request_id===r.request_id && typeof e.turn_id==='string' && e.turn_id.trim() && (e.evidence==='native_ack'||e.evidence==='native_echo'))
    return {...r,phase:'accepted',evidence:e.evidence,received_turn_id:e.turn_id,reason:undefined}
  if(e.status==='rejected' && (e.evidence==='not_written'||e.evidence==='native_rejected')) return failed(r,'rejected')
  return uncertain(r)
}

export class HandoffService {
  constructor(private ports: Ports) {}

  private async snapshot(user: number, origin: Pick<Identity,'daemon_id'|'session_id'>,includeMaterials=false) {
    const s=await this.ports.read(user,origin,includeMaterials)
    if(!allowed(s.source,user)||s.source.daemon_id!==origin.daemon_id||s.source.session_id!==origin.session_id)
      throw Error('denied')
    const targets=s.targets.filter(t=>allowed(t,user)&&t.row!==s.source.row && t.session_id!==s.source.session_id)
    return {...s,targets}
  }

  async catalog(user: number, origin: Pick<Identity,'daemon_id'|'session_id'>): Promise<Catalog> {
    const s=await this.snapshot(user,origin,true)
    catalogStage('history')
    const history=await this.ports.history(user,s.source.row)
    catalogStage('response')
    return {
      ...(s.handoff && s.fileReview ? {file_review:true} : {}),
      cursor:await previewDigest(history[0]?.request_id??''),
      source:identity(s.source),
      materials:s.handoff===true ? s.materials.map(({proof,...item})=>
        item.section==='done' ? {...item,reviewable:!!proof} : item) : [],
      targets:s.handoff===true ? s.targets.filter(t=>modes(t).length).map(t=>({...identity(t),title:t.title,agent:t.agent,cwd:t.cwd,modes:modes(t)})) : [],
      create:s.handoff===true ? s.create.map(g=>({id:g.id,daemon_id:g.daemon_id,agent:g.agent,cwd:g.cwd,modes:modes(g)})) : [],
      history:history.filter(r=>same(r.source,s.source) && (!r.target || s.targets.some(t=>same(t,r.target!)))).map(publicRecord)
    }
  }

  async check(user: number, origin: Identity, id: string) {
    const s=await this.snapshot(user,origin)
    const r=(await this.ports.history(user,s.source.row)).find(x=>x.request_id===id && same(x.source,s.source))
    if(!r || (r.target && !s.targets.some(t=>same(t,r.target!)))) throw Error('denied')
    if(!pending(r) && r.phase!=='failed') return r
    let result=uncertain(r)
    let receipt:Receipt|undefined
    try {
      receipt=await this.ports.lookup(user,r)
      result=resolve(r,receipt,s.targets)
    } catch { /* No conclusive evidence. Never re-dispatch. */ }
    const fresh=await this.snapshot(user,origin)
    const endpoint=result.target??r.target
    if(!same(r.source,fresh.source) || (endpoint && !fresh.targets.some(t=>same(t,endpoint)))) throw Error('denied')
    if(r.phase==='failed') return r
    if(r.operation==='create' && receipt?.type==='session_created' && r.policy &&
      (r.policy!==s.policyRevision || r.policy!==fresh.policyRevision))result=failed(r,'changed')
    if(result.phase==='created' && receipt){
      const latest=resolve(r,receipt,fresh.targets)
      if(latest.phase!=='created')result=latest
      else if(latest.target?.revision!==result.target?.revision)result=uncertain(r)
    }
    return this.ports.save(user,r,result)
  }

  // A browser can retry the identical POST on a broken keep-alive socket.
  // Returning the existing result must never depend on the target still being
  // idle. Re-authorize the endpoints and match the entire submitted action.
  async submitHttp(user:number,a:Action){
    try{return await this.submit(user,a)}
    catch(error){
      if(!(error instanceof Error) || !['changed','denied'].includes(error.message))throw error
      const s=await this.snapshot(user,a.source)
      if(!s.handoff || !same(s.source,a.source))throw error
      const entry=(await this.ports.history(user,s.source.row)).find(r=>r.request_id===a.request_id)
      if(!entry?.submission || (entry.policy && entry.policy!==s.policyRevision) || entry.submission!==await previewDigest(JSON.stringify(a)) ||
        !same(entry.source,s.source) || (entry.target && !s.targets.some(t=>same(t,entry.target!))))throw error
      return entry
    }
  }

  async submit(user: number,a: Action) {
    if(process.env.POCKETCTL_PILOT_TRACE!=='1')return this.submitOnce(user,a)
    const start=performance.now()
    let stage='snapshot'
    const trace=(result:string)=>console.info('[handoff-submit]',JSON.stringify({
      at:Date.now(),stage,result,ms:Math.round(performance.now()-start),
    }))
    try {
      const result=await this.submitOnce(user,a,next=>{stage=next})
      trace(result.phase)
      return result
    } catch(error) {
      trace(error instanceof Error && ['changed','denied'].includes(error.message)?error.message:'unconfirmed')
      throw error
    }
  }

  private async submitOnce(user:number,a:Action,mark:(stage:string)=>void=()=>{}) {
    const s=await this.snapshot(user,a.source,a.operation==='deliver')
    mark('source')
    if(s.handoff!==true || !same(s.source,a.source) || a.source.revision!==s.source.revision ||
      !['execute','review'].includes(a.mode) || !/^[a-zA-Z0-9_-]{8,100}$/.test(a.request_id)) throw Error('denied')
    if(a.operation!=='deliver' && 'file_review' in a)throw Error('denied')
    mark('destination')
    const destination=a.operation==='create' ? s.create.find(g=>g.id===a.grant) :
      s.targets.find(t=>same(t,a.target) && t.revision===a.target.revision)
    if(!destination || !modes(destination).includes(a.mode) ||
      (destination.daemon_id!==s.source.daemon_id && a.cross_host!==true)) throw Error('denied')
    mark('preview')
    const record: Entry={source:identity(s.source),daemon_id:destination.daemon_id,operation:a.operation,
      phase:'waiting',request_id:a.request_id,mode:a.mode,refs:[]}
    if(s.policyRevision)record.policy=s.policyRevision
    const context:DispatchContext={source:identity(s.source),mode:a.mode,revision:s.policyRevision??''}
    if(s.source.pin || destination.pin)context.pins={origin:s.source.pin,destination:destination.pin}
    let dispatch: ()=>Promise<Receipt>
    if(a.operation==='create' && !('row' in destination)){
      context.grantId=destination.id
      if(destination.binding)record.binding=destination.binding
      dispatch=()=>this.ports.create(user,destination,a.mode,a.request_id,context)
    }else if(a.operation==='deliver' && 'row' in destination){
      if(a.confirmed!==true || !Array.isArray(a.selected) || typeof a.content!=='string'||!a.content.trim()||a.content.length>32000||
         !a.selected.length||a.selected.length>7 || (a.mode==='execute' && a.stopped_or_isolated!==true)) throw Error('denied')
      const parts=a.content.split(reviewFileMarker)
      if('file_review' in a || parts.length!==1){
        if(!s.fileReview || a.mode!=='review' || destination.daemon_id!==s.source.daemon_id ||
          parts.length!==2 || !parts[0].trim() || !parts[1] || !a.selected.some(m=>m.section==='done') ||
          typeof a.file_review?.version!=='string' || !/^[0-9a-f]{64}$/.test(a.file_review.version))throw Error('denied')
        // Preflight only. The dispatch port independently compares the entire
        // suffix to a fresh authorized host sample before issuing the ticket.
        let version
        try {version=JSON.parse(parts[1]).version} catch {throw Error('changed')}
        if(version!==a.file_review.version)throw Error('changed')
        context.fileVersion=version
      }
      record.confirmed_at=new Date().toISOString()
      record.preview_sha256=await previewDigest(a.content)
      record.target=identity(destination)
      context.target=identity(destination)
      record.runtime=destination.revision
      if(a.create_request_id){
        const history=await this.ports.history(user,s.source.row)
        const created=history.find(r=>r.request_id===a.create_request_id)
        if(created?.phase!=='created' || created.operation!=='create' ||
          history.some(r=>r.create_request_id===a.create_request_id) ||
          (created.policy && created.policy!==s.policyRevision) || !created.target||!same(created.target,destination)||created.mode!==a.mode ||
          created.target.revision!==destination.revision || !same(created.source,s.source) || (created.binding && created.binding!==destination.binding)) throw Error('changed')
        record.create_request_id=a.create_request_id
      }
      const seen=new Set<string>()
      record.refs=a.selected.map(({section,event_id})=>{
        if(!['goal','decisions','done','attempts','open','resources','next'].includes(section)) throw Error('changed')
        if(event_id===undefined){
          if(a.mode==='review') throw Error('denied')
          return {origin:'manual',section,material_id:crypto.randomUUID()}
        }
        if(typeof event_id!=='string'||!/^[1-9][0-9]{0,18}$/.test(event_id)||BigInt(event_id)>9223372036854775807n)
          throw Error('changed')
        if(seen.has(event_id))throw Error('changed')
        seen.add(event_id)
        const m=s.materials.find(x=>x.section===section&&x.event_id===event_id)
        if(!m) throw Error('changed')
        if(a.mode==='review' && section==='done' && !m.proof)throw Error('denied')
        return {origin:'event',section,event_id,turn_id:m.turn_id,request_id:m.request_id,...m.proof}
      })
      dispatch=()=>this.ports.send(user,destination,{type:'user_message',daemon_id:destination.daemon_id,
        session_id:destination.session_id,input_mode:'new_turn',content:a.content,msg_id:a.request_id,request_id:a.request_id},context)
    }else throw Error('denied')
    mark('claim')
    record.submission=await previewDigest(JSON.stringify(a))
    if(!await this.ports.claim(user,record,a.cursor)) throw Error('changed')
    // After the dispatch boundary a transport exception is ambiguous. Before
    // it there is no host action to recover, so never strand the source lock.
    mark('recheck')
    let enteredDispatch=false
    let result=uncertain(record)
    try {
      if(a.mode==='execute' && await this.ports.directory(user,destination).catch(()=>false)!==true) result=failed(record,'directory')
      else {
        const finals=record.refs.filter(ref=>ref.origin==='event' && ref.section==='done')
        const current=await this.snapshot(user,a.source,finals.length>0)
        if(finals.some(ref=>ref.origin==='event' && !current.materials.some(m=>m.section==='done' &&
          m.event_id===ref.event_id && m.turn_id===ref.turn_id && m.request_id===ref.request_id &&
          m.proof?.final_sha256===ref.final_sha256 && m.proof?.native_event_id===ref.native_event_id &&
          m.proof?.revision===ref.revision && m.proof?.source_turn_id===ref.source_turn_id)))
          return this.ports.save(user,record,failed(record,'changed'))
        const ready=a.operation==='create'
          ? current.create.some(g=>g.id===a.grant && g.daemon_id===destination.daemon_id &&
              g.cwd===destination.cwd && g.agent===destination.agent && modes(g).includes(a.mode))
          : current.targets.some(t=>same(t,a.target) && t.revision===a.target.revision && modes(t).includes(a.mode))
        if(current.policyRevision!==s.policyRevision || !current.handoff || !same(s.source,current.source) || s.source.revision!==current.source.revision || !ready)
          return this.ports.save(user,record,failed(record,'changed'))
        mark('dispatch')
        enteredDispatch=true
        const receipt=await dispatch()
        const immediate=resolve(record,receipt,[])
        if(immediate.phase==='failed')return this.ports.save(user,record,immediate)
        mark('receipt')
        const fresh=await this.snapshot(user,a.source)
        if(record.target && !fresh.targets.some(t=>same(t,record.target!))) throw Error('denied')
        result=resolve(record,receipt,fresh.targets)
      }
    } catch {
      if(!enteredDispatch)result=failed(record,'changed')
    }
    return this.ports.save(user,record,result)
  }
}

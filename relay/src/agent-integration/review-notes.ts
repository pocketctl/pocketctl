import { createHash } from 'node:crypto'
import type pg from 'pg'
import { readReviewWorkspace, type ReviewWorkspaceReader } from './review-workspace.js'
import { projectReviewFiles, type FileRead } from './review-files.js'
import { digest } from './im-repository.js'

export interface Endpoint { daemon_id:string; session_id:string; row:string; revision:string }
export interface ReviewDelivery {
  request_id:string; source:Endpoint; target:Endpoint; mode:string; operation:string; phase:string
  create_request_id?:string; daemon_id?:string; runtime?:string
  evidence?:string; confirmed_at?:string; preview_sha256?:string; received_turn_id?:string
  refs:{
    native_event_id?:string;source_turn_id?:string;revision?:number;final_sha256?:string
    origin:string;event_id?:string;section:string;turn_id?:string;request_id?:string;material_id?:string}[]
}
export interface Authorization {
  userId:number; record:ReviewDelivery; grant:string; version:string
  primary:string; reviewer:string; readOnly:boolean
}
export interface ReviewPorts {
  workspace?:ReviewWorkspaceReader
  // null means an ordinary delivery. A missing required pin or revoked
  // grant must throw. No external work is allowed in finalize.
  files?(db:pg.PoolClient,user:number,record:ReviewDelivery):Promise<FileRead|null>
  // Local transaction checks only. No host I/O or additional pool checkout.
  finalize?(db:pg.PoolClient,auth:Authorization):Promise<boolean>
  // Recheck the remote lease after a possibly blocking note write, before COMMIT.
  afterWrite?(db:pg.PoolClient,auth:Authorization):Promise<boolean>
  eventFence?(db:pg.PoolClient,auth:Authorization,turn:string):Promise<string>
  // Reload A's authenticated journal and both current Session grants under this transaction.
  authorize(db:pg.PoolClient,user:number,request:string):Promise<Authorization|null>
  // Must read the authenticated target echo, never rebuild text from source references.
  echo(db:pg.PoolClient,record:ReviewDelivery,auth?:Authorization,authorize?:()=>Promise<boolean>):Promise<(Omit<Endpoint,'revision'> & {
    msg_id:string;turn_id:string;text:string;identity?:string;source_turn_id?:string
  })|null>
  result(db:pg.PoolClient,record:ReviewDelivery,turn:string,auth?:Authorization,sourceTurn?:string,authorize?:()=>Promise<boolean>):Promise<{
    native_event_id?:string;version?:string;provider?:string
    outcome:'waiting'|'completed'|'result_unknown'|'failed'; reviewer:string; event_id:string
    turn_id:string; target_row:string; highImpact:boolean; text:string
  }|null>
}
export const reviewNoteSchema=`
CREATE TABLE IF NOT EXISTS pilot_review_notes(
  user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, request_id text NOT NULL,
  source_row text NOT NULL, scope_hash text NOT NULL, event_id text, note_hash text,
  state text NOT NULL CHECK(state IN ('result_unknown','stopped','human_review','confirmed')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), confirmed_at timestamptz,
  PRIMARY KEY(user_id,request_id)
)`

const id=(value?:string)=>typeof value==='string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value)<=9223372036854775807n
export function reviewAllowed(r:ReviewDelivery) {
  return r.operation==='deliver' && r.mode==='review' && r.phase==='accepted' &&
    ['native_ack','native_echo'].includes(r.evidence??'') && !!r.confirmed_at && Number.isFinite(Date.parse(r.confirmed_at)) &&
    /^[0-9a-f]{64}$/.test(r.preview_sha256??'') && Array.isArray(r.refs) && !!r.refs.length && r.refs.every(ref=>ref.origin==='event' && ref.material_id===undefined && id(ref.event_id)) &&
    !!r.target && r.source.row!==r.target.row && r.source.session_id!==r.target.session_id &&
    [r.source,r.target].every(p=>id(p.row) && !!p.daemon_id && !!p.session_id && !!p.revision)
}

// A note is a unique reference displayed in the source Session, never a new user_message.
// Reading it after restart rechecks both grants and resolves only the same answer.
export class ReviewNotes {
  constructor(private pool:pg.Pool, private ports:ReviewPorts) {}

  async lookup(user:number,request:string,sourceRow:string,confirmEvent?:string) {
    // The existing history adapters take a PoolClient but need only query.
    // Each SELECT releases its connection before any runtime or Git wait.
    const reader={query:this.pool.query.bind(this.pool)} as pg.PoolClient
    const auth=structuredClone(await this.ports.authorize(reader,user,request))
    if (!auth || auth.userId!==user || !auth.grant || !auth.version || !auth.primary || !auth.reviewer ||
        auth.reviewer===auth.primary || auth.readOnly!==true) throw Error('denied')
    const r=auth.record
    if (!request || r.request_id!==request || r.source.row!==sourceRow || !reviewAllowed(r)) throw Error('denied')
    const t=r.target
    const fingerprint=(a:Authorization)=>digest(a.userId,a.grant,a.version,a.primary,a.reviewer,a.readOnly,a.record)
    const initial=fingerprint(auth)
    const authorize=async()=>{
      const current=await this.ports.authorize(reader,user,request)
      return !!current && fingerprint(current)===initial
    }
    const sample=async()=>{
      const echo=structuredClone(await this.ports.echo(reader,r,auth,authorize))
      if (!echo && confirmEvent===undefined) return {echo,answer:null}
      if (!echo || echo.msg_id!==request || echo.row!==t.row || echo.session_id!==t.session_id ||
          echo.daemon_id!==t.daemon_id || !echo.turn_id || (r.received_turn_id && r.received_turn_id!==echo.turn_id) ||
          createHash('sha256').update(echo.text).digest('hex')!==r.preview_sha256) throw Error('unconfirmed')
      const answer=await this.ports.result(reader,r,echo.turn_id,auth,echo.source_turn_id,authorize)
      return {echo,answer:structuredClone(answer)}
    }
    const readFiles=async(echo:{text:string}|null)=>{
      if (!this.ports.files) return null
      const data=await this.ports.files(reader,user,structuredClone(r))
      if (data===null) return null
      if (!this.ports.finalize || !this.ports.eventFence) throw Error('denied')
      return projectReviewFiles(auth,data,echo?createHash('sha256').update(echo.text).digest('hex'):null)
    }
    const first=await sample()
    const turn=first.echo?.turn_id??r.received_turn_id??''
    const fence=await this.ports.eventFence?.(reader,auth,turn)
    const originalFiles=await readFiles(first.echo)
    const workspace=first.answer?.outcome==='completed'
      ?await readReviewWorkspace(reader,user,r,this.ports.workspace):undefined
    if (!await authorize()) throw Error('denied')
    const {echo,answer}=await sample()
    if (digest(first.echo,first.answer)!==digest(echo,answer)) throw Error('reconcile')
    const files=await readFiles(echo)
    if (digest(originalFiles)!==digest(files) || (files && workspace && workspace.basis!=='material_only'))
      throw Error('changed')
    if (files && confirmEvent!==undefined && files.status==='unknown') throw Error('unconfirmed')
    if (!await authorize() || fingerprint(auth)!==initial) throw Error('denied')

    const db=await this.pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(71426,$1)',[user])
      const args=[user,request]
      const prior=(await db.query(`SELECT * FROM pilot_review_notes WHERE user_id=$1 AND request_id=$2 FOR UPDATE`,args)).rows[0]
      if (this.ports.eventFence && fence!==await this.ports.eventFence(db,auth,turn)) throw Error('changed')
      if (this.ports.finalize) {
        if (!await this.ports.finalize(db,auth)) throw Error('denied')
      } else {
        // Legacy independent ports still owe an in-transaction authorization.
        const last=await this.ports.authorize(db,user,request)
        if (!last || fingerprint(last)!==initial) throw Error('denied')
      }
      if (!echo) {
        if (prior) throw Error('changed')
        await db.query('COMMIT')
        return {state:'result_unknown',source_row:sourceRow,request_id:request,decision:'human' as const,note:undefined}
      }
      const base=digest(initial,echo.turn_id,echo.identity)
      // Preserve the historical hash for material and multi-repo deliveries.
      const scope=files?digest(base,'files',files.reviewed_version):base
      if (prior && (prior.scope_hash!==scope || prior.source_row!==sourceRow)) throw Error('changed')
      let state='result_unknown'
      if (answer && (answer.target_row!==t.row || answer.turn_id!==echo.turn_id ||
          answer.reviewer!==auth.reviewer || answer.highImpact!==false || answer.outcome==='failed')) state='stopped'
      else if (answer?.outcome==='completed' && id(answer.event_id) && answer.text.trim()) state='human_review'
      else if (answer?.outcome==='waiting') state='waiting'
      const version=digest(scope,answer?.event_id,answer?.native_event_id,answer?.version,answer?.text)
      if (prior?.state==='stopped') state='stopped'
      if (prior?.event_id && (state!=='human_review' || prior.event_id!==answer?.event_id ||
          prior.note_hash!==version)) throw Error('reconcile')
      if (confirmEvent!==undefined && (!prior?.event_id || confirmEvent!==prior.event_id)) throw Error('stale')
      const note=state==='human_review' ? answer : null
      if (note && (confirmEvent || prior?.confirmed_at)) state='confirmed'
      // The acknowledgement is for the opinion, never for a mutable CI result.
      const stored=state==='waiting'?'result_unknown':state
      if (prior?.state!==stored) {
        await db.query(`INSERT INTO pilot_review_notes(user_id,request_id,source_row,scope_hash,event_id,note_hash,state,confirmed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7='confirmed' THEN now() END)
        ON CONFLICT(user_id,request_id) DO UPDATE SET state=excluded.state,event_id=excluded.event_id,
          note_hash=excluded.note_hash,confirmed_at=COALESCE(pilot_review_notes.confirmed_at,excluded.confirmed_at)`,
        [...args,sourceRow,scope,note?.event_id??null,note?version:null,stored])
        if (this.ports.afterWrite && !await this.ports.afterWrite(db,auth)) throw Error('denied')
      }
      await db.query('COMMIT')
      return {state,source_row:sourceRow,request_id:request,decision:'human' as const,
        ...(note?{note:{event_id:note.event_id,text:note.text,reviewer:note.provider??auth.reviewer,
          target:{row:t.row,session_id:t.session_id,daemon_id:t.daemon_id},
          version,workspace:files?undefined:workspace,files:files??undefined,native_event_id:note.native_event_id,turn_id:echo.turn_id}}:{})}
    } catch (err) { await db.query('ROLLBACK');throw err }
    finally { db.release() }
  }
}

import {createHash} from 'node:crypto'
import type pg from 'pg'
import {isDeepStrictEqual} from 'node:util'
import type {Entry} from '../session-handoff/service.js'
import {authorize} from '../session-progress/history.js'
import {verifyReviewDispatch,type DispatchLive,type DispatchPin} from './review-dispatch.js'

// Whitelist persisted attributes. In particular, don't serialize body,
// observations, host enrollment secrets or private paths from live samples.
function binding(p:DispatchPin,submission:string,state:'issued'|'closed'|'authorized',fence:string){
  const end=({daemon_id,session_id,row,revision,connection,generation,proof}:DispatchPin['source'])=>
    ({daemon_id,session_id,row,revision,connection,generation,proof})
  return {remoteDispatch:{state,fence,submission,user:p.user,request_id:p.request_id,grant:p.grant,
    expires:p.expires,version:p.version,preview_sha256:p.preview_sha256,
    source:end(p.source),target:end(p.target)}}
}

// Preserve the exact journal and selected event row versions across both
// steps without reading cold bodies or restoring edited-out text.
async function sourceFence(db:pg.PoolClient,user:number,r:Entry){
  const ids=r.refs.map(m=>m.origin==='event'?m.event_id:null)
  const rows=await db.query(`SELECT id::text,xmin::text AS version,event_type FROM events
    WHERE user_id=$1 AND session_id=$2 AND id=ANY($3::bigint[]) AND NOT owner_retired
      AND effect_status IN ('completed','none')
      AND COALESCE(COALESCE(payload,body_header)->>'secret','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'redacted','false')='false'
      AND COALESCE(COALESCE(payload,body_header)->>'actor_scope','root')='root'
      AND COALESCE(COALESCE(payload,body_header)->>'agent_id','')=''
      AND COALESCE(COALESCE(payload,body_header)->>'is_subagent','false')='false'
      AND public.native_session_authority(logical_source_session_id,$1,NULL)
        @> jsonb_build_object('state','current','sessionId',$2::text)
    ORDER BY events.id FOR SHARE`,[user,r.source.session_id,ids])
  if(rows.rowCount!==ids.length||!r.refs.every((ref,i)=>rows.rows.some(h=>
    h.id===ids[i]&&h.event_type===(ref.section==='goal'?'user_text':'agent_text'))))return ''
  return createHash('sha256').update(JSON.stringify([r,rows.rows])).digest('hex')
}

async function registered(db:pg.PoolClient,p:DispatchPin){
  const rows=await db.query(`SELECT s.id::text AS row,s.session_id,s.daemon_id,d.registration_id
    FROM sessions s JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
    WHERE s.user_id=$1 AND s.id IN ($2,$3) AND s.control_mode='managed'
      AND s.agent_type='codex' AND d.status='online'
    ORDER BY s.id FOR SHARE OF s,d`,[p.user,p.source.row,p.target.row])
  if(rows.rowCount!==2)return false
  for(const [end,source] of [[p.source,'terminal'],[p.target,'daemon']] as const){
    const owned=await authorize(db,p.user,end.session_id,end.daemon_id)
    if(!owned||String(owned.id)!==end.row||owned.managed_by_team||owned.source!==source||
       !rows.rows.some(r=>r.row===end.row&&r.session_id===end.session_id&&r.daemon_id===end.daemon_id&&
         r.registration_id===end.connection))return false
  }
  const prior=await db.query(`SELECT 1 FROM events WHERE session_id=$1 AND
    (event_type IN ('user_text','agent_text') OR COALESCE(payload,body_header)->>'request_id'=$2
     OR COALESCE(payload,body_header)->>'msg_id'=$2) LIMIT 1`,[p.target.session_id,p.request_id])
  return !prior.rowCount
}

// Only from the original claim or authenticated final challenge. Sample both
// hosts BEFORE entry. current() synchronously checks the sample's leases,
// policy, registration and challenge validity, with no network or pool calls.
// Never retry on a false result or an exception (including uncertain COMMIT).
export async function advanceReviewDispatch(pool:pg.Pool,stage:'issue'|'consume',pin:DispatchPin,
  live:DispatchLive,current:()=>boolean):Promise<boolean>{
  if(stage!=='issue'&&stage!=='consume')return false
  const p=structuredClone(pin),sample=structuredClone(live)
  const db=await pool.connect()
  try{
    await db.query("BEGIN; SET LOCAL lock_timeout='300ms'; SET LOCAL statement_timeout='1000ms'")
    const keys=[p.user,p.request_id,p.source.row]
    const {rows:[row]}=await db.query(`SELECT record,runtime_binding FROM session_handoffs
      WHERE user_id=$1 AND request_id=$2 AND source_row=$3 AND workspace_pin IS NULL AND file_pin IS NULL
      FOR UPDATE`,keys)
    const r=row?.record
    const previous=row?.runtime_binding?.remoteDispatch?.fence
    if(!r?.submission||!isDeepStrictEqual(row.runtime_binding,
      stage==='issue'?null:binding(p,r.submission,'issued',previous))){
      await db.query('ROLLBACK')
      return false
    }
    const valid=()=>{
      try{verifyReviewDispatch(p,r,sample,Date.now());return current()===true}
      catch{return false}
    }
    const fence=valid()&&await registered(db,p)?await sourceFence(db,p.user,r):''
    const ok=!!fence&&(stage==='issue'||fence===previous)&&valid()
    const save=(state:'issued'|'authorized'|'closed')=>db.query(`UPDATE session_handoffs
      SET runtime_binding=$4 WHERE user_id=$1 AND request_id=$2 AND source_row=$3`,
      [...keys,binding(p,r.submission,state,fence)])
    if(ok)await save(stage==='issue'?'issued':'authorized')
    const allow=ok&&valid()
    if(!allow)await save('closed')
    await db.query('COMMIT')
    // If the lease changed during commit, retain the spent reservation.
    // Even 'authorized' is not evidence of delivery or native execution.
    return allow&&valid()
  }catch(e){
    await db.query('ROLLBACK').catch(()=>{})
    throw e
  }finally{db.release()}
}

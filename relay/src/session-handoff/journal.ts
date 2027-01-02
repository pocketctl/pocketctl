import type pg from 'pg'
import { readSessionCreateResult } from '../session-create-result.js'
import { readMessageReceipts } from '../session-message-receipts.js'
import { verifiesInput } from './native.js'
import { EVENT_BODY_COLUMNS, hydratePostgresEventRows, withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { previewDigest, type Ports } from './service.js'

// Schema and rollout belong to the integration owner. No startup DDL.
export function handoffJournal(pool: pg.Pool): Pick<Ports,'history'|'claim'|'save'|'lookup'> {
  return {
    async history(userId,row){
      const result=await pool.query(`SELECT record FROM session_handoffs
        WHERE user_id=$1 AND source_row=$2 ORDER BY seq DESC`,[userId,row])
      return result.rows.map(x=>x.record)
    },
    async claim(userId,entry,cursor){
      // A second tab may have a different request ID and arrive after the
      // first receipt is final. Serialize against the source, then read a new
      // statement snapshot even if the previous writer committed while waiting.
      const client=await pool.connect()
      try{
        await client.query('BEGIN')
        const row=await client.query(`SELECT id FROM sessions WHERE user_id=$1 AND id=$2
          AND session_id=$3 AND daemon_id=$4 FOR UPDATE`,
          [userId,entry.source.row,entry.source.session_id,entry.source.daemon_id])
        const last=await client.query(`SELECT request_id FROM session_handoffs
          WHERE user_id=$1 AND source_row=$2 ORDER BY seq DESC LIMIT 1`,[userId,entry.source.row])
        if(!row.rowCount || (cursor!==undefined || last.rowCount) &&
           cursor!==await previewDigest(last.rows[0]?.request_id??'')){
          await client.query('ROLLBACK')
          return false
        }
        const result=await client.query(`INSERT INTO session_handoffs(user_id,source_row,request_id,record)
          SELECT $1,$2,$3,$4
          WHERE NOT EXISTS (SELECT 1 FROM quota_reservations WHERE user_id=$1 AND request_id=$3)
            AND NOT EXISTS (SELECT 1 FROM session_message_admissions WHERE user_id=$1 AND request_id=$3)
            AND NOT EXISTS (SELECT 1 FROM events WHERE user_id=$1 AND session_id=$5
              AND (COALESCE(payload,body_header)->>'request_id'=$3 OR COALESCE(payload,body_header)->>'msg_id'=$3
              OR COALESCE(payload,body_header)->>'event_id'='native-input:' || $3))
          ON CONFLICT DO NOTHING`,[userId,entry.source.row,entry.request_id,entry,entry.target?.session_id??null])
        await client.query('COMMIT')
        return result.rowCount===1
      }catch(error){
        await client.query('ROLLBACK').catch(()=>{})
        throw error
      }finally{client.release()}
    },
    async save(userId,old,next){
      const keys=[userId,old.source.row,old.request_id]
      const updated=await pool.query(`UPDATE session_handoffs SET record=$5
        WHERE user_id=$1 AND source_row=$2 AND request_id=$3 AND record=$4
        AND record->>'phase' IN ('waiting','result_unknown') RETURNING record`,[...keys,old,next])
      if(updated.rowCount===1) return updated.rows[0].record
      // A simultaneous lookup may have finished first. Never overwrite a final receipt.
      const existing=await pool.query(`SELECT record FROM session_handoffs
        WHERE user_id=$1 AND source_row=$2 AND request_id=$3`,keys)
      if(!existing.rowCount) throw Error('changed')
      return existing.rows[0].record
    },
    async lookup(userId,r){
      const {request_id,daemon_id}=r
      if(r.operation==='create'){
        const result=await readSessionCreateResult(pool,{userId,daemonId:daemon_id,requestId:request_id,projectId:null})
        if(!result) throw Error('unconfirmed')
        if(result.type==='session_create_failed' && result.retryable===false &&
           !['quota_reservation_binding_conflict','session_unavailable','native_session_create_uncertain','duplicate_request'].includes(result.reason))
          return {...result,status:'definitive_failure'}
        return result
      }
      if(!r.target) throw Error('changed')
      const {session_id}=r.target
      const [receipt]=await readMessageReceipts(pool,userId,session_id,[request_id])
      if(!receipt || receipt.request_id!==request_id) throw Error('unconfirmed')
      if(receipt.reason==='evidence_conflict')
        return {...receipt,type:'user_message_receipt',daemon_id,session_id}
      // The common lookup projects the request ID, not the native message
      // identity. A Codex user_text may survive without a separate v2 receipt.
      const echo=receipt.evidence==='native_echo' && receipt.status==='accepted'
      // An ACK can coexist with a native input. In that case do not ignore
      // contradictory bytes, ownership or native turn just because ACK is newer.
      if(receipt.status==='accepted' && r.preview_sha256 && receipt.turn_id){
        const rows=await pool.query(`SELECT id::text,session_id,event_type,payload,created_at,${EVENT_BODY_COLUMNS}
          FROM events WHERE session_id=$1 AND user_id=$2 AND NOT owner_retired
            AND event_type='user_text' AND effect_status IN ('completed','none')
            AND (COALESCE(payload,body_header)->>'request_id'=$3 OR COALESCE(payload,body_header)->>'msg_id'=$3
              OR COALESCE(payload,body_header)->>'event_id'='native-input:' || $3)
            AND EXISTS(SELECT 1 FROM sessions s WHERE s.id=$4 AND s.session_id=$1 AND s.user_id=$2
              AND s.daemon_id=$5 AND s.agent_type='codex' AND s.control_mode='managed')
          LIMIT 2`,[session_id,userId,request_id,r.target.row,daemon_id])
        if(rows.rowCount){
          if(rows.rowCount!==1)throw Error('unconfirmed')
          const [input]=await withSessionHistoryScope({userId},()=>hydratePostgresEventRows(pool,session_id,rows.rows))
          const p=input?.payload
          if(!p || p.agent_id || (p.actor_scope??'root')!=='root' || p.is_subagent || p.secret || p.redacted ||
            (p.daemon_id!=null && p.daemon_id!==daemon_id) ||
            (p.session_id && p.session_id!==session_id) ||
            !verifiesInput(session_id,request_id,receipt.turn_id,r.preview_sha256,p))throw Error('unconfirmed')
          if(echo)return {...receipt,type:'user_message_receipt',daemon_id,session_id,msg_id:p.msg_id,verifiedEcho:true}
        }
      }
      if(echo)throw Error('unconfirmed')
      const match=await pool.query(`SELECT e.payload->>'msg_id' AS msg_id FROM events e
        JOIN sessions s ON s.session_id=e.session_id AND s.user_id=e.user_id
        WHERE e.user_id=$1 AND s.id=$2 AND e.session_id=$3 AND s.daemon_id=$4
          AND NOT e.owner_retired AND e.effect_status IN ('completed','none')
          AND e.payload->>'request_id'=$5 AND e.payload->>'msg_id'=$5
          AND e.payload->>'receipt_version'='2'
          AND COALESCE(e.payload->>'agent_id','')='' AND COALESCE(e.payload->>'actor_scope','root')='root'
          AND COALESCE(e.payload->>'session_id',$3)=$3 AND COALESCE(e.payload->>'daemon_id',$4)=$4
          AND COALESCE(e.payload->>'is_subagent','')<>'true'
          AND e.payload->>'turn_id' IS NOT DISTINCT FROM $6::text
          AND e.event_type='user_message_receipt' AND e.payload->>'evidence'=$7 AND e.payload->>'status'=$8
        LIMIT 1`,[userId,r.target.row,session_id,daemon_id,request_id,receipt.turn_id,receipt.evidence,receipt.status])
      if(!match.rowCount)throw Error('unconfirmed')
      return {...receipt,type:'user_message_receipt',daemon_id,session_id,msg_id:match.rows[0].msg_id}
    }
  }
}

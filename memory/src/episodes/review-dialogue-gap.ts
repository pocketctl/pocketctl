import type pg from 'pg'
import {prepareLifecycleTurn} from '../curation/prepare-lifecycle-turn.js'
import {lockCurationAuthority,readCurationPolicy} from '../curation/policy.js'
import {withTransaction} from '../db.js'
import {DialogueReadDisposition, prepareDialogue} from './turn-dialogue.js'

export interface ReviewedTurn {
  installationId: string
  session: string
  turn: string
  generation: string
}

type DialogueReviewResult =
  | {state:'verified';members:string;admitted:number;excluded:number}
  | {state:'queued';generation:string;jobId:string}
  | {state:'excluded';reason:string}
  | {state:'source_changed'|'no_current_gap'}

const currentReceipt = `
  SELECT r.status,r.reason,r.job_id,r.claim_epoch FROM memory_dialogue_turns t
  JOIN memory_dialogue_compile_receipts r ON (r.installation_id,r.session_id,r.turn_id,r.generation)
    =(t.installation_id,t.session_id,t.turn_id,t.requested_generation)
  WHERE (t.installation_id,t.session_id,t.turn_id,t.requested_generation)=($1,$2,$3,$4)
    AND (r.status='input_gap' AND r.reason IN ('final_message_unconfirmed','message_incomplete','prompt_unavailable')
      OR r.status='not_admitted' AND r.reason='provenance_unknown')
    AND shared.uses_turn_dialogue(t.installation_id)
    AND NOT EXISTS (SELECT FROM memory_session_tombstones z WHERE z.installation_id=t.installation_id AND z.session_id=t.session_id)
    AND EXISTS (SELECT FROM memory_curation_policies p WHERE p.installation_id=t.installation_id AND p.mode='enabled')`

// Inspect one named generation with the same source and assembly checks as the
// worker. A new generation preserves the old gap receipt across retries and GC.
export async function reviewDialogueGap(pool: pg.Pool, key: ReviewedTurn, expectedMembers?: string): Promise<DialogueReviewResult> {
  const {installationId,session,turn,generation}=key
  if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(installationId) ||
      !session || !turn || session.length>1024 || turn.length>1024 ||
      !/^[1-9]\d{0,18}$/.test(generation) || BigInt(generation)>9223372036854775807n ||
      (expectedMembers!==undefined && !/^[a-f0-9]{64}$/.test(expectedMembers))) throw Error('invalid_dialogue_review_key')
  const args=[installationId,session,turn,generation]
  const receipt=(await pool.query(currentReceipt,args)).rows[0]
  if (!receipt) return {state:'no_current_gap'}
  let input: Awaited<ReturnType<typeof prepareDialogue>>
  try { input=await prepareDialogue(pool,installationId,session,turn) }
  catch(error) {
    if(error instanceof DialogueReadDisposition) return {state:'excluded',reason:error.reason}
    throw error
  }
  const admission=prepareLifecycleTurn({installationId,sessionId:session,turnId:turn,events:input.events})
  if (receipt.status==='not_admitted' && !admission.members.length) return {state:'excluded',reason:'provenance_unknown'}
  const members=input.ref.members
  if (expectedMembers!==undefined && members!==expectedMembers) return {state:'source_changed'}
  return withTransaction<DialogueReviewResult>(pool,async c=>{
    await c.query("SET LOCAL statement_timeout='4s';SET LOCAL lock_timeout='500ms'")
    if(expectedMembers===undefined){
      await c.query('SET TRANSACTION READ ONLY')
    }else{
      await lockCurationAuthority(c,installationId)
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('purge:session:'||$1||':'||$2,0)),
        pg_advisory_xact_lock(hashtextextended('purge:installation:'||$1,0))`,[installationId,session])
      const policy=await readCurationPolicy(c,installationId,'enabled')
      if(!policy||policy==='source_denied'||policy.mode!=='enabled') return {state:'excluded',reason:'policy_changed'}
    }
    // The normal commit check takes both the source fence and the turn lock.
    await input.assertCurrent(c,{forCommit:expectedMembers!==undefined})
    const latest=(await c.query(currentReceipt+(expectedMembers===undefined?'':' FOR UPDATE OF t,r NOWAIT'),args)).rows[0]
    if(!latest || latest.job_id!==receipt.job_id || latest.claim_epoch!==receipt.claim_epoch || latest.reason!==receipt.reason) return {state:'no_current_gap'}
    if(expectedMembers===undefined) return {state:'verified',members,admitted:admission.members.length,excluded:admission.excluded}
    const next=(await c.query(`UPDATE memory_dialogue_turns SET requested_generation=nextval('memory.memory_dialogue_generation_seq'),
      requested_at=clock_timestamp() WHERE (installation_id,session_id,turn_id,requested_generation)=($1,$2,$3,$4)
      RETURNING requested_generation`,args)).rows[0].requested_generation as string
    // Expired ordinary jobs can already have been collected. A fresh UUID in
    // that case keeps old job/claim identities disjoint in the execution ledger.
    const queued=await c.query(`INSERT INTO memory_jobs AS j(job_id,installation_id,job_type,idempotency_key,priority,payload)
      VALUES(gen_random_uuid(),$1,'compile_episode','dialogue:'||encode(sha256(convert_to(jsonb_build_array($2::text,$3::text)::text,'UTF8')),'hex'),
        81,jsonb_build_object('dialogue_session',$2::text,'turn',$3::text,'dialogue_generation',$5::text,'failure_recovery',true))
      ON CONFLICT(installation_id,job_type,idempotency_key) DO UPDATE SET state='pending',payload=excluded.payload,
        priority=excluded.priority,available_at=clock_timestamp(),attempts=0,last_error_code=NULL,claimed_by=NULL,claim_expires_at=NULL,completed_at=NULL
      WHERE j.job_id=$6 AND j.claim_epoch=$7 AND j.state='completed' AND j.payload->>'dialogue_generation'=$4::text
        AND j.payload->>'dialogue_session'=$2 AND j.payload->>'turn'=$3 RETURNING job_id`,[...args,next,receipt.job_id,receipt.claim_epoch])
    if(!queued.rowCount) throw Error('dialogue_job_changed')
    return {state:'queued',generation:next,jobId:queued.rows[0].job_id}
  })
}

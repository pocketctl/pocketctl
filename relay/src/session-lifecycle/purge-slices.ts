import type pg from 'pg'
import { captureSessionInboxUsage, deleteSessionInTransaction, lockSessionMaterializationFence, nativeSessionFenceSet, prepareSessionDeletionUsage } from '../db.js'
import {lockPurgeIngress} from '../ingress/deleted-sessions.js'
import { extensionModeFromEnv } from '../extensions/config.js'
import {deletePhysicalPage, drainArchiveChunkPage, stages, type Stage} from './purge-pages.js'
import {legacyUsagePage} from './legacy-usage-pages.js'
import { recordSessionUsageRevocation, revokeOrDeferSessionUsage } from './usage-retention.js'
import { LifecycleJobRepository, type LifecycleJob } from './repository.js'
import { observeChunkPage, type ChunkPageTiming } from './purge-diagnostics.js'

import {acquirePurgePage, purgeTransaction} from './purge-transaction.js'
export {acquirePurgePage, purgeTransaction} from './purge-transaction.js'

type DeleteOptions=Parameters<typeof prepareSessionDeletionUsage>[4]
interface AcceptedScope {
  sessionId:string; userId:number; daemonId:string|null; activityEpoch:string; historicalIds:string[]
}

const PAGE_LIMIT = 100
// Both event and document FKs run a check for every deleted chunk.
const ARCHIVE_CHUNK_LIMIT = 25
// Called under the already verified component/user/alias fences. Everything
// needed after native authority starts returning 'deleted' is saved here.
export async function sealPurge(db:pg.PoolClient,operation:LifecycleJob,scope:AcceptedScope,options:DeleteOptions){
  await lockPurgeIngress(db,[scope.sessionId,...scope.historicalIds])
  const state=await db.query(`UPDATE sessions SET content_state='deleting',cooling_operation_id=NULL
    WHERE session_id=$1 AND user_id=$2 AND daemon_id IS NOT DISTINCT FROM $3::varchar AND activity_epoch=$4
      AND content_state NOT IN ('deleting','deleted') RETURNING session_id`,
    [scope.sessionId,scope.userId,scope.daemonId,scope.activityEpoch])
  if(!state.rowCount)throw Error('purge scope changed before admission')
  await db.query(`INSERT INTO session_lifecycle_purge_progress(operation_id,daemon_id,historical_ids,delete_options,legacy_usage)
    VALUES($1,$2,$3,$4::jsonb,CASE WHEN $2::varchar IS NULL THEN '{}'::jsonb END)`,[operation.operationId,scope.daemonId,scope.historicalIds,
      JSON.stringify({writeUsageFacts:!!options.writeUsageFacts,usageFactsAuthoritative:!!options.usageFactsAuthoritative,
        extensionMode:options.extensionMode??extensionModeFromEnv()})])
  await recordSessionUsageRevocation(db,scope.sessionId,scope.historicalIds,scope.userId,!!options.writeUsageFacts)
  await db.query(`INSERT INTO deleted_sessions(session_id) SELECT unnest($1::varchar[]) ON CONFLICT DO NOTHING`,
    [[scope.sessionId,...scope.historicalIds]])
}

// Manual deletion uses the same resumable body cleanup, independently of an
// automatic maintenance slot. The caller authorizes only this one session.
export async function acceptManualPurge(db:pg.PoolClient,scope:AcceptedScope,options:DeleteOptions):Promise<void>{
  const jobs=new LifecycleJobRepository(db)
  const op=await jobs.enqueue({sessionId:scope.sessionId,userId:scope.userId,action:'purge',
    activityEpoch:scope.activityEpoch,policyVersion:'session-lifecycle-v3'})
  if((await db.query('SELECT 1 FROM session_lifecycle_purge_progress WHERE operation_id=$1',[op.operationId])).rowCount)return
  await sealPurge(db,op,scope,options)
  await db.query(`UPDATE session_lifecycle_jobs SET state='partial',lease_token=NULL,lease_owner=NULL,lease_until=NULL,
    result='{"reason":"purge_page_pending"}',next_attempt_at=clock_timestamp(),updated_at=clock_timestamp() WHERE operation_id=$1`,[op.operationId])
}

export function purgeRetryDelay(failures:number):number{
  const base=failures<=1?60_000:failures===2?300_000:1_800_000
  return base+Math.floor(Math.random()*base/10)
}

// Only a committed bulk page can request an earlier wake. The durable job
// remains partial until the external receipts are reconciled.
export async function runAcceptedPurge(pool:pg.Pool,lease:LifecycleJob):Promise<boolean>{
  let stage:Stage|undefined, pageSize=PAGE_LIMIT
  let archiveStep:'archive_chunks'|'archive_manifest'|undefined
  let chunkTiming:ChunkPageTiming|undefined
  let atomicLegacyUsage=false
  let deferredThrough:string|undefined
  let lastInboxId:string|undefined
  let inboxCount=0
  try {
    const more=await purgeTransaction(pool,async (db,remainingMs)=>{
      const jobs=new LifecycleJobRepository(db)
      if(!await acquirePurgePage(db)){
        await jobs.finish(lease,'partial',{reason:'purge_page_busy'},1_000);return
      }
      // Match admission lock order: session fences/row before job lease.
      for(const id of await nativeSessionFenceSet(db,[lease.sessionId]))await lockSessionMaterializationFence(db,id)
      const scope=(await db.query(`SELECT p.daemon_id,p.historical_ids,p.delete_options,p.stage,p.page_size,p.legacy_usage,p.inbox_cursor,p.inbox_single_until,p.inbox_deferred,p.inbox_retry_round,p.inbox_error FROM session_lifecycle_purge_progress p
        JOIN session_lifecycle_jobs j USING(operation_id) JOIN sessions s ON s.session_id=j.session_id
        WHERE j.operation_id=$1 AND j.state='running' AND j.lease_owner=$2 AND j.lease_token=$3 AND j.attempt=$4
          AND j.lease_until>clock_timestamp() AND s.content_state='deleting' AND s.activity_epoch=j.activity_epoch
          AND s.user_id=j.user_id AND (s.daemon_id IS NOT DISTINCT FROM p.daemon_id OR s.daemon_id IS NULL
            OR EXISTS(SELECT 1 FROM daemons d WHERE d.daemon_id=s.daemon_id AND d.user_id=j.user_id))
          AND EXISTS(SELECT 1 FROM deleted_sessions d WHERE d.session_id=s.session_id) FOR UPDATE OF s,j,p`,
        [lease.operationId,lease.leaseOwner,lease.leaseToken,lease.attempt])).rows[0]
      if(!scope)throw Error('purge checkpoint or lease unavailable')
      stage=scope.stage as Stage
      if(!stages.includes(stage))throw Error('unknown purge checkpoint')
      pageSize=scope.page_size
      const args=[lease.operationId]
      if(stage==='finish' && scope.inbox_deferred){
        // The rest of this session has drained. Revisit just the held inputs
        // after a cooldown, one at a time so a bad input cannot pin its peers.
        await db.query(`UPDATE session_lifecycle_purge_progress SET stage='inbox',inbox_cursor=0,
          inbox_deferred=false,inbox_retry_round=inbox_retry_round+1 WHERE operation_id=$1`,args)
        if(!await jobs.finish(lease,'partial',{reason:'inbox_accounting_deferred',sqlstate:scope.inbox_error},
          purgeRetryDelay(scope.inbox_retry_round+1)))throw Error('expired purge lease')
        return
      }
      if(stage==='finish'){
        // Existing jobs already checkpointed at finish must take this path too.
        const manifest=(await db.query(`SELECT manifest_id,state,pg_backend_pid() AS backend_pid,
          transaction_timestamp()::text AS tx_start FROM session_archive_manifests
          WHERE user_id=$1 AND session_id=ANY($2::text[]) ORDER BY manifest_id LIMIT 1 FOR UPDATE`,
          [lease.userId,[lease.sessionId,...scope.historical_ids]])).rows[0]
        if(manifest){
          // The event and document FK probes here are equality checks on one
          // manifest or chunk. After pruning, stale statistics can still
          // predict many live references. Replan using the existing B-trees.
          await db.query(`SET LOCAL plan_cache_mode=force_custom_plan; SET LOCAL enable_seqscan=off;
            SET LOCAL enable_bitmapscan=off; SET LOCAL jit=off`)
          let removed=0
          // Keep in-flight uploads and their object journal atomic.
          if(manifest.state!=='uploading'){
            archiveStep='archive_chunks'
            pageSize=Math.min(pageSize,ARCHIVE_CHUNK_LIMIT)
            const finishTiming=observeChunkPage(pool,manifest.backend_pid,manifest.tx_start,remainingMs)
            try{
              removed=await drainArchiveChunkPage(db,manifest.manifest_id,lease.sessionId,pageSize)
            }finally{
              chunkTiming=finishTiming()
            }
          }
          if(removed===0){
            archiveStep='archive_manifest'
            chunkTiming=undefined
            pageSize=scope.page_size
            await db.query('DELETE FROM session_archive_manifests WHERE manifest_id=$1',[manifest.manifest_id])
          }
          await db.query('UPDATE session_lifecycle_purge_progress SET consecutive_failures=0 WHERE operation_id=$1',args)
          if(!await jobs.finish(lease,'partial',{reason:'purge_page_pending',stage:archiveStep,
            ...(chunkTiming && {page_size:pageSize,removed,...chunkTiming})},0))throw Error('expired purge lease')
          return true
        }
        await deleteSessionInTransaction(db,lease.sessionId,{...scope.delete_options,completedPurgePages:{historicalIds:scope.historical_ids}})
        const journal=await db.query('UPDATE session_lifecycle_deletions SET operation_id=$2 WHERE session_id=$1 AND user_id=$3 RETURNING session_id',
          [lease.sessionId,lease.operationId,lease.userId])
        if(!journal.rowCount)throw Error('missing deletion journal')
        await db.query('DELETE FROM session_lifecycle_purge_progress WHERE operation_id=$1',args)
        if(!await jobs.finish(lease,'partial',{reason:'external_cleanup_pending'},86_400_000))throw Error('expired purge lease')
        return
      }
      let advance=true
      if(stage==='usage'){
        if(scope.legacy_usage){
          advance=await legacyUsagePage(db,lease,scope.daemon_id,scope.legacy_usage,pageSize,!scope.delete_options.usageFactsAuthoritative)
          if(advance)await revokeOrDeferSessionUsage(db,lease.sessionId,scope.historical_ids,lease.userId,!!scope.delete_options.writeUsageFacts)
        }else{
          atomicLegacyUsage=!(scope.delete_options.usageFactsAuthoritative && scope.delete_options.writeUsageFacts)
          await prepareSessionDeletionUsage(db,lease.sessionId,scope.historical_ids,lease.userId,{...scope.delete_options,acceptedDaemonId:scope.daemon_id,skipInboxCapture:true})
        }
      }else{
        const isolating=BigInt(scope.inbox_cursor)<BigInt(scope.inbox_single_until)
        const limit=stage==='inbox' && (isolating || scope.inbox_retry_round>0) ? 1 : pageSize
        const removed=await deletePhysicalPage(db,stage,lease,scope.historical_ids,limit,async ids=>{
          inboxCount=ids.length
          lastInboxId=ids[ids.length-1]
          if(!scope.delete_options.writeUsageFacts)return
          try {
            await captureSessionInboxUsage(db,lease.sessionId,scope.historical_ids,lease.userId,{inboxIds:ids})
          } catch(error){
            const {code,message}=error as {code?:string;message?:string}
            if(code==='55P03' || (code==='57014' && /statement timeout/i.test(message??'')) || /^(22|23)/.test(code??'')){
              deferredThrough=lastInboxId
            }
            throw error
          }
        },scope.inbox_cursor,scope.inbox_deferred)
        advance=removed<limit
      }
      const next=advance?stages[stages.indexOf(stage)+1]:stage
      await db.query(`UPDATE session_lifecycle_purge_progress SET stage=$2,consecutive_failures=0,
        inbox_cursor=COALESCE($3::bigint,inbox_cursor) WHERE operation_id=$1`,[lease.operationId,next,lastInboxId])
      if(!await jobs.finish(lease,'partial',{reason:'purge_page_pending',stage:next},0))throw Error('expired purge lease')
      return next==='events'||next==='finish'
    })
    return more===true
  } catch(error){
    const sqlstate=(error as {code?:string}).code
    await purgeTransaction(pool,async db=>{
      const row=(await db.query(`SELECT p.consecutive_failures FROM session_lifecycle_purge_progress p JOIN session_lifecycle_jobs j USING(operation_id)
        WHERE j.operation_id=$1 AND j.state='running' AND j.lease_token=$2 AND j.attempt=$3 AND j.lease_until>clock_timestamp()
        FOR UPDATE OF j,p`,[lease.operationId,lease.leaseToken,lease.attempt])).rows[0]
      if(!row)return
      if(deferredThrough && inboxCount>1){
        // Inspect only the affected range one row per slice, rather than
        // withholding an entire healthy page because of one bad usage input.
        await db.query('UPDATE session_lifecycle_purge_progress SET inbox_single_until=$2,inbox_error=$3 WHERE operation_id=$1',
          [lease.operationId,deferredThrough,sqlstate])
        if(!await new LifecycleJobRepository(db).finish(lease,'partial',{reason:'inbox_accounting_deferred',stage,sqlstate},0))throw Error('expired purge lease')
        return
      }
      if(deferredThrough){
        // The failed capture transaction has rolled back, including all deletes.
        // Its source and FK-linked event remain protected. Move past this page
        // until the independent bodies have been deleted, then revisit it.
        await db.query(`UPDATE session_lifecycle_purge_progress SET inbox_cursor=$2,inbox_deferred=true,
          inbox_error=$3 WHERE operation_id=$1`,[lease.operationId,deferredThrough,sqlstate])
        if(!await new LifecycleJobRepository(db).finish(lease,'partial',{reason:'inbox_accounting_deferred',stage,sqlstate},0))throw Error('expired purge lease')
        return
      }
      const failures=row.consecutive_failures+1
      const reduce=Boolean((archiveStep==='archive_chunks'||(stage&&stage!=='finish'))&&sqlstate==='57014'&&/statement timeout|deadline exceeded/i.test(String(error)))
      await db.query(`UPDATE session_lifecycle_purge_progress SET consecutive_failures=$2,
        legacy_usage=CASE WHEN $4 THEN '{}'::jsonb ELSE legacy_usage END,
        page_size=CASE WHEN $3 AND NOT $4 THEN GREATEST(1,LEAST(page_size,$5::int)/2) ELSE page_size END
        WHERE operation_id=$1`,[lease.operationId,failures,reduce,reduce&&atomicLegacyUsage,pageSize])
      if(!await new LifecycleJobRepository(db).finish(lease,'partial',{reason:'database_purge_failed',stage:archiveStep??stage,strategy:'checkpoint',
        sqlstate,page_size:pageSize,...chunkTiming},purgeRetryDelay(failures)))throw Error('expired purge lease')
    })
  }
  return false
}

import {lockPurgeIngress} from '../ingress/deleted-sessions.js'
import {assertNoSourceProcessingPins,SourceProcessingPurgeBlocked} from '../shared-source/processing-pins.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type pg from 'pg'
import { lockSessionMaterializationFence,deleteSessionInTransaction } from '../db.js'
import { AttentionNotificationRepository } from '../attention-inbox/notification-repository.js'
import { archiveObjectKey,readArchiveObject,type ArchiveStorage } from '../session-archive/storage.js'
import { encodeArchiveChunk,decodeArchiveChunk } from '../session-archive/codec.js'
import { encodeDocumentArchiveChunk,decodeDocumentArchiveChunk } from '../session-documents/archive-codec.js'
import type { ArchiveChunkManifest,ArchiveEventBody } from '../session-archive/manifest.js'
import { inspectLifecycleEligibility,type LifecycleEligibility } from './eligibility.js'
import { LifecycleJobRepository,type LifecycleJob } from './repository.js'
import type { SessionLifecycleConfig } from './types.js'
import { remainingHotBodiesSql } from './remaining-hot-bodies.js'
import { nextMaintenanceAt } from './schedule.js'
import { sessionLifecycleReadiness } from './readiness.js'
import { closeExpiredLifecycleGrants } from './expired-grants.js'
import { acquirePurgePage, purgeRetryDelay, purgeTransaction, runAcceptedPurge, sealPurge } from './purge-slices.js'

class Superseded extends Error {}
interface StagedChunk {manifest:ArchiveChunkManifest;events?:ArchiveEventBody[];document?:Record<string,any>}
const publishLockRetryDelaysMs = [1_000, 2_000]

function isArchiveStorageLockConflict(error:unknown):boolean {
  const failure=error as {code?:string;where?:string}|null
  return failure?.code==='55P03' && (failure.where?.includes('mark_memory_source_storage_changed(text,text)')??false)
}

/** External transfer runs without session/SQL locks. Every authoritative
 * mutation rechecks the lease, epoch, dependency closure and current owner. */
export class SessionLifecycleExecutor {
  readonly jobs:LifecycleJobRepository
  private readonly notifications:AttentionNotificationRepository
  private readonly leaseMs=300000
  constructor(private readonly pool:pg.Pool,private readonly config:SessionLifecycleConfig,private readonly storage:ArchiveStorage,secret:string,private readonly onError?:(error:unknown)=>void){
    if(!storage.namespace)throw new Error('archive provider namespace required')
    this.jobs=new LifecycleJobRepository(pool)
    this.notifications=new AttentionNotificationRepository(pool,secret)
  }
  private async transaction<T>(work:(db:pg.PoolClient)=>Promise<T>,retryDeadline?:number):Promise<T>{
    const db=await this.pool.connect()
    let broken=false
    try{
      await db.query('BEGIN')
      await db.query("SET LOCAL lock_timeout='2s'")
      let client=db
      const capRetryStatement=async (deadline:number)=>{
        const remaining=Math.floor(deadline-performance.now())
        if(remaining<1)throw new Error('archive publication retry deadline exceeded')
        // PostgreSQL 13 restarts statement_timeout for every statement.
        await db.query(`SELECT set_config('statement_timeout',
          least(NULLIF((extract(epoch FROM current_setting('statement_timeout')::interval)*1000)::int,0),$1::int)::text,true)`,[remaining])
      }
      if(retryDeadline!==undefined){
        client=Object.create(db) as pg.PoolClient
        client.query=(async (sql:string,params?:unknown[])=>{
          await capRetryStatement(retryDeadline)
          return db.query(sql,params)
        }) as typeof db.query
      }
      const value=await work(client)
      await client.query('COMMIT')
      return value
    }catch(error){
      try{await db.query('ROLLBACK')}catch(rollbackError){broken=true;throw rollbackError}
      throw error
    }finally{db.release(broken)}
  }
  private async fenced(db:pg.PoolClient,lease:LifecycleJob,expected?:LifecycleEligibility):Promise<LifecycleEligibility>{
    const preliminary=expected??await inspectLifecycleEligibility(db,lease.sessionId,this.config)
    await db.query('SELECT pg_advisory_xact_lock($1)',[lease.userId])
    await db.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE',[lease.userId])
    await db.query('SELECT daemon_id FROM daemons WHERE daemon_id=ANY($1::varchar[]) ORDER BY daemon_id FOR SHARE',[preliminary.members.map(row=>row.daemon_id)])
    // A bucket-only SDK may be discovered as an independent session. Fence
    // its native ID as well as its host before checking the closure again.
    const fenceSeeds=[...preliminary.sessionIds,...preliminary.sdkChildIds]
    const readFenceSet=async()=>(await db.query<{id:string}>(`
      SELECT DISTINCT alias.id COLLATE "C" AS id FROM unnest($1::text[]) seed(id)
      CROSS JOIN LATERAL unnest(public.native_session_alias_set(ARRAY[seed.id])) alias(id) ORDER BY 1`,[fenceSeeds])).rows.map(r=>r.id)
    const aliasSet=await readFenceSet()
    for(const id of aliasSet)await lockSessionMaterializationFence(db,id)
    const currentAliasSet=await readFenceSet()
    if(JSON.stringify(aliasSet)!==JSON.stringify(currentAliasSet))throw new Superseded()
    await db.query('SELECT session_id FROM sessions WHERE session_id=ANY($1::varchar[]) ORDER BY session_id FOR UPDATE',[preliminary.sessionIds])
    const valid=(await db.query(`SELECT 1 FROM session_lifecycle_jobs WHERE operation_id=$1 AND state='running'
      AND lease_token=$2 AND attempt=$3 AND lease_owner=$4 AND lease_until>clock_timestamp() FOR UPDATE`,[lease.operationId,lease.leaseToken,lease.attempt,lease.leaseOwner])).rows[0]
    if(!valid)throw new Superseded()
    const marker=(await db.query('SELECT cooling_operation_id FROM sessions WHERE session_id=$1',[lease.sessionId])).rows[0]?.cooling_operation_id
    // Drain in-flight ingress before evaluating activity and ownership under the purge fences.
    if(lease.action==='purge')await lockPurgeIngress(db,aliasSet)
    const current=await inspectLifecycleEligibility(db,lease.sessionId,this.config,{ownCoolingEpochs:marker===lease.operationId?new Map([[lease.sessionId,lease.activityEpoch]]):undefined,lockGrants:lease.action==='purge'})
    if(!current.root||current.root.user_id!==lease.userId||current.root.epoch!==lease.activityEpoch
      ||JSON.stringify(current.sessionIds)!==JSON.stringify(preliminary.sessionIds)
      ||JSON.stringify(current.sdkChildIds)!==JSON.stringify(preliminary.sdkChildIds)
      ||(expected&&current.members.some(row=>expected.members.find(old=>old.session_id===row.session_id)?.epoch!==row.epoch)))throw new Superseded()
    if(current.prediction.blockedReasons.length)throw new Superseded()
    const action=current.prediction.action
    if(action!==lease.action&&!(lease.action==='archive'&&action==='cool'&&current.root.archive_reason==='inactivity'))throw new Superseded()
    if(current.root.daemon_id!==null && (await db.query('SELECT 1 FROM daemons WHERE daemon_id=$1 AND user_id=$2',[current.root.daemon_id,lease.userId])).rows.length!==1)throw new Superseded()
    return current
  }
  private async settleStale(db:pg.PoolClient,lease:LifecycleJob,current:LifecycleEligibility){
    const evidence=current.staleEvidence
    if(!evidence)return
    await db.query(`INSERT INTO session_lifecycle_stale_audit(operation_id,session_id,stable_since,pending_effects,pending_inbox,previous_states)
      VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING`,
      [lease.operationId,lease.sessionId,evidence.activityAt,evidence.pendingEffects,evidence.pendingInbox,JSON.stringify(evidence.states)])
    // Explicitly abandoned, never reported as successfully executed. Old usage
    // counters/facts remain unchanged; no historical command or effect replay.
    await db.query(`UPDATE events SET effect_status='abandoned' WHERE session_id=ANY($1::varchar[]) AND effect_status='pending'`,[current.sessionIds])
    await db.query(`UPDATE event_inbox SET status=3,last_error='lifecycle_abandoned_stale',claimed_at=NULL,claimed_by=NULL,completed_at=NOW()
      WHERE session_id=ANY($1::varchar[]) AND status IN (0,1)`,[current.sessionIds])
    const settled=(await db.query(`UPDATE sessions SET status=CASE WHEN status IN ('running','busy','retry','waiting','waiting_approval','waiting_question')
      OR turn_started_at IS NOT NULL THEN 'abandoned' ELSE status END,turn_started_at=NULL,
      last_activity_at=GREATEST(last_activity_at,$2::timestamptz) WHERE session_id=ANY($1::varchar[]) RETURNING session_id,activity_epoch::text AS epoch,status`,[current.sessionIds,evidence.activityAt])).rows
    // A source-status transition advances the existing fence epoch. Transfer
    // and sibling jobs must bind to that new epoch, never the pre-settlement one.
    for(const row of settled){const member=current.members.find(value=>value.session_id===row.session_id);if(member){member.epoch=row.epoch;member.status=row.status}}
    const epoch=current.root!.epoch
    if(epoch!==lease.activityEpoch){
      await db.query('UPDATE session_lifecycle_jobs SET activity_epoch=$2 WHERE operation_id=$1',[lease.operationId,epoch])
      lease.activityEpoch=epoch
    }
  }
  private async record(db:pg.PoolClient,lease:LifecycleJob,snapshot:LifecycleEligibility,state:'running'|'succeeded'|'partial'|'failed'|'cancelled',reason:string,stages:Record<string,'pending'|'succeeded'|'failed'|'not_applicable'>,notificationId=randomUUID()){
    const root=snapshot.root!
    await this.notifications.recordResultInTransaction(db,{operationId:lease.operationId,notificationId,userId:lease.userId,
      sessionId:lease.sessionId,daemonId:root.daemon_id,titleSnapshot:root.title??'',daemonNameSnapshot:root.daemon_name??root.daemon_id??'已解绑主机',
      action:lease.action,state,activityAt:snapshot.prediction.activityAt!,effectivePurgeAt:snapshot.prediction.purgeAt,
      reasonCode:reason,retentionDays:this.config.notificationRetentionDays,stages})
  }
  async execute(lease:LifecycleJob,deleteOptions:NonNullable<Parameters<typeof deleteSessionInTransaction>[2]>={}):Promise<'succeeded'|'partial'|'cancelled'>{
    const readiness = sessionLifecycleReadiness(this.config, this.storage)
    if (!readiness.execution_ready) throw new Error(`lifecycle execution blocked: ${readiness.blockers.join(',')}`)
    if(lease.policyVersion!==this.config.policyVersion)throw new Error('lifecycle job policy mismatch')
    if(lease.action==='purge')return this.purge(lease,deleteOptions)
    if(!['archive','cool'].includes(lease.action))throw new Error('unsupported archive executor action')
    let snapshot:LifecycleEligibility|undefined,manifestId:string|undefined,archived=false
    let publishLockRetries=0
    let publishLockConflict=false
    try{
      snapshot=await this.transaction(async db=>{
        let current=await this.fenced(db,lease)
        await this.settleStale(db,lease,current)
        if(lease.action==='archive'){
          await db.query(`UPDATE sessions SET archived_at=COALESCE(archived_at,NOW()),archive_reason=COALESCE(archive_reason,'inactivity'),
            organization_revision=organization_revision+1,updated_at=NOW() WHERE session_id=$1`,[lease.sessionId])
          archived=true
          // The first notice and any transfer retry use the committed archive
          // clock, including a later archive in the same dependency component.
          current=await inspectLifecycleEligibility(db,lease.sessionId,this.config)
          await this.record(db,lease,current,'running','inactivity_5_days',{archive:'succeeded',cool:'pending'})
        }
        await db.query("UPDATE sessions SET content_state='cooling',cooling_operation_id=$2 WHERE session_id=$1",[lease.sessionId,lease.operationId])
        return current
      })
      manifestId=randomUUID()
      await this.pool.query(`INSERT INTO session_archive_manifests(manifest_id,user_id,session_id,activity_epoch,schema_version,codec,state,event_high_water,storage_namespace,operation_id,upload_deadline)
        SELECT $1::uuid,$2::int,$3::varchar,$4::bigint,1,'gzip','uploading',COALESCE(max(id),0),$5::text,$6::uuid,NOW()+interval '10 minutes' FROM events WHERE session_id=$3::varchar AND NOT owner_retired AND (user_id=$2::int OR user_id IS NULL)`,
        [manifestId,lease.userId,lease.sessionId,lease.activityEpoch,this.storage.namespace,lease.operationId])
      const limits={maxRawBytes:this.config.maxChunkBytes,maxCompressedBytes:this.config.maxCompressedBytes,maxRecords:1000},chunks:StagedChunk[]=[]
      let bytesTransferred=0,after='0',ordinal=0,budgetReached=false
      const deadline=performance.now()+this.config.runBudgetMs
      const check=async()=>{
        if(!await this.jobs.renew(lease,this.leaseMs))throw new Superseded()
        if(!(await this.pool.query(`SELECT 1 FROM sessions s WHERE s.session_id=$1 AND s.user_id=$2
          AND s.activity_epoch=$3 AND s.content_state='cooling' AND s.cooling_operation_id=$4
          AND s.daemon_id IS NOT DISTINCT FROM $5::varchar
          AND (s.daemon_id IS NULL OR EXISTS(SELECT 1 FROM daemons d WHERE d.daemon_id=s.daemon_id AND d.user_id=$2))`,
          [lease.sessionId,lease.userId,lease.activityEpoch,lease.operationId,snapshot!.root!.daemon_id])).rows[0])throw new Superseded()
      }
      const upload=async(encoded:{bytes:Buffer;manifest:ArchiveChunkManifest},data:Omit<StagedChunk,'manifest'>)=>{
        const m=encoded.manifest,key=archiveObjectKey(m.manifestId,m.ordinal)
        if(chunks.length&&(bytesTransferred+m.rawBytes>this.config.batchBytes||performance.now()>=deadline)){
          budgetReached=true
          return
        }
        if(m.rawBytes>this.config.batchBytes)throw new Error('chunk exceeds transfer budget')
        await check()
        // Journal the key before upload: an interrupted/account-deleted transfer
        // remains collectable, including a crash immediately after PUT.
        await this.pool.query(`INSERT INTO session_archive_chunks(manifest_id,ordinal,object_key,first_event_id,last_event_id,event_count,raw_bytes,compressed_bytes,raw_sha256,compressed_sha256)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[m.manifestId,m.ordinal,key,m.firstEventId,m.lastEventId,m.eventCount,m.rawBytes,m.compressedBytes,m.rawSha256,m.compressedSha256])
        await this.storage.put(key,encoded.bytes)
        const read=await readArchiveObject(this.storage,key,limits.maxCompressedBytes)
        if(data.document){const d=data.document;await decodeDocumentArchiveChunk(read,m,m,{documentId:d.document_id,versionId:d.version_id,byteSize:Number(d.byte_size),sha256:d.sha256},limits)}
        else await decodeArchiveChunk(read,m,m,limits)
        bytesTransferred+=m.rawBytes;await check()
        chunks.push({manifest:m,...data})
      }
      for(;!budgetReached;){
        const page=(await this.pool.query(`SELECT id::text,event_type,payload FROM events WHERE session_id=$1 AND body_storage='hot' AND NOT owner_retired AND (user_id=$3 OR user_id IS NULL) AND id>$2 ORDER BY events.id LIMIT 100`,[lease.sessionId,after,lease.userId])).rows
        if(!page.length)break
        let records:ArchiveEventBody[]=[],size=2048
        const flush=async()=>{if(records.length&&!budgetReached){await upload(await encodeArchiveChunk({userId:lease.userId,sessionId:lease.sessionId,activityEpoch:lease.activityEpoch,manifestId:manifestId!,ordinal:ordinal++},records,limits),{events:records});records=[];size=2048}}
        for(const row of page){
          const record={id:row.id,eventType:row.event_type,payload:row.payload},length=Buffer.byteLength(JSON.stringify(record))+1
          if(size+length>limits.maxRawBytes)await flush()
          if(budgetReached)break
          records.push(record);size+=length
        }
        await flush();after=page.at(-1)!.id
      }
      let documentAfter=''
      for(;!budgetReached;){
        const page=(await this.pool.query(`SELECT v.* FROM session_document_versions v JOIN session_documents d ON d.document_id=v.document_id AND d.user_id=v.user_id AND d.session_id=v.session_id WHERE v.session_id=$1 AND v.user_id=$3 AND NOT d.owner_retired AND v.body_storage='hot' AND v.version_id>$2 ORDER BY v.version_id LIMIT 1`,[lease.sessionId,documentAfter,lease.userId])).rows
        if(!page.length)break
        const d=page[0]
        await upload(await encodeDocumentArchiveChunk({userId:lease.userId,sessionId:lease.sessionId,activityEpoch:lease.activityEpoch,manifestId,ordinal:ordinal++},
          {documentId:d.document_id,versionId:d.version_id,byteSize:Number(d.byte_size),sha256:d.sha256},d.content_bytes,limits),{document:d})
        documentAfter=d.version_id
      }
      const publish=(retryDeadline?:number)=>this.transaction(async db=>{
        const current=await this.fenced(db,lease,snapshot)
        const manifest=await db.query(`UPDATE session_archive_manifests SET state='published',published_at=NOW(),upload_deadline=NULL
          WHERE manifest_id=$1 AND operation_id=$2 AND state='uploading'`,[manifestId,lease.operationId])
        if(manifest.rowCount!==1)throw new Error('staged archive manifest unavailable')
        for(const chunk of chunks){
          const m=chunk.manifest
          if(chunk.events){
            // Check every exported logical body and all projected selector/usage
            // fields before removing any payload. Oversized/unsupported header
            // shapes fail closed and leave the entire hot transaction intact.
            const rows=chunk.events.map(e=>({id:e.id,type:e.eventType,payload:e.payload}))
            const moved=await db.query(`UPDATE events e SET body_storage='cold',payload=NULL,body_session_id=e.session_id,body_manifest_id=$1,body_chunk_ordinal=$2,body_owner_user_id=$3,body_activity_epoch=$4
              FROM jsonb_to_recordset($5::jsonb) r(id bigint,type text,payload jsonb)
              WHERE e.id=r.id AND e.session_id=$6 AND e.event_type=r.type AND e.payload=r.payload AND e.body_storage='hot'
                AND NOT e.owner_retired AND (e.user_id=$3 OR e.user_id IS NULL)
                AND NOT EXISTS(SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(e.payload)='object' THEN e.payload ELSE '{}' END) p
                  WHERE p.key=ANY(ARRAY['agent','agent_id','event_id','message_id','part_id','revision','streaming','model','effort','turn_id','usage'])
                    AND p.value IS DISTINCT FROM session_event_body_header(e.payload)->p.key)
              RETURNING e.id`,[manifestId,m.ordinal,lease.userId,lease.activityEpoch,JSON.stringify(rows),lease.sessionId])
            if(moved.rowCount!==rows.length)throw new Error('body changed or header projection incomplete')
          }else if(chunk.document){
            const d=chunk.document
            const moved=await db.query(`UPDATE session_document_versions v SET body_storage='cold',content_bytes=NULL,body_session_id=session_id,body_manifest_id=$1,body_chunk_ordinal=$2,body_activity_epoch=$3
              WHERE version_id=$4 AND user_id=$5 AND session_id=$6 AND body_storage='hot' AND content_bytes=$7 AND EXISTS(SELECT 1 FROM session_documents d WHERE d.document_id=v.document_id
                AND d.user_id=$5 AND d.session_id=$6 AND NOT d.owner_retired) RETURNING version_id`,
              [manifestId,m.ordinal,lease.activityEpoch,d.version_id,lease.userId,lease.sessionId,d.content_bytes])
            if(moved.rowCount!==1)throw new Error('document version changed')
          }
        }
        const remaining=(await db.query(remainingHotBodiesSql,[lease.sessionId,lease.userId])).rows[0]
        const hot=remaining.eligible
        if(hot&&!budgetReached)throw new Superseded()
        // Retained originals keep their physical hot custody. They are not
        // current-owner work and must not cause a permanent partial retry.
        await db.query("UPDATE sessions SET content_state=$2,cooling_operation_id=NULL,updated_at=NOW() WHERE session_id=$1",[lease.sessionId,remaining.physical?'mixed':'cold'])
        await this.record(db,lease,current,hot?'partial':'succeeded',hot?'transfer_budget_reached':'inactivity_5_days',{archive:archived?'succeeded':'not_applicable',cool:hot?'pending':'succeeded'})
        if(!await new LifecycleJobRepository(db).finish(lease,hot?'partial':'succeeded',{
          reason:hot?'transfer_budget_reached':'inactivity_5_days',chunks:chunks.length,bytes:bytesTransferred,
          ...(publishLockRetries>0?{publish_lock_retries:publishLockRetries}:{})
        }))throw new Superseded()
        if (!hot && lease.action==='archive') {
          await db.query(`UPDATE session_lifecycle_jobs SET state='cancelled',result='{"reason":"superseded"}',updated_at=NOW()
            WHERE user_id=$1 AND session_id=$2 AND activity_epoch=$3 AND policy_version=$4
              AND action='cool' AND state IN ('queued','failed','partial')`,
            [lease.userId,lease.sessionId,lease.activityEpoch,lease.policyVersion])
        }
        return hot?'partial':'succeeded'
      },retryDeadline)
      for(;;){
        try{return await publish(publishLockRetries>0?deadline:undefined)}catch(error){
          publishLockConflict=isArchiveStorageLockConflict(error)
          const delay=publishLockRetryDelaysMs[publishLockRetries]
          if(!publishLockConflict||delay===undefined||performance.now()+delay>=deadline)throw error
          // Rollback has released the transaction and client. Reuse the verified
          // chunks and reacquire all publication fences after the backoff.
          await sleep(delay)
          if(performance.now()>=deadline)throw error
          publishLockRetries++
        }
      }
    }catch(error){
      this.onError?.(error)
      const cancelled=error instanceof Superseded,state=cancelled?'cancelled':'partial'
      await this.transaction(async db=>{
        await lockSessionMaterializationFence(db,lease.sessionId)
        const valid=(await db.query(`SELECT 1 FROM session_lifecycle_jobs WHERE operation_id=$1 AND lease_token=$2 AND attempt=$3 AND state='running' AND lease_until>clock_timestamp() FOR UPDATE`,[lease.operationId,lease.leaseToken,lease.attempt])).rows[0]
        if(!valid)return
        await db.query(`UPDATE sessions s SET content_state=CASE WHEN EXISTS(SELECT 1 FROM events e WHERE e.session_id=s.session_id AND body_storage='cold')
          OR EXISTS(SELECT 1 FROM session_document_versions v WHERE v.session_id=s.session_id AND body_storage='cold') THEN 'mixed' ELSE 'hot' END,cooling_operation_id=NULL
          WHERE cooling_operation_id=$1 AND content_state='cooling'`,[lease.operationId])
        if(snapshot&&!cancelled)await this.record(db,lease,snapshot,state,'cold_transfer_failed',{archive:archived?'succeeded':'not_applicable',cool:'failed'})
        await new LifecycleJobRepository(db).finish(lease,state,{
          reason:cancelled?'superseded':'cold_transfer_failed',
          ...(publishLockConflict?{stage:'archive_publish',sqlstate:'55P03'}:{}),
          ...(publishLockConflict||publishLockRetries>0?{publish_lock_retries:publishLockRetries}:{})
        },
          cancelled ? undefined : nextMaintenanceAt('archive',new Date()))
      })
      // Deferred collector, rather than synchronous remote deletion, is the
      // durable failure path. Published references are never removed here.
      if(manifestId)await this.pool.query("DELETE FROM session_archive_manifests WHERE manifest_id=$1 AND state='uploading'",[manifestId])
      return state
    }
  }
  private async purge(lease:LifecycleJob,options:NonNullable<Parameters<typeof deleteSessionInTransaction>[2]>):Promise<'partial'|'cancelled'>{
    if((await this.pool.query('SELECT 1 FROM session_lifecycle_purge_progress WHERE operation_id=$1',[lease.operationId])).rowCount){
      await runAcceptedPurge(this.pool,lease)
      return 'partial'
    }
    try{
      await purgeTransaction(this.pool,async db=>{
        const jobs=new LifecycleJobRepository(db)
        if(!await acquirePurgePage(db)){
          await jobs.finish(lease,'partial',{reason:'purge_page_busy'},1_000)
          return
        }
        const current=await this.fenced(db,lease),notificationId=randomUUID()
        // Check the complete component under the same locks as admission. A
        // selected parent may have acquired an additional child since discovery.
        const policy=await db.query(`SELECT NOT paused AND (admission_scope IS NULL OR
          COALESCE((admission_scope->($1::int::text)) ?& $2::text[],false)) AS allowed
          FROM session_lifecycle_purge_control WHERE singleton FOR SHARE`,[lease.userId,current.sessionIds])
        if(!policy.rows[0]?.allowed){
          await jobs.finish(lease,'partial',{reason:'purge_admission_deferred'},60_000)
          return
        }
        await assertNoSourceProcessingPins(db,lease.userId,current.sessionIds)
        await this.settleStale(db,lease,current)
        await closeExpiredLifecycleGrants(db,current.expiredGrants)
        // Preserve the inexpensive atomic path for small components. A missing
        // size estimate selects staged deletion. No usage COUNT is required.
        let atomic=false
        if(lease.attempt===1 && current.root!.daemon_id!==null){
          await db.query('SAVEPOINT purge_size_probe')
          try{
            await db.query("SET LOCAL statement_timeout='200ms'")
            const extra=await db.query('SELECT 1 FROM events WHERE session_id=ANY($1::varchar[]) LIMIT 1 OFFSET 100',[current.sessionIds])
            atomic=extra.rowCount===0
          }catch(error){
            const code=(error as {code?:string}).code
            if(code!=='55P03'&&!(code==='57014'&&/statement timeout/i.test(String(error))))throw error
            await db.query('ROLLBACK TO SAVEPOINT purge_size_probe')
          }
          await db.query('RELEASE SAVEPOINT purge_size_probe')
          await db.query("SET LOCAL statement_timeout='1s'")
        }
        // Finish the owner's lease last, immediately before committing all members.
        const members=[...current.members.filter(m=>m.session_id!==lease.sessionId),current.root!]
        for(const member of members){
          const operation=member.session_id===lease.sessionId?lease:await jobs.enqueue({userId:lease.userId,
            sessionId:member.session_id,action:'purge',activityEpoch:member.epoch,policyVersion:lease.policyVersion,scheduledAt:lease.maintenanceScheduledAt??undefined})
          if(operation.operationId!==lease.operationId&&operation.state==='running')throw new Superseded()
          if(atomic){
            await deleteSessionInTransaction(db,member.session_id,options)
            await db.query('UPDATE session_lifecycle_deletions SET operation_id=$2 WHERE session_id=$1',[member.session_id,operation.operationId])
          }else{
            await sealPurge(db,operation,{sessionId:member.session_id,userId:lease.userId,daemonId:member.daemon_id,
              activityEpoch:member.epoch,historicalIds:(member.owned_names??[]).filter((id:string)=>id!==member.session_id)},options)
          }
          await this.record(db,operation,{...current,root:member},'partial','archived_2_days',
            {database:atomic?'succeeded':'pending',objects:'pending',memory:'pending'},notificationId)
          const result={reason:atomic?'external_cleanup_pending':'purge_page_pending'}
          if(operation.operationId===lease.operationId){
            if(!await jobs.finish(lease,'partial',result,atomic?86_400_000:0))throw new Superseded()
          }else await db.query(`UPDATE session_lifecycle_jobs SET state='partial',result=$2::jsonb,
            next_attempt_at=clock_timestamp()+($3::int*interval '1 millisecond'),lease_owner=NULL,lease_token=NULL,lease_until=NULL,
            updated_at=clock_timestamp() WHERE operation_id=$1`,[operation.operationId,JSON.stringify(result),atomic?86_400_000:0])
        }
      })
      return 'partial'
    }catch(error){
      this.onError?.(error)
      const state=error instanceof Superseded?'cancelled':'partial'
      const reason=error instanceof SourceProcessingPurgeBlocked?'source_processing_pin_active':state==='cancelled'?'superseded':'database_purge_failed'
      const code=(error as {code?:string}).code
      await this.jobs.finish(lease,state,{reason,strategy:'admission',sqlstate:code},purgeRetryDelay(lease.attempt))
      return state
    }
  }
}

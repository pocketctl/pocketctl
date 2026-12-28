import { runScheduledSegment } from './segment-scheduler.js'
import {publishMaintenanceSummaries} from './maintenance-summary.js'
import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import type { ArchiveStorage } from '../session-archive/storage.js'
import { ArchiveObjectCollector, settleDeletionReceipts } from '../session-archive/object-gc.js'
import { AttentionNotificationRepository } from '../attention-inbox/notification-repository.js'
import { inspectLifecycleEligibility } from './eligibility.js'
import { SessionLifecycleExecutor } from './executor.js'
import { SessionLifecycleScanner } from './scanner.js'
import type { SessionLifecycleConfig } from './types.js'
import { sessionLifecycleReadiness } from './readiness.js'
import { nextMaintenanceAt } from './schedule.js'
import { DailyMaintenanceSchedule } from './schedule.js'
import { maintenanceLoop } from './maintenance-loop.js'
import { hostCpuCounters, PurgePressure, purgeRestMs, withPurgeTicket } from './purge-pressure.js'
import { LifecycleJobRepository, transferJobClaimable } from './repository.js'
import { purgeTransaction, runAcceptedPurge } from './purge-slices.js'
import { runSessionUsageRevocationRepair } from './usage-retention.js'

/** Daily discovery, physical cleanup, and external receipts have separate clocks. */
export function createSessionLifecycleWorker(pool:pg.Pool,config:SessionLifecycleConfig,storage:ArchiveStorage|undefined,secret:string,options:{workerId:string;deleteOptions?:Parameters<SessionLifecycleExecutor['execute']>[1];onReport?:(report:Record<string,unknown>)=>void}){
  let cursor=0,stopped=false
  const pressure=new PurgePressure(config.purgeLimits)
  const sampleCpu=()=>{
    try{pressure.sample(performance.now(),hostCpuCounters(),pool.waitingCount>0)}
    catch{pressure.sample(performance.now(),{idle:0,total:0},true)}
  }
  sampleCpu()
  let cpuTimer:ReturnType<typeof setInterval>|undefined
  const jobs=new LifecycleJobRepository(pool)
  const pageLimit=Math.min(config.batchSessions,100)
  let nextDelayMs=60_000
  const continuationDelayMs=Math.min(config.continuationDelayMs,config.scanIntervalMs)
  // Schedule one more wake only after progress. Include the claim/release
  // overhead in our estimate. The shared ticket still enforces the actual
  // cooldown across workers, even when the configured poll is shorter.
  const progressDelayMs=(start:number)=>Math.min(continuationDelayMs,
    Math.max(100,purgeRestMs(performance.now()-start,config.purgeLimits)))
  const scheduleRuns=new DailyMaintenanceSchedule(pool)
  const executor=storage?new SessionLifecycleExecutor(pool,config,storage,secret):undefined
  const collector=storage?new ArchiveObjectCollector(pool,storage):undefined
  const notices=new AttentionNotificationRepository(pool,secret)
  let receiptCursor:string|null=null
  async function reconcile(){
    receiptCursor=await settleDeletionReceipts(pool,pageLimit,receiptCursor)
    // Manual deletion has no lifecycle notification. Its durable job still
    // finishes once both external receipts have arrived.
    await pool.query(`WITH done AS (
      SELECT j.operation_id FROM session_lifecycle_jobs j JOIN session_lifecycle_deletions d USING(operation_id)
      WHERE j.state='partial' AND j.action='purge' AND d.objects_completed_at IS NOT NULL
        AND d.extensions_completed_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM session_lifecycle_results r WHERE r.operation_id=j.operation_id)
      ORDER BY d.database_deleted_at,j.operation_id LIMIT $1 FOR UPDATE OF j SKIP LOCKED)
      UPDATE session_lifecycle_jobs j SET state='succeeded',result='{"reason":"cloud_cleanup_completed"}',updated_at=NOW()
      FROM done WHERE j.operation_id=done.operation_id`,[pageLimit])
    for(let index=0;index<pageLimit&&!stopped;index++){
      const db=await pool.connect()
      try{
        await db.query('BEGIN')
        const row=(await db.query(`SELECT r.*,
          to_char(r.effective_purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS purge_time,
          d.daemon_id AS deletion_daemon,d.objects_completed_at,d.extensions_completed_at FROM session_lifecycle_deletions d
          JOIN session_lifecycle_results r ON r.operation_id=d.operation_id AND r.user_id=d.user_id AND r.session_id=d.session_id WHERE r.action='purge' AND r.state='partial'
            AND ((d.objects_completed_at IS NOT NULL AND r.stages->>'objects' IS DISTINCT FROM 'succeeded')
              OR (d.extensions_completed_at IS NOT NULL AND r.stages->>'memory' IS DISTINCT FROM 'succeeded')
              OR (d.objects_completed_at IS NOT NULL AND d.extensions_completed_at IS NOT NULL))
          ORDER BY d.database_deleted_at,r.operation_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`)).rows[0]
        if(!row){await db.query('COMMIT');break}
        const stages={database:'succeeded',objects:row.objects_completed_at?'succeeded':'pending',memory:row.extensions_completed_at?'succeeded':'pending'} as const
        const state=row.objects_completed_at&&row.extensions_completed_at?'succeeded':'partial'
        const visible=(await db.query(`SELECT 1 WHERE
          (EXISTS(SELECT 1 FROM daemons WHERE daemon_id=$1 AND user_id=$2) OR ($1::varchar IS NULL AND $4::varchar IS NULL))
          AND NOT EXISTS(SELECT 1 FROM sessions live WHERE live.session_id=$5
            AND (live.user_id IS DISTINCT FROM $2 OR live.daemon_id IS DISTINCT FROM $1))
          AND EXISTS(
          SELECT 1 FROM attention_notifications WHERE notification_id=$3 AND user_id=$2 AND expires_at>NOW())`,[row.daemon_id,row.user_id,row.notification_id,row.deletion_daemon,row.session_id])).rows[0]
        if(visible){
          await notices.recordResultInTransaction(db,{operationId:row.operation_id,notificationId:row.notification_id??randomUUID(),userId:row.user_id,sessionId:row.session_id,
            daemonId:row.daemon_id,titleSnapshot:row.title_snapshot,daemonNameSnapshot:row.daemon_name_snapshot,action:'purge',state,
            activityAt:new Date(row.activity_at).toISOString(),effectivePurgeAt:row.purge_time,
            reasonCode:state==='succeeded'?'cloud_cleanup_completed':'external_cleanup_pending',retentionDays:config.notificationRetentionDays,stages})
        }else await db.query(`UPDATE session_lifecycle_results SET state=$2,stages=$3::jsonb,executed_at=NOW(),updated_at=NOW(),
          title_snapshot='',daemon_name_snapshot='' WHERE operation_id=$1 AND state='partial'`,[row.operation_id,state,JSON.stringify(stages)])
        if(state==='succeeded')await db.query(`UPDATE session_lifecycle_jobs SET state='succeeded',result='{"reason":"cloud_cleanup_completed"}'::jsonb,updated_at=NOW() WHERE operation_id=$1 AND state='partial'`,[row.operation_id])
        await db.query('COMMIT')
      }catch(error){await db.query('ROLLBACK');throw error}finally{db.release()}
    }
  }
  async function pass(){
    nextDelayMs=60_000
    const start=Date.now(),counts:Record<string,number>={},report:Record<string,unknown>={mode:config.mode,scanned:0,executed:0,bytes:0,blocked:counts}
    const emit=()=>{const now=new Date();nextDelayMs=Math.max(1,Math.min(nextDelayMs,...(['archive','purge'] as const).map(action=>nextMaintenanceAt(action,now).getTime()-now.getTime())));options.onReport?.({...report,nextDelayMs})}
    if(config.mode==='off'){emit();return}
    if(config.mode==='observe'){
      const page=await new SessionLifecycleScanner(pool,config).scanPage({limit:Math.min(100,config.batchSessions),afterRowId:cursor})
      cursor=page.nextRowId??0;report.observe=page
      if(page.nextRowId!==null)nextDelayMs=continuationDelayMs
      emit();return
    }
    const readiness = sessionLifecycleReadiness(config, storage ?? false)
    if (!readiness.execution_ready || !executor) {
      report.blockedReadiness = readiness.blockers[0] ?? 'object_reader_not_configured'
      report.readinessBlockers = readiness.blockers
      report.releaseBlockers = readiness.release_blockers
      emit()
      return
    }
    const run=await scheduleRuns.claim(config,new Date(),pressure.allows(performance.now()) && pool.waitingCount===0)
    if(!run){emit();return}
    report.scheduledAction=run.action;report.scheduledAt=run.scheduledAt
    let afterRowId=run.afterRowId,scanComplete=run.scanComplete,completed=false,continuationWakeAt:number|null=null
    let purgeProgress=false
    const pageStart=performance.now()
    const runPage=async()=>{
      const inspectionStart=performance.now()
      if(!scanComplete){
        const cutoff="NOW()-($2::int*interval '24 hours')"
        const params=[afterRowId,run.action==='purge'?config.purgeDays:config.archiveDays,config.batchSessions+1]
        const due=run.action==='purge' ? `archived_at<${cutoff}` : `last_activity_at IS NULL OR last_activity_at<${cutoff}`
        const rows=(await pool.query(`SELECT id,session_id,user_id,activity_epoch FROM sessions
          WHERE id>$1 AND (${due}) ORDER BY id LIMIT $3`,params)).rows
        let inspected=0
        for(const row of rows.slice(0,config.batchSessions)){
          if(stopped||Date.now()-start>=config.runBudgetMs)break
          if(run.action==='purge' && performance.now()-inspectionStart>=1_000)break
          let inspection:Awaited<ReturnType<typeof inspectLifecycleEligibility>>
          try{
            inspection=run.action==='purge'
              ? await purgeTransaction(pool,db=>inspectLifecycleEligibility(db,row.session_id,config))
              : await inspectLifecycleEligibility(pool,row.session_id,config)
          }catch(error){
            const cause=error as {code?:string;message?:string}
            const busy=cause.code==='55P03' || (cause.code==='57014' && /statement timeout|purge transaction deadline exceeded/i.test(cause.message??''))
            if(run.action!=='purge'||!busy)throw error
            // A delayed eligibility check never grants deletion. Persist only
            // the candidate; the executor must still inspect all members under
            // its ownership, activity and pin fences before admitting it.
            if(row.user_id!=null)await executor.jobs.enqueue({userId:row.user_id,sessionId:row.session_id,
              action:'purge',activityEpoch:String(row.activity_epoch),policyVersion:config.policyVersion,scheduledAt:run.scheduledAt})
            counts.probe_deferred=(counts.probe_deferred??0)+1
            afterRowId=Number(row.id);report.scanned=++inspected
            break
          }
          const root=inspection.root
          for(const reason of inspection.prediction.blockedReasons)counts[reason]=(counts[reason]??0)+1
          const action=inspection.prediction.action
          const matching=run.action==='purge'?action==='purge':action==='archive'||action==='cool'
          if(root&&action&&matching&&!(action==='purge'&&inspection.members.some(member=>Number(member.id)<row.id)))
            await executor.jobs.enqueue({userId:root.user_id,sessionId:root.session_id,action,policyVersion:config.policyVersion,activityEpoch:root.epoch,scheduledAt:run.scheduledAt})
          afterRowId=Number(row.id);inspected++;report.scanned=inspected
        }
        scanComplete=inspected===rows.length
      }
      for(let index=0;index<config.batchSessions&&!stopped&&Date.now()-start<config.runBudgetMs;index++){
        const lease=await executor.jobs.claim(options.workerId,300000,{policyVersion:config.policyVersion,action:run.action})
        if(!lease)break
        const state=await executor.execute(lease,options.deleteOptions)
        report.executed=Number(report.executed)+1;counts[state]=(counts[state]??0)+1
        const result=(await pool.query('SELECT result FROM session_lifecycle_jobs WHERE operation_id=$1',[lease.operationId])).rows[0]?.result
        purgeProgress=run.action==='purge' && (result?.reason==='purge_page_pending'
          || result?.reason==='external_cleanup_pending')
        report.bytes=Number(report.bytes)+Number(result?.bytes??0)
        if(run.action==='purge'||Number(report.bytes)>=config.batchBytes||lease.action==='archive'||lease.action==='cool')break
      }
      // Published budget-limited transfers continue in the same batch after
      // their retry delay. Actual failures retain the existing daily retry.
      // Active leases must also finish before this run can be declared complete.
      const pending=(await pool.query(`SELECT min(CASE WHEN state='running' THEN lease_until ELSE next_attempt_at END) AS wake_at
        FROM session_lifecycle_jobs j WHERE policy_version=$1 AND action=ANY($2::text[])
          AND ${transferJobClaimable}
          AND ((state IN ('queued','failed','partial') AND next_attempt_at<=NOW()) OR state='running'
            OR (state='partial' AND result->>'reason' IN ('transfer_budget_reached','purge_page_pending','purge_page_busy'))
            OR (j.maintenance_scheduled_at=$3 AND j.state='partial' AND j.result->>'reason'='database_purge_failed')
            OR EXISTS(SELECT 1 FROM session_lifecycle_purge_progress p WHERE p.operation_id=j.operation_id AND j.state='partial'))
          AND NOT EXISTS(SELECT 1 FROM session_lifecycle_deletions d WHERE d.operation_id=j.operation_id)`,
        [config.policyVersion,run.action==='purge'?['purge']:['archive','cool'],run.scheduledAt])).rows[0]
      continuationWakeAt=pending.wake_at?new Date(pending.wake_at).getTime():null
      completed=scanComplete&&continuationWakeAt===null
    }
    try{
      if(run.action==='archive')await runPage()
      else if(!await withPurgeTicket(pool,runPage,config.purgeLimits))report.purgeDeferred='pressure_or_cooldown'
    }finally{
      report.scanCursor=afterRowId;report.scanComplete=scanComplete;report.dailyRunComplete=completed
      report.scanCheckpointSaved=await scheduleRuns.finish(run,afterRowId,scanComplete,completed)
      nextDelayMs=completed?60_000:scanComplete&&continuationWakeAt!==null&&continuationWakeAt>Date.now()
        ?Math.min(60_000,Math.max(1,continuationWakeAt-Date.now()))
        :purgeProgress?progressDelayMs(pageStart):continuationDelayMs
    }
    emit()
  }
  const failure=(task:string)=>(err:unknown)=>options.onReport?.({task,errorName:err instanceof Error?err.name:'unknown'})
  const daily=maintenanceLoop(pass,()=>nextDelayMs,failure('daily_run'))
  let collectDelayMs=continuationDelayMs
  const collect=maintenanceLoop(async()=>{
    collectDelayMs=continuationDelayMs
    if(collector && await collector.runOnce(pageLimit,false)===pageLimit)
      collectDelayMs=Math.min(500,continuationDelayMs)
  },()=>collectDelayMs,failure('object_cleanup'))
  const receipts=maintenanceLoop(reconcile,()=>continuationDelayMs,failure('external_receipts'))
  const summaryPage={limit:pageLimit}
  const summaries=maintenanceLoop(async()=>{
    await publishMaintenanceSummaries(pool,config.policyVersion,config.mode==='enforce',new Date(),summaryPage)
  },()=>60_000,failure('summaries'))
  const notifications=maintenanceLoop(async()=>{
    await notices.deliverPending(100)
    await notices.expire(pageLimit)
  },()=>60_000,failure('notifications'))

  // Accepted deletions continue even outside the daily discovery slot. Give
  // deferred statistics a turn when both queues are continuously busy.
  let repairFirst=false
  let recoverDelayMs=continuationDelayMs
  const recover=maintenanceLoop(async()=>{
    recoverDelayMs=continuationDelayMs
    if(!pressure.allows(performance.now()) || pool.waitingCount>0)return
    const due=(await pool.query(`SELECT EXISTS(SELECT 1 FROM session_usage_revocations
        WHERE next_attempt_at<=statement_timestamp()) AS repair, EXISTS(
        SELECT 1 FROM session_lifecycle_purge_progress p JOIN session_lifecycle_jobs j USING(operation_id)
        WHERE (j.state IN ('queued','partial','failed') AND j.next_attempt_at<=statement_timestamp())
          OR (j.state='running' AND j.lease_until<=statement_timestamp())) AS purge`)).rows[0]
    if(!due?.repair && !due?.purge)return
    const pageStart=performance.now()
    let progressed=false
    await withPurgeTicket(pool,async()=>{
      repairFirst=!repairFirst
      if(repairFirst && due.repair && await runSessionUsageRevocationRepair(pool)){
        // A repair used this turn. Do not charge the waiting purge a full
        // idle interval, or accelerate a repair queue on its own.
        progressed=due.purge
        return
      }
      const lease=due.purge && await jobs.claimAcceptedPurge(options.workerId,300_000)
      if(lease){
        progressed=await runAcceptedPurge(pool,lease)
        return
      }
      if(!repairFirst && due.repair)await runSessionUsageRevocationRepair(pool)
    },config.purgeLimits)
    if(progressed)recoverDelayMs=progressDelayMs(pageStart)
  },()=>recoverDelayMs,failure('purge_continuation'))
  const segments=maintenanceLoop(async()=>{
    if(!stopped && storage && pressure.allows(performance.now()) && pool.waitingCount===0)
      await runScheduledSegment(pool,config,storage)
  },()=>Math.max(5000,continuationDelayMs),failure('session_segment'))
  const loops=[daily,collect,receipts,summaries,notifications,recover,segments]
  return {
    start(){
      if(cpuTimer)return
      stopped=false
      cpuTimer=setInterval(sampleCpu,5000)
      cpuTimer.unref?.()
      for(const loop of loops)loop.start()
    },
    async stop(){
      stopped=true
      clearInterval(cpuTimer);cpuTimer=undefined
      await Promise.all(loops.map(loop=>loop.stop()))
    },
    async runOnce(){
      stopped=false
      // Synchronous maintenance callers expect reconciliation after collection.
      // The periodic tasks above start independently and drain independently.
      await collect.once().catch(failure('object_cleanup'))
      await receipts.once().catch(failure('external_receipts'))
      await summaries.once().catch(failure('summaries'))
      await notifications.once().catch(failure('notifications'))
      sampleCpu()
      await recover.once().catch(failure('purge_continuation'))
      await daily.once()
    },
  }
}

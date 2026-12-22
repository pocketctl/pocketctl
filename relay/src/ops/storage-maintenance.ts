import type pg from 'pg'
import {randomInt} from 'node:crypto'

export interface Health {
  generation:string
  readyAt:number
  sampledAt:number
  cpu:number
  pool:number
  oldest:number
  oldestLimit:number
  p95:number
  p95Limit:number
  wal:number
  walLimit:number
  free:number
  freeFloor:number
}
export function initialDelay(random=Math.random){return 5000+Math.floor(random()*10000)}
export function nextBatch(size:number,elapsed:number){
  return Math.max(1,Math.min(128,elapsed>200?Math.floor(size/2):size+1))
}
export function checkBudget(h:Health|undefined,now:number){
  if(!h || typeof h.generation!=='string'|| !h.generation ||
     [h.sampledAt,h.readyAt,h.cpu,h.pool,h.oldest,h.p95,h.free,h.wal].some(n=>!Number.isFinite(n)||n<0) ||
     [h.oldestLimit,h.p95Limit,h.freeFloor,h.walLimit].some(n=>!Number.isFinite(n)||n<=0) ||
     h.sampledAt>now || now-h.sampledAt>20000 || h.readyAt>h.sampledAt) return 'unknown'
  if(h.cpu>70||h.pool>75||h.oldest>h.oldestLimit||h.p95>h.p95Limit||h.wal>h.walLimit||h.free<h.freeFloor)return 'pressure'
  return now-h.readyAt<120000?'cold':'ok'
}

// Runtime workers only see this boolean. They cannot change pause, advance a
// checkpoint or reset the cooldown themselves.
export async function maintenanceAllowed(pool:Pick<pg.Pool,'query'>){
 const {rows}=await pool.query('SELECT allowed FROM public.storage_maintenance_health')
 return rows[0]?.allowed===true
}

async function tryMaintenanceLock(db:pg.PoolClient):Promise<boolean>{
 const {rows}=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('pctl.storage.maintenance',0)) AS held")
 return rows[0].held===true
}

// Each guarded batch must claim its own transaction and recheck health
// after the claim. A pause between batches takes effect on the next one.
export async function claimHealthyMaintenance(db:pg.PoolClient){
 return await tryMaintenanceLock(db) && await maintenanceAllowed(db)
}

export type Job={job_kind:'usage'|'retirement';scope_key:string;generation:string;page_size:number;cursor:Record<string,unknown>;cutoff:Date;attempts:number}
export type PickOnlineJob=(db:pg.PoolClient,generation?:string)=>Promise<Job|undefined>
// Ranking is an optimization. Keep the ordinary due-time queue available if
// a busy database or an invalid historical cursor prevents a priority scan.
async function rankedJob(db:pg.PoolClient,pick:PickOnlineJob,generation?:string){
 await db.query('SAVEPOINT rank_usage')
 try{
  await db.query("SET LOCAL statement_timeout='250ms'")
  const job=await pick(db,generation)
  await db.query("SET LOCAL statement_timeout='1s'")
  await db.query('RELEASE SAVEPOINT rank_usage')
  return job
 }catch(error){
  const code=(error as {code?:string}).code
  if(!code || !['57014','22P02','22003','22007','22008'].includes(code))throw error
  await db.query('ROLLBACK TO SAVEPOINT rank_usage')
  console.warn('[usage-history] priority scan deferred',{code})
  return undefined
 }
}

export type Batch=(db:pg.PoolClient,job:Job)=>Promise<{cursor:object;count:number;done:boolean;phase:string}>

// Keep the claim and work in the same bounded transaction. A disconnected
// claimant cannot publish after its successor. No wall-clock lease to steal.
export type MaintenancePool={connect():Promise<pg.PoolClient>}
export async function runMaintenance(pool:MaintenancePool, sample:Health|undefined, work:Batch, kind:Job['job_kind']='usage', generation?:string, pickOnline?:PickOnlineJob){
  const db=await pool.connect()
  let discard=false
  try{
    await db.query(kind==='usage'?'BEGIN ISOLATION LEVEL REPEATABLE READ':'BEGIN')
    await db.query("SET LOCAL statement_timeout='1s'; SET LOCAL lock_timeout='100ms'; SET LOCAL idle_in_transaction_session_timeout='3s'")
    if(!await tryMaintenanceLock(db)){await db.query('ROLLBACK');return 'busy'}
    const ctl=(await db.query(`SELECT *,clock_timestamp() AS clock FROM public.storage_maintenance_control
      WHERE singleton FOR UPDATE`)).rows[0]
    const now=+ctl.clock
    const finish=async (status:string)=>{await db.query('COMMIT');return status}
    if(ctl.paused)return await finish('paused')
    const state=checkBudget(sample,now)
    if(!sample||state!=='ok'){
      await db.query('UPDATE public.storage_maintenance_control SET healthy_since=NULL WHERE singleton')
      return await finish(state)
    }
    // A stale heartbeat or a changed service boot identity restarts the cooldown.
    const fresh=ctl.generation===sample.generation && ctl.last_sample && now-Number(ctl.last_sample)<=20000
    const reset=!fresh||!ctl.healthy_since
    // Both classes share the transaction lock, health and startup jitter.
    // A rolling upgrade keeps the legacy single clock until the additive migration.
    const dual=Object.hasOwn(ctl,'usage_next_run_at')
    const jitter=(clock:'next_run_at'|'usage_next_run_at')=>
      `${clock}=CASE WHEN generation IS DISTINCT FROM $1 THEN clock_timestamp()+make_interval(secs=>$4) ELSE ${clock} END`
    await db.query(`UPDATE public.storage_maintenance_control SET generation=$1,last_sample=$2,
      healthy_since=CASE WHEN $3 THEN clock_timestamp() ELSE healthy_since END,
      ${jitter('next_run_at')}${dual?', '+jitter('usage_next_run_at'):''}
      WHERE singleton`,[sample.generation,new Date(sample.sampledAt),reset,randomInt(61)])
    if(reset||now-Number(ctl.healthy_since)<300000)return await finish('cooldown')
    const offlineDue=Number(ctl.next_run_at)<=now
    const onlineDue=dual && kind==='usage' && Number(ctl.usage_next_run_at)<=now
    if(!offlineDue&&!onlineDue)return await finish('cooldown')
    const online=onlineDue && pickOnline ? await rankedJob(db,pickOnline,generation) : undefined
    const job=online??(await db.query<Job>(`SELECT * FROM public.maintenance_job_progress
      WHERE job_kind=$1 AND ($2::text IS NULL OR generation=$2) AND status='ready' AND next_run_at<=now()
        AND CASE WHEN $3 AND job_kind='usage' AND cursor @> '{"continuous":true}' THEN $4::boolean ELSE $5::boolean END
      ORDER BY next_run_at,scope_key LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [kind,generation,dual,onlineDue,offlineDue])).rows[0]
    if(!job)return await finish(offlineDue && (!dual || kind!=='usage' || onlineDue)?'idle':'cooldown')
    const clock=dual && kind==='usage' && job.cursor.continuous===true?'usage_next_run_at':'next_run_at'
    const key=[job.job_kind,job.scope_key,job.generation]
    const start=performance.now()
    await db.query('SAVEPOINT batch')
    let result='advanced'
    try{
      const step=await work(db,job)
      const elapsed=performance.now()-start
      if(elapsed>2000)throw Error('batch_deadline')
      const updated=await db.query(`UPDATE public.maintenance_job_progress
        SET cursor=$4,verified_count=verified_count+$5,phase=$6,status=$7,page_size=$8,
            next_run_at=CASE WHEN $9::boolean THEN LEAST(clock_timestamp()+interval '60 seconds',
              (date_trunc('hour',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+interval '1 hour')
            ELSE clock_timestamp()+interval '2 seconds' END,attempts=0,last_error_code=NULL
        WHERE job_kind=$1 AND scope_key=$2 AND generation=$3 AND status='ready'`,
        [...key,step.cursor,step.count,step.phase,step.done?'done':'ready',nextBatch(job.page_size,elapsed),
          clock==='usage_next_run_at' && step.phase==='current'])
      if(updated.rowCount!==1)throw Error('claim_lost')
      if(step.done)result='done'
    }catch(error){
      await db.query('ROLLBACK TO SAVEPOINT batch')
      const code=String((error as {code?:string}).code??'')
      await db.query(`UPDATE public.maintenance_job_progress SET attempts=attempts+1,
        status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'ready' END,last_error_code=$4,
        next_run_at=clock_timestamp()+make_interval(secs=>$5),page_size=greatest(1,page_size/2)
        WHERE job_kind=$1 AND scope_key=$2 AND generation=$3`,
        [...key,/^[A-Z0-9]{5}$/.test(code)?code:'batch_failed',Math.min(3600,30*2**job.attempts)+randomInt(15)])
      result='retry'
    }
    await db.query(`UPDATE public.storage_maintenance_control SET ${clock}=clock_timestamp()+interval '2 seconds' WHERE singleton`)
    return await finish(result)
  }catch(e){
    try{await db.query('ROLLBACK')}catch{discard=true}
    throw e
  }finally{db.release(discard)}
}

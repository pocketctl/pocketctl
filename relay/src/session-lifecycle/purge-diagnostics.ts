import type pg from 'pg'

// Sample before the 200 ms lock timeout. The observer never blocks a page,
// queues behind a saturated pool or reads SQL text, parameters or object keys.
const sampleAfterMs=125
const sampling=new WeakSet<pg.Pool>()
type WaitSample =
  | {status:'busy'|'pending'|'missed'|'unavailable'}
  | {status:'active';wait_event_type:string|null;wait_event:string|null}

export interface ChunkPageTiming {
  backend_pid:number
  elapsed_ms:number
  remaining_ms:number
  wait_sample?:WaitSample
}

export function observeChunkPage(pool:pg.Pool,backendPid:number,transactionStart:string,remainingMs:()=>number):()=>ChunkPageTiming{
  const started=performance.now()
  let sample:WaitSample|undefined
  const timer=setTimeout(async()=>{
    if(sampling.has(pool)||pool.waitingCount>0||(!pool.idleCount && pool.totalCount>=pool.options.max)){
      sample={status:'busy'}
      return
    }
    sampling.add(pool)
    sample={status:'pending'}
    try{
      // A reused backend must not contribute a later transaction's wait.
      const {rows}=await pool.query(`SELECT wait_event_type,wait_event
        FROM pg_catalog.pg_stat_get_activity($1::int)
        WHERE state='active' AND xact_start=$2::timestamptz`,[backendPid,transactionStart])
      sample=rows.length ? {status:'active',wait_event_type:rows[0].wait_event_type,wait_event:rows[0].wait_event}
        : {status:'missed'}
    }catch{
      sample={status:'unavailable'}
    }finally{
      sampling.delete(pool)
    }
  },sampleAfterMs)
  timer.unref()
  return ()=>{
    clearTimeout(timer)
    return {backend_pid:backendPid,elapsed_ms:Math.round(performance.now()-started),
      remaining_ms:Math.max(0,remainingMs()),wait_sample:sample}
  }
}

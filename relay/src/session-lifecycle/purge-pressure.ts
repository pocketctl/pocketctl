import { cpus } from 'node:os'
import { randomUUID } from 'node:crypto'
import type pg from 'pg'

export interface PurgeLimits { highCpuPercent:number;lowCpuPercent:number;dutyPercent:number;ackDelayMs:number;foregroundDelayMs:number }
export const defaultPurgeLimits:PurgeLimits={highCpuPercent:80,lowCpuPercent:65,dutyPercent:20,ackDelayMs:1000,foregroundDelayMs:5000}

interface CpuCounters { idle:number; total:number }

export function hostCpuCounters():CpuCounters {
  let idle=0,total=0
  for(const {times} of cpus()){
    idle+=times.idle
    total+=times.idle+times.user+times.sys+times.nice+times.irq
  }
  return {idle,total}
}

/** Sample independently of purge progress, including while a DB page is running. */
export class PurgePressure {
  constructor(private readonly limits:PurgeLimits=defaultPurgeLimits){}
  private previous?:CpuCounters
  private lastSample=-Infinity
  private hotSince?:number
  private coolSince?:number
  private paused=false
  private valid=false

  sample(now:number,current:CpuCounters,foregroundBusy:boolean) {
    const previous=this.previous
    const gap=now-this.lastSample
    this.previous=current
    this.lastSample=now
    this.valid=false
    if(!previous || gap>15_000){
      this.hotSince=undefined
      this.coolSince=undefined
      if(previous)this.paused=true
      return
    }
    const elapsed=current.total-previous.total
    const idle=current.idle-previous.idle
    if(elapsed<=0||idle<0||idle>elapsed){this.paused=true;this.coolSince=undefined;return}
    this.valid=true
    const busy=100*(elapsed-idle)/elapsed
    this.hotSince=busy>=this.limits.highCpuPercent ? this.hotSince??now : undefined
    this.coolSince=!foregroundBusy&&busy<this.limits.lowCpuPercent ? this.coolSince??now : undefined
    if(foregroundBusy || (this.hotSince!==undefined && now-this.hotSince>=30_000))this.paused=true
    if(this.coolSince!==undefined && now-this.coolSince>=60_000)this.paused=false
  }
  allows(now:number){return this.valid && now-this.lastSample<=15_000 && !this.paused}
}

/** Relay and the materializer live in different processes. Publish only a
 * coalesced slow observation; a slow metrics write must never delay an ACK. */
export function purgeAckDelayMs(raw?:string):number{
  if(raw===undefined)return defaultPurgeLimits.ackDelayMs
  if(!/^[1-9]\d*$/.test(raw)||Number(raw)>60_000)throw Error('invalid SESSION_LIFECYCLE_PURGE_ACK_DELAY_MS')
  return Number(raw)
}

export function slowAckReporter(pool:Pick<pg.Pool,'query'>,thresholdMs=defaultPurgeLimits.ackDelayMs){
  let next=0,inFlight=false
  return (latencyMs:number)=>{
    const now=performance.now()
    if(latencyMs<thresholdMs || inFlight || now<next)return
    next=now+10_000
    inFlight=true
    void pool.query(`UPDATE session_lifecycle_purge_control SET
      foreground_busy_until=clock_timestamp()+interval '60 seconds' WHERE singleton`)
      .catch(()=>{/* Worker admission also samples runnable inbox and its own pool. */})
      .finally(()=>{inFlight=false})
  }
}

export const initialPurgeControlSchema = `
  CREATE TABLE IF NOT EXISTS session_lifecycle_purge_control(
    singleton boolean PRIMARY KEY CHECK(singleton),
    paused boolean NOT NULL DEFAULT false,
    next_page_at timestamptz NOT NULL DEFAULT '-infinity',
    foreground_busy_until timestamptz NOT NULL DEFAULT '-infinity',
    ticket uuid);
  ALTER TABLE session_lifecycle_purge_control ADD COLUMN IF NOT EXISTS admission_scope jsonb
    CHECK (jsonb_typeof(admission_scope)='object');
  INSERT INTO session_lifecycle_purge_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;`

export function purgeRestMs(elapsedMs:number,limits:PurgeLimits=defaultPurgeLimits):number{
  return Math.ceil((100/limits.dutyPercent-1)*elapsedMs)
}

/** One shared ticket across all shards and overlapping daily slots. Reserve
 * the full 2 s page + 80% rest on crash. The executor independently fences
 * actual DB work with an xact lock, including recovery after ticket expiry. */
export async function withPurgeTicket(pool:pg.Pool,work:()=>Promise<void>,limits:PurgeLimits=defaultPurgeLimits):Promise<boolean>{
  if(pool.waitingCount>0)return false
  const ticket=randomUUID()
  const claimed=await pool.query(`WITH available AS (
    SELECT singleton FROM session_lifecycle_purge_control WHERE singleton AND NOT paused
      AND next_page_at<=clock_timestamp() AND foreground_busy_until<=clock_timestamp()
      FOR UPDATE SKIP LOCKED
    ), pressure AS (
      SELECT EXISTS (SELECT 1 FROM event_inbox WHERE status=0 AND priority_class IN (0,1)
        AND available_at<statement_timestamp()-($2::int*interval '1 millisecond'))
       OR EXISTS (SELECT 1 FROM (SELECT priority_class,received_at,completed_at FROM event_inbox
        WHERE status=2 AND completed_at>statement_timestamp()-interval '5 seconds'
        ORDER BY completed_at DESC,inbox_id DESC LIMIT 16) recent
        WHERE priority_class IN (0,1) AND completed_at-received_at>($2::int*interval '1 millisecond')) AS busy)
    UPDATE session_lifecycle_purge_control c SET
      foreground_busy_until=CASE WHEN pressure.busy THEN clock_timestamp()+interval '60 seconds' ELSE c.foreground_busy_until END,
      next_page_at=CASE WHEN pressure.busy THEN c.next_page_at ELSE clock_timestamp()+($3::int*interval '1 millisecond') END,
      ticket=CASE WHEN pressure.busy THEN NULL ELSE $1::uuid END
    FROM available,pressure WHERE c.singleton=available.singleton RETURNING c.ticket`,[ticket,limits.foregroundDelayMs,Math.ceil(200_000/limits.dutyPercent)])
  if(claimed.rows[0]?.ticket!==ticket)return false
  const start=performance.now()
  try{await work();return true}
  finally{
    const restMs=purgeRestMs(performance.now()-start,limits)
    await pool.query(`UPDATE session_lifecycle_purge_control SET ticket=NULL,
      next_page_at=clock_timestamp()+($2::bigint*interval '1 millisecond') WHERE singleton AND ticket=$1`,[ticket,restMs])
  }
}

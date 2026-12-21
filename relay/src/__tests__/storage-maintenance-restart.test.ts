import type pg from 'pg'
import {createHistoryWorker} from '../usage-analytics/history-worker.js'
import {it,expect,vi} from 'vitest'
import {checkBudget, nextBatch, initialDelay, type Health} from '../ops/storage-maintenance.js'

const ok:Health={generation:'r1:w1:m1',readyAt:0,sampledAt:200000,cpu:23,pool:20,oldest:1,oldestLimit:10,p95:8,p95Limit:12,wal:1,walLimit:10,free:1000,freeFloor:250}
it('never catches up on cold start or absent samples',()=>{
 expect(initialDelay(()=>0)).toBe(5000)
 expect(initialDelay(()=>0.99)).toBeLessThanOrEqual(15000)
 for(const h of [undefined,{...ok,readyAt:190000},{...ok,cpu:71},{...ok,pool:76},{...ok,wal:30},{...ok,p95:19},{...ok,sampledAt:179000},{...ok,free:50},{...ok,oldest:12},{...ok,cpu:NaN}])
   expect(checkBudget(h,200000)).not.toBe('ok')
 expect(checkBudget(ok,200000)).toBe('ok')
})
it('keeps a bounded batch and backs off on slow pages',()=>{
 expect(nextBatch(128,201)).toBe(64)
 expect(nextBatch(1,201)).toBe(1)
 expect(nextBatch(128,10)).toBe(128)
})

it('ten boots and real timer callbacks cannot start history when the gate is paused',async()=>{
 vi.useFakeTimers()
 vi.stubEnv('STORAGE_MAINTENANCE_GUARD','1')
 vi.stubEnv('PERSONAL_USAGE_REPORT_WRITE','false')
 const calls:string[]=[]
 const query=async(sql:string)=>{
  calls.push(sql)
  if(sql.includes('pctl.storage.maintenance'))return {rows:[{held:true}]}
  return {rows:sql.includes('storage_maintenance_health')?[{allowed:false}]:[]}
 }
 const release=vi.fn()
 const pool={query,connect:async()=>({query,release})} as unknown as pg.Pool
 const worker=createHistoryWorker(pool,{online:5000,history:120000})
 try{
  for(let i=0;i<10;i++){
   worker.start()
   await vi.advanceTimersByTimeAsync(4999)
   await worker.stop()
  }
  expect(calls).toHaveLength(0)
  worker.start()
  await vi.advanceTimersByTimeAsync(120001)
  expect(calls.filter(s=>s.includes('storage_maintenance_health'))).toHaveLength(1)
  expect(calls.filter(s=>!s.includes('hourly_through'))).toEqual([
   'BEGIN',expect.stringContaining('SET LOCAL'),expect.stringContaining('pctl.storage.maintenance'),
   expect.stringContaining('storage_maintenance_health'),'ROLLBACK',
  ])
  expect(release).toHaveBeenCalledWith(false)
  await worker.stop()
  expect(vi.getTimerCount()).toBe(0)
 }finally{await worker.stop();vi.useRealTimers();vi.unstubAllEnvs()}
})
it('does not let an in-flight old boot reschedule a second timer',async()=>{
 vi.useFakeTimers()
 let resolve!:()=>void
 const promise=new Promise<void>(r=>{resolve=r})
 const blocked={promise,resolve}
 const pool={query:async()=>{await blocked.promise;return {rows:[]}}} as unknown as pg.Pool
 const worker=createHistoryWorker(pool)
 try{
  worker.start()
  await vi.advanceTimersByTimeAsync(16000)
  const stopped=worker.stop()
  worker.start()
  blocked.resolve()
  await stopped
  await vi.advanceTimersByTimeAsync(1)
  expect(vi.getTimerCount()).toBe(1)
 }finally{blocked.resolve();await worker.stop();vi.useRealTimers()}
})

it.each([2,3,4])('rechecks the guard between the candidate scan, both prunes and the revision build at batch %i',async pauseAt=>{
 vi.useFakeTimers()
 vi.stubEnv('STORAGE_MAINTENANCE_GUARD','1')
 vi.stubEnv('PERSONAL_USAGE_REPORT_WRITE','true')
 const batches:string[][]=[]
 const pool={
  query:async(sql:string)=>({rows:sql.includes('has_table_privilege')?[{allowed:true}]:[]}),
  connect:async()=>{
   const log:string[]=[]
   batches.push(log)
   return {release:()=>log.push('released'),query:async(sql:string)=>{
    log.push(sql)
    if(sql.includes('pctl.storage.maintenance'))return {rows:[{held:true}]}
    if(sql.includes('storage_maintenance_health'))return {rows:[{allowed:batches.length<pauseAt}]}
    return {rows:[],rowCount:0}
   }}
  }
 } as unknown as pg.Pool
 const worker=createHistoryWorker(pool,{online:0,history:0})
 try{
  worker.start()
  await vi.advanceTimersByTimeAsync(1)
  await worker.stop()
  expect(batches).toHaveLength(pauseAt)
  for(const [i,log] of batches.entries()){
   expect(log.slice(0,4)).toEqual([expect.stringContaining('BEGIN'),expect.stringContaining('SET LOCAL'),
    expect.stringContaining('pctl.storage.maintenance'),expect.stringContaining('storage_maintenance_health')])
   if(i+1===pauseAt)expect(log.slice(4)).toEqual(['ROLLBACK','released'])
   else expect(log.slice(4)).toEqual([expect.stringContaining(['ORDER BY day DESC','DELETE FROM public.usage_hourly_reports','DELETE FROM public.usage_history_days'][i]),'COMMIT','released'])
  }
 }finally{await worker.stop();vi.useRealTimers();vi.unstubAllEnvs()}
})

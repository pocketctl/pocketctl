import { describe,expect,it,vi } from 'vitest'
import type pg from 'pg'
import { observeChunkPage } from '../session-lifecycle/purge-diagnostics.js'
import { maintenanceLoop } from '../session-lifecycle/maintenance-loop.js'
import { defaultPurgeLimits, purgeRestMs, PurgePressure,slowAckReporter } from '../session-lifecycle/purge-pressure.js'

describe('purge work yields to foreground pressure',()=>{
  it('charges the same duty cycle for scheduling and the shared ticket',()=>{
    expect(purgeRestMs(3.2)).toBe(13)
    expect(purgeRestMs(250,defaultPurgeLimits)).toBe(1000)
    expect(purgeRestMs(250,{...defaultPurgeLimits,dutyPercent:10})).toBe(2250)
  })

  it('cancels fast-page timers and never queues diagnostic reads on a saturated pool',async()=>{
    vi.useFakeTimers()
    const query=vi.fn()
    const pool={query,waitingCount:0,idleCount:0,totalCount:1,options:{max:1}} as unknown as pg.Pool
    try{
      const fast=observeChunkPage(pool,17,'tx',()=>1800)
      expect(fast().wait_sample).toBeUndefined()
      const busy=observeChunkPage(pool,18,'tx',()=>-1)
      await vi.advanceTimersByTimeAsync(500)
      expect(busy()).toMatchObject({backend_pid:18,remaining_ms:0,wait_sample:{status:'busy'}})
      expect(query).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }finally{vi.useRealTimers()}
  })

  it('bounds observers and keeps errors and late samples out of the attempt',async()=>{
    vi.useFakeTimers()
    let resolve!:(value:unknown)=>void
    const query=vi.fn().mockReturnValueOnce(new Promise(done=>{resolve=done}))
      .mockRejectedValueOnce(Error('private detail')).mockResolvedValueOnce({rows:[]})
    const pool={query,waitingCount:0,idleCount:1} as unknown as pg.Pool
    const observe=()=>observeChunkPage(pool,19,'tx-time',()=>970)
    try{
      const a=observe(),b=observe()
      await vi.advanceTimersByTimeAsync(200)
      expect(query).toHaveBeenCalledTimes(1)
      expect(query).toHaveBeenCalledWith(expect.stringContaining('xact_start=$2'),[19,'tx-time'])
      const snapshot=a()
      expect(b().wait_sample).toEqual({status:'busy'})
      resolve({rows:[{wait_event_type:'Lock',wait_event:'tuple'}]})
      await vi.advanceTimersByTimeAsync(1)
      expect(snapshot.wait_sample).toEqual({status:'pending'})
      const failed=observe()
      await vi.advanceTimersByTimeAsync(200)
      expect(failed().wait_sample).toEqual({status:'unavailable'})
      const missed=observe()
      await vi.advanceTimersByTimeAsync(200)
      expect(missed().wait_sample).toEqual({status:'missed'})
    }finally{vi.useRealTimers()}
  })

  it('requires sustained CPU pressure and a full cool interval; stale samples pause work',()=>{
    const gate=new PurgePressure()
    let total=0,idle=0
    const sample=(t:number,busy:number,waiting=false)=>{
      total+=100;idle+=100-busy
      gate.sample(t,{total,idle},waiting)
      return gate.allows(t)
    }
    expect(sample(0,90)).toBe(false)
    for(let t=5_000;t<=30_000;t+=5000)expect(sample(t,90)).toBe(true)
    expect(sample(35_000,90)).toBe(false)
    for(let t=40_000;t<100_000;t+=5000)expect(sample(t,60)).toBe(false)
    expect(sample(100_000,60)).toBe(true)
    expect(sample(105_000,60,true)).toBe(false)
    expect(gate.allows(121_000)).toBe(false)
    expect(sample(140_000,55)).toBe(false)
  })

  it('coalesces slow ACKs and never awaits their signal write',()=>{
    const query=vi.fn().mockResolvedValue({})
    const observe=slowAckReporter({query} as never)
    observe(70);expect(query).not.toHaveBeenCalled()
    observe(1400);observe(2200);expect(query).toHaveBeenCalledTimes(1)
  })

  it('independent loops keep making progress while another pass is blocked',async()=>{
    vi.useFakeTimers()
    let unblock!:()=>void
    const long=maintenanceLoop(()=>new Promise<void>(resolve=>{unblock=resolve}),()=>50,()=>{})
    const count=vi.fn(async()=>{})
    const short=maintenanceLoop(count,()=>50,()=>{})
    try{
      long.start();short.start()
      await vi.advanceTimersByTimeAsync(150)
      expect(count).toHaveBeenCalledTimes(4)
    }finally{
      unblock()
      await Promise.all([long.stop(),short.stop()])
      vi.useRealTimers()
    }
  })
})

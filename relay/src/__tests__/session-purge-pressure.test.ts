import { describe,expect,it,vi } from 'vitest'
import { maintenanceLoop } from '../session-lifecycle/maintenance-loop.js'
import { PurgePressure,slowAckReporter } from '../session-lifecycle/purge-pressure.js'

describe('purge work yields to foreground pressure',()=>{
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

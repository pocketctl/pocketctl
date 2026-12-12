import type pg from 'pg'
import {afterEach,expect,test,vi} from 'vitest'
import type {AttentionInboxService} from '../attention-inbox/service.js'
import type {TeamEvent} from '../team/types.js'
import {TeamCallApprovalPolicies} from '../team/call-approval-policy.js'

afterEach(()=>vi.useRealTimers())

test('backs off to an eight second recovery scan, coalesces wakeups and stops cleanly',async()=>{
 vi.useFakeTimers()
 const query=vi.fn(async()=>({rows:[],rowCount:0}))
 const policies=new TeamCallApprovalPolicies({query} as unknown as pg.Pool,{} as AttentionInboxService)
 const notice={kind:'status',content:'waiting_owner'} as TeamEvent
 policies.start()
 await vi.advanceTimersByTimeAsync(20_000)
 expect(query).toHaveBeenCalledTimes(5) // 0, 1, 3, 7 and 15 seconds
 expect(query.mock.calls.every(([arg]:unknown[]) => (arg as {name:string}).name==='team-approval-ready-calls-v1')).toBe(true)
 await vi.advanceTimersByTimeAsync(20_000)
 expect(query).toHaveBeenCalledTimes(8)
 let done!:()=>void
 const inFlight=new Promise<void>(resolve=>{done=resolve})
 query.mockImplementationOnce(async()=>{await inFlight;return {rows:[],rowCount:0}})
 policies.onTeamEvent(notice)
 policies.onTeamEvent(notice)
 await vi.advanceTimersByTimeAsync(0)
 expect(query).toHaveBeenCalledTimes(9)
 policies.onTeamEvent(notice)
 policies.onTeamEvent(notice)
 await vi.advanceTimersByTimeAsync(9_000)
 expect(query).toHaveBeenCalledTimes(9)
 done()
 await vi.advanceTimersByTimeAsync(1)
 expect(query).toHaveBeenCalledTimes(10)
 await policies.stop()
 policies.onTeamEvent(notice)
 await vi.advanceTimersByTimeAsync(8_000)
 expect(query).toHaveBeenCalledTimes(10)
 policies.start()
 await vi.advanceTimersByTimeAsync(0)
 expect(query).toHaveBeenCalledTimes(11)
 await policies.stop()
})

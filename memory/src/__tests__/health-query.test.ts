import {test,expect,vi} from 'vitest'
import {queryHealth} from '../reporting/health-query.js'
test('bounds pool checkout and returns a late connection without leaking it',async()=>{
 let resolve!:(c:any)=>void
 const release=vi.fn(),query=vi.fn()
 const result=queryHealth({query,connect:()=>new Promise<any>(r=>{resolve=r})} as never,'SELECT 1',{checkoutTimeoutMs:10})
 await expect(result).rejects.toThrow('health_checkout_timeout')
 resolve({release,query});await new Promise(r=>setTimeout(r,0))
 expect(release).toHaveBeenCalledTimes(1);expect(query).not.toHaveBeenCalled()
})

test('lifecycle probes disable expression compilation only inside their bounded read transaction',async()=>{
 const query=vi.fn(async()=>({rows:[]})),release=vi.fn()
 const pool={query,connect:async()=>({query,release})}
 await queryHealth(pool as never,'SELECT 1',{disableJit:true})
 expect(query.mock.calls).toEqual([['BEGIN READ ONLY'],["SET LOCAL statement_timeout='3s'"],['SET LOCAL jit=off'],['SELECT 1'],['COMMIT']])
 expect(release).toHaveBeenCalledOnce()
})

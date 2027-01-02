import {AsyncLocalStorage} from 'node:async_hooks'

// Never log an exception, endpoint, request id, principal or material.
type Stage = 'snapshot'|'owned'|'inspect'|'resample'|'materials'|'hydrate'|'authorize'|'history'|'response'
const context = new AsyncLocalStorage<{stage:Stage, start:number, elapsed:Partial<Record<Stage,number>>}>()

export function catalogStage(stage:Stage) {
  const c = context.getStore()
  if (!c) return
  const now = performance.now()
  c.elapsed[c.stage] = (c.elapsed[c.stage] ?? 0) + Math.round(now - c.start)
  c.start = now
  c.stage = stage
}

export async function tracedCatalog<T>(work:()=>Promise<T>):Promise<T> {
  if (process.env.POCKETCTL_PILOT_TRACE !== '1') return work()
  const start = performance.now()
  return context.run({stage:'snapshot',start,elapsed:{}},async()=>{
    let result = 'ok'
    try { return await work() }
    catch (error) {
      const reason = error instanceof Error ? error.message : ''
      result = ['denied','changed','busy','unavailable','expired','row_changed'].includes(reason)
        ? reason : reason === 'session history not accessible' ? 'history_scope' : 'unconfirmed'
      throw error
    } finally {
      const c = context.getStore()!
      const stage = c.stage
      catalogStage('response')
      console.info('[handoff-catalog]',JSON.stringify({at:Date.now(),stage,result,ms:Math.round(performance.now()-start),elapsed:c.elapsed}))
    }
  })
}

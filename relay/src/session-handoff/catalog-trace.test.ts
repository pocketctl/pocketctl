import {it,vi,expect} from 'vitest'
import {tracedCatalog,catalogStage} from './catalog-trace.js'
it('keeps concurrent catalog stages separate without logging raw failures or results',async()=>{
 const log=vi.spyOn(console,'info').mockImplementation(()=>{})
 try{
  vi.stubEnv('POCKETCTL_PILOT_TRACE','0')
  expect(await tracedCatalog(async()=>1)).toBe(1)
  expect(log).not.toHaveBeenCalled()
  vi.stubEnv('POCKETCTL_PILOT_TRACE','1')
  const failure=new Error('private-payload')
  const a=tracedCatalog(async()=>{catalogStage('hydrate');await Promise.resolve();throw failure})
  const b=tracedCatalog(async()=>{catalogStage('history');return 'private-result'})
  await expect(a).rejects.toBe(failure)
  expect(await b).toBe('private-result')
  expect(JSON.stringify(log.mock.calls)).not.toContain('private')
  expect(log.mock.calls.map(([,value])=>JSON.parse(value))).toEqual(expect.arrayContaining([
   expect.objectContaining({stage:'hydrate',result:'unconfirmed'}),
   expect.objectContaining({stage:'history',result:'ok'})
  ]))
 }finally{vi.unstubAllEnvs();log.mockRestore()}
})

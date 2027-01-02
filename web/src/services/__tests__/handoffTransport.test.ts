import { afterEach, expect, test, vi } from 'vitest'
import { handoffTransport } from '../handoffTransport'
const auth=vi.hoisted(()=>({accessToken:{value:'fixture'}}))
vi.mock('../../composables/useAuth',()=>({useAuth:()=>auth}))
vi.mock('../../composables/useEnv',()=>({getRelayOrigin:()=>''}))
const source={daemon_id:'h',session_id:'s',row:'1',revision:'1'}
const client=()=>handoffTransport({scope:'fixture',available:()=>true,open:()=>{}})
afterEach(()=>{vi.unstubAllGlobals(); auth.accessToken.value='fixture'})
test('a rejected creation is never automatically submitted again',async()=>{
  const fetch=vi.fn().mockResolvedValue({status:401})
  vi.stubGlobal('fetch',fetch)
  await expect(client().submit({source,request_id:'create-100',operation:'create',mode:'execute',grant:'g',cross_host:false})).rejects.toThrow('denied')
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url,options]=fetch.mock.calls[0]
  expect(url).toBe('/api/session-handoffs/submit')
  expect(JSON.parse(options.body)).not.toHaveProperty('prompt')
  expect(options.redirect).toBe('error')
})
test('late reads after account changes are discarded',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>({status:200,ok:true,json:async()=>{auth.accessToken.value='changed';return {}}})))
  await expect(client().catalog(source)).rejects.toThrow('changed')
})
test('check only queries original request and does not transmit material',async()=>{
  const fetch=vi.fn().mockResolvedValue({status:200,ok:true,json:async()=>({phase:'waiting'})})
  vi.stubGlobal('fetch',fetch)
  await client().check(source,'send-100')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][0]).toBe('/api/session-handoffs/check')
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({source,request_id:'send-100'})
})

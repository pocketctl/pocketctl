import { afterEach, expect, test, vi } from 'vitest'
import { handoffTransport } from './handoffTransport'

const auth=vi.hoisted(()=>({accessToken:{value:'test-only'}}))
vi.mock('../composables/useAuth',()=>({useAuth:()=>auth}))
vi.mock('../composables/useEnv',()=>({getRelayOrigin:()=> 'http://127.0.0.1'}))
const source={row:'9007199254740993',daemon_id:'local',session_id:'source',revision:'a'}
const client=()=>handoffTransport({scope:'initial',available:()=>true,open:()=>{}})
afterEach(()=>{vi.unstubAllGlobals();auth.accessToken.value='test-only'})

test.each([[401,'denied'],[403,'denied'],[404,'unavailable'],[409,'changed'],[413,'overflow'],[503,'unconfirmed']] as const)(
  'review preview maps %i without retry or extra context',async(status,reason)=>{
    const fetch=vi.fn(async (_url:string,_options:RequestInit)=>new Response(null,{status}))
    vi.stubGlobal('fetch',fetch)
    const input={...source,unrelated:'omit'}
    await expect(client().reviewFiles!(input)).rejects.toThrow(reason)
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url,options]=fetch.mock.calls[0]
    expect(url).toBe('http://127.0.0.1/api/pilot/review-files')
    expect(options).toMatchObject({method:'POST',cache:'no-store',redirect:'error',headers:{Authorization:'Bearer test-only'}})
    expect(JSON.parse(String(options.body))).toEqual(source)
  })
test('account changes discard a late preview before reading any manifest',async()=>{
  const fetch=vi.fn(async()=>{
    auth.accessToken.value='other'
    return Response.json(null)
  })
  vi.stubGlobal('fetch',fetch)
  await expect(client().reviewFiles!({...source,row:'01'})).rejects.toThrow('changed')
  expect(fetch).not.toHaveBeenCalled()
  await expect(client().reviewFiles!(source)).rejects.toThrow('changed')
  expect(fetch).toHaveBeenCalledTimes(1)
})
test('token rotation after a successful write is unknown, not a pre-dispatch rejection',async()=>{
  const fetch=vi.fn(async()=>{
    auth.accessToken.value='renewed'
    return Response.json({phase:'created'})
  })
  vi.stubGlobal('fetch',fetch)
  await expect(client().submit({operation:'create',mode:'review',source,request_id:'fresh-request',
    grant:'new-target',cross_host:false})).rejects.toThrow('unconfirmed')
  expect(fetch).toHaveBeenCalledTimes(1)
})

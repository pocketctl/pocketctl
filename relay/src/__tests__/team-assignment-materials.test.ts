import type pg from 'pg'
import {describe, expect, it, vi} from 'vitest'
import {TeamMemoryContextBridge} from '../team/memory-context-bridge.js'
import type {TeamContextReference} from '../team/types.js'

const installation='11111111-1111-4111-8111-111111111111'
const scope='22222222-2222-4222-8222-222222222222'
const source='33333333-3333-4333-8333-333333333333'
const version='44444444-4444-4444-8444-444444444444'
const ref:TeamContextReference={source_kind:'memory_claim',source_id:source,source_version:version,installation_id:installation,owner_scope_id:scope}
const event:TeamContextReference={source_kind:'team_event',source_id:'public',source_version:'1',installation_id:null,owner_scope_id:null}
const other={...ref,source_kind:'wiki_section' as const,source_id:'55555555-5555-4555-8555-555555555555'}
const items=[{item_id:'alpha',owner_user_id:11},{item_id:'beta',owner_user_id:12},{item_id:'again',owner_user_id:12}]
function fixture(check:(references:TeamContextReference[])=>Response,denied:number[]=[]){
  const db={query:vi.fn(async()=>({rows:[{team_id:'team',participant_user_ids:[7,8,11],installation_id:installation,owner_scope_id:scope,owner_scope_kind:'team'}]}))} as unknown as pg.PoolClient
  const mint=vi.fn(async({userId}:{userId:number})=>denied.includes(userId)?{ok:false as const,code:'not_found' as const,message:'restricted'}:
    {ok:true as const,token:'secret-test-token',expiresInSeconds:60,providerId:'pocketctl-memory',providerPublicOrigin:'http://memory.test',
      bindings:[{installation_id:installation,owner_scope_kind:'team' as const,owner_scope_id:scope,membership_id:'test',membership_revision:'1',authorization_epoch:'1',permissions:['read']}]})
  const fetchImpl=vi.fn(async(_url:unknown,init:RequestInit)=>check(JSON.parse(String(init.body)).references))
  const bridge=new TeamMemoryContextBridge({query:()=>{throw Error('must use the confirmation transaction')}} as unknown as pg.Pool,{mint},{enabled:true,fetchImpl:fetchImpl as typeof fetch})
  return {mint,fetchImpl,db,validate:()=>bridge.validateAssignment(db,{sessionId:'session',actorUserId:7,contextAuthorUserId:15,references:[event,ref,other],items})}
}
const ok=(refs:TeamContextReference[])=>Response.json({valid:true,references:refs.map(({source_kind,source_id,source_version})=>({source_kind,source_id,source_version}))})
describe('required Memory material at group assignment confirmation',()=>{
  it('checks the exact selected versions, participants and every distinct executor in the transaction',async()=>{
    const f=fixture(ok)
    await f.validate()
    expect(f.mint.mock.calls.map(([input])=>input.userId).sort()).toEqual([11,12,15,7,8])
    expect(f.mint.mock.calls.every(call=>Reflect.get(call,1)===f.db)).toBe(true)
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })
  it('identifies only the missing entry by its original Context position and never returns source data',async()=>{
    const f=fixture(refs=>refs.some(r=>r.source_id===other.source_id)?Response.json({error:{code:'missing_source'}},{status:404}):ok(refs))
    await expect(f.validate()).rejects.toMatchObject({code:'assignment_material_unavailable',reason:'source_unavailable',affectedItemIds:['alpha','beta','again'],affectedMaterials:[{reference_index:2,source_kind:'wiki_section'}]})
  })
  it('reports all rows for a receiver that lost read access independently of other receivers',async()=>{
    const f=fixture(ok,[12])
    await expect(f.validate()).rejects.toMatchObject({reason:'read_access_changed',affectedItemIds:['beta','again'],affectedMaterials:[{reference_index:1,source_kind:'memory_claim'},{reference_index:2,source_kind:'wiki_section'}]})
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })
  it('blocks the entire shared selection when a non-executing participant loses read access',async()=>{
    await expect(fixture(ok,[8]).validate()).rejects.toMatchObject({reason:'read_access_changed',affectedItemIds:['alpha','beta','again']})
  })
  it('also checks the frozen Context author used at dispatch even after the author leaves the session',async()=>{
    await expect(fixture(ok,[15]).validate()).rejects.toMatchObject({reason:'read_access_changed',affectedItemIds:['alpha','beta','again']})
  })
  it.each([()=>{throw Error('private URL')},()=>new Response(null,{status:503}),()=>Response.json({}, {status:404}),()=>Response.json({}),()=>ok([])])('fails closed with a retryable verification failure',async(check)=>{
    await expect(fixture(check).validate()).rejects.toMatchObject({code:'assignment_material_unavailable',reason:'verification_unavailable'})
  })
})

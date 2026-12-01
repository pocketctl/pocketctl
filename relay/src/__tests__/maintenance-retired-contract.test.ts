import {test,expect} from 'vitest'
import Fastify from 'fastify'
import {randomUUID} from 'node:crypto'
import {registerMaintenanceRoutes} from '../extensions/maintenance-routes.js'
import {maintenanceCounterRules} from '../session-lifecycle/maintenance-contract.js'
import {mergeMaintenanceCounts} from '../session-lifecycle/maintenance-summary.js'
import {signProviderExtensionToken} from '../extensions/provider-auth.js'
test('accepts every personal maintenance counter and rejects unknown keys and non-counts',async()=>{
 const app=Fastify(),secret='maintenance-test-secret',issuer='http://relay.test'
 // Persistence is outside this HTTP validation test; authentication and route are real.
 const writes:any[]=[]
 const pool={query:async(_sql:string,args:any[])=>{writes.push(args);return {rows:[{}],rowCount:1}}}
 registerMaintenanceRoutes(app,{pool:pool as any,mode:'enabled',providerJwtSecret:secret,issuer})
 const slot=new Date(Date.now()-86400000);slot.setUTCHours(19,0,0,0)
 const body={installation_id:randomUUID(),scheduled_at:slot.toISOString(),revision:12,state:'completed',counts:Object.fromEntries(Object.keys(maintenanceCounterRules).map((key,index)=>[key,index])),started_at:slot.toISOString(),completed_at:slot.toISOString()}
 const headers={authorization:'Bearer '+signProviderExtensionToken({providerId:'pocketctl-memory',credentialId:randomUUID(),secret,issuer})}
 try{
  const response=await app.inject({method:'POST',url:'/api/extensions/v1/maintenance',headers,payload:body})
  expect(response.statusCode).toBe(200);expect(response.json()).toEqual({accepted:true})
  expect(JSON.parse(writes[0][5])).toEqual(body.counts)
  for(const counts of [{private_field:1},{failure_arbitrary:1},{jobs:1},{failure_cleaned:-1},{failure_retention:0.5},{failure_cleaned:'1'},{failure_last_success_epoch:Number.MAX_SAFE_INTEGER+1}]){
   expect((await app.inject({method:'POST',url:'/api/extensions/v1/maintenance',headers,payload:{...body,counts}})).statusCode).toBe(400)
  }
  expect(writes).toHaveLength(1)
 }finally{await app.close()}
})

test('combines ages and timestamps by maximum across installation snapshots',()=>{
 const totals:Record<string,number>={}
 mergeMaintenanceCounts(totals,{failure_cleaned:2,failure_eligible:3,failure_oldest_eligible_seconds:100,failure_last_success_epoch:1000})
 mergeMaintenanceCounts(totals,{failure_cleaned:4,failure_eligible:1,failure_oldest_eligible_seconds:80,failure_last_success_epoch:2000})
 expect(totals).toEqual({failure_cleaned:6,failure_eligible:4,failure_oldest_eligible_seconds:100,failure_last_success_epoch:2000})
})

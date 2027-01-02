import {it,expect} from 'vitest'
import {validObservation, observationKey, type Observation} from './host.js'

it('requires an explicit immutable observation for each exact host and session',()=>{
 const base:Observation={role:'source',source:'terminal',host:'h',session:'s',cwd:'/work',started:'2026-01-01',
   generation:'g',idle:true,workspace:'w',approval:'on-request',sandbox:'workspace-write',mutable:false}
 for(const r of [base,{...base,role:'review',source:'daemon',approval:'never',sandbox:'read-only'} as Observation]){
   expect(validObservation(r,'h','s')).toBe(true)
   expect(observationKey({...r,idle:false})).toBe(observationKey(r))
   for(const change of [{cwd:'/replaced'},{workspace:'other'},{generation:'changed'},{started:'2026-12-30'}])
     expect(observationKey({...r,...change})).not.toBe(observationKey(r))
   for(const change of [{session:'wrong'},{host:'other'},{workspace:undefined},{mutable:undefined},
     {generation:''},{mutable:true},{started:''},{role:'unbound'},{cwd:'relative'},{idle:undefined},
     {source:'observer'},{sandbox:'full-access'},{approval:'unknown'}])
      expect(validObservation({...r,...change} as Observation,'h','s')).toBe(false)
 }
})

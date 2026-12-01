import {it,expect} from 'vitest'
import {amounts,tokenDashboard} from '../usage-analytics/token-service.js'
import type {TokenRow} from '../usage-analytics/token-repository.js'
const row=(date:string,total:string,more:Partial<TokenRow>={}):TokenRow=>({owner_user_id:1,daemon_id:'d',source_session:'s',agent_type:'codex',model:'m',date,input:total,output:'0',cache_read:'0',cache_create:'0',total,requests:null,verified:true,attribution_revoked:false,parent_session_id:null,child_agent_id:null,...more})
it('all excludes366th day,heatmap stays90 and overview does not follow today',()=>{const d=tokenDashboard([row('2025-11-14','99999'),row('2025-11-15','10'),row('2026-11-14','20')],{kind:'personal',actorUserId:1,authorizationRevision:'1',windows:[],daemons:[]},'today',new Date('2026-11-14T12:00:00Z'));expect(d.overview.all.total).toBe('30');expect(d.analysis.total).toBe('20');expect(d.heatmap.days).toHaveLength(90)})
it('unknown components staynull and precision is exact',()=>{expect(amounts([row('2026-11-14','9007199254740993',{input:null})]).total).toBe('9007199254740993');expect(amounts([row('2026-11-14','5'),row('2026-11-14','7',{input:null})]).input).toBeNull();expect(amounts([]).total).toBeNull()})
it('request identities deduplicate across grouped rows',()=>{expect(amounts([row('2026-11-14','5',{requests:'1',request_keys:['r']}),row('2026-11-14','7',{requests:'1',request_keys:['r']})]).requests).toBe('1')})

it('reconciles each period on its own, preserving unknowns and confirmed request identities', () => {
 const scope = {kind:'personal' as const, actorUserId:1, authorizationRevision:'1', windows:[], daemons:[]}
 const missing = {input:null, output:null, cache_read:null, cache_create:null}
 const rows = [
  row('2026-11-27','7',{...missing}),
  row('2026-11-29','0',{requests:'0',request_keys:[]}),
  row('2026-11-30','9993',{input:'100',output:'50',cache_read:'9843',requests:'2',request_keys:['a','b']}),
  row('2026-11-30','7',{...missing,requests:null,request_keys:['b','c']}),
  row('2026-12-01','100',{requests:'1',request_keys:['a']}),
 ]
 const at = new Date('2026-12-01T12:00:00Z')
 const dashboard = tokenDashboard(rows,scope,'7d',at)
 const day = (date:string) => dashboard.analysis.series.find(bucket=>bucket.bucket_start.startsWith(date))!
 const expected = {
  total:'10000',input:null,requests:null,confirmed_requests:'3',
  composition:{input:'100',output:'50',cache_read:'9843',cache_create:'0',known_total:'9993',unknown_total:'7'},
 }
 expect(day('2026-11-30')).toMatchObject(expected)
 expect(dashboard.heatmap.days.find(d=>d.date==='2026-11-30')).toMatchObject(expected)
 expect(day('2026-11-27').composition).toMatchObject({input:null,known_total:'0',unknown_total:'7'})
 expect(day('2026-11-27').confirmed_requests).toBeUndefined()
 expect(day('2026-11-28')).toMatchObject({total:null,requests:null,coverage:'not_collected'})
 expect(day('2026-11-28').composition).toBeUndefined()
 expect(day('2026-11-29')).toMatchObject({total:'0',input:'0',requests:'0'})
 expect(day('2026-12-01')).toMatchObject({total:'100',input:'100',requests:'1'})
 const weekly = tokenDashboard([row('2026-10-20','1'),...rows],scope,'all',at).analysis
 expect(weekly.granularity).toBe('week')
 expect(weekly.series.at(-1)).toMatchObject({total:'10100',confirmed_requests:'3',composition:{known_total:'10093',unknown_total:'7'}})
})
it('distribution uses descending amount, then stable identity',()=>{const d=tokenDashboard([row('2026-11-14','100',{model:'a'}),row('2026-11-14','200',{model:'z'})],{kind:'personal',actorUserId:1,authorizationRevision:'1',windows:[],daemons:[]},'all',new Date('2026-11-14T12:00:00Z'));expect(d.distributions.model.map(r=>r.id)).toEqual(['z','a'])})

it('single-pass aggregation preserves13 buckets, cross-model request identity, nullable components and exact totals',()=>{const scope={kind:'personal' as const,actorUserId:1,authorizationRevision:'1',windows:[],daemons:[]};const data=[row('2025-11-15','9007199254740993',{model:'a',requests:'1',request_keys:['shared']}),row('2026-11-14','7',{model:'b',requests:'1',request_keys:['shared']})];let d=tokenDashboard(data,scope,'all',new Date('2026-11-14T12:00:00Z'));expect(d.analysis.total).toBe('9007199254741000');expect(d.analysis.requests).toBe('1');expect(d.analysis.series).toHaveLength(13);expect(d.analysis.series.reduce((n,r)=>n+BigInt(r.total??0),0n)).toBe(9007199254741000n);for(const key of ['host','agent','model'] as const)expect(d.distributions[key].reduce((n,r)=>n+BigInt(r.total??0),0n)).toBe(9007199254741000n);expect(d.heatmap.days).toHaveLength(90);expect(d.overview.today.total).toBe('7');d=tokenDashboard([...data,row('2026-11-14','100',{model:'unknown',input:null,output:null,cache_read:null,cache_create:null,requests:null})],scope,'all',new Date('2026-11-14T12:00:00Z'));expect(d.analysis.total).toBe('9007199254741100');expect(d.analysis.input).toBeNull();expect(d.analysis.requests).toBeNull()})

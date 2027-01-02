import {randomUUID} from 'node:crypto'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import fastify from 'fastify'
import pg from 'pg'
import {expect,test,vi} from 'vitest'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {signAccessToken} from '../auth.js'
import {initDB,upsertSession} from '../db.js'
import {personalBoardScope,registerPilot} from './routes.js'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')(
 'partial Board is personal-only and resamples the entire grant after SQL',async()=>{
 const pool=new pg.Pool({connectionString:url,max:1})
 const app=fastify()
 const file=join(mkdtempSync(join(tmpdir(),'board-policy-')),'scope')
 try{
  await assertDurableIngressTestDatabase(pool,url!)
  await initDB(pool)
  async function account(){
   const email=randomUUID()+'@example.test'
   const id=Number((await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[email])).rows[0].id)
   return {id,authorization:'Bearer '+await signAccessToken(id,email)}
  }
  const owner=await account(),other=await account()
  const hosts=[randomUUID(),randomUUID(),randomUUID()].sort()
  for(const [i,h] of hosts.entries()){
   await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'fixture')",[h,owner.id])
   await upsertSession(pool,randomUUID(),h,'codex','/sample','idle','fixture',i?'daemon':'terminal',undefined,owner.id,undefined,'managed')
  }
  const g={revision:randomUUID(),expires:Date.now()+120000,hosts:hosts.slice(0,2),
    sources:['terminal','daemon'],allow:['board.read','review','continuity.read']}
  const write=(value:unknown)=>writeFileSync(file,JSON.stringify({[owner.id]:value,[other.id]:g}),{mode:0o600})
  for(const [key,value] of Object.entries({USERS:String(owner.id),FILE:file,LOCAL:'0',REMOTE_READ:'1',REMOTE_DISPATCH:'0'}))
   vi.stubEnv('POCKETCTL_PILOT_'+key,value)
  const sessions=(await pool.query('SELECT id::text,session_id,daemon_id FROM sessions WHERE user_id=$1 ORDER BY daemon_id',[owner.id])).rows
  let boundary='FROM daemons'
  let change:(()=>void)|undefined
  const db=new Proxy(pool,{get(obj,key){
   if(key!=='query')return Reflect.get(obj,key)
   return async(sql:string,params:unknown[])=>{
    const result=await obj.query(sql,params)
    if(change && sql.includes(boundary)){
     const fn=change
     change=undefined
     fn()
    }
    return result
   }
  }})
  registerPilot(app,db)
  app.get('/api/session-results',async()=>({ok:true}))
  async function capabilities(who=owner){
   const response=await app.inject({method:'GET',url:'/api/pilot/capabilities',headers:{authorization:who.authorization}})
   expect(response.statusCode).toBe(200)
   return response.json()
  }
  const continuity=()=>app.inject({method:'GET',url:'/api/session-results',headers:{authorization:owner.authorization}})
  write(g)
  const caps=await capabilities()
  expect(caps).toMatchObject({personal:false,teams:[],hosts:g.hosts})
  expect(caps.personalBoard).toBe(true)
  expect(caps.personalBoardExpiresAt).toBe(g.expires)
  expect(caps.personalBoardKey).toMatch(/^[a-f0-9]{64}$/)
  write({...g,sources:['terminal']})
  expect((await capabilities()).personalBoardKey).not.toEqual(caps.personalBoardKey)
  write(g)
  expect((await continuity()).statusCode).toBe(404)
  const timing=(i:number,who=owner)=>app.inject({method:'GET',
   url:'/api/pilot/board/'+sessions[i].session_id+'/timing?daemon_id='+hosts[i]+'&row='+sessions[i].id,
   headers:{authorization:who.authorization}})
  expect((await timing(2)).statusCode).toBe(404)
  expect((await timing(0,other)).statusCode).toBe(404)
  await pool.query(`INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
    VALUES($1,$2,$1,'turn_status','{"actor_scope":"root","turn_id":"synthetic","turn_status":"completed"}')`,
    [sessions[0].session_id,owner.id])
  expect((await timing(0)).statusCode).toBe(200)
  boundary='FROM events e'
  change=()=>write({...g,hosts:[hosts[0]]})
  expect((await timing(0)).statusCode).toBe(404)
  expect(change).toBeUndefined()
  boundary='FROM daemons'
  write(g)
  const denied={hosts:[],teams:[],allow:[],revision:'',personal:false,personalBoard:false,personalBoardKey:'',personalBoardExpiresAt:0}
  expect(await capabilities(other)).toMatchObject(denied)
  const changes=[null,{...g,hosts:[hosts[0]]},{...g,sources:['terminal']},{...g,allow:['board.read']},
   {...g,allow:['review']},{...g,revision:randomUUID()},{...g,expires:Date.now()-1}]
  for(const next of changes){
   write(g)
   change=()=>write(next)
   expect(await capabilities()).toMatchObject(denied)
   expect(change).toBeUndefined()
  }
  write(g)
  const first=await personalBoardScope(db,owner.id)
  expect(first).toMatchObject({hosts:g.hosts,revision:g.revision})
  expect(first?.sources.slice().sort()).toEqual(['daemon','terminal'])
  expect(await personalBoardScope(db,owner.id,first!)).toEqual(first)
  expect(await personalBoardScope(db,other.id,first!)).toBeNull()
  for(const next of changes){
   write(g)
   change=()=>write(next)
   expect(await personalBoardScope(db,owner.id,first!)).toBeNull()
   expect(change).toBeUndefined()
   expect(await personalBoardScope(db,owner.id,first!)).toBeNull()
  }
  for(const next of [{...g,hosts:[]},{...g,hosts:[randomUUID()]},{...g,allow:[]},{...g,sources:['observer']}]){
   write(next)
   expect((await capabilities()).personalBoard).toBe(false)
   expect(await personalBoardScope(db,owner.id)).toBeNull()
  }
  write({...g,hosts})
  expect((await capabilities()).personal).toBe(true)
  expect((await continuity()).statusCode).toBe(200)
  vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ','0')
  expect(await personalBoardScope(db,owner.id)).toBeNull()
  expect((await capabilities()).personalBoard).toBe(false)
 }finally{
  writeFileSync(file,'{}')
  vi.unstubAllEnvs()
  await app.close()
  await pool.end()
 }
},60000)

import pg from 'pg'
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest'
import {initDB} from '../db.js'
import {Router} from '../router.js'
import {assertDurableIngressTestDatabase} from './durable-ingress-test-db.js'
import {randomUUID} from 'node:crypto'

const url=process.env.TEST_DATABASE_URL
const run=url&&process.env.RUN_POSTGRES_INTEGRATION==='1'?describe:describe.skip
run('inline daemon ingress under contention',()=>{
 const pool=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:200})
 const other=new pg.Pool({connectionString:url,max:2})
 const host='p-'+randomUUID(),session='s-'+randomUUID()
 let uid:number
 beforeAll(async()=>{
   await assertDurableIngressTestDatabase(other,url!)
   await initDB(other)
   uid=(await other.query("INSERT INTO users(email,password_hash) VALUES ($1,'') RETURNING id",[host+'@example.invalid'])).rows[0].id
   await other.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)',[host,uid])
   await other.query("INSERT INTO sessions(session_id,daemon_id,user_id,status) VALUES($1,$2,$3,'idle')",[session,host,uid])
 })
 afterAll(async()=>{await pool.end();await other.end()})
 const frame=(seq:number|undefined,status:string)=>({type:'session_status',session_id:session,event_id:randomUUID(),seq,status})
 const open=async(acked_seq=0)=>{
   const router=new Router(pool)
   const sent:any[]=[]
   const socket:any={readyState:1,send:(s:string)=>sent.push(JSON.parse(s)),close:vi.fn(),terminate:vi.fn()}
   await router.registerDaemon(socket,{type:'register',daemon_id:host,hostname:'local',agents:[],started_at:12345,acked_seq},uid)
   const ack=()=>{router.handleDaemonMessage(host,{type:'ping'});return sent.filter(m=>m.type==='event_ack').at(-1)?.up_to_seq??0}
   return {router,socket,ack,emit:(msg:any)=>router.handleDaemonMessage(host,msg)}
 }
 const read=async(id:string)=>(await other.query("select effect_status,effect_step from events where session_id=$1 and payload->>'event_id'=$2",[session,id])).rows
 const wait={timeout:8000,interval:80}
 it('retains a contiguous cursor across checkout pressure, replay and a fresh connection',async()=>{
   const a=await open()
   const first=frame(1,'running'),second=frame(2,'idle')
   const hold=await pool.connect()
   try{
     a.emit(first);a.emit(second)
     await vi.waitFor(()=>expect(pool.waitingCount).toBeGreaterThan(0),wait)
     await new Promise(r=>setTimeout(r,280))
     expect(a.ack()).toBe(0)
   }finally{hold.release()}
   await vi.waitFor(()=>expect(a.ack()).toBe(2),wait)
   a.socket.readyState=3
   const b=await open()
   b.emit(first);b.emit(second)
   await vi.waitFor(()=>expect(b.ack()).toBe(2),wait)
   for(const msg of [first,second]){
     expect(await read(msg.event_id)).toMatchObject([{effect_status:'completed'}])
   }
   expect((await other.query('SELECT status FROM sessions WHERE session_id=$1',[session])).rows[0].status).toBe('idle')
 })
 it.each([true,false])('retries a real alias conflict only after rollback, sequenced=%s',async ordered=>{
   const a=await open()
   const msg=frame(ordered?1:undefined,'running')
   const client=await other.connect()
   const materializer=(a.router as any).materializer
   const original=materializer.materialize.bind(materializer)
   let held=false
   vi.spyOn(materializer,'materialize').mockImplementation(async(...args:unknown[])=>{
     const result=await original(...args)
     await client.query('BEGIN')
     await client.query('SELECT pg_advisory_xact_lock(1885566061,hashtext($1))',[session])
     held=true
     return result
   })
   try{
     a.emit(msg)
     await vi.waitFor(()=>expect(held).toBe(true),wait)
     await new Promise(r=>setTimeout(r,180))
     expect(a.ack()).toBe(0)
     expect(await read(msg.event_id)).toMatchObject([{effect_status:'pending'}])
   }finally{await client.query('ROLLBACK');client.release()}
   await vi.waitFor(async()=>expect(await read(msg.event_id)).toMatchObject([{effect_status:'completed'}]),wait)
   expect(a.ack()).toBe(ordered?1:0)
   expect((await other.query('SELECT status FROM sessions WHERE session_id=$1',[session])).rows[0].status).toBe('running')
   expect(pool.waitingCount).toBe(0)
 })
})

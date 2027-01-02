import { test, expect } from 'vitest'
import pg from 'pg'
import { initDB,upsertSession } from '../db.js'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { attentionInboxConfig } from '../attention-inbox/config.js'
import { IMRepository, personalIMSchema } from './im-repository.js'
import { DurableIM, type IMPorts } from './durable-im.js'
import { relayProjection } from './im-relay.js'
import Fastify from 'fastify'
import { registerPersonalIM } from './routes.js'
import { randomUUID } from 'node:crypto'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url || process.env.RUN_POSTGRES_INTEGRATION!=='1')('durable IM: actual Session rows, parallel workers, restart, revocation, unknown and expiry',async()=>{
  const pool=new pg.Pool({connectionString:url})
  const app=Fastify()
  try {
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    await pool.query(personalIMSchema)
    await pool.query(personalIMSchema)
    const id=randomUUID()
    const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[id+'@example.test'])).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id) VALUES($1,$2,'local',$1)",[id,user])
    await upsertSession(pool,id,id,'codex','/fixture','idle','local','daemon',undefined,user,undefined,'managed')
    const row=String((await pool.query('SELECT id FROM sessions WHERE session_id=$1',[id])).rows[0].id)
    const scope={userId:user,daemonId:id,sessionId:id,row}
    const repo=new IMRepository(pool,'local')
    const sent:{href:string;key:string}[]=[]
    let epoch='grant'
    const ports:IMPorts={
      ...relayProjection(attentionInboxConfig({ATTENTION_INBOX_V1:'on'}),async()=>epoch),
      enabled:async()=>true,exchange:async code=>({tenant:code,openId:id}),
      receive:async (msg,key)=>{
        sent.push({href:msg.href,key})
        if (sent.length===2) throw Error('lost')
        return 'delivered'
      },
    }
    const fresh=()=>new DurableIM(new IMRepository(pool,'local'),ports)
    const im=fresh()
    registerPersonalIM(app,im,async()=>({userId:user}))
    const post=async(action:string,body:object)=>app.inject({method:'POST',url:'/api/im/'+action,
      headers:{authorization:'Bearer local'},payload:body})
    const bad=await im.begin(user)
    expect(await im.bind(user,bad!,'other')).toBe(false)
    expect(await im.bind(user,bad!,'local')).toBe(false)
    const state=(await post('begin',{})).json().state
    expect((await post('bind',{state,code:'local'})).json()).toEqual({ok:true})
    expect(await fresh().bind(user,state,'local')).toBe(false)
    expect(await im.subscribe({...scope,row:'wrong'})).toBe(false)
    expect((await post('subscribe',scope)).json()).toEqual({ok:true})
    async function terminal(turn_id:string) {
      const event_id=String((await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload)
        VALUES($1,$2,'turn_status',$3) RETURNING id`,[id,user,{turn_id,turn_status:'completed',text:'SECRET'}])).rows[0].id)
      return {...scope,turn_id,event_id,itemId:'turn:'+event_id,state:'completed' as const,revision:1,request_id:'',expiresAt:null}
    }
    const first=await terminal('one')
    await Promise.all([im.notify(first),fresh().notify(first)])
    expect(sent).toHaveLength(1)
    expect(await fresh().notify(first)).toBe('delivered')
    const token=sent[0].href.split('/').pop()!
    expect(await fresh().open(user+1,token)).toBeNull()
    expect((await post('open',{token})).json().turn_id).toBe('one')
    const second=await terminal('two')
    expect(await im.open(user,token)).toBeNull()
    expect(await im.notify(second)).toBe('result_unknown')
    expect(await fresh().notify(second)).toBe('result_unknown')
    expect(sent).toHaveLength(2)
    expect(await repo.reconcile(user,sent[1].key,async()=> 'delivered')).toBe(true)
    expect(await im.notify(second)).toBe('delivered')
    expect(JSON.stringify((await pool.query('SELECT * FROM pilot_im_delivery WHERE user_id=$1',[user])).rows)).not.toContain('SECRET')
    await pool.query("UPDATE pilot_im_delivery SET valid_until=now()-interval '1 second' WHERE user_id=$1",[user])
    await repo.expire()
    expect(await fresh().open(user,sent[1].href.split('/').pop()!)).toBeNull()
    expect(await fresh().notify(second)).toBe('delivered')
    const itemId=randomUUID()
    const event_id=String((await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload)
      VALUES($1,$2,'question_request',$3) RETURNING id`,[id,user,{turn_id:'q',request_id:'req'}])).rows[0].id)
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,source_event_id,source_event_type)
      VALUES($1,$2,$3,$3,'req','codex','question','open',$4,'question_request')`,[itemId,user,id,event_id])
    const pending={...scope,itemId,event_id,turn_id:'q',request_id:'req',revision:1,state:'open' as const,expiresAt:null}
    expect(await im.notify(pending)).toBe('delivered')
    const jump=sent[2].href.split('/').pop()!
    expect((await fresh().open(user,jump))?.itemId).toBe(itemId)
    await pool.query("UPDATE attention_items SET revision=revision+1,state='resolved' WHERE item_id=$1",[itemId])
    expect(await fresh().open(user,jump)).toBeNull()
    await pool.query("UPDATE pilot_im_delivery SET state='submitting',created_at=now()-interval '6 minutes' WHERE dedup=$1",[sent[2].key])
    await repo.expire()
    expect(await repo.reconcile(user,sent[2].key,async()=> 'delivered')).toBe(true)
    epoch='revoked'
    expect(await fresh().notify(await terminal('three'))).toBe('ignored')
    expect(await im.subscribe(scope)).toBe(true)
    expect(await fresh().unsubscribe(scope)).toBe(true)
    expect(await im.notify(await terminal('four'))).toBe('ignored')
    await im.subscribe(scope)
    await fresh().unlink(user)
    expect(await im.notify(await terminal('five'))).toBe('ignored')
    expect(sent).toHaveLength(3)
  } finally { await app.close();await pool.end() }
},60000)

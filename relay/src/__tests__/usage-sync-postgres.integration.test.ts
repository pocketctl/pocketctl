import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import {Router} from '../router.js'
import { initDB } from '../db.js'
import { installUsageSyncSchema, negotiateUsageSync, usageCapability, type UsageSync } from '../ingress/usage-sync.js'
import { InboxRepository } from '../ingress/inbox-repository.js'
import { IngressController } from '../ingress/controller.js'

const enabled=process.env.RUN_POSTGRES_INTEGRATION==='1'
describe.skipIf(!enabled)('shadow usage sync',()=>{
  let pool:pg.Pool
  let userId:number
  let admission:IngressController
  const session=randomUUID(),daemonId=randomUUID(),registrationId=randomUUID(),tokenJti=randomUUID(),store=randomUUID()
  const source=()=>({userId,daemonId,registrationId,tokenJti,store})
  const cell={day:'2026-01-01',kind:'token',runtime:'claude-code',model:'old',quality:'normalized',
    input:'5',output:'0',read:'0',create:'0',total:'5',missing_request:true,success:0,failure:0,unknown:0,executions:0}
  const snap=(revision:number)=>({version:1,session,shard:0,revision,generation:11,seq:revision,
    cutoff:'2026-02-01T00:00:00Z',cells:[cell]})
  const frames=(value:unknown,epoch:string=registrationId)=>{
    const raw=Buffer.from(JSON.stringify(value))
    const digest=createHash('sha256').update(raw).digest('hex')
    const count=Math.ceil(raw.length/16384)
    return Array.from({length:count},(_,index)=>({type:'usage_sync_chunk',index,count,digest,epoch,bytes:raw.length,
      data:raw.subarray(index*16384,(index+1)*16384).toString('base64')}))
  }
  const send=(sync:UsageSync,value:unknown,epoch:string=registrationId)=>admission.acceptUsage(sync,frames(value,epoch)[0])
  const rows=async()=> (await pool.query('SELECT * FROM usage_sync_state WHERE source_session=$1',[session])).rows
  beforeAll(async()=>{
    const url=new URL(process.env.TEST_DATABASE_URL??'invalid')
    if(url.pathname!=='/usage_sync_test'||url.username!=='personal_usage_test'||url.hostname!=='127.0.0.1')
      throw Error('isolated_usage_sync_database_required')
    pool=new pg.Pool({connectionString:url.toString(),max:3})
    const verified=await pool.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND NOT rolsuper
      AND current_database()='usage_sync_test' AND current_user='personal_usage_test'`)
    if(verified.rowCount!==1) throw Error('unsafe_usage_database')
    await initDB(pool)
    await installUsageSyncSchema(pool)
    await installUsageSyncSchema(pool)
    userId=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id",[session+'@example.test'])).rows[0].id
    await pool.query(`INSERT INTO daemons(daemon_id,user_id,registration_id,active_token_jti,status)
      VALUES($1,$2,$3,$4,'online')`,[daemonId,userId,registrationId,tokenJti])
    await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,agent_type) VALUES($1,$2,$3,'claude-code')`,[session,userId,daemonId])
    const repository=new InboxRepository(pool)
    admission=new IngressController({repository,sendAck:()=>{},disconnectRetryable:()=>{throw Error('ingress failure')}})
    for (let seq=1;seq<=5;seq++) {
      expect(admission.accept({userId,daemonId,registrationId,daemonGeneration:11},
        {type:'agent_text',session_id:session,seq,usage:{input_tokens:5}}).kind).toBe('accepted')
    }
    await admission.flushNow()
  },90000)
  afterAll(async()=>{
    await admission?.stop({flushDeadlineMs:1000})
    await pool?.end()
  })
  it('requires matching authenticated, opted-in peers and an original durable receipt',async()=>{
    expect(await negotiateUsageSync(pool,source(),[],daemonId)).toBeUndefined()
    expect(await negotiateUsageSync(pool,source(),[usageCapability],'')).toBeUndefined()
    expect(await negotiateUsageSync(pool,{...source(),userId:userId+1},[usageCapability],daemonId)).toBeUndefined()
    const sync=(await negotiateUsageSync(pool,source(),[usageCapability],daemonId))!
    expect(sync).toBeDefined()
    expect(await send(sync,snap(1),'stale')).toBeUndefined()
    expect(await admission.acceptUsage(sync,{...frames(snap(1))[0],digest:'0'.repeat(64)})).toBeUndefined()
    await expect(send(sync,{...snap(1),owner_user_id:2})).rejects.toThrow('usage_snapshot_invalid')
    await expect(send(sync,{...snap(1),session:'unknown'})).rejects.toThrow('usage_wrong_owner')
    await expect(send(sync,snap(6))).rejects.toThrow('usage_receipt_required')
    expect(await rows()).toEqual([])
  })
  it('commits a manifest once, re-ACKs lost replies, replaces all dates and fences conflicting versions',async()=>{
    const sync=(await negotiateUsageSync(pool,source(),[usageCapability],daemonId))!
    const first=await send(sync,snap(1))
    expect(first?.revision).toBe(1)
    expect(await send(sync,snap(1))).toEqual(first)
    const large={...snap(3),cells:Array.from({length:100},(_,i)=>({...cell,day:'2026-01-02',model:'new'+i}))}
    const parts=frames(large)
    expect(parts.length).toBeGreaterThan(1)
    expect(await admission.acceptUsage(sync,parts[1])).toBeUndefined()
    expect(await admission.acceptUsage(sync,parts[0])).toBeUndefined()
    expect((await rows())[0].cells).toEqual([cell])
    for(const part of parts.slice(1))await admission.acceptUsage(sync,part)
    expect((await rows())[0].cells).toEqual(large.cells)
    expect((await send(sync,snap(2)))?.revision).toBe(3)
    expect(await send(sync,snap(3))).toBeUndefined()
    expect((await rows())[0].conflicted).toBe(true)
    expect(await negotiateUsageSync(pool,{...source(),store:randomUUID()},[usageCapability],daemonId)).toBeUndefined()
    expect((await pool.query('SELECT 1 FROM token_usage_facts WHERE user_id=$1',[userId])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM event_inbox WHERE user_id=$1',[userId])).rowCount).toBe(5)
  })
  it('negotiates only on authenticated, current sockets without adding ingestion work',async()=>{
    vi.stubEnv('RELAY_USAGE_SYNC_SHADOW_DAEMONS',daemonId)
    const sent:Record<string,unknown>[]=[]
    const socket={readyState:1,send:(wire:string)=>sent.push(JSON.parse(wire)),close:()=>{},terminate:()=>{}} as any
    const router=new Router(pool,{durableIngress:{mode:'on'}})
    try{
      const base={type:'register',daemon_id:daemonId,started_at:11,hostname:'fixture',agents:['claude-code'],supports_quota_grant:true}
      expect(await router.registerDaemon(socket,base,userId,tokenJti)).toBe(true)
      expect(sent.find(m=>m.type==='register_ack')?.capabilities).not.toContain(usageCapability)
      sent.length=0
      expect(await router.registerDaemon(socket,{...base,usage_store:store,capabilities:[usageCapability]},userId,tokenJti)).toBe(true)
      const registered=sent.find(m=>m.type==='register_ack')!
      expect(registered.capabilities).toContain(usageCapability)
      const chunk=frames({...snap(2),shard:2},String(registered.usage_epoch))[0]
      router.handleDaemonMessage(daemonId,chunk)
      router.handleDaemonMessage(daemonId,chunk,socket,10)
      router.handleDaemonMessage(daemonId,chunk,socket,11)
      await vi.waitFor(()=>expect(sent.filter(m=>m.type==='usage_sync_ack')).toHaveLength(1))
      expect((await pool.query('SELECT 1 FROM event_inbox WHERE user_id=$1',[userId])).rowCount).toBe(5)
    } finally {
      router.stop()
      vi.unstubAllEnvs()
      await pool.query('UPDATE daemons SET registration_id=$1 WHERE daemon_id=$2',[registrationId,daemonId])
    }
  })
  it('fences previous registrations, machine rebinds, concurrent revocations and late replay',async()=>{
    const prior=(await negotiateUsageSync(pool,source(),[usageCapability],daemonId))!
    const epoch=randomUUID()
    await pool.query('UPDATE daemons SET registration_id=$1 WHERE daemon_id=$2',[epoch,daemonId])
    await expect(send(prior,snap(4))).rejects.toThrow('usage_epoch_revoked')
    const sync=(await negotiateUsageSync(pool,{...source(),registrationId:epoch},[usageCapability],daemonId))!
    await pool.query('UPDATE sessions SET daemon_id=NULL WHERE session_id=$1',[session])
    expect(await rows()).toEqual([])
    await expect(send(sync,snap(4),epoch)).rejects.toThrow('usage_wrong_owner')
    await pool.query('UPDATE sessions SET daemon_id=$2 WHERE session_id=$1',[session,daemonId])
    expect((await send(sync,snap(4),epoch))?.revision).toBe(4)
    const conn=await pool.connect()
    try{
      await conn.query('BEGIN')
      await conn.query('INSERT INTO session_usage_revocations(source_session,scope_owner,include_facts) VALUES($1,$2,true)',[session,userId])
      const pending=send(sync,snap(5),epoch)
      const rejected=expect(pending).rejects.toThrow(/usage_revoked|lock timeout/)
      await conn.query('COMMIT')
      await rejected
    }finally{await conn.query('ROLLBACK');conn.release()}
    await expect(send(sync,snap(5),epoch)).rejects.toThrow('usage_revoked')
    expect(await rows()).toEqual([])
  })
})

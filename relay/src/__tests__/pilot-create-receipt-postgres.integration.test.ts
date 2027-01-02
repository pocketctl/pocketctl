import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { buildDedupKey } from '../ingress/event-policy.js'
import { InboxRepository } from '../ingress/inbox-repository.js'
import { Router } from '../router.js'
import { markQuotaReservationUncertain, reserveConcurrentSession } from '../quota.js'
import { readSessionCreateResult } from '../session-create-result.js'

// Dedicated disposable PG13 fixture after fixture-acl.sql. No daemon or creation command.
const url = process.env.PILOT_FIXTURE_URL
test.skipIf(!url)('bound receipt survives write failure, timeout and lost reply without a second creation', async () => {
  expect(new URL(url!).hostname).toBe('127.0.0.1')
  const pool = new pg.Pool({ connectionString: url })
  const dir = mkdtempSync(join(tmpdir(),'receipt-'))
  try {
    const db = (await pool.query('SELECT current_database() AS name,current_user AS role')).rows[0]
    expect(db).toEqual({name: expect.stringMatching(/^r56_[a-f0-9]{10}$/),role:'r56_relay'})
    const userId = (await pool.query("INSERT INTO users(email,password_hash) VALUES ($1,'!') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id
    const daemonId = randomUUID(), requestId = randomUUID(), sessionId = randomUUID()
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,status) VALUES ($1,$2,'fixture','online')",[daemonId,userId])
    const read = {userId,daemonId,requestId,reviewOnly:true}
    const grant = await reserveConcurrentSession(pool,{...read,commandHash:'hash',operation:'create',agentType:'codex',cwd:'/fixture',limit:2})
    if (!grant.allowed || !grant.reservationId) throw Error('no grant')
    const reservationId = grant.reservationId
    await markQuotaReservationUncertain(pool,{...read,operation:'create',sessionId:null,reservationId},'grant_timeout')
    const payload = {type:'session_created',request_id:requestId,session_id:sessionId,reservation_id:reservationId}
    const input = {userId,daemonId,sessionId,inboxId:0,eventType:payload.type,payload,receivedAt:new Date()}
    const m = new EventMaterializer({pool})
    const status = () => readSessionCreateResult(pool,read)
    expect((await status())?.type).toBe('session_create_pending')
    for (const bad of [{userId:userId+1},{daemonId:randomUUID()},{payload:{...payload,request_id:randomUUID()}},
      {payload:{...payload,reservation_id:randomUUID()}}]) {
      await expect(m.materialize({...input,...bad})).rejects.toThrow()
    }
    const envelope = {...input,registrationId:randomUUID(),daemonGeneration:27,seq:1,
      dedupKey:buildDedupKey(daemonId,27,1,payload),priority:'control' as const,materializationContext:{requestId}}
    const broken = new pg.Pool({connectionString:url,options:'-c default_transaction_read_only=on'})
    try {
      await expect(broken.query('UPDATE quota_reservations SET state=state WHERE false')).rejects.toMatchObject({code:'25006'})
      await expect(new InboxRepository(broken).persistBatch([envelope])).rejects.toThrow()
      await expect(new EventMaterializer({pool:broken}).materialize(input)).rejects.toMatchObject({code:expect.stringMatching(/^(25006|25P02)$/)})
    } finally { await broken.end() }
    expect((await status())?.type).toBe('session_create_pending')
    // The first checkpoint response is lost. Reconnect with a new registration,
    // replay the original frame, then materialize from the recorded witness.
    const inbox = new InboxRepository(pool)
    for (let i=0;i<2;i++) {
      const checkpoints = await inbox.persistBatch([{...envelope,registrationId:randomUUID()}])
      expect([...checkpoints.values()]).toEqual([{daemonId,daemonGeneration:27,ackSeq:1}])
    }
    // Already committed coordinates are ignored, never applied again.
    const wrong = {...envelope,dedupKey:'wrong',sessionId:randomUUID()}
    expect([...(await inbox.persistBatch([wrong])).values()][0].ackSeq).toBe(1)
    await expect(inbox.persistBatch([{...envelope,seq:2},{...wrong,seq:2}])).rejects.toThrow('transport coordinate canonical mismatch')
    const records = (await pool.query('SELECT inbox_id,payload FROM event_inbox WHERE daemon_id=$1',[daemonId])).rows
    expect(records).toHaveLength(1)
    expect(records[0].payload).toMatchObject(payload)
    await m.materialize({...input,inboxId:Number(records[0].inbox_id),payload:records[0].payload})
    expect(await status()).toMatchObject({type:'session_created',session_id:sessionId})
    const settled = async () => (await pool.query('SELECT state,session_id,settled_at FROM quota_reservations WHERE user_id=$1 AND request_id=$2',[userId,requestId])).rows
    const first = await settled()
    expect(first).toEqual([{state:'settled',session_id:sessionId,settled_at:expect.any(Date)}])
    await new EventMaterializer({pool}).materialize(input)
    const other = randomUUID()
    await expect(m.materialize({...input,sessionId:other,payload:{...payload,session_id:other}})).rejects.toThrow()
    expect(await settled()).toEqual(first)
    expect((await pool.query('SELECT session_id FROM sessions WHERE user_id=$1',[userId])).rows).toEqual([{session_id:sessionId}])
    const file = join(dir,'policy')
    vi.stubEnv('POCKETCTL_PILOT_USERS',String(userId))
    vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ','1')
    vi.stubEnv('POCKETCTL_PILOT_FILE',file)
    writeFileSync(file,JSON.stringify({[userId]:{hosts:[daemonId],sources:['daemon'],revision:'read',expires:Date.now()+60000,allow:['host.inspect','review','handoff.read']}}))
    const router = new Router(pool)
    const messages:any[] = []
    const ws:any = {readyState:1,send:(raw:string)=>messages.push(JSON.parse(raw)),close:vi.fn()}
    router.registerClient(ws,userId)
    async function lookup(extra={}) {
      messages.length=0
      await router.handleClientMessage(ws,{type:'session_create_status',daemon_id:daemonId,request_id:requestId,...extra})
      expect(messages).toHaveLength(1)
      return messages[0]
    }
    expect(await lookup()).toMatchObject({type:'session_created',session_id:sessionId})
    expect((router as any).clients.get(ws).subscribedSessions.size).toBe(0)
    for (const bad of [{daemon_id:randomUUID()},{request_id:randomUUID()}]) expect(JSON.stringify(await lookup(bad))).not.toContain(sessionId)
    writeFileSync(file,'{}')
    expect(JSON.stringify(await lookup())).not.toContain(sessionId)
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir,{recursive:true})
    await pool.end()
  }
},30000)

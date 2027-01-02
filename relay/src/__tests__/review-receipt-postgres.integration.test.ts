import {IngressController} from '../ingress/controller.js'
import {InboxRepository} from '../ingress/inbox-repository.js'
import {createInboxWorker} from '../inbox-worker.js'
import {RealtimeOutboxWriter} from '../materialization/realtime-outbox.js'
import {INBOX_MAX_ATTEMPTS} from '../ingress/types.js'
import {createHash,randomUUID} from 'node:crypto'
import pg from 'pg'
import {expect,test} from 'vitest'
import {EventMaterializer} from '../materialization/event-materializer.js'
import {codexTurn} from '../session-handoff/native.js'
import {personalTiming} from '../board/personal-timing.js'

const url=process.env.PILOT_FIXTURE_URL
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
async function fixture(run:(pool:pg.Pool,user:number,peer:(source:string)=>Promise<{
  daemon_id:string;session_id:string;row:string;revision:string
}>)=>Promise<void>){
  expect(new URL(url!).hostname).toBe('127.0.0.1')
  const pool=new pg.Pool({connectionString:url})
  try{
    const db=(await pool.query('SELECT current_database() AS name,current_user AS role')).rows[0]
    expect(db).toEqual({name:expect.stringMatching(/^r56_[a-f0-9]{10}$/),role:'r56_relay'})
    const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES ($1,'!') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id
    await run(pool,user,async source=>{
      const daemon_id=randomUUID(),session_id=randomUUID()
      await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,status) VALUES ($1,$2,'fixture','online')",[daemon_id,user])
      const row=(await pool.query(`INSERT INTO sessions(user_id,daemon_id,session_id,agent_type,status,source,control_mode,created_at)
        VALUES ($1,$2,$3,'codex','idle',$4,'managed',now()) RETURNING id::text`,[user,daemon_id,session_id,source])).rows[0].id
      return {daemon_id,session_id,row,revision:randomUUID()}
    })
  }finally{await pool.end()}
}
test.skipIf(!url)('only a spent review grant and exact native input can explain the missing resume reservation',()=>fixture(async(pool,userId,peer)=>{
  const source=await peer('terminal'), target=await peer('daemon'), other=await peer('daemon')
  const {session_id:sessionId,daemon_id:daemonId}=target
  const request_id=randomUUID(),text=randomUUID(),source_turn_id=randomUUID(),turn_id=codexTurn(sessionId,source_turn_id)
  const record={source,target,request_id,operation:'deliver',mode:'review',phase:'waiting',runtime:target.revision,
    policy:randomUUID(),daemon_id:daemonId,preview_sha256:hash(text),submission:hash(randomUUID())}
  const end=(id:typeof source)=>({...id,proof:hash(randomUUID()),connection:randomUUID(),generation:randomUUID()})
  const pin={source:end(source),target:end(target),request_id,user:userId,state:'authorized',grant:record.policy,
    preview_sha256:record.preview_sha256,submission:record.submission,fence:hash(randomUUID()),version:hash(randomUUID()),expires:Date.now()-1}
  const payload={seq:7,type:'user_message_receipt',event_id:'input:'+hash(request_id),session_id:sessionId,turn_id,
    msg_id:request_id,request_id,receipt_version:2,status:'accepted',evidence:'native_ack'}
  const input={userId,daemonId,sessionId,inboxId:0,eventType:payload.type,payload,receivedAt:new Date()}
  const materialize=(extra={})=>new EventMaterializer({pool}).materialize({...input,...extra})
  const denied=async(extra={})=>expect(materialize(extra)).rejects.toMatchObject({code:'quota_reservation_binding_mismatch'})
  await denied()
  const keys=[userId,source.row,request_id]
  await pool.query('INSERT INTO session_handoffs(user_id,source_row,request_id,record,runtime_binding) VALUES($1,$2,$3,$4,$5)',[...keys,record,{remoteDispatch:pin}])
  await denied()
  const echo={type:'user_text',event_id:'native-input:'+request_id,session_id:sessionId,turn_id,source_turn_id,request_id,msg_id:request_id,text}
  // The command-side direct send used to race ahead of user_text (seq 6/7).
  // Missing proof above must still fail. Exercise the real durable writer in
  // the new FIFO order, including replay of both events.
  const writeEcho=()=>new EventMaterializer({pool}).materialize({...input,eventType:'user_text',
    daemonGeneration:97,payload:{...echo,seq:6}})
  await writeEcho()
  await writeEcho()
  expect((await pool.query("SELECT 1 FROM events WHERE session_id=$1 AND event_type='user_text'",[sessionId])).rowCount).toBe(1)
  for(const patch of [{state:'issued'},{state:'closed'},{source:end(other)},{target:end(other)},{preview_sha256:hash('other')},{}]){
    await pool.query('UPDATE session_handoffs SET runtime_binding=$4 WHERE user_id=$1 AND source_row=$2 AND request_id=$3',
      [...keys,{remoteDispatch:{...pin,...patch}}])
    if(Object.keys(patch).length)await denied()
  }
  for(const bad of [{msg_id:randomUUID()},{turn_id:randomUUID()},{request_id:randomUUID()},{evidence:'write_unconfirmed'},{is_subagent:true}])
    await denied({payload:{...payload,...bad}})
  await denied({daemonId:other.daemon_id})
  await denied({userId:userId+1})
  await denied({sessionId:other.session_id})
  // Expiry does not erase evidence. No new action or quota settlement.
  await materialize()
  await pool.query("UPDATE session_handoffs SET record=$4 WHERE user_id=$1 AND source_row=$2 AND request_id=$3",
    [...keys,{...record,phase:'accepted',received_turn_id:turn_id}])
  await materialize({daemonGeneration:98})
  await denied({context:{reservationId:randomUUID()}})
  for(const table of ['quota_reservations','session_message_admissions']){
    expect((await pool.query('SELECT 1 FROM '+table+' WHERE request_id=$1',[request_id])).rowCount).toBe(0)
  }
  expect((await pool.query("SELECT 1 FROM events WHERE session_id=$1 AND event_type='user_message_receipt'",[sessionId])).rowCount).toBe(1)
}))

for (const scenario of ['receipt drift', 'reverse generations', 'trusted same', 'trusted changed', 'model conflict', 'reasoning conflict', 'different turn']) {
  test.skipIf(!url)('managed usage: '+scenario,()=>fixture(async(pool,userId,peer)=>{
    const {row,session_id:sessionId,daemon_id:daemonId}=await peer('terminal')
    const native=randomUUID(),turn_id=codexTurn(sessionId,native)
    const stamp={session_id:sessionId,source_turn_id:native,turn_id,actor_scope:'root',turn_origin:'native',turn_confidence:'native'}
    const beforeMidnight=new Date('2026-12-30T23:59:45Z')
    const afterMidnight=new Date(+beforeMidnight+25_000)
    const materializer=new EventMaterializer({pool,writeTokenUsageFacts:true})
    const input={sessionId,userId,daemonId,inboxId:0}
    const materialize=(payload:{type:string;[key:string]:unknown},generation=1,receivedAt=beforeMidnight)=>
      materializer.materialize({...input,eventType:payload.type,payload:JSON.parse(JSON.stringify(payload)),daemonGeneration:generation,receivedAt})
    const timing=()=>personalTiming(pool,userId,daemonId,sessionId,row)
    const status=(turn_status:string)=>materialize({...stamp,type:'turn_status',turn_status,
      event_id:'turn:'+createHash('sha256').update(turn_id).digest('base64url').slice(0,16)+':status:'+turn_status})
    const readProjection=async()=>(await pool.query(
      'SELECT quality,source_fact_key,occurred_at,input,output,cache_read,total FROM usage_token_projection WHERE source_session=$1',
      [sessionId])).rows
    const coverage=async()=>(await pool.query('SELECT state,reason FROM usage_collection_coverage WHERE daemon_id=$1',[daemonId])).rows
    await status('running')
    expect(await timing()).toMatchObject({samples:0,usage_reason:'missing'})
    const usage={...stamp,type:'agent_text',content_class:'telemetry',flow_scope:'auxiliary',
      event_id:`codex:1:usage:${sessionId}:${native}:0123456789abcdef`,
      usage:{input_tokens:80,output_tokens:20,cache_read_tokens:10,total_tokens:100,reasoning_tokens:4},
      usage_meta:{version:1,provider:'codex-managed',source_usage_id:'codex-last:'+hash(JSON.stringify([sessionId,native,100])),
        mode:'delta',revision:0,input_semantics:'includes_cache',
        occurred_at:scenario.startsWith('trusted')?beforeMidnight.toISOString():undefined}}
    const nextNative=scenario==='different turn'?randomUUID():native
    const replay={...usage,source_turn_id:nextNative,turn_id:codexTurn(sessionId,nextNative),
      event_id:`codex:2:usage:${sessionId}:${nextNative}:0123456789abcdef`,
      usage:{...usage.usage,reasoning_tokens:scenario==='reasoning conflict'?5:4},
      usage_meta:{...usage.usage_meta,model:scenario==='model conflict'?'other':undefined,
        occurred_at:scenario==='trusted changed'?afterMidnight.toISOString():usage.usage_meta.occurred_at}}
    const reverse=scenario==='reverse generations'
    const receivesFirst=reverse?afterMidnight:beforeMidnight
    await materialize(reverse?replay:usage,reverse?2:1,receivesFirst)
    await status('completed')
    const prior=await readProjection()
    expect(prior).toHaveLength(1)
    expect(prior[0]).toMatchObject({quality:'normalized',occurred_at:receivesFirst})
    await materialize(reverse?usage:replay,reverse?1:2,reverse?beforeMidnight:afterMidnight)
    await materialize(reverse?usage:replay,reverse?1:2,reverse?beforeMidnight:afterMidnight)
    await expect(materialize({...usage,usage:{...usage.usage,output_tokens:21}})).rejects.toThrow('replay_payload_conflict')
    const facts=await pool.query('SELECT count(*)::int AS n FROM token_usage_facts WHERE session_id=$1',[sessionId])
    expect(facts.rows[0].n).toBe(2)
    if (['receipt drift','reverse generations','trusted same'].includes(scenario)) {
      expect(await readProjection()).toEqual(prior)
      expect(await coverage()).toEqual([])
      expect(await timing()).toMatchObject({usage_reason:null,samples:1,turns:[{turn_id,
        usage:{samples:1,tokens:{total:100,input:70,cacheRead:10,cacheCreate:0,output:20}}}]})
    } else {
      expect(await readProjection()).toEqual([{...prior[0],quality:'revision_order_unverified',input:null,output:null,cache_read:null}])
      expect(await coverage()).toEqual([{state:'partial',reason:'revision_order_unverified'}])
      const result=await timing()
      expect(result).toMatchObject({samples:0,usage_reason:'unattributed',tokens:{total:null}})
      expect(result.turns[0]).not.toHaveProperty("usage")
    }
    await expect(personalTiming(pool,userId+1,daemonId,sessionId,row)).rejects.toThrow('unavailable')
    await expect(personalTiming(pool,userId,daemonId,sessionId,'99999999')).rejects.toThrow('unavailable')
  }))
}

for (const scenario of ['receipt first','echo first','in-flight echo','late reconnect','missing','wrong digest','ambiguous echoes','wrong pin','issued only','wrong turn','revoke while waiting']) {
  test.skipIf(!url)('durable review: '+scenario,()=>fixture(async(pool,userId,peer)=>{
    const source=await peer('terminal'),target=await peer('daemon')
    const {session_id:sessionId,daemon_id:daemonId}=target
    const request_id=randomUUID(),text=randomUUID(),source_turn_id=randomUUID(),turn_id=codexTurn(sessionId,source_turn_id)
    const record={source,target,request_id,operation:'deliver',mode:'review',phase:'waiting',runtime:target.revision,
      policy:randomUUID(),daemon_id:daemonId,preview_sha256:hash(text),submission:hash(randomUUID())}
    const end=(id:typeof source)=>({...id,proof:hash(randomUUID()),connection:randomUUID(),generation:randomUUID()})
    const pin={source:end(source),target:end(target),request_id,user:userId,state:'authorized',grant:record.policy,
      preview_sha256:record.preview_sha256,submission:record.submission,fence:hash(randomUUID()),version:hash(randomUUID()),expires:Date.now()-1}
    if(scenario==='wrong pin') pin.target.row=source.row
    if(scenario==='issued only') pin.state='issued'
    await pool.query('INSERT INTO session_handoffs(user_id,source_row,request_id,record,runtime_binding) VALUES($1,$2,$3,$4,$5)',
      [userId,source.row,request_id,record,{remoteDispatch:pin}])
    // Mirror Go StampInputEvent for these ASCII-only fixture identifiers.
    const turn=scenario==='wrong turn'?codexTurn(sessionId,randomUUID()):turn_id
    const key=['user_message_receipt',sessionId,request_id,request_id,'accepted','','native_ack',turn]
    const receipt={type:key[0],event_id:'input:'+hash('['+key.map(x=>JSON.stringify(x)).join(' ')+']'),
      session_id:sessionId,turn_id:turn,msg_id:request_id,request_id,receipt_version:2,status:'accepted',evidence:'native_ack',retryable:false}
    const echo={type:'user_text',event_id:'native-input:'+request_id,session_id:sessionId,turn_id,source_turn_id,request_id,msg_id:request_id,
      text:scenario==='wrong digest'?'conflict':text}
    const repository=new InboxRepository(pool)
    async function ingress(generation:number,start:number,...events:object[]){
      let ack=0
      const controller=new IngressController({repository,sendAck:(_,c)=>{ack=c.ackSeq},disconnectRetryable:()=>{},
        setTimer:()=>({unref(){}} as ReturnType<typeof setTimeout>),clearTimer:()=>{}})
      const connection={userId,daemonId,daemonGeneration:generation,registrationId:randomUUID()}
      events.forEach((ev,i)=>expect(controller.accept(connection,{...ev,seq:start+i}).kind).toBe('accepted'))
      await controller.flushNow()
      expect(ack).toBe(start+events.length-1)
    }
    const inflight=scenario==='in-flight echo'
    let checkedLease=false
    const materializer=new EventMaterializer({pool,hooks:{}})
    const worker=()=>createInboxWorker({workerId:randomUUID(),repository,shardCount:1,shardIndex:0,
      materializer:inflight ? {materialize:async(input,effect,options)=>{
        if(input.eventType==='user_text'){
          // Let the parked receipt become due while this successor is claimed.
          await new Promise(resolve=>setTimeout(resolve,550))
          await worker().runOnce()
          checkedLease=true
        }
        return materializer.materialize(input,effect,options)
      }} : materializer,outboxWriter:new RealtimeOutboxWriter(pool),random:()=>0,
      // Exercise exhaustion without sleeping through exponential backoff.
      ...(scenario==='missing'?{now:()=>new Date(Date.now()-120000),maxDrainPasses:1}:{})})
    const inbox=async()=> (await pool.query('SELECT seq,status,attempts,last_error,event_type FROM event_inbox WHERE daemon_id=$1 ORDER BY daemon_generation,seq,inbox_id',[daemonId])).rows
    const effects=async()=> (await pool.query('SELECT event_type,effect_status FROM events WHERE session_id=$1 ORDER BY id',[sessionId])).rows
    const ambiguous=scenario==='ambiguous echoes'
    const first=scenario==='echo first'||ambiguous
    const late=scenario==='late reconnect'
    const missing=scenario==='missing'
    const deliveries=async()=> (await pool.query(`SELECT 1 FROM realtime_outbox o
      JOIN event_inbox i ON i.inbox_id=o.inbox_id WHERE i.daemon_id=$1 AND i.event_type=$2`,[daemonId,receipt.type])).rowCount
    if(ambiguous)await ingress(1,1,echo,{...echo,event_id:'other:'+request_id,text:'conflict'},receipt)
    else await ingress(1,1,...(first?[echo,receipt]:late||missing?[receipt]:[receipt,echo]))
    await worker().runOnce()
    const initial=await inbox()
    if(inflight){
      expect(checkedLease).toBe(true)
      // No extra receipt attempt was made during the active input lease.
      expect(initial[0]).toMatchObject({status:2,attempts:2})
    }
    console.info(scenario,request_id,record.mode,pin.state,'first drain',initial,await effects())
    const wait=!first && !inflight && scenario!=='wrong pin' && scenario!=='issued only'
    if(wait){
      expect(initial[0]).toMatchObject({status:0,last_error:'review_input_pending'})
      expect(await effects()).toEqual(late||missing?[]:[{event_type:'user_text',effect_status:'completed'}])
      expect(await deliveries()).toBe(0)
      if(late)await ingress(2,1,receipt,echo)
      if(scenario==='revoke while waiting')await pool.query("UPDATE session_handoffs SET runtime_binding=NULL WHERE request_id=$1",[request_id])
      if(missing){
        for(let i=1;i<INBOX_MAX_ATTEMPTS;i++)await worker().runOnce()
      }else{
        await new Promise(resolve=>setTimeout(resolve,550))
        await Promise.all([worker().runOnce(),worker().runOnce()])
      }
      if(late && (await inbox())[0].status===0){
        await new Promise(resolve=>setTimeout(resolve,1100))
        await worker().runOnce()
      }
    }
    const ok=(first && !ambiguous) || late || inflight || scenario==='receipt first'
    const final=await inbox()
    console.info(scenario,request_id,'final',final,await effects())
    const result=final.find(row=>row.event_type===receipt.type)
    if(missing)expect(result).toMatchObject({status:3,attempts:INBOX_MAX_ATTEMPTS,last_error:'review_input_pending'})
    else if(!ok)expect(result).toMatchObject({status:3,last_error:'quota_reservation_binding_mismatch'})
    else expect(result).toMatchObject({status:2,last_error:null})
    const rows=await effects()
    expect(rows.filter(x=>x.event_type===receipt.type)).toHaveLength(ok?1:0)
    if(ok)expect(rows).toEqual([echo,receipt].map(({type})=>({event_type:type,effect_status:'completed'})))
    if(!missing){
      await ingress(3,1,receipt,echo)
      await worker().runOnce()
      expect(await effects()).toEqual(rows)
      expect(await inbox()).toEqual(final)
    }
    expect(await deliveries()).toBe(ok?1:0)
    expect((await pool.query('SELECT 1 FROM session_handoffs WHERE user_id=$1 AND request_id=$2',[userId,request_id])).rowCount).toBe(1)
    for(const table of ['quota_reservations','session_message_admissions']){
      expect((await pool.query('SELECT 1 FROM '+table+' WHERE request_id=$1',[request_id])).rowCount).toBe(0)
    }
  }),15000)
}

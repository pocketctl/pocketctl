import { withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect,test } from 'vitest'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'
import { getRecentEvents,initDB } from '../db.js'
import { IngressController } from '../ingress/controller.js'
import { InboxRepository } from '../ingress/inbox-repository.js'
import { createInboxWorker } from '../inbox-worker.js'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { RealtimeOutboxWriter } from '../materialization/realtime-outbox.js'
import { createSessionLifecycleWorker } from '../session-lifecycle/worker.js'
import { sessionLifecycleConfig } from '../session-lifecycle/config.js'
import { acceptOwnedSessionDeletion } from '../session-lifecycle/manual-purge.js'

function p95(values:number[]) {
  const sorted=values.slice().sort((a,b)=>a-b)
  return Number(sorted[Math.ceil(sorted.length*.95)-1].toFixed(2))
}

// Local PG13 timing fixture. A/B uses the same durable sender/materializer and
// offered load. Node callbacks measure admitted-to-ACK; DB timestamps measure
// materialization. This exercises the Relay boundary below WebSocket transport.
test.skipIf(process.env.RUN_PURGE_FOREGROUND_BENCHMARK!=='1')('compare foreground service with paused and enabled purge pages',async()=>{
  const pool=await lifecycleTestPool()
  const id=randomUUID().slice(0,8), host='bench-host-'+id, live='bench-live-'+id, heavy='bench-heavy-'+id
  let controller:IngressController|undefined,worker:ReturnType<typeof createInboxWorker>|undefined
  let maintenance:ReturnType<typeof createSessionLifecycleWorker>|undefined
  try{
    await initDB(pool)
    await pool.query('TRUNCATE users,daemons,sessions,events,event_inbox,deleted_sessions,session_lifecycle_deletions,session_usage_revocations,extension_source_outbox,extension_feed RESTART IDENTITY CASCADE')
    await pool.query('UPDATE session_lifecycle_purge_control SET paused=true')
    const owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fake') RETURNING id",['bench-'+id+'@example.test'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)',[host,owner])
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status) VALUES($1,$3,$4,'codex','idle'),($2,$3,$4,'codex','idle')`,[live,heavy,host,owner])
    await pool.query("UPDATE usage_analytics_state SET write_enabled=true")
    await pool.query(`INSERT INTO events(user_id,session_id,event_type,payload,effect_status) SELECT $1,$2,'agent_text',jsonb_build_object('text','test','event_id',i),'completed' FROM generate_series(1,5525) i`,[owner,heavy])
    await pool.query(`INSERT INTO token_usage_facts(fact_key,user_id,daemon_id,session_id,usage_date,recorded_at,input,output) SELECT $1::text||i,$2,$3,$1,current_date,now(),5,1 FROM generate_series(1,1740) i`,[heavy,owner,host])
    expect(await acceptOwnedSessionDeletion(pool,owner,heavy,{writeUsageFacts:true,usageFactsAuthoritative:true,extensionMode:'off'})).toBe(true)
    const repository=new InboxRepository(pool)
    const sent=new Map<number,number>(),acks=new Map<number,number>()
    let seq=0,acked=0
    controller=new IngressController({repository,sendAck:(_daemon,ack)=>{
      const now=performance.now()
      for(;acked<ack.ackSeq;acked++)acks.set(acked+1,now-sent.get(acked+1)!)
    },disconnectRetryable:()=>{throw Error('source disconnected')}})
    worker=createInboxWorker({repository,materializer:new EventMaterializer({pool,hooks:{},writeTokenUsageFacts:true}),
      outboxWriter:new RealtimeOutboxWriter(pool),workerId:'foreground-bench',shardCount:1,shardIndex:0,pollIntervalMs:20})
    maintenance=createSessionLifecycleWorker(pool,{...sessionLifecycleConfig({SESSION_LIFECYCLE_MODE:'off'}),continuationDelayMs:500},undefined,'bench-secret',{workerId:'bg-'+id})
    worker.start();maintenance.start()
    const counts=async()=>(await pool.query(`SELECT (SELECT count(*)::int FROM events WHERE session_id=$1) AS events,
      (SELECT count(*)::int FROM token_usage_facts WHERE session_id=$1 AND NOT session_attribution_revoked) AS facts`,[heavy])).rows[0]
    const sample=async(n:number)=>{
      const beginSeq=seq+1,start=performance.now(),reads:number[]=[],depths:number[]=[]
      const pulse=async()=>{
        await Promise.all(Array.from({length:n},async(_,i)=>{
          await sleep(Math.max(0,start+i*1000/15-performance.now()))
          seq++
          sent.set(seq,performance.now())
          expect(controller!.accept({daemonId:host,registrationId:'bench-registration',userId:owner,daemonGeneration:1},
            {type:'agent_text',session_id:live,event_id:'live-'+seq,seq,text:'live event '+seq,
              usage:{input_tokens:3,output_tokens:2}}).kind).toBe('accepted')
        }))
      }
      const read=async()=>{
        for(let i=0;i<Math.ceil(n/3);i++){
          await sleep(Math.max(0,start+i*200-performance.now()))
          const when=performance.now()
          await withSessionHistoryScope({ userId: owner }, () => getRecentEvents(pool,live,20))
          reads.push(performance.now()-when)
          depths.push(Number((await pool.query('SELECT count(*) AS n FROM event_inbox WHERE daemon_id=$1 AND status IN(0,1)',[host])).rows[0].n))
        }
      }
      await Promise.all([pulse(),read()])
      await controller!.flushNow()
      const deadline=performance.now()+15_000
      let rows:{ms:number}[]=[]
      while(performance.now()<deadline){
        rows=(await pool.query(`SELECT (extract(epoch FROM completed_at-received_at)*1000)::float8 AS ms
          FROM event_inbox WHERE daemon_id=$1 AND seq BETWEEN $2 AND $3 AND status=2`,[host,beginSeq,seq])).rows
        if(rows.length===n && acked===seq)break
        await sleep(50)
      }
      expect(rows).toHaveLength(n);expect(acked).toBe(seq)
      return {ack:Array.from({length:n},(_,i)=>acks.get(beginSeq+i)!),completion:rows.map(r=>r.ms),reads,depths}
    }
    await sample(60)
    type Samples=Awaited<ReturnType<typeof sample>>
    const group:{paused:Samples[];enabled:Samples[]}={paused:[],enabled:[]}
    const cpu=async()=>{
      // Optional: container CPU is reported only when the dedicated Docker
      // fixture grants access to its own cgroup v2 stats.
      try{
        const {rows}=await pool.query("SELECT pg_read_file('/sys/fs/cgroup/cpu.stat',0,2048,true) AS sample")
        const value=/^usage_usec (\d+)/m.exec(rows[0].sample??'')
        return value?Number(value[1])/1e6:null
      }catch{return null}
    }
    const cpuSeconds={paused:0,enabled:0}
    let cpuAvailable=true
    const before=await counts()
    for(const phase of ['paused','enabled','enabled','paused','enabled','paused','paused','enabled'] as const){
      await pool.query('UPDATE session_lifecycle_purge_control SET paused=$1',[phase==='paused'])
      await sleep(300)
      const initial=await cpu()
      group[phase].push(await sample(120))
      const end=await cpu()
      if(initial!==null && end!==null)cpuSeconds[phase]+=end-initial
      else cpuAvailable=false
    }
    const after=await counts()
    const report={before,after,
      phases:Object.entries(group).map(([mode,s])=>({mode,events:s.flatMap(x=>x.ack).length,queries:s.flatMap(x=>x.reads).length,
        ackP95Ms:p95(s.flatMap(x=>x.ack)),completedP95Ms:p95(s.flatMap(x=>x.completion)),readP95Ms:p95(s.flatMap(x=>x.reads)),
        databaseCpuSeconds:cpuAvailable?Number(cpuSeconds[mode as keyof typeof cpuSeconds].toFixed(2)):null,
        maxBacklog:Math.max(...s.flatMap(x=>x.depths)),lastBacklogs:s.map(x=>x.depths.at(-1))}))}
    process.stdout.write('PURGE_FOREGROUND_AB '+JSON.stringify(report)+'\n')
    if(process.env.PURGE_BENCH_RESULT)await writeFile(process.env.PURGE_BENCH_RESULT,JSON.stringify(report,null,2)+'\n')
    expect(after.facts).toBe(0)
    expect(after.events).toBeLessThan(before.events)
  }finally{
    await maintenance?.stop()
    await controller?.stop({flushDeadlineMs:2000})
    await worker?.stop()
    await pool.end()
  }
},300_000)

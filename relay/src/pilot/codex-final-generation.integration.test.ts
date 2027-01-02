import {createHash,randomUUID} from 'node:crypto'
import pg from 'pg'
import {expect,test} from 'vitest'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {initDB,upsertSession} from '../db.js'
import {readCodexFinal} from './codex-final.js'

const url=process.env.TEST_DATABASE_URL
const sha=(s:string)=>createHash('sha256').update(s)
const short=(s:string)=>sha(s).digest('hex').slice(0,16)

test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')(
 'binds a replayed JSONL lifecycle and hydrated answer to separate original ingress generations',async()=>{
 const db=new pg.Pool({connectionString:url,max:1})
 try{
  await assertDurableIngressTestDatabase(db,url!)
  await initDB(db)
  const host=randomUUID(),session=randomUUID(),native=randomUUID()
  const user=Number((await db.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[randomUUID()+'@example.test'])).rows[0].id)
  await db.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'fixture')",[host,user])
  await upsertSession(db,session,host,'codex','/sample','idle','fixture','terminal',undefined,user,undefined,'managed')
  const row=(await db.query('SELECT id::text FROM sessions WHERE session_id=$1',[session])).rows[0].id
  const turn='turn:v1:codex:'+sha([session,'','native',native].join('|')).digest('base64url')
  const text='完成',part='p'
  const common={session_id:session,turn_id:turn,source_turn_id:native,actor_scope:'root',turn_origin:'native',turn_confidence:'native',resync:true}
  const life=(state:string,seq:number)=>({...common,type:'turn_status',seq,turn_status:state,
    flow_scope:'auxiliary',content_class:'lifecycle',turn_reason:seq===3?'task_started_event':'task_complete_event',
    event_id:'turn:'+sha(turn).digest('base64url').slice(0,16)+':status:'+state})
  const mirror={...common,type:'agent_text',seq:5,event_id:'jsonl:0123456789abcdef:14:0',flow_scope:'main',content_class:'dialogue',text}
  const usage={...common,type:'agent_text',seq:6,event_id:'jsonl:0123456789abcdef:15:0',flow_scope:'auxiliary',
    content_class:'telemetry',usage:{total_tokens:1},usage_meta:{version:1,provider:'codex',agent_type:'codex',mode:'cumulative'}}
  const key=['codex:2:part',short([session,native,part,'agent_text'].join('\0')),'final',short(text)].join(':')
  const final={...common,type:'agent_text',seq:5,text,event_id:key,part_id:part,content_hash:short(text),streaming:true,
    final:true,revision:1,total_bytes:6,stream_id:['codex:2:stream:agent_text',session,native,part].join(':'),
    codex_history_completion:sha(['codex-history-v1','completed',session,native,turn,part,key,text].join('\0')).digest('hex')}
  const insert=async<T extends {type:string,seq:number,event_id:string}>(p:T,generation:number)=>{
   const id=(await db.query(`INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload,effect_status)
    VALUES($1,$2,$1,$3,$4,'completed') RETURNING id::text`,[session,user,p.type,p])).rows[0].id
   const inbox=(await db.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,status,materialized_event_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,2,$9) RETURNING inbox_id`,[user,host,generation,p.seq,randomUUID(),session,p.type,p,id])).rows[0].inbox_id
   await db.query('INSERT INTO event_inbox_receipt(inbox_id,daemon_id,daemon_generation,seq) VALUES($1,$2,$3,$4)',[inbox,host,generation,p.seq])
   return {id,inbox}
  }
  // Recovery can add only a new managed delta after the original generation
  // already materialized both the answer and the entire rollout lifecycle.
  const last={input_tokens:80,output_tokens:20,cache_read_tokens:10,total_tokens:100}
  const delta={...usage,seq:1,codex_home_id:'fixture',usage:last,
    event_id:'codex:3:usage:'+session+':'+native+':0123456789abcdef',
    usage_meta:{version:1,provider:'codex-managed',mode:'delta',
      source_usage_id:'codex-last:'+sha(JSON.stringify([session,native,100])).digest('hex')}}
  for(const change of [{},{codex_home_id:'other'},{usage:{...last,input_tokens:81}},
    {usage_meta:{...delta.usage_meta,source_usage_id:'codex-last:'+'0'.repeat(64)}},{text:'wrong'}]){
   await db.query('BEGIN')
   try{
    const original=await insert({...final,codex_home_id:'fixture',seq:2},101)
    await insert(life('running',3),101)
    await insert(mirror,101)
    await insert({...usage,usage:last,seq:6},101)
    await insert(life('completed',7),101)
    await insert({...delta,...change},102)
    const result=await readCodexFinal(db,{user,host,session,row,event:original.id,native,turn,authorize:async()=>true})
    expect(result).toBe(Object.keys(change).length?null:text)
   }finally{await db.query('ROLLBACK')}
  }
  const nativeSample={...delta,usage_meta:{...delta.usage_meta,input_semantics:'includes_cache'},codex_usage_total:last}
  for(const [change,ok] of [
   [{},true],[{codex_usage_total:undefined},false],[{codex_usage_total:{...last,input_tokens:81}},false],
   [{text:'unexpected'},false],[{codex_home_id:'other'},false],
   [{usage:{...last,input_tokens:81},codex_usage_total:{...last,input_tokens:81}},false],
  ] as const){
   await db.query('BEGIN')
   try{
    const original=await insert({...final,codex_home_id:'fixture',seq:2},101)
    await insert({...nativeSample,...change},102)
    const result=await readCodexFinal(db,{user,host,session,row,event:original.id,native,turn,authorize:async()=>true})
    expect(result).toBe(ok?text:null)
   }finally{await db.query('ROLLBACK')}
  }
  // An already witnessed live stream can be selected after the observer
  // replays the exact native increment with a later receipt time.
  for(const variant of ['same','counter conflict','forked home','missing receipt','revoked']){
   await db.query('BEGIN')
   try {
    await db.query('UPDATE usage_analytics_state SET write_enabled=true')
    const live=await insert({...final,codex_history_completion:undefined,resync:undefined,codex_home_id:'fixture',seq:4},101)
    await insert({...life('running',3),resync:undefined},101)
    await insert({...life('completed',7),resync:undefined},101)
    const liveUsage={...nativeSample,resync:undefined,seq:5,event_id:`codex:2:usage:${session}:${native}:0123456789abcdef`,
      usage_meta:{...nativeSample.usage_meta,revision:0}}
    const recoveredUsage={...liveUsage,seq:3,event_id:`codex:3:usage:${session}:${native}:0123456789abcdef`,
      codex_home_id:variant==='forked home'?'other':'fixture',
      usage:variant==='counter conflict'?{...last,cache_read_tokens:11}:last}
    const first=await insert(liveUsage,101)
    const second=await insert(recoveredUsage,102)
    for(const [source,p,offset] of [[first,liveUsage,0],[second,recoveredUsage,25]] as const){
     await db.query(`INSERT INTO token_usage_facts(fact_key,source_event_id,user_id,daemon_id,session_id,agent_type,
       model,usage_date,recorded_at,input,output,cache_read,reported_total,requests)
       VALUES($1,$2,$3,$4,$5,'codex','unknown',now()::date,now()+$6*INTERVAL '1 second',80,20,$7,100,1)`,
     ['test:'+source.id,source.id,user,host,session,offset,p.usage.cache_read_tokens])
    }
    if(variant==='missing receipt')await db.query('DELETE FROM event_inbox_receipt WHERE inbox_id=$1',[second.inbox])
    if(variant==='revoked')await db.query('UPDATE usage_token_projection SET attribution_revoked=true WHERE source_session=$1',[session])
    expect(await readCodexFinal(db,{user,host,session,row,event:live.id,native,turn,authorize:async()=>true}),variant)
      .toBe(variant==='same'?text:null)
   }finally{await db.query('ROLLBACK')}
  }
  const end=await insert(final,101)
  await insert(life('completed',7),102)
  await insert({...usage,seq:3,event_id:'codex:2:usage:'+session+':'+native+':0123456789abcdef'},101)
  const observed=await insert(mirror,102)
  await insert(usage,102)
  await insert(life('running',3),102)
  await db.query('INSERT INTO event_inbox_receipt(inbox_id,daemon_id,daemon_generation,seq) VALUES($1,$2,103,5)',[observed.inbox,host])
  const input={user,host,session,row,event:end.id,native,turn,authorize:async()=>true}
  const check=()=>readCodexFinal(db,input)
  expect(await check()).toBe(text)
  expect(await check()).toBe(text)
  for(const clause of ["status=0","daemon_id='other'","daemon_generation=101","seq=8","materialized_event_id=NULL",
    "payload=payload||'{\"text\":\"wrong\"}'::jsonb","payload=payload||'{\"source_turn_id\":\"other\"}'::jsonb"]){
   await db.query('BEGIN')
   try{
    await db.query('UPDATE event_inbox SET '+clause+' WHERE inbox_id=$1',[observed.inbox])
    expect(await check(),clause).toBeNull()
   }finally{await db.query('ROLLBACK')}
  }
  await db.query('BEGIN')
  try{
   // Matching storage is still insufficient when the two sources disagree.
   const different={...mirror,text:'错字'}
   await db.query('UPDATE events SET payload=$1 WHERE id=$2',[different,observed.id])
   await db.query('UPDATE event_inbox SET payload=$1 WHERE inbox_id=$2',[different,observed.inbox])
   expect(await check()).toBeNull()
  }finally{await db.query('ROLLBACK')}
  await db.query('BEGIN')
  try{
   await db.query('DELETE FROM event_inbox_receipt WHERE inbox_id=$1 AND daemon_generation=102',[observed.inbox])
   expect(await check()).toBeNull()
  }finally{await db.query('ROLLBACK')}
  let calls=0
  expect(await readCodexFinal(db,{...input,authorize:async()=>++calls===1})).toBeNull()
 }finally{await db.end()}
},30000)

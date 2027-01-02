import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {codexTurn} from './native.js'
import {handoffJournal} from './journal.js'
import {previewDigest} from './service.js'
import { test, expect, vi } from 'vitest'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { personalHandoff, type PersonalOptions, type RuntimeProof } from './personal.js'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')('personal catalog, Router dispatch, durable native recovery',async()=>{
  const pool=new pg.Pool({connectionString:url})
  const {initDB}=await import('../db.js')
  const {Router}=await import('../router.js')
  const router=new Router(pool)
  const daemon_id=randomUUID(), session_id=randomUUID(), to=randomUUID()
  const sent:Record<string,unknown>[]=[]
  const daemon={readyState:1,send:(raw:string)=>sent.push(JSON.parse(raw)),close(){}}
  let user:number|undefined
  try{
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    if(!(await pool.query("SELECT to_regclass('session_handoffs') AS name")).rows[0].name)
      await pool.query(readFileSync(new URL('./README.md',import.meta.url),'utf8').split('```sql')[1].split('```')[0])
    const uid=Number((await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[daemon_id+'@example.test'])).rows[0].id)
    user=uid
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES($1,'test','online',$2)",[daemon_id,uid])
    await router.registerDaemon(daemon as unknown as Parameters<typeof router['registerDaemon']>[0],
      {type:'register',daemon_id,hostname:'test',agents:[],supports_quota_grant:true,capabilities:['session_sync_v1']},uid)
    const rows=await pool.query("INSERT INTO sessions(session_id,daemon_id,agent_type,cwd,source,status,user_id,control_mode) VALUES($1,$3,'codex','/repo','terminal','completed',$4,'managed'),($2,$3,'codex','/repo','daemon','idle',$4,'managed') RETURNING id::text AS row,session_id",[session_id,to,daemon_id,uid])
    const event=await pool.query("INSERT INTO events(session_id,event_type,payload,user_id,logical_source_session_id) VALUES($1,'user_text',$2,$3,$1) RETURNING id::text",[session_id,{text:'sensitive + public',turn_id:'origin',request_id:'request-a'},uid])
    for(const patch of [{secret:true},{actor_scope:'other'},{final:false},{agent_id:'child'}]){
      await pool.query("INSERT INTO events(session_id,event_type,payload,user_id,logical_source_session_id) VALUES($1,'agent_text',$2,$3,$1)",
        [session_id,{text:'not selectable',...patch},uid])
    }
    const agent=async(payload:object)=>(await pool.query(
      "INSERT INTO events(session_id,event_type,payload,user_id,logical_source_session_id) VALUES($1,'agent_text',$2,$3,$1) RETURNING id::text",
      [session_id,payload,uid])).rows[0].id
    const plain={turn_id:'legacy',final:true,turn_status:'completed',text:'ordinary'}
    await agent(plain)
    for(const patch of [{message_phase:'commentary'},{content_class:'reasoning'},{turn_status:'running'},
      {secret:true},{tool_use_id:'tool'},{redacted:true},{high_impact:true},{approval_id:'approval'},{agent_id:'child'},{actor_scope:'worker'},{flow_scope:'tool'}])
      await agent({...plain,turn_id:randomUUID(),...patch})
    const native=(id:string)=>({turn_id:codexTurn(session_id,id),source_turn_id:id,streaming:true,final:true,
      message_phase:'final_answer',part_id:'answer',stream_id:'stream-'+id,revision:3,event_id:'codex:1:part:'+id})
    const full=await agent({...native('full'),text:'完成 🌊',snapshot:'完成 🌊'})
    const compact=await agent(native('compact'))
    await agent({...native('bad'),text:'never fallback'})
    await agent({...native('other'),turn_id:'foreign',text:'wrong turn'})
    await pool.query(`INSERT INTO events(session_id,event_type,payload,user_id,logical_source_session_id)
      SELECT $1,'agent_text',$2,$3,$1 FROM generate_series(1,80)`,[session_id,{streaming:true,text:'delta'},uid])
    const proofs:RuntimeProof[]=rows.rows.map(row=>({daemon_id,cwd:'/repo',agent:'codex',generation:'1',workspace:'tree',
      exists:true,authorized:true,isolated:false,sandbox:'workspace-write',canWrite:true,canElevate:false,
      session:{...row,idle:true,writesStopped:true}}))
    const scope={revision:'1',hosts:[daemon_id],sources:['terminal','daemon'],allow:['message','resume','handoff']}
    const options={pool,router,grant:()=>scope,inspect:async()=>proofs}
    const h=personalHandoff(options)
    const origin={session_id,daemon_id}
    await expect(h.catalog(uid+1,origin)).rejects.toThrow('denied')
    // Returning from Board obtains session_meta while the catalogue waits for
    // its host. An unchanged claim must not invalidate the material read.
    const {updateSessionControl}=await import('../db.js')
    const observe=(caps:string[])=>personalHandoff({...options,inspect:async()=>{
      await updateSessionControl(pool,session_id,'managed',caps)
      return proofs
    }}).catalog(uid,origin)
    await updateSessionControl(pool,session_id,'managed',[])
    const stable=await h.catalog(uid,origin)
    expect((await observe([])).source).toEqual(stable.source)
    await expect(observe(['history_sync'])).rejects.toThrow()
    await updateSessionControl(pool,session_id,'managed',[])
    const {source,targets,materials,cursor}=await h.catalog(uid,origin)
    expect(targets.map(t=>t.session_id)).toEqual([to])
    expect(materials.map(m=>m.text)).toEqual(['ordinary','sensitive + public'])
    const readCodexFinal:NonNullable<PersonalOptions['readCodexFinal']>=async(db,input)=>{
      expect(db).toBe(pool)
      expect(input).toMatchObject({user:uid,host:daemon_id,session:session_id,row:rows.rows[0].row,
        turn:codexTurn(session_id,input.native)})
      expect(await input.authorize()).toBe(true)
      if(input.event===compact)return '分片🌊完成'
      if(input.event===full)return '完成 🌊'
      throw Error('invalid chain')
    }
    const verified=personalHandoff({...options,readCodexFinal})
    const page=await verified.catalog(uid,origin)
    expect(page.materials.map(m=>m.text)).toEqual(['分片🌊完成','完成 🌊','ordinary','sensitive + public'])
    expect(page.materials.map(m=>m.reviewable)).toEqual([true,true,false,undefined])
    expect(page.materials[0]).not.toHaveProperty('proof')
    await expect(personalHandoff({...options,readCodexFinal:async()=>{
      scope.revision='revoked'
      return null
    }}).catalog(uid,origin)).rejects.toThrow()
    scope.revision='1'
    expect(materials[1]).toMatchObject({event_id:event.rows[0].id,turn_id:'origin',request_id:'request-a'})
    const request_id=randomUUID()
    const action={cursor,operation:'deliver',source,target:targets[0],request_id,content:'public',mode:'execute',
      confirmed:true,cross_host:false,selected:[materials[1]],stopped_or_isolated:true} as const
    const submit=()=>h.submit(uid,{...action,selected:[...action.selected]})
    proofs[0].session!.writesStopped=false
    await expect(submit()).rejects.toThrow()
    proofs[0].session!.writesStopped=true
    proofs[1].exists=false
    await expect(submit()).rejects.toThrow()
    proofs[1].exists=true
    expect((await Promise.allSettled([submit(),submit()])).filter(x=>x.status==='fulfilled')).toHaveLength(1)
    expect(sent.filter(x=>x.type==='user_message')).toMatchObject([{request_id,content:'public'}])
    expect((await h.check(uid,source,request_id)).phase).not.toBe('accepted')
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'user_message_receipt',$2,$3)",[to,{request_id,msg_id:request_id,turn_id:'target',receipt_version:2,status:'accepted',evidence:'native_echo'},uid])
    expect((await h.check(uid,source,request_id)).phase).toBe('result_unknown')
    const inputTurn=codexTurn(to,'target-native')
    await pool.query("UPDATE events SET payload=payload || jsonb_build_object('turn_id',$2::text) WHERE session_id=$1 AND payload->>'request_id'=$3",[to,inputTurn,request_id])
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'user_text',$2,$3)",
      [to,{event_id:'native-input:'+request_id,request_id,msg_id:request_id,turn_id:inputTurn,source_turn_id:'target-native',text:'public'},uid])
    expect((await h.check(uid,source,request_id)).phase).toBe('accepted')
    // Another tab retained the same preview but generated a fresh action ID.
    const fresh=await h.catalog(uid,origin)
    await expect(h.submit(uid,{...action,source:fresh.source,target:fresh.targets[0],
      selected:[...action.selected],request_id:randomUUID()})).rejects.toThrow()
    const key=randomUUID(), turn=codexTurn(to,'new-turn')
    const entry={source,target:targets[0],daemon_id,mode:'execute' as const,operation:'deliver' as const,
      request_id:key,phase:'waiting' as const,refs:[],preview_sha256:await previewDigest('approved only')}
    const journal=handoffJournal(pool)
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'user_text',$2,$3)",
      [to,{event_id:'native-input:'+key,request_id:key,msg_id:key,turn_id:turn,source_turn_id:'new-turn',text:'approved only'},uid])
    expect(await journal.lookup(uid,entry)).toMatchObject({verifiedEcho:true,evidence:'native_echo',turn_id:turn,msg_id:key})
    await expect(journal.lookup(uid,{...entry,preview_sha256:await previewDigest('different')})).rejects.toThrow()
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'user_message_receipt',$2,$3)",
      [to,{request_id:key,msg_id:key,turn_id:turn,receipt_version:2,status:'accepted',evidence:'native_ack'},uid])
    expect(await journal.lookup(uid,entry)).toMatchObject({evidence:'native_ack'})
    await expect(journal.lookup(uid,{...entry,preview_sha256:await previewDigest('replaced')})).rejects.toThrow()
    await pool.query("UPDATE events SET payload=payload || jsonb_build_object('source_turn_id','wrong') WHERE session_id=$1 AND event_type='user_text' AND payload->>'request_id'=$2",[to,key])
    await expect(journal.lookup(uid,entry)).rejects.toThrow()
    scope.allow=[]
    expect(await personalHandoff(options).check(uid,source,request_id)).toMatchObject({phase:'accepted',received_turn_id:inputTurn})
    expect(sent.filter(x=>x.type==='user_message')).toHaveLength(1)
    scope.allow=['handoff','message','resume']
    const {session:unused,...allocation}=proofs[0]
    const grant={...allocation,cwd:'/new',workspace:'new-tree',generation:'new-home',isolated:true}
    proofs.push(grant)
    const catalog=await h.catalog(uid,origin)
    expect(catalog.create).toHaveLength(1)
    const createId=randomUUID(), next=randomUUID()
    const create={source:catalog.source,mode:'execute' as const,operation:'create' as const,
      grant:catalog.create[0].id,request_id:createId,cursor:catalog.cursor,cross_host:false}
    expect((await h.submit(uid,create)).phase).toBe('waiting')
    const commands=sent.filter(x=>x.type==='session_create')
    expect(commands).toHaveLength(1)
    expect(commands[0]).not.toHaveProperty('prompt')
    expect(commands[0]).toMatchObject({cwd:grant.cwd,request_id:createId,permission:{
      approval_policy:'on-request',sandbox_mode:'workspace-write'}})
    expect((await h.check(uid,catalog.source,createId)).phase).toBe('waiting')
    router.handleDaemonMessage(daemon_id,{type:'session_created',session_id:next,request_id:createId,
      agent:'codex',cwd:grant.cwd})
    await vi.waitFor(async()=>{
      expect((await pool.query("SELECT state FROM quota_reservations WHERE user_id=$1 AND request_id=$2",
        [uid,createId])).rows[0]?.state).toBe('settled')
    },{timeout:15000})
    // Synthetic discovery and host inspection are separate from the creation event.
    const metadata=await pool.query("UPDATE sessions SET agent_type='codex',control_mode='managed',status='idle',cwd=$3,source='daemon' WHERE session_id=$1 AND user_id=$2 RETURNING id::text AS row",[next,uid,grant.cwd])
    expect(metadata.rowCount).toBe(1)
    expect((await h.check(uid,catalog.source,createId)).phase).toBe('result_unknown')
    proofs.push({...grant,generation:'created-runtime',session:{session_id:next,row:metadata.rows[0].row,idle:true,writesStopped:false}})
    // Deterministic interleaving: the first owned() saw running, then inspect()
    // observes the daemon idle after Relay has already committed the transition.
    await pool.query("UPDATE sessions SET status='running' WHERE session_id=$1",[next])
    let transitioned=false
    const raced=personalHandoff({...options,inspect:async()=>{
      if(!transitioned){
        await pool.query("UPDATE sessions SET status='idle' WHERE session_id=$1",[next])
        transitioned=true
      }
      return proofs
    }})
    expect((await raced.check(uid,catalog.source,createId)).phase).toBe('result_unknown')
    expect(transitioned).toBe(true)
    const runtime=proofs[proofs.length-1].session!
    runtime.idle=false
    expect((await h.check(uid,catalog.source,createId)).phase).toBe('result_unknown')
    runtime.idle=true
    expect((await personalHandoff(options).check(uid,catalog.source,createId)).phase).toBe('created')
    expect(sent.filter(x=>x.type==='user_message')).toHaveLength(1)
    const ready=await h.catalog(uid,origin)
    const destination=ready.targets.find(t=>t.session_id===next)!
    const messageId=randomUUID()
    const delivery={...action,source:ready.source,target:destination,request_id:messageId,cursor:ready.cursor,
      selected:[page.materials[0]],create_request_id:createId,content:'交接 🌊 '+ '文'.repeat(650)}
    await expect(h.submit(uid,delivery)).rejects.toThrow('changed')
    const waiting=await verified.submit(uid,delivery)
    expect(waiting.phase).toBe('waiting')
    expect(waiting.refs).toEqual([expect.objectContaining({section:'done',event_id:compact,source_turn_id:'compact',
      native_event_id:native('compact').event_id,revision:3,final_sha256:await previewDigest('分片🌊完成')})])
    expect(sent.filter(x=>x.type==='user_message' && x.session_id===next)).toMatchObject([
      {content:delivery.content,msg_id:messageId,request_id:messageId}])
    expect((await h.check(uid,ready.source,messageId)).phase).toBe('result_unknown')
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'user_message_receipt',$2,$3)",
      [next,{request_id:messageId,msg_id:messageId,turn_id:'new-delivery',receipt_version:2,status:'accepted',evidence:'native_ack'},uid])
    expect(await personalHandoff(options).check(uid,ready.source,messageId)).toMatchObject({
      phase:'accepted',create_request_id:createId,request_id:messageId,received_turn_id:'new-delivery'})
    expect(sent.filter(x=>x.type==='session_create')).toHaveLength(1)
    expect(sent.filter(x=>x.type==='user_message' && x.session_id===next)).toHaveLength(1)
  }finally{
    router.stop()
    if(user)await pool.query('DELETE FROM users WHERE id=$1',[user])
    await pool.end()
  }
},90000)

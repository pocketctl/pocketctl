import { fixtureEvents } from '../__tests__/history-fixture.js'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

// auth.ts (pulled in through routes.ts) validates JWT_SECRET at module load
// and exits without it. CI and the release preflight run this suite with a
// bare environment, so seed the fixture before the dynamic imports below.
process.env.JWT_SECRET ||= 'cursor-postgres-integration-test-secret'

const { initDB } = await import('../db.js')
const { signAccessToken } = await import('../auth.js')
const { registerSessionOrganizationRoutes } = await import('../session-organization/routes.js')
const { assertDurableIngressTestDatabase } = await import('../__tests__/durable-ingress-test-db.js')

const databaseUrl = process.env.TEST_DATABASE_URL
const integration = databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip
integration('authorized personal session continuity', () => {
  let pool: pg.Pool
  let app: ReturnType<typeof Fastify>
  const users: number[] = []
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl })
    await assertDurableIngressTestDatabase(pool, databaseUrl!)
    await initDB(pool)
    app = Fastify()
    registerSessionOrganizationRoutes(app, { pool, broadcast: () => {} })
    await app.ready()
  }, 30_000)
  afterAll(async () => {
    await app?.close()
    if (pool) {
      await pool.query('UPDATE sessions SET project_id=NULL WHERE user_id=ANY($1::int[])', [users])
      await pool.query('DELETE FROM users WHERE id=ANY($1::int[])', [users])
      await pool.end()
    }
  })


  async function sample() {
    const nonce = randomUUID(), email = nonce+'@example.test'
    const uid = Number((await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[email])).rows[0].id)
    users.push(uid)
    const host = 'H1-'+nonce, peer = 'H2-'+nonce
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,alias) VALUES($1,$3,'Mac','West'),($2,$3,'Mac','East')",[host,peer,uid])
    const headers = {authorization:'Bearer '+await signAccessToken(uid,email)}
    const get = (url:string)=>app.inject({method:'GET',url,headers})
    const post = (url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers,payload})
    const project=(await pool.query("INSERT INTO session_projects(id,user_id,name,sort_position) VALUES(gen_random_uuid(),$1,'Refund',1) RETURNING id",[uid])).rows[0].id
    for(const h of [host,peer])await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,title,agent_type,project_id,last_activity_at)
      SELECT $1::text||'-'||i,$1,$2,'Orders '||i,'codex',CASE WHEN i<=6 THEN $3::uuid END,now()-i*interval '1 minute' FROM generate_series(1,37) i`,[h,uid,project])
    const id=host+'-6',base='/api/sessions/'+id
    async function event(type:string,payload:Record<string,unknown>) {
      return (await pool.query(fixtureEvents + ' VALUES($1,$2,$3) RETURNING id::text',[id,type,{...payload,type,session_id:id}])).rows[0].id as string
    }
    return {host,peer,id,uid,base,get,post,event}
  }
  test('K03 reattached approval rotates authority without aliasing two equal commands',async()=>{
    const {event,id}=await sample()
    const insert=(request_id:string,ref:string,turn_id='T3')=>event('approval_request',{
      event_id:'approval_request:'+request_id, request_id,turn_id,command:'pwd',approval_ref:ref,
    })
    const status=async(source:string)=>(await pool.query(
      'SELECT attention_codex_request_status(session_id,id,event_type,payload) AS valid FROM events WHERE session_id=$1 AND id=$2',
      [id,source])).rows[0].valid
    const ref='a'.repeat(64)
    const old=await insert('codex:1:old',ref)
    const independent=await insert('codex:1:other','b'.repeat(64))
    expect(await status(old)).toBe('current')
    const fresh=await insert('codex:1:reattach',ref)
    expect(await status(old)).toBe('unknown')
    expect(await status(fresh)).toBe('current')
    expect(await status(independent)).toBe('current')
    await event('approval_resolved',{request_id:'codex:1:old',turn_id:'T3'})
    expect(await status(fresh)).toBe('unknown')
    expect(await status(await insert('codex:1:next',ref,'T4'))).toBe('current')
  })
  test('K03 ordinary push with reused A7, exact pointer, ambiguous legacy and owner change',async()=>{
    const {host,id,base,event,get}=await sample()
    const stranger=await sample()
    const old=await event('approval_request',{event_id:'old-a',request_id:'A7',turn_id:'T3',command:'echo old'})
    const legacy=base+'/around?request_id=A7'
    expect((await get(legacy)).json().target).toBe(old)
    for (const mismatch of ['request_id=A8','turn_id=T4','kind=question','native_event_id=new-a']) {
      expect((await get(base+'/around?event_id='+old+'&'+mismatch)).statusCode).toBe(404)
    }
    const fresh=await event('approval_request',{event_id:'new-a',request_id:'A7',turn_id:'T4',command:'echo new'})
    expect((await get(legacy)).statusCode).toBe(404)
    for(const [pointer,turn] of [[old,'T3'],[fresh,'T4']]){
      const url=base+'/around?event_id='+pointer+'&daemon_id='+host
      const reply=await get(url)
      expect(reply.statusCode).toBe(200)
      expect(reply.json().target).toBe(pointer)
      expect(reply.json().events.find((row:any)=>row.id===pointer).turn_id).toBe(turn)
      expect((await stranger.get(url)).statusCode).toBe(404)
      expect((await stranger.get(stranger.base+'/around?event_id='+pointer)).statusCode).toBe(404)
    }
    expect((await get(base+'/around?event_id=9007199254740111&request_id=A7')).statusCode).not.toBe(200)
    expect((await get(base+'/around?event_id='+old+'&daemon_id='+stranger.host)).statusCode).toBe(404)
    expect((await pool.query('SELECT count(*) FROM attention_action_receipts r JOIN attention_items i USING(item_id) WHERE i.session_id=$1',[id])).rows[0].count).toBe('0')
  })

  test('K03 deleted conversation cannot be reopened through a same-name same-host replacement', async()=>{
    const {host,uid,id,base,event,get}=await sample()
    const old=await event('approval_request',{event_id:'old-key',request_id:'A7',turn_id:'T3'})
    const url=base+'/around?event_id='+old+'&request_id=A7'
    const opened=(await get(url)).json()
    expect(opened.target).toBe(old)
    const other=randomUUID()
    const copy=(await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,title,agent_type,cwd)
      SELECT $2,user_id,daemon_id,title,agent_type,cwd FROM sessions WHERE session_id=$1 RETURNING id`,[id,other])).rows[0]
    expect(String(copy.id)).not.toBe(opened.row)
    await pool.query('DELETE FROM sessions WHERE session_id=$1 AND user_id=$2 AND daemon_id=$3',[id,uid,host])
    const another=(await pool.query(fixtureEvents+' VALUES($1,$2,$3) RETURNING id::text',
      [other,'approval_request',{type:'approval_request',session_id:other,event_id:'new-key',request_id:'A7',turn_id:'T4'}])).rows[0].id
    expect((await get(url)).statusCode).toBe(404)
    expect((await get(url.replace(id,other))).statusCode).toBe(404)
    expect((await get('/api/sessions/'+other+'/around?event_id='+another+'&row='+opened.row)).statusCode).toBe(404)
    expect((await get('/api/sessions/'+other+'/around?event_id='+another)).json().target).toBe(another)
    expect((await pool.query('SELECT count(*) FROM attention_action_receipts WHERE user_id=$1',[uid])).rows[0].count).toBe('0')
  })
  test('K03 M01 a Team call binding supersedes a personal snapshot even without a direct binding',async()=>{
    const {uid,host,id}=await sample()
    const {authorize}=await import('./history.js')
    const c=await pool.connect()
    try{
      await c.query('BEGIN')
      expect((await authorize(c,uid,id))?.managed_by_team).toBe(false)
      const key=randomUUID()
      await c.query("INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES($1,'fixture',$2)",[key,uid])
      await c.query("INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES($1,$1,$2,$3,'codex')",[key,uid,host])
      await c.query("INSERT INTO collaboration_sessions(team_session_id,team_id,creator_user_id,title,latest_event_seq) VALUES($1,$1,$2,'fixture',1)",[key,uid])
      await c.query("INSERT INTO collaboration_session_agent_bindings(binding_id,team_session_id,offer_id,owner_user_id) VALUES($1,$1,$1,$2)",[key,uid])
      await c.query("INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content) VALUES($1,$1,1,'member_message','fixture')",[key])
      await c.query("INSERT INTO collaboration_calls(call_id,team_session_id,event_id,offer_id,binding_id,native_session_id,state,operation,code_workspace) VALUES($1,$1,$1,$1,$1,$2,'dispatched','create','{}')",[key,id])
      expect((await authorize(c,uid,id))?.managed_by_team).toBe(true)
      await c.query("UPDATE collaboration_sessions SET state='paused' WHERE team_session_id=$1",[key])
      expect((await authorize(c,uid,id))?.managed_by_team).toBe(true)
      expect(await authorize(c,uid,id,'different-host')).toBeUndefined()
    }finally{await c.query('ROLLBACK');c.release()}
  })
  test('H01 H02 H03 cross-host search and cursor scope',async()=>{
    const {get,host}=await sample()
    const list='/api/organized-sessions?view=active&'
    const a=await get(list+'q=Refund&limit=5&daemon_id='+host)
    expect(a.json().sessions).toHaveLength(5)
    const cursor=a.json().next_cursor
    expect((await get(list+'q=Refund&limit=5&daemon_id='+host+'&cursor='+cursor)).json().sessions[0].session_id).toBe(host+'-6')
    expect((await get(list+'q=Refund&cursor='+cursor)).statusCode).toBe(409)
    expect((await get(list+'q=West&limit=100')).json().sessions.map((s:any)=>s.session_id)).toContain(host+'-37')
    expect((await get(list+'scope=recent&agent=codex')).json().sessions).toHaveLength(30)
    expect((await get(list+'scope=watched')).json().sessions).toEqual([])
  })
  test('I01 I02 I03 Q1 is distinct from Q2 past 50 pages, private and bounded',async()=>{
    const {id,base,event,get,host}=await sample()
    const first=await event('question_request',{request_id:'Q1',turn_id:'T1',question:'Old?'})
    await pool.query(fixtureEvents + " SELECT $1,'agent_text',jsonb_build_object('type','agent_text','text','row'||i) FROM generate_series(1,5200) i",[id])
    await event('question_request',{request_id:'Q2',turn_id:'T3',question:'New?'})
    const url=base+'/around?request_id=Q1'
    const r=await get(url)
    expect(r.statusCode).toBe(200)
    expect(r.json().target).toBe(first)
    expect(r.json().events.length).toBeLessThan(50)
    expect(r.body).not.toContain('New?')
    expect((await get(url+'&daemon_id=other')).statusCode).toBe(404)
    expect((await get(base+'/around?event_id='+first+'&daemon_id='+host)).json().target).toBe(first)
    const stranger=await sample()
    expect((await stranger.get(url)).statusCode).toBe(404)
    await pool.query('DELETE FROM events WHERE id=$1',[first])
    expect((await get(url)).statusCode).toBe(404)
  })
  test('J01 J02 J03 idempotent return and no skipped reads',async()=>{
    const {base,event,post}=await sample()
    const a=await event('user_text',{event_id:'a',text:'one'})
    const open=()=>post(base+'/view/open',{visit:'A-visit'})
    const first=(await open()).json()
    expect(first.through).toBe(a)
    expect(first.read).toBeNull()
    expect((await post(base+'/view/checkpoint',{visit:'A-visit',ref:first.ref,state:'hidden',version:1,synced:a})).statusCode).toBe(200)
    const b=await event('agent_text',{event_id:'b',text:'two'})
    const c=await event('agent_text',{event_id:'c',text:'three'})
    expect((await open()).json().through).toBe(a)
    const next=(await post(base+'/view/open',{visit:'B-visit'})).json()
    expect(next.from).toBe(a)
    expect(next.through).toBe(c)
    const read=(body:object)=>post(base+'/read-progress',{ref:next.ref,...body})
    expect((await read({seen:['c']})).statusCode).toBe(409)
    expect((await read({seen:['a','b']})).json().read).toBe(b)
    expect((await read({explicit:true,through:c})).json().read).toBe(c)
    expect((await read({explicit:true,through:a})).json().read).toBe(c)
    expect((await read({explicit:true,through:'999999999999999999'})).statusCode).toBe(409)
  })
  test('K01 K02 distinct results survive duplicated delivery and no device',async()=>{
    const {id,uid,get,event}=await sample()
    const {setWatch,recordWatchEvent}=await import('../session-watch/progress.js')
    await setWatch(pool,uid,id,true)
    for(const turn_id of ['T1','T2','T3','T3']){
      const payload={turn_id,turn_status:'completed'}
      const eid=await event('turn_status',payload)
      await recordWatchEvent(pool,{sessionId:id,userId:uid,eventType:'turn_status',payload,receivedAt:new Date()} as any,Number(eid))
    }
    const results=(await get('/api/session-results')).json().results
    expect(results).toHaveLength(3)
    expect(new Set(results.map((r:any)=>r.return_ref)).size).toBe(3)
    expect((await get('/api/session-returns/'+results[0].return_ref)).json().session_id).toBe(id)
    expect((await (await sample()).get('/api/session-returns/'+results[0].return_ref)).statusCode).toBe(404)
  })
  test('J03 bounded streams, concurrent tabs, hidden replay and destructive changes',async()=>{
    const {id,base,post,event}=await sample()
    const chunk={stream_id:'c',streaming:true}
    await event('agent_text',{...chunk,text:'part',event_id:'first',chunk_seq:0,byte_offset:0})
    const start=async()=> (await post(base+'/view/open',{visit:randomUUID()})).json()
    const a=await start()
    expect(a.messages).toEqual([])
    const end=await event('agent_text',{...chunk,text:'',event_id:'last',chunk_seq:1,byte_offset:4,total_bytes:4,final:true})
    const b=await start()
    expect(b.messages).toEqual([{key:'first',id:end}])
    expect((await post(base+'/read-progress',{ref:a.ref,seen:['first']})).statusCode).toBe(409)
    expect((await post(base+'/read-progress',{ref:b.ref,seen:['first']})).json().read).toBe(end)
    const update=(version:number,state='active')=>post(base+'/view/checkpoint',{ref:b.ref,version,state,synced:end})
    expect((await update(3)).statusCode).toBe(200)
    expect((await update(2,'hidden')).statusCode).toBe(409)
    expect((await start()).basis).not.toBe('away')
    expect((await update(4,'hidden')).statusCode).toBe(200)
    expect((await update(5)).statusCode).toBe(409)
    await pool.query("UPDATE sessions SET content_state='deleting' WHERE session_id=$1",[id])
    expect((await post(base+'/view/status',{ref:a.ref})).statusCode).toBe(404)
    expect((await pool.query('SELECT * FROM session_read_positions WHERE session_row=$1',[a.row])).rowCount).toBe(0)
  })
  test('K03 no return authority after archiving or feature disable',async()=>{
    const {uid,id,event,get}=await sample()
    const {recordWatchEvent}=await import('../session-watch/progress.js')
    const payload={turn_id:'T1',turn_status:'failed'}
    const source=await event('turn_status',payload)
    await recordWatchEvent(pool,{sessionId:id,userId:uid,eventType:'turn_status',payload,receivedAt:new Date()} as any,Number(source))
    const list='/api/session-results'
    const link='/api/session-returns/'+(await get(list)).json().results[0].return_ref
    expect((await get(link)).json().failure).toBe(true)
    const prev=process.env.SESSION_CONTINUITY
    try{
      process.env.SESSION_CONTINUITY='off'
      expect((await get(link)).statusCode).toBe(404)
    }finally{if(prev===undefined)delete process.env.SESSION_CONTINUITY;else process.env.SESSION_CONTINUITY=prev}
    await pool.query('UPDATE sessions SET archived_at=now() WHERE session_id=$1',[id])
    expect((await get(link)).statusCode).toBe(404)
    expect((await get(list)).json().results).toHaveLength(0)
  })
  test('P1-05 pending preview distinguishes exact and truncated counts on both snapshot and live reads',async()=>{
    const {base,id,uid,host,post,get,event}=await sample()
    const mode=process.env.ATTENTION_INBOX_V1
    process.env.ATTENTION_INBOX_V1='on'
    try {
      await pool.query("UPDATE sessions SET control_mode='managed',status='busy' WHERE session_id=$1",[id])
      await event('turn_status',{turn_id:'T1',turn_status:'running'})
      const view=(await post(base+'/view/open',{visit:'counts'})).json()
      const url=base+'/changes?ref='+view.ref
      const add=async(n:number)=>{
        const source=await event('question_request',{event_id:'e'+n,request_id:'Q'+n,turn_id:'T1'})
        await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,kind,provider,state,source_event_type,source_event_id,title)
           VALUES(gen_random_uuid(),$1,$2,$3,$4,'question','codex','open','question_request',$5,'Answer required')`,[uid,host,id,'Q'+n,source])
      }
      for(let i=0;i<32;i++)await add(i)
      const check=async(truncated:boolean)=>{
        for(const suffix of ['','&live=1']){
          const result=(await get(url+suffix)).json()
          expect(result.pending).toHaveLength(32)
          expect(result.pending_truncated).toBe(truncated)
          if(!suffix)expect(result.partial).toBe(truncated)
        }
      }
      await check(false)
      await add(32)
      await check(true)
      await pool.query("UPDATE attention_items SET state='resolved' WHERE user_id=$1 AND request_id='Q0'",[uid])
      await check(false)
    } finally {
      if(mode===undefined)delete process.env.ATTENTION_INBOX_V1
      else process.env.ATTENTION_INBOX_V1=mode
    }
  })
  test('P1-02 host rediscovery is not work, actual activity after it still is',async()=>{
    const {base,post,get,event}=await sample()
    const first=await event('agent_text',{event_id:'before',text:'before'})
    const a=(await post(base+'/view/open',{visit:'before'})).json()
    await post(base+'/view/checkpoint',{ref:a.ref,version:1,state:'hidden',synced:first})
    const frozen=await event('agent_text',{event_id:'away',text:'progress'})
    const v=(await post(base+'/view/open',{visit:'return'})).json()
    const url=base+'/changes?ref='+v.ref
    await event('session_discovered',{status:'waiting_question'})
    const meta=await event('session_meta',{title:'unchanged'})
    const check=(await post(base+'/view/status',{ref:v.ref})).json()
    expect(check).toMatchObject({through:frozen,latest:meta,basis:'away'})
    for(const suffix of ['', '&live=1'])expect((await get(url+suffix)).json().newer).toBe(false)
    await event('agent_plan',{event_id:'p2',revision:2,plan:[{step:'Retry',status:'in_progress'}]})
    for(const suffix of ['', '&live=1'])expect((await get(url+suffix)).json().newer).toBe(true)
  })
  test('P01 P03 P04 P06 P07 L01 L02: facts and current decisions do not advance together',async()=>{
    const {base,id,uid,host,post,get,event}=await sample()
    const mode=process.env.ATTENTION_INBOX_V1
    process.env.ATTENTION_INBOX_V1='on'
    try {
    const steps=(status:string)=>['API','Web'].map(step=>({step,status}))
    const anchor=await event('agent_plan',{event_id:'p0',revision:1,plan:steps('in_progress')})
    const a=(await post(base+'/view/open',{visit:'leaving'})).json()
    await post(base+'/view/checkpoint',{ref:a.ref,version:1,state:'hidden',synced:anchor})
    await event('agent_plan',{event_id:'p1',previous_event_id:'p0',revision:2,plan:steps('completed')})
    const call={call_id:'cmd',turn_id:'T1',tool:'commandExecution'}
    const meta={version:1,invocation_id:'cmd',tool_kind:'builtin',tool_name:'commandExecution'}
    await event('tool_call',{...call,event_id:'call',input:{command:'npm test'},call_meta:{...meta,revision:0}})
    const result=await event('tool_result',{...call,event_id:'failure',output:'mismatch',call_meta:{...meta,revision:1,outcome:'failure'}})
    await event('agent_file_change',{status:'completed',event_id:'edit',change_set_id:'item',path:'src/retry.ts',change_kind:'update'})
    await event('agent_text',{event_id:'root',text:'Tests passed',message_phase:'final_answer'})
    await event('agent_text',{event_id:'child',text:'do not show',message_phase:'final_answer',agent_id:'A'})
    const b=(await post(base+'/view/open',{visit:'returning'})).json()
    const url=base+'/changes?ref='+b.ref
    const res=await get(url)
    expect(res.statusCode).toBe(200)
    const delta=res.json()
    expect(delta.through).toBe(b.through)
    expect(delta.from).toBe(anchor)
    expect(delta.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:'planDone',count:2}),
      expect.objectContaining({kind:'testFailed',id:result}),
      expect.objectContaining({kind:'reply',text:'Tests passed'}),
      expect.objectContaining({kind:'edit',text:'src/retry.ts'})]))
    expect(res.body).not.toMatch(/do not show|exit_code|11 passed/)
    await event('agent_text',{event_id:'new',text:'new answer',message_phase:'final_answer'})
    const q=await event('question_request',{request_id:'Q2',turn_id:'T2'})
    await pool.query("UPDATE sessions SET control_mode='managed',status='busy' WHERE session_id=$1",[id])
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,kind,provider,state,source_event_type,source_event_id,title)
       VALUES(gen_random_uuid(),$1,$2,$3,'Q2','question','codex','open','question_request',$4,'Answer required')`,[uid,host,id,q])
    await pool.query("UPDATE attention_items SET context=$1 WHERE source_event_id=$2",[
      {questions:[{question:'Continue?',options:[{label:'private option'}]}]},q])
    expect((await get(url+'&live=1')).json().newer).toBe(true)
    const latest=(await post(base+'/view/status',{ref:b.ref})).json()
    const frozen=(await get(url)).json()
    expect(frozen.entries).toEqual(delta.entries)
    expect(frozen.pending.map((item:any)=>item.request_id)).toEqual(['Q2'])
    expect(frozen.pending[0].title).toBe('Continue?')
    expect(JSON.stringify(frozen.pending)).not.toMatch(/private option|Answer required/)
    expect(frozen.newer).toBe(true)
    const extended=(await get(url+'&through='+latest.latest)).json()
    expect(extended.returned).toBe(delta.returned)
    expect(extended.entries.find((e:any)=>e.kind==='reply')?.text).toBe('new answer')
    expect((await get(url+'&through=999999999999')).statusCode).toBe(404)
    await pool.query("UPDATE attention_items SET state='resolved' WHERE user_id=$1",[uid])
    expect((await get(url)).json().pending).toHaveLength(0)
    expect((await (await sample()).get(url)).statusCode).toBe(404)
    }finally{if(mode===undefined)delete process.env.ATTENTION_INBOX_V1;else process.env.ATTENTION_INBOX_V1=mode}
  })
  test('V62101 K03 interrupted requests cannot move to T4 or revive through a raw decision',async()=>{
    const {lookupInteraction}=await import('../attention-inbox/interaction-routing.js')
    const {id,uid,host,event}=await sample()
    await pool.query("UPDATE sessions SET control_mode='managed',status='busy' WHERE session_id=$1",[id])
    const request=(request_id:string,turn_id:string)=>event('question_request',{request_id,turn_id,event_id:'q:'+request_id})
    const lookup=(requestId:string,mode:'off'|'observe'|'on',extra={})=>lookupInteraction(pool,mode,uid,
       {sessionId:id,daemonId:host,kind:'question',requestId,...extra})
    await request('Q1','T3')
    expect((await lookup('Q1','off'))?.route).toBe('detail')
    await event('turn_status',{turn_id:'T3',turn_status:'interrupted'})
    await event('turn_status',{turn_id:'T4',turn_status:'running'})
    const late=await request('Q2','T3')
    await request('Q7','T4')
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,kind,provider,state,source_event_type,source_event_id,title)
       VALUES(gen_random_uuid(),$1,$2,$3,'Q2','question','codex','open','question_request',$4,'Old?')`,[uid,host,id,late])
    for(const mode of ['off','observe','on'] as const){
      for(const request of ['Q1','Q2']){
        expect((await lookup(request,mode))?.route).toBe('syncing')
      }
    }
    expect(await lookup('Q7','off',{turnId:'T3'})).toBeNull()
    expect(await lookup('Q7','off',{eventKey:'q:Q2'})).toBeNull()
    expect((await lookup('Q7','off',{turnId:'T4',eventKey:'q:Q7'}))?.route).toBe('detail')
    const {liveInteractionSQL}=await import('../attention-inbox/approval-lifecycle.js')
    const live=await pool.query('SELECT i.request_id FROM sessions s JOIN attention_items i USING(session_id) WHERE s.session_id=$1 AND '+liveInteractionSQL,[id])
    expect(live.rowCount).toBe(0)
  })
  test('I02 V62101 cancellation is neutral for request, source event and native key',async()=>{
    const {id,base,event,get,uid,host}=await sample()
    const src=await event('approval_request',{event_id:'a7',request_id:'A7',turn_id:'T3'})
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,kind,provider,state,source_event_type,source_event_id,title,resolution)
       VALUES(gen_random_uuid(),$1,$2,$3,'A7','approval','codex','resolved','approval_request',$4,'Old?',
       '{"reason":"user_requested","action":"cancel","source":"daemon"}')`,[uid,host,id,src])
    await event('approval_request',{event_id:'a8',request_id:'A8',turn_id:'T4'})
    for(const key of ['request_id=A7','native_event_id=a7','event_id='+src]){
      expect((await get(base+'/around?'+key)).json()).toMatchObject({target:src,state:'canceled'})
    }
    expect((await get(base+'/around?request_id=A8')).json()).not.toHaveProperty('state')
  })
  test('P02 P03: shell wrapper, ambiguous plans, unfinished streams and unrelated reads',async()=>{
    const {summarize}=await import('./summary.js')
    const ev=(id:number,type:string,payload:any)=>({id:String(id),type,at:new Date(),payload:{event_id:'e'+id,turn_id:'T3',...payload}})
    const call={call_id:'c',tool:'commandExecution'}
    const mk=(cmd:string,extra={})=>summarize([
      ev(1,'agent_plan',{plan:[{step:'api',status:'pending'},{step:'api',status:'pending'}]}),
      ev(2,'agent_plan',{plan:[{step:'api',status:'completed'},{step:'rename',status:'completed'}]}),
      ev(3,'tool_call',{...call,input:{command:cmd}}),
      ev(4,'tool_result',{...call,call_meta:{outcome:'failure'},...extra}),
      ev(5,'agent_text',{message_phase:'final_answer',streaming:true,chunk_seq:1,text:'passed'}),
      ev(6,'agent_file_change',{change_kind:'read',path:'api.ts',status:'completed'})
    ],'1',false)
    const first=mk("/bin/sh -lc 'python3 -m unittest test_refund.py'")
    expect(first.entries.map(e=>e.kind)).toEqual(['testFailed','plan'])
    expect(first.entries[0]).not.toHaveProperty('exit')
    expect(mk('npm test',{exit_code:1}).entries[0]).toMatchObject({kind:'testFailed',exit:1})
    expect(mk('npm test && deploy').entries[0]?.kind).toEqual('commandFailed')
    expect(mk('cat README',{call_meta:{}}).entries.find(e=>e.id==='4')?.kind).toBe('commandUnknown')
  })
  test('P05 an idle or concurrently active tab is not a confirmed departure',async()=>{
    const {base,post,event}=await sample()
    const high=await event('user_text',{text:'A',event_id:'1'})
    const open=async(visit:string)=>(await post(base+'/view/open',{visit})).json()
    const a=await open('first')
    expect(a.basis).toBe('recent')
    await post(base+'/view/checkpoint',{ref:a.ref,version:1,state:'active',synced:high,interacted:true})
    const b=await open('second')
    expect(b.basis).toBe('view')
    expect(b.left).toBeNull()
    await pool.query("UPDATE session_view_checkpoints SET last_interaction=NOW()-interval '10 minutes' WHERE ref=$1",[a.ref])
    const c=await open('third')
    expect(c.basis).toBe('interaction')
    expect(c.left).toBeNull()
  })
  test('J03 first nonempty UTF-8 anchor, a missing byte range never advances R',async()=>{
    const {base,event,post}=await sample()
    const chunk={turn_id:'T1',stream_id:'c',streaming:true}
    const emit=(key:string,chunk_seq:number,text:string,byte_offset:number,extra={})=>
      event('agent_text',{...chunk,event_id:key,chunk_seq,text,byte_offset,...extra})
    await emit('empty',0,'',0)
    await emit('start',1,'好',0)
    const end=await emit('end',2,'a',3,{total_bytes:4,final:true})
    await emit('g1',0,'hi',0,{stream_id:'gap'})
    await emit('g2',1,'abc',4,{stream_id:'gap',final:true,total_bytes:7})
    await event('user_text',{event_id:'late',text:'later'})
    const v=(await post(base+'/view/open',{visit:'reader-1'})).json()
    expect(v.messages).toEqual([{id:end,key:'start'}])
    const seen=(keys:string[])=>post(base+'/read-progress',{ref:v.ref,seen:keys})
    expect((await seen(['start'])).json().read).toBe(end)
    expect((await seen(['late'])).statusCode).toBe(409)
    expect((await post(base+'/view/status',{ref:v.ref})).json().read).toBe(end)
  })
  test('J03 merged calls retain the stable visible anchor without aliasing a new turn',async()=>{
    const {base,event,post}=await sample()
    const meta={call_id:'same',tool:'commandExecution',turn_id:'T1'}
    await event('tool_call',{...meta,event_id:'start'})
    const id=await event('tool_result',{...meta,event_id:'end',output:'failed'})
    const later=await event('tool_result',{...meta,event_id:'other',turn_id:'T2'})
    const v=(await post(base+'/view/open',{visit:'tools'})).json()
    expect(v.messages).toEqual([{id,key:'start'},{id:later,key:'other'}])
    expect((await post(base+'/read-progress',{ref:v.ref,seen:['start']})).json().read).toEqual(id)
  })
})

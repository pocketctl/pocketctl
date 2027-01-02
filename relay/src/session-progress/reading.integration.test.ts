import { fixtureEvents } from '../__tests__/history-fixture.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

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
integration('authorized reading windows', () => {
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
    if (pool && users.length) {
      await pool.query('UPDATE sessions SET project_id=NULL WHERE user_id=ANY($1::int[])', [users])
      await pool.query('DELETE FROM users WHERE id=ANY($1::int[])', [users])
    }
    await pool?.end()
  })


  async function sample() {
    const id=randomUUID(), host=randomUUID(), email=id+'@example.test'
    const uid=Number((await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[email])).rows[0].id)
    users.push(uid)
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'Mac')",[host,uid])
    await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,title,agent_type) VALUES($1,$2,$3,'Reading','codex')",[id,host,uid])
    const headers={authorization:'Bearer '+await signAccessToken(uid,email)}
    const base='/api/sessions/'+id
    const around=(query:string)=>app.inject({method:'GET',url:base+'/around?'+query,headers})
    const post=(op:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:base+'/'+op,headers,payload})
    const open=async(visit:string=randomUUID())=>(await post('view/open',{visit})).json()
    const poll=async(ref:string)=>(await post('view/status',{ref})).json()
    const read=(ref:string,...seen:string[])=>post('read-progress',{ref,seen})
    const check=(ref:string,synced:string,state='hidden',version=1,interacted=false)=>
      post('view/checkpoint',{ref,synced,state,version,interacted})
    const drain=async(view:any)=>{
      for(let n=0;n<5&&view.scanning;n++){
        expect(view.messages).toEqual([])
        view=await poll(view.ref)
      }
      return view
    }
    async function emit(type:string,payload:Record<string,unknown>) {
      return (await pool.query(fixtureEvents + ' VALUES($1,$2,$3) RETURNING id::text',[id,type,{...payload,type,session_id:id}])).rows[0].id as string
    }
    const plain=(key:string)=>emit('user_text',{event_id:key,text:key})
    const get=(path:string)=>app.inject({method:'GET',url:base+path,headers})
    return {open,around,read,poll,check,drain,emit,plain,id,uid,get}
  }

  test.each([['','call'],['call',''],['call','call'],['',''],['wrong','call']])('Codex split %s / %s',async(a,b)=>{
    const {plain,open,poll,read,around,emit}=await sample()
    await plain('base')
    const v=await open()
    await read(v.ref,'base')
    const body='retry limit mismatch 中文'.padEnd(523,'!')
    expect(Buffer.byteLength(body)).toBe(527)
    const meta={call_id:'call',tool:'commandExecution',turn_id:'turn',streaming:true,stream_id:'codex:1:stream:tool_result:t:u:call'}
    await emit('tool_result',{...meta,event_id:'first',output:body,chunk_seq:0,byte_offset:0,part_id:a||undefined})
    await poll(v.ref)
    await emit('tool_result',{...meta,event_id:'last',final:true,status:'failed',total_bytes:527,chunk_seq:1,byte_offset:527,part_id:b||undefined})
    await plain('end')
    const view=await poll(v.ref)
    const window=(await around('native_event_id=last')).json()
    if(a==='wrong'){
      expect(view.blocked).toBe(true)
      expect((await read(v.ref,'first')).statusCode).toBe(409)
      return
    }
    expect(window.events.filter((r:any)=>r.type==='tool_result').map((r:any)=>r.text)).toEqual([body])
    expect(view.messages[0].key).toBe('first')
    expect((await read(v.ref,'first')).statusCode).toBe(200)
    expect((await poll(v.ref)).messages[0].key).toBe('end')
  })

  test.each([false,true])('old fragment beyond compacted prefix, conflict=%s',async conflict=>{
    const {id,plain,open,poll,read,emit}=await sample()
    await plain('base')
    const v=await open()
    await read(v.ref,'base')
    const n=4105
    await pool.query(fixtureEvents + `
      select $1,'agent_text',jsonb_build_object('type','agent_text','streaming',true,'event_id','k'||i,'stream_id','s','chunk_seq',i,'byte_offset',i*3,'text','甲')
      from generate_series(0,$2::int-1) i order by i`,[id,n])
    let view=await poll(v.ref), pages=1
    while(view.scanning && pages<32){view=await poll(v.ref);pages++}
    expect(view.blocked).toBe(true)
    const result=await pool.query('select octet_length(read_scan::text) as bytes from session_view_checkpoints where ref=$1',[v.ref])
    console.log({n,pages,checkpointBytes:result.rows[0].bytes})
    await emit('agent_text',{event_id:'k0',streaming:true,stream_id:'s',chunk_seq:0,byte_offset:0,text:conflict?'乙':'甲'})
    await emit('agent_text',{event_id:'final',streaming:true,stream_id:'s',chunk_seq:n,byte_offset:n*3,text:'',final:true,total_bytes:n*3})
    await plain('following')
    view=await poll(v.ref)
    expect(view.blocked).toBe(conflict)
    expect((await read(v.ref,'k0')).statusCode).toBe(conflict?409:200)
    if(!conflict)expect((await poll(v.ref)).messages[0].key).toBe('following')
  },30000)

  test.each(['turn_id','source'])('P1-06 a foreign %s cannot close the original stream',async mismatch=>{
    const {scanRows}=await import('./reading.js')
    const meta={stream_id:'s',turn_id:'t',streaming:true,text:'甲'}
    const first={id:'1',type:'agent_text',source:'a',payload:{...meta,chunk_seq:0,byte_offset:0,event_id:'k0'}}
    const last={id:'2',type:'agent_text',source:mismatch==='source'?'b':'a',
      payload:{...meta,turn_id:mismatch==='turn_id'?'other':'t',chunk_seq:1,byte_offset:3,final:true,total_bytes:6}}
    const scan={base:'0',through:'0',calls:[],pending:[],streams:[]}
    expect(scanRows(scan,[first,last]).messages).toEqual([])
    expect(scan.streams).toHaveLength(2)
    expect(scan.pending).toHaveLength(2)
  })

  // Cross a real process boundary with no shared object/cache. Re-check the
  // test role in the child before mounting the normal authorized API.
  async function resumeInFreshProcess(uid:number,id:string,ref:string){
    const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',`
      import pg from 'pg'
      import Fastify from 'fastify'
      import {assertDurableIngressTestDatabase} from './src/__tests__/durable-ingress-test-db.ts'
      import {registerSessionOrganizationRoutes} from './src/session-organization/routes.ts'
      import {signAccessToken} from './src/auth.ts'
      const {TEST_DATABASE_URL:connectionString,PCTL_RESUME_SAMPLE}=process.env
      const {uid,id,ref}=JSON.parse(PCTL_RESUME_SAMPLE)
      const pool=new pg.Pool({connectionString})
      const app=Fastify()
      try {
        await assertDurableIngressTestDatabase(pool,connectionString)
        registerSessionOrganizationRoutes(app,{pool,broadcast:()=>{}})
        const result=await app.inject({method:'POST',url:'/api/sessions/'+id+'/view/status',
          headers:{authorization:'Bearer '+await signAccessToken(uid,id+'@example.test')},payload:{ref}})
        if(result.statusCode!==200)throw Error('resume rejected '+result.statusCode)
        console.log(JSON.stringify({pid:process.pid,view:result.json()}))
      } finally {await app.close();await pool.end()}
    `],{cwd:new URL('../../',import.meta.url),env:{...process.env,PCTL_RESUME_SAMPLE:JSON.stringify({uid,id,ref})},timeout:45_000})
    const {pid,view}=JSON.parse(stdout.trim().split('\n').at(-1)!)
    expect(pid).not.toBe(process.pid)
    expect(view).toMatchObject({session_id:id,ref,scanning:true,blocked:false})
    console.log(JSON.stringify({parent:process.pid,pid,scanning:view.scanning,read:view.read}))
  }

  test.each([
    ['agent_text','text','resume'],
    ['tool_result','output','conflict'],
    ['agent_file_change','diff','prune'],
    ['tool_result','output','valid'],
    ['agent_file_change','diff','valid'],
  ])('P1-06 irregular %s / %s, %s',async(type,field,mode)=>{
    const {id,uid,emit,plain,open,poll,read}=await sample()
    const base=await plain('base')
    const {ref}=await open()
    expect((await read(ref,'base')).json().read).toBe(base)
    const n=4105
    // Nonuniform event-ID gaps, an ordinary unread message in the middle
    // and an old retransmission that is beyond the eight retained parts.
    const common={type,session_id:id,streaming:true,stream_id:'s',turn_id:'t',[field]:'汉'}
    await pool.query(fixtureEvents+`
      SELECT $1::text,CASE WHEN j=0 THEN $3 WHEN i=777 THEN 'user_text' ELSE 'turn_status' END,
        CASE WHEN j=0 THEN $4::jsonb||jsonb_build_object('chunk_seq',i,'byte_offset',i*3,'event_id','k'||i)
          WHEN i=777 THEN jsonb_build_object('type','user_text','text','middle','event_id','middle','session_id',$1::text)
          ELSE jsonb_build_object('type','turn_status','session_id',$1::text) END
      FROM generate_series(0,$2::int-1) i
      CROSS JOIN LATERAL generate_series(0,CASE WHEN i%3=0 THEN 2 ELSE 1 END) j
      WHERE NOT(i=777 AND j=2) ORDER BY i,j`,[id,n,type,common])
    let view=await poll(ref)
    const state=async()=>(await pool.query('SELECT read_scan FROM session_view_checkpoints WHERE ref=$1',[ref])).rows[0].read_scan
    const initial=await state()
    expect(initial.streams[0].runs[0].ids.length).toBeGreaterThan(8)
    if(mode==='resume'){
      // V2 with a stale scan cursor must be rebuilt from R. It cannot
      // acknowledge from the old cursor or clear the confirmed baseline.
      const legacy={...initial,format:2,through:view.latest,streams:[{...initial.streams[0],
        runs:initial.streams[0].runs[0].ids.map((id:string,seq:number)=>({id,seq,count:1}))}]}
      await pool.query('UPDATE session_view_checkpoints SET read_scan=$2 WHERE ref=$1',[ref,legacy])
      view=await poll(ref)
      expect(view).toMatchObject({read:base,scanning:true,messages:[]})
      expect(await state()).toEqual(initial)
      await resumeInFreshProcess(uid,id,ref)
      expect(BigInt((await state()).through)).toBeGreaterThan(BigInt(initial.through))
    }
    for(let i=0;i<48&&view.scanning;i++)view=await poll(ref)
    expect(view).toMatchObject({read:base,scanning:false,blocked:true,messages:[]})
    const saved=await state()
    const old=saved.streams[0].runs[1].ids[1]
    if(mode==='prune')expect((await pool.query('DELETE FROM events WHERE id=$1 AND session_id=$2',[old,id])).rowCount).toBe(1)
    await emit(type,{...common,chunk_seq:257,byte_offset:771,event_id:'k257',[field]:mode==='conflict'?'字':'汉'})
    await emit(type,{...common,chunk_seq:n+1,byte_offset:(n+1)*3,event_id:'last',final:true,total_bytes:(n+2)*3})
    expect(await poll(ref)).toMatchObject({read:base,blocked:true,messages:[]})
    expect((await read(ref,'k0')).statusCode).toBe(409)
    const fill=await emit(type,{...common,chunk_seq:n,byte_offset:n*3,event_id:'fill'})
    const end=await plain('end')
    view=await poll(ref)
    console.log(JSON.stringify({type,mode,blocked:view.blocked,bytes:Buffer.byteLength(JSON.stringify(saved)),
      segments:saved.streams[0].runs.length,keys:view.messages.map((m:any)=>m.key)}))
    if(mode==='prune'||mode==='conflict'){
      expect(view).toMatchObject({read:base,blocked:true,messages:[]})
      expect((await read(ref,'k0')).statusCode).toBe(409)
      expect((await read(ref,'end')).statusCode).toBe(409)
      return
    }
    expect(view.messages.map((m:any)=>m.key)).toEqual(['k0','middle','end'])
    expect((await read(ref,'middle')).statusCode).toBe(409)
    if(mode==='resume'){
      expect((await read(ref,'k0')).json()).toMatchObject({read:base,messages:[{key:'middle'},{key:'end'}]})
      expect((await read(ref,'middle')).json()).toMatchObject({read:fill,messages:[{key:'end'}]})
    }else{
      expect((await read(ref,'k0','middle')).json()).toMatchObject({read:fill,messages:[{key:'end'}]})
    }
    expect((await read(ref,'end')).json()).toMatchObject({read:end,messages:[]})
  },90_000)

  test.each([false,true])('P1-06 evicted cold fragment with hot replay, missing=%s',async missing=>{
    const {id,uid,emit,plain,open,poll,read}=await sample()
    const {aliasStorage,aliasLimits,publishAliasBody}=await import('../__tests__/native-session-alias-fixture.js')
    const {installPostgresHistoryBodyReader}=await import('../session-history/postgres-reader.js')
    const storage=aliasStorage()
    installPostgresHistoryBodyReader(pool,storage,aliasLimits)
    const base=await plain('base')
    const {ref}=await open()
    expect((await read(ref,'base')).json().read).toBe(base)
    const meta={session_id:id,type:'agent_text',stream_id:'s',turn_id:'t',streaming:true,text:'甲'}
    const first={...meta,event_id:'k0',chunk_seq:0,byte_offset:0}
    const archived=await publishAliasBody(pool,storage,uid,id,'event',first)
    const n=4105
    await pool.query(fixtureEvents+` SELECT $1,'agent_text',
        $3::jsonb||jsonb_build_object('chunk_seq',i,'byte_offset',i*3)
        FROM generate_series(1,$2::int-1) i ORDER BY i`,[id,n,meta])
    let view=await poll(ref)
    for(let i=0;i<20&&view.scanning;i++)view=await poll(ref)
    expect(view).toMatchObject({read:base,blocked:true,scanning:false})
    if(missing)await storage.delete(archived.key)
    // Discard the first reader's in-memory cache.
    installPostgresHistoryBodyReader(pool,storage,aliasLimits)
    await emit('agent_text',first)
    await emit('agent_text',{...meta,event_id:'last',chunk_seq:n,byte_offset:n*3,text:'',final:true,total_bytes:n*3})
    await plain('end')
    const spy=vi.spyOn(pool,'query')
    try{
      view=await poll(ref)
      const calls=spy.mock.calls.filter(call=>String(call[0]).includes('id=ANY')&&String(call[0]).includes('event_type,logical_source_session_id,payload'))
      expect(calls).toHaveLength(1)
      console.log(JSON.stringify({missing,originalQueries:calls.length,blocked:view.blocked}))
    }finally{spy.mockRestore()}
    expect(view.blocked).toBe(missing)
    const ack=await read(ref,'k0')
    expect(ack.statusCode).toBe(missing?409:200)
    if(!missing)expect(ack.json().messages[0].key).toBe('end')
  },60_000)

  // The physical sequence is global. Two complete logical streams, each with
  // a terminal-only native key, must not block one another's read cursor.
  for (const width of [1,2]) {
    test.each([4096,4104,4105,8193])('P1-06 '+width+' session(s) of %i packets',async n=>{
      const {id,uid,plain,open,poll,read,around}=await sample()
      const other=randomUUID()
      if(width===2){
        await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,title,agent_type)
          SELECT $1,daemon_id,user_id,'Other','codex' FROM sessions WHERE user_id=$2 AND session_id=$3`,[other,uid,id])
      }
      const base=await plain('base')
      const v=await open()
      expect((await read(v.ref,'base')).json().read).toBe(base)
      await pool.query(fixtureEvents+`
        SELECT sid,'agent_text',jsonb_build_object(
          'type','agent_text','session_id',sid,'turn_id','t-'||sid,'stream_id','s-'||sid,
          'streaming',true,'chunk_seq',i,'byte_offset',i,'text','x')
          || CASE WHEN i=$2-1 THEN jsonb_build_object('final',true,'total_bytes',$2::int,
              'event_id',CASE WHEN ordinal=1 THEN 'final' ELSE 'other-final' END) ELSE '{}'::jsonb END
        FROM generate_series(0,$2::int-1) i CROSS JOIN unnest($1::text[]) WITH ORDINALITY AS s(sid,ordinal)
        ORDER BY i,ordinal`,[width===1?[id]:[id,other],n])
      const integrity=(await pool.query(`SELECT session_id=$1 AS target,count(*)::int AS n,
          (max(id)-min(id))::int AS span, count(DISTINCT payload->>'chunk_seq')::int AS chunks,
          count(*) FILTER (WHERE payload->>'final'='true')::int AS finals,
          count(*) FILTER (WHERE (payload->>'session_id'=session_id
              AND payload->>'turn_id'='t-'||session_id AND payload->>'stream_id'='s-'||session_id
              AND (payload->>'chunk_seq')::int BETWEEN 0 AND $3-1
              AND payload->>'byte_offset'=payload->>'chunk_seq' AND payload->>'text'='x'
              AND CASE WHEN (payload->>'chunk_seq')::int=$3-1 THEN
                payload->>'final'='true' AND (payload->>'total_bytes')::int=$3
                AND payload->>'event_id'=CASE WHEN session_id=$1 THEN 'final' ELSE 'other-final' END
                ELSE NOT payload?'event_id' END) IS NOT TRUE)::int AS wrong
        FROM events WHERE session_id IN ($1,$2) AND event_type='agent_text'
        GROUP BY session_id ORDER BY target DESC`,[id,other,n])).rows
      console.log(JSON.stringify({width,n,integrity}))
      expect(integrity).toEqual(Array.from({length:width},(_,i)=>({target:i===0,n,span:(n-1)*width,chunks:n,finals:1,wrong:0})))
      const end=await plain('end')
      const fixed=process.env.PCTL_REVIEW_21==='1'&&width===2&&(n===4104||n===4105)
      const limit=fixed?21:Math.ceil(n/256)+1
      const batches=[]
      let view
      let previous=BigInt(base)-BigInt(width-1)
      for(let page=1;page<=limit;page++){
        const spy=vi.spyOn(pool,'query')
        try{
          view=await poll(v.ref)
        }finally{
          const queries=spy.mock.calls.map(call=>String(call[0]))
          spy.mockRestore()
          const cp=(await pool.query(`SELECT read_scan->>'through' AS cursor,
              pg_column_size(read_scan) AS disk,octet_length(read_scan::text) AS bytes,
              jsonb_array_length(read_scan#>'{streams,0,runs}') AS runs
            FROM session_view_checkpoints WHERE ref=$1`,[v.ref])).rows[0]
          batches.push({...cp,page,rss:process.memoryUsage().rss,scan:view?.scanning,blocked:view?.blocked,
            originals:queries.filter(sql=>sql.includes('id=ANY')&&sql.includes('logical_source_session_id')).length})
          if(!fixed&&view?.scanning){
            expect(BigInt(cp.cursor)-previous).toBe(BigInt(256*width))
            previous=BigInt(cp.cursor)
          }
        }
        if(!fixed&&!view.scanning)break
      }
      const ack=await read(v.ref,'final')
      console.log(JSON.stringify({width,n,batches,keys:view.messages.map((m:any)=>m.key),
        status:ack.statusCode,next:ack.json().messages?.[0]?.key}))
      expect(ack.statusCode).toBe(200)
      expect(ack.json().messages).toEqual([{id:end,key:'end'}])
      expect(batches.every(b=>b.originals===0)).toBe(true)
      expect(Math.max(...batches.map(b=>b.bytes))).toBeLessThan(8192)
      expect(batches).toHaveLength(fixed?21:Math.ceil(n/256))
      expect(view).toMatchObject({scanning:false,blocked:false,read:base})
      expect(view.messages.map((m:any)=>m.key)).toEqual(n%256===0?['final']:['final','end'])
      // /around remains a bounded window. A partial fragment cannot be used to acknowledge a stream.
      const window=(await around('native_event_id=final')).json()
      expect(window.events.find((e:any)=>e.id===window.target)).toMatchObject({truncated:true,key:null})
    },90_000)
  }

  test.each([4096,4104,4105,8193])('bounded long stream %i',async n=>{
    const {id,plain,open,poll,read}=await sample()
    await plain('base')
    const v=await open()
    await read(v.ref,'base')
    await pool.query(fixtureEvents + `
      select $1,'agent_text',jsonb_build_object('type','agent_text','streaming',true,'event_id','k'||i,'stream_id','s','chunk_seq',i,'byte_offset',i,'text','a','final',i=$2-1,'total_bytes',$2::int)
      from generate_series(0,$2::int-1) i order by i`,[id,n])
    await plain('end')
    let view=await poll(v.ref), pages=1
    while(view.scanning && pages<64){view=await poll(v.ref);pages++}
    console.log({n,pages,blocked:view.blocked})
    expect(view.messages[0]?.key).toBe('k0')
    expect((await read(v.ref,'k0')).statusCode).toBe(200)
    expect((await poll(v.ref)).messages[0].key).toBe('end')
  },30000)

  for(const [type,field] of [['agent_text','text'],['tool_result','output'],['agent_file_change','diff']]){
    test.each([47,48,49,270,-8,-9,-10])('P1-01 '+type+' long overlap %i',async n=>{
      const {open,poll,read,plain,emit,drain,around}=await sample()
      const initial=await plain('base'),v=await open()
      expect((await read(v.ref,'base')).json().read).toBe(initial)
      const chunk=(i:number,last=false)=>emit(type,{event_id:'chunk'+i,stream_id:'s',streaming:true,
        chunk_seq:i,byte_offset:i*3,[field]:'甲',...(last?{final:true,total_bytes:(i+1)*3}:{})})
      const expected=['chunk0']
      let end:string
      if(n>0){
        await chunk(0);await chunk(2,true)
        expect((await poll(v.ref)).blocked).toBe(true)
        for(let i=0;i<n;i++){await plain('m'+i);expected.push('m'+i)}
        end=await chunk(1)
      }else{
        for(let i=0;i<-n;i++)await chunk(i)
        await chunk(0);end=await chunk(-n,true)
      }
      const window=n>0?(await around('native_event_id=chunk0')).json():null
      if(n>0)expect(window.events.filter((e:any)=>e.key==='chunk0').map((e:any)=>e.text)).toEqual(['甲甲甲'])
      let view=await drain(await open())
      while(expected.length){
        expect(view.blocked).toBe(false)
        const keys=view.messages.map((x:any)=>x.key)
        expect(keys.length).toBeGreaterThan(0)
        expect(keys.length).toBeLessThanOrEqual(48)
        expect(keys).toEqual(expected.splice(0,keys.length))
        const result=await read(view.ref,...keys)
        expect(result.statusCode).toBe(200)
        view=result.json()
        expect(view.read).toBe(expected.length?initial:end)
      }
      expect((await open()).messages).toEqual([])
    })
  }
  test.each([{text:'乙'},{byte_offset:3},{final:true,total_bytes:3}])(
    'P1-01 an evicted fragment with a conflicting proof %j remains blocked',async conflict=>{
      const {emit,open,read,plain,poll}=await sample()
      const initial=await plain('base'),view=await open()
      await read(view.ref,'base')
      const part=(i:number,override={})=>emit('agent_text',{streaming:true,stream_id:'s',text:'甲',
        chunk_seq:i,event_id:'k'+i,byte_offset:i*3,...override})
      for(let i=0;i<10;i++)await part(i)
      await part(0,conflict)
      await part(10,{final:true,total_bytes:33})
      expect(await poll(view.ref)).toMatchObject({blocked:true,read:initial,messages:[]})
      expect((await read(view.ref,'k0')).statusCode).toBe(409)
    })
  test('ordinary prompt pointer disambiguates two A7 turns across 5200 rows without granting authority',async()=>{
    const {apnsEnvelope}=await import('../push.js')
    const {id,emit,around}=await sample()
    const request=(turn_id:string)=>emit('approval_request',{request_id:'A7',turn_id,event_id:'approval-'+turn_id})
    const first=await request('T3')
    expect((await around('request_id=A7')).json().target).toBe(first)
    await pool.query(fixtureEvents + " SELECT $1,'agent_text',jsonb_build_object('text',i::text) FROM generate_series(1,5200) i",[id])
    const second=await request('T4')
    expect((await around('request_id=A7')).statusCode).toBe(404)
    for(const source_event_id of [first,second]){
      const payload:Record<string,unknown>=apnsEnvelope({title:'private',body:'private',data:{type:'approval',session_id:id,request_id:'A7',source_event_id}})
      const result=(await around('request_id=A7&event_id='+payload.source_event_id)).json()
      expect(result.target).toBe(source_event_id)
      expect(result.events.find((e:any)=>e.id===source_event_id).turn_id).toBe(source_event_id===first?'T3':'T4')
      expect((await around('request_id=X&event_id='+payload.source_event_id)).statusCode).toBe(404)
    }
  })

  test('P1-01 two overlapping streams wait for the final missing proof',async()=>{
    const {emit,open,read,plain,poll}=await sample()
    const initial=await plain('base'),view=await open()
    await read(view.ref,'base')
    const part=(name:string,i:number)=>emit('agent_text',{streaming:true,stream_id:name,text:'乙',
      chunk_seq:i,event_id:name+i,byte_offset:i*3,...(i===2?{final:true,total_bytes:9}:{})})
    await part('x',0);await part('y',0);await part('x',2);await part('y',2)
    await part('y',1)
    expect(await poll(view.ref)).toMatchObject({read:initial,blocked:true,messages:[]})
    const end=await part('x',1)
    expect((await read(view.ref,'x0')).statusCode).toBe(409) // not yet offered
    expect((await poll(view.ref)).messages.map((m:any)=>m.key)).toEqual(['x0','y0'])
    expect((await read(view.ref,'x0')).json().read).toBe(initial)
    expect((await read(view.ref,'y0')).json().read).toBe(end)
  })

  test('P04 A45 R60 S80 U150 and later 160 have independent landing points',async()=>{
    const {get,open,read,poll,check,plain,emit,around}=await sample()
    const a=await plain('message-45')
    const r=await plain('message-60')
    const unread=await plain('message-61')
    const s=await emit('agent_text',{event_id:'message-80',message_phase:'final_answer',text:'Before departure'})
    const leave=await open()
    expect((await read(leave.ref,'message-45','message-60')).json().read).toBe(r)
    await check(leave.ref,s)
    const u=await emit('agent_text',{event_id:'message-150',message_phase:'final_answer',text:'While away'})
    const back=await open()
    expect(back).toMatchObject({read:r,from:s,through:u,latest:u})
    expect(back.messages[0]).toMatchObject({id:unread,key:'message-61'})
    expect((await around('native_event_id=message-45')).json().target).toBe(a)
    const latest=await emit('agent_text',{event_id:'message-160',message_phase:'final_answer',text:'Just now'})
    const changes='/changes?ref='+back.ref
    expect(await poll(back.ref)).toMatchObject({through:u,latest,read:r})
    const frozen=(await get(changes)).json()
    expect(frozen).toMatchObject({from:s,through:u,newer:true})
    expect(frozen.entries.map((e:any)=>e.text)).toEqual(['While away'])
    const updated=(await get(changes+'&through='+latest)).json()
    expect(updated).toMatchObject({from:s,through:latest,returned:frozen.returned,left:frozen.left})
    expect(updated.entries).toContainEqual(expect.objectContaining({id:latest,text:'Just now'}))
    expect((await around('event_id='+latest)).json().target).toBe(latest)
    const after=await poll(back.ref)
    expect(after).toMatchObject({read:r,through:u,from:s,latest})
    expect(after.messages[0].id).toBe(unread)
  })

  test.each([255,256,257,850])('J02 scanning past %i status rows does not advance R',async n=>{
    const {id,open,plain,read,drain}=await sample()
    await pool.query(fixtureEvents + " SELECT $1,'turn_status','{}' FROM generate_series(1,$2)",[id,n])
    const end=await plain('first')
    const v=await drain(await open())
    expect(v.read).toBeNull()
    expect(v.messages).toEqual([{id:end,key:'first'}])
    expect((await read(v.ref,'first')).json().read).toBe(end)
  })
  test('J02 257 fragments, terminal-only key, following message and bounded original window',async()=>{
    const {id,open,plain,read,drain,around}=await sample()
    const end=(await pool.query(fixtureEvents + ` SELECT $1,'agent_text',
      jsonb_build_object('type','agent_text','stream_id','s','streaming',true,'chunk_seq',n,'text','测','byte_offset',3*n)
      || CASE WHEN n=256 THEN '{"final":true,"event_id":"done","total_bytes":771}'::jsonb ELSE '{}'::jsonb END
      FROM generate_series(0,256) n ORDER BY n RETURNING id::text`,[id])).rows.at(-1).id
    const tail=await plain('next')
    const v=await drain(await open())
    expect(v.read).toBeNull()
    expect(v.messages[0]).toEqual({id:end,key:'done'})
    expect((await read(v.ref,'next')).statusCode).toBe(409)
    const after=(await read(v.ref,'done')).json()
    expect(after.read).toBe(end)
    expect(after.messages[0]).toEqual({id:tail,key:'next'})
    const w=(await around('native_event_id=done')).json()
    expect(w.target).toBe(end)
    expect(w.events.find((e:any)=>e.id===end)).toMatchObject(w.coverage==='partial'?{truncated:true}:{key:'done',text:'测'.repeat(257)})
  })
  test.each([
    ['agent_text','text','end'],
    ['tool_result','output','end'],
    ['tool_result','output','call'],
    ['agent_file_change','diff','end']
  ])('I03 J02 %s chunks mapped to visible %s via %s',async(type,field,key)=>{
    const {open,plain,read,around,emit}=await sample()
    const call={tool:'commandExecution',call_id:'same',turn_id:'T1'}
    if(key==='call')await emit('tool_call',{...call,event_id:'call',input:{command:'echo x'}})
    const data={...(type==='tool_result'?call:{}),stream_id:'s',streaming:true}
    await emit(type,{...data,chunk_seq:0,byte_offset:0,[field]:'汉'})
    const end=await emit(type,{...data,event_id:'end',chunk_seq:1,byte_offset:3,[field]:'字',total_bytes:6,final:true})
    const tail=await plain('tail')
    const v=await open()
    expect(v.messages).toEqual([{id:end,key},{id:tail,key:'tail'}])
    const w=(await around('native_event_id='+key)).json()
    expect(w.events.find((e:any)=>e.id===end)).toMatchObject({key,text:'汉字',truncated:false,stream_id:'s'})
    expect((await read(v.ref,key)).json().read).toBe(end)
  })
  test('J02 missing chunk cannot skip, late fill resumes without counting duplicate',async()=>{
    const {open,poll,plain,read,around,emit}=await sample()
    const data={stream_id:'c',streaming:true}
    const chunk=(chunk_seq:number,text:string,extra={})=>emit('agent_text',{...data,chunk_seq,byte_offset:chunk_seq,text,...extra})
    await chunk(0,'a',{event_id:'a'})
    await chunk(2,'c',{final:true,total_bytes:3,event_id:'c'})
    const v=await open()
    expect(v.messages).toEqual([])
    expect((await read(v.ref,'a')).statusCode).toBe(409)
    const broken=(await around('native_event_id=a')).json()
    expect(broken.coverage).toBe('partial')
    await chunk(1,'b')
    await chunk(1,'b')
    const tail=await plain('d')
    const full=await poll(v.ref)
    expect(full.messages.map((m:any)=>m.key)).toEqual(['a','d'])
    expect((await read(v.ref,'a','d')).json().read).toBe(tail)
  })
  test.each([['agent_text','text'],['tool_result','output'],['agent_file_change','diff']])(
    'P1-01 %s late fill retains an intervening readable message',async(type,field)=>{
      const {open,poll,plain,read,around,emit}=await sample()
      const baseline=await plain('baseline')
      const v=await open()
      expect((await read(v.ref,'baseline')).json().read).toBe(baseline)
      const chunk=(seq:number,text:string,extra={})=>emit(type,{
        stream_id:'interleaved',streaming:true,chunk_seq:seq,byte_offset:seq*3,[field]:text,...extra})
      const origin=await chunk(0,'甲',{event_id:'origin'})
      await chunk(2,'丙',{final:true,total_bytes:9,event_id:'terminal'})
      expect((await poll(v.ref)).messages).toEqual([])
      await plain('intervening')
      expect((await poll(v.ref)).read).toBe(baseline)
      const filled=await chunk(1,'乙')
      const next=await poll(v.ref)
      expect(next.blocked).toBe(false)
      expect(next.messages.map((m:any)=>m.key)).toEqual(['origin','intervening'])
      expect((await around('event_id='+origin)).json().events).toContainEqual(
        expect.objectContaining({key:'origin',text:'甲乙丙'}))
      expect((await read(v.ref,'origin')).json()).toMatchObject({
        read:baseline,messages:[{key:'intervening'}]
      })
      expect((await read(v.ref,'intervening')).json().read).toBe(filled)
      expect((await open()).messages).toEqual([])
    })

  test('P1-02 polling cannot re-date a delayed interaction with the frozen boundary',async()=>{
    const {open,plain,poll,check}=await sample()
    const low=await plain('old'), a=await open()
    expect((await check(a.ref,low,'active',1,true)).statusCode).toBe(200)
    const high=await plain('recent'), b=await open()
    expect((await check(b.ref,high)).statusCode).toBe(200)
    expect((await poll(a.ref)).latest).toBe(high)
    expect((await check(a.ref,low,'active',2,true)).statusCode).toBe(200)
    expect((await check(a.ref,low,'hidden',3)).statusCode).toBe(200)
    const tail=await plain('after')
    expect(await open()).toMatchObject({from:high,through:tail,read:null,basis:'away'})
  })

  test('J03 delayed hidden from older tab cannot displace the newer confirmed view',async()=>{
    const {open,plain,check}=await sample()
    const low=await plain('80'), a=await open()
    expect((await check(a.ref,low,'active',1,true)).statusCode).toBe(200)
    const high=await plain('150'), b=await open()
    expect((await check(b.ref,high)).statusCode).toBe(200)
    expect((await check(a.ref,low,'hidden',2,true)).statusCode).toBe(200)
    const tail=await plain('160')
    const c=await open('stable')
    expect(c.from).toBe(high)
    expect(c.through).toBe(tail)
    expect(c.read).toBeNull()
    await plain('170')
    expect(await open('stable')).toMatchObject({from:high,through:tail,ref:c.ref})
    expect((await check(a.ref,low,'active',1)).statusCode).toBe(409)
  })
  test('J03 older tab legitimately revisited after a newer view with confirmed foreground interaction',async()=>{
    const {open,plain,check,poll}=await sample()
    const low=await plain('80'), a=await open()
    await check(a.ref,low,'active',1,true)
    const high=await plain('150'), b=await open()
    await check(b.ref,high)
    const newer=await plain('160')
    expect((await poll(a.ref)).latest).toBe(newer)
    await check(a.ref,newer,'active',2,true)
    await check(a.ref,newer,'hidden',3)
    expect(await open()).toMatchObject({from:newer,basis:'away'})
  })
  test('I03 J01 J02 remote anchor beyond 50 pages permits continuing via indexed window, without marking read',async()=>{
    const {open,poll,id,plain,around}=await sample()
    const start=await plain('anchor')
    await pool.query(fixtureEvents + " SELECT $1,'agent_text',jsonb_build_object('type','agent_text','text','body','event_id','e'||i) FROM generate_series(1,5200)i",[id])
    const v=await open()
    const w=(await around('native_event_id=anchor')).json()
    expect(w.events[0]).toMatchObject({id:start,key:'anchor',native_event_id:'anchor'})
    expect(w.events.length).toBeLessThan(50)
    expect(BigInt(w.next)).toBeGreaterThan(BigInt(w.events.at(-1).id))
    const next=(await around('event_id='+w.next)).json()
    expect(next.target).toBe(w.next)
    expect((await poll(v.ref)).read).toBeNull()
  })
  test('J03 off-line active and hidden checkpoint retries cannot move a newer delivered boundary',async()=>{
    const {open,plain,check}=await sample()
    const low=await plain('80'), a=await open()
    await check(a.ref,low,'active',1,true)
    const high=await plain('150'), b=await open()
    await check(b.ref,high)
    await check(a.ref,low,'active',2,true)
    await check(a.ref,low,'hidden',3,true)
    expect(await open()).toMatchObject({from:high})
  })
  test('J03 a stale departure with no recent authorization cannot invent a duration',async()=>{
    const {open,plain,check}=await sample()
    const low=await plain('80'), a=await open()
    await check(a.ref,low,'active',1,true)
    await pool.query("UPDATE session_view_checkpoints SET last_interaction=NOW()-interval '10 minutes', returned_at=NOW()-interval '10 minutes' WHERE ref=$1",[a.ref])
    await check(a.ref,low,'hidden',2,true)
    expect(await open()).toMatchObject({from:low,basis:'interaction',left:null})
  })
  test('J02 pruning a scanned stream before its terminal arrives does not permit a false acknowledgement',async()=>{
    const {open,poll,read,emit}=await sample()
    const data={stream_id:'s',streaming:true}
    const first=await emit('agent_text',{...data,text:'a',event_id:'frag',byte_offset:0,chunk_seq:0})
    const v=await open()
    await pool.query('DELETE FROM events WHERE id=$1',[first])
    await emit('agent_text',{...data,text:'b',event_id:'last',byte_offset:1,chunk_seq:1,total_bytes:2,final:true})
    expect((await poll(v.ref)).messages).toEqual([])
    expect((await read(v.ref,'frag')).statusCode).toBe(409)
  })
  test('J02 tool key survives prior reads and a call outside the /around visible context',async()=>{
    const {open,read,emit,plain,around}=await sample()
    const tool={turn_id:'T1',call_id:'c',tool:'commandExecution'}
    await emit('tool_call',{...tool,event_id:'call'})
    await plain('start')
    for(let i=0;i<13;i++)await emit('turn_status',{turn_id:'T1'})
    const end=await emit('tool_result',{...tool,event_id:'result',output:'result text'})
    const v=await open()
    expect(v.messages.at(-1)).toEqual({id:end,key:'call'})
    expect((await read(v.ref,'start')).json().messages[0]).toEqual({id:end,key:'call'})
    const w=(await around('event_id='+end)).json()
    expect(w.events.find((e:any)=>e.id===end)).toMatchObject({key:'call',truncated:false})
  })
  test.each([false,true])('J02 real cold archive with hot terminal, missing object=%s',async missing=>{
    const {id,uid,open,emit,read,around}=await sample()
    const {aliasStorage,aliasLimits,publishAliasBody}=await import('../__tests__/native-session-alias-fixture.js')
    const {installPostgresHistoryBodyReader}=await import('../session-history/postgres-reader.js')
    const storage=aliasStorage()
    installPostgresHistoryBodyReader(pool,storage,aliasLimits)
    const data={stream_id:'s',streaming:true}
    const first=await publishAliasBody(pool,storage,uid,id,'event',{...data,type:'agent_text',chunk_seq:0,byte_offset:0,text:'甲'})
    if(missing)await storage.delete(first.key)
    const end=await emit('agent_text',{...data,event_id:'end',chunk_seq:1,byte_offset:3,text:'乙',total_bytes:6,final:true})
    const v=await open()
    if(missing){
      expect(v.messages).toEqual([])
      expect((await read(v.ref,'end')).statusCode).toBe(409)
    }else{
      expect(v.messages).toEqual([{id:end,key:'end'}])
      const w=(await around('native_event_id=end')).json()
      expect(w.events.find((e:any)=>e.id===end)).toMatchObject({key:'end',text:'甲乙',truncated:false})
      expect((await read(v.ref,'end')).json().read).toBe(end)
    }
  })
})

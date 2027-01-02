import { test,expect } from 'vitest'
import { randomUUID,createHash } from 'node:crypto'
import pg from 'pg'
import { initDB,upsertSession } from '../db.js'
import { assertDurableIngressTestDatabase } from '../__tests__/durable-ingress-test-db.js'
import { ReviewNotes,reviewNoteSchema } from './review-notes.js'
import { reviewAuthorization,reviewEventPorts,type ReadCodexFinal } from './review-events.js'

const url=process.env.TEST_DATABASE_URL
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')('managed Codex review with a simulated E lease and native projections',async()=>{
  const pool=new pg.Pool({connectionString:url})
  try {
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    await pool.query(reviewNoteSchema)
    await pool.query(`CREATE TABLE IF NOT EXISTS session_handoffs(seq bigserial PRIMARY KEY,user_id int NOT NULL,
      source_row text NOT NULL,request_id text NOT NULL,record jsonb NOT NULL,UNIQUE(user_id,request_id))`)
    const host=randomUUID()
    const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[host+'@example.test'])).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id) VALUES($1,$2,'local',$1)",[host,user])
    async function session() {
      const sid=randomUUID()
      await upsertSession(pool,sid,host,'codex','/fixture','idle','local','daemon',undefined,user,undefined,'managed')
      return {row:(await pool.query('SELECT id::text FROM sessions WHERE session_id=$1',[sid])).rows[0].id,
        session_id:sid,daemon_id:host,revision:randomUUID()}
    }
    const source=await session(), target=await session()
    async function event(sid:string,type:string,p:object) {
      return (await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload,logical_source_session_id)
        VALUES($1,$2,$3,$4,$1) RETURNING id::text`,[sid,user,type,p])).rows[0].id
    }
    const original=await event(source.session_id,'user_text',{text:'edited PRIVATE',turn_id:'T0'})
    const lease={grant:'v1',version:'boot1',primary:'one',reviewer:'two',readOnly:true}
    let valid=true
    function open() {
      return new ReviewNotes(pool,{...reviewEventPorts(pool),authorize:reviewAuthorization(async()=>valid?lease:null)})
    }
    const sha=(text:string)=>createHash('sha256').update(text)
    async function scenario() {
      const request=randomUUID(), native=randomUUID()
      const turn='turn:v1:codex:'+sha([target.session_id,'','native',native].join('|')).digest('base64url')
      const short=(s:string)=>sha(s).digest('hex').slice(0,16)
      const part=short([target.session_id,native,'answer','agent_text'].join('\x00'))
      const hash=short('check coverage')
      const r={source,target,daemon_id:host,request_id:request,operation:'deliver',mode:'review',phase:'accepted',
        evidence:'native_ack',runtime:target.revision,received_turn_id:turn,
        confirmed_at:new Date().toISOString(),preview_sha256:sha('edited').digest('hex'),
        refs:[{section:'goal',origin:'event',event_id:original,turn_id:'T0'}]}
      async function save(patch:object={},key:string=request) {
        await pool.query(`INSERT INTO session_handoffs(user_id,source_row,request_id,record) VALUES($1,$2,$3,$4)
          ON CONFLICT(user_id,request_id) DO UPDATE SET record=excluded.record`,[user,source.row,key,{...r,...patch}])
      }
      await save()
      const common={session_id:target.session_id,turn_id:turn,source_turn_id:native}
      const emit=(type:string,p:object)=>event(target.session_id,type,{...common,...p})
      const echo=(patch:object={})=>emit('user_text',{event_id:'native-input:'+request,msg_id:request,request_id:request,text:'edited',...patch})
      const status=(state='completed')=>emit('turn_status',{turn_status:state,event_id:'turn:'+sha(turn).digest('base64url').slice(0,16)+':status:'+state})
      const final=(patch:object={})=>emit('agent_text',{event_id:'codex:1:part:'+part+':final:'+hash,part_id:'answer',content_hash:hash,revision:1,
        text:'check coverage',final:true,streaming:true,message_phase:'final_answer',...patch})
      const lookup=(id?:string)=>open().lookup(user,request,source.row,id)
      return {r,save,request,emit,echo,status,final,lookup,native}
    }
    const a=await scenario()
    for (const patch of [{operation:'create',phase:'created'},{operation:'create'},{phase:'result_unknown'},
      {refs:[{origin:'manual',material_id:'manual'}]},{refs:[{...a.r.refs[0],event_id:'999999999'}]},
      {target:source},{target:{...target,row:source.row}},{target:{...target,daemon_id:randomUUID()}},
      {target:{...target,session_id:randomUUID()}},{create_request_id:randomUUID()}]) {
      await a.save(patch)
      await expect(a.lookup()).rejects.toThrow()
    }
    await a.save()
    await expect(open().lookup(user+1,a.request,source.row)).rejects.toThrow()
    await expect(open().lookup(user,a.request,target.row)).rejects.toThrow()
    expect((await a.lookup()).state).toBe('result_unknown')
    await a.echo()
    await a.status('running')
    expect((await a.lookup()).state).toBe('waiting')
    await a.final({turn_id:'another'})
    await a.status()
    expect((await a.lookup()).state).toBe('result_unknown')
    const id=await a.final()
    await expect(a.lookup(id)).rejects.toThrow('stale')
    let probes=0
    const revoked=new ReviewNotes(pool,{...reviewEventPorts(pool),authorize:reviewAuthorization(async()=>
      ++probes===1 ? lease : null)})
    await expect(revoked.lookup(user,a.request,source.row)).rejects.toThrow('denied')
    expect((await pool.query('SELECT 1 FROM pilot_review_notes WHERE user_id=$1 AND event_id IS NOT NULL',[user])).rowCount).toBe(0)
    const first=await a.lookup()
    expect(first.state).toBe('human_review')
    expect(first.note?.native_event_id).toContain('codex:')
    expect(JSON.stringify(first)).not.toContain('PRIVATE')
    const count=async()=>Number((await pool.query('SELECT count(*) FROM events WHERE user_id=$1',[user])).rows[0].count)
    const before=await count()
    await expect(a.lookup(original)).rejects.toThrow('stale')
    const confirmed=await Promise.all([a.lookup(id),a.lookup(id),a.lookup()])
    expect(confirmed.filter(c=>c.state==='confirmed').length).toBeGreaterThanOrEqual(2)
    expect((await a.lookup()).state).toBe('confirmed')
    expect(await count()).toBe(before)
    const notes=await pool.query('SELECT * FROM pilot_review_notes WHERE user_id=$1',[user])
    expect(notes.rowCount).toBe(1)
    expect(JSON.stringify(notes.rows)).not.toContain('check coverage')
    valid=false
    await expect(a.lookup()).rejects.toThrow()
    valid=true
    for (const change of [{reviewer:'one'},{readOnly:false},{version:'boot2'},{grant:'v2'}]) {
      const prev={...lease}
      Object.assign(lease,change)
      await expect(a.lookup()).rejects.toThrow()
      Object.assign(lease,prev)
    }
    await pool.query("UPDATE events SET payload=payload||$1::jsonb WHERE id=$2",[{revision:2},id])
    await expect(a.lookup(id)).rejects.toThrow('reconcile')
    for (const patch of [{text:'edited PRIVATE'},{request_id:'different'},{turn_id:'other'},{event_id:'untrusted'},{secret:true},{actor_scope:'subagent'}]) {
      const b=await scenario()
      await b.echo(patch)
      await expect(b.lookup()).rejects.toThrow('unconfirmed')
    }
    for (const patch of [{source_turn_id:'late'},{is_subagent:true},{agent_id:'one'},{approval_id:'danger'},{event_id:'fake'},{part_id:'other'},{text:'replaced'},
        {request_id:'other'},{secret:true},{high_impact:true}]) {
      const b=await scenario()
      await b.echo();await b.status();await b.final(patch)
      expect((await b.lookup()).state).toBe('stopped')
    }
    const hidden=await scenario()
    await pool.query("UPDATE events SET payload=payload||$1::jsonb WHERE id=$2",[{secret:true},original])
    await expect(hidden.lookup()).rejects.toThrow('material')
    await pool.query("UPDATE events SET payload=payload-'secret' WHERE id=$1",[original])
    const b=await scenario()
    await b.echo();await b.status('interrupted')
    expect((await b.lookup()).state).toBe('stopped')
    const c=await scenario(), key=randomUUID()
    await c.save({operation:'create',phase:'created',request_id:key,refs:[]},key)
    await c.save({create_request_id:key})
    await c.echo();await c.final();await c.status()
    expect((await c.lookup()).state).toBe('human_review')
    await c.emit('permission_request',{})
    await expect(c.lookup()).rejects.toThrow('reconcile')
    // Simulated shared reader. D must not infer the text from a fragment, or
    // fall back to a payload when E cannot verify the final.
    const late=await scenario()
    const text='复核\n结果 ✅'
    const short=(s:string)=>sha(s).digest('hex').slice(0,16)
    const part=short([target.session_id,late.native,'answer','agent_text'].join('\x00'))
    const idFinal=await late.final({text:undefined,content_hash:short(text),revision:4,
      event_id:'codex:1:part:'+part+':final:'+short(text),replace:true,chunk_seq:3})
    let ready=false
    const reader:ReadCodexFinal=async(_,i)=>{
      expect(i).toMatchObject({user,host,row:target.row,session:target.session_id,event:idFinal,
        turn:late.r.received_turn_id,native:late.native})
      expect(await i.authorize()).toBe(true)
      return ready?text:null
    }
    const reopen=(request:string,read:ReadCodexFinal,id?:string)=>
      new ReviewNotes(pool,{...reviewEventPorts(pool,read),authorize:reviewAuthorization(async()=>valid?lease:null)})
        .lookup(user,request,source.row,id)
    expect((await reopen(late.request,reader)).state).toBe('result_unknown')
    await late.echo()
    await late.status('running')
    expect((await reopen(late.request,reader)).state).toBe('waiting')
    await late.status()
    expect((await late.lookup()).state).toBe('result_unknown')
    expect((await reopen(late.request,reader)).state).toBe('result_unknown')
    await expect(reopen(late.request,reader,idFinal)).rejects.toThrow('stale')
    ready=true
    const result=await reopen(late.request,reader)
    expect(result.note).toMatchObject({text,event_id:idFinal})
    const ack=()=>reopen(late.request,reader,idFinal)
    const repeated=await Promise.all([ack(),ack()])
    expect(repeated.every(x=>x.state==='confirmed' && x.note?.version===result.note?.version)).toBe(true)
    ready=false
    await expect(ack()).rejects.toThrow('reconcile')
    ready=true
    await pool.query('DELETE FROM events WHERE id=$1',[idFinal])
    await expect(ack()).rejects.toThrow('reconcile')

    const intact=await scenario()
    await intact.echo();await intact.status();await intact.final()
    expect((await reopen(intact.request,async()=>null)).note).toBeUndefined()
    await expect(reopen(intact.request,async()=>{throw Error('unavailable')})).rejects.toThrow('unavailable')
    expect((await intact.lookup()).state).toBe('human_review')
    const conflict=await scenario()
    await conflict.echo();await conflict.status();await conflict.final()
    const extra=await conflict.final({revision:2})
    expect((await conflict.lookup()).state).toBe('stopped')
    await pool.query('DELETE FROM events WHERE id=$1',[extra])
    expect((await conflict.lookup()).state).toBe('stopped')
    const commentary=await scenario()
    await commentary.echo();await commentary.status();await commentary.final({message_phase:'commentary'})
    expect((await commentary.lookup()).state).toBe('result_unknown')
    for (const change of [{type:'tool_result'},{redacted:true},{actor_scope:'subagent'}]) {
      const suspect=await scenario()
      await suspect.echo();await suspect.status();await suspect.final(change)
      expect((await suspect.lookup()).state).toBe('stopped')
    }
    // The reader is E's trusted port, not a client-supplied proof.
    const full='完成成果\nPRIVATE'
    const native='origin-turn'
    const turn='turn:v1:codex:'+sha([source.session_id,'','native',native].join('|')).digest('base64url')
    const hash=sha(full).digest('hex')
    const sourceKey='codex:1:part:'+sha([source.session_id,native,'src','agent_text'].join('\x00')).digest('hex').slice(0,16)+':final:'+hash.slice(0,16)
    const payload={session_id:source.session_id,event_id:sourceKey,turn_id:turn,source_turn_id:native,final:true,
      part_id:'src',revision:3,streaming:true,replace:true,content_hash:hash.slice(0,16),message_phase:'final_answer'}
    const sourceId=await event(source.session_id,'agent_text',{...payload,text:full})
    const ref={origin:'event',section:'done',event_id:sourceId,turn_id:turn,source_turn_id:native,
      native_event_id:sourceKey,revision:3,final_sha256:hash}
    let current:string|null=full
    const read:ReadCodexFinal=async(db,input)=>{
      if (!await input.authorize()) throw Error('denied')
      if (input.session===source.session_id) {
        expect(input).toMatchObject({event:sourceId,user,host,row:source.row,turn,native})
        return current
      }
      return (await (db as pg.PoolClient).query("SELECT payload->>'text' AS value FROM events WHERE id=$1",[input.event])).rows[0].value
    }
    const verified=(s:Awaited<ReturnType<typeof scenario>>,id?:string)=>
      new ReviewNotes(pool,{...reviewEventPorts(pool,read),authorize:reviewAuthorization(async()=>lease)})
        .lookup(user,s.request,source.row,id)
    const only=await scenario()
    await only.save({refs:[ref]})
    await only.echo();await only.status()
    const answer=await only.final()
    await expect(only.lookup()).rejects.toThrow('material')
    const shown=await verified(only)
    expect(shown.state).toBe('human_review')
    expect(JSON.stringify(shown)).not.toContain('PRIVATE')
    const mixed=await scenario()
    await mixed.save({refs:[...mixed.r.refs,ref]})
    await mixed.echo();await mixed.status();await mixed.final()
    await pool.query('UPDATE events SET payload=$1 WHERE id=$2',[payload,sourceId])
    expect((await verified(mixed)).state).toBe('human_review')
    for (const value of [null,'swapped']) {
      current=value
      await expect(verified(only,answer)).rejects.toThrow('material')
    }
    current=full
    for (const patch of [{revision:4},{final:false},{turn_id:'x'},{source_turn_id:'x'},{session_id:'x'},
        {event_id:'x'},{secret:true},{agent_id:'sub'},{message_phase:'commentary'}]) {
      await pool.query('UPDATE events SET payload=$1 WHERE id=$2',[{...payload,...patch},sourceId])
      await expect(verified(only,answer)).rejects.toThrow('material')
    }
    await pool.query('UPDATE events SET payload=$1 WHERE id=$2',[payload,sourceId])
    expect((await verified(only,answer)).state).toBe('confirmed')
    await pool.query('DELETE FROM events WHERE id=$1',[sourceId])
    await expect(verified(only,answer)).rejects.toThrow('material')
    // Hold a simulated host sample after real personal() and native event reads.
    // Separate clients make the blocker observable even with a saturated review pool.
    const single=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:350})
    const writer=await pool.connect()
    try {
      await writer.query("SET statement_timeout='250ms'")
      const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await pool.query("UPDATE daemons SET status='online' WHERE daemon_id=$1",[host])
      const heartbeat=()=>writer.query("UPDATE daemons SET last_heartbeat=now() WHERE daemon_id=$1 AND registration_id=$1 AND status='online'",[host])
        .then(r=>r.rowCount,e=>e.code)
      expect(await heartbeat()).toBe(1)
      const slow=await scenario()
      await slow.echo()
      const opinion=await slow.final()
      await slow.status()
      const other=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[randomUUID()+'@example.test'])).rows[0].id
      const secondHost=randomUUID()
      await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id,status) VALUES($1,$2,'local',$1,'online')",[secondHost,other])
      const measurements=[]
      for (const phase of ['view','first','repeat']) {
        const barrier=()=>{
          let resolve!:()=>void
          const promise=new Promise<void>(done=>{resolve=done})
          return {resolve,promise}
        }
        const gate=barrier(), entered=barrier()
        const ports={...reviewEventPorts(single),authorize:reviewAuthorization(async()=>lease),
          workspace:async()=>{entered.resolve();await gate.promise;return null},
          finalize:async()=>true}
        const service=new ReviewNotes(single,ports)
        const lookup=()=>service.lookup(user,slow.request,source.row,phase==='view'?undefined:opinion)
        const reading=lookup()
        await Promise.race([entered.promise,reading.then(()=>{throw Error('missing sample')})])
        const start=Date.now()
        const beat=heartbeat()
        const poll=single.query('SELECT 1').then(()=>Date.now()-start,()=>-1)
        const waiting=single.waitingCount
        const observation=await pool.query(`SELECT w.pid,w.wait_event_type,w.wait_event,b.pid blocker,
          round(extract(epoch FROM clock_timestamp()-b.xact_start)*1000) AS transaction_ms
          FROM pg_stat_activity w LEFT JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(w.pid))
          WHERE w.pid=$1`,[pid])
        const updated=await beat
        const duration=Date.now()-start
        const poll_ms=await poll
        const parallel=await writer.query("UPDATE daemons SET last_heartbeat=now() WHERE daemon_id=$1 AND user_id=$2",[secondHost,other])
        const unrelated=await writer.query('SELECT pg_try_advisory_xact_lock(71426,$1) AS free',[other])
        const cross=await service.lookup(other,slow.request,source.row).then(()=>false,()=>true)
        const row={phase,updated,duration,poll_ms,waiting,otherHeartbeat:parallel.rowCount,
          otherFree:unrelated.rows[0].free,cross,...observation.rows[0]}
        console.log('review-heartbeat',JSON.stringify(row))
        measurements.push(row)
        gate.resolve()
        expect((await reading).state).toBe(phase==='view'?'human_review':'confirmed')
      }
      const change=await scenario()
      await change.echo()
      const key=await change.final()
      await change.status()
      const approved={...reviewEventPorts(single),authorize:reviewAuthorization(async()=>lease),finalize:async()=>true}
      for (const stage of ['read','confirm','replay']) {
        const id=stage==='read'?undefined:key
        const fetch=()=>pool.query('SELECT xmin::text,state FROM pilot_review_notes WHERE user_id=$1 AND request_id=$2',[user,change.request])
        const prior=await fetch()
        const denied=new ReviewNotes(single,{...approved,finalize:async db=>{
          await db.query('SELECT 1')
          return false
        }})
        await expect(denied.lookup(user,change.request,source.row,id)).rejects.toThrow('denied')
        const drift=new ReviewNotes(single,{...approved,workspace:async()=>{
          await pool.query('UPDATE events SET payload=payload WHERE id=$1',[key])
          return null
        }})
        await expect(drift.lookup(user,change.request,source.row,id)).rejects.toThrow('changed')
        expect((await fetch()).rows).toEqual(prior.rows)
        const tabs=await Promise.all([1,2].map(()=>new ReviewNotes(single,approved).lookup(user,change.request,source.row,id)))
        expect(tabs.map(t=>t.state)).toEqual(Array(2).fill(id?'confirmed':'human_review'))
        const after=await fetch()
        expect(after.rowCount).toBe(1)
        if (stage==='replay') expect(after.rows).toEqual(prior.rows)
      }
      expect(measurements.every(r=>r.otherHeartbeat===1 && r.otherFree && r.cross && r.updated===1 && !r.blocker && r.poll_ms>=0)).toBe(true)
    } finally {
      writer.release(true)
      await single.end()
    }
  } finally {await pool.end()}
},60000)

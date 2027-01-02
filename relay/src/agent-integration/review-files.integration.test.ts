import {createHash,randomUUID} from 'node:crypto'
import pg from 'pg'
import {expect,test} from 'vitest'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {initDB,upsertSession} from '../db.js'
import {readCodexFinal} from '../pilot/codex-final.js'
import type {Observation} from '../pilot/host.js'
import {remoteObservationKey,type RemoteBinding} from './remote-review.js'
import {remoteReviewLookup,type RemoteReviewAccess,reviewAuthorization,reviewEventPorts} from './review-events.js'
import {fileVersion,type FileRead,type FileSnapshot} from './review-files.js'
import {ReviewNotes,reviewNoteSchema,type ReviewPorts} from './review-notes.js'

const url=process.env.TEST_DATABASE_URL
const hash=(text:string)=>createHash('sha256').update(text)
const sha=(text:string)=>hash(text).digest('hex')
const short=(text:string)=>sha(text).slice(0,16)

function snapshot(text:string):FileSnapshot {
  const body={directory:sha('checkout'),head:'a'.repeat(40),
    files:[{op:'add' as const,path:'src/new.ts',bytes:Buffer.byteLength(text),sha256:sha(text)}]}
  return {...body,version:fileVersion(body)}
}

// Synthetic journal + event fixtures. Exercise the real DB reader/locks, not
// an enterprise delivery, model or host. No notes are inserted by the fixture.
test.skipIf(!url || process.env.RUN_POSTGRES_INTEGRATION!=='1')(
  'native receipt, file drift, restart, independent repair request and concurrent acknowledgement',async()=>{
    const pool=new pg.Pool({connectionString:url})
    const single=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:500})
    let onLock:(()=>void)|undefined
    let sql=0,locks=0,started=0,txMs=0
    single.on('connect',client=>{
      const query=client.query.bind(client) as (...args:any[])=>any
      client.query=((...args:any[])=>{
        const statement=String(args[0])
        sql++
        if(statement.includes('pg_advisory_xact_lock'))onLock?.()
        if(/FOR SHARE|FOR UPDATE|pg_advisory_xact_lock/.test(statement))locks++
        if(statement==='BEGIN')started=performance.now()
        if(statement==='COMMIT'||statement==='ROLLBACK')txMs=performance.now()-started
        return query(...args)
      }) as typeof client.query
    })
    try {
      await assertDurableIngressTestDatabase(pool,url!)
      await initDB(pool)
      await pool.query(reviewNoteSchema)
      await pool.query(`CREATE TABLE IF NOT EXISTS session_handoffs(seq bigserial PRIMARY KEY,user_id int NOT NULL,
        source_row text NOT NULL,request_id text NOT NULL,record jsonb NOT NULL,UNIQUE(user_id,request_id))`)
      const host=randomUUID()
      const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
        [host+'@example.test'])).rows[0].id
      await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id,status) VALUES($1,$2,'local','one','online')",[host,user])
      async function endpoint(daemon=host) {
        const session_id=randomUUID()
        await upsertSession(pool,session_id,daemon,'codex','/fixture','idle','local','daemon',undefined,user,undefined,'managed')
        const row=(await pool.query('SELECT id::text FROM sessions WHERE session_id=$1',[session_id])).rows[0].id
        return {daemon_id:daemon,session_id,row,revision:randomUUID()}
      }
      const source=await endpoint(),localTarget=await endpoint()
      async function event(session:string,type:string,payload:object) {
        return (await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload,logical_source_session_id)
          VALUES($1,$2,$3,$4,$1) RETURNING id::text`,[session,user,type,payload])).rows[0].id
      }
      const grant={primary:'main',reviewer:'review',version:'review',readOnly:true,grant:'g'}
      async function delivery(content:string,answer:string,alter=false,target=localTarget,done=false) {
        const request=randomUUID(),native=randomUUID(),preview='src/new.ts\n'+content
        const session=target.session_id
        const turn='turn:v1:codex:'+hash([session,'','native',native].join('|')).digest('base64url')
        const ref=await event(source.session_id,'user_text',{text:'PRIVATE omitted',turn_id:'goal'})
        const refs:Record<string,unknown>[]=[{origin:'event',event_id:ref,section:'goal',turn_id:'goal'}]
        if(done){
          const turn_id='turn:v1:codex:'+hash([source.session_id,'','native',native].join('|')).digest('base64url')
          const text='PRIVATE edited out',part=short([source.session_id,native,'answer','agent_text'].join('\x00'))
          const native_event_id='codex:1:part:'+part+':final:'+short(text)
          const event_id=await event(source.session_id,'agent_text',{turn_id,source_turn_id:native,event_id:native_event_id,
            part_id:'answer',content_hash:short(text),revision:1,text,final:true,message_phase:'final_answer'})
          await event(source.session_id,'turn_status',{turn_id,source_turn_id:native,turn_status:'completed',
            event_id:'turn:'+hash(turn_id).digest('base64url').slice(0,16)+':status:completed'})
          refs.splice(0,1,{origin:'event',event_id,section:'done',turn_id,source_turn_id:native,
            native_event_id,revision:1,final_sha256:sha(text)})
        }
        const record={source,target,request_id:request,mode:'review',operation:'deliver',phase:'accepted',
          daemon_id:target.daemon_id,runtime:target.revision,preview_sha256:sha(preview),confirmed_at:new Date().toISOString(),
          evidence:'native_ack',received_turn_id:turn,refs}
        await pool.query('INSERT INTO session_handoffs(user_id,source_row,request_id,record) VALUES($1,$2,$3,$4)',
          [user,source.row,request,record])
        const common={session_id:session,turn_id:turn,source_turn_id:native}
        await event(session,'user_text',{...common,event_id:'native-input:'+request,msg_id:request,
          request_id:request,text:alter?preview+'!':preview})
        const part=short([session,native,'answer','agent_text'].join('\x00'))
        const id=await event(session,'agent_text',{...common,event_id:'codex:1:part:'+part+':final:'+short(answer),
          part_id:'answer',content_hash:short(answer),revision:1,text:answer,final:true,message_phase:'final_answer'})
        await event(session,'turn_status',{...common,turn_status:'completed',
          event_id:'turn:'+hash(turn).digest('base64url').slice(0,16)+':status:completed'})
        const data:FileRead={pin:{source,target,userId:user,primary:grant.primary,reviewer:grant.reviewer,
          grant:grant.grant,request_id:request,preview_sha256:sha(preview),original:snapshot(content)},
          current:snapshot(content),received_sha256:sha(preview)}
        const ports:ReviewPorts={...reviewEventPorts(single),authorize:reviewAuthorization(async()=>grant),
          files:async(db,actor,r)=>{
            expect(actor).toBe(user)
            expect(r.request_id).toBe(request)
            expect(db).not.toHaveProperty('release')
            // This independent poll can run only if no client is checked out.
            await single.query('SELECT 1')
            return data
          },finalize:async db=>(await db.query('SELECT 1')).rowCount===1}
        const read=(confirm?:string,changes:Partial<ReviewPorts>={})=>
          new ReviewNotes(single,{...ports,...changes}).lookup(user,request,source.row,confirm)
        const stored=async()=> (await pool.query(`SELECT xmin::text,state,event_id,confirmed_at
          FROM pilot_review_notes WHERE user_id=$1 AND request_id=$2`,[user,request])).rows
        return {id,request,data,read,stored}
      }
      const wrong=await delivery('bad','irrelevant',true)
      await expect(wrong.read()).rejects.toThrow('unconfirmed')
      expect(await wrong.stored()).toHaveLength(0)
      const a=await delivery('v1','Missing argument')
      await expect(a.read(undefined,{files:async()=>({...a.data,received_sha256:sha('wrong')})})).rejects.toThrow('changed')
      let n=0
      await expect(a.read(undefined,{files:async()=>++n===1?a.data:{...a.data,current:snapshot('v2')}})).rejects.toThrow('changed')
      await expect(a.read(undefined,{finalize:async()=>false})).rejects.toThrow('denied')
      expect(await a.stored()).toHaveLength(0)
      const missing={files:async()=>({...a.data,received_sha256:null})}
      expect((await a.read(undefined,missing)).note?.files?.status).toBe('unknown')
      await expect(a.read(a.id,missing)).rejects.toThrow('unconfirmed')
      await expect(a.read(a.id,{finalize:async()=>false})).rejects.toThrow('denied')
      expect((await a.stored())[0].confirmed_at).toBeNull()
      const first=await a.read()
      expect(first.note?.files?.status).toBe('current')
      expect(JSON.stringify(first)).not.toMatch(/PRIVATE|src\/new.ts\\n|preview_sha256/)
      const tabs=await Promise.all([a.read(a.id),a.read(a.id)])
      expect(tabs.map(x=>x.state)).toEqual(['confirmed','confirmed'])
      const prior=await a.stored()
      expect(prior).toHaveLength(1)
      a.data.current=snapshot('v2')
      const historical=await a.read(a.id)
      expect(historical.note?.files).toMatchObject({status:'stale',reason:'content'})
      expect(historical.note?.version).toBe(first.note?.version)
      await expect(a.read(a.id,{files:async()=>null})).rejects.toThrow('changed')
      await expect(a.read(a.id,{finalize:async()=>false})).rejects.toThrow('denied')
      const b=await delivery('v2','Check the new version')
      expect((await b.read()).note?.files?.status).toBe('current')
      await expect(b.read(a.id)).rejects.toThrow('stale')
      expect((await b.read(b.id)).state).toBe('confirmed')
      expect((await a.read()).note?.files?.status).toBe('stale')
      expect(await a.stored()).toEqual(prior)
      const legacy=await delivery('legacy','Material only')
      expect((await legacy.read(undefined,{files:async()=>null})).note?.workspace?.basis).toBe('material_only')
      await expect(legacy.read()).rejects.toThrow('changed')
      const messages=await pool.query("SELECT count(*)::int n FROM events WHERE user_id=$1 AND event_type='user_text'",[user])
      expect(messages.rows[0].n).toBe(8)

      // Independent synthetic registrations and server-side transport. Real
      // journal/echo/stream reads, one-connection pool and note transaction.
      const second=randomUUID()
      await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id,status) VALUES($1,$2,'remote','two','online')",[second,user])
      const remote=await endpoint(second)
      const pair=await delivery('v1','Cross-host feedback',false,remote)
      await expect(pair.read()).rejects.toThrow('journal')
      const primary:Observation={host,session:source.session_id,role:'execute',source:'daemon',cwd:'/fixture',
        generation:grant.primary,started:'2026-12-20',workspace:'one',sandbox:'workspace-write',approval:'never',mutable:false,idle:true}
      const reviewer:Observation={...primary,host:second,session:remote.session_id,generation:grant.reviewer,
        workspace:'two',role:'review',sandbox:'read-only'}
      const binding:RemoteBinding={userId:user,grant:grant.grant,request_id:pair.request,
        preview_sha256:pair.data.pin.preview_sha256,file_version:pair.data.pin.original.version,file_pin:pair.data.pin,
        source:{...source,generation:primary.generation,connection:'one',proof:remoteObservationKey(primary),source:'daemon'},
        target:{...remote,generation:reviewer.generation,connection:'two',proof:remoteObservationKey(reviewer),source:'daemon'}}
      const access:RemoteReviewAccess={
        binding:async(db,actor,r,phase)=>{
          expect(actor).toBe(user)
          expect(r.request_id).toBe(pair.request)
          if(phase==='commit') await db.query('SELECT 1')
          return binding
        },
        inspect:async(peer,correlation)=>{
          await single.query('SELECT 1')
          return {peer,correlation,observation:peer.daemon_id===host?primary:reviewer,
            snapshot:peer.daemon_id===host?pair.data.current!:undefined}
        },
      }
      const read=(confirm?:string,patch:Partial<RemoteReviewAccess>={})=>
        remoteReviewLookup(single,readCodexFinal,{...access,...patch},user,pair.request,source.row,confirm)
      const revoked:Partial<RemoteReviewAccess>={binding:async(_db,_user,_r,phase)=>phase==='commit'?null:binding}
      await expect(read(undefined,revoked)).rejects.toThrow('remote_revoked')
      expect(await pair.stored()).toHaveLength(0)
      const shown=await read()
      expect(shown.note?.files).toMatchObject({status:'current',receipt:'native_echo',trustedPassed:false})
      expect(shown.note?.event_id).toBe(pair.id)
      expect(shown.note?.target.daemon_id).toBe(second)
      await expect(read(pair.id,revoked)).rejects.toThrow('remote_revoked')
      expect((await pair.stored())[0].confirmed_at).toBeNull()
      const results=await Promise.all([read(pair.id),read(pair.id)])
      expect(results.map(v=>v.state)).toEqual(['confirmed','confirmed'])
      const completed=await pair.stored()
      expect(completed).toHaveLength(1)
      pair.data.current=snapshot('v2')
      expect((await read()).note?.files?.status).toBe('stale')
      await expect(read(pair.id,revoked)).rejects.toThrow('remote_revoked')
      // Match the prepared-target path: one completed source answer,
      // edited material only, no remote file mount or implicit acceptance.
      const material=await delivery('edited','Review feedback',false,remote,true)
      const bound={...binding,request_id:material.request,preview_sha256:material.data.pin.preview_sha256,
        file_version:null,file_pin:null}
      let challenges=0,bindings=0,commits=0
      const live:RemoteReviewAccess={
        binding:async(_db,_user,_record,phase)=>{
          if(phase==='commit')commits++
          bindings++
          return bound
        },
        inspect:async(peer,correlation)=>{
          challenges++
          return {peer,correlation,observation:peer.daemon_id===host?primary:reviewer}
        },
      }
      const lookup=(event?:string,patch:Partial<RemoteReviewAccess>={})=>
        remoteReviewLookup(single,readCodexFinal,{...live,...patch},user,material.request,source.row,event)
      async function measure(label:string,event?:string){
        sql=locks=challenges=bindings=commits=0
        const start=performance.now()
        const result=await lookup(event)
        console.log('review-sample',{label,sql,locks,challenges,bindings,commits,
          ms:Math.ceil(performance.now()-start),transactionMs:Math.ceil(txMs)})
        expect(result.note?.event_id).toBe(material.id)
        expect(JSON.stringify(result)).not.toContain('PRIVATE')
        // Three outer samples plus pre/post for both endpoints, twice.
        expect(challenges).toBe(22)
        expect(bindings).toBe(30+commits)
      }
      const trace:Parameters<NonNullable<RemoteReviewAccess['trace']>>[0][]=[]
      const observe:RemoteReviewAccess['trace']=e=>{trace.push(e)}
      const echo=await pool.query(`SELECT id,payload FROM events WHERE session_id=$1
        AND event_type='user_text' AND payload->>'request_id'=$2`,[remote.session_id,material.request])
      const edit=(payload:object)=>pool.query('UPDATE events SET payload=$1 WHERE id=$2',[payload,echo.rows[0].id])
      await edit({text:'not yet correlated'})
      expect((await lookup()).state).toBe('result_unknown')
      expect(await material.stored()).toHaveLength(0)
      await edit(echo.rows[0].payload)
      let round=0
      await expect(lookup(undefined,{trace:observe,binding:async()=>{
        if(++round===3)return {...bound,target:{...bound.target,connection:'replaced'}}
        return bound
      }})).rejects.toThrow()
      expect(await material.stored()).toHaveLength(0)
      // Initial pair and source pre-read each bind twice. Revoke at
      // hydration or replace the connection during the nested post-check.
      for(const at of [5,6]){
        let n=0
        await expect(lookup(undefined,{binding:async()=>{
          if(++n!==at)return bound
          return at===5?null:{...bound,source:{...bound.source,connection:'new'}}
        }})).rejects.toThrow(at===5?'remote_revoked':'remote_changed')
        expect(await material.stored()).toHaveLength(0)
      }
      // Disconnect at the independent post-read challenge. Never fall back
      // to the previously authenticated connection or the native body.
      let sent=0
      await expect(lookup(undefined,{inspect:async(...args)=>{
        if(++sent===5)throw Error('offline')
        return live.inspect(...args)
      }})).rejects.toThrow('offline')
      expect(await material.stored()).toHaveLength(0)
      await measure('read')
      let locked=0
      await expect(lookup(material.id,{trace:observe,binding:async(_db,_user,_record,phase)=>{
        if(phase==='commit'&&++locked===2)return null
        return bound
      }})).rejects.toThrow('remote_revoked')
      expect(trace).toContainEqual(expect.objectContaining({stage:'after_write',outcome:'denied'}))
      expect((await material.stored())[0].confirmed_at).toBeNull()
      // Changing only xmin between native reads is still a fence violation.
      let moved=false
      await expect(lookup(material.id,{trace:e=>{observe(e);if(e.stage==='read_fence')moved=true},
        binding:async()=>{
          if(moved){moved=false;await edit(echo.rows[0].payload)}
          return bound
        }})).rejects.toThrow('changed')
      expect((await material.stored())[0].confirmed_at).toBeNull()
      // The last challenge is still fresh when checkout starts. Force
      // actual PostgreSQL lock contention beyond its remaining lifetime.
      const blocker=await pool.connect()
      try{
        await blocker.query('BEGIN')
        await blocker.query('SELECT pg_advisory_xact_lock(71426,$1)',[user])
        let release:Promise<unknown>|undefined
        onLock=()=>{release=new Promise(ok=>setTimeout(ok,1550)).then(()=>blocker.query('ROLLBACK'))}
        await expect(lookup(material.id,{trace:observe})).rejects.toThrow('remote_timeout')
        expect(release).toBeDefined()
        await release
        expect(trace.at(-1)).toMatchObject({stage:'confirm',outcome:'transient'})
        expect((await material.stored())[0].confirmed_at).toBeNull()
        console.log('review-lock-expired-ms',Math.ceil(txMs))
      }finally{
        onLock=undefined
        await blocker.query('ROLLBACK')
        blocker.release()
      }
      await measure('confirm',material.id)
      await measure('repeat',material.id)
      const original=await material.stored()
      // The shared native reader catches authorization exceptions as null.
      // A failed nested challenge must still fail the entire operation.
      let hit=0
      await expect(lookup(undefined,{trace:observe,inspect:async(...args)=>{
        if(++hit===3)throw Error('remote_timeout')
        return live.inspect(...args)
      }})).rejects.toThrow('remote_timeout')
      expect(trace.at(-1)).toMatchObject({stage:'read',outcome:'transient'})
      expect(JSON.stringify(trace)).not.toMatch(/PRIVATE|edited|feedback|remote_timeout/)
      expect(trace.every(e=>Object.keys(e).length===4)).toBe(true)
      const concurrent=await Promise.all([lookup(),lookup(material.id),lookup(undefined,{trace:()=>{throw Error('sink')}})])
      expect(concurrent.map(x=>x.state)).toEqual(['confirmed','confirmed','confirmed'])
      expect(await material.stored()).toEqual(original)
      // Even a valid replacement native final at the same row cannot
      // inherit an earlier acknowledgement.
      const oldFinal=(await pool.query('SELECT payload FROM events WHERE id=$1',[material.id])).rows[0].payload
      const replacement='Different feedback'
      const changed={...oldFinal,text:replacement,content_hash:short(replacement),
        event_id:oldFinal.event_id.replace(/[^:]+$/,short(replacement))}
      await pool.query('UPDATE events SET payload=$1 WHERE id=$2',[changed,material.id])
      await expect(lookup(material.id)).rejects.toThrow('reconcile')
      expect(await material.stored()).toEqual(original)
      reviewer.mutable=true
      await expect(read(pair.id)).rejects.toThrow('remote_runtime')
      expect(await pair.stored()).toEqual(completed)
    } finally {
      await single.end()
      await pool.end()
    }
  },60000)

import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import pg from 'pg'
import {expect,test,vi} from 'vitest'
import {assertDurableIngressTestDatabase} from '../__tests__/durable-ingress-test-db.js'
import {initDB,upsertSession} from '../db.js'
import {AuthLeaseManager} from '../ingress/auth-lease.js'
import {readCodexFinal} from '../pilot/codex-final.js'
import {remoteBoardLinks,reviewAccess,type ReviewTransport} from '../pilot/remote-lookup.js'
import {canSend,grant as currentGrant} from '../pilot/policy.js'
import {remoteEnabled,remoteInspector} from '../pilot/remote-delivery.js'
import {personalHandoff} from '../session-handoff/personal.js'
import {authorize} from '../session-progress/history.js'
import {handoffJournal} from '../session-handoff/journal.js'
import {codexTurn} from '../session-handoff/native.js'
import {advanceReviewDispatch} from './dispatch-journal.js'
import {dispatchSample} from './review-dispatch.fixture.js'
import {remoteReviewLookup,type RemoteReviewAccess} from './review-events.js'

const url=process.env.TEST_DATABASE_URL
const hash=(s:string)=>createHash('sha256').update(s)
const short=(s:string)=>hash(s).digest('hex').slice(0,16)

// Real journal, native projections, lease clock, binding adapter and note locks.
// No WebSocket, model, developer token or real daemon. Only the lease clock
// advances: challenge expiry and database time use their normal clocks.
test.skipIf(!url||process.env.RUN_POSTGRES_INTEGRATION!=='1')(
  'a live socket without a lease cannot read or confirm; a new registration needs fresh evidence',async()=>{
  const pool=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:1000})
  const root=realpathSync(mkdtempSync(join(tmpdir(),'review-lease-')))
  const write=(file:string,value:unknown)=>writeFileSync(join(root,file),JSON.stringify(value),{mode:0o600})
  try{
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    const {pin,record,live}=dispatchSample()
    const {request_id:request,source,target}=pin
    const user=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
      [request+'@example.test'])).rows[0].id
    pin.user=live.user=user
    const peers=['source','target'] as const
    for(const end of peers){
      const p=pin[end]
      await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname,registration_id,status) VALUES($1,$2,'local',$3,'online')",
        [p.daemon_id,user,p.connection])
      await upsertSession(pool,p.session_id,p.daemon_id,'codex','/sample','idle','local',
        end==='source'?'terminal':'daemon',undefined,user,undefined,'managed')
      p.row=live[end].row=record[end]!.row=(await pool.query('SELECT id::text FROM sessions WHERE session_id=$1',[p.session_id])).rows[0].id
    }
    async function event(session:string,type:string,payload:object):Promise<string>{
      return (await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload,logical_source_session_id)
        VALUES($1,$2,$3,$4,$1) RETURNING id::text`,[session,user,type,payload])).rows[0].id
    }
    async function final(session:string,native:string,text:string){
      const turn=codexTurn(session,native)
      const key='codex:1:part:'+short([session,native,'answer','agent_text'].join('\x00'))+':final:'+short(text)
      const common={session_id:session,turn_id:turn,source_turn_id:native}
      const id=await event(session,'agent_text',{...common,event_id:key,part_id:'answer',text,revision:1,
        final:true,content_hash:short(text),message_phase:'final_answer'})
      await event(session,'turn_status',{...common,event_id:'turn:'+hash(turn).digest('base64url').slice(0,16)+
        ':status:completed',turn_status:'completed'})
      return {event_id:id,turn_id:turn,native_event_id:key,source_turn_id:native,revision:1,final_sha256:hash(text).digest('hex')}
    }
    record.refs=[{origin:'event',section:'done',...await final(source.session_id,randomUUID(),'omitted material')}]
    const journal=handoffJournal(pool)
    expect(await journal.claim(user,record)).toBe(true)
    for(const stage of ['issue','consume'] as const)
      expect(await advanceReviewDispatch(pool,stage,pin,live,()=>true)).toBe(true)
    const native=randomUUID(),turn=codexTurn(target.session_id,native)
    await event(target.session_id,'user_text',{request_id:request,msg_id:request,turn_id:turn,
      source_turn_id:native,event_id:'native-input:'+request,text:live.body})
    const answer=await final(target.session_id,native,'independent opinion')
    await journal.save(user,record,{...record,phase:'accepted',evidence:'native_echo',received_turn_id:turn})

    const expires=Date.now()+60000
    const policy={revision:pin.grant,hosts:peers.map(k=>pin[k].daemon_id),sources:['terminal','daemon'],
      allow:['review','host.inspect','board.read','handoff.read'],expires}
    const bindings=peers.map(k=>({User:String(user),Host:pin[k].daemon_id,Session:pin[k].session_id,
      Row:pin[k].row,Source:live[k].observation.source,Generation:pin[k].generation,Revision:pin.grant,
      Key:randomBytes(32).toString('hex'),Enrollment:k==='source'?'a'.repeat(64):'',Expires:expires}))
    const grant=()=>write('policy',{[user]:policy})
    grant()
    write('bindings',bindings)
    for(const [k,v] of Object.entries({LOCAL:'0',REMOTE_READ:'1',REMOTE_DISPATCH:'0',USERS:String(user),
      REMOTE_BINDINGS:join(root,'bindings'),FILE:join(root,'policy')}))vi.stubEnv('POCKETCTL_PILOT_'+k,v)

    let now=0
    const leases=new AuthLeaseManager({now:()=>now})
    const registrations=new Map(peers.map(k=>[pin[k].daemon_id,pin[k].connection]))
    leases.confirm(source.connection)
    const challenges=new Set<string>()
    const t:ReviewTransport={
      pilotConnection(host,actor){
        const id=registrations.get(host)
        return actor===user&&id&&leases.isUsable(id)?id:null
      },
      async readPilotHost(db,actor,p,q){
        const connection=t.pilotConnection(p.daemon_id,actor)
        if(!connection||!q||challenges.has(q.request_id))throw Error('offline')
        challenges.add(q.request_id)
        // A checked-out transaction would starve this one-connection pool.
        await db.query('SELECT 1')
        const observation=live[p.daemon_id===source.daemon_id?'source':'target'].observation
        return {connection,challenge:false,request_id:q.request_id,observation,snapshot:null,revision:pin.grant,
          enrollment:'',current:()=>t.pilotConnection(p.daemon_id,actor)===connection}
      },
    }
    const access=reviewAccess(pool,t)
    const lookup=(id?:string,patch:Partial<RemoteReviewAccess>={})=>
      remoteReviewLookup(pool,readCodexFinal,{...access,...patch},user,request,source.row,id)
    const board=()=>remoteBoardLinks(pool,t,user,pin.grant)
    const notes=async()=>(await pool.query('SELECT xmin::text,state,confirmed_at FROM pilot_review_notes WHERE user_id=$1',[user])).rows
    now=20000
    expect(leases.onLookupUnavailable(source.connection)).toBe('keep')
    leases.confirm(target.connection)
    now=30001
    expect(await board()).toEqual([])
    await expect(lookup()).rejects.toThrow()
    expect(challenges.size).toBe(0)
    expect(await notes()).toEqual([])

    const reconnect=async()=>{
      const fresh=randomUUID()
      await pool.query('UPDATE daemons SET registration_id=$2 WHERE daemon_id=$1',[source.daemon_id,fresh])
      registrations.set(source.daemon_id,fresh)
      leases.confirm(fresh)
    }
    await reconnect()
    expect((await lookup()).state).toBe('human_review')
    expect(challenges.size).toBe(22)
    expect(await board()).toHaveLength(1)
    // Newer records outside either bound endpoint must not consume the link
    // limit or disclose their existence through partial coverage.
    const hidden=await pool.query(`INSERT INTO session_handoffs(user_id,source_row,request_id,record,runtime_binding)
      SELECT h.user_id,h.source_row,k.id,
        jsonb_set(jsonb_set(h.record,'{request_id}',to_jsonb(k.id)),k.path,to_jsonb(k.host)),
        jsonb_set(h.runtime_binding,'{remoteDispatch,request_id}',to_jsonb(k.id))
      FROM session_handoffs h CROSS JOIN (
        SELECT gen_random_uuid()::text AS id,gen_random_uuid()::text AS host,
          ARRAY[CASE WHEN n%2=0 THEN 'source' ELSE 'target' END,'daemon_id'] AS path
        FROM generate_series(1,10) n
      ) k WHERE h.user_id=$1 AND h.request_id=$2`,[user,request])
    expect(hidden.rowCount).toBe(10)
    const partialPage=vi.fn()
    const beforePage=challenges.size
    const page=await remoteBoardLinks(pool,t,user,pin.grant,partialPage)
    expect(page.map(link=>link.request_id)).toEqual([request])
    expect(partialPage).not.toHaveBeenCalled()
    expect(challenges.size-beforePage).toBe(2)
    const shown=await notes()
    // Change authority at the last SQL boundary, without sleeps or extra probes.
    // Neither the response already in progress nor a fresh read may expose a link.
    function atFinalQuery(before:()=>Promise<void>,after:()=>void){
      let batches=0
      const db=new Proxy(pool,{get(obj,key){
        if(key!=='query')return Reflect.get(obj,key)
        return async(sql:string,values:unknown[])=>{
          if(!sql.includes('registration_id')||!sql.includes('FROM daemons'))return obj.query(sql,values)
          batches++
          await before()
          const result=await obj.query(sql,values)
          after()
          return result
        }
      }})
      return {db,batches:()=>batches}
    }
    const races={
      bindings:()=>write('bindings',[]),
      lifetime:()=>write('bindings',[bindings[0],{...bindings[1],Expires:Date.now()+7200000}]),
      hosts:()=>write('policy',{[user]:{...policy,hosts:[source.daemon_id]}}),
      sources:()=>write('policy',{[user]:{...policy,sources:['terminal']}}),
      review:()=>write('policy',{[user]:{...policy,allow:['board.read']}}),
      inspect:()=>write('policy',{[user]:{...policy,allow:policy.allow.filter(x=>x!=='host.inspect')}}),
      rotated:()=>write('policy',{[user]:{...policy,revision:randomUUID()}}),
      expired:()=>write('policy',{[user]:{...policy,expires:Date.now()}}),
      revoked:()=>write('policy',{}),
      generation:()=>write('bindings',[bindings[0],{...bindings[1],Generation:randomUUID()}]),
      stale:()=>write('bindings',[{...bindings[0],Expires:Date.now()},bindings[1]]),
    }
    for(const [name,revoke] of Object.entries(races)){
      const {db,batches}=atFinalQuery(async()=>{},revoke)
      const links=await remoteBoardLinks(db,t,user,pin.grant)
      expect(batches(),name).toBe(1)
      expect.soft(links.length,name+' in flight').toBe(0)
      expect.soft((await board()).length,name+' next').toBe(0)
      grant()
      write('bindings',bindings)
    }
    expect(await board()).toHaveLength(1)
    expect(await notes()).toEqual(shown)
    const count=challenges.size
    for(const invalid of [bindings.slice(1),bindings.map(b=>({...b,Generation:'old'}))]){
      write('bindings',invalid)
      await expect(lookup(answer.event_id)).rejects.toThrow()
    }
    write('bindings',bindings.map(b=>({...b,Revision:'rotated'})))
    write('policy',{[user]:{...policy,revision:'rotated'}})
    await expect(lookup(answer.event_id)).rejects.toThrow()
    write('bindings',bindings)
    grant()
    expect(challenges.size).toBe(count)
    expect(await notes()).toEqual(shown)

    // Activation has committed but Router still references the old socket.
    // Hold each side in this intermediate state independently.
    for(const p of [source,target]){
      const {db,batches}=atFinalQuery(async()=>{
        await pool.query('UPDATE daemons SET registration_id=$2 WHERE daemon_id=$1',[p.daemon_id,randomUUID()])
      },()=>{})
      let partial=false
      expect(await remoteBoardLinks(db,t,user,pin.grant,()=>{partial=true})).toEqual([])
      expect(batches()).toBe(1)
      expect(partial).toBe(true)
      expect(await board()).toEqual([])
      await expect(lookup()).rejects.toThrow()
      await expect(lookup(answer.event_id)).rejects.toThrow()
      expect(await notes()).toEqual(shown)
      const fresh=randomUUID()
      await pool.query('UPDATE daemons SET registration_id=$2 WHERE daemon_id=$1',[p.daemon_id,fresh])
      registrations.set(p.daemon_id,fresh)
      leases.confirm(fresh)
      expect(await board()).toHaveLength(1)
      expect((await lookup()).state).toBe('human_review')
    }
    let switched=false
    await expect(lookup(answer.event_id,{inspect:async(...args)=>{
      const result=await access.inspect(...args)
      if(!switched){switched=true;await reconnect()}
      return result
    }})).rejects.toThrow()
    expect(await notes()).toEqual(shown)
    let commits=0
    await expect(lookup(answer.event_id,{binding:async(...args)=>{
      if(args[3]==='commit'&&++commits===2)write('policy',{})
      return access.binding(...args)
    }})).rejects.toThrow()
    expect(commits).toBe(2)
    expect(await notes()).toEqual(shown)
    expect(await board()).toEqual([])
    grant()
    expect((await lookup()).state).toBe('human_review')
    expect((await lookup(answer.event_id)).state).toBe('confirmed')
    const confirmed=await notes()
    registrations.delete(source.daemon_id)
    const before=challenges.size
    await expect(lookup()).rejects.toThrow()
    expect(challenges.size).toBe(before)
    await reconnect()
    expect((await lookup()).state).toBe('confirmed')
    expect(challenges.size-before).toBe(22)
    expect(await notes()).toEqual(confirmed)
    // Revoke dispatch in the live policy while the global switch stays on.
    // An accepted receipt is independently readable without touching a host.
    const unused=vi.fn(()=>{throw Error('unexpected outbound call')})
    const service=personalHandoff({pool,grant:currentGrant,inspect:unused,dispatch:unused,
      router:{isTeamDaemonOnline:()=>false,registerClient:unused,unregisterClient:unused,handleClientMessage:unused}})
    const check=()=>service.check(user,record.source,request)
    vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH','1')
    write('policy',{[user]:{...policy,allow:[...policy.allow,'handoff','review.dispatch']}})
    expect(currentGrant(user).allow).toContain('review.dispatch')
    // An older host may answer a read probe without supporting the v2 permit.
    // Keep the authenticated source visible but exclude that target.
    let challenge=false
    const inspect=remoteInspector(pool,{...t,readPilotHost:async(db,actor,row)=>{
      const probe=await t.readPilotHost(db,actor,row,{request_id:randomUUID(),expires:Date.now()+1000})
      return {...probe,link:'a'.repeat(43),empty:true,challenge,snapshot:row.row===source.row?
        {directory:'/sample',files:[],head:null,version:pin.version}:null}
    }})
    const candidates=async()=> (await inspect(user,record.source,policy.hosts)).map(p=>p.daemon_id)
    expect(await candidates()).toEqual([source.daemon_id])
    challenge=true
    expect(await candidates()).toEqual([source.daemon_id,target.daemon_id])
    const prior=challenges.size
    write('policy',{[user]:{...policy,allow:[...policy.allow,'handoff']}})
    expect(await candidates()).toEqual([])
    expect(challenges.size).toBe(prior)
    grant()
    expect(currentGrant(user).allow).not.toContain('handoff')
    expect(currentGrant(user).allow).not.toContain('review.dispatch')
    const initial=challenges.size
    expect(await check()).toMatchObject({request_id:request,phase:'accepted',evidence:'native_echo'})
    expect(challenges.size).toBe(initial)
    expect((await lookup()).state).toBe('confirmed')

    const other=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
      [randomUUID()+'@example.test'])).rows[0].id
    const host=randomUUID(),session=randomUUID()
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'other')",[host,other])
    await upsertSession(pool,session,host,'codex','/ordinary','idle','local','terminal',undefined,other,undefined,'managed')
    const ordinary=async()=>{
      expect(canSend(other,{type:'user_message',session_id:session})).toBe(true)
      expect(await authorize(pool,other,session,host)).toBeDefined()
      expect(await authorize(pool,other,target.session_id,target.daemon_id)).toBeUndefined()
      expect(currentGrant(other).allow).toEqual([])
      await expect(service.check(other,record.source,request)).rejects.toThrow('denied')
    }
    write('policy',{[user]:policy,[other]:policy})
    await ordinary()
    const closed=async()=>{
      expect(currentGrant(user).allow).toEqual([])
      expect(canSend(user,{type:'user_message',daemon_id:source.daemon_id},null,source.daemon_id)).toBe(false)
      await expect(check()).rejects.toThrow('denied')
      await ordinary()
    }
    const blocked=async()=>{
      const n=challenges.size
      expect(await board()).toEqual([])
      await expect(lookup()).rejects.toThrow()
      await expect(lookup(answer.event_id)).rejects.toThrow()
      expect(challenges.size).toBe(n)
      expect(await notes()).toEqual(confirmed)
    }
    vi.stubEnv('POCKETCTL_PILOT_FILE',join(root,'missing'))
    await closed()
    await blocked()
    vi.stubEnv('POCKETCTL_PILOT_FILE',join(root,'policy'))
    for(const revoked of [{[user]:{...policy,expires:Date.now()-1}},{}]){
      write('policy',revoked)
      await closed()
      await blocked()
    }
    grant()
    write('bindings',bindings.map(b=>({...b,Expires:Date.now()-1})))
    await blocked()
    write('bindings',bindings)
    vi.stubEnv('POCKETCTL_PILOT_REMOTE_DISPATCH',undefined)
    vi.stubEnv('POCKETCTL_PILOT_REMOTE_READ',undefined)
    expect(remoteEnabled()).toBe(false)
    await blocked()
    expect(unused).not.toHaveBeenCalled()
    expect((await pool.query("SELECT 1 FROM events WHERE session_id=$1 AND event_type='user_text'",[target.session_id])).rowCount).toBe(1)
  }finally{
    write('policy',{})
    write('bindings',[])
    vi.unstubAllEnvs()
    await pool.end()
  }
},60000)

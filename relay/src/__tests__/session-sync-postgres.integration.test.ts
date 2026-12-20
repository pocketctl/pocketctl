import pg from 'pg'
import {afterAll, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest'
import {resetDurableIngressTestDatabase} from './durable-ingress-test-db.js'
import {listSessionsByUser,listSessionsPageByDaemon,upsertSession,initDB,cleanStaleSessions,reconcileDaemonSessions,getSessionRuntimePolicy,assertDaemonSessionAccess,DeletedDaemonSessionError} from '../db.js'
import {admitLocalSync,confirmSessionSyncStop,readSessionSync,syncCapability} from '../session-sync.js'
import {getQuotaSnapshot,reserveConcurrentSession} from '../quota.js'
import {resolveEntitlements} from '../entitlements.js'
import {Router} from '../router.js'

const run = process.env.RUN_POSTGRES_INTEGRATION==='1' && process.env.TEST_DATABASE_URL
;(run?describe:describe.skip)('personal sync slots',()=>{
  let pool:pg.Pool, user:number
  const url=process.env.TEST_DATABASE_URL!
  const admit=(id:string,host='alpha')=>admitLocalSync(pool,user,host,id,host,true)
  const usage=async()=> (await getQuotaSnapshot(pool,user,resolveEntitlements('free',false))).resources.concurrent_sessions
  const discover=(id:string,host='alpha',source='terminal')=>pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,status,source,agent_type,title)
    VALUES($1,$2,$3,'idle',$4,$5,'Example')`,[id,user,host,source,source==='observer'?'codex-desktop':'codex'])
  beforeAll(async()=>{
    vi.stubEnv('QUOTA_ENFORCEMENT','enforce')
    pool=new pg.Pool({connectionString:url})
    await initDB(pool)
  },30000)
  beforeEach(async()=>{
    await resetDurableIngressTestDatabase(pool,url)
    user=(await pool.query("INSERT INTO users(email,password_hash) VALUES('sync-slots@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id,registration_id) VALUES('alpha','A','online',$1,'alpha'),('beta','B','online',$1,'beta')",[user])
  })
  afterAll(async()=>{vi.unstubAllEnvs();await pool?.end()})

  test('registration hides confirmed metadata-only Desktop rows, keeps evidence and permits late input',async()=>{
    const ids=['empty','active','history','pinned','usage','managed','child','other-host','prior','no-proof']
    for (const id of ids) {
      await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,status,source,agent_type,control_mode,title)
        VALUES($1,$2,$3,'busy','observer','codex-desktop','legacy_read_only','Terminal Session-' || right($1::varchar,8))`,
        [id,user,id==='other-host'?'beta':'alpha'])
    }
    await pool.query("UPDATE sessions SET status='completed' WHERE session_id='prior'")
    await pool.query("UPDATE sessions SET pinned=true WHERE session_id='pinned'")
    await pool.query("UPDATE sessions SET total_tokens=42 WHERE session_id='usage'")
    await pool.query("UPDATE sessions SET control_mode='managed',agent_type='codex',source='daemon' WHERE session_id='managed'")
    await pool.query("UPDATE sessions SET subagent_count=1 WHERE session_id='child'")
    await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES
      ('history','user_text','{}'), ('empty','session_discovered','{}'), ('empty','session_status','{"status":"busy"}')`)
    const socket=()=>({readyState:1,sent:[] as any[],send(raw:string){this.sent.push(JSON.parse(raw))},close:vi.fn()})
    const router=new Router(pool), daemon=socket(),client=socket()
    router.registerClient(client as any,user)
    try{
      await router.registerDaemon(daemon as any,{type:'register',daemon_id:'alpha',hostname:'A',started_at:123,agents:[],
        capabilities:[syncCapability],supports_quota_grant:true,active_session_ids:['active'],
        empty_codex_desktop_session_ids:ids.filter(id=>id!=='no-proof')},user)
      await vi.waitFor(async()=>expect((await usage()).used).toBe(2),{timeout:4000})
      const list=async()=> (await listSessionsByUser(pool,user)).map(s=>s.session_id).sort()
      expect(await list()).toEqual(ids.filter(id=>!['empty','prior'].includes(id)).sort())
      const page=await listSessionsPageByDaemon(pool,{userId:user,daemonId:'alpha',limit:30})
      expect(page.sessions.map(s=>s.session_id).sort()).toEqual(ids.filter(id=>!['empty','prior','other-host'].includes(id)).sort())
      expect(client.sent).toContainEqual(expect.objectContaining({type:'session_organization_changed'}))
      expect((await pool.query("SELECT count(*)::int n FROM events WHERE session_id='empty'")).rows[0].n).toBe(2)
      await upsertSession(pool,'empty','alpha','codex-desktop','/project','running',undefined,'observer',undefined,user,undefined,'legacy_read_only')
      expect(await list()).toContain('empty')
    } finally {router.beginShutdown();await router.stopDurableIngress({flushDeadlineMs:2000});router.stop()}
  })

  test('two hosts race with a remote create for one slot. Pending admission is counted exactly once',async()=>{
    await discover('first','alpha','observer')
    const [a,b,r]=await Promise.all([
      admit('s1'),admit('s2','beta'),
      reserveConcurrentSession(pool,{userId:user,requestId:'create-1',daemonId:'alpha',operation:'create',limit:2})])
    expect([a==='allowed',b==='allowed',r.allowed].filter(Boolean)).toHaveLength(1)
    expect(await usage()).toMatchObject({used:1,reserved:1})
    expect((await readSessionSync(pool,user)).map(i=>i.kind).sort()).toEqual(['desktop','reserved'])
  })
  test('denied discoveries stay private after capacity frees, reconnect, or another host retry',async()=>{
    expect(await admit('one')).toBe('allowed')
    expect(await admit('one')).toBe('allowed')
    await discover('one')
    expect(await admit('two','beta')).toBe('allowed')
    await discover('two','beta','observer')
    expect(await usage()).toMatchObject({used:2,reserved:0})
    expect(await admit('denied')).toBe('denied')
    expect(await confirmSessionSyncStop(pool,user,'beta','two')).toBeInstanceOf(Date)
    expect(await usage()).toMatchObject({used:1,reserved:0})
    expect(await admit('denied','beta')).toBe('denied')
    expect(await admit('two','beta')).toBe('stopped')
    expect((await getSessionRuntimePolicy(pool,'two',user))?.syncStoppedAt).toBeTruthy()
    expect((await pool.query("SELECT title FROM sessions WHERE session_id='two'")).rows[0].title).toBe('Example')
    for(const id of ['denied','two']) await expect(assertDaemonSessionAccess(pool,{sessionId:id,userId:user,daemonId:'beta',policy:'allow_create'})).rejects.toBeInstanceOf(DeletedDaemonSessionError)
    expect(await admit('fresh')).toBe('allowed')
  })
  test('rediscovery of a remote root settles the local hold even when its source stays daemon',async()=>{
    await discover('remote','alpha','daemon')
    await reconcileDaemonSessions(pool,'alpha',[],'alpha',true)
    expect(await admit('remote')).toBe('allowed')
    expect(await usage()).toMatchObject({used:0,reserved:1})
    await pool.query("UPDATE sessions SET status='idle' WHERE session_id='remote'")
    expect((await readSessionSync(pool,user))[0]).toMatchObject({kind:'remote',can_stop:false})
    await pool.query("UPDATE sessions SET status='completed' WHERE session_id='remote'")
    expect(await usage()).toMatchObject({used:0,reserved:0})
  })
  test('offline roots hold capacity until the daemon reports a fresh live set',async()=>{
    await discover('remote','alpha','daemon')
    await pool.query("UPDATE sessions SET status='running' WHERE session_id='remote'")
    await pool.query("UPDATE daemons SET status='offline' WHERE daemon_id='alpha'")
    await cleanStaleSessions(pool)
    expect(await usage()).toMatchObject({used:1,syncing:0})
    expect((await readSessionSync(pool,user))[0]).toMatchObject({online:false,can_stop:false})
    await reconcileDaemonSessions(pool,'alpha',[],'alpha',true)
    expect(await usage()).toMatchObject({used:0,syncing:0})
  })
  test('only a current sync census retires missing pre-policy idle local roots without admissions',async()=>{
    for (const id of ['gone','live','waiting','detached','new']) await discover(id)
    await discover('desktop','alpha','observer')
    await pool.query(`UPDATE sessions SET created_at=now()-interval '10 days' WHERE session_id<>'new';
      UPDATE sessions SET status='waiting_approval' WHERE session_id='waiting';
      UPDATE sessions SET sync_stopped_at=now() WHERE session_id='detached'`)
    expect(await reconcileDaemonSessions(pool,'alpha',[],'stale',true)).toEqual([])
    expect(await reconcileDaemonSessions(pool,'alpha',[],'alpha',false)).toEqual([])
    const closed=await reconcileDaemonSessions(pool,'alpha',['live'],'alpha',true)
    expect(closed.sort()).toEqual(['desktop','gone'])
    expect(await usage()).toMatchObject({used:3})
    expect(await admit('gone')).toBe('denied')
  })
  test('a fresh census releases only orphaned claims and inactive sessions of the old registration',async()=>{
    expect(await admit('old')).toBe('allowed')
    expect(await admit('idle')).toBe('allowed')
    await discover('idle')
    await pool.query("UPDATE daemons SET registration_id='next' WHERE daemon_id='alpha'")
    await reconcileDaemonSessions(pool,'alpha',[],'alpha')
    expect(await usage()).toMatchObject({used:1,reserved:1})
    await reconcileDaemonSessions(pool,'alpha',[],'next')
    expect(await usage()).toMatchObject({used:0,reserved:0})
    expect(await admitLocalSync(pool,user,'alpha','fresh','next',true)).toBe('allowed')
    await reconcileDaemonSessions(pool,'alpha',[],'next')
    expect(await usage()).toMatchObject({used:0,reserved:1})
  })
  test('unlimited plans are not constrained and a plan change never backfills skipped sessions',async()=>{
    await discover('existing')
    await discover('second')
    expect(await admit('skipped')).toBe('denied')
    await pool.query('UPDATE users SET whitelist=true WHERE id=$1',[user])
    expect(await admit('skipped')).toBe('denied')
    expect(await admit('upgraded')).toBe('allowed')
  })
  test('stale host, another account, or pure remote session cannot detach',async()=>{
    await discover('remote','alpha','daemon')
    expect(await admitLocalSync(pool,user,'alpha','absent','wrong',true)).toBe('unavailable')
    expect(await confirmSessionSyncStop(pool,user,'alpha','remote')).toBeNull()
    expect(await confirmSessionSyncStop(pool,user+1,'alpha','remote')).toBeNull()
    expect((await readSessionSync(pool,user))[0]).toMatchObject({kind:'remote',can_stop:false})
  })
  test('a client on another Relay sees the registered host and can stop only through its confirmed receipt',async()=>{
    const socket=()=>({readyState:1,sent:[] as any[],send(raw:string){this.sent.push(JSON.parse(raw))},close:vi.fn()})
    const remote=new Router(pool), owner=new Router(pool), client=socket(), host=socket(), other=socket()
    const register=(daemon_id:string,ws:ReturnType<typeof socket>)=>owner.registerDaemon(ws as any,{
      type:'register',daemon_id,hostname:daemon_id,started_at:123,agents:[],capabilities:[syncCapability],supports_quota_grant:true,
    },user)
    try {
      await register('alpha',host)
      await register('beta',other)
      remote.registerClient(client as any,user)
      const registration=(await pool.query("SELECT registration_id FROM daemons WHERE daemon_id='alpha'")).rows[0].registration_id
      expect(await admitLocalSync(pool,user,'alpha','cross',registration,true)).toBe('allowed')
      await discover('cross','alpha','observer')
      const list=async(request_id:string)=>{
        await remote.handleClientMessage(client as any,{type:'session_sync_list',request_id})
        return client.sent.find(m=>m.request_id===request_id).items
      }
      expect(await list('live')).toMatchObject([{session_id:'cross',kind:'desktop',online:true,can_stop:true}])
      await pool.query("UPDATE daemons SET last_heartbeat=now()-interval '10 minutes' WHERE daemon_id='alpha'")
      expect(await list('stale')).toMatchObject([{online:false,can_stop:false}])
      await pool.query("UPDATE daemons SET last_heartbeat=now(),collaboration_capabilities='[]' WHERE daemon_id='alpha'")
      expect(await list('legacy')).toMatchObject([{online:true,can_stop:false}])
      await pool.query("UPDATE daemons SET collaboration_capabilities='[\"session_sync_v1\"]' WHERE daemon_id='alpha'")

      for (const ok of [false,true]) {
        const request_id=ok?'retry':'refusal'
        const dispatch=remote.handleClientMessage(client as any,{type:'session_sync_stop',request_id,session_id:'cross'})
        await vi.waitFor(async()=>expect(await owner.drainTeamPrivateCommands()).toBe(1))
        expect(await owner.drainTeamPrivateCommands()).toBe(0)
        const [command]=host.sent.filter(m=>m.type==='session_sync_detach')
        expect(command).toEqual({type:'session_sync_detach',session_id:'cross',request_id:expect.any(String)})
        host.sent.length=0
        expect(other.sent.some(m=>m.type==='session_sync_detach')).toBe(false)
        const ack={type:'session_sync_detached',request_id:command.request_id,session_id:'cross',ok:true}
        owner.handleDaemonMessage('beta',ack,other as any,123)
        owner.handleDaemonMessage('alpha',{...ack,request_id:'wrong'},host as any,123)
        expect((await usage()).used).toBe(1)
        owner.handleDaemonMessage('alpha',{...ack,ok},host as any,123)
        await dispatch
        expect(client.sent).toContainEqual(expect.objectContaining({type:'session_sync_stop_result',request_id,ok}))
        expect((await usage()).used).toBe(ok?0:1)
      }
      expect(client.sent).toContainEqual(expect.objectContaining({type:'session_sync_stopped',session_id:'cross'}))
      expect(await list('done')).toEqual([])
      await remote.handleClientMessage(client as any,{type:'session_sync_stop',request_id:'repeat',session_id:'cross'})
      expect(client.sent.find(m=>m.request_id==='repeat')).toMatchObject({ok:true,session_id:'cross'})
      expect(await owner.drainTeamPrivateCommands()).toBe(0)
    } finally {
      for(const router of [remote,owner]){router.beginShutdown();await router.stopDurableIngress({flushDeadlineMs:2000});router.stop()}
    }
  })
  test('websocket detach requires matching daemon receipt, keeps history and rejects later input',async()=>{
    const socket=()=>({readyState:1,sent:[] as any[],send(raw:string){this.sent.push(JSON.parse(raw))},close:vi.fn()})
    const router=new Router(pool), daemon=socket(),client=socket()
    try{
      await router.registerDaemon(daemon as any,{type:'register',daemon_id:'alpha',hostname:'A',started_at:123,agents:[],capabilities:[syncCapability],supports_quota_grant:true},user)
      router.registerClient(client as any,user)
      const handle=(message:any)=>router.handleDaemonMessage('alpha',message,daemon as any,123)
      handle({type:'session_sync_admit',request_id:'ask',session_id:'local',active:true})
      await vi.waitFor(()=>expect(daemon.sent).toContainEqual(expect.objectContaining({type:'session_sync_decision',decision:'allowed'})))
      handle({type:'session_discovered',session_id:'local',agent:'codex',source:'terminal',status:'idle',
        title:'Last shared history',cwd:'/work'})
      await vi.waitFor(async()=>expect(await usage()).toMatchObject({used:1,reserved:0}),{timeout:4000})
      await router.handleClientMessage(client as any,{type:'session_sync_list',request_id:'check-items'})
      expect(client.sent.find(m=>m.request_id==='check-items')?.items[0]).toMatchObject({kind:'terminal',can_stop:true})
      handle({type:'session_sync_admit',request_id:'temporary',session_id:'ghost',active:true})
      await vi.waitFor(async()=>expect(await usage()).toMatchObject({used:1,reserved:1}))
      handle({type:'session_sync_retire',request_id:'gone',session_id:'ghost'})
      await vi.waitFor(async()=>expect(await usage()).toMatchObject({used:1,reserved:0}))
      const stop=async(request:string,ok:boolean)=>{
        const dispatch=router.handleClientMessage(client as any,{type:'session_sync_stop',request_id:request,session_id:'local'})
        await vi.waitFor(()=>expect(daemon.sent.some(m=>m.type==='session_sync_detach')).toBe(true))
        const sent=daemon.sent.splice(daemon.sent.findIndex(m=>m.type==='session_sync_detach'),1)[0]
        handle({type:'session_sync_detached',request_id:sent.request_id,session_id:'local',ok})
        await dispatch
        expect(client.sent).toContainEqual(expect.objectContaining({type:'session_sync_stop_result',request_id:request,ok}))
      }
      await stop('first',false)
      expect((await usage()).used).toBe(1)
      // Even a packet from the right daemon cannot prove an unrelated stop.
      handle({type:'session_sync_detached',request_id:'unrelated',session_id:'local',ok:true})
      expect(await confirmSessionSyncStop(pool,user,'alpha','local','wrong')).toBeNull()
      await stop('retry',true)
      await router.handleClientMessage(client as any,{type:'list_commands',session_id:'local'})
      await router.handleClientMessage(client as any,{type:'list_invocations',session_id:'local',request_id:'catalog'})
      expect(client.sent).toContainEqual(expect.objectContaining({type:'command_list',session_id:'local',commands:[]}))
      expect(client.sent).toContainEqual(expect.objectContaining({type:'invocation_result',request_id:'catalog',code:'invocations_unsupported'}))
      expect(daemon.sent.some(m=>['list_commands','list_invocations'].includes(m.type))).toBe(false)
      expect((await usage()).used).toBe(0)
      await router.handleClientMessage(client as any,{type:'user_message',session_id:'local',content:'no',msg_id:'blocked'})
      expect(client.sent).toContainEqual(expect.objectContaining({type:'user_message_nack',reason:'sync_stopped'}))
      expect(daemon.sent.some(m=>m.type==='user_message')).toBe(false)
      await router.handleClientMessage(client as any,{type:'session_document_resolve',session_id:'local',request_id:'doc',path:'notes.md'})
      expect(client.sent).toContainEqual(expect.objectContaining({type:'session_document_resolved',request_id:'doc',reason:'unsupported'}))
      await router.handleClientMessage(client as any,{type:'session_create',daemon_id:'alpha',agent:'codex',request_id:'fork',fork_from:'local',cwd:'/work'})
      expect(client.sent).toContainEqual(expect.objectContaining({type:'session_create_failed',request_id:'fork',reason:'invalid_fork_source'}))
      expect(daemon.sent.some(m=>['session_create','session_document_resolve'].includes(m.type))).toBe(false)
      // Simulate the ACK being lost across a Relay restart. The registration
      // probes the old receipt and must not issue another detach command.
      handle({type:'session_sync_admit',request_id:'restart',session_id:'interrupted',active:true})
      await vi.waitFor(()=>expect(daemon.sent.find(m=>m.request_id==='restart')?.decision).toBe('allowed'))
      await discover('interrupted')
      await pool.query("UPDATE session_sync_admissions SET stop_receipt='lost' WHERE session_id='interrupted'")
      const next=socket()
      await router.registerDaemon(next as any,{type:'register',daemon_id:'alpha',hostname:'A',started_at:124,agents:[],capabilities:[syncCapability],supports_quota_grant:true},user)
      await vi.waitFor(()=>expect(next.sent.find(m=>m.request_id==='lost')?.type).toBe('session_sync_probe'))
      expect(next.sent.some(m=>m.type==='session_sync_detach')).toBe(false)
      router.handleDaemonMessage('alpha',{type:'session_sync_detached',session_id:'interrupted',request_id:'lost',ok:true},next as any,124)
      await vi.waitFor(async()=>expect((await getSessionRuntimePolicy(pool,'interrupted',user))?.syncStoppedAt).toBeTruthy())
    }finally{router.beginShutdown();await router.stopDurableIngress({flushDeadlineMs:2000});router.stop()}
  },20000)
})

import Fastify from 'fastify'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { getDevicesByUser, initDB, registerDevice } from '../db.js'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { registerSessionWatchRoutes } from '../session-watch/routes.js'
import { drainSessionWatch } from '../session-watch/worker.js'
import { notifyUser } from '../push.js'

// Even on a developer machine with APNs configured this suite never opens an APNs connection.
vi.hoisted(() => { vi.stubEnv('APNS_KEY_PATH','');vi.stubEnv('NODE_ENV','test') })
const databaseUrl = process.env.TEST_DATABASE_URL
describe.runIf(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')('session watch PostgreSQL', () => {
  const app = Fastify()
  let pool:pg.Pool
  let owner:number, other:number
  const base = '/api/session-watch'
  const device = {
    installation_id:randomUUID(),device_token:'ab'.repeat(32),completion_enabled:true,failure_enabled:false,
    host_enabled:false,live_enabled:true,start_token:'12'.repeat(64),activity_token:null,registration_key:'34'.repeat(32),dismissed:false,
  }
  const activity = {installation_id:device.installation_id,registration_key:device.registration_key,activity_token:'56'.repeat(64),dismissed:false}
  const broadcast = vi.fn()
  const send = { alert:vi.fn().mockResolvedValue(undefined),live:vi.fn().mockResolvedValue('sent') }
  const post = (path:string,payload:object,user='owner') => app.inject({method:'POST',url:base+path,payload,headers:{authorization:'Bearer '+user}})
  const get = (user='owner') => app.inject({method:'GET',url:base+'?installation_id='+device.installation_id,headers:{authorization:'Bearer '+user}})
  const watch = (session_id='s1',watched=true) => post('',{session_id,watched})
  async function emit(type:string,payload:Record<string,unknown>,sessionId='s1') {
    const materializer = new EventMaterializer({pool,extensionJournalSink:null})
    await materializer.materialize({inboxId:0,userId:owner,sessionId,daemonId:'daemon1',eventType:type,
      payload:{type,session_id:sessionId,event_id:randomUUID(),...payload}})
  }
  const turn = (turn_status:string,turn_id='turn1',sessionId='s1',extra={}) =>
    emit('turn_status',{actor_scope:'root',turn_status,turn_id,...extra},sessionId)
  async function drain() {
    await pool.query("UPDATE session_watch_installations SET next_send_at=now()")
    await drainSessionWatch(pool,send)
  }

  beforeAll(async () => {
    pool = new pg.Pool({connectionString:databaseUrl})
    if (!/test/i.test((await pool.query('SELECT current_database() AS name')).rows[0].name)) throw Error('test database required')
    await initDB(pool)
    registerSessionWatchRoutes(app,{pool,broadcast,ready:()=>true,verifyAccessToken:async token =>
      token === 'owner' ? {userId:owner} : token === 'other' ? {userId:other} : null})
    await app.ready()
  },60000)

  beforeEach(async () => {
    vi.clearAllMocks()
    await pool.query('TRUNCATE session_aliases,deleted_sessions,users,daemons,sessions,events RESTART IDENTITY CASCADE')
    const ids = await pool.query("INSERT INTO users(email,password_hash) VALUES ('a@test.dev','x'),('b@test.dev','x') RETURNING id")
    ;[owner,other] = ids.rows.map(r => r.id)
    await pool.query("INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES ('daemon1','test','online',$1)",[owner])
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,status,agent_type)
      VALUES ('s1','daemon1',$1,'idle','codex'),('s2','daemon1',$1,'busy','codex'),('other','daemon1',$2,'idle','codex')`,[owner,other])
    await registerDevice(pool,owner,device.device_token,'ios')
    expect((await post('/device',device)).statusCode).toBe(200)
  },30000)
  afterAll(async () => { await app.close();await pool?.end();vi.unstubAllEnvs() })

  test('requires a valid account, validates ownership and restricts the locked-device capability',async () => {
    expect((await app.inject({method:'GET',url:base})).statusCode).toBe(401)
    expect((await post('',{session_id:'s1',watched:true},'revoked')).statusCode).toBe(401)
    expect((await watch('other')).statusCode).toBe(404)
    expect((await post('/device',device,'other')).statusCode).toBe(403)
    expect((await post('/device',{...device,host_enabled:'true'})).statusCode).toBe(400)
    const update = (payload:object) => app.inject({method:'POST',url:base+'/activity-token',payload})
    expect((await update({...activity,registration_key:'00'.repeat(32)})).statusCode).toBe(403)
    expect((await update({...activity,device_token:null,live_enabled:false})).json()).toEqual({success:true})
    const row = (await pool.query('SELECT * FROM session_watch_installations')).rows[0]
    expect(row).toMatchObject({user_id:owner,live_enabled:true,activity_token:activity.activity_token})
    expect(row.registration_digest.toString('hex')).not.toBe(device.registration_key)
    expect((await update({...activity,activity_token:null,previous_token:'aa'.repeat(64)})).statusCode).toBe(403)
    expect((await post('/device',{...device,registration_key:'11'.repeat(32)})).statusCode).toBe(200)
    expect((await update(activity)).statusCode).toBe(403)
    expect((await post('/device',{...device,start_token:null,live_enabled:false,registration_key:null})).statusCode).toBe(200)
    expect((await update({...activity,registration_key:'11'.repeat(32)})).statusCode).toBe(403)
  })

  test('offline logout from a live-only account requires proof even if the next account turns everything off',async () => {
    const installation_key = '9a'.repeat(32)
    const liveOnly = {...device,device_token:null,installation_key}
    expect((await post('/device',liveOnly)).statusCode).toBe(200)
    expect((await post('/activity-token',activity)).statusCode).toBe(200)
    const disabled = {...device,device_token:null,live_enabled:false,start_token:null,registration_key:null}
    expect((await post('/device',disabled,'other')).statusCode).toBe(403)
    expect((await post('/device',{...liveOnly,installation_key:'00'.repeat(32)},'other')).statusCode).toBe(403)
    expect((await post('/device',{...liveOnly,installation_key:device.registration_key})).statusCode).toBe(400)
    const i = (await pool.query('SELECT user_id,installation_digest FROM session_watch_installations')).rows[0]
    expect(i.user_id).toBe(owner)
    expect(i.installation_digest.toString('hex')).not.toBe(installation_key)
    expect((await post('/device',{...disabled,installation_key},'other')).statusCode).toBe(200)
    expect((await post('/activity-token',activity)).statusCode).toBe(403)
    expect((await pool.query('SELECT FROM session_watch_installations')).rowCount).toBe(0)
    expect((await post('/device',{...liveOnly,registration_key:'66'.repeat(32)},'other')).statusCode).toBe(200)
    expect((await post('/activity-token',activity)).statusCode).toBe(403)
  })

  test('a matching installation secret also revokes the previous ordinary token',async () => {
    const installation_key = 'ef'.repeat(32)
    expect((await post('/device',{...device,installation_key})).statusCode).toBe(200)
    expect((await post('/device',device)).statusCode).toBe(200) // do not downgrade on a legacy refresh
    expect((await post('/device',{...device,device_token:null},'other')).statusCode).toBe(403)
    expect((await post('/device',{...device,installation_key,device_token:null,
      start_token:'10'.repeat(64),registration_key:'ac'.repeat(32)},'other')).statusCode).toBe(200)
    expect(await getDevicesByUser(pool,owner)).toHaveLength(0)
    expect((await post('/activity-token',activity)).statusCode).toBe(403)
    expect((await pool.query('SELECT user_id FROM session_watch_installations')).rows).toEqual([{user_id:other}])
  })

  test('disconnect ends the card; rewatch refreshes a stale phase without losing a more specific phase',async () => {
    await watch('s2')
    await drain()
    await post('/activity-token',activity)
    await emit('session_status',{status:'disconnected'},'s2')
    await drain()
    expect((await get()).json().activity).toBeNull()
    expect(send.live.mock.calls.at(-1)?.[0].event).toBe('end')
    expect(send.alert).not.toHaveBeenCalled()
    await watch('s2',false)
    await pool.query("UPDATE sessions SET status='busy',turn_started_at=now() WHERE session_id='s2'")
    expect((await watch('s2')).json().activity).toMatchObject({sessionID:'s2',phase:'running'})
    await watch('s2',false)
    await turn('waiting_approval','live','s2')
    expect((await watch('s2')).json().activity).toMatchObject({sessionID:'s2',phase:'approval'})
    await pool.query("UPDATE sessions SET status='disconnected' WHERE session_id='s2'")
    expect((await get()).json().activity).toBeNull()
  })

  test('a database error during the delivery check rolls back every alert in the claim',async () => {
    await watch()
    await turn('completed','a')
    await turn('completed','b')
    const faulty = { query:(sql:string,args:unknown[]) => pool.query(
      sql.replace('SELECT s.session_id,d.device_token','SELECT 1/(s.id-s.id),s.session_id,d.device_token'),args)
    } as unknown as pg.Pool
    await expect(drainSessionWatch(faulty,send)).rejects.toMatchObject({code:'22012'})
    expect(send.alert).not.toHaveBeenCalled()
    expect((await pool.query('SELECT FROM session_watch_terminals WHERE device_ids IS NOT NULL')).rowCount).toBe(2)
    await drain()
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(2)
  })

  test('Codex failed, error, idle sequence sends one failure even after stable replay and a legacy error',async () => {
    await post('/device',{...device,failure_enabled:true})
    const id = 'turn:v1:codex:failure'
    const native = {turn_origin:'native',turn_confidence:'native',source_turn_id:'failed-1'}
    await turn('running',id,'s1',{...native,event_id:'turn:failed-1:status:running'})
    await emit('session_status',{status:'running'})
    const terminal = {...native,event_id:'turn:failed-1:status:failed',turn_reason:'native_turn_failed'}
    await turn('failed',id,'s1',terminal)
    await emit('error',{...native,actor_scope:'root',turn_id:id,error:'private',retryable:false})
    await emit('session_status',{status:'idle'})
    await drain()
    expect(send.alert).toHaveBeenCalledExactlyOnceWith(pool,device.device_token,'ios',expect.objectContaining({
      data:{type:'session_status',status:'error',session_id:'s1'},
    }))
    await turn('failed',id,'s1',terminal)
    await turn('failed',id)
    await emit('session_status',{status:'error'})
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(1)
    await turn('running','second')
    await turn('failed','second')
    await post('/device',device)
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(1)
  })

  test('only explicit errors notify. User interruption, ambiguous exits and native:inProgress do not',async () => {
    await post('/device',{...device,failure_enabled:true})
    await watch()
    await turn('running')
    await turn('completed','turn1','s1',{turn_reason:'native:inProgress'})
    await emit('session_status',{status:'running'})
    expect((await get()).json().activity).toMatchObject({phase:'running'})
    await turn('interrupted','turn1','s1',{turn_reason:'native_turn_interrupted'})
    await emit('session_status',{status:'exited',exit_reason:'user_interrupt'})
    await turn('running','second')
    await turn('abandoned','second')
    await emit('session_status',{status:'killed'})
    await emit('session_status',{status:'exited',exit_reason:'unknown'})
    await drain()
    expect(send.alert).not.toHaveBeenCalled()
    await emit('session_status',{status:'busy'})
    await emit('session_status',{status:'error'})
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(1)
    await emit('session_status',{status:'running'})
    await emit('session_status',{status:'exited',exit_reason:'process_crash'})
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(2)
  })

  test('late watch sees a running turn. Only a new primary successful completion notifies once',async () => {
    await turn('running')
    const snapshot = {session_ids:['s1'],activity:{sessionID:'s1',running:1,waiting:0,phase:'running',startedAt:expect.any(Number)}}
    expect((await watch()).json()).toEqual(snapshot)
    expect((await watch()).json()).toEqual(snapshot)
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(owner,{type:'session_watch_changed'})
    await turn('completed','turn1','s1',{resync:true})
    await turn('completed','turn1','s1',{actor_scope:'subagent'})
    await drain()
    expect(send.alert).not.toHaveBeenCalled()
    expect(send.live).toHaveBeenCalledWith(expect.objectContaining({event:'start',token:device.start_token}))
    await turn('completed')
    await turn('completed')
    await emit('session_status',{status:'completed'})
    await drain()
    expect(send.alert).toHaveBeenCalledExactlyOnceWith(pool,device.device_token,'ios',expect.objectContaining({
      data:{type:'session_completion',session_id:'s1'},
    }))
    expect((await get()).json().activity).toBeNull()
    await watch('s1',false)
    await watch()
    await turn('completed')
    for (const status of ['failed','interrupted','abandoned']) {
      await turn('running',status)
      await turn(status,status)
      await turn('completed',status)
    }
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(1)
  })

  test('unwatch, device preferences, revocation and account changes cancel queued sends',async () => {
    await watch()
    await turn('completed')
    await watch('s1',false)
    await watch()
    await drain()
    await turn('completed','turn2')
    await post('/device',{...device,completion_enabled:false})
    await drain()
    await post('/device',device)
    await turn('completed','turn3')
    await pool.query("UPDATE sessions SET archived_at=now() WHERE session_id='s1'")
    expect((await watch()).statusCode).toBe(404)
    await pool.query("UPDATE sessions SET archived_at=NULL WHERE session_id='s1'")
    expect((await get()).json().session_ids).toEqual([])
    await watch()
    await drain()
    await turn('completed','turn4')
    await registerDevice(pool,other,device.device_token,'ios')
    expect(await getDevicesByUser(pool,owner)).toEqual([])
    expect((await post('/activity-token',activity)).statusCode).toBe(403)
    await drain()
    expect(send.alert).not.toHaveBeenCalled()
    await pool.query("UPDATE sessions SET sync_stopped_at=now() WHERE session_id='s1'")
    expect((await watch()).statusCode).toBe(404)
    expect((await get()).json().session_ids).toEqual([])
    await watch('s2')
    await pool.query("DELETE FROM sessions WHERE session_id='s2'")
    expect((await get()).json().session_ids).toEqual([])
  })

  test('alert-only installations have per-device preferences, rechecked before sending',async () => {
    const alertOnly = { ...device,start_token:null,registration_key:null,live_enabled:false }
    expect((await post('/device',alertOnly)).statusCode).toBe(200)
    const second = { ...alertOnly,device_token:'ad'.repeat(32),installation_id:randomUUID(),completion_enabled:false,host_enabled:true }
    await registerDevice(pool,owner,second.device_token.toUpperCase(),'ios')
    expect((await post('/device',second)).statusCode).toBe(200)
    await watch()
    await turn('running')
    await drain()
    await turn('completed')
    await post('/device',{...second,completion_enabled:true})
    await drain()
    expect(send.alert).toHaveBeenCalledExactlyOnceWith(pool,device.device_token,'ios',expect.anything())
    expect(send.live).not.toHaveBeenCalled()
    expect(await getDevicesByUser(pool,owner)).toEqual(expect.arrayContaining([
      expect.objectContaining({device_token:second.device_token,host_enabled:true,failure_enabled:false}),
      expect.objectContaining({device_token:device.device_token,host_enabled:false,failure_enabled:false}),
    ]))
  })

  test('a locked-app token arriving after completion ends the outstanding activity',async () => {
    await watch()
    await turn('running')
    await drain()
    await turn('completed')
    await drain()
    await post('/activity-token',activity)
    await drain()
    expect(send.live.mock.calls.map(([a]) => a.event)).toEqual(['start','end'])
    expect(send.alert).toHaveBeenCalledTimes(1)
  })

  test('live-only installation aggregates phases, coalesces changes and ends on the last turn',async () => {
    await post('/device',{...device,device_token:null})
    expect((await watch('s2')).json().activity).toMatchObject({sessionID:'s2',running:1})
    await drain()
    expect(send.live).toHaveBeenCalledTimes(1)
    await watch()
    await turn('running')
    await turn('waiting_approval')
    const aggregate = {sessionID:'',running:1,waiting:1,phase:'approval'}
    expect((await get()).json().activity).toMatchObject(aggregate)
    await drain()
    expect(send.live).toHaveBeenCalledTimes(1)
    await post('/activity-token',activity)
    await drain()
    expect(send.live.mock.calls.at(-1)?.[0]).toMatchObject({event:'update',state:aggregate})
    await turn('waiting_approval')
    await drain()
    expect(send.live).toHaveBeenCalledTimes(2)
    await turn('completed')
    await drain()
    expect(send.live.mock.calls.at(-1)?.[0]).toMatchObject({event:'update',state:{sessionID:'s2',running:1,waiting:0}})
    await turn('completed','turn2','s2')
    await drain()
    expect(send.live.mock.calls.at(-1)?.[0]).toMatchObject({event:'end',state:{running:0,waiting:0,phase:'completed'}})
    expect(send.alert).not.toHaveBeenCalled()
  })

  test('past completions, normal process exit and a direct reconciliation never produce alerts',async () => {
    const log = vi.spyOn(console,'log').mockImplementation(()=>{})
    try {
      await turn('completed','historical')
      await watch()
      await turn('completed','historical')
      await emit('session_status',{status:'exited',exit_reason:'normal_exit'})
      await emit('session_status',{status:'completed'})
      await drain()
      expect(log).not.toHaveBeenCalled()
      expect(send.alert).not.toHaveBeenCalled()
      await watch('s2')
      await drain()
      await post('/activity-token',activity)
      await pool.query("UPDATE sessions SET status='completed' WHERE session_id='s2'")
      await drain()
      expect(send.live.mock.calls.at(-1)?.[0].event).toBe('end')
      expect(send.alert).not.toHaveBeenCalled()
    } finally { log.mockRestore() }
  })

  test('overlapping dispatch and closely spaced runs retain the correct watch generation',async () => {
    await watch()
    await turn('running')
    await drain()
    await post('/activity-token',{...activity,activity_token:null,dismissed:true})
    await turn('completed')
    await turn('running','next')
    expect((await get()).json().dismissed).toBe(false)
    await pool.query("UPDATE session_watch_installations SET next_send_at=now()")
    await Promise.all([drainSessionWatch(pool,send),drainSessionWatch(pool,send)])
    expect(send.alert).toHaveBeenCalledTimes(1)
    expect(send.live).toHaveBeenCalledTimes(2)
  })

  test('swiping away a card survives a settings refresh but only until all turns finish',async () => {
    await watch()
    await turn('running')
    await drain()
    await post('/activity-token',{...activity,activity_token:null,dismissed:true})
    await post('/device',device)
    expect((await get()).json().dismissed).toBe(true)
    expect((await get('other')).json().dismissed).toBe(false)
    await turn('waiting_question')
    await drain()
    expect(send.live).toHaveBeenCalledTimes(1)
    await turn('completed')
    await drain()
    expect(send.alert).toHaveBeenCalledTimes(1)
    await turn('running','new')
    await drain()
    expect(send.live).toHaveBeenCalledTimes(2)
  })

  test('category filters preserve older devices and all approval prompts',async () => {
    const log = vi.spyOn(console,'log').mockImplementation(()=>{})
    try {
      await registerDevice(pool,owner,'ff'.repeat(32),'ios')
      for (const [type,count] of [['daemon_offline',1],['session_status',1],['approval',2],['question',2],['session_completion',0]] as const) {
        log.mockClear()
        await notifyUser(pool,owner,{title:'',body:'',data:{type}})
        expect(log).toHaveBeenCalledTimes(count)
      }
    } finally {log.mockRestore()}
  })
})

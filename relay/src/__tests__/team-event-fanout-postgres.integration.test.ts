import type pg from 'pg'
import {beforeAll,afterAll,describe,test,expect,vi} from 'vitest'
import {Router} from '../router.js'
import {RealtimeOutboxRepository} from '../materialization/realtime-outbox.js'
import {TeamEventFanout} from '../team/event-fanout.js'
import {teamV2DatabaseEnabled,teamV2Pool,humanTeamFixture} from './fixtures/team-v2.js'
;(teamV2DatabaseEnabled?describe:describe.skip)('Team durable fanout (PostgreSQL)',()=>{
 let pool:pg.Pool
 beforeAll(async()=>{pool=await teamV2Pool()});afterAll(async()=>{if(pool){await pool.query('TRUNCATE users,daemons RESTART IDENTITY CASCADE');await pool.end()}})
 test('two Relay cursors independently recover committed events and replay after delivery failure',async()=>{
  const f=await humanTeamFixture(pool),a:string[]=[],b:string[]=[]
  const r1=new TeamEventFanout(pool,`r1-${f.key}`,async events=>{for (const e of events) if (e.team_session_id===f.session.id) a.push(e.id)})
  const r2=new TeamEventFanout(pool,`r2-${f.key}`,async events=>{for (const e of events) if (e.team_session_id===f.session.id) b.push(e.id)})
  const first=await f.send('first'),second=await f.send('second')
  // No NOTIFY listener is present: polling alone must recover the committed log.
  await r1.pollOnce(500);await r2.pollOnce(500)
  expect(a).toEqual([first.event.id,second.event.id]);expect(b).toEqual(a)
  await r1.pollOnce(500);expect(a).toHaveLength(2)
  const third=await f.send('third')
  const crash=new TeamEventFanout(pool,`r2-${f.key}`,async events=>{for (const e of events) if(e.team_session_id===f.session.id){b.push(e.id);throw new Error('commit-before-cursor crash')}})
  await expect(crash.pollOnce(500)).rejects.toThrow('crash')
  await r2.pollOnce(500)
  expect(b.filter(id=>id===third.event.id)).toHaveLength(2)
  expect(new Set(b)).toEqual(new Set([first.event.id,second.event.id,third.event.id]))
  expect((await pool.query(`SELECT COUNT(*)::int n FROM collaboration_calls WHERE team_session_id=$1`,[f.session.id])).rows[0].n).toBe(0)
 })
 test('same-node concurrent consumers serialize cursor updates and permission removal excludes the audience',async()=>{
  const f=await humanTeamFixture(pool),received:string[]=[],audiences:number[][]=[]
  const deliver=async(events:{id:string;team_session_id:string}[],db:pg.PoolClient)=>{
    const allowed=await f.service.authorizedParticipants([f.session.id],f.users,db)
    for (const event of events) if (event.team_session_id===f.session.id) {
      received.push(event.id)
      audiences.push([...(allowed.get(f.session.id) ?? [])])
    }
  }
  const first=new TeamEventFanout(pool,`same-${f.key}`,deliver),second=new TeamEventFanout(pool,`same-${f.key}`,deliver)
  const note=await f.send('concurrent')
  await f.service.removeParticipant({sessionId:f.session.id,actorUserId:f.users[0],userId:f.users[2],expectedRevision:1,requestId:'remove'})
  await Promise.all([first.pollOnce(500),second.pollOnce(500)])
  expect(received).toEqual([note.event.id]);expect(audiences[0]).not.toContain(f.users[2])
 })
 test('shares the realtime listener but wakes only the relevant job after commit',async()=>{
  const f=await humanTeamFixture(pool)
  const events=vi.fn(), commands=vi.fn(), realtime=vi.fn()
  const stop=await new RealtimeOutboxRepository(pool,{events,commands}).subscribe(realtime)
  const client=await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT pg_notify('team_private_commands','')")
    await client.query('ROLLBACK')
    await f.send('notify')
    await vi.waitFor(()=>expect(events).toHaveBeenCalledTimes(1))
    expect(commands).not.toHaveBeenCalled()
    await client.query("SELECT pg_notify('pocketctl_realtime','1')")
    await vi.waitFor(()=>expect(realtime).toHaveBeenCalledTimes(1))
    expect(events).toHaveBeenCalledTimes(1)
    const owner=f.users[1], daemon='d-'+f.key, session='s-'+f.key
    await pool.query(`INSERT INTO daemons(daemon_id,hostname,status,last_heartbeat,user_id)
      VALUES ($1,'remote','online',now(),$2)`,[daemon,owner])
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,control_mode,status)
      VALUES ($1,$2,$3,'codex','managed','waiting_question')`,[session,daemon,owner])
    const router=new Router(pool)
    try {
      const command={type:'question_reject' as const,session_id:session,request_id:'r-'+f.key}
      expect(await router.submitAttentionInboxInteraction(owner,command)).toEqual({accepted:true})
      await vi.waitFor(()=>expect(commands).toHaveBeenCalledTimes(1))
      expect(realtime).toHaveBeenCalledTimes(1)
      const send=vi.fn()
      ;(router as any).daemons.set(daemon,{ws:{readyState:1,send},userId:owner,daemonId:daemon})
      expect(await router.drainTeamPrivateCommands()).toBe(1)
      expect(JSON.parse(send.mock.calls[0][0])).toEqual(command)
      expect(await router.drainTeamPrivateCommands()).toBe(0)
    } finally { router.stop() }
  } finally {client.release(); await stop()}
 })

 test('journal delivery authorizes the current account, team, member and participant in a single call',async()=>{
   const f=await humanTeamFixture(pool)
   const router=new Router(pool,{teamSubscriptionAuthorizer:f.service})
   const events:any[]=[]
   const ws={readyState:1,send:(raw:string)=>events.push(JSON.parse(raw))} as any
   const authorize=vi.spyOn(f.service,'authorizedParticipants')
   const fan=new TeamEventFanout(pool,'live-'+f.key,(batch,db)=>router.broadcastTeamEvents(batch,db))
   const member=f.users[1]
   const subscribe=()=>router.handleClientMessage(ws,{type:'team_collaboration_subscribe',team_session_id:f.session.id})
   try {
     router.registerClient(ws,member)
     await subscribe()
     await f.send('first')
     await f.send('second')
     await fan.pollOnce(500)
     expect(authorize).toHaveBeenCalledTimes(1)
     expect(events.filter(frame=>frame.event).map(frame=>frame.event.content)).toEqual(['first','second'])
     events.length=0
     await f.send('must not leak')
     await pool.query('UPDATE users SET team_enabled=false WHERE id=$1',[member])
     await fan.pollOnce()
     expect(events).toEqual([{type:'team_collaboration_access_revoked',team_session_id:f.session.id}])
     await pool.query('UPDATE users SET team_enabled=true WHERE id=$1',[member])
     await pool.query("UPDATE collaboration_team_memberships SET role='viewer' WHERE team_id=$1 AND user_id=$2",[f.teamId,member])
     await pool.query("UPDATE collaboration_sessions SET state='archived' WHERE team_session_id=$1",[f.session.id])
     await subscribe()
     expect(events.at(-1)).toMatchObject({subscribed:true})
     const access=async()=> (await f.service.authorizedParticipants([f.session.id],f.users)).get(f.session.id)
     expect((await access())?.has(member)).toBe(true)
     await pool.query("UPDATE collaboration_team_memberships SET state='removed' WHERE team_id=$1 AND user_id=$2",[f.teamId,member])
     expect((await access())?.has(member)).toBe(false)
     await router.revalidateTeamSubscriptions()
     expect(events.at(-1)).toMatchObject({type:'team_collaboration_access_revoked'})
     await pool.query("UPDATE collaboration_teams SET state='dissolved' WHERE team_id=$1",[f.teamId])
     expect(await access()).toBeUndefined()
   } finally {router.stop()}
 })
})

import {randomUUID} from 'node:crypto'
import pg from 'pg'
import {beforeAll,afterAll,describe,test,expect,vi} from 'vitest'
import Fastify from 'fastify'
import type WebSocket from 'ws'
import {Router} from '../router.js'
import {registerTeamInteractionRoutes} from '../team/interaction-routes.js'
import {initTeamSchema} from '../team/schema.js'
import {createAttentionNotifier} from '../attention-inbox/notifier.js'
import {TeamEventFanout} from '../team/event-fanout.js'
import {TeamCallApprovalPolicies} from '../team/call-approval-policy.js'
import {TeamDispatchRepository} from '../team/dispatch-repository.js'
import {createAttentionProjectionWorker} from '../attention-inbox/projection-worker.js'
import {ensurePlatformStatisticsSchema} from '../platform-statistics/schema.js'
import {TeamInteractionService,recoverTeamPrivateResolutions} from '../team/interaction-service.js'
import {AttentionInboxRepository} from '../attention-inbox/repository.js'
import {AttentionInboxService} from '../attention-inbox/service.js'
import {teamV2DatabaseEnabled,teamV2Pool,humanTeamFixture} from './fixtures/team-v2.js'

async function claudeApprovalGroup(pool:pg.Pool) {
    const f=await humanTeamFixture(pool), owner=f.users[1], member=f.users[0]
    const daemon='d-'+f.key, native='n-'+f.key, offer='o-'+f.key
    await pool.query(`INSERT INTO daemons(daemon_id,hostname,status,user_id,agents,collaboration_capabilities)
      VALUES($1,'test','online',$2,'[{"type":"claude-code","manageable":true}]','["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_private_interactions_v2"]')`,[daemon,owner])
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status) VALUES($1,$2,$3,'claude-code','waiting_approval')`,[native,daemon,owner])
    await pool.query(`INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES($1,$2,$3,$4,'claude-code')`,[offer,f.teamId,owner,daemon])
    const group=await f.service.changeBinding({sessionId:f.session.id,actorUserId:member,offerId:offer,active:true,expectedRevision:1,requestId:'bind'})
    const sent=await f.service.appendMessage({sessionId:group.id,actorUserId:member,requestId:'dispatch',content:'test',targetMode:'offers',targetOfferIds:[offer],referenceEventId:null})
    await pool.query(`UPDATE collaboration_calls SET native_session_id=$2,state='accepted',dispatched_at=NOW() WHERE call_id=$1`,[sent.call_ids[0],native])
    return {f,owner,member,daemon,native,group,sent}
}
;(teamV2DatabaseEnabled?describe:describe.skip)('Team owner-private native Inbox view (PostgreSQL)',()=>{
 let pool:pg.Pool
 beforeAll(async()=>{
  pool=await teamV2Pool()
  // Other isolated suites can reset event identities while leaving this global cursor.
  await pool.query("UPDATE attention_projection_cursor SET last_event_id=0 WHERE projector_name='attention-inbox-v1' AND NOT EXISTS(SELECT 1 FROM events)")
 })
 afterAll(async()=>{if(pool){await pool.query('TRUNCATE users,daemons RESTART IDENTITY CASCADE');await pool.end()}})
 test('recovers a trusted native resolution skipped by an older worker without replaying its cursor',async()=>{
  const f=await humanTeamFixture(pool),owner=f.users[1],daemon=`rollback-${f.key}`,native=`native-${f.key}`,item=randomUUID()
  await pool.query(`INSERT INTO daemons(daemon_id,hostname,status,user_id) VALUES($1,'rollback','online',$2)`,[daemon,owner])
  await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,control_mode,status) VALUES($1,$2,$3,'claude-code','managed','idle')`,[native,daemon,owner])
  await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,title,context,allowed_actions,source_event_type) VALUES($1,$2,$3,$4,'rollback-request','claude-code','approval','open','Approval','{"team_native_request":true}','[{"id":"once"},{"id":"reject"}]','approval_request')`,[item,owner,daemon,native])
  const event=(await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved','{"request_id":"rollback-request","approved":false}') RETURNING id`,[native])).rows[0].id
  await pool.query(`UPDATE attention_projection_cursor SET last_event_id=$1 WHERE projector_name='attention-inbox-v1'`,[event])
  const repository=new AttentionInboxRepository(pool,'test-only')
  expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(1)
  expect((await pool.query(`SELECT state FROM attention_items WHERE item_id=$1`,[item])).rows[0].state).toBe('resolved')
  expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(0)
  expect(Number((await pool.query(`SELECT last_event_id FROM attention_projection_cursor WHERE projector_name='attention-inbox-v1'`)).rows[0].last_event_id)).toBe(Number(event))
 })
 test('recovers questions by exact kind and session after unmatched items and uses the first matching receipt',async()=>{
  const {owner,daemon,native}=await claudeApprovalGroup(pool)
  const repository=new AttentionInboxRepository(pool,'questions')
  await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,context,source_event_type)
    SELECT md5(n::text)::uuid,$1,$2,$3,'never-'||n,'claude-code','approval','open','{"team_native_request":true}','approval_request'
    FROM generate_series(1,60) n`,[owner,daemon,native])
  const item='ffffffff-ffff-ffff-ffff-ffffffffffff'
  await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,context,source_event_type)
    VALUES ($1,$2,$3,$4,'same','claude-code','question','result_unknown','{"team_native_request":true}','question_request')`,[item,owner,daemon,native])
  const other=(await claudeApprovalGroup(pool)).native
  await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES
    ($1,'approval_resolved','{"request_id":"same"}'),($2,'question_resolved','{"request_id":"same"}'),
    ($1,'question_resolved','{"request_id":"same-extra"}')`,[native,other])
  expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(0)
  const receipts=await pool.query(`INSERT INTO events(session_id,event_type,payload) VALUES
    ($1,'question_resolved','{"request_id":"same","rejected":true}'),
    ($1,'question_resolved','{"request_id":"same","rejected":false}') RETURNING id`,[native])
  expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(1)
  expect((await pool.query('SELECT state,resolution,resolution_event_id FROM attention_items WHERE item_id=$1',[item])).rows[0])
    .toEqual({state:'resolved',resolution:{source:'daemon',rejected:true},resolution_event_id:receipts.rows[0].id})
  expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(0)
 })
 test('links the same native request, excludes nonowners and closes Team access after removal',async()=>{
  const f=await humanTeamFixture(pool),owner=f.users[1],daemon=`d-${f.key}`,offer=`o-${f.key}`,item=randomUUID(),native=`n-${f.key}`
  await pool.query(`INSERT INTO daemons(daemon_id,hostname,status,user_id,agents,collaboration_capabilities) VALUES($1,'private','online',$2,'[{"type":"codex","manageable":true}]','["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_codex_context_idle_v1"]')`,[daemon,owner])
  await pool.query(`INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES($1,$2,$3,$4,'codex')`,[offer,f.teamId,owner,daemon])
  const session=await f.service.changeBinding({sessionId:f.session.id,actorUserId:f.users[0],offerId:offer,active:true,expectedRevision:1,requestId:'bind'})
  const message=await f.service.appendMessage({sessionId:session.id,actorUserId:f.users[0],requestId:'dispatch',content:'public request',targetMode:'offers',targetOfferIds:[offer],referenceEventId:null})
  await pool.query(`UPDATE collaboration_session_agent_bindings SET native_session_id=$2 WHERE team_session_id=$1`,[session.id,native])
  await pool.query(`UPDATE collaboration_calls SET native_session_id=$2,state='accepted' WHERE call_id=$1`,[message.call_ids[0],native])
  await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,title,context,allowed_actions,source_event_type)
    VALUES($1,$2,$3,$4,'native-private-request','codex','approval','open','Approval','{"command":"PRIVATE_E10"}','[{"id":"once"},{"id":"reject"}]','approval_request')`,[item,owner,daemon,native])
  // Another call reuses the native thread before the owner opens the conversation.
  await pool.query(`UPDATE collaboration_calls SET state='completed',finished_at=NOW() WHERE call_id=$1`,[message.call_ids[0]])
  const later=await f.service.appendMessage({sessionId:session.id,actorUserId:f.users[0],requestId:'later',content:'later',targetMode:'offers',targetOfferIds:[offer],referenceEventId:null})
  await pool.query(`UPDATE collaboration_calls SET native_session_id=$2,state='accepted' WHERE call_id=$1`,[later.call_ids[0],native])
  const submitAction=vi.fn(async()=>({outcome:'already_submitting',item:{},final:false}))
  const service=new TeamInteractionService(pool,{submitAction} as unknown as AttentionInboxService,new AttentionInboxRepository(pool))
  expect((await service.list(session.id,owner)).items[0]).toMatchObject({item_id:item,call_id:message.call_ids[0],request_id:'native-private-request',context:{command:'PRIVATE_E10'}})
  expect((await service.list(session.id,f.users[0])).items).toEqual([])
  await expect(service.submit({sessionId:session.id,userId:f.users[0],itemId:item,idempotencyKey:randomUUID(),expectedRevision:1,action:'once'})).rejects.toMatchObject({code:'team_not_found'})
  expect(submitAction).not.toHaveBeenCalled()
  const shared=JSON.stringify(await f.service.listEvents(session.id,f.users[0],0,100))
  expect(shared).not.toContain('PRIVATE_E10');expect(shared).not.toContain('native-private-request')
  expect(JSON.stringify((await pool.query(`SELECT j.* FROM team_event_journal j WHERE team_session_id=$1`,[session.id])).rows)).not.toContain('PRIVATE_E10')
  await f.service.removeParticipant({sessionId:session.id,actorUserId:f.users[0],userId:owner,expectedRevision:session.revision,requestId:'remove-owner'})
  await expect(service.list(session.id,owner)).rejects.toMatchObject({code:'team_not_found'})
  expect((await pool.query(`SELECT state FROM attention_items WHERE item_id=$1 AND user_id=$2`,[item,owner])).rows[0].state).toBe('open')
 })
 test('a Claude Channel progress observation refines the same closed approval for both roles',async()=>{
  vi.stubEnv('TEAM_COLLABORATION','on')
  vi.stubEnv('ATTENTION_INBOX_V1','on')
  try {
    const {owner,member,daemon,native,group,sent}=await claudeApprovalGroup(pool)
    const repository=new AttentionInboxRepository(pool,'channel-test')
    const worker=createAttentionProjectionWorker({pool,repository})
    const service=new TeamInteractionService(pool,{} as AttentionInboxService,repository)
    const storeEvent=async(type:string,payload:Record<string,unknown>)=>Number((await pool.query(
      'INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[native,type,payload])).rows[0].id)
    const skipThrough=(id:number)=>pool.query("UPDATE attention_projection_cursor SET last_event_id=$1 WHERE projector_name='attention-inbox-v1'",[id])
    for (const [index,mode] of ['live','frozen','missing'].entries()) {
      const request={type:'approval_request',request_id:randomUUID(),session_id:native,seq:index+1,approval_kind:'claude_channel',tool:'Read'}
      const id=await storeEvent(request.type,request)
      const notice=await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,request,1,id)
      const eventId=notice!.event.id
      const first=await storeEvent('approval_resolved',{request_id:request.request_id,reason:'claude_result_unconfirmed'})
      if (mode==='missing') await skipThrough(first)
      else await worker.runOnce()
      const expectState=async(state:'unknown'|'resolved')=>{
        const shared={created_at:expect.any(Date),event_id:eventId,call_id:sent.call_ids[0],provider:'claude-code',state}
        const memberView=await service.list(group.id,member)
        expect(memberView.items).toEqual([])
        expect(memberView.shared_approvals.find(row=>row.event_id===eventId)).toEqual(shared)
        const ownerView=await service.list(group.id,owner)
        if (mode==='missing') {
          expect(ownerView.shared_approvals.find(row=>row.event_id===eventId)).toEqual(shared)
          expect(ownerView.items.some(row=>row.request_id===request.request_id)).toBe(false)
        } else {
          expect(ownerView.items.find(row=>row.request_id===request.request_id)).toMatchObject({state:'resolved',shared_state:state,event_id:eventId})
        }
      }
      await expectState('unknown')
      const observed=await storeEvent('approval_resolved',{request_id:request.request_id,reason:'claude_progress_observed'})
      // Read between materialization and the projector, including a cursor
      // already advanced by a legacy worker over the observation.
      if (mode!=='live') await skipThrough(observed)
      await expectState('resolved')
      if (mode==='live') await worker.runOnce()
      else if (mode==='frozen') {
        expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(1)
        expect(await recoverTeamPrivateResolutions(pool,repository)).toBe(0)
      }
      await expectState('resolved')
      if (mode!=='missing') {
        const row=(await pool.query('SELECT state,resolution,resolution_event_id FROM attention_items WHERE session_id=$1 AND request_id=$2',[native,request.request_id])).rows[0]
        expect(row).toEqual({state:'resolved',resolution:{source:'daemon',reason:'claude_progress_observed'},resolution_event_id:String(observed)})
      }
    }
  } finally {vi.unstubAllEnvs()}
 },30_000)
 test('selects only ready grants and rotates between multiple active calls with a backlog',async()=>{
  vi.stubEnv('TEAM_COLLABORATION','on')
  vi.stubEnv('ATTENTION_INBOX_V1','on')
  const idle=await claudeApprovalGroup(pool), busy=await claudeApprovalGroup(pool), later=await claudeApprovalGroup(pool)
  try {
   const submitAction=vi.fn(async()=>({outcome:'submitted'}))
   const policies=new TeamCallApprovalPolicies(pool,{submitAction} as unknown as AttentionInboxService)
   const projection=createAttentionProjectionWorker({pool,repository:new AttentionInboxRepository(pool)})
   const dispatch=new TeamDispatchRepository(pool)
   for (const group of [idle,busy,later]) await policies.set(group.group.id,group.owner,group.sent.call_ids[0],'all',0)
   for (const [group,n] of [[busy,9],[later,1]] as const) {
    for (let seq=1;seq<=n;seq++) {
     const request={type:'approval_request',request_id:randomUUID(),session_id:group.native,seq,tool:'Read'}
     const result=await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[group.native,request.type,request])
     await dispatch.projectDaemonEvent(group.daemon,group.owner,request,1,Number(result.rows[0].id))
    }
   }
   while (await projection.runOnce()) { /* drain all fixture events */ }
   await pool.query("UPDATE team_call_approval_policies SET last_scan='2000-01-01' WHERE call_id=$1",[later.sent.call_ids[0]])
   expect(await policies.runOnce()).toBe(8)
   expect(await policies.runOnce()).toBe(1)
   expect((await pool.query('SELECT count(*)::int AS n FROM team_call_approval_attempts WHERE call_id=$1',[later.sent.call_ids[0]])).rows[0].n).toBe(1)
   expect(await policies.runOnce()).toBe(1)
   expect(await policies.runOnce()).toBe(0)
   expect(submitAction).toHaveBeenCalledTimes(10)
   expect((await pool.query('SELECT last_scan FROM team_call_approval_policies WHERE call_id=$1',[idle.sent.call_ids[0]])).rows[0].last_scan).toBeNull()
   // An enabled policy belongs to the receiver revision captured by its owner.
   const request={type:'approval_request',request_id:randomUUID(),session_id:idle.native,seq:1,tool:'Read'}
   const source=await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[idle.native,request.type,request])
   await dispatch.projectDaemonEvent(idle.daemon,idle.owner,request,1,Number(source.rows[0].id))
   await projection.runOnce()
   await pool.query('UPDATE collaboration_session_agent_bindings SET revision=revision+1 WHERE team_session_id=$1',[idle.group.id])
   expect(await policies.runOnce()).toBe(0)
   expect(submitAction).toHaveBeenCalledTimes(10)
   await policies.set(idle.group.id,idle.owner,idle.sent.call_ids[0],'all',1)
   expect(await policies.runOnce()).toBe(1)
   expect(submitAction).toHaveBeenCalledTimes(11)
  } finally {
   await pool.query("UPDATE team_call_approval_policies SET mode='off' WHERE call_id=ANY($1::text[])",[[idle,busy,later].map(g=>g.sent.call_ids[0])])
   vi.unstubAllEnvs()
  }
 },30_000)
 test('wakes on the second committed half in either order, and on a policy enabled over pending work',async()=>{
  vi.stubEnv('TEAM_COLLABORATION','on')
  vi.stubEnv('ATTENTION_INBOX_V1','on')
  const {f,owner,daemon,native,group,sent}=await claudeApprovalGroup(pool)
  const repository=new AttentionInboxRepository(pool)
  const projection=createAttentionProjectionWorker({pool,repository})
  const submitAction=vi.fn(async()=>({outcome:'submitted'}))
  const policies=new TeamCallApprovalPolicies(pool,{submitAction} as unknown as AttentionInboxService)
  const scans=vi.spyOn(policies,'runOnce')
  const dispatch=new TeamDispatchRepository(pool)
  const fanout=new TeamEventFanout(pool,'approval-scheduler-'+f.key,async events=>events.forEach(event=>policies.onTeamEvent(event)))
  const notifier=createAttentionNotifier({pool,loadItem:async(user,id,rev)=>{
   const item=await repository.getItem(user,id,rev)
   policies.onInboxChange(item)
   return item
  },broadcast:()=>{}})
  const scannedAfter=async(count:number)=>vi.waitFor(()=>{
   expect(scans.mock.settledResults.slice(count).some(result=>result.type==='fulfilled')).toBe(true)
  },{timeout:3000,interval:10})
  try {
   await policies.set(group.id,owner,sent.call_ids[0],'all',0)
   await fanout.pollOnce()
   await notifier.start()
   policies.start()
   await scannedAfter(0)
   for (const [index,first] of ['notice','item','policy'].entries()) {
    if (first==='policy') await policies.set(group.id,owner,sent.call_ids[0],'off',1)
    const request={type:'approval_request',request_id:randomUUID(),session_id:native,seq:index+1,tool:'Read'}
    const source=await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[native,request.type,request])
    const notice=async()=>{
     await dispatch.projectDaemonEvent(daemon,owner,request,1,Number(source.rows[0].id))
     await fanout.pollOnce()
    }
    const before=scans.mock.calls.length
    if (first==='notice') await notice()
    else await projection.runOnce()
    await scannedAfter(before)
    expect(submitAction).toHaveBeenCalledTimes(index)
    if (first==='notice') await projection.runOnce()
    else await notice()
    if (first==='policy') {
     await scannedAfter(before+1)
     expect(submitAction).toHaveBeenCalledTimes(index)
     await policies.set(group.id,owner,sent.call_ids[0],'all',2)
    }
    await vi.waitFor(()=>expect(submitAction).toHaveBeenCalledTimes(index+1),{timeout:3000,interval:10})
   }
  } finally {
   await policies.stop();await notifier.stop()
   await pool.query("UPDATE team_call_approval_policies SET mode='off' WHERE call_id=$1",[sent.call_ids[0]])
   vi.unstubAllEnvs()
  }
 },30_000)
 test('call owner grants cover existing and future native requests, stop, quotas and final receipts',async()=>{
  vi.stubEnv('TEAM_COLLABORATION','on')
  vi.stubEnv('ATTENTION_INBOX_V1','on')
  const app=Fastify()
  try {
   const {owner,member,daemon,native,group,sent}=await claudeApprovalGroup(pool)
   const call=sent.call_ids[0], router=new Router(pool)
   app.addHook('onClose',async()=>router.stop())
   const forwarded: Record<string,unknown>[]=[]
   ;(router as any).daemons.set(daemon,{ws:{readyState:1,bufferedAmount:0,send:(raw:string)=>forwarded.push(JSON.parse(raw))},daemonId:daemon,userId:owner,lastHeartbeatAt:Date.now(),collaborationCapabilities:['team_private_interactions_v2']})
   const repository=new AttentionInboxRepository(pool,'scope-test'), projection=createAttentionProjectionWorker({pool,repository})
   const inbox=new AttentionInboxService({mode:'on',repository,router})
   const service=new TeamInteractionService(pool,inbox,repository)
   registerTeamInteractionRoutes(app,{service,enabled:()=>true,verifyAccessToken:async token=>({userId:token==='owner'?owner:member})})
   const route='/api/team/sessions/'+group.id+'/interactions'
   const set=(mode:string,revision:number,token='owner')=>app.inject({method:'POST',url:route+'/calls/'+call+'/policy',headers:{authorization:'Bearer '+token},payload:{mode,expected_revision:revision}})
   let seq=0
   async function add(tool:string) {
    const request={type:'approval_request',request_id:randomUUID(),session_id:native,seq:++seq,tool,input:{query:'test'}}
    const source=(await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[native,request.type,request])).rows[0].id
    await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,request,1,Number(source))
    await projection.runOnce()
    return request.request_id
   }
   const first=await add('WebSearch'), second=await add('Read')
   expect((await set('all',0,'member')).statusCode).toBe(404)
   const expectIdlePoll = async () => {
    const queries = vi.spyOn(pg.Client.prototype, 'query')
    try {
     await service.policies.runOnce()
     expect(queries.mock.calls.map(args => args[0])).toEqual([
      expect.objectContaining({name:'team-approval-ready-calls-v1'}),
     ])
    } finally { queries.mockRestore() }
   }
   await expectIdlePoll()
   expect(forwarded).toHaveLength(0)
   expect((await set('search',0)).statusCode).toBe(200)
   await Promise.all([service.policies.runOnce(),service.policies.runOnce()])
   expect(forwarded.map(x=>x.request_id)).toEqual([first])
   await expectIdlePoll() // the remaining open Read item does not match search
   const snapshot=await service.list(group.id,owner)
   expect(snapshot.approval_calls?.[0]).toMatchObject({mode:'search',remaining:19,approved:0})
   expect(snapshot.items.find(i=>i.request_id===first)).toMatchObject({shared_state:'submitting'})
   expect((await set('all',0)).statusCode).toBe(409)
   expect((await set('all',1)).statusCode).toBe(200)
   await service.policies.runOnce()
   expect(forwarded.map(x=>x.request_id)).toEqual([first,second])
   await expectIdlePoll() // active unlimited grant, existing requests already handled
   const later=await add('Write')
   // The reservation and its key survive a process loss before native admission.
   const interrupted=new TeamCallApprovalPolicies(pool,{submitAction:async()=>{throw Error('worker interrupted')}} as unknown as AttentionInboxService)
   await expect(interrupted.runOnce()).rejects.toThrow('worker interrupted')
   // A reserved item whose public source link is gone cannot be authorized.
   // Leave its quota and identity available if the exact source is restored.
   const link=(await pool.query(`SELECT e.event_id,e.native_source_event_id FROM collaboration_events e JOIN attention_items i
     ON i.source_event_id=e.native_source_event_id WHERE e.call_id=$1 AND i.request_id=$2`,[call,later])).rows[0]
   await pool.query('UPDATE collaboration_events SET native_source_event_id=NULL WHERE event_id=$1',[link.event_id])
   await expectIdlePoll()
   await pool.query('UPDATE collaboration_events SET native_source_event_id=$2 WHERE event_id=$1',[link.event_id,link.native_source_event_id])
   const restarted=new TeamCallApprovalPolicies(pool,inbox)
   await Promise.all([service.policies.runOnce(),restarted.runOnce()])
   expect(forwarded.map(x=>x.request_id)).toEqual([first,second,later])
   await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved',$2)",[native,{request_id:first,approved:true}])
   await projection.runOnce()
   expect((await service.list(group.id,owner)).items.find(i=>i.request_id===first)).toMatchObject({auto_state:'sent',shared_state:'allowed'})
   expect((await service.list(group.id,member)).shared_approvals.some(a=>a.automatic && a.state==='allowed')).toBe(true)
   expect((await set('off',2)).statusCode).toBe(200)
   await add('WebSearch')
   await expectIdlePoll()
   expect(forwarded).toHaveLength(3)
   expect((await set('search',3)).statusCode).toBe(200)
   await pool.query("UPDATE team_call_approval_policies SET expires_at=now()-interval '1 second' WHERE call_id=$1",[call])
   await expectIdlePoll()
   expect(forwarded).toHaveLength(3)
   expect((await set('search',4)).statusCode).toBe(200)
   await pool.query('UPDATE team_call_approval_policies SET remaining=1 WHERE call_id=$1',[call])
   await add('WebSearch')
   await Promise.all([service.policies.runOnce(),service.policies.runOnce()])
   await service.policies.runOnce()
   expect(forwarded).toHaveLength(4)
   expect((await service.list(group.id,owner)).approval_calls?.[0]).toMatchObject({mode:'off',remaining:0})
   // A worker can restart after dispatch but before marking the reservation sent.
   // Exhausted quota must admit the reserved attempt and reuse its durable receipt.
   const restored = await pool.query(`UPDATE team_call_approval_attempts SET state='reserved'
     WHERE call_id=$1 AND policy_revision=5 AND state='sent' RETURNING item_id`, [call])
   expect(restored.rowCount).toBe(1)
   await new TeamCallApprovalPolicies(pool,inbox).runOnce()
   const recovered = await pool.query('SELECT state FROM team_call_approval_attempts WHERE item_id=$1', [restored.rows[0].item_id])
   expect(recovered.rows[0].state).toBe('sent')
   expect(forwarded).toHaveLength(4)
   expect((await set('all',5)).statusCode).toBe(200)
   await pool.query("UPDATE collaboration_calls SET state='completed',finished_at=now() WHERE call_id=$1",[call])
   expect((await set('all',6)).statusCode).toBe(404)
   await expectIdlePoll()
   expect(forwarded).toHaveLength(4)
  } finally {await app.close();vi.unstubAllEnvs()}
 },30_000)
 test('an owner can approve from the group and the native session using the real projection and routing transactions',async()=>{
  vi.stubEnv('TEAM_COLLABORATION','on')
  vi.stubEnv('ATTENTION_INBOX_V1','on')
  vi.stubEnv('TEAM_PRIVATE_INTERACTIONS_V2','')
  vi.stubEnv('PLATFORM_STATS_ENABLED','true')
  const app=Fastify()
  try {
    await ensurePlatformStatisticsSchema(pool,process.env,{migrate:true})
    const {f,owner,member,daemon,native,group,sent}=await claudeApprovalGroup(pool)

    expect((await f.service.listCalls(group.id,owner))[0]).not.toHaveProperty('native_session_id')
    expect((await f.service.listCalls(group.id,owner,true))[0].native_session_id).toBe(native)
    expect((await f.service.listCalls(group.id,member,true))[0].native_session_id).toBeNull()
    const router=new Router(pool)
    app.addHook('onClose',async()=>router.stop())
    const forwarded: Record<string,unknown>[]=[]
    const socket={readyState:1,bufferedAmount:0,send:(data:string)=>forwarded.push(JSON.parse(data))}
    ;(router as any).daemons.set(daemon,{ws:socket,daemonId:daemon,userId:owner,lastHeartbeatAt:Date.now(),collaborationCapabilities:['team_private_interactions_v2']})
    const repository=new AttentionInboxRepository(pool,'test-secret')
    const projection=createAttentionProjectionWorker({pool,repository})
    const inbox=new AttentionInboxService({mode:'on',repository,router,requestHashSecret:'test-secret'})
    registerTeamInteractionRoutes(app,{service:new TeamInteractionService(pool,inbox,repository),enabled:()=>true,
      verifyAccessToken:async token=>({userId:token==='owner'?owner:token==='participant'?f.users[2]:member})})
    const url='/api/team/sessions/'+group.id+'/interactions'
    const request={type:'approval_request',tool:'Read',request_id:randomUUID(),session_id:native,seq:1}
    const id=(await pool.query('INSERT INTO events(session_id,event_type,payload) VALUES($1,$2,$3) RETURNING id',[native,request.type,request])).rows[0].id
    const notice=await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,request,1,Number(id))
    expect(notice?.event).toMatchObject({kind:'status',content:'waiting_owner',call_id:sent.call_ids[0]})
    const memberHeaders={authorization:'Bearer member'}
    const readAsMember=async()=>(await app.inject({url,headers:memberHeaders})).json()
    const publicApproval={created_at:expect.any(String),event_id:notice!.event.id,call_id:sent.call_ids[0],provider:'claude-code'}
    // The member arrives before either the owner's GET or the Inbox projection.
    expect(await readAsMember()).toEqual({approval_groups_v1:true,items:[],private_cursor:'',shared_approvals:[{...publicApproval,state:'pending'}]})
    await projection.runOnce()
    const headers={authorization:'Bearer owner'}
    const ownerItems=(await app.inject({url,headers})).json().items
    expect(ownerItems).toHaveLength(1)
    expect(ownerItems[0]).toMatchObject({event_id:publicApproval.event_id,call_id:sent.call_ids[0],request_id:request.request_id,state:'open',shared_state:'pending'})
    expect((await app.inject({url,headers})).json().shared_approvals).toEqual([])
    expect((await app.inject({url,headers:{authorization:'Bearer member'}})).json().items).toEqual([])
    const action={method:'POST' as const,url:url+'/'+ownerItems[0].item_id+'/actions',
      headers:{...headers,'idempotency-key':randomUUID()},payload:{action_id:'once',expected_revision:ownerItems[0].revision}}
    expect((await app.inject({...action,headers:{...memberHeaders,'idempotency-key':randomUUID()}})).statusCode).toBe(404)
    expect(forwarded).toHaveLength(0)
    expect((await app.inject(action)).statusCode).toBe(202)
    expect((await readAsMember()).shared_approvals).toEqual([{...publicApproval,state:'submitting'}])
    expect((await app.inject(action)).statusCode).toBe(202)
    expect(forwarded).toEqual([{type:'approval_response',action:'once',request_id:request.request_id,session_id:native}])
    await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved',$2)",[native,{request_id:request.request_id,approved:true}])
    expect((await readAsMember()).shared_approvals).toEqual([{...publicApproval,state:'allowed'}])
    expect((await app.inject({url,headers})).json().items[0]).toMatchObject({state:'submitting',shared_state:'allowed'})
    await projection.runOnce()
    expect((await app.inject({url,headers})).json().items[0]).toMatchObject({state:'resolved',shared_state:'allowed',resolution:{approved:true}})
    expect((await readAsMember()).shared_approvals).toEqual([{...publicApproval,state:'allowed'}])

    // An older worker skipped two approvals while Team-private projection was disabled.
    const missedOpen = {...request, request_id:randomUUID(), seq:2}
    const missedClosed = {...request, request_id:randomUUID(), seq:3}
    const legacyEvents: string[] = []
    for (const oldRequest of [missedOpen, missedClosed]) {
      const source = (await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_request',$2) RETURNING id",[native,oldRequest])).rows[0]
      await pool.query(`INSERT INTO event_inbox(user_id,daemon_id,daemon_generation,seq,dedup_key,session_id,event_type,priority_class,payload,materialized_event_id)
        VALUES($1,$2,1,$3,$4,$5,'approval_request',0,$6,$7)`,[owner,daemon,oldRequest.seq,oldRequest.request_id,native,oldRequest,source.id])
      // Legacy notice has transport identity and no native source ID until startup reconciles it.
      const notice = await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,oldRequest,1)
      legacyEvents.push(notice!.event.id)
    }
    const lastEvent = (await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved',$2) RETURNING id",
      [native,{request_id:missedClosed.request_id,approved:false}])).rows[0]
    await pool.query("UPDATE attention_projection_cursor SET last_event_id=$1 WHERE projector_name='attention-inbox-v1'",[lastEvent.id])
    await initTeamSchema(pool)
    expect((await app.inject({url,headers:{authorization:'Bearer member'}})).json().items).toEqual([])
    expect((await readAsMember()).shared_approvals).toEqual([
      {...publicApproval,event_id:legacyEvents[1],state:'rejected'},
      {...publicApproval,event_id:legacyEvents[0],state:'pending'}, {...publicApproval,state:'allowed'}])
    const recoveredView=(await app.inject({url,headers})).json()
    expect(recoveredView.shared_approvals).toEqual([{...publicApproval,event_id:legacyEvents[1],state:'rejected'}])
    const recovered = recoveredView.items
    expect(recovered.map((item:any)=>item.request_id)).toEqual([missedOpen.request_id,request.request_id])
    expect(recovered[0]).toMatchObject({state:'open', call_id:sent.call_ids[0]})
    expect((await app.inject({url,headers})).json().items[0].item_id).toBe(recovered[0].item_id)
    expect(forwarded).toHaveLength(1)
    await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved',$2)",
      [native,{request_id:missedOpen.request_id,approved:false}])
    await projection.runOnce()

    // Real wire receipts for Hook and Channel, with multiple notices on one call.
    const pairs = [
      {kind:'', receipt:{},state:'rejected'}, // Hook approved=false omitted by Go
      {kind:'', receipt:{rejected:true},state:'rejected'},
      {kind:'', receipt:{reason:'timed_out'},state:'timed_out'},
      {kind:'', receipt:{reason:'hook_disconnected'},state:'resolved'},
      {kind:'claude_channel',receipt:{reason:'claude_progress_observed'},state:'resolved'},
      {kind:'claude_channel',receipt:{reason:'channel_write_failed'},state:'unknown'},
      {kind:'claude_channel',receipt:{},state:'resolved'},
    ]
    const checked: string[]=[]
    for (const [index,pair] of pairs.entries()) {
      const event = {...request, request_id:randomUUID(), seq:index+4, approval_kind:pair.kind}
      const source=(await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_request',$2) RETURNING id",[native,event])).rows[0]
      const notice=await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,event,1,Number(source.id))
      checked.push(notice!.event.id)
      await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_resolved',$2)",[native,{request_id:event.request_id,...pair.receipt}])
    }
    await projection.runOnce()
    const expires={...request,request_id:randomUUID(),seq:100}
    const expiresSource=(await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_request',$2) RETURNING id",[native,expires])).rows[0]
    const expiresNotice=await new TeamDispatchRepository(pool).projectDaemonEvent(daemon,owner,expires,1,Number(expiresSource.id))
    await projection.runOnce()
    await pool.query("UPDATE sessions SET status='exited' WHERE session_id=$1",[native])
    await pool.query("UPDATE sessions SET status='idle' WHERE session_id=$1",[native])
    const ownerView=(await app.inject({url,headers})).json()
    const memberView=await readAsMember()
    expect(ownerView.items.find((item:any)=>item.event_id===expiresNotice!.event.id)?.shared_state).toBe('expired')
    expect(memberView.shared_approvals.find((item:any)=>item.event_id===expiresNotice!.event.id)).toEqual({...publicApproval,event_id:expiresNotice!.event.id,state:'expired'})
    for (const [index,pair] of pairs.entries()) {
      expect(ownerView.items.find((item:any)=>item.event_id===checked[index])?.shared_state).toBe(pair.state)
      expect(memberView.shared_approvals.find((item:any)=>item.event_id===checked[index])).toEqual({...publicApproval,event_id:checked[index],state:pair.state})
    }
    const thirdHeaders={authorization:'Bearer participant'}
    expect((await app.inject({url,headers:thirdHeaders})).json()).toEqual(memberView)
    await f.service.removeParticipant({sessionId:group.id,actorUserId:member,userId:f.users[2],expectedRevision:group.revision,requestId:'revoke'})
    expect((await app.inject({url,headers:thirdHeaders})).statusCode).toBe(404)
    // The native thread can outlive its Team call. Later personal requests stay personal.
    await pool.query("UPDATE collaboration_calls SET state='completed',finished_at=NOW() WHERE call_id=$1",[sent.call_ids[0]])
    const personalRequest = {...request, request_id:randomUUID()}
    await pool.query("INSERT INTO events(session_id,event_type,payload) VALUES($1,'approval_request',$2)",[native,personalRequest])
    await projection.runOnce()
    expect((await app.inject({url,headers})).json().items).toEqual(ownerView.items)
    expect(await readAsMember()).toEqual(memberView)
    const nativeMessage={type:'approval_response',request_id:personalRequest.request_id,session_id:native,action:'reject'}
    const personal={readyState:1,send:vi.fn()} as unknown as WebSocket
    router.registerClient(personal,owner)
    try {
      await router.handleClientMessage(personal,nativeMessage)
      expect(forwarded).toEqual([expect.objectContaining({action:'once'}),nativeMessage])
      const facts=await pool.query("SELECT count(*) FROM platform_statistics_facts WHERE session_id=$1 AND kind='human'",[native])
      expect(Number(facts.rows[0].count)).toBe(2)
    } finally {router.unregisterClient(personal)}
  } finally {await app.close();vi.unstubAllEnvs()}
 },30_000)

})

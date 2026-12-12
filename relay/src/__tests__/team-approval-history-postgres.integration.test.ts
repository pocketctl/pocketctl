import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import Fastify from 'fastify'
import type pg from 'pg'
import { afterAll,beforeAll,describe,expect,test } from 'vitest'
import { AttentionInboxRepository } from '../attention-inbox/repository.js'
import type { AttentionInboxService } from '../attention-inbox/service.js'
import { registerTeamInteractionRoutes } from '../team/interaction-routes.js'
import { TeamInteractionService } from '../team/interaction-service.js'
import { teamV2DatabaseEnabled,teamV2Pool,humanTeamFixture } from './fixtures/team-v2.js'

;(teamV2DatabaseEnabled ? describe : describe.skip)('Team approval history cursor (PostgreSQL)',()=>{
  let pool: pg.Pool
  const app=Fastify()
  const queries:string[]=[]
  beforeAll(async()=>{
    pool=await teamV2Pool()
    const tracked={connect:async()=>{
      const db=await pool.connect()
      return new Proxy(db,{get(target,field) {
        if(field==='query') return (sql:string|pg.QueryConfig,params?:unknown[])=>{
          queries.push(typeof sql==='string' ? sql : sql.text)
          return typeof sql==='string' ? target.query(sql,params) : target.query(sql)
        }
        return Reflect.get(target,field)
      }})
    }} as pg.Pool
    const service=new TeamInteractionService(tracked,{} as AttentionInboxService,new AttentionInboxRepository(pool,'history-test'))
    registerTeamInteractionRoutes(app,{service,enabled:()=>true,verifyAccessToken:async token=>({userId:Number(token)})})
  })
  afterAll(async()=>{await app.close();await pool?.end()})

  test('bounded pages and polls, out-of-order commit, late receipt, redaction, removals and revocation', async()=>{
    const f=await humanTeamFixture(pool)
    const [member,owner]=f.users, native='n-'+f.key, daemon='d-'+f.key, offer='o-'+f.key
    await pool.query(`INSERT INTO daemons(daemon_id,hostname,status,user_id,agents,collaboration_capabilities) VALUES($1,'fixture','online',$2,
      '[{"type":"claude-code","manageable":true}]','["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_private_interactions_v2"]')`,[daemon,owner])
    await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status) VALUES($1,$2,$3,'claude-code','idle')",[native,daemon,owner])
    await pool.query("INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES($1,$2,$3,$4,'claude-code')",[offer,f.teamId,owner,daemon])
    const group=await f.service.changeBinding({sessionId:f.session.id,actorUserId:member,offerId:offer,active:true,expectedRevision:1,requestId:'bind'})
    const message=await f.service.appendMessage({sessionId:group.id,actorUserId:member,requestId:'dispatch',content:'test',targetMode:'offers',targetOfferIds:[offer],referenceEventId:null})
    const call=message.call_ids[0]
    await pool.query("UPDATE collaboration_calls SET native_session_id=$2,state='accepted',dispatched_at=NOW() WHERE call_id=$1",[call,native])
    const event=(n:number)=>f.key+'-'+n
    const seed=async(first:number,last:number)=>{
      await pool.query(`WITH requests AS (
        INSERT INTO events(session_id,event_type,payload)
        SELECT $1,'approval_request',jsonb_build_object('request_id',n::text,'tool','Read') FROM generate_series($2::int,$3::int) n
        RETURNING id,payload
      ) INSERT INTO collaboration_events(event_id,event_seq,team_session_id,call_id,author_offer_id,kind,content,native_source_event_id)
        SELECT $4||'-'||(payload->>'request_id'),100+(payload->>'request_id')::int,$5,$6,$7,'status','waiting_owner',id FROM requests`,
        [native,first,last,f.key,group.id,call,offer])
      await pool.query(`INSERT INTO events(session_id,event_type,payload)
        SELECT $1,'approval_resolved',jsonb_build_object('request_id',n::text,'approved',true) FROM generate_series($2::int,$3::int)n WHERE n>=4`,
        [native,first,last])
    }
    const request=async(user:number,query:string)=>{
      const result=await app.inject({url:`/api/team/sessions/${group.id}/interactions?${query}`,headers:{authorization:'Bearer '+user}})
      expect(result.statusCode,result.body).toBe(200)
      return result.json()
    }
    const get=(user:number,params='')=>request(user,'sync=1&limit=100'+params)
    const after=(user:number,cursor:string)=>get(user,'&after='+encodeURIComponent(cursor))
    await seed(1,100)
    // A historical open approval stays actionable on the head even when the
    // latest chronological hundred no longer include its waiting notice.
    const item=randomUUID()
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,context,source_event_type,source_event_id)
      SELECT $1,$2,$3,$4,'2','claude-code','approval','open','{"tool":"Read","secret":"owner only"}','approval_request',native_source_event_id
      FROM collaboration_events WHERE event_id=$5`,[item,owner,daemon,native,event(2)])
    const timeIdle=async()=>{
      let head=await get(member)
      const start=performance.now()
      for(let i=0;i<12;i++) {
        queries.length=0
        head=await after(member,head.sync_cursor)
        expect(queries.join(' ')).not.toMatch(/attention_items|FROM collaboration_events|native_source_event_id|INSERT INTO/i)
        expect(queries.length).toBeLessThanOrEqual(8)
        expect(head).toMatchObject({items:[],shared_approvals:[]})
        expect(head).not.toHaveProperty('reset_required')
      }
      return (performance.now()-start)/12
    }
    const small=await timeIdle()
    await seed(101,600)
    await pool.query('ANALYZE team_interaction_changes')
    const large=await timeIdle()
    process.stdout.write(`Team approval GET mean ms (12 idle polls): 100 notices ${small.toFixed(2)}, 600 notices ${large.toFixed(2)}, ${queries.length} statements/poll\n`)
    const head=await get(member)
    expect(head.shared_approvals.map((n:{event_id:string})=>n.event_id)).toContain(event(2))
    expect(JSON.stringify(head)).not.toContain('owner only')
    expect(head.shared_approvals[0].event_id).toBe(event(600))
    let page=head;const loaded=new Set<string>()
    do {
      for (const n of page.shared_approvals) loaded.add(n.event_id)
      if (!page.next_before) break
      page=await get(member,'&before='+page.next_before)
      expect(page.shared_approvals.length).toBeLessThanOrEqual(100)
    } while (true)
    expect(loaded.size).toBe(600)
    const ownerHead=await get(owner)
    expect(ownerHead.items).toEqual([expect.objectContaining({item_id:item,event_id:event(2),context:expect.objectContaining({secret:'owner only'})})])
    queries.length=0
    const idleOwner=await after(owner,ownerHead.sync_cursor)
    expect(idleOwner).toMatchObject({items:[],shared_approvals:[]})
    expect(idleOwner).not.toHaveProperty('approval_calls')
    expect(queries.join(' ')).not.toMatch(/attention_items|FROM collaboration_events|native_source_event_id|INSERT INTO/i)
    expect(queries.some(sql=>sql.includes('team_call_approval_policies'))).toBe(true)
    // A restricted lifecycle writer can dirty the public projection without
    // privileges to inspect the index or attach its privileged trigger elsewhere.
    const canCreateRole=(await pool.query('SELECT rolsuper OR rolcreaterole AS allowed FROM pg_roles WHERE rolname=current_user')).rows[0].allowed
    if (canCreateRole) {
      const writer=await pool.connect()
      try {
        await writer.query('BEGIN')
        await writer.query('CREATE ROLE team_history_test_writer')
        await writer.query('GRANT UPDATE(title),SELECT(item_id) ON attention_items TO team_history_test_writer')
        await writer.query('SET LOCAL ROLE team_history_test_writer')
        expect((await writer.query(`SELECT has_table_privilege('team_interaction_changes','SELECT') AS can_read,
          has_function_privilege('track_team_interaction_item()','EXECUTE') AS can_attach`)).rows[0])
          .toEqual({can_read:false,can_attach:false})
        await writer.query("UPDATE attention_items SET title='changed by lifecycle' WHERE item_id=$1",[item])
        await writer.query('RESET ROLE')
        expect((await writer.query(`SELECT kind FROM team_interaction_changes WHERE team_session_id=$1 AND changed_xid=txid_current()
          ORDER BY kind`,[group.id])).rows).toEqual([{kind:'event'},{kind:'item'}])
      } finally {await writer.query('ROLLBACK');writer.release()}
    }
    const legacyStart=performance.now()
    for(let i=0;i<6;i++) await request(member,'limit=600')
    process.stdout.write(`Team approval GET mean ms (6 legacy 600-notice polls): ${((performance.now()-legacyStart)/6).toFixed(2)}\n`)
    const callsBefore=await pool.query(`SELECT count(*) AS n,max(changed_xid) AS last FROM team_interaction_changes WHERE team_session_id=$1`,[group.id])
    await pool.query(`INSERT INTO events(session_id,event_type,payload) SELECT $1,'agent_text',jsonb_build_object('text',n::text) FROM generate_series(1,100)n`,[native])
    expect((await pool.query(`SELECT count(*) AS n,max(changed_xid) AS last FROM team_interaction_changes WHERE team_session_id=$1`,[group.id])).rows).toEqual(callsBefore.rows)
    const autoItem=randomUUID()
    await pool.query(`INSERT INTO attention_items(item_id,user_id,daemon_id,session_id,request_id,provider,kind,state,resolution,source_event_type,source_event_id)
      SELECT $1,$2,$3,$4,'4','claude-code','approval','resolved','{"source":"daemon","approved":true}','approval_request',native_source_event_id
      FROM collaboration_events WHERE event_id=$5`,[autoItem,owner,daemon,native,event(4)])
    await pool.query("INSERT INTO team_call_approval_attempts(item_id,call_id,policy_revision,item_revision,state) VALUES($1,$2,1,1,'sent')",[autoItem,call])
    const automatic=await after(owner,ownerHead.sync_cursor)
    expect(automatic.approval_calls).toEqual([expect.objectContaining({call_id:call,approved:1})])
    await pool.query(`UPDATE attention_items SET resolution='{"source":"daemon","rejected":true}' WHERE item_id=$1`,[autoItem])
    const corrected=await after(owner,automatic.sync_cursor)
    expect(corrected.approval_calls).toEqual([expect.objectContaining({call_id:call,approved:0})])
    await pool.query('DELETE FROM attention_items WHERE item_id=$1',[autoItem])
    const memberBaseline=await after(member,head.sync_cursor)
    expect(memberBaseline).not.toHaveProperty('approval_calls')
    const old=await request(member,'limit=2')
    expect(old).not.toHaveProperty('sync_cursor')
    expect(old.shared_approvals).toHaveLength(3)
    expect(await after(owner,head.sync_cursor)).toMatchObject({items:[],reset_required:true})
    expect(await after(member,'broken')).toMatchObject({reset_required:true})
    const invalid=await app.inject({url:`/api/team/sessions/${group.id}/interactions?sync=1&after=a&before=b`,headers:{authorization:'Bearer '+member}})
    expect(invalid.statusCode).toBe(400)
    // A native source can be published independently into two Team sessions.
    // Only each session's own notice ID may appear in its member's cursor stream.
    const second=await f.service.createSession({teamId:f.teamId,actorUserId:member,title:'Second conversation',
      taskId:null,offerIds:[],participantUserIds:[owner],requestId:'second'})
    const binding=await f.service.changeBinding({sessionId:second.id,actorUserId:member,offerId:offer,active:true,expectedRevision:1,requestId:'bind-2'})
    const another=await f.service.appendMessage({sessionId:binding.id,actorUserId:member,requestId:'other',content:'test',targetMode:'offers',targetOfferIds:[offer],referenceEventId:null})
    await pool.query("UPDATE collaboration_calls SET native_session_id=$2,state='accepted',dispatched_at=NOW() WHERE call_id=$1",[another.call_ids[0],native])
    const otherEvent=randomUUID()
    await pool.query(`INSERT INTO collaboration_events(event_id,event_seq,team_session_id,call_id,author_offer_id,kind,content,native_source_event_id)
      SELECT $1,900,$2,$3,$4,'status','waiting_owner',native_source_event_id FROM collaboration_events WHERE event_id=$5`,
      [otherEvent,second.id,another.call_ids[0],offer,event(1)])
    const otherRead=async(cursor='')=>(await app.inject({url:`/api/team/sessions/${second.id}/interactions?sync=1${cursor}`,
      headers:{authorization:'Bearer '+member}})).json()
    const otherHead=await otherRead()
    const pending=await pool.connect()
    try {
      await pending.query('BEGIN')
      await pending.query(`INSERT INTO events(session_id,event_type,payload)
        VALUES($1,'approval_resolved','{"request_id":"1","approved":false}')`,[native])
      await pool.query(`INSERT INTO events(session_id,event_type,payload)
        VALUES($1,'approval_resolved','{"request_id":"3","approved":true}')`,[native])
      const during=await after(member,memberBaseline.sync_cursor)
      expect(during.shared_approvals).toEqual([expect.objectContaining({event_id:event(3),state:'allowed'})])
      await pending.query('COMMIT')
      const late=await after(member,during.sync_cursor)
      expect(late.shared_approvals).toEqual([expect.objectContaining({event_id:event(1),state:'rejected'})])
      const otherLate=await otherRead('&after='+otherHead.sync_cursor)
      expect(otherLate.shared_approvals).toEqual([expect.objectContaining({event_id:otherEvent,state:'rejected'})])
      await pool.query("UPDATE sessions SET status='exited' WHERE session_id=$1",[native])
      const expired=await after(member,late.sync_cursor)
      expect(expired.shared_approvals).toEqual([expect.objectContaining({event_id:event(2),state:'expired'})])
      expect(expired).not.toHaveProperty('reset_required')
      await pool.query("UPDATE collaboration_calls SET state='completed',finished_at=NOW() WHERE call_id=$1",[call])
      const closed=await after(member,expired.sync_cursor)
      expect(closed).not.toHaveProperty('reset_required')
      const ownerClosed=await after(owner,corrected.sync_cursor)
      expect(ownerClosed.approval_calls).toEqual([])
      await pool.query('UPDATE collaboration_events SET native_source_event_id=NULL WHERE event_id=$1',[event(2)])
      const detached=await after(owner,ownerClosed.sync_cursor)
      expect(detached.items.find((i:{item_id:string})=>i.item_id===item)).not.toHaveProperty('event_id')
      expect(detached.removed_event_ids).toContain(event(2))
      await pool.query(`UPDATE collaboration_events SET native_source_event_id=(SELECT source_event_id FROM attention_items WHERE item_id=$2)
        WHERE event_id=$1`,[event(2),item])
      const reattached=await after(owner,detached.sync_cursor)
      expect(reattached.items).toContainEqual(expect.objectContaining({item_id:item,event_id:event(2)}))
      await pool.query('DELETE FROM attention_items WHERE item_id=$1',[item])
      const removed=await after(owner,reattached.sync_cursor)
      expect(removed.removed_item_ids).toContain(item)
      expect(removed.shared_approvals.map((n:{event_id:string})=>n.event_id)).toContain(event(2))
      await pool.query('DELETE FROM collaboration_events WHERE event_id=$1',[event(2)])
      const tombstone=await after(member,closed.sync_cursor)
      expect(tombstone.removed_event_ids).toContain(event(2))
    } finally {await pending.query('ROLLBACK');pending.release()}
    // Loading older history must not replay or limit the live changes since
    // the user first opened the group. A stale live cursor still needs repair.
    const firstPage=await get(member)
    await pool.query(`UPDATE collaboration_events SET content=content WHERE event_id IN (
      SELECT event_id FROM collaboration_events WHERE team_session_id=$1 AND kind='status'
        AND content='waiting_owner' ORDER BY event_seq DESC LIMIT 201)`,[group.id])
    expect(await after(member,firstPage.sync_cursor)).toMatchObject({reset_required:true})
    expect((await get(member,'&before='+firstPage.next_before)).shared_approvals).toHaveLength(100)
    await pool.query(`UPDATE daemons SET collaboration_capabilities='[]' WHERE daemon_id=$1`,[daemon])
    expect(await get(member,'&before='+firstPage.next_before)).toMatchObject({reset_required:true})
    await f.service.removeParticipant({sessionId:group.id,actorUserId:member,userId:owner,expectedRevision:group.revision,requestId:'remove'})
    const denied=await app.inject({url:`/api/team/sessions/${group.id}/interactions?sync=1&after=${ownerHead.sync_cursor}`,headers:{authorization:'Bearer '+owner}})
    expect(denied.statusCode).toBe(404)
  },60_000)
})

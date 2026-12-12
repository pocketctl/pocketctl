import { observeTransactionQueries } from './fixtures/observed-client.js'
import { TeamTaskService } from '../team/task-service.js'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { initDB } from '../db.js'
import { TeamRepository } from '../team/repository.js'
import { TeamSessionService } from '../team/session-service.js'
import { TeamContextService } from '../team/context-service.js'
import { TeamRunRepository } from '../team/run-repository.js'
import { TeamRunWorker } from '../team/run-worker.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const describeWithDatabase = databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip

describeWithDatabase('Team session acceptance boundaries (PostgreSQL)', () => {
  let pool: pg.Pool
  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    const database = decodeURIComponent(url.pathname.slice(1))
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
      || !/test/i.test(database) || decodeURIComponent(url.username) !== database) {
      throw new Error('Refusing Team acceptance test outside the isolated test database')
    }
    pool = new pg.Pool({ connectionString: databaseUrl })
    const identity = (await pool.query(`SELECT current_database() AS database, current_user AS "user",
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`)).rows[0]
    if (identity.database !== database || identity.user !== database || identity.superuser) throw new Error('Unexpected test database identity')
    await initDB(pool)
  }, 30_000)
  afterAll(async () => {
    if (pool) { await pool.query('TRUNCATE users, daemons RESTART IDENTITY CASCADE'); await pool.end() }
  })

  async function fixture() {
    const key = randomUUID()
    const users = (await pool.query(`INSERT INTO users (email, password_hash, team_enabled) VALUES ($1, 'x',true), ($2, 'x',true) RETURNING id`, [`${key}.owner@example.test`, `${key}.member@example.test`])).rows
    const owner = Number(users[0].id), member = Number(users[1].id)
    const teams = new TeamRepository(pool), service = new TeamSessionService(pool)
    const team = (await teams.createTeam({ actorUserId: owner, name: 'Acceptance', requestId: key })).team
    const invitation = await teams.invite({ teamId: team.id, actorUserId: owner, email: `${key}.member@example.test`, expectedRevision: 1, requestId: key })
    const accepted = await teams.respondToInvitation({ invitationId: invitation.id, actorUserId: member, action: 'accepted', expectedRevision: 1, requestId: key })
    const daemonIds = [`${key}-one`, `${key}-two`]
    await pool.query(`INSERT INTO daemons (daemon_id, hostname, agents, status, user_id, collaboration_capabilities)
      VALUES ($1, 'one', '[{"type":"codex","manageable":true}]', 'online', $2,
        '["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_codex_context_idle_v1"]'),
      ($3, 'two', '[{"type":"codex","manageable":true}]', 'online', $4,
        '["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_codex_context_idle_v1"]')`, [daemonIds[0], owner, daemonIds[1], member])
    const first = await teams.addAgentOffer({ teamId: team.id, actorUserId: owner, daemonId: daemonIds[0], provider: 'codex', runtimeProfileId: null, expectedRevision: 3, requestId: key })
    const second = await teams.addAgentOffer({ teamId: team.id, actorUserId: member, daemonId: daemonIds[1], provider: 'codex', runtimeProfileId: null, expectedRevision: 4, requestId: key })
    const session = await service.createSession({ teamId: team.id, actorUserId: owner, title: 'Acceptance', taskId: null, offerIds: [first.id, second.id], requestId: key })
    return { key, owner, member, teams, service, team, session, first, second, daemonIds, membership: accepted.membership! }
  }

  test('personal detail and summary project the managed conversation only for its authorized owner', async () => {
    const f = await fixture()
    const native = f.key
    const binding = f.session.agent_bindings.find(b => b.offer_id === f.first.id)!
    await pool.query(`INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status) VALUES($1,$2,$3,'codex','idle')`, [native, f.daemonIds[0], f.owner])
    process.env.JWT_SECRET ||= 'team-personal-session-test-secret'
    const { default: Fastify } = await import('fastify')
    const { registerSessionOrganizationRoutes } = await import('../session-organization/routes.js')
    const { registerAttentionNotificationRoutes } = await import('../attention-inbox/notification-routes.js')
    const { AttentionNotificationRepository } = await import('../attention-inbox/notification-repository.js')
    const { signAccessToken, verifyAccessTokenWithRevocation } = await import('../auth.js')
    const { isCollaborationManagedSession } = await import('../session-message-admissions.js')
    const app = Fastify()
    registerSessionOrganizationRoutes(app, { pool, broadcast: () => {} })
    registerAttentionNotificationRoutes(app, { pool, repository: new AttentionNotificationRepository(pool,'personal-binding-test'), enabled:true, verifyAccessToken: verifyAccessTokenWithRevocation })
    const owner = await signAccessToken(f.owner, `${f.key}.owner@example.test`)
    const outsider = await signAccessToken(f.member, `${f.key}.member@example.test`)
    const target = {team_id:f.team.id, team_session_id:f.session.id}
    const get = (route:string, token:string) => app.inject({method:'GET',url:route,headers:{authorization:`Bearer ${token}`}})
    async function check(expected:unknown) {
      expect(await isCollaborationManagedSession(pool,f.owner,native)).toBe(expected !== null)
      expect(await isCollaborationManagedSession(pool,f.member,native)).toBe(false)
      for (const suffix of ['/summary','']) {
        const route = `/api/sessions/${native}${suffix}`
        const r = await get(route,owner)
        expect(r.statusCode).toBe(200)
        expect(r.headers['cache-control']).toContain('no-store')
        expect((suffix ? r.json() : r.json().session).team_binding).toEqual(expected)
        expect((await get(route+'?user_id='+f.owner, outsider)).statusCode).toBe(404)
      }
    }
    try {
      await check(null)
      await pool.query('UPDATE collaboration_session_agent_bindings SET native_session_id=$1 WHERE binding_id=$2',[native,binding.id])
      await check({state:'active',target})
      const write = await f.service.appendMessage({sessionId:f.session.id,actorUserId:f.owner,requestId:f.key,content:'Team task',targetMode:'offers',targetOfferIds:[f.first.id],referenceEventId:null})
      await pool.query(`UPDATE collaboration_calls SET native_session_id=$1, binding_id=$2, code_workspace='{"kind":"develop"}' WHERE call_id=$3`,[native,binding.id,write.call_ids[0]])
      await check({state:'active',target})
      const secondGroup = await f.service.createSession({
        teamId: f.team.id, actorUserId: f.owner, title: 'Second conversation', taskId: null,
        offerIds: [f.first.id], requestId: 'second-'+f.key,
      })
      const otherBinding = secondGroup.agent_bindings[0].id
      await pool.query('UPDATE collaboration_session_agent_bindings SET native_session_id=$1 WHERE binding_id=$2', [native,otherBinding])
      await check({state:'restricted',target:null})
      await pool.query("UPDATE collaboration_session_agent_bindings SET state='removed' WHERE binding_id=$1", [otherBinding])
      await check({state:'active',target})
      await pool.query('UPDATE collaboration_session_agent_bindings SET native_session_id=NULL WHERE binding_id=$1',[binding.id])
      await pool.query("UPDATE collaboration_sessions SET state='paused' WHERE team_session_id=$1",[f.session.id])
      await check({state:'paused',target})
      await pool.query('UPDATE collaboration_calls SET code_workspace=NULL WHERE call_id=$1',[write.call_ids[0]])
      await check(null)
      await pool.query(`UPDATE collaboration_calls SET code_workspace='{"kind":"develop"}' WHERE call_id=$1`,[write.call_ids[0]])
      await pool.query("UPDATE collaboration_team_memberships SET state='removed' WHERE team_id=$1 AND user_id=$2",[f.team.id,f.owner])
      await check({state:'restricted',target:null})
      await pool.query("UPDATE collaboration_team_memberships SET state='active' WHERE team_id=$1 AND user_id=$2",[f.team.id,f.owner])
      await pool.query("UPDATE collaboration_session_participants SET state='removed' WHERE team_session_id=$1 AND user_id=$2",[f.session.id,f.owner])
      await check({state:'restricted',target:null})
      await pool.query("UPDATE collaboration_session_participants SET state='active' WHERE team_session_id=$1 AND user_id=$2",[f.session.id,f.owner])
      await pool.query('UPDATE users SET team_enabled=false WHERE id=$1',[f.owner])
      await check({state:'restricted',target:null})
      await pool.query('UPDATE users SET team_enabled=true WHERE id=$1',[f.owner])
      await pool.query("UPDATE collaboration_session_agent_bindings SET state='removed' WHERE binding_id=$1", [binding.id])
      await check(null)
      await pool.query("UPDATE collaboration_session_agent_bindings SET state='active' WHERE binding_id=$1", [binding.id])
      await pool.query("UPDATE collaboration_sessions SET state='ended' WHERE team_session_id=$1",[f.session.id])
      await check(null)
    } finally { await app.close() }
  })

  test('reads task holders and linked sessions without overlapping transaction queries', async () => {
    const f = await fixture()
    const observed = observeTransactionQueries(pool)
    const task = await new TeamTaskService(observed.pool).createTask({
      teamId: f.team.id, actorUserId: f.owner, requestId: 'create-task', title: 'QA task', background: '',
    })
    expect(observed.peak).toBe(1)
    expect(task).toMatchObject({ title: 'QA task', holder_user_ids: [], session_ids: [] })
  })

  test('builds a mutation response without overlapping queries on the transaction client', async () => {
    const f = await fixture()
    const observed = observeTransactionQueries(pool)
    const updated = await new TeamSessionService(observed.pool).updateSession({
      sessionId: f.session.id, actorUserId: f.owner, expectedRevision: 1, requestId: 'rename', title: 'Renamed',
    })
    expect(observed.peak).toBe(1)
    expect(updated).toMatchObject({ title: 'Renamed', revision: 2, current_user_role: 'admin' })
    expect(updated.participants).toHaveLength(2)
    expect(updated.agent_bindings).toHaveLength(2)
    expect((await f.service.getSession(updated.id, f.member)).current_user_role).toBe('member')
  })

  test('equal creation times give the owner and member the same stable agent order in lists and details', async () => {
    const f = await fixture()
    const ids = f.session.agent_bindings.map(b=>b.id).sort()
    expect(ids).toHaveLength(2)
    for (const id of [...ids].reverse()) {
      await pool.query("UPDATE collaboration_session_agent_bindings SET created_at='2026-01-01' WHERE binding_id=$1",[id])
    }
    for (const actor of [f.owner, f.member]) {
      const detail = await f.service.getSession(f.session.id,actor)
      const list = await f.service.listSessions(f.team.id,actor)
      expect(list.find(s=>s.id===f.session.id)?.agent_bindings.map(b=>b.id)).toEqual(ids)
      expect(detail.agent_bindings.map(b=>b.id)).toEqual(ids)
    }
  })

  test('creates a zero-Agent conversation, validates participants atomically and reauthorizes replay', async () => {
    const f = await fixture()
    const input = {teamId:f.team.id,actorUserId:f.owner,title:'human only',taskId:null,offerIds:[],participantUserIds:[f.member],requestId:'zero-agents'}
    const created = await f.service.createSession(input)
    expect(created.agent_bindings).toEqual([])
    expect(created.participants.map(p => p.user_id).sort()).toEqual([f.owner,f.member].sort())
    expect((await f.service.createSession(input)).id).toBe(created.id)
    await expect(f.service.createSession({...input,title:'different'})).rejects.toMatchObject({code:'idempotency_conflict'})
    const before = (await pool.query('SELECT COUNT(*) FROM collaboration_sessions')).rows[0].count
    await expect(f.service.createSession({...input,requestId:'outsider',participantUserIds:[2147483647]})).rejects.toMatchObject({code:'team_access_denied'})
    expect((await pool.query('SELECT COUNT(*) FROM collaboration_sessions')).rows[0].count).toBe(before)
    await f.service.appendMessage({sessionId:created.id,actorUserId:f.member,requestId:'human-message',content:'hello',targetMode:'discussion',targetOfferIds:[],referenceEventId:null})
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM collaboration_calls WHERE team_session_id=$1',[created.id])).rows[0].n).toBe(0)
    await f.service.removeParticipant({sessionId:created.id,actorUserId:f.owner,userId:f.member,expectedRevision:1,requestId:'remove-human'})
    await expect(f.service.listEvents(created.id,f.member,0,100)).rejects.toMatchObject({code:'team_not_found'})
  })

  test('removing an Agent owner retires its binding in the same transaction and keeps discussion open', async () => {
    const f = await fixture()
    await f.service.removeParticipant({sessionId:f.session.id,actorUserId:f.owner,userId:f.member,expectedRevision:1,requestId:'retire-owner'})
    const view = await f.service.getSession(f.session.id,f.owner)
    expect(view.agent_bindings.map(b => b.offer_id)).toEqual([f.first.id])
    await expect(f.service.appendMessage({sessionId:f.session.id,actorUserId:f.member,requestId:'after-removal',content:'denied',targetMode:'discussion',targetOfferIds:[],referenceEventId:null})).rejects.toMatchObject({code:'team_not_found'})
    expect((await f.service.appendMessage({sessionId:f.session.id,actorUserId:f.owner,requestId:'still-open',content:'still open',targetMode:'discussion',targetOfferIds:[],referenceEventId:null})).call_ids).toEqual([])
  })

  test.each(['removed', 'left'] as const)('excludes a %s team member from session detail and list while preserving history', async action => {
    const f = await fixture()
    const note = await f.service.appendMessage({ sessionId: f.session.id, actorUserId: f.member, requestId: f.key, content: 'Retained history', targetMode: 'discussion', targetOfferIds: [], referenceEventId: null })
    if (action === 'removed') await f.teams.removeMember({ teamId: f.team.id, membershipId: f.membership.id, actorUserId: f.owner, expectedRevision: f.membership.revision, requestId: f.key })
    else await f.teams.leaveTeam({ teamId: f.team.id, actorUserId: f.member, expectedRevision: f.membership.revision, requestId: f.key })
    expect((await f.service.getSession(f.session.id, f.owner)).participants.map(p => p.user_id)).toEqual([f.owner])
    expect((await f.service.listSessions(f.team.id, f.owner))[0].participants.map(p => p.user_id)).toEqual([f.owner])
    expect((await f.service.listEvents(f.session.id, f.owner, 0, 10)).events[0].id).toBe(note.event.id)
    await expect(f.service.getSession(f.session.id, f.member)).rejects.toMatchObject({ code: 'team_not_found' })
    expect((await pool.query('SELECT state FROM team_agent_offers WHERE offer_id = $1', [f.second.id])).rows[0].state).toBe('revoked')
  })

  test('keeps native IDs owner-only in reads, mutations and legacy idempotent responses', async () => {
    const f = await fixture()
    await pool.query(`UPDATE collaboration_session_agent_bindings SET native_session_id = CASE WHEN owner_user_id = $2 THEN 'native-owner' ELSE 'native-member' END WHERE team_session_id = $1`, [f.session.id, f.owner])
    const ownerView = await f.service.getSession(f.session.id, f.owner)
    const memberView = await f.service.getSession(f.session.id, f.member)
    expect(ownerView.agent_bindings.find(b => b.owner_user_id === f.owner)?.native_session_id).toBe('native-owner')
    expect(ownerView.agent_bindings.find(b => b.owner_user_id === f.member)?.native_session_id).toBeNull()
    expect(memberView.agent_bindings.find(b => b.owner_user_id === f.owner)?.native_session_id).toBeNull()
    expect(memberView.agent_bindings.find(b => b.owner_user_id === f.member)?.native_session_id).toBe('native-member')
    expect(JSON.stringify(await f.service.listSessions(f.team.id, f.member))).not.toContain('native-owner')
    const mutation = { sessionId: f.session.id, actorUserId: f.owner, title: 'Renamed', expectedRevision: 1, requestId: 'privacy-update' }
    expect(JSON.stringify(await f.service.updateSession(mutation))).not.toContain('native-member')
    // Responses cached before the fix also cross the same privacy boundary.
    await pool.query(`UPDATE collaboration_team_idempotency SET response = jsonb_set(response, '{agent_bindings}', $3::jsonb)
      WHERE user_id = $1 AND request_id = $2`, [f.owner, 'privacy-update', JSON.stringify(ownerView.agent_bindings.map(b => ({ ...b, native_session_id: b.owner_user_id === f.owner ? 'native-owner' : 'native-member' })))])
    expect(JSON.stringify(await f.service.updateSession(mutation))).not.toContain('native-member')
  })

  test('accepts offline human discussion without calls while enforcing dispatch and lifecycle gates', async () => {
    const f = await fixture()
    await pool.query(`UPDATE daemons SET status = 'offline' WHERE daemon_id = ANY($1::text[])`, [f.daemonIds])
    const input = { sessionId: f.session.id, actorUserId: f.member, requestId: f.key, content: 'Offline human note', targetMode: 'discussion' as const, targetOfferIds: [], referenceEventId: null }
    const note = await f.service.appendMessage(input)
    expect(note).toMatchObject({ event: { target_mode: 'discussion', target_offer_ids: [], content: 'Offline human note' }, call_ids: [] })
    expect((await f.service.appendMessage(input)).event.id).toBe(note.event.id)
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM collaboration_calls WHERE team_session_id = $1', [f.session.id])).rows[0].count).toBe(0)
    for (const targetMode of ['all', 'offers'] as const) await expect(f.service.appendMessage({ ...input, requestId: `${f.key}-${targetMode}`, targetMode, targetOfferIds: [f.first.id] })).rejects.toMatchObject({ code: 'no_callable_agent' })
    await f.service.updateSession({ sessionId: f.session.id, actorUserId: f.owner, state: 'ended', expectedRevision: 1, requestId: 'end' })
    await expect(f.service.appendMessage({ ...input, requestId: 'ended-note' })).rejects.toMatchObject({ code: 'invalid_state' })
  })

  test('settles an exhausted worker-call budget once without dispatching another call', async () => {
    const f = await fixture()
    const context = await new TeamContextService(pool).create({ sessionId: f.session.id, actorUserId: f.owner, expectedRevision: 0, requestId: f.key, goal: 'Bounded task', consensus: [], openQuestions: [], references: [] })
    const repository = new TeamRunRepository(pool)
    const created = await repository.create({ sessionId: f.session.id, actorUserId: f.owner, coordinatorOfferId: f.first.id, contextVersion: context.context.version, budget: { max_calls: 1, max_concurrent_calls: 1, max_duration_seconds: 1800 }, requestId: f.key })
    const worker = new TeamRunWorker({ repository, workerId: f.key })
    await worker.runOnce()
    const call = (await pool.query('SELECT * FROM collaboration_calls WHERE run_id = $1', [created.run.id])).rows[0]
    await pool.query(`UPDATE collaboration_calls SET state = 'completed', outcome = 'completed' WHERE call_id = $1`, [call.call_id])
    await pool.query(`WITH next AS (UPDATE collaboration_sessions SET latest_event_seq = latest_event_seq + 1 WHERE team_session_id = $2 RETURNING latest_event_seq)
      INSERT INTO collaboration_events (event_id, team_session_id, event_seq, kind, author_offer_id, context_version, call_id, content)
      SELECT $1, $2, latest_event_seq, 'agent_message', $3, 1, $4, $5 FROM next`,
    [`cev_${randomUUID()}`, f.session.id, f.first.id, call.call_id, JSON.stringify({ action: 'call_agent', context_version: 1, target_offer_id: f.second.id, instruction: 'Check independently' })])
    await pool.query('UPDATE collaboration_runs SET next_wake_at = NOW() WHERE run_id = $1', [created.run.id])
    await worker.runOnce()
    const stopped = await repository.get(created.run.id, f.owner)
    expect(stopped).toMatchObject({ state: 'failed', terminal_reason: 'budget_exhausted', calls_used: 1, processed_call_step: 1 })
    expect(stopped.finished_at).not.toBeNull()
    expect(await worker.runOnce()).toBe(false)
    expect((await repository.get(created.run.id, f.owner)).revision).toBe(stopped.revision)
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM collaboration_calls WHERE run_id = $1', [created.run.id])).rows[0].count).toBe(1)
  })
})

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { admitSessionMessage } from '../session-message-admissions.js'
import { dispatchCommand } from '../team/quota.js'
import { TeamRunRepository } from '../team/run-repository.js'
import { TeamRunService } from '../team/run-service.js'
import { TeamRunWorker } from '../team/run-worker.js'
import { TeamContextDeliveryService } from '../team/context-delivery.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import pg from 'pg'
import { initDB, upsertSession } from '../db.js'
import { resetDurableIngressTestDatabase } from './durable-ingress-test-db.js'
import {
  accountQuota,
  currentPolicy,
  initialPolicy,
  publishPolicy,
  setWhitelist,
  validatePolicy,
} from '../quota-policy.js'
import { TeamRepository } from '../team/repository.js'
import { TeamSessionService } from '../team/session-service.js'
import { TeamDispatchRepository } from '../team/dispatch-repository.js'
import { TeamDispatchService } from '../team/dispatch-service.js'
import { RealtimeOutboxRepository } from '../materialization/realtime-outbox.js'
import { materializeFixtureSession } from './fixtures/team-v2.js'
import { getQuotaSnapshot, reserveConcurrentSession } from '../quota.js'
import { requestIdlePauses, confirmTeamPause } from '../team/sync-pause.js'
import { readSessionSync } from '../session-sync.js'
import { reconcileLegacyQuota } from '../quota-reconciliation.js'

test('rejects incomplete policies, implicit unlimited and unknown fields', () => {
  for (const value of [0, -1, '2', undefined, 3.5]) {
    const p = initialPolicy()
    Object.assign(p.plans.pro, { maxConcurrentSessions: value })
    expect(() => validatePolicy(p)).toThrow()
  }
  expect(() => validatePolicy({ ...initialPolicy(), extra: 1 })).toThrow()
  expect(validatePolicy(initialPolicy()).plans.pro.maxConcurrentSessions).toBe(6)
})
const url = process.env.TEST_DATABASE_URL!
const audit = { operator: 'test', reason: 'integration' }
;(url && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip)(
  'shared policy admission',
  () => {
    const pool = new pg.Pool({ connectionString: url }),
      second = new pg.Pool({ connectionString: url })
    const teams = new TeamRepository(pool),
      rooms = new TeamSessionService(pool)
    const dispatcher = new TeamDispatchRepository(pool)
    let user: number, teamId: string, offer: string
    const share = (provider: 'codex' | 'claude-code' | 'dsh', revision: number) =>
      teams.addAgentOffer({
        actorUserId: user,
        teamId,
        provider,
        runtimeProfileId: null,
        expectedRevision: revision,
        daemonId: 'host',
        requestId: 'share-' + provider,
      })
    async function chat(id: string, offers = [offer]) {
      const room = await rooms.createSession({
        actorUserId: user,
        teamId,
        title: id,
        taskId: null,
        roundBudget: 8,
        offerIds: offers,
        requestId: 'room-' + id,
      })
      const msg = await rooms.appendMessage({
        sessionId: room.id,
        actorUserId: user,
        requestId: 'msg-' + id,
        content: 'test',
        targetMode: 'all',
        targetOfferIds: [],
        referenceEventId: null,
      })
      return { room: room.id, calls: msg.call_ids }
    }
    beforeAll(async () => {
      await initDB(pool)
    }, 30000)
    beforeEach(async () => {
      vi.stubEnv('QUOTA_ENFORCEMENT', 'enforce')
      await resetDurableIngressTestDatabase(pool, url)
      await pool.query(
        'UPDATE quota_policy_current SET version=1; DELETE FROM quota_policy_versions WHERE version>1',
      )
      user = (
        await pool.query(
          "INSERT INTO users(email,password_hash,team_enabled) VALUES('quota@example.test','x',true) RETURNING id",
        )
      ).rows[0].id
      teamId = (await teams.createTeam({ actorUserId: user, name: 'Quota', requestId: 'new-team' })).team.id
      await pool.query(
        `INSERT INTO daemons(daemon_id,hostname,agents,status,user_id,collaboration_capabilities)
      VALUES('host','h','["codex","claude-code","dsh"]','online',$1,'["team_collaboration_dispatch_v1","team_collaboration_context_v1","team_codex_context_idle_v1","team_collaboration_dsh_v1","team_sync_pause_v1"]')`,
        [user],
      )
      offer = (await share('codex', 1)).id
    })
    afterEach(async () => {
      vi.unstubAllEnvs()
      await pool.query(
        'UPDATE quota_policy_current SET version=1; DELETE FROM quota_policy_versions WHERE version>1',
      )
    })
    afterAll(async () => {
      await resetDurableIngressTestDatabase(pool, url)
      await pool.end()
      await second.end()
    })

    async function enableCodexRoles() {
      vi.stubEnv('TEAM_AGENT_CONFIG_V2','on')
      vi.stubEnv('TEAM_DISCUSSIONS_V2','on')
      vi.stubEnv('TEAM_AUTORUN','on')
      const config = {
        schema_version:2,revision:'roles-v1',models:[{id:'same-model',reasoning_efforts:['low']}],
        permission_profiles:['request_approval','read_only'],default_config:{model:'same-model',reasoning_effort:'low',permission_profile:'request_approval'},
        default_source:'local-settings',runtime_switch:'recreate',read_only:true,
      }
      await pool.query(`UPDATE daemons SET agents=$1,collaboration_capabilities=collaboration_capabilities||'["team_collaboration_config_v2"]'::jsonb WHERE daemon_id='host'`,
        [JSON.stringify([{type:'codex',manageable:true,team_config:config}])])
    }

    test('two Relays compete for the last slot and revoking the default keeps its sibling', async () => {
      await enableCodexRoles()
      const add = (repo: TeamRepository, name: string) => repo.saveRole({
        offerId: offer, actorUserId: user, create: true, name, prompt: name, avatar: 'layers',
        expectedRevision: 1, requestId: 'compete-' + name,
      })
      const writes = await Promise.allSettled([add(teams,'One'), add(new TeamRepository(second),'Two')])
      expect(writes.filter(w => w.status === 'fulfilled')).toHaveLength(1)
      expect(writes.find(w => w.status === 'rejected')).toMatchObject({
        reason: { code: 'team_agent_quota_exceeded' },
      })
      const sibling = (await teams.listAgentOffers(teamId,user)).find(o => o.id !== offer)!
      const shared = await teams.addAgentOffer({
        actorUserId:user, teamId, provider:'codex', runtimeProfileId:null, expectedRevision:3,
        daemonId:'host', requestId:'share-default-again',
      })
      expect(shared.id).toBe(offer)
      await teams.revokeAgentOffer({offerId:offer, actorUserId:user, expectedRevision:1, requestId:'revoke-default'})
      const active = (await teams.listAgentOffers(teamId,user)).filter(o => o.state === 'active')
      expect(active).toMatchObject([{ id:sibling.id, managed_callable:true }])
      expect((await chat('sibling',[sibling.id])).calls).toHaveLength(1)
    })

    test('same Codex keeps per-role bindings, immutable authors and bounded read-only peer review', async () => {
      await enableCodexRoles()
      const write = (name:string,create:boolean,expectedRevision=2) => teams.saveRole({
        offerId:offer,actorUserId:user,create,name,prompt:'private-'+name,avatar:'layers',expectedRevision,requestId:'role-'+name,
      })
      await write('A',false,1)
      const secondRole=await write('B',true)
      expect((await write('B',true)).id).toBe(secondRole.id)
      await expect(write('ｂ',true)).rejects.toMatchObject({code:'role_name_taken'})
      await expect(write('C',true)).rejects.toMatchObject({code:'team_agent_quota_exceeded'})
      await expect(teams.rolePrompt(offer,user+1)).rejects.toMatchObject({code:'team_not_found'})
      expect(JSON.stringify(await teams.listAgentOffers(teamId,user))).not.toContain('private-')
      const ids=[offer,secondRole.id]
      const room=await rooms.createSession({teamId,actorUserId:user,title:'Discuss',offerIds:ids,taskId:null,roundBudget:8,requestId:'pair'})
      expect(new Set(room.agent_bindings.map(b=>b.id)).size).toBe(2)
      const service=new TeamRunService(pool)
      const run=await service.create({sessionId:room.id,actorUserId:user,coordinatorOfferId:ids[1],
        strategy:'peer_review_v1',mode:'discussion',topic:'Check',participantOfferIds:ids,contextVersion:0,requestId:'review'})
      expect(run.budget.max_calls).toBe(5)
      await expect(write('Busy',false)).rejects.toMatchObject({code:'role_busy'})
      const worker=new TeamRunWorker({repository:new TeamRunRepository(pool),workerId:'role-test'})
      for(let step=0;step<5;step++){
        await pool.query('UPDATE collaboration_runs SET next_wake_at=now() WHERE run_id=$1',[run.id])
        await worker.runOnce()
        const [pending]=await dispatcher.listPendingCallIds()
        const call=await dispatcher.claim(pending)
        expect(call?.authorization.requested_config?.permission_profile).toBe('read_only')
        const index=step===4?1:step%2
        expect(call?.authorization.offer_id).toBe(ids[index])
        const text=(await new TeamContextDeliveryService(pool).prepare(pending)).stable_text
        expect(text).toContain(index?'private-B':'private-A')
        expect(text).not.toContain(index?'private-A':'private-B')
        if(step===1)expect(text).not.toContain('answer-0')
        if(step>=2)expect(text).toContain('answer-0')
        if(step===4)expect(text).toContain('answer-3')
        const native='native-'+index
        if(call!.authorization.operation==='create'){
          await dispatcher.bindNativeSession(pending,'host',user,native)
          await materializeFixtureSession(pool,pending)
        }else expect(call!.nativeSessionId).toBe(native)
        if (call!.nativeSessionId) {
          const send=vi.fn(()=>true)
          const altered={...call!,authorization:{...call!.authorization,execution_mode:'execute' as const}}
          expect(await dispatcher.sendIfEnabled(pending,send,altered)).toBe('access_denied')
          expect(send).not.toHaveBeenCalled()
          expect(await dispatcher.sendIfEnabled(pending,send,call!)).toBe('sent')
        }
        const auth=call!.authorization
        await dispatcher.recordConfigReceipt(pending,'host',user,auth.requested_config!,auth.config_revision!,auth.config_hash!)
        await dispatcher.recordReceipt(pending,'host',user,'accepted',null)
        await dispatcher.projectDaemonEvent('host',user,{type:'agent_text',session_id:native,seq:2*step+1,text:'answer-'+step})
        await dispatcher.projectDaemonEvent('host',user,{type:'turn_status',session_id:native,seq:2*step+2,turn_status:'completed'})
      }
      await pool.query('UPDATE collaboration_runs SET next_wake_at=now() WHERE run_id=$1',[run.id])
      await worker.runOnce()
      expect(await service.get(run.id,user)).toMatchObject({
        state:'completed',calls_used:5,rounds_used:3,structured_result:{conclusion:'answer-4'},
      })
      const quotes = await pool.query(`SELECT reply.content, parent.content AS source
        FROM collaboration_events reply JOIN collaboration_events parent ON parent.event_id=reply.reference_event_id
        WHERE reply.team_session_id=$1 ORDER BY reply.event_seq`,[room.id])
      expect(quotes.rows).toEqual([{content:'answer-2',source:'answer-1'},{content:'answer-3',source:'answer-0'}])
      await teams.saveRole({offerId:offer,actorUserId:user,create:false,name:'Updated',avatar:'shield',prompt:'private-A',expectedRevision:2,requestId:'rename'})
      const history=await pool.query("SELECT author_role FROM collaboration_events WHERE content='answer-0'")
      expect(history.rows[0].author_role.name).toBe('A')
    },30000)


    test('updates both readers, rejects stale publishes, keeps existing offers and restores cap after exemption', async () => {
      const old = await currentPolicy(pool)
      expect((await teams.getTeam(teamId, user)).agent_limit).toBe(2)
      await share('claude-code', 2)
      await expect(share('dsh', 3)).rejects.toMatchObject({ code: 'team_agent_quota_exceeded' })
      old.policy.plans.free.maxAgentsPerTeam = 1
      old.policy.plans.pro.maxConcurrentSessions = 8
      const input = { ...audit, policy: old.policy, expectedVersion: old.version }
      await publishPolicy(pool, input)
      await expect(publishPolicy(second, input)).rejects.toThrow(/conflict/)
      expect((await currentPolicy(second)).policy.plans.pro.maxConcurrentSessions).toBe(8)
      expect((await teams.listAgentOffers(teamId, user)).length).toBe(2)
      for (const enabled of [true, true, false]) {
        await setWhitelist(pool, { ...audit, userId: user, enabled })
        expect((await accountQuota(second, user)).enforced.maxAgentsPerTeam).toBe(enabled ? null : 1)
      }
    })
    test('personal and team cannot both win the final slot, queued work is cancellable', async () => {
      await upsertSession(
        pool,
        'personal',
        'host',
        'codex',
        '/tmp',
        'idle',
        'local',
        'terminal',
        undefined,
        user,
        undefined,
        'managed',
      )
      const { room, calls } = await chat('a')
      const [a, b] = await Promise.all([
        dispatcher.claim(calls[0]),
        reserveConcurrentSession(second, {
          userId: user,
          daemonId: 'host',
          requestId: 'personal-create',
          operation: 'create',
          limit: null,
          publishedLimits: true,
        }),
      ])
      expect(Number(!!a) + Number(b.allowed)).toBe(1)
      expect((await readSessionSync(pool, user)).length).toBe(2)
      if (!a) {
        expect((await rooms.listCalls(room, user))[0].queue_reason).toBe('quota_sync')
        await rooms.cancelQueuedCall(room, calls[0], user)
        expect(await dispatcher.claim(calls[0])).toBeNull()
      }
    })
    test('a rejected Team create settles only its own slot even on another worker or a repeated receipt', async () => {
      const first = await chat('first')
      const next = await chat('next')
      const personal = await reserveConcurrentSession(pool, {
        userId: user, daemonId: 'host', requestId: 'personal', operation: 'create', limit: 2,
      })
      expect(personal.allowed).toBe(true)
      const grant = (await dispatcher.claim(first.calls[0]))!
      expect(await dispatcher.claim(next.calls[0])).toBeNull()
      const quotaChanged = vi.fn()
      const worker = new TeamDispatchService(second, { send: () => false })
      const receipt = {
        type: 'collaboration_dispatch_receipt', status: 'rejected', reason: 'unsupported_effort',
        request_id: grant.providerRequestId, collaboration: grant.authorization,
      }
      const reject = (fields = {}) => worker.handleDaemonEvent('host', user, { ...receipt, ...fields })
      await reject({ request_id: 'personal' })
      await reject({ status: 'unexpected' })
      await reject({ collaboration: { ...grant.authorization, operation: 'message' } })
      expect((await dispatcher.callAccounting(grant.callId)).state).toBe('dispatched')
      const stop = await new RealtimeOutboxRepository(pool, {
        events: vi.fn(), commands: vi.fn(), quotaChanged,
      }).subscribe(vi.fn())
      try {
        await Promise.all([reject(), reject()])
        await vi.waitFor(() => expect(quotaChanged).toHaveBeenCalledExactlyOnceWith(user))
      } finally {
        await stop()
      }
      expect((await dispatcher.callAccounting(grant.callId)).state).toBe('failed')
      expect(await dispatcher.markReceiptTimedOut(grant.callId)).toBe(false)
      expect((await pool.query('SELECT state,settlement_reason,session_id FROM quota_reservations WHERE id=$1',
        [grant.grant.reservationId])).rows[0]).toEqual({ state: 'settled', settlement_reason: 'session_create_failed', session_id: null })
      expect(await readSessionSync(second, user)).toMatchObject([{kind: 'reserved'}])
      expect(await dispatcher.claim(next.calls[0])).toBeTruthy()
    })

    test('backfills only unbound, identity-matched pre-policy start failures, including exempt owners', async () => {
      const { calls } = await chat('historical')
      const claim = (await dispatcher.claim(calls[0]))!
      const id = claim.grant.reservationId
      await pool.query(`UPDATE collaboration_calls SET state='failed',outcome='start_fail',
        dispatched_at=now()-interval '4 days',finished_at=now()-interval '3 days' WHERE call_id=$1`,[claim.callId])
      const preview = () => reconcileLegacyQuota(pool, {action:'preview'})
      expect((await preview()).team).toBe(0)
      await pool.query(`UPDATE quota_reservations SET created_at=now()-interval '4 days',command_hash=NULL WHERE id=$1`,[id])
      await pool.query('UPDATE users SET whitelist=true WHERE id=$1',[user])
      const {expected,team} = await preview()
      expect(team).toBe(1)
      await pool.query("UPDATE collaboration_calls SET outcome='duplicate_request' WHERE call_id=$1",[claim.callId])
      expect((await preview()).team).toBe(0)
      await pool.query("UPDATE collaboration_calls SET outcome='start_fail',accepted_at=now() WHERE call_id=$1",[claim.callId])
      expect((await preview()).team).toBe(0)
      await pool.query('UPDATE collaboration_calls SET accepted_at=NULL WHERE call_id=$1',[claim.callId])
      await pool.query("UPDATE quota_reservations SET request_id='wrong' WHERE id=$1",[id])
      await expect(reconcileLegacyQuota(pool,{action:'apply',expected,...audit})).rejects.toThrow(/preview changed/)
      await pool.query('UPDATE quota_reservations SET request_id=$2 WHERE id=$1',[id,claim.providerRequestId])
      await reconcileLegacyQuota(pool,{action:'apply',expected,...audit})
      expect((await pool.query('SELECT state,settlement_reason,create_failure_reason FROM quota_reservations WHERE id=$1',[id])).rows)
        .toEqual([{state:'settled',settlement_reason:'session_create_failed',create_failure_reason:'start_fail'}])
      expect((await preview()).team).toBe(0)
    })

    test.each(['uncertain', 'duplicate_request', 'bound'])('retains the slot for create outcome %s', async scenario => {
      const { calls } = await chat(scenario)
      const claimed = (await dispatcher.claim(calls[0]))!
      const worker = new TeamDispatchService(second, { send: () => false })
      const receipt = {
        type: 'collaboration_dispatch_receipt', request_id: claimed.providerRequestId,
        collaboration: claimed.authorization, status: scenario === 'uncertain' ? 'uncertain' : 'rejected',
        reason: scenario === 'bound' ? 'start_fail' : scenario,
        ...(scenario === 'bound' ? { session_id: 'already-created' } : {}),
      }
      await worker.handleDaemonEvent('host', user, receipt)
      const call = await dispatcher.callAccounting(claimed.callId)
      expect(call.state).toBe(scenario === 'bound' ? 'failed' : 'uncertain')
      expect(await readSessionSync(second, user)).toMatchObject([{kind: 'reserved'}])
      if (scenario !== 'bound') {
        await worker.handleDaemonEvent('host', user, { ...receipt, status: 'rejected', reason: 'start_fail' })
        expect(await readSessionSync(second, user)).toEqual([])
      }
    })
    test.each(['idle', 'completed'])('a rejected message to an %s session releases only its grant', async status => {
      const { calls, room } = await chat('message')
      const create = (await dispatcher.claim(calls[0]))!
      expect(await dispatcher.bindNativeSession(create.callId, 'host', user, 'existing')).toBe(true)
      await materializeFixtureSession(pool, create.callId, status === 'completed')
      await pool.query("UPDATE collaboration_calls SET state='completed',finished_at=now() WHERE call_id=$1", calls)
      const next = await rooms.appendMessage({
        sessionId: room, actorUserId: user, requestId: 'follow-up', content: 'continue',
        targetMode: 'all', targetOfferIds: [], referenceEventId: null,
      })
      const message = (await dispatcher.claim(next.call_ids[0]))!
      expect(message.authorization.operation).toBe('message')
      await new TeamDispatchService(second, { send: () => false }).handleDaemonEvent('host', user, {
        type: 'collaboration_dispatch_receipt', request_id: message.providerRequestId, session_id: 'existing',
        status: 'rejected', reason: 'quota_grant_invalid', collaboration: message.authorization,
      })
      expect((await dispatcher.callAccounting(message.callId)).state).toBe('failed')
      const table = status === 'idle' ? 'session_message_admissions' : 'quota_reservations'
      expect((await pool.query(`SELECT state FROM ${table} WHERE id=$1`, [message.grant.reservationId])).rows[0].state)
        .toBe(status === 'idle' ? 'completed' : 'settled')
      expect((await readSessionSync(second, user)).map(item => item.session_id)).toEqual(status === 'idle' ? ['existing'] : [])
    })
    test('dispatch derives the Team from the room, never from the outgoing command, and sends once',async()=>{
      const {room,calls:[id]}=await chat('once')
      const send=vi.fn(()=>true)
      const service=new TeamDispatchService(pool,{send})
      try {
        await Promise.all([service.dispatch(id),service.dispatch(id)])
        await service.dispatch(id)
        expect(send).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ownerUserId:user,daemonId:'host',
          command:expect.objectContaining({collaboration:expect.objectContaining({team_session_id:room,call_id:id})})}))
        expect(room).not.toBe(teamId)
      } finally {await service.stop()}
    })

    test.each(['before','after'] as const)('mismatched offer Team %s claim never sends, even with both memberships',async when=>{
      const {calls:[id]}=await chat('changed-team')
      const other=(await teams.createTeam({actorUserId:user,name:'Other',requestId:'other-team'})).team.id
      const move=()=>pool.query('UPDATE team_agent_offers SET team_id=$1 WHERE offer_id=$2',[other,offer])
      if (when==='before') await move()
      const send=vi.fn(()=>true)
      const service=new TeamDispatchService(pool,{send},{},{
        memoryContextBridge:{prepareDispatch:async()=>{if (when==='after') await move()}} as any,
      })
      try {
        await service.dispatch(id)
        expect(send).not.toHaveBeenCalled()
        expect((await dispatcher.callAccounting(id)).state).toBe('blocked')
        expect(await readSessionSync(pool,user)).toEqual([])
      } finally {await service.stop()}
    })

    test('an internally substituted Team or initiator cannot authorize a create',async()=>{
      const {calls:[id]}=await chat('pinned')
      const claim=(await dispatcher.claim(id))!
      expect(claim.teamId).toBe(teamId)
      expect(claim.initiatorUserId).toBe(user)
      const send=vi.fn(()=>true)
      for (const change of [{teamId:claim.authorization.team_session_id},{initiatorUserId:user+1}])
        expect(await dispatcher.sendIfEnabled(id,send,{...claim,...change})).toBe('access_denied')
      expect(send).not.toHaveBeenCalled()
    })

    async function continuation(status: 'idle'|'completed'='idle') {
      const { calls, room } = await chat('internal')
      const first = (await dispatcher.claim(calls[0]))!
      await dispatcher.bindNativeSession(first.callId,'host',user,'existing')
      await materializeFixtureSession(pool,first.callId,status==='completed')
      await pool.query("UPDATE collaboration_calls SET state='completed',finished_at=now() WHERE call_id=$1", calls)
      const next = await rooms.appendMessage({sessionId:room,actorUserId:user,requestId:'follow',
        content:'continue',targetMode:'all',targetOfferIds:[],referenceEventId:null})
      return next.call_ids[0]
    }

    test.each(['allowed','wrong team','revoked','off','offline'])(
      'pilot service to Router to local daemon: %s', async mode => {
        const id = await continuation()
        const file = join(mkdtempSync(join(tmpdir(), 'dispatch-')), 'policy.json')
        vi.stubEnv('POCKETCTL_PILOT_USERS', String(user))
        vi.stubEnv('POCKETCTL_PILOT_FILE', file)
        const save = (enabled: boolean) => writeFileSync(file, JSON.stringify({[user]: {expires:Date.now()+60000,
          revision: enabled ? '1' : '2', teams: [mode === 'wrong team' ? 'elsewhere' : teamId],
          hosts: ['host'], sources: ['daemon'], allow: enabled ? ['automatic'] : [],
        }}))
        save(mode !== 'off')
        const { Router } = await import('../router.js')
        const router = new Router(pool)
        const frames: any[] = []
        const ws = { readyState: mode === 'offline' ? 3 : 1, bufferedAmount: 0,
          send: (frame: string) => frames.push(JSON.parse(frame)) }
        ;(router as any).daemons.set('host', {ws, daemonId:'host', userId:user,
          collaborationCapabilities:['team_collaboration_dispatch_v1']})
        const worker = new TeamDispatchService(pool, {
          // After the real claim, before final transaction authorization.
          quotaChanged: () => { if (mode === 'revoked') save(false) },
          send: input => router.sendTeamCommand(input.daemonId,input.ownerUserId,input.capability,input.command),
        })
        try {
          await worker.dispatch(id)
          await worker.dispatch(id)
          const row=(await pool.query('SELECT state,outcome FROM collaboration_calls WHERE call_id=$1',[id])).rows[0]
          if (mode === 'allowed') {
            expect(row.state).toBe('dispatched')
            expect(frames).toHaveLength(1)
            expect(frames[0]).toMatchObject({type:'collaboration_user_message',session_id:'existing',msg_id:id})
            expect(frames[0]).not.toHaveProperty('team_id')
          } else {
            expect(frames).toHaveLength(0)
            expect(row).toMatchObject({state:'blocked',
              outcome:mode === 'offline' ? 'daemon_unavailable' : 'team_access_revoked'})
          }
        } finally {
          await worker.stop()
          ;(router as any).daemons.delete('host')
          router.stop()
        }
      }, 30000,
    )

    test.each(['idle','completed'] as const)('only one internal %s continuation wins; personal envelope stays denied', async status=>{
      const id = await continuation(status)
      const claims = await Promise.all([dispatcher.claim(id),new TeamDispatchRepository(second).claim(id)])
      expect(claims.filter(Boolean)).toHaveLength(1)
      const claim = claims.find(Boolean)!
      const input = {userId:user,daemonId:'host',sessionId:'existing',requestId:claim.providerRequestId,
        limit:4,command:dispatchCommand(claim)}
      expect(await admitSessionMessage(pool,input)).toMatchObject({kind:'forbidden'})
      const send=vi.fn(()=>true)
      for (const change of [{daemon_id:'wrong'},{owner_user_id:user+1},{offer_id:'wrong'}]) {
        expect(await dispatcher.sendIfEnabled(id,send,{...claim,authorization:{...claim.authorization,...change}})).toBe('access_denied')
      }
      expect(send).not.toHaveBeenCalled()
      expect(await dispatcher.sendIfEnabled(id,()=>true,claim)).toBe('sent')
      await dispatcher.markReceiptTimedOut(id)
      expect(await dispatcher.claim(id)).toBeNull()
      expect(await dispatcher.sendIfEnabled(id,()=>true,claim)).toBe('unavailable')
      await upsertSession(pool,'personal','host','codex','/fixture','idle','Private','daemon',undefined,user,undefined,'managed')
      expect(await admitSessionMessage(pool,{...input,sessionId:'personal',requestId:'mine',
        command:{type:'user_message',session_id:'personal',content:'hello'}})).toMatchObject({kind:'continue'})
    })

    test.each([
      ['member',"UPDATE collaboration_team_memberships SET role='viewer'"],
      ['participant',"UPDATE collaboration_session_participants SET state='removed'"],
      ['offer',"UPDATE team_agent_offers SET revision=revision+1"],
      ['binding',"UPDATE collaboration_session_agent_bindings SET revision=revision+1"],
      ['session',"UPDATE collaboration_session_agent_bindings SET native_session_id='other'"],
      ['paused',"UPDATE collaboration_sessions SET state='paused'"],
      ['archive',"UPDATE sessions SET archived_at=now()"],
      ['retired',"UPDATE sessions SET sync_stopped_at=now()"],
      ['host',"UPDATE daemons SET status='offline'"],
      ['expiry',"UPDATE session_message_admissions SET expires_at=now()-interval '1 second'"],
      ['capability',"UPDATE daemons SET collaboration_capabilities='[]'"],
    ])('changed %s prevents transport after claim',async (_name,sql)=>{
      const id = await continuation()
      const claim = (await dispatcher.claim(id))!
      expect(claim).toBeTruthy()
      await second.query(sql)
      const send=vi.fn(()=>true)
      expect(await dispatcher.sendIfEnabled(id,send,claim)).not.toBe('sent')
      expect(send).not.toHaveBeenCalled()
    })

    test('a different managed root on the same owner and daemon cannot become the continuation',async()=>{
      const id=await continuation()
      await upsertSession(pool,'personal','host','codex','/fixture','idle','Private','daemon',undefined,user,undefined,'managed')
      await pool.query("UPDATE collaboration_session_agent_bindings SET native_session_id='personal'")
      expect(await dispatcher.claim(id)).toBeNull()
      expect((await pool.query("SELECT 1 FROM session_message_admissions WHERE session_id='personal'")).rowCount).toBe(0)
    })

    test('late rejection for expired grant only settles that call and replay cannot affect its successor',async()=>{
      const id=await continuation()
      const first=(await dispatcher.claim(id))!
      await pool.query("UPDATE session_message_admissions SET expires_at=now()-interval '1 second' WHERE id=$1",[first.grant.reservationId])
      expect(await dispatcher.markReceiptTimedOut(id)).toBe(true)
      const service=new TeamDispatchService(second,{send:()=>false})
      const receipt={type:'collaboration_dispatch_receipt',request_id:first.providerRequestId,
        session_id:'existing',status:'rejected',reason:'quota_grant_invalid',collaboration:first.authorization}
      await service.handleDaemonEvent('host',user,{...receipt,request_id:'wrong'})
      expect((await dispatcher.callAccounting(id)).state).toBe('uncertain')
      await service.handleDaemonEvent('host',user,receipt)
      expect((await dispatcher.callAccounting(id)).state).toBe('failed')
      const next=await rooms.appendMessage({sessionId:first.authorization.team_session_id,actorUserId:user,
        requestId:'after',content:'next',targetMode:'all',targetOfferIds:[],referenceEventId:null})
      const successor=(await dispatcher.claim(next.call_ids[0]))!
      expect(successor.grant.reservationId).not.toBe(first.grant.reservationId)
      await service.handleDaemonEvent('host',user,receipt)
      expect((await dispatcher.callAccounting(successor.callId)).state).toBe('dispatched')
      expect((await pool.query('SELECT state FROM session_message_admissions WHERE id=$1',
        [successor.grant.reservationId])).rows[0].state).toBe('issued')
    })

    test('reject ambiguous active binding before admission',async()=>{
      const id=await continuation()
      const other=await chat('other')
      await pool.query("UPDATE collaboration_session_agent_bindings SET native_session_id='existing' WHERE team_session_id=$1",[other.room])
      expect(await dispatcher.claim(id)).toBeNull()
    })

    test('two chats compete across relays, cancellation cannot dispatch later', async () => {
      const a = await chat('a'),
        b = await chat('b')
      const grants = await Promise.all([
        dispatcher.claim(a.calls[0]),
        new TeamDispatchRepository(second).claim(b.calls[0]),
      ])
      expect(grants.filter(Boolean)).toHaveLength(1)
      const wait = grants[0] ? b : a
      expect((await rooms.listCalls(wait.room, user))[0].queue_reason).toBe('quota_chats')
      expect((await rooms.queueUsage(wait.room, wait.calls[0], user)).items).toHaveLength(1)
      await rooms.cancelQueuedCall(wait.room, wait.calls[0], user)
      expect(await dispatcher.claim(wait.calls[0])).toBeNull()
    })
    test('queues one agent without reserving, promotion after live policy takes one slot', async () => {
      const other = await share('claude-code', 2)
      const policy = initialPolicy()
      policy.plans.free.maxParallelAgentsPerTeamSession = 1
      await publishPolicy(pool, { ...audit, policy, expectedVersion: 1 })
      const { room, calls } = await chat('a', [offer, other.id])
      expect(await dispatcher.claim(calls[0])).toBeTruthy()
      expect(await dispatcher.claim(calls[1])).toBeNull()
      expect((await rooms.listCalls(room, user)).find((c) => c.id === calls[1]).queue_reason).toBe(
        'quota_parallel',
      )
      expect(
        (await getQuotaSnapshot(second, user, policy.plans.free)).resources.concurrent_sessions.reserved,
      ).toBe(1)
      policy.plans.free.maxParallelAgentsPerTeamSession = 2
      await publishPolicy(second, { ...audit, policy, expectedVersion: 2 })
      const promoted = await Promise.all([
        dispatcher.claim(calls[1]),
        new TeamDispatchRepository(second).claim(calls[1]),
      ])
      expect(promoted.filter(Boolean)).toHaveLength(1)
    })
    test('a queued Team task is visible on both APIs and promoted after a personal slot is released', async () => {
      for (const id of ['p1', 'p2'])
        await upsertSession(
          pool,
          id,
          'host',
          'codex',
          '/tmp',
          'idle',
          id,
          'daemon',
          undefined,
          user,
          undefined,
          'managed',
        )
      const { room, calls } = await chat('queue')
      expect(await dispatcher.claim(calls[0])).toBeNull()
      const queue = { id: calls[0], reason: 'quota_sync', can_cancel: true }
      expect((await rooms.getSession(room, user)).agent_bindings[0].queued_call).toEqual(queue)
      expect((await rooms.listCalls(room, user))[0]).toMatchObject({
        queue_reason: 'quota_sync',
        can_cancel: true,
      })
      expect((await pool.query('SELECT 1 FROM quota_reservations WHERE user_id=$1', [user])).rowCount).toBe(0)
      await pool.query("UPDATE sessions SET status='completed' WHERE session_id='p1'")
      await pool.query('UPDATE collaboration_calls SET quota_retry_at=now() WHERE call_id=$1', calls)
      expect(await dispatcher.listPendingCallIds()).toContain(calls[0])
      expect(await new TeamDispatchRepository(second).claim(calls[0])).toBeTruthy()
      await expect(rooms.cancelQueuedCall(room, calls[0], user)).rejects.toMatchObject({ code: 'invalid_state' })
      expect((await rooms.getSession(room, user)).agent_bindings[0].queued_call).toBeUndefined()
    })
    test('each agent uses its provider account and only that account sees the personal wait reason', async () => {
      const other = (
        await pool.query(
          "INSERT INTO users(email,password_hash,team_enabled) VALUES('other@example.test','x',true) RETURNING id",
        )
      ).rows[0].id
      await pool.query(
        "INSERT INTO collaboration_team_memberships(membership_id,team_id,user_id,role) VALUES('member',$1,$2,'member')",
        [teamId, other],
      )
      await pool.query(
        `INSERT INTO daemons(daemon_id,hostname,agents,status,user_id,collaboration_capabilities)
      SELECT 'host-b','another',agents,'online',$1,collaboration_capabilities FROM daemons WHERE daemon_id='host'`,
        [other],
      )
      const secondOffer = await teams.addAgentOffer({
        actorUserId: other,
        teamId,
        provider: 'claude-code',
        runtimeProfileId: null,
        expectedRevision: 2,
        daemonId: 'host-b',
        requestId: 'share-other',
      })
      for (const id of ['private1', 'private2'])
        await upsertSession(
          pool,
          id,
          'host-b',
          'codex',
          '/tmp',
          'idle',
          id,
          'daemon',
          undefined,
          other,
          undefined,
          'managed',
        )
      await setWhitelist(second, { ...audit, userId: user, enabled: true })
      const { room } = await chat('mixed', [offer, secondOffer.id])
      const calls = await rooms.listCalls(room, user)
      const own = calls.find((c) => c.offer_id === offer)!,
        waiting = calls.find((c) => c.offer_id === secondOffer.id)!
      expect(await dispatcher.claim(own.id)).toBeTruthy()
      expect(await dispatcher.claim(waiting.id)).toBeNull()
      const view = async (actor: number) => (await rooms.listCalls(room, actor)).find((c) => c.id === waiting.id)
      expect(await view(user)).toMatchObject({ queue_reason: 'queued', can_cancel: true })
      expect(await view(other)).toMatchObject({ queue_reason: 'quota_sync', can_cancel: true })
      const snapshot = await rooms.getSession(room, user)
      expect(snapshot.agent_bindings.find((b) => b.offer_id === secondOffer.id)?.queued_call?.reason).toBe(
        'queued',
      )
      await expect(rooms.queueUsage(room, waiting.id, user)).rejects.toBeTruthy()
      await setWhitelist(pool, { ...audit, userId: other, enabled: true })
      expect(await dispatcher.claim(waiting.id)).toBeTruthy()
    })
    test('Pro applies a finite slot cap; exemption is immediate and removal preserves existing usage', async () => {
      await pool.query("UPDATE users SET plan='pro' WHERE id=$1", [user])
      const policy = initialPolicy()
      policy.plans.pro.maxConcurrentSessions = 1
      await publishPolicy(pool, { ...audit, expectedVersion: 1, policy })
      await upsertSession(
        pool,
        'p1',
        'host',
        'codex',
        '/tmp',
        'idle',
        'local',
        'daemon',
        undefined,
        user,
        undefined,
        'managed',
      )
      const { calls } = await chat('pro')
      expect(await dispatcher.claim(calls[0])).toBeNull()
      await setWhitelist(second, { ...audit, userId: user, enabled: true })
      expect(await dispatcher.claim(calls[0])).toBeTruthy()
      await setWhitelist(second, { ...audit, userId: user, enabled: false })
      const snapshot = await getQuotaSnapshot(pool, user, policy.plans.pro)
      expect(snapshot.resources.concurrent_sessions).toMatchObject({ limit: 1, used: 1, reserved: 1 })
      expect(
        await reserveConcurrentSession(second, {
          userId: user,
          daemonId: 'host',
          requestId: 'personal-create',
          operation: 'create',
          limit: null,
          publishedLimits: true,
        }),
      ).toMatchObject({ allowed: false })
    })
    test('idle root remains charged until confirmed by its own daemon', async () => {
      const { calls } = await chat('a')
      await upsertSession(
        pool,
        'native',
        'host',
        'codex',
        '/tmp',
        'idle',
        'team',
        'daemon',
        undefined,
        user,
        undefined,
        'managed',
      )
      await pool.query(
        "UPDATE collaboration_calls SET state='completed',native_session_id='native',finished_at=now()-interval '90 seconds' WHERE call_id=$1",
        calls,
      )
      await pool.query(
        "UPDATE collaboration_session_agent_bindings SET native_session_id='native' WHERE offer_id=$1",
        [offer],
      )
      let ticket = ''
      await setWhitelist(second, { ...audit, userId: user, enabled: true })
      await requestIdlePauses(pool, {
        send() {
          throw Error('Unlimited slots must not trigger a pause')
        },
      })
      expect((await readSessionSync(pool, user))[0].release_at).toBeUndefined()
      await setWhitelist(second, { ...audit, userId: user, enabled: false })
      await requestIdlePauses(pool, {
        send({ command }) {
          ticket = String(command.request_id)
          return true
        },
      })
      expect(ticket).toBeTruthy()
      expect((await readSessionSync(pool, user))[0]).toMatchObject({ kind: 'team', releasing: true })
      expect(await confirmTeamPause(pool, user, 'wrong', 'native', ticket)).toBe(false)
      const first = ticket
      expect(await confirmTeamPause(pool, user, 'host', 'native', first, false)).toBe(true)
      expect((await readSessionSync(pool, user))[0]).toMatchObject({ kind: 'team', releasing: false })
      await pool.query("UPDATE sessions SET team_pause_sent_at=NULL WHERE session_id='native'")
      await requestIdlePauses(pool, {
        localPauseDaemons: () => ['host'],
        send({ command }) {
          ticket = String(command.request_id)
          return true
        },
      })
      expect(ticket).not.toBe(first)
      expect(await confirmTeamPause(pool, user, 'host', 'native', first)).toBe(false)
      expect(await confirmTeamPause(pool, user, 'host', 'native', ticket)).toBe(true)
      expect(await readSessionSync(pool, user)).toEqual([])
      const sessionId = (
        await pool.query('SELECT team_session_id FROM collaboration_calls WHERE call_id=$1', calls)
      ).rows[0].team_session_id
      const next = await rooms.appendMessage({
        sessionId,
        actorUserId: user,
        requestId: 'next',
        content: 'next',
        targetMode: 'all',
        targetOfferIds: [],
        referenceEventId: null,
      })
      expect(await dispatcher.claim(next.call_ids[0])).toMatchObject({ nativeSessionId: 'native' })
      expect((await readSessionSync(pool, user))[0]).toMatchObject({ kind: 'reserved' })
    })
  },
)

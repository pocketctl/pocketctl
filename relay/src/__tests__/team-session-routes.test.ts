import Fastify from 'fastify'
import { describe, expect, test, vi } from 'vitest'

import { resolveTeamCollaborationConfig } from '../team/config.js'
import { TeamRepositoryError } from '../team/repository.js'
import { registerTeamSessionRoutes } from '../team/session-routes.js'
import type { TeamSessionService } from '../team/session-service.js'

function appFor(overrides: Record<string, unknown>, writes = true) {
  const service = {
    listSessions: vi.fn(async () => []),
    getSession: vi.fn(),
    createSession: vi.fn(),
    updateSession: vi.fn(),
    addParticipant: vi.fn(),
    removeParticipant: vi.fn(),
    changeBinding: vi.fn(),
    listEvents: vi.fn(async () => ({ events: [], next_cursor: null })),
    appendMessage: vi.fn(),
    ...overrides,
  }
  const app = Fastify()
  registerTeamSessionRoutes(app, {
    config: resolveTeamCollaborationConfig({ TEAM_COLLABORATION: writes ? 'on' : 'off' }),
    service: service as unknown as TeamSessionService,
    verifyAccessToken: async token => token === 'valid' ? { userId: 23 } : null,
    getDatabaseReady: () => true,
  })
  return { app, service }
}

describe('Team shared session routes', () => {
  test('read-only mode requires distinct named recipients and an explicit Context version', async () => {
    const appendMessage = vi.fn(async () => ({event:{id:'event'}, call_ids:['call']}))
    const {app} = appFor({appendMessage})
    const post = (overrides: Record<string, unknown>) => app.inject({method:'POST', url:'/api/team/sessions/s/events', headers:{authorization:'Bearer valid'},
      payload:{request_id:'q',content:'Review this',target_mode:'readonly_offer',target_offer_ids:['o'],context_version:0,...overrides}})
    for (const invalid of [{target_offer_ids:[]},{target_offer_ids:['o','o']},{target_offer_ids:[' ']},{context_version:null},{context_version:-1},{context_version:'1'}]) {
      expect((await post(invalid)).statusCode).toBe(400)
    }
    expect(appendMessage).not.toHaveBeenCalled()
    expect((await post({})).statusCode).toBe(201)
    expect(appendMessage).toHaveBeenCalledWith(expect.objectContaining({actorUserId:23,targetMode:'readonly_offer',targetOfferIds:['o'],contextVersion:0}))
    expect((await post({target_offer_ids:['o','other']})).statusCode).toBe(201)
    expect(appendMessage).toHaveBeenLastCalledWith(expect.objectContaining({targetOfferIds:['o','other']}))
    await app.close()
  })
  test('looks up only the authenticated actor assignment receipt and distinguishes absence from denied access', async () => {
    const taskByRequest = vi.fn(async (session: string, _actor: number, key: string) => ({ operation:'assign_task', team_session_id:session, request_id:key, found:false, response:null }))
    const { app } = appFor({ taskByRequest })
    const url = '/api/team/sessions/css_1/tasks/by-request/original%20request'
    expect((await app.inject({method:'GET',url})).statusCode).toBe(401)
    expect(taskByRequest).not.toHaveBeenCalled()
    const response = await app.inject({method:'GET',url,headers:{authorization:'Bearer valid'}})
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store'); expect(response.json()).toMatchObject({found:false,request_id:'original request'})
    expect(taskByRequest).toHaveBeenCalledWith('css_1',23,'original request')
    taskByRequest.mockRejectedValueOnce(new TeamRepositoryError('team_not_found','denied'))
    expect((await app.inject({method:'GET',url,headers:{authorization:'Bearer valid'}})).statusCode).toBe(404)
    await app.close()
  })
  test('keeps assignment receipt recovery readable when new writes are disabled', async () => {
    const taskByRequest = vi.fn(async () => ({ operation:'assign_task', team_session_id:'s', request_id:'key', found:false, response:null }))
    const assignTask = vi.fn()
    const { app } = appFor({taskByRequest, assignTask}, false)
    const headers = {authorization:'Bearer valid'}
    expect((await app.inject({method:'GET',url:'/api/team/sessions/s/tasks/by-request/key',headers})).statusCode).toBe(200)
    expect((await app.inject({method:'POST',url:'/api/team/sessions/s/tasks',headers,payload:{request_id:'key',instruction:'test',acceptance:'proof',target_offer_ids:['offer'],context_version:0}})).statusCode).toBe(503)
    expect(assignTask).not.toHaveBeenCalled()
    await app.close()
  })
  test('creates a human-only session with explicit participants and rejects malformed selections', async () => {
    const { app, service } = appFor({ createSession: vi.fn(async () => ({ id: 'css_humans' })) })
    const payload = {request_id: 'humans', title: '群聊', offer_ids: [], participant_user_ids: [24,25]}
    const response = await app.inject({method:'POST',url:'/api/team/teams/t1/sessions',headers:{authorization:'Bearer valid'},payload})
    expect(response.statusCode).toBe(201)
    expect(service.createSession).toHaveBeenCalledWith(expect.objectContaining({actorUserId:23,offerIds:[],participantUserIds:[24,25]}))
    for (const invalid of [{participant_user_ids:[24,'25']},{participant_user_ids:[0]},{offer_ids:['ok',null]},{participant_user_ids:'24'}]) {
      expect((await app.inject({method:'POST',url:'/api/team/teams/t1/sessions',headers:{authorization:'Bearer valid'},payload:{...payload,...invalid}})).statusCode).toBe(400)
    }
    await app.close()
  })
  test('reads call status through authenticated participant authorization', async () => {
    const { app } = appFor({ listCalls: async (_session: string, actor: number) => [{ id: 'ccl_1', state: 'uncertain', actor }] })
    expect((await app.inject({ method: 'GET', url: '/api/team/sessions/css_1/calls' })).statusCode).toBe(401)
    const response = await app.inject({ method: 'GET', url: '/api/team/sessions/css_1/calls', headers: { authorization: 'Bearer valid' } })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ calls: [{ id: 'ccl_1', state: 'uncertain', actor: 23 }] })
    await app.close()
  })
  test('records the authenticated author and rejects a supplied author', async () => {
    const appendMessage = vi.fn(async input => ({ event: { id: 'cev_1', author_user_id: input.actorUserId }, call_ids: [] }))
    const { app, service } = appFor({ appendMessage })
    const forged = await app.inject({
      method: 'POST', url: '/api/team/sessions/css_1/events', headers: { authorization: 'Bearer valid' },
      payload: { request_id: 'forged-author', content: 'hello', target_mode: 'discussion', author_user_id: 99 },
    })
    expect(forged.statusCode).toBe(400)
    expect(service.appendMessage).not.toHaveBeenCalled()

    const response = await app.inject({
      method: 'POST', url: '/api/team/sessions/css_1/events', headers: { authorization: 'Bearer valid' },
      payload: { request_id: 'server-author', content: ' hello ', target_mode: 'discussion' },
    })
    expect(response.statusCode).toBe(201)
    expect(appendMessage).toHaveBeenCalledWith({
      sessionId: 'css_1', actorUserId: 23, requestId: 'server-author', content: 'hello',
      targetMode: 'discussion', targetOfferIds: [], referenceEventId: null,
    })
    await app.close()
  })

  test('conceals sessions when membership or participant access is missing', async () => {
    const { app } = appFor({
      getSession: vi.fn(async () => { throw new TeamRepositoryError('team_not_found', 'shared session not found') }),
      listEvents: vi.fn(async () => { throw new TeamRepositoryError('team_not_found', 'shared session not found') }),
    })
    const detail = await app.inject({ method: 'GET', url: '/api/team/sessions/css_foreign', headers: { authorization: 'Bearer valid' } })
    expect(detail.statusCode).toBe(404)
    const history = await app.inject({ method: 'GET', url: '/api/team/sessions/css_foreign/events', headers: { authorization: 'Bearer valid' } })
    expect(history.statusCode).toBe(404)
    await app.close()
  })

  test('requires revisions for lifecycle and participant mutations', async () => {
    const { app, service } = appFor({})
    const paused = await app.inject({
      method: 'PATCH', url: '/api/team/sessions/css_1', headers: { authorization: 'Bearer valid' },
      payload: { request_id: 'pause-without-revision', state: 'paused' },
    })
    expect(paused.statusCode).toBe(400)
    expect(service.updateSession).not.toHaveBeenCalled()
    await app.close()
  })
})

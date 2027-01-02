import Fastify from 'fastify'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import type { ShareRecord, ShareStore } from '../session-share/store.js'
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

const shareTestKey = 'share-test-key'
// The stored grant and its JWT must share the same issuance time, as in production.
let fixtureIssuedAt: number

type ShareClaims = { userId: number; sessionId: string }
function memoryStore(): ShareStore & {rows: Map<string,ShareRecord>} {
  const time=new Date(fixtureIssuedAt*1000)
  const row:ShareRecord={id:'11111111-1111-4111-8111-111111111111',user_id:7,session_id:'ses_1',title:'Example',created_at:time,expires_at:new Date(+time+900000),revoked_at:null,server_time:time}
  const rows=new Map([[row.id,row]]),requests=new Map<string,string>()
  const get=async(userId:number,id:string)=>{const r=rows.get(id);return r&&r.user_id===userId?{...r,server_time:new Date()}:null}
  return {rows,get,
    async list(userId,sessionId){return [...rows.values()].filter(r=>r.user_id===userId&&(!sessionId||r.session_id===sessionId)&&!r.revoked_at&&+r.expires_at>Date.now())},
    async create(userId,sessionId,requestId){const key=`${userId}:${requestId}`,id=requests.get(key);if(id)return (await get(userId,id))!;const r={...row,id:randomUUID(),user_id:userId,session_id:sessionId};rows.set(r.id,r);requests.set(key,r.id);return r},
    async revoke(userId,id){const r=await get(userId,id);if(!r)return null;r.revoked_at??=new Date();rows.set(id,r);return r}
  }
}

describe('temporary session share links', () => {
  const apps: Array<ReturnType<typeof Fastify>> = []
  let registerSessionShareRoutes: any
  let signSessionShareToken: (userId: number, sessionId: string) => string
  let verifySessionShareToken: (token: string) => ShareClaims | null

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', shareTestKey)
    const auth = await import('../auth.js')
    const routes = await import('../session-share-routes.js')
    signSessionShareToken = (userId,sessionId) => auth.signManagedSessionShareToken({userId,sessionId,shareId:'11111111-1111-4111-8111-111111111111',iat:fixtureIssuedAt,exp:fixtureIssuedAt+900})
    verifySessionShareToken = auth.verifyManagedSessionShareToken
    registerSessionShareRoutes = routes.registerSessionShareRoutes
  })

  beforeEach(() => {
    fixtureIssuedAt = Math.floor(Date.now() / 1000)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(apps.splice(0).map((app) => app.close()))
  })

  function makeApp(options: {
    owned?: (userId: number, sessionId: string) => boolean
    events?: any[]
    logger?: any
    store?: ShareStore
    history?: () => Promise<any[]>
    readPage?: typeof import('../session-share/page.js').readSharePage
  } = {}) {
    const app = Fastify(options.logger)
    apps.push(app)
    registerSessionShareRoutes(app, {
      pool: {},
      store: options.store ?? memoryStore(),
      publicIssuer: 'https://public.example',
      verifyAccessToken: vi.fn(async (token) => token === 'owner-access'
        ? { userId: 7 }
        : null),
      isSessionOwnedByUser: vi.fn(async (_pool, userId, sessionId) =>
        (options.owned ?? ((candidateUserId, candidateSessionId) =>
          candidateUserId === 7 && candidateSessionId === 'ses_1'))(userId, sessionId)),
      readPage: options.readPage ?? vi.fn(async (_pool, _session, cursor) => ({
        position: cursor ?? { after: '0', through: '10' },
        next: cursor?.after === '2' ? undefined : { after: '2', through: '10' },
        events: options.history ? await options.history() : options.events ?? [
        {
          id: 1,
          event_type: 'user_text',
          created_at: '2026-08-06T00:00:00.000Z',
          payload: { type: 'user_text', text: '<script>alert(1)</script>', marker: 'first-event' },
        },
        {
          id: 2,
          event_type: 'tool_result',
          created_at: '2026-08-06T00:00:01.000Z',
          payload: { type: 'tool_result', output: 'second-event' },
        },
      ],
      })),
      verifySessionShareToken,
    })
    return app
  }

  test('authenticated owner receives a 15-minute absolute URL from the configured public issuer', async () => {
    const app = makeApp()
    const before = Date.now()
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses_1/share-link',
      headers: {
        authorization: 'Bearer owner-access',
        host: 'attacker.invalid',
      },
      payload: {request_id:randomUUID()},
    })
    const after = Date.now()

    expect(response.statusCode).toBe(200)
    const body = response.json<{ url: string; expires_at: string }>()
    expect(body.url).toMatch(/^https:\/\/public\.example\/share\/session\/[A-Za-z0-9._-]+$/)
    expect(body.url).not.toContain('attacker.invalid')
    const expiresAt = Date.parse(body.expires_at)
    expect(expiresAt).toBeGreaterThanOrEqual(before + 14 * 60_000 + 50_000)
    expect(expiresAt).toBeLessThanOrEqual(after + 15 * 60_000 + 10_000)
  })

  test('share-link creation rejects missing or invalid authentication and hides unowned sessions', async () => {
    const app = makeApp({ owned: () => false })
    const missing = await app.inject({ method: 'POST', url: '/api/sessions/ses_1/share-link' })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses_1/share-link',
      headers: { authorization: 'Bearer invalid' },
    })
    const unowned = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses_1/share-link',
      headers: { authorization: 'Bearer owner-access' },
    })

    expect(missing.statusCode).toBe(401)
    expect(invalid.statusCode).toBe(401)
    expect(unowned.statusCode).toBe(404)
  })

  test('public viewer renders a bounded first page as escaped, non-cacheable HTML', async () => {
    const app = makeApp()
    const token = signSessionShareToken(7, 'ses_1')
    const response = await app.inject({ method: 'GET', url: `/share/session/${token}` })

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/html')
    expect(response.headers['cache-control']).toBe('no-store, private')
    expect(response.headers.pragma).toBe('no-cache')
    expect(response.headers['referrer-policy']).toBe('no-referrer')
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    const { readerIntegrity, readerScript } = await import('../session-share/reader.js')
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src '" + readerIntegrity + "'; connect-src 'self'",
    )
    expect(response.body).toContain('integrity="' + readerIntegrity + '"')
    expect((await app.inject('/share/session/reader.js')).body).toBe(readerScript)
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(response.body).not.toContain('first-event')
    expect(response.body).not.toContain('second-event')
    const cursor = response.body.match(/data-cursor="([^"]+)"/)![1]
    const raw = await app.inject('/share/session/' + token + '?page=' + cursor + '&detail=raw-1')
    expect(raw.statusCode).toBe(404)
    expect(raw.body).not.toContain('first-event')
    const detail = await app.inject('/share/session/' + token + '?page=' + cursor + '&detail=item-2')
    expect(detail.statusCode).toBe(404)
    expect(detail.body).not.toContain('second-event')
    expect(detail.body).not.toContain('first-event')
    expect(response.body).not.toContain('查看原始记录')
    expect(response.body).toContain('仅显示对话正文')
    expect(response.body).not.toContain('执行过程按需展开')
    expect(response.body).toContain('alert(1)')
    expect(response.body).not.toContain('<script>alert(1)</script>')
    expect(response.body).not.toMatch(/<script(?! defer src="\/share\/session\/reader.js")|<form|<iframe/i)
  })

  test('public viewer excludes document protocol events, metadata, and bodies', async () => {
    const app = makeApp({
      events: [
        { event_type: 'user_text', payload: { type: 'user_text', text: 'visible-message' } },
        {
          event_type: 'session_document_begin',
          payload: { type: 'session_document_begin', document_id: 'private-document', display_name: 'private.md' },
        },
        {
          event_type: 'session_document_chunk',
          payload: { type: 'session_document_chunk', chunk_data: 'private-body' },
        },
        {
          event_type: 'session_documents_changed',
          payload: { type: 'session_documents_changed', document_id: 'private-document' },
        },
      ],
    })
    const token = signSessionShareToken(7, 'ses_1')
    const response = await app.inject({ method: 'GET', url: `/share/session/${token}` })

    expect(response.statusCode).toBe(200)
    expect(response.body).toContain('visible-message')
    expect(response.body).not.toContain('private-document')
    expect(response.body).not.toContain('private.md')
    expect(response.body).not.toContain('private-body')
    expect(response.body).not.toContain('session_document')
  })

  test('public viewer remains available when fixture setup crosses a second boundary', async () => {
    const start = new Date(Math.floor(Date.now() / 1000) * 1000 + 999)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(start)
      const app = makeApp()
      vi.setSystemTime(new Date(start.getTime() + 1))
      const token = signSessionShareToken(7, 'ses_1')
      const response = await app.inject({ method: 'GET', url: `/share/session/${token}` })

      expect(response.statusCode).toBe(200)
      expect(response.body).toContain('class="user-message"')
    } finally {
      vi.useRealTimers()
    }
  })

  test('public viewer rejects signed timestamps that do not match the stored grant', async () => {
    const app = makeApp()
    const claims = jwt.decode(signSessionShareToken(7, 'ses_1')) as jwt.JwtPayload
    const token = jwt.sign({ ...claims, iat: claims.iat! + 1, exp: claims.exp! + 1 }, shareTestKey)

    expect((await app.inject(`/share/session/${token}`)).statusCode).toBe(404)
  })

  test('all invalid, expired, wrong-type, and mismatched share tokens return one generic unavailable page', async () => {
    const app = makeApp()
    const malformed = await app.inject({ method: 'GET', url: '/share/session/not-a-token' })
    const wrongTypeToken = jwt.sign(
      { type: 'access', userId: 7, email: 'owner@example.com' },
      shareTestKey,
      { expiresIn: '15m' },
    )
    const expiredToken = jwt.sign(
      { type: 'session_share', userId: 7, sessionId: 'ses_1' },
      shareTestKey,
      { expiresIn: -1 },
    )
    const mismatchToken = signSessionShareToken(8, 'ses_1')

    const responses = await Promise.all([
      app.inject({ method: 'GET', url: `/share/session/${wrongTypeToken}` }),
      app.inject({ method: 'GET', url: `/share/session/${expiredToken}` }),
      app.inject({ method: 'GET', url: `/share/session/${mismatchToken}` }),
    ])

    for (const response of [malformed, ...responses]) {
      expect(response.statusCode).toBe(404)
      expect(response.body).toBe(malformed.body)
      expect(response.body).not.toContain('ses_1')
      expect(response.body).not.toContain('first-event')
    }
  })

  test('share token verifier accepts only the dedicated exact claim shape', () => {
    const valid = signSessionShareToken(7, 'ses_1')
    const extraClaim = jwt.sign(
      { ...(jwt.decode(valid) as object), role: 'admin' },
      shareTestKey,
    )

    expect(verifySessionShareToken(valid)).toMatchObject({ userId: 7, sessionId: 'ses_1',shareId:'11111111-1111-4111-8111-111111111111' })
    expect(verifySessionShareToken(extraClaim)).toBeNull()
    expect(verifySessionShareToken('invalid')).toBeNull()
  })

  test('public share route suppresses the bearer token from request logs', async () => {
    let logs = ''
    const app = makeApp({
      logger: {
        logger: {
          level: 'info',
          stream: { write: (message: string) => { logs += message } },
        },
      },
    })
    const token = signSessionShareToken(7, 'ses_1')
    await app.inject({ method: 'GET', url: `/share/session/${token}` })

    expect(logs).not.toContain(token)
  })

  test('reopen and URL retrieval preserve the same grant; revoke invalidates public access and replay', async () => {
    const store=memoryStore(),app=makeApp({store}),headers={authorization:'Bearer owner-access'},payload={request_id:randomUUID()}
    const create=()=>app.inject({method:'POST',url:'/api/sessions/ses_1/share-link',headers,payload})
    const first=(await create()).json(),again=(await create()).json()
    expect(again).toMatchObject({id:first.id,url:first.url,expires_at:first.expires_at})
    const path=new URL(first.url).pathname
    expect((await app.inject(path)).statusCode).toBe(200)
    expect((await app.inject({url:`/api/share-links/${first.id}/url`,headers})).json().url).toBe(first.url)
    const listed=(await app.inject({url:'/api/share-links?session_id=ses_1',headers})).json()
    expect(listed.links.every((r:any)=>!r.url)).toBe(true)
    expect((await app.inject({method:'DELETE',url:`/api/share-links/${first.id}`,headers})).json().status).toBe('revoked')
    expect((await app.inject(path)).statusCode).toBe(404)
    expect((await app.inject({url:`/api/share-links/${first.id}/url`,headers})).statusCode).toBe(410)
    expect((await create()).json()).toMatchObject({id:first.id,status:'revoked',expires_at:first.expires_at})
    expect((await create()).json().url).toBeUndefined()
    expect((await app.inject({method:'DELETE',url:`/api/share-links/${first.id}`,headers})).json().status).toBe('revoked')
  })
  test('unowned management and legacy stateless links are unavailable',async()=>{
    const store=memoryStore(),app=makeApp({store}),headers={authorization:'Bearer owner-access'}
    store.rows.set('22222222-2222-4222-8222-222222222222',{...store.rows.values().next().value!,id:'22222222-2222-4222-8222-222222222222',user_id:8})
    for(const method of ['GET','DELETE'] as const)expect((await app.inject({method,url:'/api/share-links/22222222-2222-4222-8222-222222222222',headers})).statusCode).toBe(404)
    const legacy=jwt.sign({type:'session_share',userId:7,sessionId:'ses_1'},shareTestKey,{expiresIn:'15m'})
    expect((await app.inject(`/share/session/${legacy}`)).statusCode).toBe(404)
  })
  test('revocation during history read and database failure both fail closed',async()=>{
    const store=memoryStore(),token=signSessionShareToken(7,'ses_1')
    const history=vi.fn(async()=>{await store.revoke(7,'11111111-1111-4111-8111-111111111111');return []})
    const app=makeApp({store,history})
    expect((await app.inject(`/share/session/${token}`)).statusCode).toBe(404)
    expect(history).toHaveBeenCalledTimes(1)
    store.get=async()=>{throw new Error('database unavailable')}
    expect((await app.inject(`/share/session/${token}`)).statusCode).toBe(503)
  })

  test('public reads skip private pages but echo the requested cursor and retain the opening ceiling', async () => {
    const through = '9007199254741000'
    const pages = [
      {event_type:'session_document_chunk',payload:{text:'PRIVATE'}},
      {event_type:'agent_text',payload:{text:'https://example.com/PRIVATE'}},
      {event_type:'user_text',payload:{text:'Question'}},
      {event_type:'tool_result',payload:{output:'PRIVATE'}},
      {event_type:'agent_text',payload:{text:'PRIVATE',streaming:true}},
      {event_type:'agent_text',payload:{text:'Answer'}},
      {event_type:'tool_call',payload:{input:'PRIVATE'}},
    ]
    const reads: string[] = []
    const app = makeApp({readPage:async (_pool,_session,position={after:'0',through}) => {
      expect(position.through).toBe(through)
      const i = Number(position.after)
      reads.push(position.after)
      return {position,events:[{id:i+1,...pages[i]}],
        next:i+1<pages.length ? {after:String(i+1),through} : undefined}
    }})
    const path = '/share/session/' + signSessionShareToken(7, 'ses_1')
    const first = await app.inject(path)
    expect(first.body).toContain('Question')
    expect(first.body).not.toMatch(/PRIVATE|Answer|class="process"/)
    expect(reads).toEqual(['0','1','2'])
    const cursor = first.body.match(/data-next="([^"]+)"/)![1]
    const second = await app.inject(path+'?page='+cursor)
    const html = second.json().html
    expect(html).toContain('data-cursor="'+cursor+'"')
    expect(html).toContain('Answer')
    expect(html).not.toMatch(/PRIVATE|Question/)
    expect((await app.inject(path+'?page='+cursor)).json().html).toBe(html)
    const end = await app.inject(path+'?page='+html.match(/data-next="([^"]+)"/)[1])
    expect(end.json().html).toContain('data-next=""')
    expect(end.body).not.toContain('PRIVATE')
  })

  test('a fully filtered session ends in the empty state', async () => {
    const app = makeApp({events:[{id:1,event_type:'tool_result',payload:{output:'SECRET'}}]})
    const first = await app.inject('/share/session/' + signSessionShareToken(7, 'ses_1'))
    expect(first.body).toContain('暂无可显示的会话内容')
    expect(first.body).not.toMatch(/SECRET|data-next=/)
  })

  test('a private-only scan is bounded and a revoked cursor stops', async () => {
    const store = memoryStore()
    const reads: string[] = []
    const app = makeApp({store,readPage:async (_pool,_session,position={after:'0',through:'8'})=>{
      reads.push(position.after)
      const after = String(Number(position.after)+1)
      return {position,next:after===position.through ? undefined : {after,through:position.through},
        events:[{id:after,event_type:'unknown',payload:{type:'session_document_chunk',text:'SECRET'}}]}
    }})
    const path = '/share/session/' + signSessionShareToken(7, 'ses_1')
    const first = await app.inject(path)
    expect(first.body).not.toContain('SECRET')
    expect(reads).toEqual(['0','1','2','3'])
    const cursor = first.body.match(/data-next="([^"]+)"/)![1]
    const url = path + '?page=' + cursor
    const next = await app.inject(url)
    expect(next.json().html).toContain('data-next=""')
    expect(next.body).not.toContain('SECRET')
    expect(reads).toEqual(['0','1','2','3','4','5','6','7'])
    expect((await app.inject(url + '&detail=raw-1')).statusCode).toBe(404)
    expect((await app.inject(url + 'x')).statusCode).toBe(404)
    const other = await store.create(7, 'ses_1', randomUUID())
    const {signManagedSessionShareToken} = await import('../auth.js')
    const otherToken = signManagedSessionShareToken({userId:7,sessionId:'ses_1',shareId:other.id,iat:fixtureIssuedAt,exp:fixtureIssuedAt+900})
    expect((await app.inject('/share/session/' + otherToken + '?page=' + cursor)).statusCode).toBe(404)
    await store.revoke(7, '11111111-1111-4111-8111-111111111111')
    expect((await app.inject(url)).statusCode).toBe(404)
  })

  test('timeouts are retryable and never log input or exception data', async () => {
    let logs = ''
    vi.spyOn(console, 'warn').mockImplementation((...args) => { logs += JSON.stringify(args) })
    const app = makeApp({history:async()=>{throw Object.assign(new Error('sensitive'), {code:'57014'}) }})
    const token = signSessionShareToken(7, 'ses_1')
    const result = await app.inject('/share/session/' + token)
    expect(result.statusCode).toBe(503)
    expect(result.body).toContain('重新加载')
    expect(logs).toContain('history-timeout')
    expect(logs).not.toContain(token)
    expect(logs).not.toContain('sensitive')
  })

  test('bounds concurrent history reads and restores capacity after completion', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const history = vi.fn(async () => { await gate; return [] })
    const app = makeApp({history})
    const path = '/share/session/' + signSessionShareToken(7, 'ses_1')
    const active = Promise.all(Array.from({length:4},()=>app.inject(path)))
    try {
      await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(4))
      expect((await app.inject(path)).statusCode).toBe(503)
      expect(history).toHaveBeenCalledTimes(4)
    } finally {
      release()
      await active
    }
    expect((await app.inject(path)).statusCode).toBe(200)
  })

  test('expiry blocks follow-up reads even when a browser still has a valid page cursor', async () => {
    const history = vi.fn(async () => [{id:1,event_type:'user_text',payload:{text:'hello'}}])
    const app = makeApp({history})
    const path = '/share/session/' + signSessionShareToken(7, 'ses_1')
    const cursor = (await app.inject(path)).body.match(/data-next="([^"]+)"/)![1]
    vi.useFakeTimers({toFake:['Date']})
    try {
      vi.setSystemTime((fixtureIssuedAt+901)*1000)
      expect((await app.inject(path+'?page='+cursor)).statusCode).toBe(404)
      expect(history).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  test('production server registers the route with the resolved public issuer', () => {
    const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
    expect(source).toContain("import { registerSessionShareRoutes } from './session-share-routes.js'")
    expect(source).toMatch(/registerSessionShareRoutes\(app, \{\s*pool, publicIssuer,\s*async browserUser\(cookie\)/)
  })
})

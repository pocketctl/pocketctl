import { generateKeyPairSync } from 'crypto'
import jwt from 'jsonwebtoken'
import { registry } from '../metrics.js'
import { createCapabilityGrantService } from '../extensions/capability-routes.js'
import { describe, expect, test, vi } from 'vitest'
import {
  createMemoryContextGrantBroker,
  createMemoryMcpGrantBroker,
  handleMemoryContextGrantMessage,
  handleMemoryMcpGrantMessage,
} from '../extensions/grant-service.js'
import { verifyCapabilityGrant, verifyCapabilityGrantV2, resolveGrantKeyMaterial } from '../extensions/capability-grant.js'

const ISSUER = 'https://relay.example.test'

function keys() {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return resolveGrantKeyMaterial({
    EXTENSION_GRANT_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    EXTENSION_GRANT_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    EXTENSION_GRANT_KEY_ID: 'test-kid',
  })
}

function poolWith(installations: Array<{
  installation_id: string
  owner_user_id: number
  status: string
  enabled_services: string[]
}>) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/installation_id = .1 AND owner_user_id = .2/.test(sql)) {
        const [installationId, userId] = params as [string, number]
        const match = installations.find(row =>
          row.installation_id === installationId && row.owner_user_id === userId)
        return {
          rows: match ? [{
            provider_id: 'pocketctl-memory',
            owner_user_id: match.owner_user_id,
            status: match.status,
            enabled_services: match.enabled_services,
            config_version: 1,
          }] : [],
        }
      }
      if (/FROM extension_installations/.test(sql)) {
        return { rows: installations.filter(row => row.owner_user_id === (params as number[])[0]) }
      }
      return { rows: [] }
    }),
  }
}

const grantKeysMaterial = keys()

function brokerFor(installations: Parameters<typeof poolWith>[0], mode: 'enabled' | 'off' = 'enabled') {
  return createMemoryMcpGrantBroker({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pool: poolWith(installations) as any,
    issuer: ISSUER,
    mode,
    providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
    grantKeys: grantKeysMaterial,
  })
}

const BASE = {
  installation_id: '11111111-1111-4111-8111-111111111111',
  owner_user_id: 42,
  status: 'active',
  enabled_services: ['memory.search', 'memory.mcp'],
}

describe('agent MCP grant broker', () => {
  test('an authenticated daemon owner receives a verifiable memory.mcp grant with the provider origin', async () => {
    const broker = brokerFor([BASE])
    const result = await broker.requestGrant({ userId: 42 })
    expect(result.type).toBe('memory_mcp_grant_result')
    if (result.type !== 'memory_mcp_grant_result') return
    expect(result.installation_id).toBe(BASE.installation_id)
    expect(result.provider_public_origin).toBe('https://memory.example')
    const verified = verifyCapabilityGrant(verifiedKeys().publicKeyPem, result.grant, ISSUER)
    expect(verified).toMatchObject({
      userId: 42,
      providerId: 'pocketctl-memory',
      installationId: BASE.installation_id,
      services: ['memory.mcp'],
    })
  })

  test('unauthenticated daemons are refused without touching the database', async () => {
    const broker = brokerFor([BASE])
    const result = await broker.requestGrant({ userId: null })
    expect(result).toEqual({ type: 'memory_mcp_grant_error', code: 'unauthenticated' })
  })

  test('no installation, disabled service and inactive installations are distinct bounded errors', async () => {
    expect(await brokerFor([]).requestGrant({ userId: 42 }))
      .toEqual({ type: 'memory_mcp_grant_error', code: 'no_installation' })
    expect(await brokerFor([{ ...BASE, enabled_services: ['memory.search'] }]).requestGrant({ userId: 42 }))
      .toEqual({ type: 'memory_mcp_grant_error', code: 'service_disabled' })
    expect(await brokerFor([{ ...BASE, status: 'paused' }]).requestGrant({ userId: 42 }))
      .toEqual({ type: 'memory_mcp_grant_error', code: 'installation_not_active' })
    expect(await brokerFor([{ ...BASE, status: 'revoked' }]).requestGrant({ userId: 42 }))
      .toEqual({ type: 'memory_mcp_grant_error', code: 'installation_not_active' })
  })

  test('feature-disabled mode never mints', async () => {
    const result = await brokerFor([BASE], 'off').requestGrant({ userId: 42 })
    expect(result).toEqual({ type: 'memory_mcp_grant_error', code: 'feature_disabled' })
  })

  test('the WS message handler correlates request ids and never throws', async () => {
    const broker = brokerFor([BASE])
    const sent: string[] = []
    await handleMemoryMcpGrantMessage(broker, { userId: 42 }, { type: 'memory_mcp_grant', request_id: 'corr-1' }, payload => sent.push(payload))
    await handleMemoryMcpGrantMessage(broker, { userId: null }, { type: 'memory_mcp_grant', request_id: 'corr-2' }, payload => sent.push(payload))
    const first = JSON.parse(sent[0])
    const second = JSON.parse(sent[1])
    expect(first.type).toBe('memory_mcp_grant_result')
    expect(first.request_id).toBe('corr-1')
    expect(second).toEqual({ type: 'memory_mcp_grant_error', request_id: 'corr-2', code: 'unauthenticated' })
  })

  test('internal database failures surface only the bounded internal_error code', async () => {
    const failing = createMemoryMcpGrantBroker({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pool: { query: vi.fn(async () => { throw new Error('boom with secret data') }) } as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map(),
      grantKeys: keys(),
    })
    const sent: string[] = []
    await handleMemoryMcpGrantMessage(failing, { userId: 42 }, { type: 'memory_mcp_grant', request_id: 'x' }, payload => sent.push(payload))
    expect(JSON.parse(sent[0])).toEqual({ type: 'memory_mcp_grant_error', request_id: 'x', code: 'internal_error' })
    expect(sent[0]).not.toContain('boom')
  })
})

function verifiedKeys() {
  return grantKeysMaterial
}

describe('session-bound context grant broker (Phase 2)', () => {
  function contextPoolWith(input: {
    installations: Array<{ installation_id: string; owner_user_id: number; status: string; enabled_services: string[] }>
    ownedSessions: Array<{ session_id: string; user_id: number }>
  }) {
    return {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (/installation_id = .1 AND owner_user_id = .2/.test(sql)) {
          const [installationId, userId, sessionId] = params as [string, number, string | null]
          const match = input.installations.find(row =>
            row.installation_id === installationId && row.owner_user_id === userId)
          return {
            rows: match ? [{
              provider_id: 'pocketctl-memory',
              owner_user_id: match.owner_user_id,
              status: match.status,
              enabled_services: match.enabled_services,
              config_version: 1,
              session_owned: sessionId === null || input.ownedSessions.some(row =>
                row.user_id === userId && row.session_id === sessionId),
            }] : [],
          }
        }
        if (/FROM extension_installations i/.test(sql)) {
          const [userId, sessionId] = params as [number, string]
          const owned = input.ownedSessions.some(row =>
            row.user_id === userId && row.session_id === sessionId)
          return {
            rows: input.installations
              .filter(row => row.owner_user_id === userId)
              .map(row => ({
                installation_id: row.installation_id,
                status: row.status,
                enabled_services: row.enabled_services,
                session_owned: owned,
              })),
          }
        }
        if (/SELECT status, enabled_services FROM extension_installations/.test(sql)) {
          const [installationId] = params as [string, number]
          const match = input.installations.find(row => row.installation_id === installationId)
          return { rows: match ? [{ status: match.status, enabled_services: match.enabled_services }] : [] }
        }
        return { rows: [] }
      }),
    }
  }

  function contextBroker(input: Parameters<typeof contextPoolWith>[0]) {
    return createMemoryContextGrantBroker({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pool: contextPoolWith(input) as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: grantKeysMaterial,
    })
  }

  const INSTALL = {
    installation_id: '21111111-1111-4111-8111-111111111112',
    owner_user_id: 42,
    status: 'active',
    enabled_services: ['memory.search', 'memory.context'],
  }

  test('explicit personal plus shared Context grants bind the owned Session in the signed token',async()=>{
    const personal='11111111-1111-4111-8111-111111111111',shared='22222222-2222-4222-8222-222222222222',scope='33333333-3333-4333-8333-333333333333'
    const pool={query:vi.fn(async(sql:string,args:unknown[])=>{
      if(sql.includes('FROM sessions'))return{rows:args[0]==='owned-context'&&args[1]===42?[{'?column?':1}]:[]}
      if(sql.includes('FROM extension_installations i'))return{rows:[{installation_id:personal,provider_id:'pocketctl-memory',owner_user_id:42,status:'active',enabled_services:['memory.context'],config_version:1,owner_scope_kind:'personal',owner_scope_id:personal,authorization_epoch:1,membership_id:null},{installation_id:shared,provider_id:'pocketctl-memory',owner_user_id:null,status:'active',enabled_services:['memory.context'],config_version:1,owner_scope_kind:'team',owner_scope_id:scope,authorization_epoch:1,membership_id:'44444444-4444-4444-8444-444444444444',membership_revision:1,membership_state:'active',roles:['reader']}]}
      if(sql.includes('FROM extension_teams'))return{rows:[{scope_kind:'team',scope_id:scope,state:'active',authorization_epoch:1}]}
      return{rows:[]}
    })} as never
    const broker=createMemoryContextGrantBroker({pool,issuer:ISSUER,mode:'enabled',v2Mode:'enabled',grantKeys:grantKeysMaterial,providerPublicOrigins:new Map()})
    const result=await broker.requestGrant({userId:42},'owned-context',[personal,shared]);expect(result.type).toBe('memory_context_grant_result')
    if(result.type==='memory_context_grant_result')expect(verifyCapabilityGrantV2(grantKeysMaterial.publicKeyPem,result.grant,ISSUER)).toMatchObject({sessionId:'owned-context',primaryInstallationId:personal,scopeBindings:expect.arrayContaining([expect.objectContaining({installation_id:shared})])})
    expect(await broker.requestGrant({userId:42},'foreign-context',[personal,shared])).toMatchObject({type:'memory_context_grant_error',code:'session_not_owned'})
  })

  test('a daemon owning the session gets a session-bound memory.context grant', async () => {
    const broker = contextBroker({
      installations: [INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const result = await broker.requestGrant({ userId: 42 }, 'ses-own')
    expect(result.type).toBe('memory_context_grant_result')
    if (result.type !== 'memory_context_grant_result') return
    expect(result.services).toEqual(['memory.context'])
    expect(result.session_id).toBe('ses-own')
    expect(result.expires_in).toBeLessThanOrEqual(300)
    const verified = verifyCapabilityGrant(verifiedKeys().publicKeyPem, result.grant, ISSUER)
    expect(verified).toMatchObject({ userId: 42, callerType: 'daemon' })
  })

  test('sends the daemon Context grant while its best-effort audit is pending', async () => {
    const pool = contextPoolWith({
      installations: [INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const originalQuery = pool.query.getMockImplementation()!
    let auditStarted!: () => void
    let releaseAudit!: () => void
    const started = new Promise<void>(resolve => { auditStarted = resolve })
    const pending = new Promise<void>(resolve => { releaseAudit = resolve })
    pool.query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO audit_log/.test(sql)) {
        auditStarted()
        await pending
        return { rows: [] }
      }
      return originalQuery(sql, params)
    })
    const broker = createMemoryContextGrantBroker({
      pool: pool as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: grantKeysMaterial,
    })
    const sent = vi.fn()
    const result = handleMemoryContextGrantMessage(
      broker, { userId: 42 },
      { type: 'memory_context_grant', session_id: 'ses-own', request_id: 'context-budget' },
      sent,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await started
      expect(await Promise.race([
        result.then(() => 'sent'),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve('blocked'), 100) }),
      ])).toBe('sent')
      const reply = JSON.parse(sent.mock.calls[0][0])
      expect(reply).toMatchObject({ type: 'memory_context_grant_result', request_id: 'context-budget' })
      expect(verifyCapabilityGrant(verifiedKeys().publicKeyPem, reply.grant, ISSUER))
        .toMatchObject({ sessionId: 'ses-own', services: ['memory.context'] })
      expect(pool.query.mock.calls.filter(([sql]) => /INSERT INTO audit_log/.test(sql))).toHaveLength(1)
      let drained = false
      const drain = broker.drainAudits(1_000).then(result => { drained = true; return result })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(drained).toBe(false)
      releaseAudit()
      expect(await drain).toBe(true)
    } finally {
      if (timer) clearTimeout(timer)
      releaseAudit()
      await result
    }
  })

  test('returns two overlapping personal Context grants before their audits, and waits at the limit', async () => {
    const pool = contextPoolWith({
      installations: [INSTALL],
      ownedSessions: ['first', 'second', 'third'].map(session_id => ({ session_id, user_id: 42 })),
    })
    const originalQuery = pool.query.getMockImplementation()!
    const releaseAudits: Array<() => void> = []
    const auditStarts = Array.from({ length: 3 }, () => {
      let started!: () => void
      const promise = new Promise<void>(resolve => { started = resolve })
      return { promise, started }
    })
    pool.query.mockImplementation(async (sql, params) => {
      if (!/INSERT INTO audit_log/.test(sql)) return originalQuery(sql, params)
      const audit = auditStarts[releaseAudits.length]
      await new Promise<void>(resolve => {
        releaseAudits.push(resolve)
        audit.started()
      })
      return { rows: [] }
    })
    const broker = createMemoryContextGrantBroker({
      pool: pool as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: grantKeysMaterial,
    })
    const replies = new Map<string, { grant: string }>()
    const request = (sessionId: string) => handleMemoryContextGrantMessage(
      broker, { userId: 42 },
      { type: 'memory_context_grant', session_id: sessionId, request_id: sessionId },
      payload => { replies.set(sessionId, JSON.parse(payload)) },
    )

    const first = request('first')
    const second = request('second')
    let third: Promise<void> | undefined
    try {
      await Promise.all(auditStarts.slice(0, 2).map(audit => audit.promise))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect([...replies.keys()].sort()).toEqual(['first', 'second'])
      for (const [sessionId, reply] of replies) {
        expect(reply).toMatchObject({ type: 'memory_context_grant_result', request_id: sessionId })
        expect(verifyCapabilityGrant(verifiedKeys().publicKeyPem, reply.grant, ISSUER))
          .toMatchObject({ sessionId, services: ['memory.context'] })
      }

      third = request('third')
      await auditStarts[2].promise
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(replies.has('third')).toBe(false)
      releaseAudits[2]()
      await third
      expect(replies.get('third')).toMatchObject({ type: 'memory_context_grant_result', request_id: 'third' })
      expect(releaseAudits).toHaveLength(3)

      let drained = false
      const drain = broker.drainAudits(1000).then(result => { drained = true; return result })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(drained).toBe(false)
      releaseAudits[0]()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(drained).toBe(false)
      releaseAudits[1]()
      expect(await drain).toBe(true)
    } finally {
      for (const release of releaseAudits) release()
      await Promise.all([first, second, third])
      expect(await broker.drainAudits(1000)).toBe(true)
    }
  })

  test('keeps waiting for audit completion when the background slot is occupied', async () => {
    const pool = contextPoolWith({
      installations: [INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const originalQuery = pool.query.getMockImplementation()!
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    let secondStarted!: () => void
    const first = new Promise<void>(resolve => { releaseFirst = resolve })
    const second = new Promise<void>(resolve => { releaseSecond = resolve })
    const started = new Promise<void>(resolve => { secondStarted = resolve })
    let audits = 0
    pool.query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO audit_log/.test(sql)) {
        if (++audits === 1) {
          await first
        } else {
          secondStarted()
          await second
        }
        return { rows: [] }
      }
      return originalQuery(sql, params)
    })
    const service = createCapabilityGrantService({
      pool: pool as any,
      verifyAccessToken: async () => null,
      issuer: ISSUER,
      mode: 'enabled',
    }, grantKeysMaterial, { backgroundAuditLimit: 1 })
    const input = {
      userId: 42, installationId: INSTALL.installation_id, sessionId: 'ses-own',
      callerType: 'daemon' as const, services: ['memory.context'],
    }
    let saturated: Promise<unknown> | undefined
    try {
      expect(await service.mint(input)).toMatchObject({ ok: true })
      let returned = false
      saturated = service.mint(input).then(result => { returned = true; return result })
      await started
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(returned).toBe(false)
      releaseSecond()
      expect(await saturated).toMatchObject({ ok: true })
      expect(audits).toBe(2)
    } finally {
      releaseFirst()
      releaseSecond()
      await saturated
    }
  })

  test('caps both the response and minted JWT lifetime at 300 seconds', async () => {
    const broker = createMemoryContextGrantBroker({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pool: contextPoolWith({
        installations: [INSTALL],
        ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
      }) as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: grantKeysMaterial,
      ttlSeconds: 3600,
    })
    const result = await broker.requestGrant({ userId: 42 }, 'ses-own')
    expect(result.type).toBe('memory_context_grant_result')
    if (result.type !== 'memory_context_grant_result') return
    const payload = jwt.decode(result.grant) as jwt.JwtPayload
    expect(result.expires_in).toBe(300)
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300)
  })

  test('reports exactly one bounded broker decision per Context request, including a disabled broker', async () => {
    const name = 'pocketctl_relay_memory_context_grants_total'
    const outcomes = async () => {
      const metric = registry.getSingleMetric(name)
      return Object.fromEntries((await metric?.get())?.values.map(v => [v.labels.result, v.value]) ?? [])
    }
    const before = await outcomes()
    const broker = contextBroker({
      installations: [INSTALL], ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const send = vi.fn()
    const message = { request_id: 'correlation', session_id: 'ses-own' }
    await handleMemoryContextGrantMessage(undefined, { userId: 42 }, message, send)
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      type: 'memory_context_grant_error', code: 'feature_disabled', request_id: 'correlation',
    })
    await handleMemoryContextGrantMessage(broker, { userId: 42 }, message, send)
    await handleMemoryContextGrantMessage(broker, { userId: 42 }, { ...message, session_id: 'other' }, send)
    expect(send).toHaveBeenCalledTimes(3)
    const after = await outcomes()
    for (const key of ['feature_disabled', 'issued', 'session_not_owned']) {
      expect(after[key]).toBe((before[key] ?? 0) + 1)
    }
  })

  test('a session owned by someone else is rejected as not owned', async () => {
    const broker = contextBroker({
      installations: [INSTALL],
      ownedSessions: [],
    })
    const result = await broker.requestGrant({ userId: 42 }, 'ses-foreign')
    expect(result).toMatchObject({ type: 'memory_context_grant_error', code: 'session_not_owned' })
  })

  test('installations without the memory.context service stay disabled', async () => {
    const broker = contextBroker({
      installations: [{ ...INSTALL, enabled_services: ['memory.search', 'memory.mcp'] }],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const result = await broker.requestGrant({ userId: 42 }, 'ses-own')
    expect(result).toMatchObject({ type: 'memory_context_grant_error', code: 'service_disabled' })
  })

  test('an unauthenticated connection is rejected before any query', async () => {
    const broker = contextBroker({ installations: [INSTALL], ownedSessions: [] })
    const result = await broker.requestGrant({ userId: null }, 'ses-own')
    expect(result).toMatchObject({ type: 'memory_context_grant_error', code: 'unauthenticated' })
  })

  test('a revoked predecessor cannot mask the one active context installation', async () => {
    const revoked = {
      ...INSTALL,
      installation_id: '21111111-1111-4111-8111-111111111110',
      status: 'revoked',
    }
    const broker = contextBroker({
      installations: [revoked, INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })

    const result = await broker.requestGrant({ userId: 42 }, 'ses-own')

    expect(result).toMatchObject({
      type: 'memory_context_grant_result',
      installation_id: INSTALL.installation_id,
    })
  })

  test('session-bound Context mint uses one fresh authorization lookup after resolution', async () => {
    const pool = contextPoolWith({
      installations: [INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const broker = createMemoryContextGrantBroker({
      pool: pool as any, issuer: ISSUER, mode: 'enabled', grantKeys: grantKeysMaterial,
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
    })
    expect(await broker.requestGrant({ userId: 42 }, 'ses-own')).toMatchObject({ type: 'memory_context_grant_result' })
    expect(pool.query.mock.calls.filter(([sql]) => !sql.includes('INSERT INTO audit_log'))).toHaveLength(2)
    expect(await broker.drainAudits(1000)).toBe(true)
  })

  test('a Session transferred after resolution does not receive a signed Context grant', async () => {
    const ownedSessions = [{ session_id: 'ses-own', user_id: 42 }]
    const pool = contextPoolWith({ installations: [INSTALL], ownedSessions })
    const original = pool.query.getMockImplementation()!
    pool.query.mockImplementation(async (sql, params) => {
      const result = await original(sql, params)
      if (sql.includes('FROM extension_installations i')) ownedSessions[0].user_id = 77
      return result
    })
    const broker = createMemoryContextGrantBroker({
      pool: pool as any, issuer: ISSUER, mode: 'enabled', grantKeys: grantKeysMaterial,
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
    })
    expect(await broker.requestGrant({ userId: 42 }, 'ses-own')).toEqual({
      type: 'memory_context_grant_error', code: 'internal_error',
    })
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO audit_log'))).toBe(false)
  })

  test('session ownership and active context installation resolve in one query', async () => {
    const pool = contextPoolWith({
      installations: [INSTALL],
      ownedSessions: [{ session_id: 'ses-own', user_id: 42 }],
    })
    const broker = createMemoryContextGrantBroker({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pool: pool as any,
      issuer: ISSUER,
      mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: grantKeysMaterial,
    })

    const resolved = await broker.resolveForSession({ userId: 42, sessionId: 'ses-own' })

    expect(resolved).toEqual({ installationId: INSTALL.installation_id })
    expect(pool.query).toHaveBeenCalledTimes(1)
  })
})

describe('memory mcp grant explicit scope selection (v2)', () => {
  const INSTALLATION = '44444444-4444-4444-8444-444444444444'

  function v2PoolWith(rows: Record<string, unknown>[]) {
    return {
      query: vi.fn(async () => ({ rows, rowCount: rows.length })),
    } as any
  }

  function selectionRows() {
    return [{
      installation_id: INSTALLATION,
      provider_id: 'pocketctl-memory',
      owner_user_id: 7,
      status: 'active',
      enabled_services: ['memory.mcp'],
      config_version: 2,
      owner_scope_kind: 'personal',
      owner_scope_id: INSTALLATION,
      authorization_epoch: '1',
      membership_id: null,
      membership_revision: null,
      roles: null,
      membership_state: null,
    }]
  }

  test('an explicit bounded selection mints an opaque v2 grant', async () => {
    const material = keys()
    const pool = v2PoolWith(selectionRows())
    const broker = createMemoryMcpGrantBroker({
      pool,
      issuer: ISSUER,
      mode: 'enabled',
      v2Mode: 'enabled',
      providerPublicOrigins: new Map([['pocketctl-memory', 'https://memory.example']]),
      grantKeys: material,
    })
    const result = await broker.requestGrant({ userId: 7 }, [INSTALLATION])
    expect(result.type).toBe('memory_mcp_grant_result')
    if (result.type !== 'memory_mcp_grant_result') return
    expect(result.token_type).toBe('extension_capability_v2')
    expect(result.expires_in).toBeLessThanOrEqual(60)
    expect(result.installation_id).toBe(INSTALLATION)
    // The JWT stays opaque to this side's logs: verify only via the public key.
    const verified = verifyCapabilityGrant(material.publicKeyPem, result.grant, ISSUER)
    expect(verified).toBeNull() // v1 verifier rejects v2 tokens
  })

  test('bounds, flag, and unknown selections fail closed', async () => {
    const material = keys()
    const pool = v2PoolWith(selectionRows())
    const off = createMemoryMcpGrantBroker({
      pool, issuer: ISSUER, mode: 'enabled', v2Mode: 'off',
      providerPublicOrigins: new Map(), grantKeys: material,
    })
    const disabled = await off.requestGrant({ userId: 7 }, [INSTALLATION])
    expect(disabled.type).toBe('memory_mcp_grant_error')
    if (disabled.type === 'memory_mcp_grant_error') expect(disabled.code).toBe('feature_disabled')

    const oversize = await createMemoryMcpGrantBroker({
      pool, issuer: ISSUER, mode: 'enabled', v2Mode: 'enabled',
      providerPublicOrigins: new Map(), grantKeys: material,
    }).requestGrant({ userId: 7 }, Array.from({ length: 17 }, () => INSTALLATION))
    expect(oversize.type).toBe('memory_mcp_grant_error')
    if (oversize.type === 'memory_mcp_grant_error') expect(oversize.code).toBe('invalid_request')

    const empty = await createMemoryMcpGrantBroker({
      pool, issuer: ISSUER, mode: 'enabled', v2Mode: 'enabled',
      providerPublicOrigins: new Map(), grantKeys: material,
    }).requestGrant({ userId: 7 }, [])
    expect(empty.type).toBe('memory_mcp_grant_error')

    // The handler passes the selection through from the wire message.
    const sent: string[] = []
    const broker = {
      requestGrant: vi.fn(async (_daemon: unknown, ids?: string[]) => {
        sent.push(...(ids ?? []))
        return { type: 'memory_mcp_grant_result', grant: 'g', expires_in: 60,
          token_type: 'extension_capability_v2', installation_id: ids?.[0] ?? '',
          provider_public_origin: '', services: ['memory.mcp'] }
      }),
    }
    await handleMemoryMcpGrantMessage(broker as never, { userId: 7 },
      { type: 'memory_mcp_grant', scope_installation_ids: [INSTALLATION] },
      () => undefined)
    expect(sent).toEqual([INSTALLATION])
  })
})

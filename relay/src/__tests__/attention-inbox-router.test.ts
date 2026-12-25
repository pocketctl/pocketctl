import {nativeAliasUnitResult} from './fixtures/native-alias-unit.js'
import { describe, expect, test, vi } from 'vitest'
import { Router } from '../router.js'

const claim = { itemId: '11111111-1111-4111-8111-111111111111', key: '22222222-2222-4222-8222-222222222222', personal: true }

function ws(): any {
  const sent: any[] = []
  return {
    readyState: 1,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    close: vi.fn(),
    terminate: vi.fn(),
    _sent: sent,
  }
}

function pool(options: {
  owned?: boolean
  daemonId?: string | null
  agentType?: string
  runtimePolicyError?: boolean
} = {}): any {
  const owned = options.owned ?? true
  const daemonId = options.daemonId === undefined ? 'd1' : options.daemonId
  const agentType = options.agentType ?? 'codex'
  const value: any = {
    query: vi.fn(async (sql: string, nativeParams: any[] = []) => {
      const native=nativeAliasUnitResult(sql,nativeParams);if(native)return native
      if (sql.includes('WITH owned_session')) {
        if (options.runtimePolicyError) throw new Error('runtime policy unavailable')
        return {
          rows: owned ? [{
            daemon_id: daemonId, agent_type: agentType, source: 'terminal',
            control_mode: 'managed', capabilities: ['shared_runtime'], status: 'waiting',
          }] : [],
          rowCount: owned ? 1 : 0,
        }
      }
      if (sql.includes('WITH locked_interaction') || /SELECT 1 FROM sessions/i.test(sql)) {
        return { rows: owned ? [{ ok: 1 }] : [], rowCount: owned ? 1 : 0 }
      }
      if (/SELECT daemon_id FROM sessions/i.test(sql)) {
        return { rows: daemonId ? [{ daemon_id: daemonId }] : [], rowCount: daemonId ? 1 : 0 }
      }
      return { rows: [], rowCount: 0 }
    }),
  }
  value.connect = vi.fn(async () => ({ query: value.query, release: vi.fn() }))
  return value
}

describe('Attention Inbox router adapter', () => {
  test('uses legacy boolean replies only for rolled-back Claude Hook daemons', async () => {
    const router = new Router(pool({agentType:'claude-code'})), daemon=ws()
    ;(router as any).daemons.set('d1', {ws:daemon,daemonId:'d1',userId:7,collaborationCapabilities:[]})
    try {
      expect(await router.submitAttentionInboxInteraction(7,{claim:{...claim,personal:false},type:'approval_response',session_id:'s',request_id:'r',action:'reject'})).toEqual({accepted:true})
      expect(daemon._sent).toEqual([{type:'approval_response',session_id:'s',request_id:'r',approved:false}])
    } finally {router.stop()}
  })
  test('forwards only the normalized interaction command to the owned online daemon', async () => {
    const router = new Router(pool())
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws: daemon, daemonId: 'd1', userId: 7 })

    const result = await router.submitAttentionInboxInteraction(7, {
      claim,
      type: 'approval_response',
      session_id: 'ses_1',
      request_id: 'req_1',
      action: 'once',
    })

    expect(result).toEqual({ accepted: true })
    expect(daemon._sent).toEqual([{
      interaction_attempt_id: expect.any(String),
      type: 'approval_response',
      session_id: 'ses_1',
      request_id: 'req_1',
      action: 'once',
    }])
  })

  test('never sends an unclaimed approval or question', async () => {
    const router = new Router(pool())
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws:daemon, daemonId:'d1', userId:7 })
    try {
      for (const type of ['question_reject','approval_response'] as const) {
        expect(await router.submitAttentionInboxInteraction(7,{type, action:'once',session_id:'s',request_id:'r'}))
          .toEqual({accepted:false,code:'approval_inactive'})
      }
      expect(daemon._sent).toHaveLength(0)
    } finally {router.stop()}
  })

  test('does not send when the session is not owned by the caller', async () => {
    const router = new Router(pool({ owned: false }))
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws: daemon, daemonId: 'd1', userId: 8 })

    const result = await router.submitAttentionInboxInteraction(7, {
      type: 'question_reject', session_id: 'ses_1', request_id: 'req_1',
    })

    expect(result).toEqual({ accepted: false, code: 'session_not_found' })
    expect(daemon._sent).toEqual([])
  })

  test('reports daemon unreachable without optimistic resolution', async () => {
    const router = new Router(pool({ daemonId: 'offline' }))

    const result = await router.submitAttentionInboxInteraction(7, {
      claim,
      type: 'question_response',
      session_id: 'ses_1',
      request_id: 'req_1',
      answers: [['A']],
    })

    expect(result).toEqual({ accepted: false, code: 'daemon_unreachable' })
  })

  test('rejects every observer Attention interaction, including unknown future variants, before daemon send', async () => {
    const router = new Router(pool({ agentType: 'codex-desktop' }))
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws: daemon, daemonId: 'd1', userId: 7 })
    const commands: any[] = [
      { type: 'approval_response', session_id: 'ses_1', request_id: 'approval-1', action: 'once' },
      { type: 'question_response', session_id: 'ses_1', request_id: 'question-1', answers: [['A']] },
      { type: 'question_reject', session_id: 'ses_1', request_id: 'question-2' },
      { type: 'future_interaction_response', session_id: 'ses_1', request_id: 'future-1' },
    ]

    for (const command of commands) {
      await expect(router.submitAttentionInboxInteraction(7, command)).resolves.toEqual({
        accepted: false, code: 'observer_read_only',
      })
    }
    expect(daemon._sent).toEqual([])
  })

  test('fails closed before Attention daemon send when runtime policy cannot be loaded', async () => {
    const router = new Router(pool({ runtimePolicyError: true }))
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws: daemon, daemonId: 'd1', userId: 7 })

    const result = await router.submitAttentionInboxInteraction(7, {
      type: 'approval_response', session_id: 'ses_1', request_id: 'req-policy', action: 'once',
    })

    expect(result).toEqual({ accepted: false, code: 'session_not_found' })
    expect(daemon._sent).toEqual([])
  })

  test('fails closed for an unknown future managed interaction variant', async () => {
    const router = new Router(pool({ agentType: 'codex' }))
    const daemon = ws()
    ;(router as any).daemons.set('d1', { ws: daemon, daemonId: 'd1', userId: 7 })

    const result = await router.submitAttentionInboxInteraction(7, {
      type: 'future_interaction_response', session_id: 'ses_1', request_id: 'future-managed',
    } as any)

    expect(result).toEqual({ accepted: false, code: 'interaction_unsupported' })
    expect(daemon._sent).toEqual([])
  })
})

import { describe, expect, test, vi } from 'vitest'
import { handleSessionRegistrationMessage } from '../extensions/grant-service.js'

/**
 * Two-phase managed-session registration (plan 10.1): the durable session
 * write happens BEFORE the ack; the ack is bounded and carries no grant.
 */
describe('session registration ack', () => {
  test('durable-writes the owned session then acks ready with the correlation id', async () => {
    const writes: Array<{ sql: string; params: unknown[] }> = []
    const client = {
      release: vi.fn(),
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        writes.push({ sql, params: params ?? [] })
        return { rows: [{ session_id: 'ses-new' }] }
      }),
    }
    const pool = { connect: async () => client }
    const sent: string[] = []
    await handleSessionRegistrationMessage(
      { pool } as never,
      { userId: 7, daemonId: 'daemon-1' },
      { type: 'session_registration', request_id: 'req-9', session_id: 'ses-new' },
      payload => {
        expect(writes.at(-1)?.sql).toBe('COMMIT')
        sent.push(payload)
      },
    )
    const inserts = writes.filter(write => write.sql.includes('INSERT INTO sessions'))
    expect(inserts).toHaveLength(1)
    expect(inserts[0].sql).toContain('sessions.user_id = EXCLUDED.user_id')
    expect(inserts[0].params).toEqual(['ses-new', 7, 'daemon-1'])
    expect(JSON.parse(sent[0])).toEqual({
      type: 'session_registration_ack',
      request_id: 'req-9',
      session_id: 'ses-new',
      status: 'ready',
    })
  })

  test('a conflicting foreign session owner is rejected without an ack', async () => {
    const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release: vi.fn() }) }
    const sent: string[] = []
    await handleSessionRegistrationMessage(
      { pool } as never,
      { userId: 7, daemonId: 'daemon-1' },
      { type: 'session_registration', request_id: 'req-foreign', session_id: 'ses-foreign' },
      payload => sent.push(payload),
    )
    expect(JSON.parse(sent[0])).toEqual({
      type: 'session_registration_error', request_id: 'req-foreign', code: 'forbidden',
    })
  })

  test('an invalid session id answers a bounded error without writing', async () => {
    const pool = { connect: vi.fn() }
    const sent: string[] = []
    await handleSessionRegistrationMessage(
      { pool } as never,
      { userId: 7 },
      { type: 'session_registration', session_id: '' },
      payload => sent.push(payload),
    )
    expect(pool.connect).not.toHaveBeenCalled()
    expect(JSON.parse(sent[0])).toMatchObject({
      type: 'session_registration_error',
      code: 'invalid_request',
    })
  })

  test('a saturated control pool returns a retryable registration error', async () => {
    const pool = { connect: vi.fn().mockRejectedValue(new Error('timeout exceeded when trying to connect')) }
    const send = vi.fn()
    await handleSessionRegistrationMessage(
      { pool: pool as never },
      { userId: 7, daemonId: 'daemon-1' },
      { session_id: 'ses-new', request_id: 'pool-test' },
      send,
    )
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      type: 'session_registration_error', request_id: 'pool-test', code: 'registration_busy',
    })
  })

  test('a database commit error returns only a correlated failure', async () => {
    const failure = new Error('fixture internal detail')
    const client = {
      release: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql === 'COMMIT') throw failure
        return { rows: [{ session_id: 'ses-new' }] }
      }),
    }
    const reportError = vi.fn()
    const sent: string[] = []
    await handleSessionRegistrationMessage(
      { pool: { connect: async () => client } as never, reportError },
      { userId: 7, daemonId: 'daemon-1' },
      { session_id: 'ses-new', request_id: 'commit-test' },
      payload => sent.push(payload),
    )
    expect(sent.map(payload => JSON.parse(payload))).toEqual([
      { type: 'session_registration_error', request_id: 'commit-test', code: 'registration_unavailable' },
    ])
    expect(reportError).toHaveBeenCalledWith(failure)
    expect(client.query).toHaveBeenCalledWith('ROLLBACK')
    expect(client.release).toHaveBeenCalled()
  })
})

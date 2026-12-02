import {nativeAliasUnitResult} from './fixtures/native-alias-unit.js'
import { describe, expect, test, vi } from 'vitest'
import { deleteSession } from '../db.js'

function poolWithQueries(ownerUserId?: number) {
  const statements: string[] = []
  const client = {
    query: vi.fn(async (sql: string, nativeParams: any[] = []) => {
      const native=nativeAliasUnitResult(sql,nativeParams);if(native)return native
      statements.push(sql)
      if (/SELECT user_id FROM sessions/.test(sql) && ownerUserId !== undefined) {
        return { rows: [{ user_id: ownerUserId }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn(async () => client) } as any, statements }
}

describe('session deletion token accounting', () => {
  test('does not create legacy daily compensation when immutable facts are authoritative', async () => {
    const { pool, statements } = poolWithQueries()

    await deleteSession(pool, 'session-1', { usageFactsAuthoritative: true })

    expect(statements.some((sql) => sql.includes('INSERT INTO token_daily_stats'))).toBe(false)
    expect(statements.some((sql) => sql.includes('DELETE FROM token_session_daily_stats'))).toBe(true)
    expect(statements.some((sql) => sql.includes('DELETE FROM events'))).toBe(true)
  })

  test('explicitly purges document ingress, assemblies, versions, and projections before the session row', async () => {
    const { pool, statements } = poolWithQueries()

    await deleteSession(pool, 'session-1', { usageFactsAuthoritative: true })

    const indexOf = (fragment: string) => statements.findIndex(sql => sql.includes(fragment))
    for (const fragment of [
      'DELETE FROM realtime_outbox',
      'DELETE FROM event_inbox',
      'DELETE FROM session_document_upload_chunks',
      'DELETE FROM session_document_uploads',
      'DELETE FROM session_document_versions',
      'DELETE FROM session_documents',
    ]) {
      expect(indexOf(fragment), fragment).toBeGreaterThan(0)
      expect(indexOf(fragment), fragment).toBeLessThan(indexOf('DELETE FROM sessions WHERE session_id'))
    }
    expect(indexOf('INSERT INTO deleted_sessions')).toBeGreaterThan(indexOf('DELETE FROM sessions WHERE session_id'))
  })

  test('projects pending durable usage to idempotent inbox facts before deleting session content', async () => {
    const { pool, statements } = poolWithQueries()

    await deleteSession(pool, 'session-1', {
      usageFactsAuthoritative: true,
      writeUsageFacts: true,
    })

    const projection = statements.findIndex((sql) => sql.includes('INSERT INTO token_usage_facts'))
    const revocation = statements.findIndex((sql) =>
      /UPDATE\s+token_usage_facts\s+SET\s+session_attribution_revoked\s*=\s*true\b/i.test(sql),
    )
    const inboxDelete = statements.findIndex((sql) => sql.includes('DELETE FROM event_inbox'))
    expect(projection).toBeGreaterThan(0)
    expect(revocation).toBeGreaterThan(projection)
    expect(revocation).toBeLessThan(inboxDelete)
    expect(statements[projection]).toContain("'inbox:' || inbox_id")
    expect(statements[projection]).toContain('status IN (0, 1)')
    expect(statements[projection]).toContain('inbox.status = 2')
    expect(statements[projection]).toContain("event_type = 'agent_text'")
    expect(statements.some((sql) => sql.includes('token-usage-accounting-global'))).toBe(true)
  })

  test('keeps legacy compensation while the facts feature is disabled', async () => {
    const { pool, statements } = poolWithQueries()

    await deleteSession(pool, 'session-1')

    const compensation = statements.find((sql) => sql.includes('INSERT INTO token_daily_stats')) ?? ''
    expect(compensation).toContain("NOW() AT TIME ZONE 'UTC'")
    expect(compensation).toContain("e.created_at AT TIME ZONE 'UTC'")
  })

  test('off mode purges extension content without appending a deletion tombstone', async () => {
    const { pool, statements } = poolWithQueries(42)

    await deleteSession(pool, 'session-1', { extensionMode: 'off' })

    expect(statements.some(sql => sql.includes('DELETE FROM extension_source_outbox'))).toBe(true)
    expect(statements.some(sql => sql.includes('DELETE FROM extension_feed'))).toBe(true)
    expect(statements.some(sql => sql.includes('INSERT INTO extension_source_outbox'))).toBe(false)
  })
})

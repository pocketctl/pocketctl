import { expect, it } from 'vitest'
import { reconcile } from './reconcile'
import type { Row } from './model'
import type { WorkLink } from './meter'
it('deduplicates receipts without claiming native acceptance, preserves observed zero and flags missing repositories', () => {
  const link = {
    request_id: 'req',
    create_id: 'new',
    mode: 'review',
    opinion: 'confirmed',
    phase: 'accepted',
  } as WorkLink
  const row = {
    links: [link, link],
    meter: { turns: [], waits: [], tokens: { total: '0' }, tools: 0, partial: true },
    evidence: [],
  } as unknown as Row
  const check = reconcile(row, {
    delivered: 1,
    received: 1,
    created: 1,
    read: 1,
    tools: 0,
    total: '0',
    'w/repo/tool': 'passed',
  })
  expect(check.filter((x) => x.reason === 'match').map((x) => x.key)).toEqual([
    'created',
    'delivered',
    'read',
    'tools',
    'total',
  ])
  expect(check.find((x) => x.key === 'received')?.actual).toBeNull()
  expect(check.find((x) => x.source === 'absent')?.key).toBe('w/repo/tool')
  expect(check.find((x) => x.key === 'cost')?.coverage).toBe('unknown')
})

it('excludes team totals and separates tool facts from model-native counters', () => {
  const row = { evidence: [], meter: { turns: [], waits: [], tokens: {}, tools: 2 } } as unknown as Row
  expect(() => reconcile({ ...row, team: 'team' }, {})).toThrow()
  const check = reconcile(row, { tools: 3, nativeTools: 2 })
  expect(check.find((x) => x.key === 'tools')).toMatchObject({ actual: 2, reason: 'different' })
  expect(check.find((x) => x.key === 'nativeTools')).toMatchObject({ actual: null, coverage: 'unknown' })
})

it('compares exact component counters and separate file opinions without inferring approval', () => {
  const row = {
    links: [
      { request_id: 'old', mode: 'review', review_scope: 'material_only', opinion: 'confirmed' },
      {
        request_id: 'new',
        mode: 'review',
        review_scope: 'files',
        file_status: 'stale',
        opinion: 'confirmed',
      },
    ],
    evidence: [],
    meter: {
      turns: [],
      waits: [],
      tools: 2,
      tool_outcomes: { success: 1, failure: 1, unknown: 0 },
      tokens: { total: null, input: 0, output: null, cacheRead: 3 },
      tokens_exact: { total: '9007199254740993' },
      usage_reason: 'partial',
    },
  } as unknown as Row
  const refs = {
    'old/scope': 'material_only',
    'new/version': 'stale',
    opinions: 2,
    read: 2,
    total: '9007199254740993',
    input: '0',
    cacheRead: '3',
    'tools/failure': 1,
    'tools/unknown': 0,
    usage_reason: 'partial',
  }
  const check = reconcile(row, refs)
  expect(check.filter((r) => r.reason === 'match')).toHaveLength(Object.keys(refs).length)
  for (const key of ['adopted', 'cost', 'output', 'nativeTools'])
    expect(check.find((r) => r.key === key)?.coverage).toBe('unknown')
})

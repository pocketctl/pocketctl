import { describe, expect, test } from 'vitest'
import type { InboxRow } from '../ingress/inbox-repository.js'
import { followsLiveContinuation, isBatchableLiveText, isCanonicalLiveContinuation } from '../ingress/live-continuation.js'

function chunk(seq: number): InboxRow {
  return {
    inboxId: seq, dedupKey: 'event-' + seq, occurredAt: null, receivedAt: new Date(0),
    status: 0, attempts: 0, availableAt: new Date(0), claimedAt: null, claimedBy: null,
    completedAt: null, materializedEventId: null, lastError: null,
    seq, userId: 12, daemonId: 'd', daemonGeneration: 1, sessionId: 's', schemaVersion: 1,
    priorityClass: 1, eventType: 'agent_text', materializationContext: { hostname: 'host' },
    payload: {
      type: 'agent_text', session_id: 's', stream_id: 'stream', turn_id: 'turn', text: '猫',
      seq, event_id: 'event-' + seq, previous_event_id: 'event-' + (seq - 1),
      streaming: true, revision: seq, chunk_seq: seq, byte_offset: seq * 3,
    },
  }
}

describe('live continuation boundaries', () => {
  test('transaction sharing requires a bounded, verified source and a known root text shape', () => {
    const row = chunk(2)
    expect(isBatchableLiveText(row)).toBe(false)
    const source = { version:1, producer:'codex', session_id:'s', turn_id:'turn',
      event_id:row.payload.event_id, sequence:'7', invocation_id:'turn', source_role:'assistant',
      skill_state:'unknown', lineage_complete:false, derived_from_event_ids:[],
      source_path:'readonly_observation', source_gap_reason:'native_metadata_unavailable' }
    row.payload.memory_source = source
    expect(isBatchableLiveText(row)).toBe(true)
    for (const patch of [{ event_id:'other' }, { producer:'unrecognized' }, { future_source_field:1 },
      { source_role:'tool' }, { lineage_complete:true }, { source_path:'historical_resync' }]) {
      expect(isBatchableLiveText({ ...row, payload:{...row.payload,memory_source:{...source,...patch}} })).toBe(false)
    }
    expect(isBatchableLiveText({ ...row, schemaVersion:2 })).toBe(false)
    expect(isBatchableLiveText({ ...row, payload:{...row.payload,agent_id:'child'} })).toBe(false)
    expect(isBatchableLiveText({ ...row, payload:{...row.payload,flow_scope:'background'} })).toBe(false)
    expect(isBatchableLiveText({ ...row, materializationContext:{cwd:'x'.repeat(8192)} })).toBe(false)
  })

  test('accepts contiguous UTF-8 chunks', () => {
    expect(isCanonicalLiveContinuation(chunk(1))).toBe(true)
    expect(followsLiveContinuation(chunk(1), chunk(2))).toBe(true)
  })

  test.each([
    { final: true }, { replace: true }, { resync: true }, { usage: {} },
    { content_class: 'telemetry' }, { message_phase: 'commentary' }, { total_bytes: 50 }, { snapshot: 'snapshot' },
    { tool_call: {} }, { type: 'turn_status' }, { chunk_seq: 0 }, { chunk_seq: 3 },
    { chunk_seq: 1.5 }, { byte_offset: 4 }, { byte_offset: 0 }, { revision: 4 },
    { previous_event_id: 'other' }, { stream_id: 'other' }, { session_id: 'other' },
    { turn_id: 'other' }, { actor_scope: 'subagent' }, { text: '猫'.repeat(86) },
    { memory_source: { version: 1, event_id: 'other' } },
  ])('stops at a payload boundary %j', patch => {
    const next = chunk(2)
    Object.assign(next.payload, patch)
    expect(followsLiveContinuation(chunk(1), next)).toBe(false)
  })

  test.each([
    { seq: 3 }, { daemonId: 'other' }, { daemonGeneration: 2 }, { userId: 13 },
    { schemaVersion: 2 }, { priorityClass: 2 }, { eventType: 'tool_call' },
    { materializationContext: { hostname: 'new' } }, { materializationContext: { admission: {} } },
  ])('stops at an envelope or context boundary %j', patch => {
    const next = chunk(2)
    Object.assign(next, patch)
    expect(followsLiveContinuation(chunk(1), next)).toBe(false)
  })
})

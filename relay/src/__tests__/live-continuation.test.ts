import { describe, expect, test } from 'vitest'
import type { InboxRow } from '../ingress/inbox-repository.js'
import { observedTool } from './fixtures/observed-tool.js'
import { followsLiveBatchMember, isBatchableLiveEvent, followsLiveContinuation, isBatchableLiveText, isCanonicalLiveContinuation } from '../ingress/live-continuation.js'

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

describe('observed child tool batches', () => {
  function tool(seq: number): InboxRow {
    const payload = observedTool(seq, 's')
    return { ...chunk(seq), eventType:payload.type, payload }
  }
  test('allows consecutive independent observations without making them text continuations', () => {
    expect(isBatchableLiveEvent(tool(1))).toBe(true)
    expect(followsLiveBatchMember(tool(1),tool(2))).toBe(true)
    expect(followsLiveBatchMember(tool(2),tool(3))).toBe(true)
    expect(isCanonicalLiveContinuation(tool(1))).toBe(false)
    expect(followsLiveContinuation(tool(1),tool(2))).toBe(false)
    expect(followsLiveBatchMember(tool(1),chunk(2))).toBe(false)
    expect(followsLiveBatchMember(chunk(1),tool(2))).toBe(false)
  })
  test('rejects side effects, unrecognized fields, bad identities and oversized payloads', () => {
    const row = tool(2)
    for (const fields of [
      {usage:{}}, {resync:true}, {request_id:'pending'}, {collaboration:{}}, {type:'agent_text'},
      {actor_scope:'root'}, {flow_scope:'main'}, {agent_id:''}, {is_subagent:false},
      {root_session_id:'other'}, {parent_session_id:'other'}, {session_id:'other'}, {seq:1},
      {event_id:'other'}, {classifier_version:'v2'}, {turn_id:'unknown'}, {content_class:'interaction'},
      {call_id:''}, {output:'x'.repeat(16384)}, {memory_source:null}, {future:true},
    ]) expect(isBatchableLiveEvent({...row,payload:{...row.payload,...fields}})).toBe(false)
    for (const change of [
      {producer:'opencode'}, {source_role:'assistant'}, {source_path:'historical_resync'},
      {source_gap_reason:'dispatch_mismatch'}, {session_id:'other'}, {event_id:'other'}, {turn_id:'other'},
      {sequence:'2'}, {invocation_id:'other'}, {derived_from_event_ids:['x']}, {skill_state:'skill'},
      {lineage_complete:true}, {extra:'untrusted'},
    ]) {
      const source = {...observedTool(2,'s').memory_source,...change}
      expect(isBatchableLiveEvent({...row,payload:{...row.payload,memory_source:source}})).toBe(false)
    }
  })
  test('never joins across a sequence, actor, context or owner boundary', () => {
    const row = tool(2)
    for (const next of [tool(3), {...row,daemonId:'other'}, {...row,daemonGeneration:2}, {...row,userId:55},
      {...row,schemaVersion:2}, {...row,priorityClass:0}, {...row,materializationContext:{hostname:'other'}},
      {...row,materializationContext:{reservationId:'held'}}, {...row,payload:{...row.payload,agent_id:'other'}},
      {...row,payload:{...row.payload,source_turn_id:'other'}}]) {
      expect(followsLiveBatchMember(tool(1),next)).toBe(false)
    }
  })
})

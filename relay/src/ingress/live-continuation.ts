import { parseMemorySourceProvenance } from '@pocketctl/session-source'
import { isDeepStrictEqual } from 'node:util'
import type { InboxRow } from './inbox-repository.js'

export function isTinyContinuation(payload: Record<string, unknown>): boolean {
  return payload.type === 'agent_text' && payload.streaming === true
    && typeof payload.stream_id === 'string' && payload.stream_id.length > 0
    && typeof payload.chunk_seq === 'number' && payload.chunk_seq > 0
    && typeof payload.byte_offset === 'number' && payload.byte_offset > 0
    && typeof payload.text === 'string' && payload.text.length > 0 && Buffer.byteLength(payload.text) <= 256
    && !payload.final && !payload.replace && !payload.resync && !payload.usage && !payload.message_phase;
}

// Fail closed on new protocol fields until their meaning is known.
const stableFields = [
  'type', 'session_id', 'turn_id', 'stream_id', 'streaming', 'part_id', 'message_id',
  'dialogue_message_id', 'actor_scope', 'flow_scope', 'turn_origin', 'source_turn_id',
  'turn_confidence', 'content_class', 'classifier_version', 'agent', 'agent_id',
  'codex_home_id', 'codex_home_label', 'model', 'effort',
]
const allowedFields = new Set([...stableFields, 'seq', 'event_id', 'previous_event_id',
  'text', 'revision', 'chunk_seq', 'byte_offset', 'memory_source'])

function hasBoundSource(p: Record<string, unknown>): boolean {
  if (p.memory_source === undefined) return true
  if (!p.memory_source || typeof p.memory_source !== 'object' || Array.isArray(p.memory_source)) return false
  const source = p.memory_source as Record<string, unknown>
  const path = source.source_path
  if (path !== undefined && path !== 'managed_dispatch' && path !== 'readonly_observation') return false
  const sourceId = source.event_id
  // The native decoder can stamp a source identity independently of the
  // transport identity. Diagnostic observations can also retain its wire ID.
  const boundIdentity = sourceId === p.event_id || (typeof sourceId === 'string'
    && (path === 'managed_dispatch' && /^native:[0-9a-f]{64}$/.test(sourceId)
      || /^observed:[0-9a-f]{64}$/.test(sourceId) && path !== undefined))
  return source.version === 1 && source.session_id === p.session_id && source.turn_id === p.turn_id && boundIdentity
    && typeof source.sequence === 'string' && /^[1-9][0-9]*$/.test(source.sequence)
    && source.source_role === 'assistant' && typeof source.invocation_id === 'string'
    && source.invocation_id.length > 0 && typeof source.producer === 'string' && source.producer.length > 0
}

function sameSourceLineage(a: unknown, b: unknown): boolean {
  if (!a || !b) return a === b
  // Event identity and provenance sequence are per-event. All other evidence
  // (including native lineage, producer and any future metadata) must agree.
  const { event_id: aId, sequence: _aSeq, ...aLineage } = a as Record<string, unknown>
  const { event_id: bId, sequence: _bSeq, ...bLineage } = b as Record<string, unknown>
  return aId !== bId && isDeepStrictEqual(aLineage, bLineage)
}

export function isCanonicalLiveContinuation(row: InboxRow): boolean {
  const p = row.payload
  return row.priorityClass === 1 && row.eventType === 'agent_text' && row.userId !== null
    && !!row.sessionId && p.session_id === row.sessionId && p.seq === row.seq && Number.isSafeInteger(row.seq)
    && typeof p.turn_id === 'string' && !!p.turn_id && typeof p.event_id === 'string' && !!p.event_id
    && typeof p.previous_event_id === 'string' && !!p.previous_event_id && p.previous_event_id !== p.event_id
    && Object.entries(row.materializationContext).every(([key, value]) =>
      ['agentType', 'cwd', 'hostname'].includes(key) && typeof value === 'string' || key === 'reservationId' && value === null)
    && (p.content_class === undefined || p.content_class === 'dialogue')
    && (p.actor_scope === undefined || p.actor_scope === 'root')
    && hasBoundSource(p) && isTinyContinuation(p)
    && Number.isSafeInteger(p.chunk_seq) && Number.isSafeInteger(p.byte_offset)
    && (p.revision === undefined || Number.isSafeInteger(p.revision) && Number(p.revision) > 0)
    && Object.keys(p).every(key => allowedFields.has(key))
}

export function followsLiveContinuation(previous: InboxRow, row: InboxRow): boolean {
  const a = previous.payload, b = row.payload
  return isCanonicalLiveContinuation(row)
    && row.daemonId === previous.daemonId && row.daemonGeneration === previous.daemonGeneration
    && row.schemaVersion === previous.schemaVersion && row.userId === previous.userId
    && row.seq === previous.seq + 1 && b.previous_event_id === a.event_id
    && b.chunk_seq === Number(a.chunk_seq) + 1
    && b.byte_offset === Number(a.byte_offset) + Buffer.byteLength(String(a.text))
    && (a.revision === undefined ? b.revision === undefined : b.revision === Number(a.revision) + 1)
    && previous.materializationContext.agentType === row.materializationContext.agentType
    && previous.materializationContext.cwd === row.materializationContext.cwd
    && previous.materializationContext.hostname === row.materializationContext.hostname
    && sameSourceLineage(a.memory_source, b.memory_source)
    && stableFields.every(key => a[key] === b[key])
}

// The ordinary handoff can process older source shapes one event at a time.
// Only the verified, complete protocol shape enters the shared transaction.
export function isBatchableLiveText(row: InboxRow): boolean {
  if (!isCanonicalLiveContinuation(row) || row.schemaVersion !== 1 || row.payload.agent_id
    || row.payload.flow_scope !== undefined && row.payload.flow_scope !== 'main'
    || Buffer.byteLength(JSON.stringify([row.payload, row.materializationContext])) > 8192) return false
  const proof = parseMemorySourceProvenance(row.payload.memory_source)
  return !!proof && isDeepStrictEqual(proof, row.payload.memory_source)
}

/** A Desktop observer reports its child's execution on the root session. */
export function observedTool(seq: number, sessionId = 'replay-session') {
  const eventId = 'tool:' + seq
  return {
    session_id: sessionId, event_id: eventId, seq, turn_id: 'turn', source_turn_id: 'source-turn',
    turn_origin: 'unknown', turn_confidence: 'high', actor_scope: 'subagent', flow_scope: 'auxiliary',
    content_class: 'execution', classifier_version: 'v1', is_subagent: true, agent_id: 'child',
    root_session_id: sessionId, parent_session_id: sessionId, call_id: 'call-' + Math.ceil(seq / 2),
    call_meta: { kind: 'tool' },
    ...(seq % 2 ? { type: 'tool_call', tool: 'Read', input: '{"path":"fixture.txt"}' }
      : { type: 'tool_result', output: 'result'.repeat(180) }),
    memory_source: {
      version: 1, producer: 'codex', session_id: sessionId, turn_id: 'turn', event_id: eventId,
      sequence: '1', invocation_id: 'turn', source_role: 'tool', skill_state: 'unknown',
      lineage_complete: false, derived_from_event_ids: [], source_path: 'readonly_observation',
      source_gap_reason: 'native_metadata_unavailable',
    },
  }
}

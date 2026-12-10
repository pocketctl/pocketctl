import { describe, expect, test } from 'vitest'

import {
  dispatchAuthorizationMatches,
  dispatchProjectionKind,
  TEAM_COLLABORATION_PROTOCOL_VERSION,
  TEAM_DISPATCH_CAPABILITY,
} from '../team/dispatch-repository.js'

const authorization = {
  protocol_version: TEAM_COLLABORATION_PROTOCOL_VERSION,
  operation: 'message' as const,
  call_id: 'call-1', team_session_id: 'team-session-1', binding_id: 'binding-1', binding_revision: 2,
  offer_id: 'offer-1', offer_revision: 4, owner_user_id: 9, daemon_id: 'daemon-1',
}

describe('Team dispatch contract', () => {
  test('binds authorization to owner, daemon, offer, binding, and revisions', () => {
    const accounting = {
      daemon_id: 'daemon-1', owner_user_id: 9, binding_id: 'binding-1', binding_revision: 2,
      offer_id: 'offer-1', offer_revision: 4,
    }
    expect(dispatchAuthorizationMatches(accounting, authorization, 'daemon-1', 9)).toBe(true)
    expect(dispatchAuthorizationMatches(accounting, { ...authorization, binding_revision: 3 }, 'daemon-1', 9)).toBe(false)
    expect(dispatchAuthorizationMatches(accounting, authorization, 'daemon-2', 9)).toBe(false)
    expect(dispatchAuthorizationMatches(accounting, authorization, 'daemon-1', 10)).toBe(false)
    expect(TEAM_DISPATCH_CAPABILITY).toBe('team_collaboration_dispatch_v1')
  })

  test('projects only shared reply text and terminal lifecycle', () => {
    expect(dispatchProjectionKind({ type: 'agent_text', text: 'answer' })).toBe('agent_message')
    expect(dispatchProjectionKind({ type: 'agent_text', text: 'old restored answer', resync: true })).toBeNull()
    expect(dispatchProjectionKind({ type: 'turn_status', status: 'completed', resync: true })).toBeNull()
    expect(dispatchProjectionKind({ type: 'turn_status', status: 'completed' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'approval_request', text: 'secret' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'interactive_prompt', input: { prompt: 'private' } })).toBe('status')
    expect(dispatchProjectionKind({ type: 'tool_call', text: 'private input' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'agent_reasoning', text: 'hidden' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'agent_text', text: 'private child', agent_id: 'child' })).toBeNull()
    expect(dispatchProjectionKind({ type: 'turn_status', turn_status: 'completed', is_subagent: true })).toBeNull()
    for (const field of [{message_phase: 'commentary'}, {flow_scope: 'auxiliary'}, {content_class: 'execution'}]) {
      expect(dispatchProjectionKind({type: 'agent_text', text: 'webReader input/output', ...field})).toBeNull()
    }
    expect(dispatchProjectionKind({type: 'tool_result', tool: 'webReader', output: 'raw page'})).toBeNull()
    expect(dispatchProjectionKind({type: 'agent_text', message_phase: 'final_answer', text: 'Conclusion'})).toBe('agent_message')
    expect(dispatchProjectionKind({ type: 'turn_status', status: 'running' })).toBeNull()
  })

  test('recognizes the native turn_status field and sanitizable startup failures', () => {
    expect(dispatchProjectionKind({ type: 'turn_status', turn_status: 'completed' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'turn_status', turn_status: 'failed' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'turn_status', turn_status: 'running', status: 'completed' })).toBeNull()
    expect(dispatchProjectionKind({ type: 'session_status', status: 'error' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'error', error: 'private terminal output' })).toBe('status')
    expect(dispatchProjectionKind({ type: 'error', operation: 'interactive_response', error: 'stale choice' })).toBeNull()
  })
})

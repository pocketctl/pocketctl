import { expect, test } from 'vitest'
import type { TeamCallSummary, TeamEvent } from '../../types/team'
import { createTeamTimeline, teamTimeline } from '../teamTimeline'

function event(seq: number, call: string | null, kind: TeamEvent['kind'], content: string): TeamEvent {
  return { id: 'e'+seq, team_session_id: 'room', event_seq: seq, kind, content, call_id: call,
    author_offer_id: call, author_user_id: null, target_mode: null, target_offer_ids: [],
    context_version: null, reference: null, created_at: 't'+seq }
}
const call = (id: string, event_id = 'e1'): TeamCallSummary => ({
  id, event_id, offer_id: id, state: 'accepted', outcome: null, created_at: '', updated_at: '',
})

test('append matches a full projection through interleaved tools, approvals, completions and late fragments', () => {
  const project = createTeamTimeline()
  const calls = [call('a'), call('b')]
  const all = [
    event(1,null,'member_message','go'), event(2,'a','status','thinking'),
    event(3,'b','agent_message','first'), event(4,'a','agent_message','narration'),
    event(5,'a','status','using_tool'), event(6,'b','status','waiting_owner'),
    event(7,'a','agent_message','{"tool":"read","input":"hidden"}'),
    event(8,'b','status','waiting_owner'), event(9,'a','agent_message','answer'),
    event(10,'a','status','completed'), event(11,'b','agent_message',' second'),
    event(12,'b','status','completed'), event(13,'a','agent_message',' end'),
    { ...event(14,'c','status','completed'), prompt_event_id:'e1' },
    event(15,null,'system','changed'), event(16,'b','status','failed'),
  ]
  for (let i = 1; i <= all.length; i++) {
    const history = all.slice(0,i)
    const waits = i >= 6 && i <= 9 ? new Set(['e6']) : new Set<string>()
    const view = project(history, calls, waits)
    expect(view).toEqual(teamTimeline(history, calls, waits))
    if (i === 5) expect(view.anchorById.has('e4')).toBe(false)
    if (i === 9) expect(view.anchorById.get('e4')).toBe('e7')
    if (i === 13) expect(view.latestReplyByPrompt.get('e1')).toBe('t12')
  }
  expect(project(all, [])).toEqual(teamTimeline(all, []))
})

test('reuses unrelated rows and rechecks the entire prefix on a correction, retention or a room switch', () => {
  const project = createTeamTimeline()
  const calls = [call('a')]
  const history = [event(1,null,'member_message','go'),event(2,'a','agent_message','reply'),event(3,'a','status','completed')]
  const initial = project(history, calls)
  expect(project(history, [{ ...calls[0], state:'completed', native_session_id:'native' }])).toBe(initial)
  const changed = project(history, [call('a','other')])
  expect(changed.latestReplyByPrompt.get('other')).toBe('t3')
  expect(changed.rows).toBe(initial.rows)
  const next = history.concat(event(4,'b','status','thinking'))
  const updated = project(next, calls)
  expect(updated.rows[1]).toBe(initial.rows[1])
  const corrected = [history[0], {...history[1], content:'fixed'}, ...next.slice(2), event(5,'b','status','failed')]
  expect(project(corrected, calls)).toEqual(teamTimeline(corrected, calls))
  expect(project(corrected.slice(3), calls)).toEqual(teamTimeline(corrected.slice(3), calls))
  expect(project([], [])).toEqual(teamTimeline([]))
  expect(project(history, calls)).toEqual(initial)
})

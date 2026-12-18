import { expect, test } from 'vitest'
import { apnsEnvelope, liveActivityEnvelope, sessionCompletionPush } from '../push.js'
import { watchTransition } from '../session-watch/progress.js'
import { activityAction } from '../session-watch/activity.js'

const running = { sessionID:'s-1', running:1, waiting:0, phase:'running', startedAt:1700000000 } as const

test('completion only exposes a safe route and fixed text', () => {
  const payload = sessionCompletionPush('s-1')
  expect(apnsEnvelope({ ...payload, title:'private', body:'private', data:{ ...payload.data, request_id:'private' } }))
    .toEqual({ type:'session_completion', session_id:'s-1', aps:{
      alert:{ title:'Agent 任务已完成', body:'点按查看会话详情。' }, sound:'default', badge:1,
    } })
  expect(apnsEnvelope(sessionCompletionPush('/private/path'))).not.toHaveProperty('session_id')
})

test('ActivityKit allowlists all fields even with additional producer data', () => {
  const state = { ...running, prompt:'private' }
  const start = liveActivityEnvelope('start', state, 1700000001)
  expect(start.aps).toMatchObject({
    'attributes-type':'SessionProgressAttributes', attributes:{}, 'input-push-token':1,
    alert:{ title:expect.any(String), body:expect.any(String) },
    'content-state':running, event:'start', timestamp:1700000001,
  })
  expect(JSON.stringify(start)).not.toContain('private')
  const update = liveActivityEnvelope('update', { ...state, sessionID:'token:private' }, 1700000002)
  expect(update.aps['content-state']).toEqual({ ...running, sessionID:'' })
  expect(update.aps).not.toHaveProperty('alert')
  const end = liveActivityEnvelope('end', { ...state, running:0, phase:'completed' }, 1700000003)
  expect(end.aps).not.toHaveProperty('alert')
  expect(end.aps).toHaveProperty('dismissal-date', 1700000002)
})

test('success requires a fresh primary turn with stable identity', () => {
  const terminal = { turn_status:'completed', actor_scope:'root', turn_id:'t1' }
  expect(watchTransition('turn_status', terminal)).toMatchObject({kind:'terminal', success:true})
  for (const invalid of [{ turn_id:'' },{turn_status:['completed']},{memory_source:{source_path:'historical_resync'}}, { agent_id:'child' }, { actor_scope:'subagent' }, {is_subagent:true},
    { resync:true }, {turn_reason:'daemon_restart_reconcile'}, { turn_status:'idle' }]) {
    expect(watchTransition('turn_status', {...terminal,...invalid})?.success).not.toBe(true)
  }
  for (const status of ['idle','completed','running','busy','exited']) {
    expect(watchTransition('session_status', {status})?.success).not.toBe(true)
  }
  for (const status of ['interrupted','failed','abandoned']) {
    expect(watchTransition('turn_status', {...terminal, turn_status:status})).toMatchObject({kind:'terminal', success:false})
  }
  expect(watchTransition('agent_text',{ text:'private' })).toBeNull()
})

test('one remote start, no duplicate while the update token is in flight, silent end', () => {
  const install = { start_token:'start',activity_token:null,last_state:null,dismissed:false,ended_phase:'completed' as const }
  expect(activityAction(install,running)?.event).toBe('start')
  const starting = { ...install,last_state:running }
  const waiting = { ...running, running:0, waiting:1, phase:'approval' as const }
  expect(activityAction(starting,waiting)).toBeNull()
  const live = { ...starting,activity_token:'activity' }
  expect(activityAction(live,running)).toBeNull()
  expect(activityAction(live,waiting)?.event).toBe('update')
  expect(activityAction(live,null)?.event).toBe('end')
  expect(activityAction({ ...live,dismissed:true },waiting)).toBeNull()
  expect(activityAction({ ...install,start_token:null },running)).toBeNull()
})

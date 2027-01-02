import { expect, test, vi } from 'vitest'
import { apnsEnvelope, sendPushNotification } from '../push.js'

test('APNs retains only navigation for session events and never copies producer text', () => {
  const data = { type: 'approval', session_id: 's-1', request_id: 'r-1', daemon_id: 'private', aps: 'private', prompt: 'private' }
  const envelope = apnsEnvelope({title: 'private', body: 'private', data})
  expect(envelope).toMatchObject({type: 'approval', session_id: 's-1', request_id: 'r-1'})
  expect(JSON.stringify(envelope)).not.toContain('private')
  for (const type of ['insights', 'daemon_online', 'daemon_offline', 'private']) {
    const message = apnsEnvelope({title: 'private', body: 'private', data: {...data, type}})
    expect(Object.keys(message).sort()).toEqual(['aps', 'type'])
    expect(JSON.stringify(message)).not.toContain('private')
  }
})

test('status events omit request IDs and invalid routes fall back to a generic alert', () => {
  const payload = {title: 'private', body: 'private'}
  const status = apnsEnvelope({...payload, data: {type: 'session_status', session_id: 's-1', request_id: 'r-1'}})
  expect(Object.keys(status).sort()).toEqual(['aps', 'session_id', 'type'])
  for (const session_id of ['dev@example.test', 'token:private', 'sk-examplekey', 'a'.repeat(257), '/Users/sample/file']) {
    const envelope = apnsEnvelope({...payload, data: {type: 'approval', session_id, request_id: 'r-1'}})
    expect(Object.keys(envelope).sort()).toEqual(['aps', 'type'])
  }
})

test('local delivery logs no device prefix, text, or route', async () => {
  vi.resetModules()
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('APNS_KEY_PATH', '')
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    const {sendPushNotification: send} = await import('../push.js')
    await send({} as Parameters<typeof sendPushNotification>[0], 'private-device', 'ios', {
      title: 'private-title', body: 'private-body', data: {session_id:'private-session'},
    })
    expect(log).toHaveBeenCalledWith('[push] skipped (APNs disabled)')
    expect(JSON.stringify(log.mock.calls)).not.toContain('private')
  } finally {
    log.mockRestore()
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})

test('ordinary prompts keep only a positive original event pointer, never authority or context',()=>{
  for(const type of ['approval','question','interactive','high_risk']){
    const send=(source_event_id:string)=>apnsEnvelope({title:'secret',body:'secret',data:{
      type,session_id:'s',request_id:'A7',source_event_id,daemon_id:'secret',request_event_key:'secret',request_turn_id:'secret',answers:'secret'}})
    expect(send('246')).toMatchObject({source_event_id:'246',request_id:'A7'})
    expect(JSON.stringify(send('246'))).not.toContain('secret')
    for(const bad of ['0','-1','1.2','9223372036854775808','private'])expect(send(bad)).not.toHaveProperty('source_event_id')
  }
})

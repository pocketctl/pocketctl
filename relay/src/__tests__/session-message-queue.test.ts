import { describe, expect, it, vi } from 'vitest'
import { MessageQueueService } from '../session-message-queue/service.js'
import { claimQueue, emptyQueue, mutateQueue, reduceQueueEvent } from '../session-message-queue/state.js'
const enqueue=(s:any,id:string)=>mutateQueue(s,{action:'enqueue',item_id:id,content:`task ${id}`})
const turn=(id:string,status:string)=>({event_type:'turn_status',payload:{turn_id:id,turn_status:status}})

it('rechecks the first overdue dispatch without waiting another full poll interval', async () => {
  vi.useFakeTimers()
  const query = vi.fn().mockResolvedValueOnce({
    rows: [{ session_id: 'offline', oldest_dispatch: String(Date.now() - 28_900) }],
  }).mockResolvedValue({ rows: [] })
  const service = new MessageQueueService({ query } as any, () => false, vi.fn(), vi.fn())
  try {
    service.start()
    await vi.advanceTimersByTimeAsync(1100)
    expect(query).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(query).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(999)
    expect(query).toHaveBeenCalledTimes(2)
  } finally {
    service.stop()
    vi.useRealTimers()
  }
})

it('continues full pages promptly, coalesces relevant wakeups and stops cleanly', async () => {
  vi.useFakeTimers()
  const page = Array.from({ length: 101 }, (_, i) => ({ session_id: String(i).padStart(3, '0') }))
  const query = vi.fn(async (_sql: string, [after]: [string | null]) => ({
    rows: after === null ? page : page.slice(100),
  }))
  const service = new MessageQueueService({ query } as any, () => false, vi.fn(), vi.fn())
  try {
    service.start()
    await vi.advanceTimersByTimeAsync(1010)
    expect(query.mock.calls.map(([, params]) => params[0])).toEqual([null, '099'])
    service.notifyEvent('unknown', 'turn_status')
    service.notifyEvent('100', 'agent_text')
    await vi.advanceTimersByTimeAsync(200)
    expect(query).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 100; i++) service.notifyEvent('100', 'turn_status')
    await vi.advanceTimersByTimeAsync(100)
    expect(query.mock.calls.map(([, params]) => params[0])).toEqual([null, '099', null, '099'])
    await vi.advanceTimersByTimeAsync(500)
    expect(query).toHaveBeenCalledTimes(4)
    service.stop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(query).toHaveBeenCalledTimes(4)
  } finally {
    service.stop()
    vi.useRealTimers()
  }
})

describe('durable personal message queue',()=>{
 it('keeps receipt retries idempotent even after cancellation',()=>{const s=emptyQueue(true,'0');enqueue(s,'a');const v=s.version;enqueue(s,'a');expect(s.version).toBe(v);mutateQueue(s,{action:'cancel',item_id:'a',version:v});enqueue(s,'a');expect(s.items).toHaveLength(0);expect(()=>mutateQueue(s,{action:'enqueue',item_id:'a',content:'changed'})).toThrow('request_id_conflict')})
 it('uses CAS and exact permutations for reorder and protects claimed items',()=>{const s=emptyQueue(false,'0');enqueue(s,'a');enqueue(s,'b');expect(()=>mutateQueue(s,{action:'reorder',version:0,item_ids:['b','a']})).toThrow('queue_changed');mutateQueue(s,{action:'reorder',version:s.version,item_ids:['b','a']});const next=claimQueue(s,true)!;expect(next.id).toBe('b');expect(()=>mutateQueue(s,{action:'cancel',version:s.version,item_id:'b'})).toThrow('already_started');expect(claimQueue(s,true)).toBeUndefined()})
 it('waits for root completion and does not treat child completion as permission',()=>{const s=emptyQueue(true,'0');enqueue(s,'a');expect(claimQueue(s,true)).toBeUndefined();reduceQueueEvent(s,{...turn('child','completed'),payload:{...turn('child','completed').payload,agent_id:'child'}});expect(claimQueue(s,true)).toBeUndefined();reduceQueueEvent(s,turn('root','completed'));expect(claimQueue(s,false)).toBeUndefined();expect(claimQueue(s,true)?.id).toBe('a')})
 it('handles a fast terminal before the correlated dispatch receipt',()=>{const s=emptyQueue(false,'0');enqueue(s,'a');enqueue(s,'b');const a=claimQueue(s,true)!;reduceQueueEvent(s,turn('a-turn','running'));reduceQueueEvent(s,turn('a-turn','completed'));expect(claimQueue(s,true)).toBeUndefined();reduceQueueEvent(s,{event_type:'queue_dispatch_started',payload:{request_id:a.request_id}});expect(s.items.map(i=>i.id)).toEqual(['b']);expect(claimQueue(s,true)?.id).toBe('b')})
 it('crash or lost receipt never re-dispatches an uncertain item',()=>{const s=emptyQueue(false,'0');enqueue(s,'a');claimQueue(s,true,100);expect(claimQueue(s,true,30200)).toBeUndefined();expect(s.items[0].state).toBe('unknown');expect(()=>mutateQueue(s,{action:'resume',version:s.version})).toThrow('execution_unresolved');expect(claimQueue(s,true,99999)).toBeUndefined()})
 it('failed/interrupted execution retains following tasks and requires explicit resume',()=>{const s=emptyQueue(false,'0');enqueue(s,'a');enqueue(s,'b');const a=claimQueue(s,true)!;reduceQueueEvent(s,turn('t','running'));reduceQueueEvent(s,{event_type:'queue_dispatch_started',payload:{request_id:a.request_id}});reduceQueueEvent(s,turn('t','failed'));expect(s.items.map(i=>i.id)).toEqual(['b']);expect(claimQueue(s,true)).toBeUndefined();mutateQueue(s,{action:'resume',version:s.version});expect(claimQueue(s,true)?.id).toBe('b')})
})

it('does not release a newer active turn on a stale terminal', () => {
 const s=emptyQueue(true,'0');enqueue(s,'a')
 reduceQueueEvent(s,turn('current','running'));reduceQueueEvent(s,turn('old','completed'))
 expect(s.busy).toBe(true);expect(claimQueue(s,true)).toBeUndefined()
})
it('late dispatch evidence resolves uncertainty but preserves an explicit stop', () => {
 const s=emptyQueue(false,'0');enqueue(s,'a');enqueue(s,'b');const a=claimQueue(s,true,100)!
 reduceQueueEvent(s,turn('a','running'));claimQueue(s,true,30200)
 reduceQueueEvent(s,turn('a','completed'))
 reduceQueueEvent(s,{event_type:'queue_dispatch_started',payload:{request_id:a.request_id}})
 expect(s.blocked).toBe('');expect(s.items.map(i=>i.id)).toEqual(['b'])
 s.blocked='stopped';expect(claimQueue(s,true)).toBeUndefined()
})
it('rejects native commands and safely treats prototype-shaped IDs as ordinary keys', () => {
 const s=emptyQueue(false,'0')
 expect(()=>mutateQueue(s,{action:'enqueue',item_id:'slash',content:'/compact'})).toThrow('invalid_request')
 enqueue(s,'__proto__');const restored=JSON.parse(JSON.stringify(s));enqueue(restored,'__proto__')
 expect(restored.items).toHaveLength(1);expect(restored.seen.__proto__).not.toContain('task')
})

it('C04 ignores unrelated turns and matches a terminal before dispatch proof', () => {
 const s=emptyQueue(false,'0')
 enqueue(s,'c04')
 const item=claimQueue(s,true)!
 Object.assign(s.items[0],{ receipt_version:2 })
 reduceQueueEvent(s,turn('other','running'))
 reduceQueueEvent(s,turn('other','completed'))
 reduceQueueEvent(s,{event_type:'queue_dispatch_started',payload:{request_id:item.request_id,msg_id:item.request_id,turn_id:'target',receipt_version:2}})
 expect(s.items).toHaveLength(1)
 reduceQueueEvent(s,turn('target','completed'))
 expect(s.items).toHaveLength(0)
})

it('C04 C05 binds late terminal proof, never falls back to the next running turn', () => {
 for(let i=0;i<10;i++){
  const s=emptyQueue(false,'0')
  enqueue(s,'first');enqueue(s,'later')
  const a=claimQueue(s,true)!
  Object.assign(s.items[0],{receipt_version:2})
  const apply=(event_type:string,payload:object)=>reduceQueueEvent(s,{event_type,payload:{request_id:a.request_id,...payload}})
  apply('user_message_receipt',{status:'unknown'})
  expect(s.blocked).toBe('execution_unresolved')
  expect(()=>mutateQueue(s,{action:'resume',version:s.version})).toThrow('execution_unresolved')
  reduceQueueEvent(s,turn('target','completed'))
  apply('queue_dispatch_started',{msg_id:a.request_id,turn_id:'target',receipt_version:2})
  expect(s.items.map(x=>x.id)).toEqual(['later'])
 }
})

it('B05 C05 a contradictory result cannot be cleared by another dispatch replay', () => {
  const s = emptyQueue(false, '0')
  enqueue(s, 'in-flight')
  enqueue(s, 'later')
  const request_id = claimQueue(s, true)!.request_id
  s.items[0].receipt_version = 2
  const proof = { request_id, msg_id: request_id, turn_id: 'T1', receipt_version: 2 }
  const started = { event_type: 'queue_dispatch_started', payload: proof }
  reduceQueueEvent(s, started)
  reduceQueueEvent(s, { event_type: 'user_message_receipt', payload: {
    ...proof, status: 'unknown', reason: 'evidence_conflict', original_status: 'rejected',
  } })
  reduceQueueEvent(s, turn('T1', 'completed'))
  reduceQueueEvent(s, started)
  expect(s.items[0].state).toBe('unknown')
  expect(s.blocked).toBe('execution_unresolved')
  expect(claimQueue(s, true)).toBeUndefined()
})

it('C04 C06 a v2 dispatch needs both IDs and cannot clear the stop set by an older writer', () => {
  const s = emptyQueue(false, '0')
  enqueue(s, 'in-flight')
  enqueue(s, 'later')
  const request_id = claimQueue(s, true)!.request_id
  s.items[0].receipt_version = 2
  s.blocked = 'stopped'
  const proof = { request_id, turn_id: 'T1', receipt_version: 2 }
  reduceQueueEvent(s, {event_type: 'queue_dispatch_started', payload: proof})
  reduceQueueEvent(s, turn('T1','completed'))
  expect(s.items).toHaveLength(2)
  reduceQueueEvent(s, {event_type: 'queue_dispatch_started', payload: {...proof,msg_id: request_id}})
  expect(s.items).toHaveLength(1)
  expect(s.blocked).toBe('stopped')
  expect(claimQueue(s,true)).toBeUndefined()
})

it('B05 C05 a late native acceptance after rejection must also block manual retry', () => {
  for (const late of [
    {event_type:'queue_dispatch_started',payload:{turn_id:'T1'}},
    {event_type:'user_message_receipt',payload:{status:'unknown',reason:'evidence_conflict'}},
    {event_type:'user_message_receipt',payload:{status:'accepted',evidence:'native_ack'}},
  ]) {
    const s=emptyQueue(false, '0')
    enqueue(s, 'one')
    const request_id = claimQueue(s,true)!.request_id
    s.items[0].receipt_version = 2
    const envelope = {request_id,msg_id:request_id,receipt_version:2}
    reduceQueueEvent(s, {event_type:'user_message_receipt',payload:{...envelope,status:'rejected',evidence:'native_rejected'}})
    expect(s.items[0].state).toBe('failed')
    reduceQueueEvent(s,{event_type:late.event_type,payload:{...envelope,...late.payload}})
    expect(s.items[0]).toMatchObject({state:'unknown',evidence_conflict:true})
    expect(()=>mutateQueue(s,{action:'resume',version:s.version})).toThrow('execution_unresolved')
    expect(claimQueue(s,true)).toBeUndefined()
  }
})

it('R1 only a contradictory receipt for the settled request blocks the next claim', () => {
  const s = emptyQueue(false,'0')
  enqueue(s,'a')
  enqueue(s,'b')
  const request_id = claimQueue(s,true)!.request_id
  const proof = {request_id, msg_id:request_id, turn_id:'T1', receipt_version:2}
  reduceQueueEvent(s,{event_type:'queue_dispatch_started',payload:proof})
  reduceQueueEvent(s,turn('T1','completed'))
  const rejected = { ...proof, status:'rejected', evidence:'native_rejected' }
  for (const payload of [{...rejected,msg_id:'other'}, {...rejected,agent_id:'child'},
    {...proof,status:'accepted',evidence:'native_ack'}, {...rejected,resync:true}]) {
    reduceQueueEvent(s, {event_type:'user_message_receipt',payload})
    expect(s.blocked).toBe('')
  }
  reduceQueueEvent(s, {event_type:'user_message_receipt',payload:rejected})
  expect(claimQueue(s,true)).toBeUndefined()
  expect(s.blocked).toBe('execution_unresolved')
})

it.each(['rejected','retargeted'])('R3 a proved turn awaiting its terminal cannot be %s', reason => {
  const s = emptyQueue(false, '0')
  enqueue(s, 'first')
  enqueue(s, 'later')
  const request_id = claimQueue(s, true)!.request_id
  s.items[0].receipt_version = 2
  s.terminal_overflow = true
  const proof = {request_id, msg_id:request_id, turn_id:'target', receipt_version:2}
  reduceQueueEvent(s, {event_type:'queue_dispatch_started', payload:proof})
  expect(s.awaiting_terminal).toBe('target')
  reduceQueueEvent(s, reason === 'rejected'
    ? {event_type:'user_message_receipt', payload:{...proof, status:'rejected',evidence:'native_rejected',reason:'session_busy'}}
    : {event_type:'queue_dispatch_started', payload:{...proof,turn_id:'other'}})
  reduceQueueEvent(s, turn('target','completed'))
  expect(s.items[0]).toMatchObject({state:'unknown',turn_id:'target',evidence_conflict:true})
  expect(() => mutateQueue(s, {action:'resume',version:s.version})).toThrow('execution_unresolved')
  expect(claimQueue(s,true)).toBeUndefined()
})

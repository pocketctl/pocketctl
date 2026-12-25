import { expect,it } from 'vitest'
import { mergeReceipts,receiptStatus } from '../session-message-receipts.js'
import { buildDedupKey } from '../ingress/event-policy.js'

it('B05 strong terminal evidence converges independently of replay order',()=>{
  const key=(event:object)=>buildDedupKey('host',1,1,{type:'user_message_receipt',request_id:'b05',msg_id:'m',session_id:'s',...event})
  const accepted={status:'accepted',receipt_version:2,evidence:'native_ack',turn_id:'T1'}
  const rejected={status:'rejected',receipt_version:2,evidence:'not_written'}
  const unknown={status:'unknown',receipt_version:2,evidence:'write_unconfirmed'}
  expect(key(accepted)).not.toBe(key(unknown))
  expect(key(unknown)).toBe(key({...unknown,seq:2}))
  for(let i=0;i<10;i++){
    expect(mergeReceipts('r',[unknown,accepted,unknown,accepted]).status).toBe('accepted')
    expect(mergeReceipts('r',[accepted,unknown,accepted,unknown]).status).toBe('accepted')
    expect(mergeReceipts('r',[rejected,unknown,accepted]).reason).toBe('evidence_conflict')
    expect(mergeReceipts('r',[accepted,{...accepted,turn_id:'T2'}]).reason).toBe('evidence_conflict')
  }
  expect(receiptStatus({...accepted,evidence:'write_unconfirmed'})).toBe('unknown')
  expect(receiptStatus({...rejected,evidence:'native_ack'})).toBe('unknown')
  expect(receiptStatus({status:'rejected',reason:'dispatch_failed'})).toBe('unknown')
  expect(receiptStatus({status:'rejected',reason:'timeout'})).toBe('unknown')
})

it('B05 an authenticated terminal grant survives expiry of its event but session_active is never acceptance', () => {
  const stale = [{status:'unknown',evidence:'write_unconfirmed',receipt_version:2}]
  expect(mergeReceipts('r',stale,'accepted')).toMatchObject({status:'accepted'})
  expect(mergeReceipts('r',stale,'session_active').status).toBe('unknown')
  expect(mergeReceipts('r',[{status:'accepted'}],'rejected').reason).toBe('evidence_conflict')
})

it('recovery metrics include only classified results, never evidence content or IDs', async () => {
  const { readMessageReceipts } = await import('../session-message-receipts.js')
  const { registry } = await import('../metrics.js')
  const id = 'secret-request-42'
  const fake = {query:async()=>({ rows: [
    {rid:id,records:[{status:'unknown',reason:id}]},
    {rid:id,records:[{status:'accepted',updated_at:'2026-12-24T00:00:05Z'}],issued_at:'2026-12-24T00:00:02Z'},
    {rid:id,records:[{status:'rejected'},{status:'accepted'}]},
  ]})}
  await readMessageReceipts(fake as any,1,'private-session',[id])
  const metrics = (await registry.metrics()).split('\n').filter(line=>line.startsWith('pocketctl_relay_input_')).join('\n')
  expect(metrics).not.toContain(id)
  expect(metrics).not.toContain('private-session')
  expect(metrics).toContain('result="unknown"')
  expect(metrics).toContain('result="conflict"')
  expect(metrics).toContain('pocketctl_relay_input_confirmation_seconds_sum 3')
})

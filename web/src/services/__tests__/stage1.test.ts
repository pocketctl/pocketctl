import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import 'fake-indexeddb/auto'
import { mergeReceipt } from '../inputReceipt'
import { DraftStore, draftScope } from '../sessionDraftStore'

const [ack, lost, accepted, rejected] = JSON.parse(readFileSync('../testdata/stage1-input-receipts.json','utf8'))
test('B05/B09 weak evidence cannot reverse terminal results or restore uncertain input', () => {
  expect(mergeReceipt(undefined,ack)).toBe('registered')
  expect(mergeReceipt(undefined,{status:'rejected',reason:'dispatch_failed'})).toBe('unknown')
  expect(mergeReceipt(undefined,rejected)).toBe('failed')
  for (const sequence of [[lost,accepted],[accepted,lost],[lost,accepted,lost,ack]]) {
    expect(sequence.reduce(mergeReceipt,undefined)).toBe('accepted')
    expect([...sequence,rejected,accepted].reduce(mergeReceipt,undefined)).toBe('conflict')
  }
})
test('D02–D04 two editors retain both versions, rollback cannot consume newer identical text', async () => {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  let current = true
  const db = new DraftStore(async () => ({key,valid:()=>current}))
  const id = draftScope('https://example.com','wss://example.com/ws?token=secret',1,'d','s')
  expect(id).not.toContain('secret')
  expect(id).not.toBe(draftScope('https://example.com','wss://example.com/ws2',1,'d','s'))
  const save = (version:string,base:string,text='相同\n文字') => db.edit(id,base,{version,text})
  await save('v7','')
  await db.freeze(id,{version:'v7',text:'相同\n文字',request:'r1',kind:'input'})
  await Promise.all([save('v8',''),save('other','','第二页')])
  await db.settle(id,'r1','failed')
  const state = await db.read(id)
  expect([state.edit?.version,...state.copies.map(d=>d.version)].sort()).toEqual(['other','v7','v8'])
  expect(state.pending).toHaveLength(0)
  await db.edit('target','',{text:'old',version:'target'})
  await db.move(id,'target')
  expect((await db.read('target')).copies).toHaveLength(3)
  await expect(save('late','')).rejects.toThrow()
  current = false
  await expect(db.read('target')).rejects.toThrow()
})

test('B01–B03 v2 evidence must match its status', () => {
  for (const evidence of [undefined,'other','native_rejected','write_unconfirmed'])
    expect(mergeReceipt(undefined,{...accepted,evidence})).toBe('unknown')
  expect(mergeReceipt(undefined,{...accepted,evidence:'native_echo'})).toBe('accepted')
  expect(mergeReceipt(undefined,{...rejected,evidence:'native_rejected'})).toBe('failed')
  expect(mergeReceipt(undefined,{...rejected,evidence:'native_ack'})).toBe('unknown')
  expect(mergeReceipt('accepted',{status:'unknown',reason:'evidence_conflict'})).toBe('conflict')
})

test('A02 side effects are never deferred through a handshake', async () => {
  const { canBufferDuringHandshake,localeFrame } = await import('../../composables/useWebSocket')
  for (const type of ['user_message','approval_response','question_response','mcp_elicitation_response','session_interrupt','session_kill','message_queue','set_permission_config','future_mutation'])
    expect(canBufferDuringHandshake({type})).toBe(false)
  for (const type of ['replay','list_sessions','team_collaboration_subscribe'])
    expect(canBufferDuringHandshake({type})).toBe(true)
  expect(localeFrame('zh')).not.toHaveProperty('input_receipt_v2')
  expect(localeFrame('zh',true)).toEqual({type:'set_locale',locale:'zh',input_receipt_v2:true})
})

test('D05 durable unknowns survive the short receipt journal, age and database reopen', async () => {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  const factory = () => new DraftStore(async () => ({key,valid:()=>true}))
  const db = factory(), id = 'durable'
  for(let i=0;i<61;i++) {
    const edit = {version:String(i),text:'private-'+i}
    await db.edit(id,'',edit)
    await db.freeze(id,{...edit,request:'r'+i,kind:'input'})
  }
  expect((await factory().read(id)).pending).toHaveLength(61)
  await db.remove(id)
  await expect(factory().read(id)).rejects.toThrow()
},30000)

test('D02 freeze validates the saved body and skill and snapshots its arguments before awaiting storage', async () => {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  const db = new DraftStore(async () => ({key,valid:()=>true}))
  const edit = {version:'v7',text:'private',skill:'build'}
  const submission = {...edit,request:'r7',kind:'input' as const}
  await db.edit('snap','',edit)
  await expect(db.freeze('snap',{...submission,text:'changed'})).rejects.toThrow('draft changed')
  await expect(db.freeze('snap',{...submission,skill:undefined})).rejects.toThrow('draft changed')
  const freeze = db.freeze('snap',submission)
  submission.text = 'newer'
  const saved = await freeze
  expect(saved.pending[0]).toMatchObject(edit)
  expect(saved.pending[0]?.savedAt).toBeGreaterThan(0)
})

test('D04 conflicting pending IDs cannot be settled together after a rename', async () => {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  const db = new DraftStore(async () => ({key,valid:()=>true}))
  for (const id of ['before','after']) {
    const edit = {version:id,text:id}
    await db.edit(id,'',edit)
    await db.freeze(id,{...edit,request:'collision',kind:'input'})
  }
  await expect(db.move('before','after')).rejects.toThrow('request conflict')
  for (const id of ['before','after']) expect((await db.read(id)).pending[0]?.text).toBe(id)
})

test('D03 a valid grant does not authorize a different account or relay path', async () => {
  const { personalReadCache } = await import('../personalReadCache')
  const http = 'https://example.test', ws = 'wss://example.test/a'
  personalReadCache.activate({origin:http+'|'+ws,user:2},async () => ({
    user_id:2, key_id:'sample', key:btoa('x'.repeat(32)), expires_at:Date.now()+60000,
  }))
  try {
    const db = new DraftStore()
    await db.edit(draftScope(http,ws,2,'d','s'),'',{version:'one',text:'secret'})
    await expect(db.read(draftScope(http,ws,3,'d','s'))).rejects.toThrow('scope')
    await expect(db.read(draftScope(http,ws+'/other',2,'d','s'))).rejects.toThrow('scope')
  } finally { personalReadCache.invalidate(false) }
})

test('D05 a failed journal read cannot overwrite previous correlation IDs', async () => {
  const { rememberReceipt, pendingReceiptIds } = await import('../sessionReceiptJournal')
  const { vi } = await import('vitest')
  const scope = 'stage1-journal'
  expect(rememberReceipt(scope,'s','first')).toBe(true)
  vi.stubGlobal('sessionStorage',{
    getItem() { throw new DOMException('unavailable','SecurityError') },
    setItem:sessionStorage.setItem.bind(sessionStorage),
  })
  try {
    expect(rememberReceipt(scope,'s','lost')).toBe(false)
  } finally { vi.unstubAllGlobals() }
  expect(pendingReceiptIds(scope,'s')).toEqual(['first'])
  const time = vi.spyOn(Date,'now').mockReturnValue(Date.now()+86400001)
  try { expect(pendingReceiptIds(scope,'s')).toEqual([]) }
  finally { time.mockRestore() }
})

test('B09 all consumers preserve uncertainty for legacy transports and honor explicit negative proof', () => {
  for (const reason of ['request_in_progress','native_reply_lost','unexpected EOF','timed out','broken pipe','execution_failed','disconnected']) {
    expect(mergeReceipt(undefined,{status:'rejected',reason})).toBe('unknown')
  }
  expect(mergeReceipt(undefined,{status:'rejected',reason:'dispatch_failed',evidence:'native_rejected'})).toBe('failed')
  expect(mergeReceipt(undefined,{status:'accepted',evidence:'write_unconfirmed'})).toBe('unknown')
})

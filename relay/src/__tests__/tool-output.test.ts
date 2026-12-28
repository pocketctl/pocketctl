import { describe, expect, test, vi } from 'vitest'
import { Router } from '../router.js'
import { publicSessionPayload } from '../materialization/event-materializer.js'
import { makeHistoryWindow } from '../history-window.js'
import { deferToolOutputs } from '../tool-output.js'
import { isHistoryEventAuthorityQuery } from './fixtures/native-alias-unit.js'

const body = '汉'.repeat(5500)
function row(id: number, data: Record<string, unknown> = {}): any {
  return { id, session_id: 's', logical_source_session_id: 's', user_id: 7, body_storage: 'hot',
    replay_version: '5', event_type: data.type || 'tool_result',
    payload: { type: 'tool_result', session_id: 's', call_id: 'call', tool: 'commandExecution', ...data } }
}
function chunks() {
  const common = { stream_id: 'stream', streaming: true }
  return [
    row(10, { ...common, chunk_seq: 0, byte_offset: 0, output: body.slice(0, 3000) }),
    row(13, { ...common, chunk_seq: 1, byte_offset: 9000, output: body.slice(3000) }),
    row(14, { ...common, chunk_seq: 2, byte_offset: 16500, total_bytes: 16500, final: true, status: 'failed', event_id: 'end' }),
  ]
}
describe('Web-only tool result projection', () => {
  test('strips untrusted output references from the public projection', () => {
    expect(publicSessionPayload('tool_result', { output:'real', output_ref:{first:3} })).toEqual({output:'real'})
  })
  test('omits only output, keeps the full original replay and proof, handles unnamed Claude results', () => {
    const events = [row(2,{ type:'tool_call', tool:'Read', input:{path:'input'} }), row(4,{ tool:undefined, output:body, error:'test', duration_ms:22 })]
    const projected = deferToolOutputs(events, 7, 's')
    expect(projected[0]).toEqual(events[0])
    expect(projected[1].payload).toEqual({ ...events[1].payload, output:undefined,
      output_ref: { ...makeHistoryWindow([events[1]],7,'s'), bytes:16500, tool:'Read', session_id:'s' } })
    expect(events[1].payload.output).toBe(body)
    expect(makeHistoryWindow(projected,7,'s')).toEqual(makeHistoryWindow(events,7,'s'))
  })
  test('each UTF-8 chunk retains its transport and outcome fields with the same versioned reference', () => {
    const events = chunks()
    const projected = deferToolOutputs(events,7,'s')
    expect(projected).toEqual(events.map(({payload:{output,...payload},...row})=>({...row,payload:{...payload,
      output_ref:{...makeHistoryWindow(events,7,'s'),bytes:16500,tool:'commandExecution',session_id:'s'}}})))
    expect(JSON.stringify(projected).length).toBeLessThan(2000)
  })
  test('keeps small, sensitive, partial, ambiguous, unsupported and non-resumable results intact', () => {
    const [a,b,c] = chunks()
    const whole = row(6,{ output:body })
    for (const input of [
      [a,b], [b,a,c], [a,c], [a,b,c,c], [a,row(11,{type:'agent_text'}),b,c],
      [a,b,row(14,{...c.payload,total_bytes:16501})], [a,b,row(14,{...c.payload,stream_id:'tool_result-correction:1'})],
      [whole,whole], [{...whole,owner_retired:true}], [{...whole,user_id:8}], [{...whole,body_storage:'cold'}],
      [row(3,{type:'tool_call',tool:'Write'}),whole],
      ...[{output:'a'.repeat(16384)},{output:'a'.repeat(2*1024*1024+1)},{output:{}},{streaming:true},{final:false},
        {tool:'Edit'}, {tool:'Agent'}, {agent_id:'child'}, {actor_scope:'child'}, {tool:'cua_repl/js'}, {computer_use:{}},
        {tool:'AskUserQuestion'}, {session_id:'wrong'}, {status:'running'}, {result:'other'}]
        .map(data=>[row(10,{output:body,...data})]),
    ]) expect(deferToolOutputs(input,7,'s')).toEqual(input)
  })
})

function fixture() {
  const events = chunks()
  let current = events, allowed = true, subagent = false
  const query = vi.fn(async (sql: string, args: any[]) => {
    if (isHistoryEventAuthorityQuery(sql)) return {rows:args[0].map((id:string)=>({id}))}
    if (sql.includes('WITH owned_session')) return {rows:allowed ? [{daemon_id:'test',is_subagent:subagent}] : [],rowCount:allowed?1:0}
    if (sql.includes('ORDER BY id DESC LIMIT')) return {rows:events.slice().reverse()}
    if (sql.includes('SELECT 1 FROM events') || sql.includes('DISTINCT ON')) return {rows:[]}
    if (sql.includes('FROM events e')) return {rows:current}
    if (sql.includes('FROM sessions')) return {rows:[{status:'completed'}],rowCount:1}
    throw new Error(sql)
  })
  const router = new Router({ query } as any)
  const messages:any[] = []
  const ws = { readyState:1,send:(raw:string)=>messages.push(JSON.parse(raw)) } as any
  router.registerClient(ws,7)
  const request = (fields:object) => router.handleClientMessage(ws,{session_id:'s', ...fields})
  const replay = async (req_id:number, options:object) => {
    await request({type:'replay', direction:'backward', limit:1, req_id, task_snapshot:true,...options})
    await vi.waitFor(()=>expect(messages.find(m=>m.type==='replay_end' && m.req_id===req_id)).toBeDefined())
    return messages.filter(m=>m.req_id===req_id)
  }
  const detail = async (ref:any, call_id='call') => {
    await request({ type:'get_tool_output', call_id, request_id:'req',output_ref:ref })
    return messages.at(-1)
  }
  return {replay,detail,events,query,router,ws,messages,child:()=>{subagent=true},replace:(next:any[])=>{current=next},deny:()=>{allowed=false}}
}
describe('authorized on-demand output', () => {
  test('requires both flags, keeps physical cursors, hydrates one original body, rejects changed or retired output', async () => {
    const f=fixture()
    for (const [id, options] of [{},{web_history:true},{lazy_tool_results:true}].entries()) {
      const [batch]=await f.replay(id,options)
      expect(batch.events).toEqual(f.events.map(row=>row.payload))
    }
    const [batch,end]=await f.replay(4,{web_history:true,lazy_tool_results:true})
    expect(end).toMatchObject({last_seq:10,newest_seq:14,count:3,logical_count:1,history_window:makeHistoryWindow(f.events,7,'s')})
    const ref=batch.events[0].output_ref
    expect(ref).toBeDefined()
    expect(await f.detail(ref)).toMatchObject({type:'tool_output_detail',request_id:'req',session_id:'s',call_id:'call',version:ref.version,output:body})
    expect(await f.detail(ref,'wrong')).not.toHaveProperty('output')
    for (const current of [f.events.slice(1), f.events.map(e=>({...e,replay_version:'7'})), f.events.map(e=>({...e,owner_retired:true}))]) {
      f.replace(current)
      expect(await f.detail(ref)).not.toHaveProperty('output')
    }
    f.replace(f.events)
    f.deny()
    expect(await f.detail(ref)).toMatchObject({code:'session_access_denied',request_id:'req'})
    f.router.unregisterClient(f.ws)
  })
  test('keeps independent child sessions inline and reports policy lookup failures only to the tool card', async () => {
    const f = fixture()
    f.child()
    const [batch] = await f.replay(1,{web_history:true,lazy_tool_results:true})
    expect(batch.events).toEqual(f.events.map(row=>row.payload))
    const ref = deferToolOutputs(f.events,7,'s')[0].payload.output_ref
    expect(await f.detail(ref)).toMatchObject({type:'tool_output_detail',error:'tool_output_unavailable'})
    f.query.mockRejectedValueOnce(new Error('unavailable'))
    expect(await f.detail(ref)).toEqual({type:'tool_output_detail',session_id:'s',request_id:'req',call_id:'call',error:'tool_output_unavailable'})
    f.router.unregisterClient(f.ws)
  })
  test('checks at most count plus one unfiltered headers before reading exact versioned tool IDs', async () => {
    const f = fixture()
    const ref = deferToolOutputs(f.events, 7, 's')[0].payload.output_ref
    const queries = () => f.query.mock.calls.filter(([sql]) => sql.includes('FROM events e'))
    try {
      for (const current of [
        [...f.events, row(15, { type: 'agent_text' })],
        f.events.map(e => ({ ...e, replay_version: '6' })),
        f.events.map(e => ({ ...e, event_type: 'agent_text' })),
      ]) {
        f.query.mockClear()
        f.replace(current)
        expect(await f.detail(ref)).not.toHaveProperty('output')
        expect(queries()).toHaveLength(1)
        const [sql, args] = queries()[0]
        expect(sql).toContain('ORDER BY e.id LIMIT $5')
        expect(sql).not.toContain('payload')
        expect(sql).not.toContain('tool_result')
        expect(args).toEqual(['s', 7, 10, 14, 4])
      }
      f.query.mockClear()
      f.replace(f.events)
      expect(await f.detail(ref)).toMatchObject({output: body})
      const [sql, args] = queries()[1]
      expect(sql).not.toContain('BETWEEN')
      expect(sql).toContain('e.xmin::text=expected.version')
      expect(args[2]).toEqual([10, 13, 14])
      expect(args[3]).toEqual(['5', '5', '5'])
      expect(queries()[2][0]).not.toContain('payload')
    } finally { f.router.unregisterClient(f.ws) }
  })
  test('uses the same public projection for replay and detail when old rows contain daemon references', async () => {
    const f = fixture()
    f.events[1].payload.output_ref = { version: 'daemon' }
    try {
      const [batch] = await f.replay(11, {web_history:true, lazy_tool_results:true})
      const ref = batch.events[1].output_ref
      expect(ref.version).not.toBe('daemon')
      expect(await f.detail(ref)).toMatchObject({ output: body })
      expect(f.events[1].payload.output_ref).toEqual({ version: 'daemon' })
    } finally { f.router.unregisterClient(f.ws) }
  })
  test('rejects malformed and oversized ranges before the body query', async()=>{
    const f=fixture()
    const ref=deferToolOutputs(f.events,7,'s')[0].payload.output_ref
    for (const r of [null, {...ref,count:100000}, {...ref,session_id:'other'}, {...ref,first:0}, {...ref,version:'bad'}]) {
      expect(await f.detail(r)).toMatchObject({type:'tool_output_detail',error:'tool_output_unavailable'})
    }
    expect(f.query.mock.calls.some(([sql])=>sql.includes('FROM events e'))).toBe(false)
    f.router.unregisterClient(f.ws)
  })
})

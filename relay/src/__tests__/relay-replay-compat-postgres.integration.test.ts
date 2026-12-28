import {planReplayRecovery,applyReplayRecovery,REPLAY_RECOVERY_AUDIT_SQL} from '../ops/replay-recovery.js'
import {planUsageWriteRecovery,applyUsageWriteRecovery,USAGE_RECOVERY_AUDIT_SQL} from '../ops/usage-write-recovery.js'
import pg from 'pg'
import { createHash, randomUUID } from 'node:crypto'
import { InboxRepository } from '../ingress/inbox-repository.js'
import { createInboxWorker } from '../inbox-worker.js'
import { RealtimeOutboxWriter } from '../materialization/realtime-outbox.js'
import { installPostgresHistoryBodyReader } from '../session-history/postgres-reader.js'
import { MemoryArchiveStorage, encodeArchiveChunk, archiveObjectKey } from '@pocketctl/session-source'
import { enableSessionColdBodies } from '../session-lifecycle/cold-schema.js'
import { beforeAll, beforeEach, afterAll, onTestFinished, describe, test, expect, vi } from 'vitest'
import { Router } from '../router.js'
import type WebSocket from 'ws'
import {ensurePlatformStatisticsSchema} from '../platform-statistics/schema.js'
import { initDB } from '../db.js'
import { EventMaterializer } from '../materialization/event-materializer.js'
import { createPostgresExtensionJournalSink } from '../extensions/journal.js'
import { assertDurableIngressTestDatabase, resetDurableIngressTestDatabase } from './durable-ingress-test-db.js'
import { RELAY_SOURCE_HEADER_SQL } from '../shared-source/header-contract.js'

const url = process.env.TEST_DATABASE_URL
const suite = url && process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip
suite('canonical replay compatibility', () => {
  let pool: pg.Pool, owner: number
  beforeAll(async () => {
    pool = new pg.Pool({connectionString:url, max:1})
    await assertDurableIngressTestDatabase(pool,url!)
    await initDB(pool)
    await pool.query(REPLAY_RECOVERY_AUDIT_SQL)
    await pool.query(USAGE_RECOVERY_AUDIT_SQL)
    for (const sql of RELAY_SOURCE_HEADER_SQL.slice(1,-1)) await pool.query(sql)
  },60000)
  afterAll(async () => { await pool?.end() })
  beforeEach(async () => {
    await resetDurableIngressTestDatabase(pool,url!)
    await pool.query('TRUNCATE relay_replay_recovery_audit')
    await pool.query('TRUNCATE relay_usage_write_recovery_audit')
    owner = (await pool.query("INSERT INTO users(email,password_hash) VALUES('replay@test.invalid','x') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id) VALUES('replay-daemon',$1)",[owner])
    await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd) VALUES('replay-session','replay-daemon',$1,'codex','idle','/synthetic')",[owner])
  })
  const body = () => ({type:'tool_call',session_id:'replay-session',event_id:'event-1',turn_id:'turn-1',seq:1,name:'read',input:{file:'synthetic'}})
  test('first-write recovery retains the inbox and records usage plus delivery exactly once',async()=>{
    const payload={type:'agent_text',session_id:'replay-session',event_id:'usage-1',seq:10,usage:{input_tokens:4,output_tokens:2}}
    const repository=await enqueue([payload])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,completed_at=NOW(),last_error='materialization_failed'")
    const id=(await pool.query('SELECT inbox_id::text FROM event_inbox')).rows[0].inbox_id
    const manifest=await planUsageWriteRecovery(pool,{daemonId:'replay-daemon',ownerId:owner,generation:'1'},[id])
    expect(manifest.entries).toHaveLength(1)
    expect((await applyUsageWriteRecovery(pool,manifest,manifest.digest)).applied).toBe(1)
    const worker=createInboxWorker({repository,materializer:new EventMaterializer({pool,writeTokenUsageFacts:true,extensionJournalSink:null}),outboxWriter:new RealtimeOutboxWriter(pool),workerId:'usage-recovery',shardCount:1,shardIndex:0})
    await worker.runOnce();await worker.runOnce()
    expect((await pool.query('SELECT status,payload FROM event_inbox')).rows).toEqual([{status:2,payload}])
    expect((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count).toBe('1')
    expect((await pool.query('SELECT count(*) FROM token_usage_facts WHERE fact_key=$1',['inbox:'+id])).rows[0].count).toBe('1')
    expect((await applyUsageWriteRecovery(pool,manifest,manifest.digest)).alreadyApplied).toBe(1)
  })
  test('first-write recovery refuses changed manifests, active claims, altered rows and new canonical writes',async()=>{
    const payload={type:'agent_text',session_id:'replay-session',event_id:'usage-1',seq:10,usage:{input_tokens:4}}
    await enqueue([payload,{...payload,event_id:'usage-2',seq:11}])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,completed_at=NOW(),last_error='materialization_failed'")
    const ids=(await pool.query('SELECT inbox_id::text FROM event_inbox ORDER BY seq')).rows.map(r=>r.inbox_id)
    const manifest=await planUsageWriteRecovery(pool,{daemonId:'replay-daemon',ownerId:owner,generation:'1'},ids)
    await expect(applyUsageWriteRecovery(pool,manifest,'wrong')).rejects.toThrow('manifest_digest_mismatch')
    await pool.query('UPDATE event_inbox SET status=1 WHERE inbox_id=$1',[ids[1]])
    await expect(applyUsageWriteRecovery(pool,manifest,manifest.digest)).rejects.toThrow('active_claims_present')
    await pool.query('UPDATE event_inbox SET status=3,attempts=13 WHERE inbox_id=$1',[ids[1]])
    await expect(applyUsageWriteRecovery(pool,manifest,manifest.digest)).rejects.toThrow('candidate_changed')
    expect((await pool.query('SELECT count(*) FROM event_inbox WHERE status=0')).rows[0].count).toBe('0')
    expect((await pool.query('SELECT count(*) FROM relay_usage_write_recovery_audit')).rows[0].count).toBe('0')
    await pool.query('UPDATE event_inbox SET attempts=12 WHERE inbox_id=$1',[ids[1]])
    await new EventMaterializer({pool,extensionJournalSink:null}).materialize({...input(payload),eventType:'agent_text'})
    await expect(applyUsageWriteRecovery(pool,manifest,manifest.digest)).rejects.toThrow('canonical_already_exists')
  })
  const proof = () => ({version:1,producer:'codex',session_id:'replay-session',event_id:'event-1',turn_id:'turn-1',sequence:'1',invocation_id:'turn-1',source_role:'tool',skill_state:'unknown',lineage_complete:false,derived_from_event_ids:[]})
  function materializer(shared=true) { return new EventMaterializer({pool,extensionJournalSink:shared?createPostgresExtensionJournalSink({sharedHeaders:true}):null}) }
  function input(payload:Record<string,unknown>) { return {inboxId:0,userId:owner,daemonId:'replay-daemon',sessionId:'replay-session',eventType:'tool_call',payload} }
  test('persists one terminal Codex permission receipt and replays its originating request', async () => {
    const receipt = {
      type: 'command_receipt', session_id: 'replay-session', event_id: 'permission-receipt-1',
      request_id: 'originating-request', command: '/permissions', receipt_status: 'success',
      permission_effective: 'next_turn',
      permission: { agent: 'codex', preset: 'custom', sandbox_mode: 'read-only', approval_policy: 'on-request' },
    }
    const m = materializer(false)
    const first = await m.materialize({ ...input(receipt), eventType: receipt.type })
    const duplicate = await m.materialize({ ...input(receipt), eventType: receipt.type })
    expect(duplicate.eventId).toBe(first.eventId)
    expect(duplicate.inserted).toBe(false)
    expect(first.deliveries).toEqual([expect.objectContaining({ payload: expect.objectContaining(receipt) })])

    const messages: Record<string, unknown>[] = []
    const client = { readyState: 1, send: (raw: string) => messages.push(JSON.parse(raw)) } as unknown as WebSocket
    const router = new Router(pool)
    router.registerClient(client, owner)
    try {
      await router.handleClientMessage(client, { type: 'replay', session_id: receipt.session_id, req_id: 1 })
      await vi.waitFor(() => expect(messages.some(message => message.type === 'replay_end')).toBe(true))
      const replay = messages.filter(message => message.type === 'replay_batch')
        .flatMap(message => message.events as Record<string, unknown>[])
        .filter(message => message.type === 'command_receipt')
      expect(replay).toEqual([expect.objectContaining(receipt)])
    } finally {
      router.unregisterClient(client)
    }
  })
  test('Web replay preserves legacy frames and physical cursors, then validates a live history window', async () => {
    const id = 'replay-session'
    const write = async (payload: any) => {
      const { rows } = await pool.query(`INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
        VALUES($1,$2,$1,$3,$4) RETURNING id`, [id,owner,payload.type,{...payload,session_id:id}])
      return Number(rows[0].id)
    }
    const first = await write({type:'agent_text',stream_id:'output',chunk_seq:0,byte_offset:0,text:'你',streaming:true,event_id:'first'})
    const last = await write({type:'agent_text',stream_id:'output',chunk_seq:1,byte_offset:3,text:'好',streaming:true,final:true,total_bytes:6,event_id:'last'})
    const messages: any[] = []
    const client = {readyState:1,send:(raw:string)=>messages.push(JSON.parse(raw))} as unknown as WebSocket
    const router = new Router(pool)
    router.registerClient(client,owner)
    let request = 0
    const read = async (params: object) => {
      const req = ++request
      await router.handleClientMessage(client,{type:'replay',session_id:id,req_id:req,limit:12,direction:'backward',task_snapshot:true,...params})
      await vi.waitFor(()=>expect(messages.some(m=>m.req_id===req && m.type==='replay_end')).toBe(true))
      return messages.filter(m=>m.req_id===req)
    }
    try {
      const old = await read({})
      expect(old.find(m=>m.type==='replay_batch').events).toHaveLength(2)
      const web = await read({web_history:true})
      expect(web.find(m=>m.type==='replay_batch')).toMatchObject({last_seq:String(first),events:[{text:'你好',event_id:'last',replay_reading_event_id:'first'}]})
      const end = web.find(m=>m.type==='replay_end')
      expect(end).toMatchObject({count:2,last_seq:String(first),newest_seq:last,history_window:{first,last,count:2}})
      const newID = await write({type:'user_text',text:'follow-up',event_id:'next'})
      const resume = {web_history:true,direction:'forward',last_seq:last,resume_from:[end.history_window]}
      const delta = await read(resume)
      expect(delta.map(m=>m.type).slice(0,3)).toEqual(['replay_resume_accepted','replay_batch','replay_end'])
      expect(delta[1].events.map((event:any)=>event.text)).toEqual(['follow-up'])
      expect(delta[2].newest_seq).toBe(newID)
      await pool.query("UPDATE events SET payload=jsonb_set(payload,'{text}',to_jsonb($2::text)) WHERE id=$1",[first,'修'])
      const reset = await read(resume)
      expect(reset).toEqual([expect.objectContaining({type:'replay_end',history_reset_required:true})])
    } finally { router.unregisterClient(client) }
  })
  test('deferred tool output requires a current owner and the retained original event versions', async () => {
    const session_id = 'replay-session', call_id = 'tool-1', output = '测试'.repeat(4000)
    const messages: any[] = []
    const client = { readyState: 1, send: (raw: string) => messages.push(JSON.parse(raw)) } as unknown as WebSocket
    const router = new Router(pool)
    const add = async (event: any) => {
      const { rows } = await pool.query(`INSERT INTO events(session_id,user_id,logical_source_session_id,event_type,payload)
        VALUES ($1,$2,$1,$3,$4) RETURNING id`, [session_id, owner, event.type, { session_id, call_id, ...event }])
      return Number(rows[0].id)
    }
    await add({ type: 'tool_call', tool: 'Read', input: { file_path: 'example.txt' } })
    const first = await add({ type: 'tool_result', output, output_ref: { version: 'daemon' } })
    router.registerClient(client,owner)
    try {
      await router.handleClientMessage(client, { type: 'replay', session_id, direction: 'backward', limit: 12,
        task_snapshot: true, web_history: true, lazy_tool_results: true })
      await vi.waitFor(() => expect(messages.some(m => m.type === 'replay_end')).toBe(true))
      const projected = messages.find(m => m.type === 'replay_batch').events[1]
      expect(projected).not.toHaveProperty('output')
      expect(projected.output_ref).toMatchObject({ first, last: first, count: 1, bytes: 24000 })
      const detail = async (request_id: string) => {
        await router.handleClientMessage(client, { type: 'get_tool_output', request_id, session_id,
          call_id, output_ref: projected.output_ref })
        return messages.find(m => m.request_id === request_id)
      }
      expect(await detail('ok')).toMatchObject({ type: 'tool_output_detail', output })
      router.unregisterClient(client)
      router.registerClient(client,owner+1)
      expect(await detail('other')).toMatchObject({ code: 'session_access_denied' })
      router.unregisterClient(client)
      router.registerClient(client,owner)
      await pool.query('UPDATE events SET payload=payload WHERE id=$1', [first])
      expect(await detail('changed')).toMatchObject({ error: 'tool_output_unavailable' })
      await pool.query('DELETE FROM events WHERE id=$1', [first])
      expect(await detail('expired')).toMatchObject({ error: 'tool_output_unavailable' })
    } finally { router.unregisterClient(client) }
  })
  test.each(['seq','resync','legacy-proof','legacy-unknown-producer'])('accepts %s while retaining canonical headers and body',async kind=>{
    const original={...body(),...(kind==='legacy-unknown-producer'?{memory_source:{...proof(),producer:'unknown'}}:{})}, m=materializer()
    const first=await m.materialize(input(original))
    const before=(await pool.query('SELECT payload,source_sequence,canonical_payload_hash,source_classification FROM events WHERE id=$1',[first.eventId])).rows[0]
    const changed={...original,...(kind==='seq'?{seq:99}:kind==='resync'?{resync:true}:{memory_source:proof()})}
    const replay=await m.materialize(input(changed),()=>{throw Error('completed effects must not run')})
    expect(replay.eventId).toBe(first.eventId)
    expect(replay.inserted).toBe(false)
    expect((await pool.query('SELECT payload,source_sequence,canonical_payload_hash,source_classification FROM events WHERE id=$1',[first.eventId])).rows[0]).toEqual(before)
    expect(replay.deliveries[0].payload.input).toEqual({file:'synthetic'})
    expect(replay.deliveries[0].payload.memory_source).toEqual(original.memory_source)
  })
  test('provenance recovery accepts only verified placeholder replay and completes once with original evidence',async()=>{
    const original={...body(),memory_source:{...proof(),producer:'unknown'}}
    const first=await materializer().materialize(input(original))
    const before=(await pool.query('SELECT payload,source_sequence,canonical_payload_hash,source_classification FROM events WHERE id=$1',[first.eventId])).rows[0]
    const repository=await enqueue([
      {...body(),seq:10,resync:true,memory_source:proof()},
      {...body(),seq:11,resync:true,memory_source:{...proof(),skill_state:'non_skill',lineage_complete:true}},
      {...body(),seq:12,resync:true,memory_source:{...proof(),producer:'opencode'}},
      {...body(),seq:13,resync:true,input:{file:'changed'},memory_source:proof()},
    ])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,last_error='replay_provenance_conflict'")
    const ids=(await pool.query('SELECT inbox_id::text FROM event_inbox ORDER BY seq')).rows.map(r=>r.inbox_id)
    const manifest=await planReplayRecovery(pool,{daemonId:'replay-daemon',ownerId:owner,generation:'1'},ids)
    expect(manifest.entries.map(e=>e.inboxId)).toEqual(ids.slice(0,1))
    expect(manifest.excluded.map(e=>e.reason)).toEqual(['replay_provenance_conflict','replay_provenance_conflict','replay_payload_conflict'])
    expect((await applyReplayRecovery(pool,manifest,manifest.digest,true)).applied).toBe(1)
    const worker=createInboxWorker({repository,materializer:materializer(),outboxWriter:new RealtimeOutboxWriter(pool),workerId:'recovered-worker',shardCount:1,shardIndex:0})
    await worker.runOnce();await worker.runOnce()
    expect((await pool.query('SELECT status FROM event_inbox ORDER BY seq')).rows.map(r=>r.status)).toEqual([2,3,3,3])
    expect((await pool.query('SELECT payload,source_sequence,canonical_payload_hash,source_classification FROM events WHERE id=$1',[first.eventId])).rows[0]).toEqual(before)
    expect((await pool.query('SELECT payload FROM extension_source_outbox')).rows[0].payload).toEqual(original)
    const outbox=(await pool.query('SELECT event_id,payload FROM realtime_outbox')).rows
    expect(outbox).toHaveLength(1)
    expect(outbox[0].event_id).toBe(String(first.eventId))
    expect(outbox[0].payload.memory_source).toEqual(original.memory_source)
    expect((await applyReplayRecovery(pool,manifest,manifest.digest,true)).alreadyApplied).toBe(1)
  })
  test('pre-header replay repairs journal without replaying completed effects',async()=>{
    const first=await materializer(false).materialize(input(body()))
    const result=await materializer().materialize(input({...body(),seq:55,resync:true,memory_source:proof()}),()=>{throw Error('must not run')})
    expect(result.eventId).toBe(first.eventId)
    expect((await pool.query('SELECT source_header_version FROM events')).rows[0].source_header_version).toBe(1)
    expect((await pool.query('SELECT payload FROM extension_source_outbox')).rows[0].payload).toEqual(body())
  })
  test('observer metadata recovery matches server read-only normalization while retaining raw inbox',async()=>{
    await pool.query("UPDATE sessions SET agent_type='codex-desktop',source='observer',control_mode='legacy_read_only' WHERE session_id='replay-session'")
    const original={type:'session_meta',session_id:'replay-session',event_id:'meta-1',turn_id:'turn-1',effort:'high',seq:1,
      memory_source:{...proof(),event_id:'meta-1',source_role:'system',producer:'unknown'}}
    const m=materializer(),first=await m.materialize({...input(original),eventType:'session_meta'})
    const incoming={...original,seq:10,resync:true,memory_source:{...original.memory_source,producer:'codex'}}
    const repository=await enqueue([incoming,{...incoming,seq:11,effort:'low'}])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,last_error='replay_provenance_conflict'")
    const ids=(await pool.query('SELECT inbox_id::text FROM event_inbox ORDER BY seq')).rows.map(r=>r.inbox_id)
    const scope={daemonId:'replay-daemon',ownerId:owner,generation:'1'}
    const manifest=await planReplayRecovery(pool,scope,ids)
    expect(manifest.entries.map(e=>e.inboxId)).toEqual(ids.slice(0,1))
    expect(manifest.excluded.map(e=>e.reason)).toEqual(['replay_payload_conflict'])
    await pool.query("UPDATE sessions SET agent_type='codex',source='terminal',control_mode='managed' WHERE session_id='replay-session'")
    expect((await planReplayRecovery(pool,scope,[ids[0]])).entries).toHaveLength(0)
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,true)).rejects.toThrow('replay_payload_conflict')
    await pool.query("UPDATE sessions SET agent_type='codex-desktop',source='observer',control_mode='legacy_read_only' WHERE session_id='replay-session'")
    expect((await applyReplayRecovery(pool,manifest,manifest.digest,true)).applied).toBe(1)
    const worker=createInboxWorker({repository,materializer:m,outboxWriter:new RealtimeOutboxWriter(pool),workerId:'observer-recovery',shardCount:1,shardIndex:0})
    await worker.runOnce()
    expect((await pool.query('SELECT status,payload FROM event_inbox ORDER BY seq')).rows).toEqual([{status:2,payload:incoming},{status:3,payload:{...incoming,seq:11,effort:'low'}}])
    const canonical=(await pool.query('SELECT payload FROM events WHERE id=$1',[first.eventId])).rows[0].payload
    expect(canonical).toEqual({...original,control_mode:'legacy_read_only',capabilities:['history_sync']})
    expect((await pool.query('SELECT payload FROM realtime_outbox')).rows[0].payload.memory_source).toEqual(original.memory_source)
  })
  test.each(['body','proof','identity'])('rejects conflicting %s even when journal is disabled',async kind=>{
    const m=materializer(false);await m.materialize(input(body()))
    const changed={...body(),...(kind==='body'?{input:{file:'changed'}}:{memory_source:{...proof(),...(kind==='proof'?{skill_state:'non_skill',lineage_complete:true}:{event_id:'different'})}})}
    await expect(m.materialize(input(changed))).rejects.toThrow(/replay_(payload|provenance)_conflict/)
    expect((await pool.query('SELECT payload FROM events')).rows[0].payload).toEqual(body())
  })
  test('an identical published header is verified without rewriting the event row', async()=>{
    const original=body(),first=await materializer().materialize(input(original))
    const before=(await pool.query('SELECT xmin::text AS revision FROM events WHERE id=$1',[first.eventId])).rows[0]
    const client=await pool.connect()
    try {
      await client.query('BEGIN')
      await createPostgresExtensionJournalSink({sharedHeaders:true}).appendCanonicalEvent(client,{
        sourceEventId:first.eventId!,ownerUserId:owner,sessionId:'replay-session',
        eventType:'tool_call',occurredAt:null,payload:original,
      })
      await client.query('COMMIT')
    } finally {await client.query('ROLLBACK');client.release()}
    expect((await pool.query('SELECT xmin::text AS revision FROM events WHERE id=$1',[first.eventId])).rows[0]).toEqual(before)
  })
  test('existing pre-header journal sequence is retained', async()=>{
    const legacy = new EventMaterializer({pool,extensionJournalSink:createPostgresExtensionJournalSink()})
    await legacy.materialize(input(body()))
    const seq=(await pool.query('SELECT source_seq FROM extension_source_outbox')).rows[0].source_seq
    await materializer().materialize(input({...body(),seq:9,resync:true}))
    expect((await pool.query('SELECT source_sequence FROM events')).rows[0].source_sequence).toBe(seq)
  })
  test.each(['owner','deleted','alias','retired'])('rejects %s after an event was completed',async kind=>{
    await materializer().materialize(input(body()))
    if(kind==='owner') await pool.query("UPDATE sessions SET user_id=NULL WHERE session_id='replay-session'")
    if(kind==='deleted') await pool.query("INSERT INTO deleted_sessions(session_id) VALUES('replay-session')")
    if(kind==='retired') {
      await pool.query("UPDATE sessions SET user_id=NULL WHERE session_id='replay-session'")
      await pool.query("UPDATE sessions SET user_id=$1 WHERE session_id='replay-session'",[owner])
    }
    if(kind==='alias') await pool.query("INSERT INTO session_aliases(old_session_id,next_session_id,original_daemon_id,owner_user_id,request_daemon_id,blocked) VALUES('replay-session','missing','replay-daemon',$1,'replay-daemon',true)",[owner])
    await expect(materializer().materialize(input({...body(),seq:9}))).rejects.toThrow()
  })
  test.each([
    {existingHeaders:true, reader:'single'}, {existingHeaders:false, reader:'single'},
    {existingHeaders:true, reader:'query'}, {existingHeaders:false, reader:'query'},
    {existingHeaders:true, reader:'ingest'},
  ])('cold replay authenticates archived content on single-connection pools %j',async({existingHeaders,reader})=>{
    const ingest = reader === 'single' ? pool : new pg.Pool({ connectionString:url, max:1, connectionTimeoutMillis:2000 })
    // Relay constructs its Router before the query pool receives the archive config.
    const router = new Router({ query:pool, ingest, control:pool, worker:pool }, {
      extensionJournalSink:createPostgresExtensionJournalSink({sharedHeaders:true}),
    })
    onTestFinished(async () => {
      router.stop()
      if (ingest !== pool) await ingest.end()
    })
    const replayMaterializer = reader === 'single' ? materializer() : router['materializer']
    const replayEvent = (payload:Record<string,unknown>) => replayMaterializer.materialize(input(payload))
    const original=body();const first=await materializer(existingHeaders).materialize(input(original))
    await enableSessionColdBodies(pool)
    const storage=Object.assign(new MemoryArchiveStorage(),{namespace:'replay-isolated'})
    const limits={maxRawBytes:1048576,maxCompressedBytes:1048576,maxRecords:32}
    installPostgresHistoryBodyReader(reader === 'ingest' ? ingest : pool,storage,limits)
    const manifestId=randomUUID(),epoch=(await pool.query("SELECT activity_epoch::text AS epoch FROM sessions WHERE session_id='replay-session'")).rows[0].epoch
    const encoded=await encodeArchiveChunk({userId:owner,sessionId:'replay-session',activityEpoch:epoch,manifestId,ordinal:0},[{id:String(first.eventId),eventType:'tool_call',payload:original}],limits)
    const key=archiveObjectKey(manifestId,0),m=encoded.manifest;await storage.put(key,encoded.bytes)
    await pool.query("INSERT INTO session_archive_manifests(manifest_id,user_id,session_id,activity_epoch,schema_version,codec,state,event_high_water,published_at,storage_namespace) VALUES($1,$2,'replay-session',$3,1,'gzip','published',$4,NOW(),$5)",[manifestId,owner,epoch,first.eventId,storage.namespace])
    await pool.query('INSERT INTO session_archive_chunks(manifest_id,ordinal,object_key,first_event_id,last_event_id,event_count,raw_bytes,compressed_bytes,raw_sha256,compressed_sha256) VALUES($1,0,$2,$3,$3,1,$4,$5,$6,$7)',[manifestId,key,String(first.eventId),m.rawBytes,m.compressedBytes,m.rawSha256,m.compressedSha256])
    await pool.query("UPDATE events SET body_storage='cold',payload=NULL,body_manifest_id=$1,body_chunk_ordinal=0,body_owner_user_id=$2,body_session_id='replay-session',body_activity_epoch=$3",[manifestId,owner,epoch])
    if (!existingHeaders) {
      await storage.put(key,Buffer.from('corrupt before header creation'))
      await expect(replayEvent({...original,seq:98,resync:true})).rejects.toThrow()
      expect((await pool.query('SELECT source_header_version FROM events')).rows[0].source_header_version).toBeNull()
      await storage.put(key,encoded.bytes)
    }
    const replay=await replayEvent({...original,seq:99,resync:true})
    expect(replay.deliveries[0].payload.input).toEqual(original.input)
    expect((await pool.query('SELECT payload,source_header_version FROM events')).rows[0]).toEqual({payload:null,source_header_version:1})
    expect(replay.eventId).toBe(first.eventId)
    expect(replay.inserted).toBe(false)
    await expect(replayEvent({...original,seq:100,input:{file:'different'}})).rejects.toThrow('replay_payload_conflict')
    await storage.put(key,Buffer.from('corrupt'))
    await expect(replayEvent({...original,seq:100})).rejects.toThrow()
    await storage.delete(key)
    await expect(replayEvent({...original,seq:101})).rejects.toThrow()
    expect((await pool.query('SELECT body_storage,payload FROM events')).rows).toEqual([{body_storage:'cold',payload:null}])
  })
  async function enqueue(payloads:Record<string,unknown>[]) {
    const repository=new InboxRepository(pool)
    await repository.persistBatch(payloads.map((payload,i)=>({userId:owner,daemonId:'replay-daemon',registrationId:'fixture',daemonGeneration:1,seq:i+10,dedupKey:'receipt:'+i,sessionId:String(payload.session_id),eventType:String(payload.type),priority:'replay' as const,payload,materializationContext:{},receivedAt:new Date()})))
    return repository
  }
  test('batch replay and completed outbox recovery unblock a second session in the same stream',async()=>{
    const first=await materializer().materialize(input(body())) // simulate commit before outbox
    await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status,cwd) VALUES('second-session','replay-daemon',$1,'codex','idle','/synthetic')",[owner])
    const repository=await enqueue([{...body(),seq:10,resync:true},{...body(),seq:11,resync:true},
      {type:'agent_text',session_id:'second-session',event_id:'new-body',seq:12,text:'new synthetic body'}])
    const m=materializer(),batch=m.materializeReplayBatch.bind(m);let batches=0
    m.materializeReplayBatch=async(...args)=>{batches++;return batch(...args)}
    const worker=createInboxWorker({repository,materializer:m,outboxWriter:new RealtimeOutboxWriter(pool),workerId:'isolated-worker',shardCount:1,shardIndex:0})
    await worker.runOnce()
    expect(batches).toBeGreaterThan(0)
    expect((await pool.query('SELECT status FROM event_inbox')).rows.map(r=>r.status)).toEqual([2,2,2])
    const outbox=(await pool.query('SELECT event_id,delivery_key,payload FROM realtime_outbox ORDER BY outbox_id')).rows
    expect(outbox).toHaveLength(3)
    expect(outbox[0].event_id).toBe(String(first.eventId));expect(outbox[1].delivery_key).toBe(outbox[0].delivery_key)
    expect(outbox[0].payload.resync).toBe(true);expect(outbox[1].payload.seq).toBe(11)
    expect((await pool.query("SELECT payload->>'text' AS text FROM events WHERE session_id='second-session'")).rows[0].text).toBe('new synthetic body')
    await worker.runOnce();expect((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count).toBe('3')
  })

  test('recovery freezes eligible IDs, excludes unrelated deaths, and resumes without resetting completed rows',async()=>{
    await materializer(false).materialize(input(body()))
    await enqueue([{...body(),seq:10,resync:true},{...body(),seq:11,input:{file:'conflict'}},{...body(),seq:12}])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,last_error=CASE WHEN seq=12 THEN 'unknown_daemon_session' ELSE 'materialization_failed' END")
    const ids=(await pool.query('SELECT inbox_id::text FROM event_inbox ORDER BY seq')).rows.map(r=>r.inbox_id)
    const manifest=await planReplayRecovery(pool,{daemonId:'replay-daemon',ownerId:owner,generation:'1'},ids)
    expect(manifest.entries.map((e:any)=>e.inboxId)).toEqual([ids[0]])
    expect(manifest.excluded.map((e:any)=>e.inboxId)).toEqual(ids.slice(1))
    expect(JSON.stringify(manifest)).not.toContain('synthetic')
    await pool.query(REPLAY_RECOVERY_AUDIT_SQL)
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,false)).rejects.toThrow('workers_must_be_paused')
    await expect(applyReplayRecovery(pool,manifest,'0'.repeat(64),true)).rejects.toThrow('manifest_digest_mismatch')
    await pool.query('UPDATE event_inbox SET attempts=13 WHERE inbox_id=$1',[ids[0]])
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,true)).rejects.toThrow('candidate_changed')
    expect((await pool.query('SELECT count(*) FROM relay_replay_recovery_audit')).rows[0].count).toBe('0')
    await pool.query('UPDATE event_inbox SET attempts=12 WHERE inbox_id=$1',[ids[0]])
    expect((await applyReplayRecovery(pool,manifest,manifest.digest,true)).applied).toBe(1)
    await pool.query('UPDATE event_inbox SET status=2 WHERE inbox_id=$1',[ids[0]])
    expect((await applyReplayRecovery(pool,manifest,manifest.digest,true)).alreadyApplied).toBe(1)
    expect((await pool.query('SELECT status FROM event_inbox ORDER BY seq')).rows.map(r=>r.status)).toEqual([2,3,3])
  })

  test('recovery rolls back the entire fixed batch on a changed follower and rejects active consumers',async()=>{
    await materializer(false).materialize(input(body()))
    await enqueue([{...body(),seq:10,resync:true},{...body(),seq:11,resync:true}])
    await pool.query("UPDATE event_inbox SET status=3,attempts=12,last_error='materialization_failed'")
    const ids=(await pool.query('SELECT inbox_id::text FROM event_inbox ORDER BY seq')).rows.map(r=>r.inbox_id)
    const manifest=await planReplayRecovery(pool,{daemonId:'replay-daemon',ownerId:owner,generation:'1'},ids)
    await pool.query('UPDATE event_inbox SET attempts=13 WHERE inbox_id=$1',[ids[1]])
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,true)).rejects.toThrow('candidate_changed')
    expect((await pool.query('SELECT status FROM event_inbox ORDER BY seq')).rows.map(r=>r.status)).toEqual([3,3])
    expect((await pool.query('SELECT count(*) FROM relay_replay_recovery_audit')).rows[0].count).toBe('0')
    await pool.query('UPDATE event_inbox SET status=1 WHERE inbox_id=$1',[ids[1]])
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,true)).rejects.toThrow('active_claims_present')
    await pool.query('UPDATE event_inbox SET status=3,attempts=12 WHERE inbox_id=$1',[ids[1]])
    await pool.query("INSERT INTO deleted_sessions(session_id) VALUES('replay-session')")
    await expect(applyReplayRecovery(pool,manifest,manifest.digest,true)).rejects.toThrow()
    expect((await pool.query('SELECT status FROM event_inbox ORDER BY seq')).rows.map(r=>r.status)).toEqual([3,3])
  })
  test('a registered Desktop observer can repeat a legacy completed turn with diagnostic-only unknown provenance',async()=>{
    await pool.query("UPDATE sessions SET agent_type='codex-desktop',source='observer',control_mode='legacy_read_only' WHERE session_id='replay-session'")
    const original = {type:'turn_status',session_id:'replay-session',event_id:'event-1',turn_id:'turn-1',
      seq:1,turn_status:'completed',memory_source:{...proof(),source_role:'system'}}
    const incoming = {...original,seq:10,memory_source:{...original.memory_source,
      source_path:'readonly_observation',source_gap_reason:'native_metadata_unavailable'}}
    const m = materializer()
    const first = await m.materialize({...input(original),eventType:original.type})
    const before = await pool.query('SELECT payload,canonical_payload_hash,source_classification,effect_status,effect_step FROM events')
    const repository = await enqueue([incoming,{...incoming,seq:11,memory_source:{...incoming.memory_source,sequence:'2'}}])
    const worker = createInboxWorker({repository,materializer:m,outboxWriter:new RealtimeOutboxWriter(pool),
      workerId:'desktop-replay',shardCount:1,shardIndex:0})
    await worker.runOnce()
    await worker.runOnce()
    expect((await pool.query('SELECT status,last_error,materialized_event_id::int AS id FROM event_inbox ORDER BY seq')).rows).toEqual([
      {status:2,last_error:null,id:first.eventId}, {status:3,last_error:'replay_provenance_conflict',id:null},
    ])
    expect((await pool.query('SELECT payload,canonical_payload_hash,source_classification,effect_status,effect_step FROM events')).rows).toEqual(before.rows)
    expect(before.rows[0].payload).toEqual(original)
  })
  test('known provenance remains unchanged on old-producer replay and rejects altered proof',async()=>{
    const canonical={...body(),memory_source:{...proof(),skill_state:'non_skill',lineage_complete:true}}
    const m=materializer();await m.materialize(input(canonical))
    const result=await m.materialize(input({...body(),seq:2,resync:true}))
    expect(result.deliveries[0].payload.memory_source).toEqual(canonical.memory_source)
    await expect(m.materialize(input({...canonical,seq:3,memory_source:{...canonical.memory_source,sequence:'2'}}))).rejects.toThrow('replay_provenance_conflict')
  })
  test('batch collisions with changed body roll back and fail closed in ordinary handling',async()=>{
    const repository=await enqueue([{...body(),seq:10,resync:true},{...body(),seq:11,resync:true,input:{file:'conflict'}}])
    const worker=createInboxWorker({repository,materializer:materializer(),outboxWriter:new RealtimeOutboxWriter(pool),workerId:'collision-worker',shardCount:1,shardIndex:0})
    await worker.runOnce()
    expect((await pool.query('SELECT status,last_error FROM event_inbox ORDER BY seq')).rows).toEqual([{status:2,last_error:null},{status:3,last_error:'replay_payload_conflict'}])
    expect((await pool.query('SELECT count(*) FROM realtime_outbox')).rows[0].count).toBe('1')
    expect((await pool.query('SELECT payload FROM events')).rows[0].payload.input).toEqual({file:'synthetic'})
  })

  test('merged statistics keeps replay suppression after selecting canonical content',async()=>{
    const previous=process.env.PLATFORM_STATS_ENABLED
    try {
      process.env.PLATFORM_STATS_ENABLED='false'
      const payload={type:'agent_text',session_id:'replay-session',event_id:'old-activity',text:'synthetic historical output',seq:1}
      const m=materializer()
      const original={...input(payload),eventType:'agent_text',receivedAt:new Date('2026-11-01T00:00:00Z')}
      await m.materialize(original)
      await ensurePlatformStatisticsSchema(pool,{PLATFORM_STATS_ENABLED:'true'},{migrate:true})
      await pool.query('TRUNCATE platform_statistics_facts')
      process.env.PLATFORM_STATS_ENABLED='true'
      await m.materialize({...original,receivedAt:new Date(),payload:{...payload,seq:99,resync:true}})
      expect((await pool.query('SELECT count(*) FROM platform_statistics_facts')).rows[0].count).toBe('0')
      await m.materialize({...original,receivedAt:new Date(),payload:{...payload,event_id:'fresh-activity',seq:100}})
      expect(Number((await pool.query('SELECT count(*) FROM platform_statistics_facts')).rows[0].count)).toBeGreaterThan(0)
    } finally {
      if(previous===undefined)delete process.env.PLATFORM_STATS_ENABLED
      else process.env.PLATFORM_STATS_ENABLED=previous
    }
  })

})

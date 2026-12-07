import type pg from 'pg'
import { beforeAll, afterAll, describe, expect, test } from 'vitest'
import { lockPurgeIngress } from '../ingress/deleted-sessions.js'
import { InboxRepository } from '../ingress/inbox-repository.js'
import type { IngressEnvelope } from '../ingress/types.js'
import { randomUUID } from 'node:crypto'
import type WebSocket from 'ws'
import { Router } from '../router.js'
import { getTokenSessionAnalytics, parseTokenSessionQuery } from '../token-usage/session-analytics.js'
import { deleteSession, initDB, getSessionRuntimePolicy, isSessionOwnedByUser, listSessionsPageByDaemon, listSessionsWithChildren, listSubagentsByParent } from '../db.js'
import { acceptOwnedSessionDeletion } from '../session-lifecycle/manual-purge.js'
import { runAcceptedPurge } from '../session-lifecycle/purge-slices.js'
import { postgresShareStore } from '../session-share/store.js'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'

const suite = process.env.RUN_SESSION_LIFECYCLE_POSTGRES === '1' ? describe : describe.skip
suite('manual deletion visibility before physical cleanup', () => {
  let pool: pg.Pool
  beforeAll(async () => { pool = await lifecycleTestPool(); await initDB(pool) }, 30_000)
  afterAll(async () => { await pool?.end() })
  test.each(['relay', 'trigger'])('%s deletion only rewrites archive records with a different subject', async (path) => {
    const sid = randomUUID()
    const owner = (await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id", [sid+'@test.invalid'])).rows[0].id
    await pool.query("INSERT INTO sessions(session_id,user_id,status) VALUES($1,$2,'idle')", [sid, owner])
    const inserted = await pool.query(`INSERT INTO session_archive_object_deletions
      (storage_namespace, object_key, user_id, session_id, deletion_subject_session_id, state)
      VALUES ($1::text,'correct',$2,$1,$1,'deleted'), ($1,'missing',$2,$1,NULL,'pending'),
             ($1,'old',$2,$1,'old-subject','pending')
      RETURNING xmin::text AS version`, [sid, owner])

    if (path === 'relay') await deleteSession(pool, sid)
    else await pool.query('DELETE FROM sessions WHERE session_id=$1', [sid])

    const records = await pool.query(`SELECT object_key, deletion_subject_session_id, xmin::text AS version
      FROM session_archive_object_deletions WHERE storage_namespace=$1 ORDER BY object_key`, [sid])
    expect(records.rows.map(row => row.deletion_subject_session_id)).toEqual([sid, sid, sid])
    // An equal-value UPDATE would also create a new PostgreSQL row version.
    expect(records.rows[0].version).toBe(inserted.rows[0].version)
    expect((await pool.query('SELECT 1 FROM session_lifecycle_deletions WHERE session_id=$1', [sid])).rowCount).toBe(1)
  })
  test('an admission racing a committed tombstone preserves the ACK gap without storing its payload', async () => {
    const id=randomUUID(), live=randomUUID()
    const db=await pool.connect()
    const inbox=new InboxRepository(pool)
    const event:IngressEnvelope={sessionId:id,seq:2,dedupKey:id,userId:null,daemonId:id,daemonGeneration:1,
      registrationId:'fixture',eventType:'agent_text',priority:'live',payload:{text:'late body'},materializationContext:{},receivedAt:new Date()}
    try {
      await db.query('BEGIN')
      await lockPurgeIngress(db,[id])
      await db.query('INSERT INTO deleted_sessions(session_id) VALUES($1)',[id])
      const pending=inbox.persistBatch([event])
      await expect.poll(async()=>Number((await pool.query(`SELECT count(*) FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock_shared(key)%'`)).rows[0].count)).toBeGreaterThan(0)
      await db.query('COMMIT')
      await pending
      await inbox.persistBatch([event]) // the out-of-order receipt can be replayed
      const ack=await inbox.persistBatch([{...event,sessionId:live,seq:1,dedupKey:live}])
      expect([...ack.values()].map(row=>row.ackSeq)).toEqual([2])
      expect((await pool.query('SELECT 1 FROM event_inbox WHERE session_id=$1',[id])).rowCount).toBe(0)
      expect((await pool.query('SELECT inbox_id FROM event_inbox_receipt WHERE daemon_id=$1 AND seq=2',[id])).rows).toEqual([{inbox_id:null}])
    } finally {
      await db.query('ROLLBACK')
      db.release()
    }
  })
  test('retries the owner WebSocket request before and after physical cleanup', async () => {
    const sid = randomUUID()
    const owner = (await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id",[sid+'@test.invalid'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)',[sid,owner])
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id,status) VALUES($1,$2,$1,'idle')",[sid,owner])
    const router = new Router(pool)
    async function request(userId:number|null, sessionId:string) {
      const replies: unknown[] = []
      const socket = {readyState:1,send:(value:string)=>replies.push(JSON.parse(value))} as unknown as WebSocket
      router.registerClient(socket,userId)
      try {
        await router.handleClientMessage(socket,{type:'session_delete',session_id:sessionId})
        return replies
      } finally { router.unregisterClient(socket) }
    }
    expect(await request(null,sid)).toMatchObject([{type:'error',error:'forbidden'}])
    expect(await request(owner+1,sid)).toMatchObject([{type:'error'}])
    const accepted = [{type:'session_deleted',session_id:sid}]
    expect(await request(owner,sid)).toEqual(accepted)
    expect(await request(owner,sid)).toEqual(accepted)
    expect(await request(owner+1,sid)).toMatchObject([{type:'error'}])
    expect((await pool.query('SELECT 1 FROM session_lifecycle_jobs WHERE session_id=$1',[sid])).rowCount).toBe(1)

    const finished = randomUUID()
    await pool.query('INSERT INTO session_lifecycle_deletions(session_id,user_id) VALUES($1,$2)',[finished,owner])
    expect(await request(owner,finished)).toEqual([{type:'session_deleted',session_id:finished}])
    expect(await request(owner+1,finished)).toMatchObject([{type:'error'}])
  })

  test('filters a retired child from parent lists and token details while preserving a link-only sibling', async () => {
    const parent = randomUUID(), child = randomUUID(), sibling = randomUUID()
    const owner = (await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id",[parent+'@test.invalid'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)',[parent,owner])
    await pool.query(`INSERT INTO sessions(session_id,user_id,daemon_id,status,is_subagent,parent_session_id)
      VALUES($1,$3,$1,'idle',false,NULL),($2,$3,$1,'idle',true,$1)`,[parent,child,owner])
    await pool.query(`INSERT INTO subagents(parent_session_id,agent_id,title,token_in)
      VALUES($1,$2,'retired child',91),($1,$3,'live child',7)`,[parent,child,sibling])
    expect(await listSubagentsByParent(pool,parent)).toHaveLength(2)
    expect(await acceptOwnedSessionDeletion(pool,owner,child,{})).toBe(true)
    expect((await pool.query('SELECT 1 FROM subagents WHERE parent_session_id=$1 AND agent_id=$2',[parent,child])).rowCount).toBe(1)
    expect(await listSubagentsByParent(pool,parent)).toMatchObject([{agentId:sibling}])
    expect(await listSessionsWithChildren(pool,owner)).toMatchObject([{session_id:parent,children:[{agentId:sibling}],totalTokens:7}])
    expect((await listSessionsPageByDaemon(pool,{daemonId:parent,userId:owner,limit:10})).sessions).toMatchObject(
      [{session_id:parent,children:[{agentId:sibling}],totalTokens:7}])
    const tokens = await getTokenSessionAnalytics(pool,owner,parseTokenSessionQuery({}),true)
    expect(tokens.sessions).toMatchObject([{session_id:parent,children:[{agentId:sibling}],total_tokens:7}])
  })
  test('authorizes only the owner, hides the session and share, and accepts a retried request once', async () => {
    const sid = randomUUID()
    const owner = (await pool.query(
      'INSERT INTO users(email,password_hash) VALUES($1,$2) RETURNING id', [sid+'@test.invalid', 'fixture'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)', [sid,owner])
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id,status,title) VALUES($1,$2,$1,'idle','purge fixture')",[sid,owner])
    const shares = postgresShareStore(pool)
    const link = await shares.create(owner, sid, randomUUID())
    expect(await acceptOwnedSessionDeletion(pool,owner+1,sid,{})).toBe(false)
    expect(await isSessionOwnedByUser(pool,owner,sid)).toBe(true)

    expect(await acceptOwnedSessionDeletion(pool,owner,sid,{})).toBe(true)
    expect(await acceptOwnedSessionDeletion(pool,owner,sid,{})).toBe(true)
    expect(await isSessionOwnedByUser(pool,owner,sid)).toBe(false)
    expect(await getSessionRuntimePolicy(pool,sid,owner)).toBeNull()
    expect(await listSessionsWithChildren(pool,owner)).toEqual([])
    expect(await shares.get(owner,link.id)).toBeNull()
    expect((await pool.query('SELECT content_state FROM sessions WHERE session_id=$1',[sid])).rows[0]?.content_state).toBe('deleting')
    expect((await pool.query('SELECT count(*)::int n FROM session_lifecycle_jobs WHERE session_id=$1',[sid])).rows[0].n).toBe(1)
    expect((await pool.query('SELECT count(*)::int n FROM session_lifecycle_deletions WHERE session_id=$1',[sid])).rows[0].n).toBe(0)
  })
  test('status reconciliation and a daemon detach preserve the accepted generation and its usage scope', async () => {
    const sid=randomUUID(), foreign=randomUUID(), token=randomUUID()
    const owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[sid+'@test.invalid'])).rows[0].id
    const other=(await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",[foreign+'@test.invalid'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2),($3,$4)',[sid,owner,foreign,other])
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id,status,tok_input) VALUES($1,$2,$1,'running',32)",[sid,owner])
    await acceptOwnedSessionDeletion(pool,owner,sid,{})
    await expect(pool.query('UPDATE sessions SET daemon_id=$2 WHERE session_id=$1',[sid,foreign])).rejects.toMatchObject({code:'55000'})
    await pool.query("UPDATE sessions SET daemon_id=NULL, status='completed', activity_epoch=activity_epoch+1 WHERE session_id=$1",[sid])
    const job=(await pool.query(`UPDATE session_lifecycle_jobs SET state='running',attempt=attempt+1,
      lease_owner='test-worker',lease_token=$2,lease_until=clock_timestamp()+interval '2 minutes'
      WHERE session_id=$1 RETURNING operation_id,activity_epoch,attempt,policy_version`,[sid,token])).rows[0]
    await runAcceptedPurge(pool,{sessionId:sid,operationId:job.operation_id,userId:owner,activityEpoch:String(job.activity_epoch),
      leaseOwner:'test-worker',leaseToken:token,attempt:job.attempt,policyVersion:job.policy_version,state:'running',action:'purge'})
    expect((await pool.query('SELECT stage FROM session_lifecycle_purge_progress WHERE operation_id=$1',[job.operation_id])).rows[0]?.stage).toBe('outbox')
    expect((await pool.query('SELECT daemon_id,tok_input::int FROM session_usage_retention_totals WHERE session_id=$1',[sid])).rows)
      .toEqual([{daemon_id:sid,tok_input:32}])
  })
})

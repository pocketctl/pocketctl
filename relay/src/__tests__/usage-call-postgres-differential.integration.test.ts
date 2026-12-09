import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { initDB, renameOwnedDaemonSession } from '../db.js'
import type { MaterializationInput } from '../materialization/types.js'
import { revokeOrDeferSessionUsage } from '../session-lifecycle/usage-retention.js'
import { getPersonalCalls } from '../usage-analytics/call-service.js'
import { projectUsageCall } from '../usage-analytics/call-projector.js'
import { consolidatePersonalUsage } from '../usage-analytics/machine-consolidation.js'
import { assertUsageCallWriterSchema } from '../usage-analytics/schema.js'
import { rangeWindow } from '../usage-analytics/range.js'
import { resolvePersonalUsageScope } from '../usage-analytics/scope.js'
import { projectLegacyUsageCall } from './fixtures/legacy-call-projector.js'

const suite = process.env.RUN_POSTGRES_INTEGRATION === '1' ? describe : describe.skip
const receivedAt = new Date('2026-12-08T08:00:00Z')
type Db = Pick<pg.Pool, 'query'>
interface Owner { userId: number; daemonId: string; sessionId: string }

suite('call projector prefix parity in PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
  const users: number[] = []
  beforeAll(async () => {
    if (!/^\/(call_projector_test|personal_usage_test)$/.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw Error('isolated_database_required')
    process.env.PERSONAL_USAGE_WRITE = 'true'
    await initDB(pool)
  }, 120_000)
  afterAll(async () => {
    for (const table of ['events','sessions','daemons']) await pool.query(`DELETE FROM ${table} WHERE user_id=ANY($1)`,[users])
    await pool.query('DELETE FROM users WHERE id=ANY($1)',[users])
    await pool.end()
  })
  async function fixture(): Promise<Owner> {
    const { id } = (await pool.query("INSERT INTO users(email,password_hash) VALUES('call-diff-'||clock_timestamp()||'@example.test','x') RETURNING id")).rows[0]
    users.push(id)
    const daemonId = 'diff-d-'+id, sessionId = 'diff-s-'+id
    await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'diff')",[daemonId,id])
    await pool.query('INSERT INTO sessions(session_id,user_id,daemon_id) VALUES($1,$2,$3)',[sessionId,id,daemonId])
    return {userId:id,daemonId,sessionId}
  }
  function event(owner:Owner, id:string|undefined, parent:string|undefined, type='tool_result', meta:Record<string,unknown>={}): MaterializationInput {
    return {...owner,inboxId:1,receivedAt,eventType:type,context:{agentType:'codex'},
      payload:{event_id:id,previous_event_id:parent,call_meta:{version:1,invocation_id:'same-invocation',outcome:'unknown',revision:0,
        tool_kind:'builtin',tool_name:'run',occurred_at:'2026-12-08T00:00:01Z',...meta}}}
  }
  async function snapshot(db:Db, owner:Owner) {
    const rows = async (sql:string) => (await db.query(sql,[owner.userId])).rows
    const scope = await resolvePersonalUsageScope(db,owner.userId,'all',rangeWindow('all',receivedAt))
    return {
      facts:await rows('SELECT * FROM usage_call_facts WHERE owner_user_id=$1 ORDER BY daemon_id,runtime,source_session,invocation_id'),
      edges:await rows("SELECT to_jsonb(m)-ARRAY['verified_descendant','ancestry_epoch','ancestry_depth','ancestry_boundary','ancestry_jump','ancestry_jump_depth'] AS edge FROM usage_call_event_metadata m WHERE owner_user_id=$1 ORDER BY daemon_id,runtime,source_session,invocation_id,event_identity"),
      skills:await rows('SELECT * FROM usage_skill_facts WHERE owner_user_id=$1 ORDER BY daemon_id,runtime,source_session,skill_invocation_id'),
      events:await rows('SELECT id,session_id,event_type,payload FROM events WHERE user_id=$1 ORDER BY id'),
      revisions:await rows('SELECT * FROM usage_owner_revisions WHERE owner_user_id=$1'),
      // Sequence gaps after a rolled-back oracle projection are expected.
      changes:await rows('SELECT daemon_id,from_at,to_exclusive FROM usage_scope_changes WHERE owner_user_id=$1 ORDER BY revision'),
      calls:await getPersonalCalls(db,scope,'all',receivedAt,{}),
      skillRanking:(await getPersonalCalls(db,scope,'all',receivedAt,{category:'skills'})).ranking,
    }
  }
  async function prefix(owner:Owner,input:MaterializationInput) {
    const client=await pool.connect()
    try {
      await client.query('BEGIN')
      const { id }=(await client.query('INSERT INTO events(session_id,user_id,event_type,payload) VALUES($1,$2,$3,$4) RETURNING id',
        [input.sessionId,owner.userId,input.eventType,input.payload])).rows[0]
      await client.query('SAVEPOINT oracle')
      await projectLegacyUsageCall(client,input,Number(id))
      const expected=await snapshot(client,owner)
      await client.query('ROLLBACK TO oracle')
      await projectUsageCall(client,input,Number(id))
      expect(await snapshot(client,owner)).toEqual(expected)
      await client.query('COMMIT')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }
  it('matches every committed prefix for both phases, duplicate edges, gaps, cycles, scope, aliases and revocation',async()=>{
    const f=await fixture(), other=await fixture()
    // An old registration may contain an empty runtime. Keep the full key.
    const otherDaemon={...f,daemonId:f.daemonId+'-other',sessionId:f.sessionId+'-other'}
    await pool.query('INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,$1)',[otherDaemon.daemonId,f.userId])
    await pool.query('INSERT INTO sessions(session_id,user_id,daemon_id) VALUES($1,$2,$3)',[otherDaemon.sessionId,f.userId,otherDaemon.daemonId])
    const skill={evidence_kind:'native_skill_execution',skill_key:'k',skill_name:'Skill',occurred_at:'2026-12-07T23:59:59Z'}
    const series=[
      event(f,'c','b','tool_result',{outcome:'success'}),event(f,'a',undefined,'tool_call',skill),
      event(f,'b','a','tool_result',{outcome:'failure'}),event(f,'c','conflicting-parent','tool_result',{revision:99}),
      event(f,'d','c','tool_result',{outcome:'failure'}),event(f,'a','d','tool_call',{...skill,tool_name:'changed'}),
      event(f,'side','a','tool_result',{outcome:'success',revision:1}),event(f,'tail','side','tool_result',{revision:2,occurred_at:'bad'}),
      event(f,undefined,undefined,'tool_result',{revision:22,outcome:'success'}),event(f,'fresh','tail','tool_result',{revision:23}),
      event(f,'','a','tool_call'),event(f,'empty-parent','','tool_call'),event(f,'new-start','a','tool_call',{tool_kind:'mcp',mcp_server:'s'}),
      event(f,'v','w','tool_result',{invocation_id:'cycle',outcome:'success'}),event(f,'w','v','tool_result',{invocation_id:'cycle',outcome:'failure',revision:3}),
      event(f,'v','v','tool_result',{invocation_id:'cycle',outcome:'failure'}),
      event(f,'self','self','tool_result',{invocation_id:'loop'}),event(f,'child','self','tool_result',{invocation_id:'loop'}),
      event(f,'s0','s3','tool_result',{invocation_id:'long-loop'}),event(f,'s1','s0','tool_result',{invocation_id:'long-loop'}),
      event(f,'s2','s1','tool_result',{invocation_id:'long-loop'}),event(f,'s3','s2','tool_result',{invocation_id:'long-loop'}),
      {...event(f,'c','b'),context:{agentType:''}},event(other,'c','other-parent'),event(otherDaemon,'c','other-parent'),
    ]
    for (const input of series) await prefix(input.userId===other.userId?other:f,input)
    const newSession=f.sessionId+'-renamed'
    await renameOwnedDaemonSession(pool,{oldSessionId:f.sessionId,newSessionId:newSession,userId:f.userId,daemonId:f.daemonId})
    await prefix(f,event({...f,sessionId:newSession},'renamed','fresh','tool_result',{revision:100}))
    const client=await pool.connect()
    try {
      await client.query('BEGIN')
      await revokeOrDeferSessionUsage(client,newSession,[f.sessionId],f.userId,true)
      await client.query('COMMIT')
    } finally { client.release() }
    await prefix(f,event({...f,sessionId:newSession},'revoked','renamed','tool_result',{revision:101}))
    const after=await snapshot(pool,f)
    expect(after.facts.find(row=>row.source_session===f.sessionId)?.attribution_revoked).toBe(true)
    expect(after.skills[0].attribution_revoked).toBe(true)
  },120_000)
  it('rebuilds old unlabelled paths, then matches every old/new prefix in a graph with late cycles',async()=>{
    const f=await fixture(), client=await pool.connect()
    const ids=Array.from({length:70},(_,i)=>'node-'+i)
    try{
      await client.query('BEGIN')
      for(const [i,id] of ids.entries()){
        await projectLegacyUsageCall(client,event(f,id,i===0?'gap':ids[i-1]),i+1)
      }
      await client.query('UPDATE usage_call_event_metadata SET ancestry_depth=NULL,ancestry_boundary=NULL,ancestry_jump=NULL,ancestry_jump_depth=NULL WHERE owner_user_id=$1',[f.userId])
      await client.query('COMMIT')
      await prefix(f,event(f,ids[0],undefined,'tool_result',{revision:500}))
      const {n}=(await client.query('SELECT COUNT(*)::int AS n FROM usage_call_event_metadata WHERE owner_user_id=$1 AND ancestry_depth IS NULL',[f.userId])).rows[0]
      expect(n).toBe(ids.length-32)
      await prefix(f,event(f,'gap',ids[65],'tool_result',{revision:500}))
      // Alternate phase, regress, fork, and retry original IDs with conflicting edges.
      for(let i=0;i<40;i++){
        const id=i%3===0?'new-'+i:ids[(i*19)%ids.length]
        await prefix(f,event(f,id,ids[(i*37)%ids.length],i%4===0?'tool_call':'tool_result',
          {revision:i%7,outcome:i%2===0?'success':'failure'}))
      }
    }finally{await client.query('ROLLBACK');client.release()}
  },120_000)
  it('rejects an interrupted concurrent index build and recovers after explicit index preparation',async()=>{
    const holder=await pool.connect(), builder=await pool.connect()
    const name='public.usage_call_event_children_lookup'
    const definition=(await pool.query('SELECT pg_get_indexdef($1::regclass) AS sql',[name])).rows[0].sql
    try{
      await pool.query('DROP INDEX '+name)
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await holder.query('SELECT COUNT(*) FROM usage_call_event_metadata')
      await builder.query("SET statement_timeout='1000ms'")
      await expect(builder.query(definition.replace('CREATE INDEX ','CREATE INDEX CONCURRENTLY '))).rejects.toMatchObject({code:'57014'})
      await holder.query('ROLLBACK')
      expect((await pool.query('SELECT indisvalid FROM pg_index WHERE indexrelid=$1::regclass',[name])).rows[0].indisvalid).toBe(false)
      await expect(assertUsageCallWriterSchema(pool)).rejects.toThrow('usage_call_writer_migrator_required')
      await expect(initDB(pool)).rejects.toThrow('usage_call_children_index_not_ready')
    }finally{
      await holder.query('ROLLBACK')
      await builder.query('RESET statement_timeout')
      await builder.query('DROP INDEX CONCURRENTLY IF EXISTS '+name)
      await builder.query(definition.replace('CREATE INDEX ','CREATE INDEX CONCURRENTLY '))
      holder.release();builder.release()
    }
    await assertUsageCallWriterSchema(pool)
  },30_000)
  it('rechecks old or invalidated evidence after edge removal, correction and daemon consolidation',async()=>{
    const f=await fixture(), client=await pool.connect()
    try{
      await client.query('BEGIN')
      // Seed a pre-upgrade call by its original entry point. No edge has a witness.
      for(const [id,parent] of [['a',undefined],['b','a'],['c','b'],['d','c']])
        await projectLegacyUsageCall(client,event(f,id,parent),7)
      await client.query('COMMIT')
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:100}))
      const witnesses=async()=> (await client.query('SELECT event_identity,verified_descendant FROM usage_call_event_metadata m JOIN usage_call_graph_epochs g USING(owner_user_id,daemon_id,runtime,source_session,invocation_id) WHERE m.owner_user_id=$1 AND m.ancestry_epoch=g.epoch AND verified_descendant IS NOT NULL',[f.userId])).rows
      expect(await witnesses()).toEqual([{event_identity:'a',verified_descendant:'d'}])
      await client.query("UPDATE usage_call_event_metadata SET previous_identity='separate' WHERE owner_user_id=$1 AND event_identity='c'",[f.userId])
      expect(await witnesses()).toEqual([])
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:101}))
      await prefix(f,event(f,'b','a','tool_result',{revision:102}))
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:103}))
      expect(await witnesses()).toEqual([{event_identity:'a',verified_descendant:'b'}])
      await client.query("DELETE FROM usage_call_event_metadata WHERE owner_user_id=$1 AND event_identity='b'",[f.userId])
      expect(await witnesses()).toEqual([])
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:104}))
      await prefix(f,event(f,'b','a','tool_result',{revision:105}))
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:106}))
      expect(await witnesses()).toHaveLength(1)
      const target=f.daemonId+'-merged'
      await client.query('BEGIN')
      await consolidatePersonalUsage(client,f.userId,target,[f.daemonId])
      await client.query('COMMIT')
      expect(await witnesses()).toEqual([])
      expect((await client.query('SELECT DISTINCT daemon_id FROM usage_call_event_metadata WHERE owner_user_id=$1',[f.userId])).rows).toEqual([{daemon_id:target}])
    } finally {await client.query('ROLLBACK');client.release()}
  })
  it('merges and removes 12,000 invocation scopes in one transaction with ordinary row locks',async()=>{
    const f=await fixture(), client=await pool.connect(), count=12_000, target=f.daemonId+'-bulk'
    try{
      await client.query('BEGIN')
      await client.query(`INSERT INTO usage_call_event_metadata
        (owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity)
        SELECT $1,$2,'codex',$3,i::text,'first',NULL FROM generate_series(1,$4::int) i`,[f.userId,f.daemonId,f.sessionId,count])
      await consolidatePersonalUsage(client,f.userId,target,[f.daemonId])
      expect((await client.query('SELECT daemon_id,count(*)::int AS n FROM usage_call_event_metadata WHERE owner_user_id=$1 GROUP BY daemon_id',[f.userId])).rows)
        .toEqual([{daemon_id:target,n:count}])
      expect((await client.query('SELECT 1 FROM usage_call_graph_epochs WHERE owner_user_id=$1',[f.userId])).rowCount).toBe(0)
      expect((await client.query("SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'")).rowCount).toBe(0)
      await client.query('DELETE FROM sessions WHERE user_id=$1',[f.userId])
      await client.query('DELETE FROM daemons WHERE user_id=$1',[f.userId])
      await client.query('DELETE FROM users WHERE id=$1',[f.userId])
      for(const table of ['usage_call_graph_epochs','usage_call_event_metadata'])
        expect((await client.query('SELECT 1 FROM '+table+' WHERE owner_user_id=$1 LIMIT 1',[f.userId])).rowCount).toBe(0)
      await client.query('COMMIT')
    }finally{await client.query('ROLLBACK');client.release()}
  },120_000)
  it('imports old daemon edges while a new writer waits on the overlapping target fact',async()=>{
    const f=await fixture(), merge=await pool.connect(), writer=await pool.connect()
    const source={...f,daemonId:f.daemonId+'-old'}
    await projectLegacyUsageCall(pool,event(f,'target',undefined),1)
    await projectLegacyUsageCall(pool,event(source,'source',undefined),2)
    try{
      await merge.query('BEGIN')
      await merge.query('SELECT 1 FROM usage_call_facts WHERE owner_user_id=$1 AND daemon_id=$2 FOR UPDATE',[f.userId,f.daemonId])
      await writer.query('BEGIN')
      const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const waiting=projectUsageCall(writer,event(f,'different','target'),3)
      const until=Date.now()+5000
      let blocked=false
      while(!blocked && Date.now()<until)
        blocked=Boolean((await merge.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype IN ('transactionid','tuple') AND NOT granted",[pid])).rowCount)
      expect(blocked).toBe(true)
      await consolidatePersonalUsage(merge,f.userId,f.daemonId,[source.daemonId])
      await merge.query('COMMIT')
      await waiting
      await writer.query('COMMIT')
      await prefix(f,event(f,'after','different'))
      expect((await pool.query('SELECT daemon_id FROM usage_call_graph_epochs WHERE owner_user_id=$1',[f.userId])).rows).toEqual([{daemon_id:f.daemonId}])
    }finally{await merge.query('ROLLBACK');await writer.query('ROLLBACK');merge.release();writer.release()}
  })
  it.each(['READ COMMITTED','REPEATABLE READ','SERIALIZABLE'])('fences inserted ancestry across a concurrent deletion at %s',async(isolation)=>{
    const f=await fixture(), old=await pool.connect(), mutation=await pool.connect()
    const key=[f.userId,f.daemonId,'codex',f.sessionId,'same-invocation']
    const insert=async(db:Db,id:string,previous:string|null,k=key)=>db.query(`INSERT INTO usage_call_event_metadata
      (owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[...k,id,previous])
    const scope='owner_user_id=$1 AND daemon_id=$2 AND runtime=$3 AND source_session=$4 AND invocation_id=$5'
    try{
      for(const [id,parent] of [['a',null],['b','a'],['c','b'],['side','a']] as const) await insert(pool,id,parent)
      const other=[...key.slice(0,4),'another-call']
      await insert(pool,'independent',null,other)
      const before=(await pool.query('SELECT epoch FROM usage_call_graph_epochs WHERE '+scope,other)).rows[0].epoch
      await old.query('BEGIN ISOLATION LEVEL '+isolation)
      // Capture an old snapshot before retirement, with no fact row to lock.
      await old.query('SELECT ancestry_depth FROM usage_call_event_metadata WHERE '+scope,key)
      await mutation.query('BEGIN')
      await mutation.query("DELETE FROM usage_call_event_metadata WHERE "+scope+" AND event_identity='b'",key)
      const writerPid=(await old.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const pending=insert(old,'x','c').then(()=>null,(error:{code:string})=>error)
      const until=Date.now()+5000
      let blocked=false
      while(!blocked && Date.now()<until){
        blocked=Boolean((await mutation.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype IN ('transactionid','tuple') AND NOT granted",[writerPid])).rowCount)
      }
      expect(blocked).toBe(true)
      await mutation.query('COMMIT')
      const error=await pending
      if(error){
        expect(error.code).toBe('40001')
        await old.query('ROLLBACK')
        await insert(pool,'x','c')
      }else{
        try{await old.query('COMMIT')}catch(commitError){
          expect((commitError as {code:string}).code).toBe('40001')
          await old.query('ROLLBACK')
          await insert(pool,'x','c')
        }
      }
      const marker=(await pool.query(`SELECT m.ancestry_epoch=g.epoch AS active,m.ancestry_depth,m.ancestry_boundary
        FROM usage_call_event_metadata m JOIN usage_call_graph_epochs g USING(owner_user_id,daemon_id,runtime,source_session,invocation_id)
        WHERE m.owner_user_id=$1 AND m.event_identity='x'`,[f.userId])).rows[0]
      if(marker.active)expect(marker).toMatchObject({ancestry_depth:'1',ancestry_boundary:'c'})
      else expect(isolation).not.toBe('READ COMMITTED')
      expect((await pool.query('SELECT epoch FROM usage_call_graph_epochs WHERE '+scope,other)).rows[0].epoch).toBe(before)
      await prefix(f,event(f,'x','c','tool_result',{revision:2}))
      await prefix(f,event(f,'a',undefined,'tool_result',{revision:99}))
      expect((await pool.query('SELECT outcome_identity FROM usage_call_facts WHERE owner_user_id=$1',[f.userId])).rows[0].outcome_identity).toBe('a')
    }finally{await old.query('ROLLBACK');await mutation.query('ROLLBACK');old.release();mutation.release()}
  })
  it('serializes creation, retries a rolled back edge and mixes committed old/new writers',async()=>{
    const f=await fixture(), a=await pool.connect(), b=await pool.connect()
    try{
      await a.query('BEGIN')
      await b.query('BEGIN')
      await projectUsageCall(a,event(f,'p',undefined),1)
      const {pid}=(await b.query('SELECT pg_backend_pid() AS pid')).rows[0]
      const waiting=projectUsageCall(b,event(f,'q','p','tool_result',{outcome:'failure'}),2)
      // Observe the first graph-row lock before completing the winner.
      const deadline=Date.now()+5000
      let blocked=false
      while (!blocked && Date.now()<deadline) {
        blocked=Boolean((await a.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype IN ('transactionid','tuple') AND NOT granted",[pid])).rowCount)
      }
      expect(blocked).toBe(true)
      await a.query('COMMIT')
      await waiting
      await b.query('COMMIT')
      expect((await pool.query('SELECT outcome_identity,outcome_revision FROM usage_call_facts WHERE owner_user_id=$1',[f.userId])).rows)
        .toEqual([{outcome_identity:'q',outcome_revision:'1'}])
      await a.query('BEGIN')
      await projectUsageCall(a,event(f,'rollback','q'),3)
      expect((await b.query("SELECT 1 FROM usage_call_event_metadata WHERE owner_user_id=$1 AND event_identity='rollback'",[f.userId])).rows).toEqual([])
      await a.query('ROLLBACK')
      await a.query('BEGIN')
      await projectLegacyUsageCall(a,event(f,'r','q'),4)
      await a.query('COMMIT')
      await prefix(f,event(f,'rollback','r'))
      await prefix(f,event(f,'q','conflicting'))
    } finally { await a.query('ROLLBACK');await b.query('ROLLBACK');a.release();b.release() }
  })
})

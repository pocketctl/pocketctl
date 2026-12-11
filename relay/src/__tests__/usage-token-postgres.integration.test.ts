import {beforeAll,afterAll,it,expect} from 'vitest'
import pg from 'pg'
import {readFileSync} from 'node:fs'
const providerEvents=JSON.parse(readFileSync(new URL('../../../tests/fixtures/usage-analytics/provider-events.json',import.meta.url),'utf8'))
import {initDB,deleteUserAccount,deleteSession} from '../db.js'
import {backfillUsage} from '../usage-analytics/backfill.js'
import {personalUsageQuery} from '../usage-analytics/routes.js'
import {projectUsageCall} from '../usage-analytics/call-projector.js'
import {readTokenRows} from '../usage-analytics/token-repository.js'
import {resolvePersonalUsageScope} from '../usage-analytics/scope.js'
import {rangeWindow} from '../usage-analytics/range.js'
const enabled=process.env.RUN_POSTGRES_INTEGRATION==='1';const suite=enabled?it:it.skip
const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:2})
let owner:number,other:number,event:number;const received=new Date('2026-11-14T12:00:00Z')
beforeAll(async()=>{if(!enabled)return;if(!process.env.TEST_DATABASE_URL?.includes('personal_usage_test'))throw Error('isolated_test_database_required');process.env.PERSONAL_USAGE_SNAPSHOT_SECRET='isolated-personal-usage-test-secret-32';process.env.PERSONAL_USAGE_WRITE='true';process.env.PERSONAL_USAGE_ENABLED='true';await initDB(pool);owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES('usage-integration-'||clock_timestamp()||'@example.test','fixture') RETURNING id")).rows[0].id;other=(await pool.query("INSERT INTO users(email,password_hash) VALUES('usage-other-'||clock_timestamp()||'@example.test','fixture') RETURNING id")).rows[0].id;await pool.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'Current Mac'),($3,$4,'Private host')",['u'+owner,owner,'u'+other,other]);await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,title,model) VALUES($1,$2,$3,'claude-code','Synthetic usage','model-a')",['s'+owner,'u'+owner,owner]);},60000)
afterAll(async()=>{if(enabled&&owner){await pool.query('DELETE FROM events WHERE user_id=ANY($1::int[])',[[owner,other]]);await pool.query('DELETE FROM sessions WHERE user_id=ANY($1::int[])',[[owner,other]]);await pool.query('DELETE FROM daemons WHERE user_id=ANY($1::int[])',[[owner,other]]);await pool.query('DELETE FROM token_daily_stats WHERE user_id=ANY($1::int[])',[[owner,other]]);await pool.query('DELETE FROM users WHERE id=ANY($1::int[])',[[owner,other]])}await pool.end()})
async function fact(key:string,id:string,revision:number,input=100,cache=40,model='model-a',at='2026-11-14T10:00:00Z'){
 const payload={usage_meta:{version:1,source_usage_id:id,revision,mode:'cumulative',input_semantics:'includes_cache',occurred_at:at,model,agent_type:'claude-code',request_id:id,provider:'fixture'}}
 event=(await pool.query("INSERT INTO events(session_id,user_id,event_type,payload) VALUES($1,$2,'agent_text',$3) RETURNING id",['s'+owner,owner,payload])).rows[0].id
 await pool.query(`INSERT INTO token_usage_facts(fact_key,source_event_id,user_id,daemon_id,session_id,agent_type,model,usage_date,recorded_at,input,output,cache_read,cache_create) VALUES($1,$2,$3,$4,$5,'claude-code',$6,'2026-11-14',$7,$8,20,$9,0)`,[key,event,owner,'u'+owner,'s'+owner,model,received,input,cache])
}
suite('atomic projection keeps inclusive cache and logical replay unique',async()=>{await fact('t'+owner,'r1',1);for(let i=0;i<100;i++)await pool.query('SELECT usage_project_token_fact(f) FROM token_usage_facts f WHERE fact_key=$1',['t'+owner]);let p=(await pool.query('SELECT * FROM usage_token_projection WHERE owner_user_id=$1',[owner])).rows;expect(p).toHaveLength(1);expect(p[0].input).toBe('60');expect(p[0].total).toBe('120');await fact('t'+owner+'rev','r1',2,80,30,'model-b','2026-11-13T10:00:00Z');p=(await pool.query('SELECT * FROM usage_token_projection WHERE owner_user_id=$1',[owner])).rows;expect(p).toHaveLength(1);expect(p[0].total).toBe('100');expect(p[0].model).toBe('model-b')})
suite('metadata survives canonical body removal',async()=>{await pool.query("UPDATE events SET payload='{}' WHERE id=$1",[event]);await pool.query('DELETE FROM usage_token_projection WHERE owner_user_id=$1',[owner]);await pool.query('SELECT usage_project_token_fact(f) FROM token_usage_facts f WHERE fact_key=$1',['t'+owner+'rev']);expect((await pool.query('SELECT model FROM usage_token_projection WHERE owner_user_id=$1',[owner])).rows[0].model).toBe('model-b')})
suite('out-of-order cross-midnight result merges one logical invocation',async()=>{const base={inboxId:1,userId:owner,daemonId:'u'+owner,sessionId:'s'+owner,receivedAt:received,context:{agentType:'claude-code'}};const result={version:1,invocation_id:'call1',revision:2,tool_kind:'unknown',outcome:'failure',occurred_at:'2026-11-14T00:00:01Z'};await projectUsageCall(pool,{...base,eventType:'tool_result',payload:{call_meta:result}},event);const start={...result,revision:2,tool_kind:'mcp',tool_name:'mcp__server__tool',mcp_server:'server',outcome:'unknown',occurred_at:'2026-11-13T23:59:59Z'};for(let i=0;i<10;i++)await projectUsageCall(pool,{...base,eventType:'tool_call',payload:{call_meta:start}},event);const rows=(await pool.query('SELECT * FROM usage_call_facts WHERE owner_user_id=$1',[owner])).rows;expect(rows).toHaveLength(1);expect(rows[0].outcome).toBe('failure');expect(rows[0].occurred_at.toISOString()).toBe('2026-11-13T23:59:59.000Z');expect(rows[0].tool_kind).toBe('mcp');await projectUsageCall(pool,{...base,eventType:'tool_call',payload:{call_meta:{...start,revision:10}}},event);expect((await pool.query('SELECT outcome FROM usage_call_facts WHERE owner_user_id=$1',[owner])).rows[0].outcome).toBe('failure');await projectUsageCall(pool,{...base,eventType:'tool_result',payload:{call_meta:{...result,revision:3,outcome:'success'}}},event);expect((await pool.query('SELECT outcome FROM usage_call_facts WHERE owner_user_id=$1',[owner])).rows[0].outcome).toBe('success')})
suite('real PostgreSQL personal routes authorize hosts and keep null gaps',async()=>{const data:any=await personalUsageQuery(pool,owner,{range:'all'},'dashboard');expect(data.hosts.find((h:any)=>h.daemon_id==='u'+owner).name).toBe('Current Mac');expect(data.hosts.some((h:any)=>h.daemon_id==='u'+other)).toBe(false);expect(data.heatmap.days).toHaveLength(90);expect(data.analysis.input).toBe('50');await expect(personalUsageQuery(pool,owner,{daemon:'u'+other},'dashboard')).rejects.toThrow('daemon_not_found');for(const endpoint of ['sessions','calls','coverage'] as const){const result:any=await personalUsageQuery(pool,owner,{range:'all',snapshot_token:data.meta.snapshot_token},endpoint);expect(result.meta.as_of).toBe(data.meta.as_of)}})

suite('fresh list and dashboard share one snapshot after an earlier usage change', async () => {
  const query = { range: 'all', daemon: 'u' + owner, page: '1', limit: '1' }
  const before = await personalUsageQuery(pool, owner, query, 'dashboard')
  const key = 'snapshot-recovery-' + owner
  await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,
    source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,quality)
    VALUES($1,$2,$3,$4,$4,'fixture','recovered-model',$5::timestamptz,now(),'source',7,0,0,0,7,'normalized')`,
    [owner, query.daemon, 's' + owner, key, before.meta.as_of])
  try {
    const stale = { ...query, snapshot_token: before.meta.snapshot_token }
    await expect(personalUsageQuery(pool, owner, stale, 'sessions')).resolves.toBeDefined()
    await pool.query("UPDATE usage_token_projection SET occurred_at=$3::timestamptz-interval '1 minute' WHERE owner_user_id=$1 AND logical_usage_id=$2", [owner, key, before.meta.as_of])
    await expect(personalUsageQuery(pool, owner, stale, 'sessions')).rejects.toThrow('snapshot_changed')
    const fresh = { ...query, include_dashboard: '1' }
    for (const endpoint of ['sessions', 'calls'] as const) {
      const { dashboard, ...section } = await personalUsageQuery(pool, owner, fresh, endpoint)
      const signed = { ...query, snapshot_token: section.meta.snapshot_token }
      expect(dashboard).toEqual(await personalUsageQuery(pool, owner, signed, 'dashboard'))
      expect(section).toEqual(await personalUsageQuery(pool, owner, signed, endpoint))
      expect(dashboard.meta.snapshot_token).toBe(section.meta.snapshot_token)
      expect(dashboard.hosts.some((host: { daemon_id: string }) => host.daemon_id === 'u' + other)).toBe(false)
    }
    await expect(personalUsageQuery(pool, owner, fresh, 'coverage')).rejects.toThrow('invalid_query')
    await expect(personalUsageQuery(pool, owner, { ...fresh, ...stale }, 'sessions')).rejects.toThrow('invalid_query')
    await expect(personalUsageQuery(pool, owner, { ...fresh, daemon: 'u' + other }, 'sessions')).rejects.toThrow('daemon_not_found')
  } finally {
    await pool.query('DELETE FROM usage_token_projection WHERE owner_user_id=$1 AND logical_usage_id=$2', [owner, key])
  }
})

suite('legacy multi-model residuals are mutually exclusive',async()=>{await pool.query("INSERT INTO token_daily_stats(user_id,daemon_id,date,model,input) VALUES($1,$2,'2026-11-14','model-a',200),($1,$2,'2026-11-14','model-z',300)",[owner,'u'+owner]);const asOf=new Date('2026-11-15T12:00:00Z'),w=rangeWindow('all',asOf),scope=await resolvePersonalUsageScope(pool,owner,'all',w),rows=await readTokenRows(pool,scope,w);expect(rows.reduce((n,r)=>n+BigInt(r.total),0n)).toBe(440n)})

suite('revoked and visible usage in one day/model preserve exact unattributed subtotal and invalidate snapshots',async()=>{
 await pool.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,title) VALUES($1,$2,$3,'fixture','visible')",['visible-'+other,'u'+other,other])
 for(const [id,total,revoked] of [['deleted',100,true],['visible-'+other,200,false]] as const)await pool.query(`INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,agent_type,model,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,quality,attribution_revoked) VALUES($1,$2,$3,$3,$3,'fixture','model','2026-11-14T10:00:00Z','2026-11-14T12:00:00Z','source',$4,0,0,0,$4,'normalized',$5)`,[other,'u'+other,id,total,revoked])
 const dashboard:any=await personalUsageQuery(pool,other,{range:'all'},'dashboard');expect(dashboard.analysis.total).toBe('300');expect(dashboard.unattributed_total).toBe('100')
 const sessions:any=await personalUsageQuery(pool,other,{range:'all'},'sessions');expect(sessions.sessions).toHaveLength(1);expect(sessions.sessions[0].total).toBe('200')
 await pool.query('UPDATE usage_token_projection SET attribution_revoked=TRUE WHERE owner_user_id=$1',[other]);await expect(personalUsageQuery(pool,other,{range:'all',snapshot_token:dashboard.meta.snapshot_token},'sessions')).rejects.toThrow('snapshot_changed')
})

suite('actual native adapters drive corrections with unchanged/decreased output, restart replay cannot regress',async()=>{
 for(const provider of ['claude','opencode'] as const){let index=0;for(const payload of providerEvents[provider]){
 const e=(await pool.query("INSERT INTO events(session_id,user_id,event_type,payload) VALUES($1,$2,'agent_text',$3) RETURNING id",['s'+owner,owner,payload])).rows[0].id
 const usage=payload.usage
 await pool.query(`INSERT INTO token_usage_facts(fact_key,source_event_id,user_id,daemon_id,session_id,agent_type,model,usage_date,recorded_at,input,output,cache_read,cache_create) VALUES($1,$2,$3,$4,$5,$6,'legacy-model','2026-11-14','2026-11-14T12:00:00Z',$7,$8,$9,0)`,['adapter-'+owner+'-'+provider+'-'+index++,e,owner,'u'+owner,'s'+owner,provider,usage.input_tokens,usage.output_tokens,usage.cache_read_tokens])
 }
 const p=(await pool.query('SELECT * FROM usage_token_projection WHERE owner_user_id=$1 AND logical_usage_id=$2',[owner,provider==='claude'?'native-message':'native-part'])).rows
 expect(p).toHaveLength(1);expect(p[0].total).toBe('135');expect(p[0].quality).not.toBe('revision_order_unverified');if(provider==='claude'){expect(p[0].input).toBe('90');expect(p[0].output).toBe('15');expect(p[0].cache_read).toBe('30')}
 }
})

suite('bounded dry-run backfill is nonmutating and resumable, then product session/account deletion retain no private attribution',async()=>{
 const before=Number((await pool.query('SELECT count(*)::int AS n FROM usage_source_metadata WHERE owner_user_id=$1',[owner])).rows[0].n)
 const dry=await backfillUsage(pool,owner,{limit:2,dryRun:true,asOf:received});expect(dry.candidates).toBeLessThanOrEqual(2);expect(Number((await pool.query('SELECT count(*)::int AS n FROM usage_source_metadata WHERE owner_user_id=$1',[owner])).rows[0].n)).toBe(before)
 const client=await pool.connect();try{await client.query('BEGIN');await backfillUsage(client as unknown as pg.Pool,owner,{limit:2,dryRun:false,asOf:received});await client.query('COMMIT')}finally{client.release()}
 const beforeDelete:any=await personalUsageQuery(pool,owner,{range:'all'},'dashboard');await deleteSession(pool,'s'+owner,{usageFactsAuthoritative:true,writeUsageFacts:true});const afterDelete:any=await personalUsageQuery(pool,owner,{range:'all'},'dashboard');expect(afterDelete.analysis.total).toBe(beforeDelete.analysis.total);await expect(personalUsageQuery(pool,owner,{range:'all',snapshot_token:beforeDelete.meta.snapshot_token},'sessions')).rejects.toThrow('snapshot_authorization_changed')
 const sessions:any=await personalUsageQuery(pool,owner,{range:'all'},'sessions');expect(sessions.sessions).toHaveLength(0)
 expect(await deleteUserAccount(pool,owner)).toBe(true)
 for(const table of ['usage_source_metadata','usage_token_projection','usage_call_facts','usage_skill_facts','usage_collection_coverage','usage_owner_revisions','usage_backfill_checkpoints'])expect(Number((await pool.query('SELECT count(*)::int AS n FROM '+table+' WHERE owner_user_id=$1',[owner])).rows[0].n)).toBe(0)
})

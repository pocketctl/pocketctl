import { execFileSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import pg from 'pg'
import { initDB } from '../src/db.js'
import { projectUsageCall } from '../src/usage-analytics/call-projector.js'
import { projectLegacyUsageCall } from '../src/__tests__/fixtures/legacy-call-projector.js'
import { toolParents } from '../../scripts/verification/relay-capacity/incident.mjs'

const url = new URL(process.env.TEST_DATABASE_URL ?? '')
if (url.pathname !== '/call_projector_test' || !['localhost','127.0.0.1'].includes(url.hostname)) {
  throw Error('A local isolated call_projector_test database is required')
}
const pool = new pg.Pool({ connectionString: url.toString() })
const implementations = { candidate: projectUsageCall, baseline: projectLegacyUsageCall }
const implementation = process.argv[2] as keyof typeof implementations
const shape = process.argv[3]
const sizes = (process.argv[4] || '1000,2000,4000,8000,16000').split(',').map(Number)
const project = implementations[implementation]
const scaling = new Map<number, {fetched:number;returned:number}>()
const transactionalCold = shape==='cold' && process.env.PG_COLD_TRANSACTIONS==='1'
let committedFixtureOwner: number|undefined
if (transactionalCold && sizes.length!==1) throw Error('Use one size for a committed cold fixture')
if (!project || !['chain','branch','missing','reverse','cold','nonleaf','broad'].includes(shape)) throw Error('Expected baseline|candidate chain|branch|nonleaf|broad|missing|reverse|cold')
for (const n of sizes) if (!Number.isSafeInteger(n) || n < 100 || n > 16000) throw Error('Invalid fixture size')
process.env.PERSONAL_USAGE_WRITE = 'true'
await initDB(pool)
const client = await pool.connect()
try {
  const { pid } = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0]
  const container = process.env.PG_TEST_CONTAINER
  const clockTicks = container ? Number(execFileSync('docker', ['exec',container,'getconf','CLK_TCK'],{encoding:'utf8'})) : 0
  const backendTicks = () => {
    if (!container) return 0
    const stat=execFileSync('docker',['exec',container,'cat','/proc/'+pid+'/stat'],{encoding:'utf8'})
    const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ')
    return Number(fields[11])+Number(fields[12])
  }
  for (const size of sizes) {
    const branch = shape === 'branch' || shape === 'nonleaf'
    const parents = branch ? toolParents(size) : Array.from({length:size}, (_, i) => i ? i-1 : null)
    // The extra start gives the shallow outcome tip a child in another phase.
    if (shape==='nonleaf') {
      parents.splice(11,0,10)
      for(let i=12;i<parents.length;i++) if(parents[i]!=null && parents[i]>=11) parents[i]++
    }
    const trunk=Math.floor(size/4), width=Math.floor(size/4)
    if (shape==='broad') parents[trunk+width+1]=trunk-1
    let calls = 0, queryRows = 0, warmed = 0, lockRequest=0, lockGranted=0
    const db = { query: async (sql: string, args: unknown[]) => {
      const trace=shape==='cold' && process.env.PG_TRACE_COLD==='1'
      const readTuples=async()=>Number((await client.query("SELECT idx_tup_fetch+seq_tup_read AS n FROM pg_stat_xact_user_tables WHERE relname='usage_call_event_metadata'")).rows[0].n)
      const tuples=trace?await readTuples():0
      const acquiresLock=transactionalCold && sql.startsWith('INSERT INTO usage_call_event_metadata')
      if(acquiresLock)lockRequest=performance.now()
      const result = await client.query(sql, args)
      if(acquiresLock)lockGranted=performance.now()
      if(trace)console.error(JSON.stringify({sql:sql.trim().slice(0,42),heapFetches:await readTuples()-tuples,rows:result.rowCount}))
      ++calls
      if (sql.startsWith('UPDATE usage_call_event_metadata m SET')) warmed += result.rowCount ?? 0
      if (/^\s*SELECT event_identity,previous_identity|^\s*SELECT i.identity|^\s*WITH RECURSIVE/i.test(sql)) queryRows += result.rowCount ?? 0
      return result
    }} as unknown as pg.Pool
    await client.query('BEGIN')
    // Restore the identical relation/index size and planner statistics for
    // each scale, including after an autovacuum of a rolled-back prior trial.
    if (!transactionalCold) await client.query('TRUNCATE usage_call_event_metadata')
    if (implementation === 'baseline') {
      // Restore baseline write costs inside this rolled-back test transaction.
      await client.query('DROP INDEX usage_call_event_children_lookup')
      await client.query('DROP TRIGGER usage_guard_call_witness ON usage_call_event_metadata')
      await client.query('DROP TRIGGER usage_forget_deleted_call_witnesses ON usage_call_event_metadata')
    }
    const owner = (await client.query("INSERT INTO users(email,password_hash) VALUES ('scale-' || clock_timestamp() || '@example.test','scale') RETURNING id")).rows[0].id
    const session = 'scale-session-'+owner, daemon = 'scale-daemon-'+owner
    await client.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'scale')",[daemon,owner])
    await client.query("INSERT INTO sessions(session_id,user_id,daemon_id) VALUES($1,$2,$3)",[session,owner,daemon])
    await client.query(`INSERT INTO usage_call_event_metadata(owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity)
      SELECT $1,$2,'codex',$3,'background-'||(i%32),'e'||i,'e'||(i-1) FROM generate_series(1,8192) i`,[owner,daemon,session])
    await client.query('ANALYZE usage_call_event_metadata')
    const indexBytes = async () => Number((await client.query("SELECT COALESCE(pg_relation_size(to_regclass('usage_call_event_children_lookup')),0) AS bytes")).rows[0].bytes)
    const initialIndexBytes=await indexBytes()
    // Single canonical transaction isolates this workload's exact heap fetches
    // and uses the actual application projector on every prefix. No network ACK
    // or per-event commit latency is included.
    const stats = async () => Number((await client.query("SELECT idx_tup_fetch+seq_tup_read AS n FROM pg_stat_xact_user_tables WHERE relname='usage_call_event_metadata'")).rows[0].n)
    const wal = async () => (await client.query('SELECT pg_current_wal_insert_lsn() AS lsn')).rows[0].lsn
    if (shape==='cold') {
      await client.query(`INSERT INTO usage_call_event_metadata(owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity)
        SELECT $1,$2,'codex',$3,'scale','e'||i,CASE WHEN i>0 THEN 'e'||(i-1) END FROM generate_series(0,$4::int-1) i`,[owner,daemon,session,size])
      await client.query("UPDATE usage_call_event_metadata SET ancestry_depth=NULL,ancestry_boundary=NULL,ancestry_jump=NULL,ancestry_jump_depth=NULL WHERE invocation_id='scale'")
      await projectLegacyUsageCall(client,{inboxId:size,userId:owner,daemonId:daemon,sessionId:session,receivedAt:new Date('2026-11-14T00:00:00Z'),
        eventType:'tool_result',context:{agentType:'codex'},payload:{event_id:'e'+(size-1),call_meta:{version:1,invocation_id:'scale',revision:0,outcome:'unknown',occurred_at:'2026-11-14T00:00:00Z'}}},size)
    }
    const coldPhases: {case:string;heapFetches:number;warmed:number;elapsedMs:number;lockHeldMs?:[number,number]}[] = []
    const coldCases=[{name:'direct',i:size-2},{name:'oldest',i:0},{name:'oldest-replay',i:0},{name:'middle',i:Math.floor(size/2)},{name:'middle-replay',i:Math.floor(size/2)}]
    if(transactionalCold) {
      committedFixtureOwner=owner
      await client.query('COMMIT')
      await client.query('BEGIN')
    }
    const beforeWal = await wal(), beforeTicks=backendTicks()
    const before = await stats(), start = performance.now(), cpu = process.cpuUsage()
    const receivedAt = new Date('2026-11-14T00:00:00Z')
    for (let j=0; j<(shape==='cold'?coldCases.length:parents.length); ++j) {
      const i = shape === 'cold' ? coldCases[j].i : shape === 'reverse' ? parents.length-1-j : j
      const parent = parents[i]
      const previous = shape === 'missing' && i%32 === 0 ? 'missing-'+i : parent == null ? undefined : 'e'+parent
      const wideStart=shape==='broad' && i>trunk && i<=trunk+width
      const type = wideStart || branch && (i === size+31+(shape==='nonleaf'?1:0) || (shape==='nonleaf' && i===11)) ? 'tool_call' : 'tool_result'
      const coldBefore=shape==='cold'?await stats():0, warmBefore=warmed, t0=performance.now()
      await project(db,{inboxId:j+1, userId:owner, daemonId:daemon, sessionId:session, receivedAt, eventType:type, context:{agentType:'codex'},
        payload:{event_id:'e'+i, previous_event_id:previous, call_meta:{version:1, invocation_id:'scale', revision:0, outcome:'unknown', occurred_at:receivedAt.toISOString()}}},j+1)
      if(shape==='cold') {
        const step:typeof coldPhases[number]={case:coldCases[j].name,heapFetches:await stats()-coldBefore,warmed:warmed-warmBefore,elapsedMs:Math.round(performance.now()-t0)}
        if(transactionalCold) {
          const releasing=performance.now()
          await client.query('COMMIT')
          step.lockHeldMs=[Math.max(0,Math.floor(releasing-lockGranted)),Math.ceil(performance.now()-lockRequest)]
          await client.query('BEGIN')
        }
        coldPhases.push(step)
        if(step.warmed>32 || (['direct','oldest-replay','middle-replay'].includes(step.case)&&step.warmed!==0))throw Error('legacy warm budget exceeded')
      }
    }
    const projectionMs = Math.round(performance.now()-start), used = process.cpuUsage(cpu)
    const backendCpuMs = container ? 1000*(backendTicks()-beforeTicks)/clockTicks : null
    const fetched = transactionalCold ? coldPhases.reduce((n,p)=>n+p.heapFetches,0) : await stats()-before
    const walBytesCluster = Number((await client.query('SELECT pg_wal_lsn_diff($1,$2) AS bytes',[await wal(),beforeWal])).rows[0].bytes)
    const {edge_bytes,witness_bytes} = (await client.query("SELECT SUM(pg_column_size(m)) AS edge_bytes, SUM(COALESCE(pg_column_size(verified_descendant),0)) AS witness_bytes FROM usage_call_event_metadata m WHERE owner_user_id=$1 AND invocation_id='scale'",[owner])).rows[0]
    const epochBytes=Number((await client.query("SELECT COALESCE(SUM(pg_column_size(g)),0) AS bytes FROM usage_call_graph_epochs g WHERE owner_user_id=$1 AND invocation_id='scale'",[owner])).rows[0].bytes)
    const state = (await client.query("SELECT outcome_identity,outcome_revision,start_identity FROM usage_call_facts WHERE owner_user_id=$1",[owner])).rows[0]
    const edges = Number((await client.query("SELECT COUNT(*) FROM usage_call_event_metadata WHERE owner_user_id=$1 AND invocation_id='scale'",[owner])).rows[0].count)
    const expected = shape==='broad' ? 'e'+trunk : branch ? 'e10' : shape === 'reverse' || shape === 'cold' ? 'e'+(size-1) : shape === 'missing' ? 'e31' : 'e'+(size-1)
    if(edges !== parents.length || state?.outcome_identity !== expected) throw Error(JSON.stringify({edges,state,expected}))
    const childIndexGrowthBytes=await indexBytes()-initialIndexBytes
    await client.query('ROLLBACK')
    console.log(JSON.stringify({implementation,shape,size,transactionalCold,edges,state,calls,relationQueryRows:queryRows,relationHeapFetches:fetched,projectionMs,backendCpuMs,walBytesCluster,childIndexGrowthBytes,edgeTupleBytes:Number(edge_bytes),epochBytes,witnessValueBytes:Number(witness_bytes),coldPhases,nodeCpuMs:Math.round((used.user+used.system)/1000)}))
    if (implementation==='candidate' && (shape==='chain' || shape==='branch' || shape==='broad')) {
      scaling.set(size,{fetched,returned:queryRows})
      const fullReadRows = edges*(edges+1)/2-1
      if (size===8000 && (queryRows>0.1*fullReadRows || fetched>0.1*fullReadRows)) throw Error('8k relation read reduction below 90%')
      for (const n of [8000,16000]) {
        const current=scaling.get(n), prior=scaling.get(n/2)
        if (current && prior && (current.fetched>2.5*prior.fetched || current.returned>2.5*prior.returned)) throw Error('Relation read scaling above 2.5 at '+n)
      }
    }
  }
} finally {
  await client.query('ROLLBACK')
  if(committedFixtureOwner!==undefined){
    await client.query('DELETE FROM sessions WHERE user_id=$1',[committedFixtureOwner])
    await client.query('DELETE FROM daemons WHERE user_id=$1',[committedFixtureOwner])
    await client.query('DELETE FROM users WHERE id=$1',[committedFixtureOwner])
  }
  client.release()
  await pool.end()
}

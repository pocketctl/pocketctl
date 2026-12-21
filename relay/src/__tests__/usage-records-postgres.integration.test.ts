import pg from 'pg'
import {expect,it,vi} from 'vitest'
import {initDB} from '../db.js'
import {rangeWindow} from '../usage-analytics/range.js'
import {resolvePersonalUsageScope} from '../usage-analytics/scope.js'
import {usageRevisions} from '../usage-analytics/revision.js'
import {readTokenRows} from '../usage-analytics/token-repository.js'
import {dashboardPayload} from '../usage-analytics/reports.js'
import {cleanRecords,copyRecords,prepareRecords,switchRecords} from '../usage-analytics/record-migration.js'
import {layouts} from '../usage-analytics/record-layout.js'
import {installDailySchema} from '../usage-analytics/daily-schema.js'
import {projectUsageCall} from '../usage-analytics/call-projector.js'
import {publishDaily} from '../usage-analytics/daily-writer.js'
import {assertUsageCallWriterSchema} from '../usage-analytics/schema.js'
import {consolidatePersonalUsage} from '../usage-analytics/machine-consolidation.js'
import {revokeOrDeferSessionUsage} from '../session-lifecycle/usage-retention.js'

const suite=process.env.RUN_POSTGRES_INTEGRATION==='1'?it:it.skip
suite('switches all receipt and revision writers, rebuilds exact days and retires the old generation',async()=>{
  const url=new URL(process.env.TEST_DATABASE_URL!)
  if (!url.pathname.includes('personal_usage_test')) throw Error('isolated_test_database_required')
  vi.stubEnv('PERSONAL_USAGE_WRITE','true')
  vi.stubEnv('USAGE_DAILY_KEY','usage-cutover-local-test-only-32-bytes')
  const pool=new pg.Pool({connectionString:url.href})
  const db=await pool.connect()
  try {
    await initDB(pool)
    await db.query('BEGIN')
    await installDailySchema(db)
    const {rows:[{id:userId}]}=await db.query("INSERT INTO users(email,password_hash) VALUES('record@example.test','x') RETURNING id")
    const daemonId='record-host',sessionId='record-session'
    await db.query("INSERT INTO daemons(daemon_id,user_id,hostname) VALUES($1,$2,'test')",[daemonId,userId])
    await db.query('INSERT INTO sessions(session_id,user_id,daemon_id) VALUES($1,$2,$3)',[sessionId,userId,daemonId])
    const day=new Date(Date.now()-86400000).toISOString().slice(0,10)
    const at=day+'T01:00:00.123456Z'
    const receipt=(key:string,n:string)=>db.query(`
      INSERT INTO token_usage_facts(fact_key,user_id,daemon_id,session_id,input,usage_date,recorded_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING fact_key`,[key,userId,daemonId,sessionId,n,day,at])
    const call=(id:string,previous:string|undefined,type:string,outcome:string)=>projectUsageCall(db,{
      userId,daemonId,sessionId,inboxId:1,receivedAt:new Date(),eventType:type,context:{agentType:'codex'},
      payload:{event_id:id,previous_event_id:previous,call_meta:{version:1,invocation_id:'tool',outcome,revision:0,
        tool_kind:'builtin',tool_name:'run',occurred_at:at,evidence_kind:'native_skill_execution',
        skill_name:'Example',skill_key:'example'}}},1)
    await receipt('receipt-b','9007199254740993')
    await call('start',undefined,'tool_call','unknown')
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    await db.query('SET CONSTRAINTS ALL DEFERRED')
    await prepareRecords(db)
    await expect(switchRecords(db)).rejects.toThrow('usage_records_incomplete')
    await expect(cleanRecords(db,1)).rejects.toThrow('usage_switch_required')
    await copyRecords(db,1)
    await receipt('receipt-a','7')
    await call('finish','start','tool_result','success')
    await db.query("UPDATE token_usage_facts SET agent_type='codex' WHERE fact_key='receipt-b'")
    for(let i=0;i<100;i++) {
      const step=await copyRecords(db,1)
      if(!step.relation) break
    }
    const read=async()=>{
      const records=[]
      for (const t of layouts) records.push((await db.query(`
        SELECT to_jsonb(r)::text AS payload FROM public.${t.legacy} r ORDER BY 1`)).rows)
      return records
    }
    const before=await read()
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    await db.query('SET CONSTRAINTS ALL DEFERRED')
    await expect(switchRecords(db)).rejects.toThrow('usage_daily_enrollment_required')
    await db.query('INSERT INTO usage_history_owners VALUES($1)',[userId])
    await db.query('INSERT INTO usage_daily_enrollments(owner_user_id) VALUES($1)',[userId])
    await db.query('INSERT INTO usage_history_days(owner_user_id,daemon_id,day) VALUES($1,$2,$3)',[userId,daemonId,day])
    await publishDaily(db,{owner_user_id:userId,daemon_id:daemonId,day})
    await db.query(`INSERT INTO usage_hourly_reports VALUES($1,'all',date_trunc('hour',now()),0,'before','{}')`,[userId])
    await switchRecords(db)
    expect(await read()).toEqual(before)
    await assertUsageCallWriterSchema(db)
    await initDB({query:db.query.bind(db)} as pg.Pool)
    expect((await receipt('receipt-b','12')).rowCount).toBe(0)
    expect((await receipt('receipt-c','3')).rowCount).toBe(1)
    await call('correct','finish','tool_result','failure')
    await call('finish','start','tool_result','success')
    expect((await db.query('SELECT outcome FROM usage_call_facts')).rows).toEqual([{outcome:'failure'}])
    await db.query('SET CONSTRAINTS ALL IMMEDIATE')
    await publishDaily(db,{owner_user_id:userId,daemon_id:daemonId,day})
    expect((await db.query('SELECT sum(total) FROM usage_token_daily')).rows[0].sum).toBe('9007199254741003')
    expect((await db.query('SELECT failure FROM usage_tool_daily')).rows[0].failure).toBe('1')
    expect((await db.query('SELECT n FROM usage_skill_daily')).rows[0].n).toBe('1')
    const cutoff=(await db.query("SELECT date_trunc('hour',now()) AS at")).rows[0].at
    const window=rangeWindow('all',cutoff)
    const scope=await resolvePersonalUsageScope(db,userId,'all',window,true)
    const {revision}=await usageRevisions(db,scope,window,true,true)
    const rows=await readTokenRows(db,scope,window,{aggregate:true})
    await db.query(`UPDATE usage_hourly_reports SET revision=$3,authority=$4 WHERE owner_user_id=$1 AND as_of=$2`,
      [userId,cutoff,revision,scope.reportAuthority])
    await expect(cleanRecords(db,1)).rejects.toThrow('usage_dashboard_mismatch')
    expect((await db.query('SELECT count(*) FROM usage_retired.token_usage_facts')).rows[0].count).toBe('2')
    await db.query('UPDATE usage_hourly_reports SET payload=$2 WHERE owner_user_id=$1',[userId,dashboardPayload(rows,cutoff)])
    for(let i=0;i<100;i++) {
      const step=await cleanRecords(db,1)
      if(!step.relation) break
    }
    expect((await db.query("SELECT count(*) FROM usage_records.progress WHERE phase='done'")).rows[0].count).toBe('8')
    // A higher revision replaces the logical object across dates and models.
    // Replaying an older receipt must never move it back or inflate the total.
    const revise=async(revision:number,date:string,model:string,n:string)=>{
      const payload={event_id:'native-'+revision,usage_meta:{
        version:1,source_usage_id:'logical',revision,mode:'cumulative',model,
        input_semantics:'excludes_cache',request_id:'request',occurred_at:date,
      }}
      const event=await db.query(`INSERT INTO events(session_id,user_id,event_type,payload)
        VALUES($1,$2,'agent_text',$3) RETURNING id`,[sessionId,userId,payload])
      await db.query(`INSERT INTO token_usage_facts(fact_key,source_event_id,user_id,daemon_id,
        session_id,input,usage_date,recorded_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        ['rev-'+revision,event.rows[0].id,userId,daemonId,sessionId,n,day,at])
    }
    const earlier=new Date(Date.parse(at)-86400000).toISOString()
    await revise(1,earlier,'original','13')
    await revise(3,at,'corrected','17')
    await revise(2,earlier,'stale','15')
    expect((await db.query(`SELECT model,total,revision,original_daemon_id FROM usage_token_projection
      WHERE logical_usage_id='logical'`)).rows).toEqual([
      {model:'corrected',total:'17',revision:'3',original_daemon_id:daemonId},
    ])
    await publishDaily(db,{owner_user_id:userId,daemon_id:daemonId,day:earlier.slice(0,10)})
    await publishDaily(db,{owner_user_id:userId,daemon_id:daemonId,day})
    expect((await db.query('SELECT sum(total) FROM usage_token_daily')).rows[0].sum).toBe('9007199254741020')
    await consolidatePersonalUsage(db,userId,'next-host',[daemonId])
    expect((await db.query('SELECT DISTINCT daemon_id FROM usage_token_projection')).rows).toEqual([{daemon_id:'next-host'}])
    await revokeOrDeferSessionUsage(db,sessionId,[],userId,true)
    expect((await db.query('SELECT count(*) FROM usage_token_projection WHERE NOT attribution_revoked')).rows[0].count).toBe('0')
  } finally {
    await db.query('ROLLBACK')
    db.release()
    await pool.end()
    vi.unstubAllEnvs()
  }
},60000)

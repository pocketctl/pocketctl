import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest'
import type pg from 'pg'
import {getTokenSummary,initDB} from '../db.js'
import {acceptOwnedSessionDeletion} from '../session-lifecycle/manual-purge.js'
import {runAcceptedPurge} from '../session-lifecycle/purge-slices.js'
import {LifecycleJobRepository} from '../session-lifecycle/repository.js'
import {runSessionUsageRevocationRepair} from '../session-lifecycle/usage-retention.js'
import {lifecycleTestPool} from './session-lifecycle-test-database.js'

const suite=process.env.RUN_SESSION_LIFECYCLE_POSTGRES==='1'?describe:describe.skip
suite('bounded purge usage retries',()=>{
  let pool:pg.Pool,owner:number
  beforeAll(async()=>{pool=await lifecycleTestPool();await initDB(pool)},30000)
  afterAll(async()=>{await pool?.end()})
  beforeEach(async()=>{
    await pool.query('TRUNCATE users,daemons,sessions,events,token_daily_stats,deleted_sessions,session_usage_revocations,session_lifecycle_deletions RESTART IDENTITY CASCADE')
    owner=(await pool.query("INSERT INTO users(email,password_hash) VALUES('progress@test.invalid','') RETURNING id")).rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,user_id) VALUES('host',$1)",[owner])
    await pool.query("INSERT INTO sessions(session_id,user_id,daemon_id) VALUES('subject',$1,'host'),('peer',$1,'host')",[owner])
  })

  it('shrinks a timed-out repair page and drains valid peers around a bad fact',async()=>{
    await pool.query(`INSERT INTO token_usage_facts(fact_key,user_id,daemon_id,session_id,usage_date,recorded_at,input)
      SELECT lpad(i::text,3,'0'),$1,'host','subject',current_date,now(),1 FROM generate_series(1,100)i`,[owner])
    await pool.query("INSERT INTO session_usage_revocations(source_session,scope_owner,include_facts) VALUES('subject',0,true)")
    await pool.query(`CREATE FUNCTION slow_usage_review() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(.006); RETURN NEW; END $$;
      CREATE TRIGGER slow_usage_review BEFORE UPDATE ON token_usage_facts FOR EACH ROW EXECUTE FUNCTION slow_usage_review()`)
    try{
      await runSessionUsageRevocationRepair(pool)
      expect((await pool.query('SELECT page_size,last_error FROM session_usage_revocations')).rows[0]).toEqual({page_size:50,last_error:'57014'})
      await pool.query('UPDATE session_usage_revocations SET next_attempt_at=now()')
      await runSessionUsageRevocationRepair(pool)
      expect((await pool.query('SELECT count(*) FROM token_usage_facts WHERE session_attribution_revoked')).rows[0].count).toBe('50')
    }finally{await pool.query('DROP FUNCTION slow_usage_review() CASCADE')}
    await pool.query(`INSERT INTO token_usage_facts(fact_key,user_id,daemon_id,session_id,usage_date,recorded_at,input)
      VALUES('000',$1,'host','subject',current_date,now(),1)`,[owner])
    await pool.query(`CREATE FUNCTION bad_usage_review() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE check_violation; END $$;
      CREATE TRIGGER bad_usage_review BEFORE UPDATE ON token_usage_facts FOR EACH ROW
      WHEN (OLD.fact_key='000') EXECUTE FUNCTION bad_usage_review()`)
    try{
      for(let i=0;i<80;i++){
        await pool.query('UPDATE session_usage_revocations SET next_attempt_at=now() WHERE next_attempt_at IS NOT NULL')
        await runSessionUsageRevocationRepair(pool)
        if((await pool.query('SELECT count(*) FROM token_usage_facts WHERE NOT session_attribution_revoked')).rows[0].count==='1')break
      }
      expect((await pool.query('SELECT fact_key FROM token_usage_facts WHERE NOT session_attribution_revoked')).rows).toEqual([{fact_key:'000'}])
    }finally{await pool.query('DROP FUNCTION bad_usage_review() CASCADE')}
    for(let i=0;i<12;i++){
      await pool.query('UPDATE session_usage_revocations SET next_attempt_at=now() WHERE next_attempt_at IS NOT NULL')
      await runSessionUsageRevocationRepair(pool)
    }
    expect((await pool.query('SELECT stage,next_attempt_at FROM session_usage_revocations')).rows[0]).toEqual({stage:4,next_attempt_at:null})
    expect((await pool.query('SELECT count(*) FROM token_usage_facts WHERE NOT session_attribution_revoked')).rows[0].count).toBe('0')
  },30000)

  it('retains a rejected pending accounting input and posts its healthy peers exactly once',async()=>{
    await pool.query(`INSERT INTO session_usage_pending_facts(fact_key,user_id,daemon_id,session_id,usage_date,recorded_at,input)
      SELECT id,$1,'host','subject',current_date,now(),7 FROM unnest(ARRAY['bad','good1','good2']) id`,[owner])
    await pool.query("INSERT INTO session_usage_revocations(source_session,scope_owner,include_facts) VALUES('subject',0,true)")
    await pool.query(`CREATE FUNCTION reject_pending_review() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE check_violation; END $$;
      CREATE TRIGGER reject_pending_review BEFORE INSERT ON token_usage_facts FOR EACH ROW
      WHEN (NEW.fact_key='bad') EXECUTE FUNCTION reject_pending_review()`)
    const retry=async()=>{
      await pool.query('UPDATE session_usage_revocations SET next_attempt_at=now() WHERE next_attempt_at IS NOT NULL')
      return runSessionUsageRevocationRepair(pool)
    }
    try{
      for(let i=0;i<20;i++){
        await retry()
        if((await pool.query('SELECT count(*) FROM session_usage_pending_facts')).rows[0].count==='1')break
      }
      expect((await pool.query('SELECT fact_key FROM session_usage_pending_facts')).rows).toEqual([{fact_key:'bad'}])
      expect((await pool.query('SELECT fact_key FROM token_usage_facts ORDER BY 1')).rows).toEqual([{fact_key:'good1'},{fact_key:'good2'}])
    }finally{await pool.query('DROP FUNCTION reject_pending_review() CASCADE')}
    for(let i=0;i<20 && await retry();i++){}
    expect((await pool.query('SELECT count(*) FROM session_usage_pending_facts')).rows[0].count).toBe('0')
    expect((await pool.query('SELECT sum(input) FROM token_usage_facts WHERE session_attribution_revoked')).rows[0].sum).toBe('21')
    expect((await pool.query('SELECT stage,next_attempt_at FROM session_usage_revocations')).rows[0]).toEqual({stage:4,next_attempt_at:null})
  })

  it('resumes legacy accounting after a real timeout and preserves closed, missing and current UTC days',async()=>{
    await pool.query(`INSERT INTO events(session_id,user_id,event_type,payload,created_at)
      SELECT s,$1,'agent_text','{"usage":{"input_tokens":3}}',
        ((now() AT TIME ZONE 'UTC')::date-d + time '12:00') AT TIME ZONE 'UTC'
      FROM unnest(ARRAY['subject','peer']) s,generate_series(0,2)d,generate_series(1,105)i`,[owner])
    await pool.query(`INSERT INTO token_daily_stats(user_id,daemon_id,date,model,input)
      VALUES($1,'host',(now() AT TIME ZONE 'UTC')::date-2,'unknown',999)`,[owner])
    await pool.query(`CREATE FUNCTION slow_legacy_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF current_query() LIKE '%FROM sessions s JOIN events e%' THEN PERFORM pg_sleep(1.1); END IF; RETURN NULL; END $$;
      CREATE TRIGGER slow_legacy_snapshot AFTER INSERT ON session_usage_retention_daily FOR EACH STATEMENT EXECUTE FUNCTION slow_legacy_snapshot()`)
    try{
      expect(await acceptOwnedSessionDeletion(pool,owner,'subject',{writeUsageFacts:false,usageFactsAuthoritative:false,extensionMode:'off'})).toBe(true)
      const jobs=new LifecycleJobRepository(pool)
      const tick=async()=>{
        const lease=await jobs.claimAcceptedPurge('test',300000)
        if(!lease)return false
        await runAcceptedPurge(pool,lease)
        return true
      }
      expect(await tick()).toBe(true)
      expect((await pool.query('SELECT legacy_usage FROM session_lifecycle_purge_progress')).rows[0]).toEqual({legacy_usage:{}})
      await pool.query("UPDATE session_lifecycle_jobs SET next_attempt_at=now() WHERE session_id='subject'")
      let sawUnpublishedDay=false
      for(let i=0;i<60&&await tick();i++){
        if(!sawUnpublishedDay && (await pool.query(`SELECT 1 FROM session_usage_retention_daily d
          WHERE staged AND NOT EXISTS(SELECT 1 FROM session_usage_retention_totals t WHERE t.session_id=d.session_id)`)).rowCount){
          expect((await getTokenSummary(pool,owner)).total).toBe(1890)
          sawUnpublishedDay=true
        }
      }
      expect(sawUnpublishedDay).toBe(true)
      expect((await pool.query("SELECT 1 FROM sessions WHERE session_id='subject'")).rowCount).toBe(0)
      expect((await pool.query('SELECT input::int FROM token_daily_stats ORDER BY date')).rows.map(r=>r.input)).toEqual([999,630,315])
      expect((await pool.query("SELECT input::int FROM session_usage_retention_daily WHERE session_id='subject' ORDER BY date")).rows.map(r=>r.input)).toEqual([315,315,315])
      expect((await pool.query('SELECT count(*) FROM session_lifecycle_usage_days')).rows[0].count).toBe('0')
    }finally{await pool.query('DROP FUNCTION slow_legacy_snapshot() CASCADE')}
  },30000)
})

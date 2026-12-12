import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { initDB, renameOwnedDaemonSession } from '../db.js'
import { enableSessionColdBodies } from '../session-lifecycle/cold-schema.js'
import { acceptOwnedSessionDeletion } from '../session-lifecycle/manual-purge.js'
import { runAcceptedPurge } from '../session-lifecycle/purge-slices.js'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'

const suite = process.env.RUN_SESSION_LIFECYCLE_POSTGRES === '1' ? describe : describe.skip

suite('archive cleanup from an accepted finish checkpoint', () => {
  let pool: pg.Pool
  beforeAll(async () => {
    pool = await lifecycleTestPool()
    await initDB(pool)
    await enableSessionColdBodies(pool)
  }, 30000)
  afterAll(async () => { await pool?.end() })

  it('resumes the old checkpoint, rolls back referenced and timed-out pages, and journals every removed object', async () => {
    const sid = randomUUID(), oldName = randomUUID(), manifest = randomUUID()
    const owner = (await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id", [sid+'@test.invalid'])).rows[0].id
    await pool.query('INSERT INTO daemons(daemon_id,user_id) VALUES($1,$2)', [sid,owner])
    await pool.query('INSERT INTO sessions(session_id,daemon_id,user_id) VALUES($1,$2,$3)', [oldName,sid,owner])
    await pool.query(`INSERT INTO session_archive_manifests
      (manifest_id,user_id,session_id,activity_epoch,schema_version,codec,state,event_high_water,storage_namespace,published_at)
      VALUES($1,$2,$3::text,0,1,'gzip','published',152,$3,now())`, [manifest,owner,oldName])
    await pool.query(`INSERT INTO session_archive_chunks(manifest_id,ordinal,object_key,first_event_id,last_event_id,
      event_count,raw_bytes,compressed_bytes,raw_sha256,compressed_sha256)
      SELECT $1,i,$2||i,i,i,1,1,1,repeat('a',64),repeat('a',64) FROM generate_series(1,152) i`, [manifest,sid])
    const event = (await pool.query(`INSERT INTO events
      (session_id,user_id,event_type,body_storage,body_owner_user_id,body_activity_epoch,body_manifest_id,body_chunk_ordinal)
      VALUES($1,$2,'agent_text','cold',$2,0,$3,1) RETURNING id`, [oldName,owner,manifest])).rows[0].id
    await renameOwnedDaemonSession(pool,{oldSessionId:oldName,newSessionId:sid,daemonId:sid,userId:owner})
    const other = (await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id", [oldName+'@test.invalid'])).rows[0].id
    const foreign = (await pool.query(`INSERT INTO session_archive_manifests
      (manifest_id,user_id,session_id,activity_epoch,schema_version,codec,state,event_high_water)
      VALUES(gen_random_uuid(),$1,$2,0,1,'gzip','uploading',0) RETURNING manifest_id`, [other,oldName])).rows[0].manifest_id
    expect(await acceptOwnedSessionDeletion(pool,owner,sid,{})).toBe(true)
    const job = (await pool.query('SELECT operation_id FROM session_lifecycle_jobs WHERE session_id=$1',[sid])).rows[0].operation_id
    await pool.query("UPDATE session_lifecycle_purge_progress SET stage='finish',consecutive_failures=10 WHERE operation_id=$1",[job])
    const tick = async () => {
      // Claim this fixture only; other suites can leave accepted jobs on the same database.
      const token = randomUUID()
      const row = (await pool.query(`UPDATE session_lifecycle_jobs SET state='running',attempt=attempt+1,
        lease_token=$2,lease_owner='archive-test',lease_until=now()+interval '2 minutes'
        WHERE operation_id=$1 RETURNING attempt,activity_epoch,policy_version`, [job,token])).rows[0]
      await runAcceptedPurge(pool,{operationId:job,sessionId:sid,userId:owner,activityEpoch:String(row.activity_epoch),
        leaseOwner:'archive-test',leaseToken:token,attempt:row.attempt,policyVersion:row.policy_version,state:'running',action:'purge'})
      return (await pool.query('SELECT result FROM session_lifecycle_jobs WHERE operation_id=$1',[job])).rows[0].result
    }
    const counts = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM session_archive_chunks WHERE manifest_id=$1) AS chunks,
      (SELECT count(*)::int FROM session_archive_object_deletions WHERE deletion_subject_session_id=$2) AS objects,
      (SELECT count(*)::int FROM session_lifecycle_deletions WHERE operation_id=$3) AS receipts`, [manifest,sid,job])).rows[0]

    expect(await tick()).toMatchObject({stage:'archive_chunks',sqlstate:'23503',page_size:25})
    expect(await counts()).toEqual({chunks:152,objects:0,receipts:0})
    await pool.query('DELETE FROM events WHERE id=$1',[event])
    // An old finish checkpoint still has page_size=100. The effective cap is 25.
    expect(await tick()).toMatchObject({stage:'archive_chunks',page_size:25,removed:25})
    expect(await counts()).toEqual({chunks:127,objects:25,receipts:0})
    // 25 slow rows exceed the real 1s cap while 12 fit. Sample the active
    // transaction from a separate backend before the failed page rolls back.
    await pool.query(`CREATE FUNCTION archive_finish_slow_chunk() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(.050); RETURN OLD; END $$;
      CREATE TRIGGER archive_finish_slow_chunk BEFORE DELETE ON session_archive_chunks FOR EACH ROW
      WHEN (OLD.manifest_id='${manifest}'::uuid) EXECUTE FUNCTION archive_finish_slow_chunk()`)
    try {
      const failed=await tick()
      expect(failed).toMatchObject({stage:'archive_chunks',sqlstate:'57014',page_size:25,
        wait_sample:{status:'active',wait_event_type:'Timeout',wait_event:'PgSleep'}})
      expect(failed.backend_pid).toBeGreaterThan(0)
      expect(failed.elapsed_ms).toBeGreaterThanOrEqual(950)
      expect(failed.remaining_ms).toBeLessThanOrEqual(1050)
      expect(failed.remaining_ms).toBeGreaterThanOrEqual(0)
      expect(failed).not.toHaveProperty('removed')
      expect(JSON.stringify(failed)).not.toContain(sid)
      expect(JSON.stringify(failed)).not.toContain(manifest)
      expect((await pool.query(`SELECT page_size, next_attempt_at>now() AS delayed
        FROM session_lifecycle_purge_progress JOIN session_lifecycle_jobs USING(operation_id)
        WHERE operation_id=$1`,[job])).rows[0]).toEqual({page_size:12,delayed:true})
      expect(await counts()).toEqual({chunks:127,objects:25,receipts:0})
      const resumed=await tick()
      expect(resumed).toMatchObject({stage:'archive_chunks',reason:'purge_page_pending',page_size:12,removed:12,
        wait_sample:{status:'active',wait_event_type:'Timeout',wait_event:'PgSleep'}})
      expect(resumed.elapsed_ms).toBeGreaterThanOrEqual(550)
      expect(await counts()).toEqual({chunks:115,objects:37,receipts:0})
      expect((await pool.query(`SELECT result FROM session_lifecycle_attempts WHERE operation_id=$1
        AND result->>'sqlstate'='57014'`,[job])).rows).toEqual([{result:failed}])
    } finally {
      await pool.query('DROP FUNCTION archive_finish_slow_chunk() CASCADE')
    }
    // A prior object collection may already cover the entire last page.
    await pool.query(`INSERT INTO session_archive_object_deletions
      (storage_namespace,object_key,user_id,session_id,state,deletion_subject_session_id)
      SELECT $4::text,object_key,$2,$4,'deleted',$1 FROM session_archive_chunks
      WHERE manifest_id=$3 AND ordinal>=151`, [sid,owner,manifest,oldName])
    for(let left=115;left>0;left-=12)
      expect(await tick()).toMatchObject({stage:'archive_chunks',page_size:12,removed:Math.min(left,12)})
    expect(await counts()).toEqual({chunks:0,objects:152,receipts:0})
    expect((await pool.query(`SELECT count(*)::int AS n FROM session_archive_object_deletions
      WHERE deletion_subject_session_id=$1 AND state='deleted'`, [sid])).rows[0].n).toBe(2)
    // Inspect the same four-column key-share probe in the worker's actual
    // transaction, including when the local table is small enough to scan.
    await pool.query(`CREATE FUNCTION archive_finish_probe_plan() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE plan jsonb; BEGIN
        EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 FROM ONLY events e WHERE body_manifest_id=$1
          AND body_owner_user_id=$2 AND body_session_id=$3 AND body_activity_epoch=$4 FOR KEY SHARE OF e'
          INTO plan USING OLD.manifest_id,OLD.user_id,OLD.session_id,OLD.activity_epoch;
        IF NOT jsonb_path_exists(plan,'$.** ? (@."Node Type" == "Index Scan")') THEN
          RAISE EXCEPTION 'expected indexed manifest reference check: %',plan;
        END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER archive_finish_probe_plan BEFORE DELETE ON session_archive_manifests FOR EACH ROW
      WHEN (OLD.manifest_id='${manifest}'::uuid) EXECUTE FUNCTION archive_finish_probe_plan()`)
    try {
      expect(await tick()).toMatchObject({stage:'archive_manifest',reason:'purge_page_pending'})
    } finally {
      await pool.query('DROP FUNCTION archive_finish_probe_plan() CASCADE')
    }
    expect((await pool.query('SELECT 1 FROM session_archive_manifests WHERE manifest_id=$1',[manifest])).rowCount).toBe(0)
    expect(await tick()).toMatchObject({reason:'external_cleanup_pending'})
    expect(await counts()).toEqual({chunks:0,objects:152,receipts:1})
    expect((await pool.query('SELECT 1 FROM session_archive_manifests WHERE manifest_id=$1',[foreign])).rowCount).toBe(1)
    expect((await pool.query('SELECT DISTINCT session_id FROM session_archive_object_deletions WHERE deletion_subject_session_id=$1',[sid])).rows)
      .toEqual([{session_id:oldName}])
  },30000)
})

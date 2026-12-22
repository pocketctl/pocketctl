import {it,expect} from 'vitest'
import pg from 'pg'
import {installMaintenance} from '../ops/storage-maintenance-schema.js'
import {runMaintenance} from '../ops/storage-maintenance.js'

it.skipIf(process.env.RUN_POSTGRES_INTEGRATION!=='1')('commits progress with work, fences peers, rolls back failure and respects pause after restart',async()=>{
  const url=new URL(process.env.TEST_DATABASE_URL!)
  if(url.hostname!=='127.0.0.1'||url.pathname!=='/pocketctl_personal_usage_test')throw Error('isolated database only')
  const pool=new pg.Pool({connectionString:url.href,max:2})
  const tick=()=>({generation:'test',readyAt:1,sampledAt:Date.now()-50,cpu:1,pool:1,oldest:0,oldestLimit:10,p95:1,p95Limit:10,wal:1,walLimit:10,free:100,freeFloor:10})
  const due=()=>pool.query("UPDATE storage_maintenance_control SET paused=false, generation='test', last_sample=now(), healthy_since=now()-interval '10 minutes',next_run_at=now()")
  const success=async()=>({count:1,cursor:{last:2},phase:'verified',done:true})
  try {
    await installMaintenance(pool)
    await pool.query("DELETE FROM maintenance_job_progress WHERE generation='fixture'; UPDATE storage_maintenance_control SET paused=true")
    await pool.query("INSERT INTO maintenance_job_progress(job_kind,scope_key,generation,status) VALUES('usage','1','fixture','ready')")
    expect(await runMaintenance(pool,tick(),success)).toBe('paused')
    await due()
    expect(await runMaintenance(pool,tick(),async db=>{
      await db.query("UPDATE maintenance_job_progress SET verified_count=42 WHERE generation='fixture'")
      throw Error('after write')
    })).toBe('retry')
    const get=async()=> (await pool.query("SELECT * FROM maintenance_job_progress WHERE generation='fixture'")).rows[0]
    expect(await get()).toMatchObject({verified_count:'0',attempts:1,cursor:{},page_size:64})
    await due()
    await pool.query("UPDATE maintenance_job_progress SET next_run_at=now() WHERE generation='fixture'")
    let peer=''
    expect(await runMaintenance(pool,tick(),async()=>{
      peer=await runMaintenance(pool,tick(),success)
      return success()
    })).toBe('done')
    expect(peer).toBe('busy')
    expect(await get()).toMatchObject({verified_count:'1',attempts:0,cursor:{last:2},status:'done'})
    await installMaintenance(pool)
    expect((await get()).status).toBe('done')
    await pool.query(`INSERT INTO maintenance_job_progress(job_kind,scope_key,generation,status,cursor) VALUES
       ('usage','42','fixture','ready','{"continuous":true,"days":365}'),
       ('retirement','global','fixture','ready','{}')`)
    await due()
    const advance=async()=>({...await success(),done:false,cursor:{continuous:true,days:365}})
    expect(await runMaintenance(pool,tick(),advance,'retirement','fixture')).toBe('advanced')
    // Offline cooldown cannot consume the reserved usage slot.
    expect(await runMaintenance(pool,tick(),advance,'usage','fixture')).toBe('advanced')
    await pool.query("UPDATE maintenance_job_progress SET next_run_at=now() WHERE generation='fixture'")
    expect(await runMaintenance(pool,tick(),advance,'usage','fixture')).toBe('cooldown')
    expect(await runMaintenance(pool,tick(),advance,'retirement','fixture')).toBe('cooldown')
    await pool.query("UPDATE storage_maintenance_control SET usage_next_run_at='-infinity'")
    // A timed out scan aborts its savepoint, never the queue or the worker.
    expect(await runMaintenance(pool,tick(),advance,'usage','fixture',async db=>{
      await db.query('SELECT pg_sleep(0.6)')
      throw Error('scan should have timed out')
    })).toBe('advanced')
    await pool.query("UPDATE storage_maintenance_control SET paused=true")
    expect(await runMaintenance(pool,tick(),advance,'usage','fixture')).toBe('paused')
    // An older installation has just one clock until the explicit migration.
    await pool.query("ALTER TABLE storage_maintenance_control DROP COLUMN usage_next_run_at")
    try{
      await due()
      await pool.query("UPDATE maintenance_job_progress SET next_run_at=now() WHERE generation='fixture'")
      expect(await runMaintenance(pool,tick(),advance,'retirement','fixture')).toBe('advanced')
      expect(await runMaintenance(pool,tick(),advance,'usage','fixture')).toBe('cooldown')
    }finally{await installMaintenance(pool)}
  }finally{
    await pool.query("DELETE FROM maintenance_job_progress WHERE generation='fixture'; UPDATE storage_maintenance_control SET paused=true")
    await pool.end()
  }
})

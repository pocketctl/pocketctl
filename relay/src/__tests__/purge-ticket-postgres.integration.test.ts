import type pg from 'pg'
import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest'
import { lifecycleTestPool } from './session-lifecycle-test-database.js'
import { initDB } from '../db.js'
import { withPurgeTicket } from '../session-lifecycle/purge-pressure.js'

const suite=process.env.RUN_SESSION_LIFECYCLE_POSTGRES==='1'?describe:describe.skip
suite('shared purge pressure ticket',()=>{
  let pool:pg.Pool
  beforeAll(async()=>{pool=await lifecycleTestPool();await initDB(pool)})
  beforeEach(async()=>{
    await pool.query("UPDATE session_lifecycle_purge_control SET paused=false,next_page_at='-infinity',foreground_busy_until='-infinity',ticket=NULL")
    await pool.query('TRUNCATE event_inbox CASCADE')
  })
  afterAll(async()=>{await pool?.end()})

  it('a live pause or ACK cooldown prevents new work, including across pool clients',async()=>{
    await pool.query("UPDATE session_lifecycle_purge_control SET paused=true")
    expect(await withPurgeTicket(pool,async()=>{throw Error('ran paused purge')})).toBe(false)
    await pool.query("UPDATE session_lifecycle_purge_control SET paused=false, foreground_busy_until=now()+interval '1 minute'")
    expect(await withPurgeTicket(pool,async()=>{throw Error('ignored ACK pressure')})).toBe(false)
  })
  it('allows only one live ticket and accounts its duty cycle after release',async()=>{
    let leave!:()=>void,entered!:()=>void
    const inside=new Promise<void>(resolve=>{entered=resolve})
    const blocked=new Promise<void>(resolve=>{leave=resolve})
    const first=withPurgeTicket(pool,async()=>{entered();await blocked})
    try{
      await inside
      expect(await withPurgeTicket(pool,async()=>{throw Error('overlapping purge')})).toBe(false)
      await new Promise(resolve=>setTimeout(resolve,35))
    }finally{leave()}
    expect(await first).toBe(true)
    expect(await withPurgeTicket(pool,async()=>{throw Error('ignored shared duty limit')})).toBe(false)
  })
})

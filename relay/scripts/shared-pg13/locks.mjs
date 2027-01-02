// Two independent transactions in the private fixture only.
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
const root = resolve(process.argv[2])
const pg = createRequire(root + '/package.json')('pg')
const { initDB } = await import(root + '/dist/db.js')
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  options: '-c search_path=public,pg_catalog,shared -c lock_timeout=2s',
  max: 2,
})
const holder = await pool.connect()
try {
  await holder.query('BEGIN')
  await holder.query('LOCK TABLE public.session_watch_terminals IN ACCESS SHARE MODE')
  const outcome = assert.rejects(initDB(pool), { code: '55P03' })
  let blocked = false
  for (let i = 0; i < 100 && !blocked; i++) {
    const { rows } = await holder.query(`SELECT 1 FROM pg_locks
      WHERE relation='public.session_watch_terminals'::regclass AND NOT granted
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)
    blocked = rows.length > 0
    if (!blocked) await wait(25)
  }
  await outcome
  assert.ok(blocked)
  console.log('initDB blocked by reader, 55P03')
} finally {
  await holder.query('ROLLBACK')
  holder.release()
  await pool.end()
}

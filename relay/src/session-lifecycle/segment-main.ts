import pg from 'pg'
import { sessionLifecycleConfig } from './config.js'
import { createConfiguredArchiveStorage } from '../session-history/runtime.js'
import { runSessionSegment } from './segment.js'

async function main() {
  const [mode,owner,sessionId,afterId,...rest] = process.argv.slice(2)
  if (!['preview','apply'].includes(mode) || !/^[1-9]\d*$/.test(owner) || !sessionId || rest.length)
    throw Error('usage: session:segment <preview|apply> <user-id> <session-id> [after-id]')
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw Error('DATABASE_URL required')
  const config = sessionLifecycleConfig()
  const write = mode === 'apply'
  if (write && (process.env.SESSION_SEGMENT_PILOT_OWNER !== owner ||
      !['production','development','test'].includes(process.env.NODE_ENV ?? '')))
    throw Error('segment_pilot_not_enabled')
  const storage = write ? createConfiguredArchiveStorage(config) : undefined
  if (write && !storage) throw Error('segment_storage_missing')
  const pool = new pg.Pool({connectionString,max:1,application_name:'session-segment-'+mode,
    options:write ? undefined : '-c default_transaction_read_only=on'})
  try {
    const result = await runSessionSegment(pool,config,{userId:Number(owner),sessionId,afterId},storage)
    console.log(JSON.stringify({mode,...result}))
  } finally {
    storage?.close?.()
    await pool.end()
  }
}
main().catch(error => {
  console.error(error instanceof Error && /^(usage:|segment_|invalid_segment_|DATABASE_URL)/.test(error.message)
    ? error.message : 'session_segment_failed')
  process.exitCode=1
})

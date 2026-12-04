import pg from 'pg'
import {afterAll, beforeAll, expect, test} from 'vitest'
import {installCompactDialogueIndexes} from '../shared-source/compact-dialogue-indexes.js'

const url = process.env.DIALOGUE_INDEX_TEST_DATABASE_URL
let pool: pg.Pool
let client: pg.PoolClient
let created = false
const stream = 'events_dialogue_stream'
const control = 'events_dialogue_control'

beforeAll(async () => {
  if (!url) return
  const target = new URL(url)
  if (!['localhost','127.0.0.1'].includes(target.hostname) || target.pathname !== '/dialogue_upgrade_test')
    throw new Error('dedicated local dialogue_upgrade_test database required')
  pool = new pg.Pool({connectionString: url})
  client = await pool.connect()
  await client.query(`CREATE TABLE public.events(id bigint PRIMARY KEY,session_id varchar NOT NULL,
    body_header jsonb NOT NULL, source_classification jsonb, event_type varchar NOT NULL)`)
  created = true
})
afterAll(async () => {
  try {
    if (created) await client.query('DROP TABLE public.events')
  } finally {
    client?.release()
    await pool?.end()
  }
})
async function inventory() {
  return (await client.query(`SELECT c.relname, c.oid::text, i.indnkeyatts AS keys, i.indisvalid AND i.indisready AS ready
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid='public.events'::regclass AND NOT i.indisprimary
    ORDER BY c.relname`)).rows
}
async function legacyDefinition(name: string) {
  const {rows} = await client.query('SELECT pg_get_indexdef($1::regclass) AS ddl', ['public.'+name])
  return (rows[0].ddl as string).replace(') WHERE ', ', id) WHERE ')
}

test.skipIf(!url)('installs fresh indexes, upgrades the old pair and resumes a partially completed swap', async () => {
  await installCompactDialogueIndexes(client)
  const fresh = await inventory()
  expect(fresh.map(r => [r.relname,r.keys,r.ready])).toEqual([[control,2,true],[stream,3,true]])
  const oldControl = await legacyDefinition(control)
  const oldStream = await legacyDefinition(stream)

  // The control swap already committed but its old file still needs to be dropped.
  await client.query(oldControl.replace('INDEX '+control+' ON', 'INDEX '+control+'_with_id_old ON'))
  // The stream build finished, but the legacy canonical name is still serving reads.
  await client.query(`ALTER INDEX public.${stream} RENAME TO ${stream}_compact_build`)
  await client.query(oldStream)
  const other = await pool.connect()
  try {
    await Promise.all([installCompactDialogueIndexes(client), installCompactDialogueIndexes(other)])
  } finally { other.release() }
  expect(await inventory()).toEqual(fresh)

  // A mismatching intermediate must never be promoted or removed.
  await client.query('DROP INDEX public.'+stream)
  await client.query(oldStream)
  await client.query(`CREATE INDEX ${stream}_compact_build ON public.events (id)`)
  await expect(installCompactDialogueIndexes(client)).rejects.toThrow('incompatible dialogue index candidate')
  expect((await inventory()).map(r => [r.relname,r.keys,r.ready])).toEqual([
    [control,2,true],[stream,4,true],[stream+'_compact_build',1,true],
  ])
  await client.query('DROP INDEX public.'+stream+'_compact_build')
  await installCompactDialogueIndexes(client)
  const final = await inventory()
  expect(final.map(r => [r.relname,r.keys,r.ready])).toEqual([[control,2,true],[stream,3,true]])
  await installCompactDialogueIndexes(client)
  expect(await inventory()).toEqual(final)
})

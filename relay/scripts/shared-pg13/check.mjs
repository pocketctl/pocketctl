import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
const root = resolve(process.argv[2])
const pg = createRequire(root + '/package.json')('pg')
const load = (file) => import(root + '/dist/' + file + '.js')
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 })
try {
  const { prepareRelaySchema } = await load('schema-runtime')
  assert.equal(
    await prepareRelaySchema(
      pool,
      () => {
        throw Error('unexpected DDL')
      },
      'verify',
    ),
    'verify',
  )
  const { readSessionTransportConsumerPolicy } = await load('shared-source/consumer-policy')
  const policy = await readSessionTransportConsumerPolicy(pool, 1)
  assert.equal(policy.bodyRequired, true)
  const c = (await pool.query('select * from shared.memory_source_contract')).rows[0]
  for (const name of [
    'version',
    'input_start_version',
    'header_version',
    'team_capture_version',
    'session_capture_version',
    'control_capture_version',
    'control_version',
    'team_semantic_capture_version',
    'mode_version',
    'processing_pin_version',
    'delivery_privacy_capture_version',
    'distribution_version',
    'delivery_source_set_capture_version',
    'consumer_version',
  ])
    assert.equal(c[name], 1, name)
  assert.equal(c.shadow_version, 0)
  assert.equal(c.capture_version, 2)
  assert.equal(
    (await pool.query('select retirement_format from native_input_start_contract')).rows[0].retirement_format,
    1,
  )
  assert.equal(
    (await pool.query('select codex_components_version from usage_analytics_state')).rows[0]
      .codex_components_version,
    1,
  )
  console.log('shared verify + consumer + retirement OK')
} finally {
  await pool.end()
}

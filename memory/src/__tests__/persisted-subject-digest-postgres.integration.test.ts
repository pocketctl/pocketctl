import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { createGenerationRunRepository } from '../generation/repository.js'
import { contextGenerationPredicate } from '../migrations/shared-forward/paged-cleanup-operational.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const enabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')
const testDatabase = 'pocketctl_durable_ingress_test'

test.runIf(enabled)('reuses legacy context reservations and locates both digests for cleanup', async () => {
  const url = new URL(databaseUrl!)
  if (!['postgresql:', 'postgres:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username !== testDatabase || url.pathname !== '/' + testDatabase || url.searchParams.has('options')) {
    throw new Error('isolated durable ingress test database required')
  }
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const identity = (await client.query('SELECT current_database() AS db, current_user AS role')).rows[0]
    expect(identity).toEqual({ db: testDatabase, role: testDatabase })
    await client.query(`
      CREATE TEMP TABLE memory_generation_runs (
        run_id uuid PRIMARY KEY, installation_id uuid, operation text, subject_kind text, subject_key_hash bytea,
        input_digest bytea, effective_policy_hash bytea, state text, output_kind text, output_id uuid,
        UNIQUE(installation_id,operation,subject_kind,subject_key_hash,input_digest,effective_policy_hash)
      );
      CREATE TEMP TABLE memory_generation_run_policies(run_id uuid,ordinal int,policy_version_id uuid);
    `)
    const repo = createGenerationRunRepository(client as unknown as pg.Pool)
    const session = 'context-session'
    const input = {
      installationId: randomUUID(), operation: 'compile_context' as const, subjectKind: 'session',
      subjectKeyHash: createHash('sha256').update(session).digest(),
      legacySubjectKeyHash: createHash('md5').update(session).digest(),
      inputDigest: Buffer.from('previous'), effectivePolicyHash: Buffer.from('policy'),
    }
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'false')
    const legacy = await repo.reserve(input)
    expect(legacy.owner).toBe(true)
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'true')
    expect(await repo.reserve(input)).toMatchObject({ owner: false, runId: legacy.runId })
    const currentInput = { ...input, inputDigest: Buffer.from('current') }
    const current = await repo.reserve(currentInput)
    expect(current.owner).toBe(true)
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'false')
    expect(await repo.reserve(currentInput)).toMatchObject({ owner: false, runId: current.runId })
    const found = await client.query(`SELECT run_id FROM memory_generation_runs t WHERE ${contextGenerationPredicate()}`, [input.installationId, session])
    expect(new Set(found.rows.map(row => row.run_id))).toEqual(new Set([legacy.runId, current.runId]))
  } finally {
    vi.unstubAllEnvs()
    await client.end()
  }
})

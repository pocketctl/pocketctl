import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { eventIngressDigests, subagentUsageDigests } from '@pocketctl/session-source'
import { insertEvent, persistEventWithEffect, persistFreshLiveContent, persistReplayContentBatch, recordSubagentUsageInTransaction } from '../db.js'
import { assertDurableIngressTestDatabase, durableIngressTestDatabaseConfig } from './durable-ingress-test-db.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const enabled = Boolean(databaseUrl && process.env.RUN_POSTGRES_INTEGRATION === '1')

test.runIf(enabled)('finds either persisted digest and counts each event and child usage once', async () => {
  durableIngressTestDatabaseConfig(databaseUrl!)
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    await assertDurableIngressTestDatabase(client, databaseUrl!)
    await client.query(`
      CREATE TEMP TABLE events(
        id bigserial PRIMARY KEY, session_id varchar(64), event_type varchar(64), payload jsonb,
        event_hash varchar(32), user_id int, owner_retired boolean DEFAULT false,
        effect_status text DEFAULT 'none', effect_step int DEFAULT 0, logical_source_session_id text,
        UNIQUE(session_id,event_hash)
      );
      CREATE TEMP TABLE subagent_usage_seen(daemon_id varchar(64),usage_hash char(16),seq bigint,agent_id text,PRIMARY KEY(daemon_id,usage_hash));
      CREATE TEMP TABLE subagents(parent_session_id text,agent_id text,token_in bigint,token_out bigint,
        token_cache bigint,token_cache_create bigint,updated_at timestamptz,PRIMARY KEY(parent_session_id,agent_id));
    `)
    const pool = client as unknown as pg.Pool
    const tx = client as unknown as pg.PoolClient
    const old = { event_id: 'previous' }
    const current = { event_id: 'current' }
    const type = 'agent_text'
    const member = (payload: { event_id: string }) => ({ eventType: type, payload, userId: 7 })
    const usage = { daemonId: 'test', eventId: 'child-1', parentSessionId: 'session', agentId: 'child',
      inputTokens: 5, outputTokens: 3, cacheRead: 0, cacheCreate: 0 }
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'false')
    const oldId = (await persistEventWithEffect(pool, 'session', type, old, 1, 7)).rowID
    expect(await recordSubagentUsageInTransaction(client, usage)).toBe(true)
    await client.query("UPDATE events SET effect_status='completed' WHERE id=$1",[oldId])
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'true')
    expect(await insertEvent(pool, 'session', type, old)).toBe(0)
    expect(await persistEventWithEffect(pool, 'session', type, old, 1, 7)).toMatchObject({
      rowID: oldId, inserted: false, completed: true,
    })
    expect((await persistReplayContentBatch(client, 'session', [member(old), member(old)])).map(e => e.rowID))
      .toEqual([oldId, oldId])
    await expect(persistFreshLiveContent(tx, 'session', [member(old)])).rejects.toThrow('canonical replay')
    const [currentId] = await persistFreshLiveContent(tx, 'session', [member(current)])
    expect(currentId).not.toBe(oldId)
    expect(await recordSubagentUsageInTransaction(client, usage)).toBe(false)
    const newUsage = { ...usage, eventId: 'child-2' }
    expect(await recordSubagentUsageInTransaction(client, newUsage)).toBe(true)
    vi.stubEnv('POCKETCTL_PERSISTED_DIGEST_V2', 'false')
    expect(await recordSubagentUsageInTransaction(client, newUsage)).toBe(false)
    expect(await insertEvent(pool, 'session', type, current)).toBe(0)
    const events = (await client.query('SELECT event_hash FROM events ORDER BY id')).rows.map(r => r.event_hash)
    expect(events).toEqual([eventIngressDigests('session:agent_text:event:previous')[1], eventIngressDigests('session:agent_text:event:current')[0]])
    const keys = (await client.query('SELECT usage_hash FROM subagent_usage_seen')).rows.map(r => r.usage_hash)
    expect(new Set(keys)).toEqual(new Set([subagentUsageDigests('session:child:event:child-1')[1], subagentUsageDigests('session:child:event:child-2')[0]]))
    expect((await client.query('SELECT token_in FROM subagents')).rows[0].token_in).toBe('10')
  } finally {
    vi.unstubAllEnvs()
    await client.end()
  }
})

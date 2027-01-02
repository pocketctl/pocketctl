import pg from 'pg'
import { beforeAll, afterAll, describe, test, expect } from 'vitest'
import { initDB } from '../db.js'
import { approvalIndexesReady, prepareApprovalIndexes } from '../team/approval-history-indexes.js'
import { chatIndexesReady, prepareChatIndexes } from '../team/chat-schema.js'
import { initTeamSchema } from '../team/schema.js'

const enabled = process.env.RUN_POSTGRES_INTEGRATION === '1' && process.env.TEST_DATABASE_URL
;(enabled ? describe : describe.skip)('Team v2 forward migration (PostgreSQL)', () => {
  let pool: pg.Pool
  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/team_relay_test' || url.username !== 'team_relay_test') throw new Error('isolated Team database required')
    pool = new pg.Pool({ connectionString: url.toString() })
    await initDB(pool)
  }, 30000)
  afterAll(async () => { await pool?.end() })

  test('adds nullable frozen config and unresolved bindings without rewriting old budgets', async () => {
    await initTeamSchema(pool)
    await initTeamSchema(pool)
    const columns = (await pool.query(`SELECT table_name, column_name, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('collaboration_session_agent_bindings','collaboration_calls','collaboration_runs')`)).rows
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({table_name:'collaboration_session_agent_bindings',column_name:'config_status',column_default: "'unresolved'::character varying"}),
      expect.objectContaining({table_name:'collaboration_calls',column_name:'requested_config',column_default:null}),
      expect.objectContaining({table_name:'collaboration_runs',column_name:'max_rounds'}),
    ]))
    const tables = (await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'`)).rows.map(r => r.tablename)
    expect(tables).toEqual(expect.arrayContaining(['team_activity_receipts','team_event_journal','team_event_cursors','team_read_positions','team_private_interaction_links']))
  })

  test('requires valid prebuilt chat indexes on populated history', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      expect((await client.query(`SELECT ${chatIndexesReady} AS ready`)).rows[0].ready).toBe(true)
      const user = (await client.query("INSERT INTO users(email,password_hash,team_enabled) VALUES ('chat-index@example.test','x',true) RETURNING id")).rows[0].id
      await client.query("INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES ('index-team','schema',$1)",[user])
      await client.query("INSERT INTO collaboration_sessions(team_session_id,team_id,creator_user_id,title) VALUES ('index-session','index-team',$1,'schema')",[user])
      await client.query("INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content) VALUES ('index-event','index-session',1,'system','public')")
      await client.query('DROP INDEX idx_team_event_request')
      expect((await client.query(`SELECT ${chatIndexesReady} AS ready`)).rows[0].ready).toBe(false)
      await client.query('SAVEPOINT missing')
      await expect(prepareChatIndexes(client,true)).rejects.toThrow('outside the schema transaction')
      await client.query('ROLLBACK TO SAVEPOINT missing')
      await client.query('CREATE INDEX idx_team_event_request ON collaboration_events(request_id)')
      await expect(prepareChatIndexes(client)).rejects.toThrow('Incompatible or unfinished')
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  test.each([
    ['idx_team_interaction_live_calls', 'dispatched'],
    ['idx_team_interaction_request_hash', 'approval_resolved'],
  ])('accepts the pg_dump round trip but rejects predicate drift for %s', async (name, value) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const definition = async (): Promise<string> =>
        (await client.query('SELECT pg_get_indexdef($1::regclass) AS ddl', [name])).rows[0].ddl
      const ready = async () => (await client.query(`SELECT ${approvalIndexesReady} AS ready`)).rows[0].ready
      const original = await definition()
      await client.query(`DROP INDEX public.${name}`)
      await client.query(original)
      const restored = await definition()
      expect(await ready()).toBe(true)
      await prepareApprovalIndexes(client, true)
      expect(await definition()).toBe(restored)

      expect(restored).toContain(`'${value}'`)
      await client.query(`DROP INDEX public.${name}`)
      await client.query(restored.replace(`'${value}'`, "'unexpected'"))
      expect(await ready()).toBe(false)
      await expect(prepareApprovalIndexes(client)).rejects.toThrow('Incompatible or unfinished')
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  test('rejects missing and mismatched private receipt indexes before a populated migration', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      expect((await client.query(`SELECT ${approvalIndexesReady} AS ready`)).rows[0].ready).toBe(true)
      const user = (await client.query("INSERT INTO users(email,password_hash) VALUES ('index2@example.test','x') RETURNING id")).rows[0].id
      await client.query("INSERT INTO daemons(daemon_id,hostname,user_id) VALUES ('index-d','test',$1)",[user])
      await client.query("INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,status) VALUES ('index-s','index-d',$1,'codex','idle')",[user])
      await client.query("INSERT INTO events(session_id,event_type,payload) VALUES ('index-s','question_resolved','{}')")
      await client.query('DROP INDEX idx_team_interaction_question_hash')
      expect((await client.query(`SELECT ${approvalIndexesReady} AS ready`)).rows[0].ready).toBe(false)
      await client.query('SAVEPOINT missing')
      await expect(prepareApprovalIndexes(client,true)).rejects.toThrow('outside the schema transaction')
      await client.query('ROLLBACK TO SAVEPOINT missing')
      await client.query('CREATE INDEX idx_team_interaction_question_hash ON events(session_id)')
      await expect(prepareApprovalIndexes(client)).rejects.toThrow('Incompatible or unfinished')
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  test('journal captures all committed event kinds and never survives event rollback', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const user = (await client.query(`INSERT INTO users(email,password_hash,team_enabled) VALUES ('schema-v2@example.test','x',true) RETURNING id`)).rows[0].id
      await client.query(`INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES ('schema-v2-team','schema',$1)`,[user])
      await client.query(`INSERT INTO collaboration_sessions(team_session_id,team_id,creator_user_id,title) VALUES ('schema-v2-session','schema-v2-team',$1,'schema')`,[user])
      await client.query(`INSERT INTO collaboration_events(event_id,team_session_id,event_seq,kind,content) VALUES ('schema-v2-event','schema-v2-session',1,'system','public')`)
      expect((await client.query(`SELECT event_id FROM team_event_journal WHERE team_session_id='schema-v2-session'`)).rows).toEqual([{event_id:'schema-v2-event'}])
      await client.query('ROLLBACK')
      expect((await pool.query(`SELECT 1 FROM team_event_journal WHERE event_id='schema-v2-event'`)).rowCount).toBe(0)
    } finally { await client.query('ROLLBACK'); client.release() }
  })
})

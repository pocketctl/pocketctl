import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { initDB, listSessionsWithChildren, upsertSession } from '../db.js'
import { EventMaterializer } from '../materialization/event-materializer.js'

const connectionString = process.env.TEST_DATABASE_URL
const enabled = connectionString && process.env.RUN_POSTGRES_INTEGRATION === '1'

describe.skipIf(!enabled)('Codex subagent listing', () => {
  const pool = new pg.Pool({ connectionString })
  const materializer = new EventMaterializer({ pool })
  const daemonId = randomUUID()
  let userId: number

  beforeAll(async () => {
    const database = await pool.query('SELECT current_database() AS name')
    if (!database.rows[0].name.includes('test')) throw new Error('test database required')
    await initDB(pool)
    const user = await pool.query(
      "INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id",
      [daemonId + '@test.invalid'],
    )
    userId = user.rows[0].id
    await pool.query("INSERT INTO daemons(daemon_id,hostname,user_id) VALUES($1,'fixture',$2)", [daemonId, userId])
  })
  afterAll(() => pool.end())

  function discover(sessionId: string, childId?: string, deferEffects = false) {
    const type = childId ? 'subagent_discovered' : 'session_discovered'
    return materializer.materialize({
      inboxId: 0, userId, daemonId, sessionId, eventType: type, context: { hostname: 'fixture' },
      payload: {
        type, session_id: sessionId, agent: 'codex', event_id: randomUUID(),
        ...(childId
          ? { agent_id: childId, root_session_id: sessionId, is_subagent: true, subagent_type: 'codex' }
          : { source: 'terminal', control_mode: 'managed' }),
      },
    }, undefined, { deferEffects })
  }

  test('relation first, session first and concurrent discovery list each child only under its parent', async () => {
    const parent = randomUUID()
    const children = [randomUUID(), randomUUID(), randomUUID()]
    await discover(parent)
    await discover(parent, children[0])
    await discover(children[0])
    await discover(children[1])
    await discover(parent, children[1])
    await Promise.all([discover(parent, children[2]), discover(children[2])])
    await discover(children[1])

    const list = await listSessionsWithChildren(pool, userId)
    expect(list.filter(row => children.includes(row.session_id))).toEqual([])
    const nested = list.find(row => row.session_id === parent)?.children
    expect(nested.map((child: { agentId: string }) => child.agentId).sort()).toEqual([...children].sort())
    const rows = await pool.query(
      'SELECT parent_session_id,root_session_id FROM sessions WHERE session_id=ANY($1::varchar[])', [children],
    )
    expect(rows.rows).toEqual(children.map(() => ({ parent_session_id: parent, root_session_id: parent })))
  })

  test('concurrent deferred effects also serialize the relationship and the independent session row', async () => {
    const parent = randomUUID()
    const child = randomUUID()
    await discover(parent)
    const events = await Promise.all([discover(parent, child, true), discover(child, undefined, true)])
    await Promise.all(events.map(event => event.applyEffects!()))
    await Promise.all(events.map(event => event.finalizeEffect!()))
    const list = await listSessionsWithChildren(pool, userId)
    expect(list.some(row => row.session_id === child)).toBe(false)
    expect(list.find(row => row.session_id === parent)?.children).toMatchObject([{ agentId: child }])
  })

  test('live delivery refreshes the parent when an old daemon announces its child', async () => {
    const parent = randomUUID()
    const child = randomUUID()
    await discover(parent)
    const relation = await discover(parent, child)
    for (const deferred of [false, true]) {
      const duplicate = await discover(child, undefined, deferred)
      await duplicate.applyEffects?.()
      await duplicate.finalizeEffect?.()
      expect(duplicate.deliveries.map(d => [d.audience, d.type, d.payload.session_id])).toEqual([
        ['user', 'session_organization_changed', parent],
      ])
    }
    expect(relation.deliveries.map(d => [d.audience, d.type])).toEqual([
      ['session', 'subagent_discovered'], ['user', 'session_organization_changed'],
    ])
  })

  test('upgrade repairs a legacy duplicate without relinking another host or changing usage or history', async () => {
    const parent = randomUUID()
    const child = randomUUID()
    const otherHost = randomUUID()
    const otherChild = randomUUID()
    await pool.query("INSERT INTO daemons(daemon_id,hostname,user_id) VALUES($1,'other',$2)", [otherHost, userId])
    for (const [id, host] of [[parent, daemonId], [child, daemonId], [otherChild, otherHost]]) {
      await upsertSession(pool, id, host, 'codex', '/repo', 'idle', undefined, 'terminal', undefined, userId)
    }
    await pool.query(
      `INSERT INTO subagents(parent_session_id,agent_id,kind,token_in)
       VALUES($1,$2,'codex_subagent',37),($1,$3,'codex_subagent',0)`, [parent, child, otherChild],
    )
    await pool.query("INSERT INTO events(session_id,event_type,payload,user_id) VALUES($1,'agent_text','{}',$2)", [child, userId])
    await initDB(pool)
    await initDB(pool)

    const repaired = await pool.query('SELECT is_subagent,parent_session_id,root_session_id FROM sessions WHERE session_id=$1', [child])
    expect(repaired.rows[0]).toEqual({ is_subagent: true, parent_session_id: parent, root_session_id: parent })
    const other = await pool.query('SELECT is_subagent FROM sessions WHERE session_id=$1', [otherChild])
    expect(other.rows[0].is_subagent).toBe(false)
    const usage = await pool.query('SELECT token_in FROM subagents WHERE parent_session_id=$1 AND agent_id=$2', [parent, child])
    expect(usage.rows[0].token_in).toBe('37')
    const history = await pool.query('SELECT id FROM events WHERE session_id=$1', [child])
    expect(history.rowCount).toBe(1)
  })
})

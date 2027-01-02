import Fastify from 'fastify'
import pg from 'pg'
import { expect, test, vi } from 'vitest'
import { registerPersonalBoard } from './personal-routes.js'

const auth = vi.hoisted(() => ({ actor: vi.fn(), personalBoardScope: vi.fn() }))
vi.mock('../pilot/routes.js', () => auth)
const url = '/api/pilot/board/personal'
test('no rows on missing or changed authority or account, even after SQL', async () => {
  const app = Fastify()
  const query = vi.fn(async () => ({ rows: [{ title: 'private' }] }))
  registerPersonalBoard(app, { query } as unknown as pg.Pool)
  const scope = { hosts: ['a'], sources: ['terminal'], revision: 'one' }
  for (const change of ['absent', 'expired', 'switched', 'empty']) {
    auth.actor
      .mockReset()
      .mockResolvedValueOnce(1)
      .mockResolvedValue(change === 'switched' ? 2 : 1)
    auth.personalBoardScope
      .mockReset()
      .mockResolvedValueOnce(
        change === 'absent' ? null : change === 'empty' ? { ...scope, hosts: [] } : scope,
      )
      .mockResolvedValue(null)
    const res = await app.inject({ url })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain('private')
    expect(res.headers['cache-control']).toContain('no-store')
    if (change === 'expired') expect(auth.personalBoardScope.mock.calls[1][2]).toBe(scope)
  }
  expect(query).toHaveBeenCalledTimes(2)
  await app.close()
})

const db = process.env.BOARD_SCOPE_TEST_URL
test.skipIf(!db)(
  'PG: filter before LIMIT, no count, no spill from a third host, another source or account',
  async () => {
    const target = new URL(db!)
    expect(target.hostname).toBe('127.0.0.1')
    expect(target.port).toBe('59333')
    expect(target.pathname).toMatch(/^\/r56_[a-z0-9_]+$/)
    const pool = new pg.Pool({ connectionString: db })
    const app = Fastify()
    try {
      expect((await pool.query("select to_regclass('public.users') is null as fresh")).rows[0].fresh).toBe(
        true,
      )
      const { initDB } = await import('../db.js')
      await initDB(pool)
      await pool.query(`
    insert into users(email,password_hash) values ('first@example.invalid','x'),('other@example.invalid','x');
    insert into daemons(daemon_id,user_id) values ('a',1),('b',1),('private-host',1),('foreign',2);
    insert into sessions(session_id,daemon_id,user_id,source,title,agent_type,cwd) values
     ('main','a',1,'terminal','first','codex','private-dir'),('review','b',1,'daemon','second','codex','private-dir'),
     ('private-source','a',1,'observer','private-title','codex',null),('private-owner','foreign',2,'terminal','private-other','codex',null);
    insert into sessions(session_id,daemon_id,user_id,source,title,last_activity_at)
     select 'private-'||i,'private-host',1,'daemon','private-title',now()+interval '1 day' from generate_series(1,105) i;
    insert into sessions(session_id,daemon_id,user_id,source,archived_at,is_subagent) values
     ('private-archived','b',1,'daemon',now(),false),('private-child','b',1,'daemon',null,true);
  `)
      registerPersonalBoard(app, pool)
      const read = async (hosts: string[], sources = ['terminal', 'daemon']) => {
        auth.actor.mockReset().mockResolvedValue(1)
        auth.personalBoardScope.mockReset().mockResolvedValue({ hosts, sources, revision: 'one' })
        const res = await app.inject({ url: url + '?userId=2&daemon_id=private-host' })
        expect(res.statusCode).toBe(200)
        return res.json()
      }
      const both = await read(['a', 'b', 'foreign'])
      expect(JSON.stringify(both)).not.toContain('private')
      expect(Object.keys(both).sort()).toEqual(['has_more', 'revision', 'sessions', 'userId'])
      expect(both.has_more).toBe(false)
      expect(both.sessions.map((s: any) => s.session_id).sort()).toEqual(['main', 'review'])
      expect((await read(['a', 'b'], ['terminal'])).sessions).toHaveLength(1)
      expect((await read(['b'])).sessions.map((s: any) => s.session_id)).toEqual(['review'])
      const all = await read(['a', 'b', 'private-host'])
      expect(all.sessions).toHaveLength(100)
      expect(all.has_more).toBe(true)
      await pool.query("update sessions set content_state='deleted' where session_id='main'")
      expect((await read(['a'])).sessions).toEqual([])
    } finally {
      await app.close()
      await pool.end()
    }
  },
  60000,
)

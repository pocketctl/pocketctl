import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { InboxRepository } from '../ingress/inbox-repository.js'
import Fastify from 'fastify'
import sharp from 'sharp'
import { registerFileRoutes } from '../session-files/routes.js'
import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, test, expect } from 'vitest'
import { initDB, renameOwnedDaemonSession } from '../db.js'
import { validateFile, inspectContent, staticHTML } from '../session-files/content.js'
import { SessionFiles } from '../session-files/service.js'
import { publicEvents, publicText } from '../session-share/public.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
function metadata(s = 'hello', generation = 1, name = 'file.md') {
  return {
    name,
    generation,
    generatedAt: new Date().toISOString(),
    fileId: sha(name),
    pathHashes: [sha('./' + name)],
    turnId: 'turn',
    size: Buffer.byteLength(s),
    sha256: sha(s),
    format: 'markdown',
  }
}

test('deny source, paths, malformed image, secrets past 1 MiB and active HTML', async () => {
  for (const name of ['file.ts', '../file.md', 'secret.js\0.md', 'folder/file.md']) {
    expect(() => validateFile(metadata('x', 1, name))).toThrow()
  }
  const secret = 'a'.repeat(1100000) + '\npassword=private12345'
  await expect(inspectContent(metadata(secret), Buffer.from(secret))).rejects.toThrow()
  await expect(inspectContent({ ...metadata(), format: 'png' }, Buffer.from('hello'))).rejects.toThrow()
  expect(
    staticHTML(
      '<style>@import "x"</style><form><input></form><svg/><script>bad</script><a href="https://x">OK</a><img src=x>',
    ),
  ).not.toMatch(/(?:https|href|form|input|script|bad|src=|@import)/)
})
test('public records never reveal raw bodies or link destinations, even without masking', () => {
  expect(publicText('> ```diff\n> + secret\n> ```\n--- report.md\n+++ report.md\n+ secret')).not.toContain(
    'secret',
  )
  expect(publicText('example.tech example.xyz')).not.toContain('example.')
  const events = publicEvents([
    {
      id: 1,
      event_type: 'agent_text',
      payload: {
        text: 'Read [note](/home/test/p.md) https://host/hello example.com?signature=secret\n```diff\n+secret\n```',
        fileId: 'secret',
      },
    },
    { id: 2, event_type: 'tool_result', payload: { output: 'secret', tool: 'cat' } },
    { id: 3, event_type: 'agent_file_change', payload: { diff: 'secret' } },
  ])
  expect(JSON.stringify(events)).toContain('note')
  expect(JSON.stringify(events)).not.toMatch(/secret|https|\/home/)
})

describe.skipIf(!process.env.TEST_DATABASE_URL || process.env.RUN_POSTGRES_INTEGRATION !== '1')(
  'file transactions',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
    const objects = new Map<string, Buffer>()
    const store = {
      put: async (k: string, b: Buffer) => {
        objects.set(k, b)
      },
      get: async (k: string) => objects.get(k)!,
      delete: async (k: string) => {
        objects.delete(k)
      },
    }
    const host = { userId: 0, daemonId: randomUUID(), registrationId: randomUUID(), tokenJti: randomUUID() },
      sid = randomUUID()
    const files = new SessionFiles(pool, store, () => {}, {
      sessionCount: 2,
      sessionBytes: 15,
      userBytes: 25,
      dailyBytes: 30,
    })
    test('retired document writes preserve the ACK without storing Codex content or suppressing other events', async () => {
      const repo = new InboxRepository(pool)
      const rec = (seq: number, eventType: string, sessionId = sid) => ({
        userId: host.userId,
        daemonId: host.daemonId,
        registrationId: host.registrationId,
        daemonGeneration: 1,
        seq,
        dedupKey: randomUUID(),
        sessionId,
        eventType,
        priority: 'live' as const,
        payload: {
          type: eventType,
          session_id: sessionId,
          ...(eventType.startsWith('session_document_') ? { chunk_data: 'PRIVATE' } : {}),
        },
        materializationContext: {},
        receivedAt: new Date(),
      })
      const other = randomUUID()
      await pool.query(
        "INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,source) VALUES($1,$2,$3,'opencode','daemon')",
        [other, host.daemonId, host.userId],
      )
      const records = [
        rec(1, 'session_document_begin'),
        rec(2, 'session_document_chunk'),
        rec(3, 'session_document_commit'),
        rec(4, 'agent_text'),
        rec(5, 'session_document_chunk', other),
      ]
      const result = await repo.persistBatch(records)
      expect([...result.values()][0]?.ackSeq).toBe(5)
      expect(
        (await pool.query('SELECT seq::int FROM event_inbox WHERE daemon_id=$1 ORDER BY seq', [host.daemonId]))
          .rows,
      ).toEqual([{ seq: 4 }, { seq: 5 }])
      await pool.query("UPDATE sessions SET archived_at=now(),archive_reason='inactivity' WHERE session_id=$1", [
        other,
      ])
      expect(
        (await pool.query('SELECT 1 FROM session_file_revocations WHERE session_id=$1', [other])).rowCount,
      ).toBe(0)
      const replay = await repo.persistBatch(records)
      expect([...replay.values()][0]?.ackSeq).toBe(5)
    })
    beforeAll(async () => {
      if (!(await pool.query('SELECT current_database() AS n')).rows[0].n.includes('test'))
        throw new Error('test database required')
      await initDB(pool)
      host.userId = (
        await pool.query("INSERT INTO users(email,password_hash) VALUES($1,'x') RETURNING id", [
          sid + '@test.invalid',
        ])
      ).rows[0].id
      await pool.query(
        "INSERT INTO daemons(daemon_id,user_id,registration_id,active_token_jti,status) VALUES($1,$2,$3,$4,'online')",
        [host.daemonId, host.userId, host.registrationId, host.tokenJti],
      )
      await pool.query(
        "INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,source) VALUES($1,$2,$3,'codex-desktop','observer')",
        [sid, host.daemonId, host.userId],
      )
    }, 60000)
    afterAll(() => pool.end())
    async function stage(body: string, g: number, n = 'file.md') {
      const f = metadata(body, g, n)
      const r = await files.reserve(host, sid, f)
      expect(r.state).toBe('uploading')
      await files.upload(host, r.uploadId!, Buffer.from(body))
      return r.uploadId!
    }
    test('no cross-user or other host reads or writes, no duplicate settlement, only latest, FIFO, no refund', async () => {
      await pool.query('INSERT INTO session_file_daily(owner_id,day,bytes) VALUES($1,current_date-40,99)', [
        host.userId,
      ])
      const id = await stage('one', 1)
      await expect(files.commit({ ...host, daemonId: 'else' }, id)).rejects.toThrow()
      await expect(files.commit({ ...host, registrationId: 'old-connection' }, id)).rejects.toThrow()
      await files.commit(host, id)
      await files.commit(host, id)
      const key = metadata().fileId
      await expect(files.preview(host.userId + 1, sid, key)).rejects.toThrow()
      expect((await files.preview(host.userId, sid, key)).body.toString()).toBe('one')
      await files.commit(host, await stage('two', 2))
      await expect(files.reserve(host, sid, metadata('one', 1))).rejects.toThrow()
      expect((await files.preview(host.userId, sid, key)).body.toString()).toBe('two')
      await files.commit(host, await stage('second', 1, 'b.md'))
      await files.commit(host, await stage('third', 1, 'c.md'))
      await expect(files.preview(host.userId, sid, key)).rejects.toThrow()
      expect((await files.reserve(host, sid, metadata('two', 2))).state).toBe('removed')
      expect((await files.reserve(host, sid, metadata('x'.repeat(14), 3))).reason).toBe('daily_limit')
      expect((await files.preview(host.userId, sid, sha('b.md'))).body.toString()).toBe('second')
      const late = await stage('four', 1, 'd.md')
      await pool.query("UPDATE sessions SET archived_at=now(),archive_reason='inactivity' WHERE session_id=$1", [
        sid,
      ])
      await expect(files.preview(host.userId, sid, sha('b.md'))).rejects.toThrow()
      await expect(files.commit(host, late)).rejects.toThrow()
      expect((await pool.query('SELECT 1 FROM session_files WHERE session_id=$1', [sid])).rowCount).toBe(0)
      const remaining = await pool.query('SELECT bytes::int FROM session_file_daily WHERE owner_id=$1', [
        host.userId,
      ])
      expect(remaining.rows).toEqual([{ bytes: 17 }])
      await pool.query('UPDATE sessions SET archived_at=NULL,archive_reason=NULL WHERE session_id=$1', [sid])
      await expect(files.preview(host.userId, sid, sha('b.md'))).rejects.toThrow()
      await files.cleanup()
      expect(objects.size).toBe(0)
    }, 30000)
    test('late object write during an archive cleanup cannot lose its deletion receipt', async () => {
      await expect(
        files.reserve(host, sid, { ...metadata('hello', 55), generatedAt: '2020-01-01T00:00:00.000Z' }),
      ).rejects.toThrow()
      const r = await files.reserve(host, sid, metadata('late', 2, 'late.md'))
      let resume!: () => void, pending!: () => void, deleting!: () => void, finish!: () => void
      const started = new Promise<void>((res) => (pending = res))
      const blocked = new Promise<void>((res) => (resume = res))
      const removing = new Promise<void>((res) => (deleting = res))
      const deleted = new Promise<void>((res) => (finish = res))
      const delayed = new SessionFiles(
        pool,
        {
          ...store,
          put: async (key, data) => {
            pending()
            await blocked
            await store.put(key, data)
          },
          delete: async (key) => {
            await store.delete(key)
            deleting()
            await deleted
          },
        },
        () => {},
      )
      const upload = delayed.upload(host, r.uploadId!, Buffer.from('late')).catch(() => null)
      await started
      await pool.query("UPDATE sessions SET archived_at=now(),archive_reason='inactivity' WHERE session_id=$1", [
        sid,
      ])
      const cleanup = delayed.cleanup()
      await removing
      resume()
      await upload
      finish()
      await cleanup
      await files.cleanup()
      await pool.query('UPDATE sessions SET archived_at=NULL,archive_reason=NULL WHERE session_id=$1', [sid])
      expect(objects.size).toBe(0)
    }, 25000)
    test('two hosts serialize daily reservations and account FIFO evicts only the oldest successful copy', async () => {
      const other = { ...host, daemonId: randomUUID(), registrationId: randomUUID() }
      const a = randomUUID(),
        b = randomUUID()
      await pool.query(
        "INSERT INTO daemons(daemon_id,user_id,registration_id,active_token_jti,status) VALUES($1,$2,$3,$4,'online')",
        [other.daemonId, other.userId, other.registrationId, other.tokenJti],
      )
      for (const [s, h] of [
        [a, host],
        [b, other],
      ] as const)
        await pool.query(
          "INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,source) VALUES($1,$2,$3,'codex','terminal')",
          [s, h.daemonId, h.userId],
        )
      const initial = Number(
        (
          await pool.query('SELECT COALESCE(sum(bytes),0) AS n FROM session_file_daily WHERE owner_id=$1', [
            host.userId,
          ])
        ).rows[0].n,
      )
      const low = new SessionFiles(pool, store, () => {}, {
        sessionCount: 50,
        sessionBytes: 10,
        userBytes: 10,
        dailyBytes: initial + 15,
      })
      async function send(h: typeof host, s: string, body: string, n: string, g = 1) {
        const r = await low.reserve(h, s, metadata(body, g, n))
        if (r.state === 'uploading') {
          await low.upload(h, r.uploadId!, Buffer.from(body))
          return low.commit(h, r.uploadId!)
        }
        return r
      }
      await send(host, a, 'first', '1.md')
      await send(other, b, 'next', '2.md')
      expect((await send(host, a, 'first', '1.md', 2)).state).toBe('ready')
      const settled = await Promise.all([send(host, a, 'hello', '3.md'), send(other, b, 'world', '4.md')])
      expect(settled.filter((r) => r.state === 'ready')).toHaveLength(1)
      expect(settled.filter((r) => r.reason === 'daily_limit')).toHaveLength(1)
      await expect(low.preview(host.userId, a, sha('1.md'))).rejects.toThrow()
      expect((await low.preview(host.userId, b, sha('2.md'))).body.toString()).toBe('next')
      await pool.query('DELETE FROM sessions WHERE session_id IN ($1,$2)', [a, b])
      await low.cleanup()
      expect(objects.size).toBe(0)
    }, 30000)
    test.skipIf(process.env.RUN_GO_FILE_PROTOCOL !== '1')(
      'Go uploader to Fastify, PostgreSQL and private previews over loopback',
      async () => {
        const app = Fastify()
        const session = randomUUID()
        const auth = { authorization: 'Bearer owner' }
        await pool.query(
          "INSERT INTO sessions(session_id,daemon_id,user_id,agent_type,source) VALUES($1,$2,$3,'codex','daemon')",
          [session, host.daemonId, host.userId],
        )
        registerFileRoutes(app, {
          pool,
          store,
          writable: true,
          host: async (t) => (t === '0123456789abcdef'.repeat(4) ? host : undefined),
          user: async (t) => (t === 'owner' ? host.userId : undefined),
          notify: () => {},
          retry: () => false,
        })
        try {
          const url = new URL(await app.listen({ host: '127.0.0.1', port: 0 }))
          await promisify(execFile)(
            'go',
            ['test', '-p', '2', '-count=1', '-run', '^TestLocalRelayFileProtocol$', './internal/sessionfile'],
            {
              cwd: new URL('../../../', import.meta.url),
              env: { ...process.env, TEST_CODEX_FILES_PORT: url.port, TEST_CODEX_FILES_SID: session },
              timeout: 120000,
            },
          )
          const response = await app.inject({
            method: 'POST',
            url: '/api/v1/sessions/' + session + '/files/resolve',
            headers: auth,
            payload: {},
          })
          const found = response.json().files
          expect(found.map((f: any) => [f.name, f.state]).sort()).toEqual([
            ['image.png', 'ready'],
            ['index.html', 'ready'],
            ['说明.md', 'ready'],
          ])
          for (const f of found) {
            const preview = await app.inject({ url: f.previewUrl, headers: auth })
            expect(preview.statusCode).toBe(200)
            if (f.name === '说明.md') {
              expect(f.pathHashes).toContain(sha(session + '\0说明.md'))
              expect(f.generation).toBe(2)
              expect(preview.body).toBe('# v2')
            } else if (f.name === 'index.html') {
              expect(preview.body).toContain('static')
              expect(preview.body).not.toMatch(/script|danger/)
            } else {
              expect((await sharp(preview.rawPayload).metadata()).width).toBe(120)
            }
          }
        } finally {
          await app.close()
          await pool.query('DELETE FROM sessions WHERE session_id=$1', [session])
          await files.cleanup()
        }
      },
      150000,
    )
    test('read mode hides retry actions even on a failed transfer', async () => {
      const readonly = Fastify()
      const writable = new SessionFiles(pool, store, () => {})
      const attempt = await writable.reserve(host, sid, metadata('retry', 1, 'retry.md'))
      await writable.fail(host, attempt.uploadId!)
      const key = sha('retry.md')
      expect((await writable.resolve(host.userId, sid, [key]))[0].canRetry).toBe(true)
      registerFileRoutes(readonly, {
        pool,
        store,
        writable: false,
        host: async () => host,
        user: async () => host.userId,
        notify: () => {},
        retry: () => {
          throw Error('unexpected retry')
        },
      })
      const base = '/api/v1/sessions/' + sid + '/files'
      const headers = { authorization: 'Bearer owner' }
      try {
        const result = await readonly.inject({
          url: base + '/resolve',
          method: 'POST',
          headers,
          payload: { fileIds: [key] },
        })
        expect(result.json().files[0].canRetry).toBe(false)
        expect(
          (
            await readonly.inject({
              url: base + '/' + key + '/retry',
              method: 'POST',
              headers,
              payload: { generation: 1 },
            })
          ).statusCode,
        ).toBe(404)
      } finally {
        await readonly.close()
        await writable.cleanup()
      }
    })
    test('Fastify separate daemon/user credentials, byte-safe upload, isolated validation and revocation', async () => {
      const app = Fastify(),
        notifications: Record<string, unknown>[] = []
      registerFileRoutes(app, {
        pool,
        store,
        writable: true,
        host: async (t) => (t === 'host' ? host : undefined),
        user: async (t) => (t === 'owner' ? host.userId : t === 'other' ? host.userId + 1 : undefined),
        notify: (_, msg) => notifications.push(msg),
        retry: () => true,
      })
      const auth = (t: string) => ({ authorization: 'Bearer ' + t })
      const base = '/api/v1/sessions/' + sid + '/files'
      const endpoint = '/api/v1/daemon/sessions/' + sid + '/files/uploads'
      try {
        const payload = metadata('route', 10, 'api.md')
        for (const token of ['owner', 'other', 'share'])
          expect(
            (await app.inject({ method: 'POST', url: endpoint, headers: auth(token), payload })).statusCode,
          ).toBe(404)
        const reserve = await app.inject({ method: 'POST', url: endpoint, headers: auth('host'), payload })
        expect(reserve.statusCode, reserve.body).toBe(200)
        const prefix = '/api/v1/daemon/file-uploads/' + reserve.json().uploadId
        const put = await app.inject({
          method: 'PUT',
          url: prefix + '/body',
          headers: { ...auth('host'), 'content-type': 'application/octet-stream' },
          payload: Buffer.from('route'),
        })
        expect(put.statusCode, put.body).toBe(200)
        const commit = await app.inject({
          method: 'POST',
          url: prefix + '/commit',
          headers: auth('host'),
          payload: {},
        })
        expect(commit.statusCode, commit.body).toBe(200)
        const list = await app.inject({
          method: 'POST',
          url: base + '/resolve',
          headers: auth('owner'),
          payload: {},
        })
        const url = list.json().files.find((f: any) => f.fileId === payload.fileId).previewUrl
        expect(url).toBe(base + '/' + payload.fileId + '/preview')
        const read = await app.inject({ url, headers: auth('owner') })
        expect(read.body).toBe('route')
        expect(read.headers['cache-control']).toContain('no-store')
        expect(read.headers['content-security-policy']).toContain('sandbox')
        expect((await app.inject({ url, headers: auth('other') })).statusCode).toBe(404)
        for (const token of ['host', 'share'])
          expect((await app.inject({ url, headers: auth(token) })).statusCode).toBe(401)
        expect(JSON.stringify(notifications)).not.toContain('api.md')
        const renamed = randomUUID()
        await renameOwnedDaemonSession(pool, {
          oldSessionId: sid,
          newSessionId: renamed,
          userId: host.userId,
          daemonId: host.daemonId,
        })
        expect((await files.resolve(host.userId, renamed)).length).toBe(0)
        await pool.query('DELETE FROM sessions WHERE session_id=$1', [renamed])
        expect((await app.inject({ url, headers: auth('owner') })).statusCode).toBe(404)
        await files.cleanup()
        expect(objects.size).toBe(0)
      } finally {
        await app.close()
      }
    }, 30000)
  },
)
test('verified single-frame pixels are not lossy-encoded twice', async () => {
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const bytes = await sharp({ create: { width: 120, height: 34, channels: 3, background: 'blue' } })
      .toFormat(format)
      .toBuffer()
    expect(
      await inspectContent(
        { size: bytes.length, format, sha256: createHash('sha256').update(bytes).digest('hex') },
        bytes,
      ),
    ).toEqual(bytes)
  }
})

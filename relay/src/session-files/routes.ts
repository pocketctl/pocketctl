import type pg from 'pg'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { SessionDocumentReadLimiter } from '../session-documents/routes.js'
import { SessionFiles, type FileHost, type ObjectStore } from './service.js'
import { FileError, MiB, types, validKey } from './content.js'
import { isolatedInspection } from './inspection.js'

interface Dependencies {
  pool: pg.Pool
  store: ObjectStore
  writable: boolean
  host: (token: string) => Promise<FileHost | undefined>
  user: (token: string) => Promise<number | undefined>
  notify: (user: number, msg: Record<string, unknown>) => void
  retry: (user: number, daemon: string, sid: string, file: string, generation: number) => boolean
}
const path = '/api/v1/sessions/:sid/files'
const upload = '/api/v1/daemon/file-uploads/:uid'
function params(req: FastifyRequest) {
  const { sid, fid, uid } = req.params as Record<string, string>
  if (
    (sid !== undefined && (!sid || sid.length > 64 || /[\s/\\\0]/.test(sid))) ||
    (uid !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uid)) ||
    (fid !== undefined && !validKey(fid))
  )
    throw new FileError()
  return { sid, fid, uid }
}
function token(req: FastifyRequest) {
  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) throw new FileError()
  return auth.slice(7)
}
export function registerFileRoutes(app: FastifyInstance, d: Dependencies) {
  const files = new SessionFiles(
    d.pool,
    d.store,
    (user, sid, fid) => {
      d.notify(user, { type: 'session_files_changed', session_id: sid, file_id: fid })
    },
    undefined,
    isolatedInspection,
  )
  let cleaning = false
  const sweep = async () => {
    if (cleaning) return
    cleaning = true
    try {
      await files.cleanup()
    } catch {
      app.log.warn('Session file cleanup failed')
    } finally {
      cleaning = false
    }
  }
  const timer = setInterval(sweep, 5000)
  timer.unref()
  app.addHook('onClose', async () => clearInterval(timer))
  app.register(async (scope) => {
    const reads = new SessionDocumentReadLimiter(180, 120),
      writes = new SessionDocumentReadLimiter(20, 20)
    const retries = new SessionDocumentReadLimiter(10, 6),
      previews = new SessionDocumentReadLimiter(60, 30)
    const hosts = new WeakMap<FastifyRequest, FileHost>()
    const pending = new Set<FastifyRequest>()
    const downloading = new Set<FastifyRequest>()
    const bodies = new SessionDocumentReadLimiter(40, 40)
    const traffic = new SessionDocumentReadLimiter(600, 600)
    scope.addHook('onRequest', async (req, reply) => {
      reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Referrer-Policy', 'no-referrer')
        .header('Cross-Origin-Resource-Policy', 'same-origin')
      const { sid, uid } = params(req)
      if (uid || req.routeOptions.url?.startsWith('/api/v1/daemon/')) {
        const host = d.writable && (await d.host(token(req)))
        if (!host) throw new FileError()
        if (!uid && !writes.allow(host.userId, sid)) throw new FileError('rate_limited', 429)
        hosts.set(req, host)
        if (req.method === 'PUT') {
          if (!bodies.allow(host.userId, 'body') || !traffic.allow(0, 'body'))
            throw new FileError('rate_limited', 429)
          if (pending.size >= 4) throw new FileError('busy', 503)
          pending.add(req)
        }
      }
    })
    const release = async (req: FastifyRequest) => {
      pending.delete(req)
      downloading.delete(req)
    }
    scope.addHook('onResponse', release)
    scope.addHook('onRequestAbort', release)
    scope.addHook('onTimeout', release)
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: 3 * MiB },
      (_req, data, done) => done(null, data),
    )
    scope.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
      pending.delete(req)
      downloading.delete(req)
      if (err instanceof FileError) return reply.code(err.status).send({ error: err.code })
      if (err.statusCode && err.statusCode < 500)
        return reply.code(err.statusCode).send({ error: 'invalid_request' })
      return reply.code(503).send({ error: 'unavailable' })
    })
    async function owner(req: FastifyRequest, limit: SessionDocumentReadLimiter) {
      const user = await d.user(token(req))
      if (!user) throw new FileError('unauthorized', 401)
      if (!limit.allow(user, params(req).sid)) throw new FileError('rate_limited', 429)
      return user
    }
    const small = { bodyLimit: 16384 }
    scope.post('/api/v1/daemon/sessions/:sid/files/uploads', small, async (req) =>
      files.reserve(hosts.get(req)!, params(req).sid, req.body),
    )
    scope.put(upload + '/body', { bodyLimit: 3 * MiB }, async (req) => {
      if (!Buffer.isBuffer(req.body)) throw new FileError('invalid_request', 400)
      await files.upload(hosts.get(req)!, params(req).uid, req.body)
      return { state: 'staged' }
    })
    scope.post(upload + '/commit', small, async (req) => files.commit(hosts.get(req)!, params(req).uid))
    scope.post(upload + '/fail', small, async (req) => {
      await files.fail(hosts.get(req)!, params(req).uid)
      return { state: 'failed' }
    })
    scope.post(path + '/resolve', small, async (req) => {
      const user = await owner(req, reads)
      const ids = (req.body as { fileIds?: string[] })?.fileIds
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > 128 || !ids.every(validKey)))
        throw new FileError('invalid_request', 400)
      const result = await files.resolve(user, params(req).sid, ids)
      if (!d.writable) for (const file of result) file.canRetry = false
      return { files: result }
    })
    scope.get(path + '/:fid/preview', async (req, reply) => {
      const { sid, fid } = params(req)
      const user = await owner(req, previews)
      if (downloading.size >= 12 || !traffic.allow(0, 'preview')) throw new FileError('busy', 503)
      downloading.add(req)
      const result = await files.preview(user, sid, fid)
      reply.header(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      )
      return reply.type(types[result.format]).send(result.body)
    })
    scope.post(path + '/:fid/retry', small, async (req) => {
      const { sid, fid } = params(req)
      const user = await owner(req, retries)
      const generation = (req.body as { generation: number })?.generation
      if (!d.writable || !Number.isSafeInteger(generation) || generation < 1) throw new FileError()
      const daemon = await files.retry(user, sid, fid, generation)
      if (!d.retry(user, daemon, sid, fid, generation)) throw new FileError('offline', 409)
      return { state: 'requested' }
    })
  })
}

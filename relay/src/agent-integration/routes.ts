import type { FastifyInstance } from 'fastify'
import type { PersonalIM } from './im.js'

type Methods = Pick<PersonalIM,'begin'|'bind'|'subscribe'|'unsubscribe'|'unlink'|'open'>
type API = { [K in keyof Methods]: (...args: Parameters<Methods[K]>) => ReturnType<Methods[K]> | Promise<ReturnType<Methods[K]>> }

export function registerPersonalIM(app: FastifyInstance, im: API,
  verifyAccessToken: (token: string) => Promise<{userId: number} | null>) {
  app.route({
    method: 'POST', url: '/api/im/:action', bodyLimit: 4096,
    async handler(req, reply) {
      reply.header('Cache-Control', 'no-store')
      const header = req.headers.authorization
      const actor = header?.startsWith('Bearer ') ? await verifyAccessToken(header.slice(7).trim()) : null
      if (!actor) return reply.code(401).send()
      const { userId } = actor
      const { action } = req.params as { action: string }
      const body = (req.body ?? {}) as Record<string, unknown>
      const field = (name: string) => typeof body[name] === 'string' ? body[name] : ''
      const scope = { userId, daemonId: field('daemonId'), sessionId: field('sessionId'), row: field('row') }
      switch (action) {
        case 'begin': return { state: await im.begin(userId) }
        case 'bind': return { ok: await im.bind(userId, field('state'), field('code')) }
        case 'unlink': await im.unlink(userId); return { ok: true }
        case 'subscribe': return { ok: await im.subscribe(scope) }
        case 'unsubscribe': return { ok: await im.unsubscribe(scope) }
        case 'open': return await im.open(userId, field('token')) ?? reply.code(404).send()
        default: return reply.code(404).send()
      }
    },
  })
}

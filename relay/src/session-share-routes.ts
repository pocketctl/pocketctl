import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { readSharePage } from './session-share/page.js';
import { readerScript, readerIntegrity } from './session-share/reader.js';
import { retryPage, shareDetail, shareFragment, shareViewerPage, unavailablePage } from './session-share/render.js';
import { withSessionHistoryScope } from './session-history/postgres-reader.js';
import {
  signShareCursor, verifyShareCursor,
  signManagedSessionShareToken as defaultSignSessionShareToken,
  verifyAccessTokenWithRevocation as defaultVerifyAccessToken,
  verifyManagedSessionShareToken as defaultVerifySessionShareToken,
} from './auth.js';
import {
  isSessionOwnedByUser as defaultIsSessionOwnedByUser,
} from './db.js';

import { postgresShareStore, ShareConflict, ShareLimit, type ShareStore, type ShareRecord } from './session-share/store.js';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHARE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
interface SessionShareRouteDependencies {
  pool: Pool;
  publicIssuer: string;
  store?: ShareStore;
  verifyAccessToken?: typeof defaultVerifyAccessToken;
  isSessionOwnedByUser?: typeof defaultIsSessionOwnedByUser;
  readPage?: typeof readSharePage;
  signSessionShareToken?: typeof defaultSignSessionShareToken;
  verifySessionShareToken?: typeof defaultVerifySessionShareToken;
}

function setViewerHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store, private');
  reply.header('Pragma', 'no-cache');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Security-Policy', SHARE_CSP);
  reply.type('text/html; charset=utf-8');
}

export function registerSessionShareRoutes(
  app: FastifyInstance,
  dependencies: SessionShareRouteDependencies,
): void {
  const publicIssuer = new URL(dependencies.publicIssuer).toString().replace(/\/$/, '');
  const verifyAccessToken = dependencies.verifyAccessToken ?? defaultVerifyAccessToken;
  const isSessionOwnedByUser = dependencies.isSessionOwnedByUser ?? defaultIsSessionOwnedByUser;
  const readPage = dependencies.readPage ?? readSharePage;
  const signSessionShareToken = dependencies.signSessionShareToken ?? defaultSignSessionShareToken;
  const verifySessionShareToken = dependencies.verifySessionShareToken ?? defaultVerifySessionShareToken;

  const store = dependencies.store ?? postgresShareStore(dependencies.pool);
  const active = (r: ShareRecord) => !r.revoked_at && r.expires_at.getTime() > r.server_time.getTime();
  const dto = (r: ShareRecord) => ({ id:r.id, session_id:r.session_id, title:r.title || r.session_id,
    created_at:r.created_at.toISOString(), expires_at:r.expires_at.toISOString(),
    status:r.revoked_at?'revoked':active(r)?'active':'expired', server_time:r.server_time.toISOString() });
  const urlFor = (r: ShareRecord) => `${publicIssuer}/share/session/${encodeURIComponent(signSessionShareToken({
    userId:r.user_id, sessionId:r.session_id, shareId:r.id,
    iat:Math.floor(r.created_at.getTime()/1000), exp:Math.floor(r.expires_at.getTime()/1000),
  }))}`;
  const authorize = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control','no-store, private');
    const bearer=req.headers.authorization;
    const access=bearer?.startsWith('Bearer ') ? await verifyAccessToken(bearer.slice(7),dependencies.pool) : null;
    if (!access) reply.code(401).send({error:'authorization required'});
    return access;
  };
  app.post('/api/sessions/:sessionId/share-link', async (req, reply) => {
    const access=await authorize(req,reply);if(!access)return;
    const {sessionId}=req.params as {sessionId:string};
    if(!await isSessionOwnedByUser(dependencies.pool,access.userId,sessionId))return reply.code(404).send({error:'session not found'});
    const requestId=(req.body as {request_id?:unknown}|null)?.request_id;
    if(typeof requestId!=='string'||!uuid.test(requestId))return reply.code(400).send({error:'request_id UUID required'});
    try {
      const record=await store.create(access.userId,sessionId,requestId);
      // A replay of a revoked/expired intent must never create a new authorization.
      return {...dto(record), ...(active(record)?{url:urlFor(record)}:{})};
    } catch(error) {
      if(error instanceof ShareConflict)return reply.code(409).send({error:'share request conflict'});
      if(error instanceof ShareLimit)return reply.code(429).send({error:'active share limit reached (100)'});
      throw error;
    }
  });
  app.get('/api/share-links',async(req,reply)=>{
    const access=await authorize(req,reply);if(!access)return;
    const sessionId=(req.query as {session_id?:unknown}).session_id;
    if(sessionId!==undefined&&(typeof sessionId!=='string'||sessionId.length>64))return reply.code(400).send({error:'invalid session'});
    const rows=await store.list(access.userId,sessionId as string|undefined);
    return {links:rows.map(dto),server_time:(rows[0]?.server_time??new Date()).toISOString()};
  });
  for(const suffix of ['', '/url'])app.get(`/api/share-links/:id${suffix}`,async(req,reply)=>{
    const access=await authorize(req,reply);if(!access)return;
    const {id}=req.params as {id:string};
    const record=uuid.test(id)?await store.get(access.userId,id):null;
    if(!record)return reply.code(404).send({error:'share not found'});
    if(suffix && !active(record))return reply.code(410).send({error:'share unavailable'});
    return {...dto(record),...(suffix?{url:urlFor(record)}:{})};
  });
  app.delete('/api/share-links/:id',async(req,reply)=>{
    const access=await authorize(req,reply);if(!access)return;
    const {id}=req.params as {id:string};
    const record=uuid.test(id)?await store.revoke(access.userId,id):null;
    if(!record)return reply.code(404).send({error:'share not found'});
    return dto(record);
  });

  app.get('/share/session/reader.js', { logLevel: 'silent' }, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    return reply.type('text/javascript; charset=utf-8').send(readerScript);
  });

  // Bound concurrent history reads across all grants in this Relay process.
  let reading = 0;
  // Fastify's default maxParamLength is 100, while a signed JWT is longer.
  // A terminal wildcard keeps the public URL shape without widening global routing limits.
  app.get('/share/session/*', { logLevel: 'silent' }, async (req, reply) => {
    setViewerHeaders(reply);
    const unavailable = () => {
      reply.code(404);
      return unavailablePage();
    };
    const token = (req.params as { '*': string })['*'];
    const share = verifySessionShareToken(token);
    if (!share) return unavailable();

    const { page, detail } = req.query as {page?: unknown; detail?: unknown};
    const cursor = page === undefined ? undefined : verifyShareCursor(share.shareId, page);
    if (cursor === null || (detail !== undefined &&
      (!cursor || typeof detail !== 'string' || !/^(raw|item)-\d{1,19}$/.test(detail)))) return unavailable();

    const temporary = (stage: string) => {
      // Fastify logging is disabled in production. Keep request URLs, bodies
      // and exception messages out of operational logs.
      console.warn('[session-share] read unavailable', {shareId: share.shareId, stage});
      reply.code(503).header('Retry-After', '2');
      return retryPage();
    };
    if (reading >= 4) return temporary('capacity');
    reading++;
    let stage = 'grant';
    try {
      const check = async () => {
        const r = await store.get(share.userId, share.shareId);
        return r && active(r) && r.session_id === share.sessionId &&
          Math.floor(+r.created_at / 1000) === share.iat && Math.floor(+r.expires_at / 1000) === share.exp ? r : null;
      };
      const record = await check();
      if (!record || !await isSessionOwnedByUser(dependencies.pool, share.userId, share.sessionId)) return unavailable();
      stage = 'history';
      const result = await withSessionHistoryScope({ userId: share.userId }, () =>
        readPage(dependencies.pool, share.sessionId, cursor));
      stage = 'recheck';
      if (!await check()) return unavailable();

      stage = 'render';
      const options = {
        cursor: signShareCursor(share.shareId, result.position),
        next: result.next && signShareCursor(share.shareId, result.next),
        continuation: result.position.after !== '0',
        expiresAt: record.expires_at,
      };
      if (cursor) {
        const html = typeof detail === 'string'
          ? shareDetail(result.events, detail, options.continuation)
          : shareFragment(result.events, options);
        if (html === undefined) return unavailable();
        return reply.type('application/json').send({html});
      }
      reply.header('Content-Security-Policy', SHARE_CSP + `; script-src '${readerIntegrity}'; connect-src 'self'`);
      return shareViewerPage(result.events, options);
    } catch (error) {
      if (error instanceof Error && error.message === 'session history not accessible') return unavailable();
      return temporary(stage === 'history' && (error as {code?: string})?.code === '57014'
        ? 'history-timeout' : stage);
    } finally {
      reading--;
    }
  });
}

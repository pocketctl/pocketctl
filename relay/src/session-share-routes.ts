import { publicEvents, publicText } from './session-share/public.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { fingerprint, inspectTurns, turnIndex, validRefs, parseSettings, prepareShare, redact, selectedPage, turnCatalog, type Match } from './session-share/selection.js';
import { readSharePage, type SharePage } from './session-share/page.js';
import { readerScript, readerIntegrity } from './session-share/reader.js';
import { ownerPage, retryPage, shareDetail, shareFragment, shareViewerPage, unavailablePage } from './session-share/render.js';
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
// Each page can hydrate a large stream or an archive chunk. Never scan a
// whole tool-heavy session in one public request.
const PUBLIC_SCAN_PAGES = 4;
const SHARE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
interface SessionShareRouteDependencies {
  pool: Pool;
  publicIssuer: string;
  store?: ShareStore;
  browserUser?: (cookie?: string) => Promise<number|null>;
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
    ...(r.access ? {access:r.access, turn_count:r.turn_count, redacted:r.redacted,session_title:r.session_title} : {}),
    created_at:r.created_at.toISOString(), expires_at:r.expires_at.toISOString(),
    status:r.revoked_at?'revoked':active(r)?'active':'expired', server_time:r.server_time.toISOString() });
  const urlFor = (r: ShareRecord) => `${publicIssuer}/share/session/${encodeURIComponent(signSessionShareToken({
    userId:r.user_id, sessionId:r.session_id, shareId:r.id, ...(r.access ? {configured:true} : {}),
    iat:Math.floor(r.created_at.getTime()/1000), exp:Math.floor(r.expires_at.getTime()/1000),
  }))}`;
  const authorize = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control','no-store, private');
    const bearer=req.headers.authorization;
    const access=bearer?.startsWith('Bearer ') ? await verifyAccessToken(bearer.slice(7),dependencies.pool) : null;
    if (!access) reply.code(401).send({error:'authorization required'});
    return access;
  };
  let reading = 0;
  const resultFor = (r: ShareRecord) => ({...dto(r), ...(active(r)?{url:urlFor(r)}:{})});
  // A distinct endpoint prevents an older Relay from ignoring a selection
  // and inadvertently issuing a public, full-session link.
  for (const action of ['share-link','share-options','share-turns','share-title','share-request']) {
    app.post(`/api/sessions/:sessionId/${action}`, {logLevel:'silent'}, async (req,reply) => {
      const access = await authorize(req,reply);
      if (!access) return;
      const {sessionId} = req.params as {sessionId:string};
      const owner = access.userId;
      const owned = () => isSessionOwnedByUser(dependencies.pool,owner,sessionId);
      if (!await owned()) return reply.code(404).send({error:'session not found'});
      const body = (req.body ?? {}) as Record<string,unknown>;
      if (action === 'share-title') {
        if (typeof body.title !== 'string' || body.title.length > 256) return reply.code(400).send({error:'invalid title'});
        const matches: Match[] = [];
        return {title:redact(body.title.trim(),matches),matches};
      }
      if (reading >= 4) return reply.code(503).send({error:'share busy'});
      reading++;
      try {
        if (action === 'share-turns') {
          const {mode,refs}=body
          if (mode==='index') {
            const result=await withSessionHistoryScope({userId:owner},()=>turnIndex(dependencies.pool,sessionId,owner))
            if (!await owned()) return reply.code(404).send({error:'session not found'})
            return result
          }
          const query=typeof body.query==='string'?body.query.trim():''
          const keys=validRefs(refs)?refs.map(({id,version})=>[id,version]):[]
          const binding = `catalog:${owner}:${sessionId}` + (mode===undefined?'':JSON.stringify([mode,keys,query]))
          const cursor = body.cursor === undefined ? undefined : verifyShareCursor(binding,body.cursor)
          if (cursor===null || (mode==='preview' && cursor)) return reply.code(400).send({error:'invalid cursor'})
          let page
          if (mode===undefined) {
            page=await withSessionHistoryScope({userId:owner},()=>turnCatalog(dependencies.pool,sessionId,owner,cursor))
          } else if ((mode==='preview'||mode==='detail'||mode==='search'||mode==='review') && validRefs(refs) &&
            (mode!=='search'||query.length>0)) {
            page=await withSessionHistoryScope({userId:owner},()=>inspectTurns(dependencies.pool,sessionId,owner,refs,mode,query,cursor))
          } else return reply.code(400).send({error:'invalid turn page'})
          if (!await owned()) return reply.code(404).send({error:'session not found'})
          return {turns:page.turns,next:page.next && signShareCursor(binding,page.next)}
        }
        const requestId = body.request_id;
        if (typeof requestId !== 'string' || !uuid.test(requestId)) return reply.code(400).send({error:'request_id UUID required'});
        if (action === 'share-link') {
          if (Object.keys(body).some(key => key !== 'request_id')) return reply.code(400).send({error:'use share-options'});
          return resultFor(await store.create(owner,sessionId,requestId));
        }
        const previous = await store.lookup?.(owner,requestId);
        if (previous && (previous.session_id !== sessionId || !previous.access)) throw new ShareConflict();
        if (action === 'share-request') return previous ? resultFor(previous) : reply.code(404).send({error:'share not found'});
        const settings = parseSettings(body);
        if (!settings) return reply.code(400).send({error:'invalid share settings'});
        if (previous) {
          if (previous.fingerprint !== fingerprint(settings)) throw new ShareConflict();
          return resultFor(previous);
        }
        const prepared = await withSessionHistoryScope({userId:owner}, () => prepareShare(dependencies.pool,sessionId,owner,settings));
        if (!await owned()) throw new ShareConflict();
        return resultFor(await store.create(owner,sessionId,requestId,prepared));
      } catch(error) {
        if(error instanceof ShareConflict)return reply.code(409).send({error:'share request conflict'});
        if(error instanceof ShareLimit)return reply.code(429).send({error:'active share limit reached (100)'});
        return reply.code(503).send({error:'share unavailable'});
      } finally { reading--; }
    });
  }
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

  // Fastify's default maxParamLength is 100, while a signed JWT is longer.
  // A terminal wildcard keeps the public URL shape without widening global routing limits.
  const view = async (req: FastifyRequest, reply: FastifyReply) => {
    setViewerHeaders(reply);
    const unavailable = () => {
      reply.code(404);
      return unavailablePage();
    };
    const browser = req.method === 'POST';
    const params = (browser ? req.body ?? {} : req.query) as {token?:unknown;page?:unknown;detail?:unknown};
    const token = browser ? params.token : (req.params as { '*': string })['*'];
    if (typeof token !== 'string') return unavailable();
    const share = verifySessionShareToken(token);
    if (!share) return unavailable();

    const { page, detail } = params;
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
        return r && !!r.access === !!share.configured && active(r) && r.session_id === share.sessionId &&
          Math.floor(+r.created_at / 1000) === share.iat && Math.floor(+r.expires_at / 1000) === share.exp ? r : null;
      };
      const record = await check();
      if (!record || !await isSessionOwnedByUser(dependencies.pool, share.userId, share.sessionId)) return unavailable();
      const allowed = async () => {
        if (record.access !== 'self') return !browser;
        if (browser) return await dependencies.browserUser?.(req.headers.cookie) === record.user_id;
        const header = req.headers.authorization;
        return !!header?.startsWith('Bearer ') && (await verifyAccessToken(header.slice(7),dependencies.pool))?.userId === record.user_id;
      };
      if (record.access === 'self' && !browser && !cursor && !req.headers.authorization) {
        reply.header('Content-Security-Policy', SHARE_CSP + `; script-src '${readerIntegrity}'; connect-src 'self'`);
        return ownerPage();
      }
      if (!await allowed()) return unavailable();
      const publicView = record.access !== 'self';
      if (publicView && detail !== undefined) return unavailable();

      // Echo the opening position even when the visible page lies ahead.
      // The reader replays this exact signed cursor on backward navigation.
      let position = cursor;
      let seek = cursor;
      let result: SharePage;
      let events: SharePage['events'];
      for (let scanned = 1; ; scanned++) {
        stage = 'history';
        result = await withSessionHistoryScope({ userId: share.userId }, () =>
          record.access ? selectedPage(dependencies.pool, record, seek) : readPage(dependencies.pool, share.sessionId, seek));
        position ??= result.position;
        stage = 'recheck';
        if (!await check() || !await allowed() ||
            !await isSessionOwnedByUser(dependencies.pool, share.userId, share.sessionId)) return unavailable();

        stage = 'render';
        events = publicView ? publicEvents(result.events, result.position.after !== '0') : result.events;
        if (!publicView || events.length || !result.next || scanned === PUBLIC_SCAN_PAGES) break;
        seek = result.next;
      }
      const options = {
        publicView,
        cursor: signShareCursor(share.shareId, position),
        next: result.next && signShareCursor(share.shareId, result.next),
        continuation: result.position.after !== '0',
        expiresAt: record.expires_at,
        settings: record.access ? {title:publicView?publicText(record.title??""):record.title,access:record.access,count:record.turn_count!,redacted:record.redacted!} : undefined,
      };
      if (cursor) {
        const html = typeof detail === 'string'
          ? shareDetail(events, detail, options.continuation)
          : shareFragment(events, options);
        if (html === undefined) return unavailable();
        return reply.type('application/json').send({html});
      }
      reply.header('Content-Security-Policy', SHARE_CSP + `; script-src '${readerIntegrity}'; connect-src 'self'`);
      return shareViewerPage(events, options);
    } catch (error) {
      if (error instanceof ShareConflict) return unavailable();
      if (error instanceof Error && error.message === 'session history not accessible') return unavailable();
      return temporary(stage === 'history' && (error as {code?: string})?.code === '57014'
        ? 'history-timeout' : stage);
    } finally {
      reading--;
    }
 };
  app.get('/share/session/*', {logLevel:'silent'}, view);
  // The refresh cookie stays HttpOnly and scoped to /api/auth. No token is
  // placed in a logged API path or query string, and no rotation is needed.
  app.post('/api/auth/share-view', {logLevel:'silent'}, view);
}

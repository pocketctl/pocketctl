import { AsyncLocalStorage } from 'node:async_hooks'
import type pg from 'pg'
import type { ArchiveLimits, ArchiveChunkManifest } from '../session-archive/manifest.js'
import type { ArchiveStorage } from '../session-archive/storage.js'
import { SessionHistoryBodyReader, type HistoryBodyHead } from './body-reader.js'

export const EVENT_BODY_COLUMNS = 'body_storage, body_manifest_id, body_chunk_ordinal, body_owner_user_id, body_activity_epoch, body_session_id, user_id, owner_retired'
interface HistoryScope { userId: number; authorize?: () => Promise<boolean> }
const scopeContext = new AsyncLocalStorage<HistoryScope>()
export function withSessionHistoryScope<T>(scope: HistoryScope, work: () => T): T {
  return scopeContext.run(scope, work)
}
type Queryable = Pick<pg.Pool, 'query'>

/** Only a current personal session can supply history. A detached archive
 * retains its owner even after its daemon has been removed. */
export function historySessionSQL(alias: 's' | 'source' | 'target' | 'child' | 'parent', owner: '$1' | '$2' | '$3'): string {
  return `${alias}.user_id = ${owner}
    AND ${alias}.session_id NOT LIKE 'pending-%'
    AND ${alias}.content_state NOT IN ('deleting','deleted')
    AND (EXISTS (SELECT 1 FROM daemons d WHERE d.daemon_id = ${alias}.daemon_id AND d.user_id = ${owner})
         OR (${alias}.daemon_id IS NULL AND ${alias}.archived_at IS NOT NULL AND ${alias}.archive_reason IS NOT NULL))
    AND public.native_session_authority(${alias}.session_id, ${owner}, NULL)->>'state' = 'current'`
}

async function authorizeHistory(db: Queryable, userId: number, sessionId: string): Promise<boolean> {
  const scope = scopeContext.getStore()
  if (!scope || scope.userId !== userId || (scope.authorize && !await scope.authorize())) return false
  const result = await db.query(`SELECT 1 AS history_access FROM sessions s
    WHERE s.session_id = $1 AND ${historySessionSQL('s', '$2')}`, [sessionId, userId])
  return result.rows.length === 1
}

const readers = new WeakMap<Queryable, SessionHistoryBodyReader>()
const readerConfigs = new WeakMap<Queryable, {storage: ArchiveStorage; limits: ArchiveLimits}>()
/** Bind archive authorization/manifest queries to the caller's fence client.
 * Reusing the pool-backed reader would deadlock a one-connection pool. */
export function inheritPostgresHistoryBodyReader(source: Queryable, target: Queryable, fallback?: Queryable): void {
  // An explicit ingest configuration takes precedence. Only inherit the
  // query pool's storage and limits if the source has no reader of its own.
  const config = readerConfigs.get(source) ?? (fallback && readerConfigs.get(fallback))
  if (config) installPostgresHistoryBodyReader(target, config.storage, config.limits)
}
export function invalidatePostgresHistoryBodies(db:Queryable,userId:number,sessionId:string):void{
  readers.get(db)?.invalidate(userId,sessionId)
}

export function installPostgresHistoryBodyReader(db: Queryable, storage: ArchiveStorage, limits: ArchiveLimits): SessionHistoryBodyReader {
  const reader = new SessionHistoryBodyReader({
    storage, limits, cacheBytes: 16 * 1024 * 1024, cacheTtlMs: 30_000,
    authorize: (userId, sessionId) => authorizeHistory(db, userId, sessionId),
    async loadManifest(userId, sessionId, manifestId, ordinal) {
      const result = await db.query(`SELECT m.user_id,m.session_id,m.activity_epoch::text,m.manifest_id::text,m.schema_version,m.codec,m.state,m.storage_namespace,
        c.ordinal,c.object_key,c.first_event_id::text,c.last_event_id::text,c.event_count,c.raw_bytes::text,c.compressed_bytes::text,
        c.raw_sha256,c.compressed_sha256 FROM session_archive_manifests m JOIN session_archive_chunks c USING(manifest_id)
        WHERE m.manifest_id=$1 AND m.user_id=$2 AND c.ordinal=$4 AND EXISTS(
          SELECT 1 FROM events e WHERE e.session_id=$3 AND e.user_id=$2 AND e.body_storage='cold'
           AND e.body_manifest_id=m.manifest_id AND e.body_chunk_ordinal=c.ordinal
           AND NOT e.owner_retired AND public.native_event_authority(e.id,$2)->>'state'='current'
           AND e.body_session_id=m.session_id AND e.body_owner_user_id=m.user_id AND e.body_activity_epoch=m.activity_epoch)`, [manifestId,userId,sessionId,ordinal])
      const row = result.rows[0]
      if (!row) return null
      if (storage.namespace && row.storage_namespace !== storage.namespace) throw new Error('history storage namespace mismatch')
      const manifest: ArchiveChunkManifest = {
        userId: row.user_id, sessionId: row.session_id, activityEpoch: row.activity_epoch,
        manifestId: row.manifest_id, ordinal: row.ordinal, schemaVersion: row.schema_version, codec: row.codec,
        firstEventId: row.first_event_id, lastEventId: row.last_event_id, eventCount: row.event_count,
        rawBytes: Number(row.raw_bytes), compressedBytes: Number(row.compressed_bytes),
        rawSha256: row.raw_sha256, compressedSha256: row.compressed_sha256,
      }
      return { manifest, key: row.object_key, state: row.state }
    },
  })
  readerConfigs.set(db, {storage, limits})
  readers.set(db, reader)
  return reader
}

/** All SQL pagination/filtering remains on stable event heads. No fabricated
 * empty object is returned when cold configuration or a referenced object fails. */
export async function hydratePostgresEventRows<T extends Record<string, any>>(db: Queryable, sessionId: string, rows: T[]): Promise<T[]> {
  const scope = scopeContext.getStore()
  if (!scope || !Number.isSafeInteger(scope.userId) || scope.userId < 1) throw new Error('authenticated history scope required')
  const reader = readers.get(db)
  // A database row cannot supply the caller's identity. Legacy rows without
  // their own user_id still need a current session owned by this caller.
  rows = rows.filter(row => !row.owner_retired && (row.user_id == null || row.user_id === scope.userId))
  for (const row of rows) {
    if (row.session_id !== undefined && row.session_id !== sessionId) throw new Error('history header scope mismatch')
    if (row.body_storage === 'cold' && row.body_owner_user_id !== scope.userId) throw new Error('session history not accessible')
  }
  const assertExactCurrent = async () => {
    const ids = rows.map(row => String(row.id ?? row.event_id))
    for (let offset = 0; offset < ids.length; offset += 256) {
      const selected = ids.slice(offset, offset + 256)
      // Mirror native_event_authority's per-event checks. Materialize the expensive
      // alias resolution once per distinct source, freshly on each side of body IO.
      const fresh = await db.query(`WITH selected_events AS MATERIALIZED (
          SELECT id, user_id, session_id, logical_source_session_id
          FROM events
          WHERE id = ANY($1::bigint[]) AND session_id = $3 AND NOT owner_retired
        ), source_authorities AS MATERIALIZED (
          SELECT logical_source_session_id,
                 public.native_session_authority(logical_source_session_id, $2, NULL) AS authority
          FROM (SELECT DISTINCT logical_source_session_id FROM selected_events WHERE user_id = $2) sources
        )
        SELECT e.id::text FROM selected_events e
        JOIN source_authorities a USING (logical_source_session_id)
        WHERE e.user_id = $2 AND a.authority->>'state' = 'current'
          AND a.authority->>'sessionId' = e.session_id
        UNION ALL
        SELECT e.id::text FROM selected_events e
        WHERE e.user_id IS NULL AND EXISTS (
          SELECT 1 FROM sessions s WHERE s.session_id = $3 AND s.user_id = $2
            AND public.native_session_authority(s.session_id, $2, NULL)->>'state' = 'current'
        )`, [selected, scope.userId, sessionId])
      if (fresh.rows.length !== new Set(selected).size) throw new Error('session history not accessible')
    }
  }
  await assertExactCurrent()
  if (!reader) {
    if (!await authorizeHistory(db, scope.userId, sessionId)) throw new Error('session history not accessible')
    if (rows.some(row => row.body_storage === 'cold' || row.payload == null)) throw new Error('history body reader not configured')
    await assertExactCurrent()
    return rows
  }
  const result: T[] = []
  // Keep per-reader bounds even for legacy all-event callers. Their response
  // budget/streaming is an independent caller concern, never one huge cold IO.
  for (let offset = 0; offset < rows.length; offset += 256) {
    const batch = rows.slice(offset,offset+256)
    const heads: HistoryBodyHead[] = batch.map(row => ({
      id: String(row.id ?? row.event_id), sessionId, eventType: row.event_type,
      bodyStorage: row.body_storage ?? 'hot', payload: row.payload,
      manifestId: row.body_manifest_id ?? undefined, chunkOrdinal: row.body_chunk_ordinal ?? undefined,
      bodySessionId: row.body_session_id ?? undefined,
      activityEpoch: row.body_activity_epoch == null ? undefined : String(row.body_activity_epoch),
    }))
    const hydrated = await reader.hydrate({ userId: scope.userId, sessionId, rows: heads })
    result.push(...batch.map((row,index) => ({ ...row,payload:hydrated[index].payload })))
  }
  // Empty histories are still authorized; absence of rows is not an auth bypass.
  if (!rows.length) await reader.hydrate({userId:scope.userId,sessionId,rows:[]})
  await assertExactCurrent()
  return result
}

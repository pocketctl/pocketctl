import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { lockSessionMaterializationFence } from '../db.js'
import { archiveObjectKey, readArchiveObject, type ArchiveStorage } from '../session-archive/storage.js'
import { encodeArchiveChunk, decodeArchiveChunk } from '../session-archive/codec.js'
import type { ArchiveEventBody } from '../session-archive/manifest.js'
import { assertNoSourceProcessingPins } from '../shared-source/processing-pins.js'
import { assertSessionColdBodiesEnabled } from './cold-schema.js'
import { inspectLifecycleEligibility } from './eligibility.js'
import { publishEventChunk } from './publish-event-chunk.js'
import { sessionLifecycleReadiness } from './readiness.js'
import type { SessionLifecycleConfig } from './types.js'

interface Target {
  userId: number
  sessionId: string
  afterId?: string
}
interface Page {
  epoch: string
  daemon: string
  records: ArchiveEventBody[]
  next: string | null
}

async function transaction<T>(pool: pg.Pool, readOnly: boolean, work: (db: pg.PoolClient) => Promise<T>) {
  const db = await pool.connect()
  let broken = false
  try {
    await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
    await db.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='4s'; SET LOCAL jit=off")
    const result = await work(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    try { await db.query('ROLLBACK') } catch { broken = true }
    throw error
  } finally { db.release(broken) }
}

// Scan at most 100 candidate bodies. Only a later, stable root terminal
// can close a turn. A later fragment or a recently received event vetoes it.
// Keep all turn, queue and lifecycle control packets hot.
async function inspect(db: pg.PoolClient, config: SessionLifecycleConfig, target: Target): Promise<Page> {
  const { userId, sessionId, afterId = '0' } = target
  const state = await inspectLifecycleEligibility(db, sessionId, config)
  const r = state.root
  if (!r || r.user_id !== userId || !r.daemon_id || r.daemon_owner !== userId ||
      r.is_subagent || r.owned_names || r.parent_session_id || r.archive_reason || r.archived_at ||
      !r.activity_verified || r.turn_started_at || r.status !== 'idle' || r.cooling_operation_id ||
      !['hot','mixed'].includes(r.content_state) || state.members.length !== 1 ||
      state.sdkChildIds.length || state.prediction.action || state.prediction.blockedReasons.length)
    throw Error('segment_session_ineligible')

  // Bound sparse scans too. A boundary row advances an empty page, while
  // the lateral aggregate checks the entire turn, including later fragments.
  const rows = (await db.query(`WITH window_ids AS MATERIALIZED (
    SELECT id FROM events
    WHERE session_id=$1 AND id>$3 AND body_storage='hot'
    ORDER BY id LIMIT 501
  ), page AS MATERIALIZED (
    SELECT e.id,e.body_header->>'turn_id' AS turn FROM (SELECT id FROM window_ids ORDER BY id LIMIT 500) w
    JOIN events e ON e.id=w.id
    WHERE e.session_id=$1 AND e.user_id=$2 AND e.body_storage='hot'
      AND NOT e.owner_retired AND e.logical_source_session_id=e.session_id
      AND e.created_at < now()-$4::int*interval '24 hours'
      AND e.event_type IN ('agent_text','tool_result') AND e.effect_status IN ('completed','none')
      AND e.body_header->>'actor_scope'='root' AND e.body_header->>'turn_id'<>''
      AND e.body_header->>'agent_id' IS NULL AND e.payload->>'is_subagent' IS DISTINCT FROM 'true'
      AND e.payload->>'resync' IS DISTINCT FROM 'true'
    ORDER BY e.id LIMIT 101
  ), closed AS MATERIALIZED (
    SELECT candidate.turn FROM (SELECT DISTINCT turn FROM page) candidate
    CROSS JOIN LATERAL (
      SELECT 1 FROM events e
      WHERE e.session_id=$1 AND e.body_header->>'turn_id' IS NOT NULL
        AND hashtext(e.body_header->>'turn_id')=hashtext(candidate.turn)
        AND e.body_header->>'turn_id'=candidate.turn
      HAVING bool_and(e.user_id IS NOT DISTINCT FROM $2 AND NOT e.owner_retired
      AND e.logical_source_session_id=$1 AND e.effect_status IN ('completed','none'))
      AND max(e.created_at) < now()-$4::int*interval '24 hours'
      AND max(e.id)=max(e.id) FILTER (WHERE e.event_type='turn_status' AND e.body_storage='hot'
        AND e.body_header->>'actor_scope'='root' AND e.body_header->>'agent_id' IS NULL
        AND e.payload->>'is_subagent' IS DISTINCT FROM 'true' AND e.payload->>'resync' IS DISTINCT FROM 'true'
        AND e.body_header->>'turn_status'='completed')
    ) verified
  )
  SELECT p.id::text, p.id AS sort_id, false AS boundary,CASE WHEN c.turn IS NOT NULL
    AND public.native_event_authority(e.id,$2)->>'state'='current'
    AND e.body_header=session_event_body_header(e.payload)
    THEN octet_length(e.payload::text) END AS bytes
  FROM page p JOIN events e USING(id) LEFT JOIN closed c USING(turn)
  UNION ALL
  SELECT id::text,id,true,NULL FROM (SELECT id FROM window_ids ORDER BY id OFFSET 499 LIMIT 1) boundary
    WHERE (SELECT count(*) FROM window_ids)>500 AND (SELECT count(*) FROM page)<=100 ORDER BY sort_id,boundary`,
  [sessionId,userId,afterId,config.archiveDays])).rows
  const ids: string[] = []
  let budget = Math.min(config.batchBytes, config.maxChunkBytes) - 2048
  let next: string | null = null
  for (const row of rows.slice(0,100)) {
    if (row.bytes != null) {
      if (row.bytes + 128 > budget) {
        if (ids.length) break
        throw Error('segment_record_exceeds_budget')
      }
      ids.push(row.id)
      budget -= row.bytes + 128
    }
    next = row.id
  }
  const records = ids.length ? (await db.query<ArchiveEventBody>(`
    SELECT e.id::text,e.event_type AS "eventType",e.payload FROM events e
    WHERE e.id=ANY($1::bigint[]) AND e.session_id=$2 AND e.user_id=$3
      AND NOT e.owner_retired AND e.body_storage='hot' ORDER BY e.id`, [ids,sessionId,userId])).rows : []
  if (records.length !== ids.length) throw Error('segment_changed')
  return {epoch:r.epoch,daemon:r.daemon_id,records,next:next !== rows.at(-1)?.id || rows.at(-1)?.boundary ? next : null}
}

/** One explicit target, one immutable chunk. No lifecycle job, archive clock,
 * notification or purge transition. Omitting storage is a read-only preview. */
export async function runSessionSegment(pool: pg.Pool, config: SessionLifecycleConfig, target: Target, storage?: ArchiveStorage) {
  const {userId,sessionId,afterId='0'} = target
  if (!Number.isSafeInteger(userId) || userId < 1 || !sessionId || !/^(0|[1-9]\d{0,18})$/.test(afterId)
    || BigInt(afterId)>9223372036854775807n) throw Error('invalid_segment_target')
  if (storage && (!storage.namespace || !sessionLifecycleReadiness(config, storage).execution_ready))
    throw Error('segment_execution_not_ready')
  const page = await transaction(pool,true, async db => {
    if (storage) await assertSessionColdBodiesEnabled(db)
    return inspect(db, config, target)
  })
  const report = {events:page.records.length, nextAfterId:page.next, published:false, rawBytes:0, compressedBytes:0}
  if (!page.records.length) return report
  const binding = {userId,sessionId,activityEpoch:page.epoch,manifestId:randomUUID(),ordinal:0}
  const limits = {maxRawBytes:Math.min(config.batchBytes,config.maxChunkBytes),maxCompressedBytes:config.maxCompressedBytes,maxRecords:100}
  const {bytes,manifest:m} = await encodeArchiveChunk(binding,page.records,limits)
  report.rawBytes = m.rawBytes
  report.compressedBytes = m.compressedBytes
  if (!storage) return report

  const key = archiveObjectKey(m.manifestId,0)
  const fenced = async (db:pg.PoolClient) => {
    await db.query('SELECT pg_advisory_xact_lock($1)',[userId])
    await db.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE',[userId])
    await db.query('SELECT daemon_id FROM daemons WHERE daemon_id=$1 FOR SHARE',[page.daemon])
    await lockSessionMaterializationFence(db,sessionId)
    const locked = await db.query(`SELECT 1 FROM sessions WHERE session_id=$1 AND user_id=$2
      AND activity_epoch=$3 AND daemon_id=$4 AND cardinality(public.native_session_alias_set(ARRAY[$1::text]))=1
      FOR UPDATE`,[sessionId,userId,page.epoch,page.daemon])
    if (!locked.rowCount) throw Error('segment_changed')
    await assertNoSourceProcessingPins(db,userId,[sessionId])
    const current = await inspect(db,config,target)
    if (JSON.stringify(current.records)!==JSON.stringify(page.records)) throw Error('segment_changed')
  }
  // Journal before PUT. Expired, unpublished chunks use the existing object GC.
  await transaction(pool,false,async db => {
    await fenced(db)
    await db.query(`INSERT INTO session_archive_manifests(manifest_id,user_id,session_id,activity_epoch,
      schema_version,codec,state,event_high_water,storage_namespace,upload_deadline)
      VALUES($1,$2,$3,$4,1,'gzip','uploading',$5,$6,now()+interval '10 minutes')`,
      [m.manifestId,userId,sessionId,page.epoch,m.lastEventId,storage.namespace])
    await db.query(`INSERT INTO session_archive_chunks(manifest_id,ordinal,object_key,first_event_id,last_event_id,
      event_count,raw_bytes,compressed_bytes,raw_sha256,compressed_sha256) VALUES($1,0,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [m.manifestId,key,m.firstEventId,m.lastEventId,m.eventCount,m.rawBytes,m.compressedBytes,m.rawSha256,m.compressedSha256])
  })
  await storage.put(key,bytes)
  const read = await readArchiveObject(storage,key,limits.maxCompressedBytes)
  const verified = await decodeArchiveChunk(read,m,binding,limits)
  await transaction(pool,false,async db => {
    await fenced(db)
    const result = await db.query(`UPDATE session_archive_manifests SET state='published',published_at=now(),upload_deadline=NULL
      WHERE manifest_id=$1 AND state='uploading' AND upload_deadline>clock_timestamp() AND storage_namespace=$2`,[m.manifestId,storage.namespace])
    if (result.rowCount!==1) throw Error('segment_staging_expired')
    await publishEventChunk(db,m,verified)
    await db.query("UPDATE sessions SET content_state='mixed' WHERE session_id=$1",[sessionId])
  })
  return {...report,published:true}
}

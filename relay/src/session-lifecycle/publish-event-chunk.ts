import type pg from 'pg'
import type { ArchiveChunkManifest, ArchiveEventBody } from '../session-archive/manifest.js'

/** Caller owns the session fences and publication transaction. */
export async function publishEventChunk(db:pg.PoolClient,m:ArchiveChunkManifest,events:ArchiveEventBody[]) {
  // Check every exported logical body and all projected selector/usage
  // fields before removing any payload. Oversized/unsupported header
  // shapes fail closed and leave the entire hot transaction intact.
  const rows=events.map(e=>({id:e.id,type:e.eventType,payload:e.payload}))
  const moved=await db.query(`UPDATE events e SET body_storage='cold',payload=NULL,body_session_id=e.session_id,body_manifest_id=$1,body_chunk_ordinal=$2,body_owner_user_id=$3,body_activity_epoch=$4
    FROM jsonb_to_recordset($5::jsonb) r(id bigint,type text,payload jsonb)
    WHERE e.id=r.id AND e.session_id=$6 AND e.event_type=r.type AND e.payload=r.payload AND e.body_storage='hot'
      AND NOT e.owner_retired AND (e.user_id=$3 OR e.user_id IS NULL)
      AND NOT EXISTS(SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(e.payload)='object' THEN e.payload ELSE '{}' END) p
        WHERE p.key=ANY(ARRAY['agent','agent_id','event_id','message_id','part_id','revision','streaming','model','effort','turn_id','usage'])
          AND p.value IS DISTINCT FROM session_event_body_header(e.payload)->p.key)
    RETURNING e.id`,[m.manifestId,m.ordinal,m.userId,m.activityEpoch,JSON.stringify(rows),m.sessionId])
  if(moved.rowCount!==rows.length)throw new Error('body changed or header projection incomplete')
}

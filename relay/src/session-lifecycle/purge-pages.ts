import type pg from 'pg'
import type {LifecycleJob} from './repository.js'

export const stages=['usage','outbox','inbox','document_chunks','document_uploads','document_versions','documents','events','finish'] as const
export type Stage=typeof stages[number]
type PhysicalStage=Exclude<Stage,'usage'|'finish'>

// Distinct branches have disjoint session identifiers. In particular a NULL
// owner on an outbox row is not authority to purge another user's inbox.
const outboxBranches=[
  'o.session_id=$1',
  `o.session_id=ANY($2::varchar[]) AND (o.user_id=$3 OR (o.user_id IS NULL AND EXISTS(
      SELECT 1 FROM event_inbox i JOIN session_aliases a ON a.old_session_id=o.session_id
      WHERE i.inbox_id=o.inbox_id AND (i.user_id=$3 OR (i.user_id IS NULL AND i.daemon_id=a.original_daemon_id))
    )))`,
]
const inboxBranches=[
  'inbox.session_id=$1',
  `inbox.session_id=ANY($2::varchar[]) AND (inbox.user_id=$3 OR (inbox.user_id IS NULL AND EXISTS(
      SELECT 1 FROM session_aliases a WHERE a.old_session_id=inbox.session_id AND a.original_daemon_id=inbox.daemon_id
    )))`,
  'inbox.session_id IS NULL AND inbox.materialized_event_id IN (SELECT id FROM events WHERE session_id=$1)',
]
export const purgeInboxScope='('+inboxBranches.join(' OR ')+')'
export const purgeOutboxScope='('+outboxBranches.join(' OR ')+')'

const selection:Record<PhysicalStage,{table:string;alias:string;keys:string[];branches:string[]}>={
  outbox:{table:'realtime_outbox',alias:'o',keys:['outbox_id'],branches:outboxBranches},
  inbox:{table:'event_inbox',alias:'inbox',keys:['inbox_id'],branches:inboxBranches},
  document_chunks:{table:'session_document_upload_chunks',alias:'t',keys:['version_id','chunk_index'],branches:['t.version_id IN (SELECT version_id FROM session_document_uploads WHERE session_id=$1)']},
  document_uploads:{table:'session_document_uploads',alias:'t',keys:['version_id'],branches:['t.session_id=$1']},
  document_versions:{table:'session_document_versions',alias:'t',keys:['version_id'],branches:['t.session_id=$1']},
  documents:{table:'session_documents',alias:'t',keys:['document_id'],branches:['t.session_id=$1']},
  events:{table:'events',alias:'t',keys:['id'],branches:['t.session_id=$1']},
}

// Each branch uses its own route index before merging at most 3 small pages.
// The first remaining primary key is a durable cursor (also after rollback).
const unacknowledgedReceipt = `NOT EXISTS(SELECT 1 FROM daemon_ack_checkpoint c WHERE c.daemon_id=r.daemon_id
  AND c.daemon_generation=r.daemon_generation AND c.ack_seq>=r.seq)`

/** A durable ACK can lag behind an already committed upload. Keep just the
 * receipt while deleting its body, until the contiguous prefix has caught up. */
export async function detachUnacknowledgedSessionReceipts(db:pg.PoolClient,routeParams:unknown[]){
  await db.query(`UPDATE event_inbox_receipt r SET inbox_id=NULL FROM event_inbox inbox
    WHERE inbox.inbox_id=r.inbox_id AND ${purgeInboxScope} AND ${unacknowledgedReceipt}`,routeParams)
}

// Queue the physical objects in the same transaction that removes their chunk
// metadata. A live event/document FK rejects the DELETE and rolls back the queue.
export async function drainArchiveChunkPage(db:pg.PoolClient,manifestId:string,subject:string,limit:number):Promise<number>{
  const result=await db.query(`WITH page AS MATERIALIZED (
      SELECT ordinal FROM session_archive_chunks WHERE manifest_id=$1 ORDER BY ordinal LIMIT $3
    ), removed AS (
      DELETE FROM session_archive_chunks c USING page
      WHERE c.manifest_id=$1 AND c.ordinal=page.ordinal RETURNING c.object_key
    ), queued AS (
      INSERT INTO session_archive_object_deletions AS q
        (storage_namespace,object_key,user_id,session_id,state,deletion_subject_session_id)
      SELECT COALESCE(m.storage_namespace,'legacy-unknown'),r.object_key,m.user_id,m.session_id,
        CASE WHEN m.storage_namespace IS NULL THEN 'blocked' ELSE 'pending' END,$2
      FROM removed r CROSS JOIN session_archive_manifests m WHERE m.manifest_id=$1
      ON CONFLICT(storage_namespace,object_key) DO UPDATE SET deletion_subject_session_id=EXCLUDED.deletion_subject_session_id
      WHERE q.deletion_subject_session_id IS DISTINCT FROM EXCLUDED.deletion_subject_session_id
    ) SELECT count(*)::int AS removed FROM removed`,[manifestId,subject,limit])
  return result.rows[0].removed
}

export async function deletePhysicalPage(db:pg.PoolClient,stage:PhysicalStage,job:LifecycleJob,aliases:string[],limit:number,
  captureInbox:(ids:string[])=>Promise<void>, inboxCursor:string, protectInboxEvents:boolean){
  const {table,alias,keys,branches}=selection[stage]
  const params:unknown[]=[job.sessionId]
  if(stage==='outbox'||stage==='inbox')params.push(aliases,job.userId)
  let pageFilter=''
  if(stage==='inbox'){
    params.push(inboxCursor)
    pageFilter=' AND inbox.inbox_id>$4::bigint'
  }
  if(stage==='events' && protectInboxEvents){
    // A sole accounting source may still hold an FK to its materialized event.
    pageFilter=' AND NOT EXISTS(SELECT 1 FROM event_inbox i WHERE i.materialized_event_id=t.id)'
  }
  if(stage==='document_versions'){
    // Keep the referenced version until its document is deleted. After the
    // historical pages drain, each document cascades at most one version.
    pageFilter=` AND NOT EXISTS(SELECT 1 FROM session_documents d
      WHERE d.document_id=t.document_id AND d.latest_version_id=t.version_id)`
  }
  params.push(limit)
  const keyList=keys.join(',')
  const bound='LIMIT $'+params.length
  const candidates=branches.map(condition=>
    `(SELECT ${keyList} FROM ${table} ${alias} WHERE (${condition})${pageFilter} ORDER BY ${keyList} ${bound})`
  ).join(' UNION ALL ')
  if(stage==='inbox'){
    const rows=await db.query(`SELECT i.inbox_id::text AS id FROM event_inbox i JOIN
      (SELECT * FROM (${candidates}) candidates ORDER BY inbox_id ${bound}) page USING(inbox_id)
      ORDER BY i.inbox_id FOR UPDATE OF i`,params)
    const ids:string[]=rows.rows.map(r=>r.id)
    if(!ids.length)return 0
    await captureInbox(ids)
    await db.query(`UPDATE event_inbox_receipt r SET inbox_id=NULL WHERE r.inbox_id=ANY($1::bigint[]) AND ${unacknowledgedReceipt}`,[ids])
    const removed=await db.query('DELETE FROM event_inbox WHERE inbox_id=ANY($1::bigint[])',[ids])
    if(removed.rowCount!==ids.length)throw Error('purge inbox page changed while fenced')
    return ids.length
  }
  const {rows:[page]}=await db.query(`WITH page AS MATERIALIZED (
      SELECT * FROM (${candidates}) candidates ORDER BY ${keyList} ${bound}
    ), removed AS (
      DELETE FROM ${table} d USING page p WHERE ${keys.map(k=>`d.${k}=p.${k}`).join(' AND ')} RETURNING 1
    ) SELECT (SELECT count(*)::int FROM page) AS chosen, (SELECT count(*)::int FROM removed) AS affected`,params)
  if(page.chosen!==page.affected)throw Error('purge page changed while fenced')
  return page.affected as number
}

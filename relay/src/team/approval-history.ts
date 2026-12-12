import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type pg from 'pg'
import { readTeamApprovalNotices, serializeTeamInteractions } from './approval-notices.js'

export interface ApprovalHistoryQuery { before?: string; after?: string }
type DB = pg.PoolClient
interface Services {
  authorize(db: DB): Promise<pg.QueryResultRow>
  recover(db: DB, events?: string[]): Promise<string[] | null>
  link(db: DB, items?: string[]): Promise<void>
  policies(db: DB, full: boolean): Promise<pg.QueryResultRow[]>
}

interface PagePosition { event: string | null; item: [string,string] | null }
interface Cursor {
  scope: string
  snapshot: string
  own: string | null
  policy: string
  retry: string[] | null
  page?: PagePosition
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
// Hide cluster transaction metadata and bind positions to a server-issued
// snapshot. Relays in the same deployment use the same authentication secret.
const key = createHash('sha256').update('pocketctl/team-approval-cursor/v1\0')
  .update(process.env.JWT_SECRET || randomBytes(32)).digest()
function encode(cursor: Cursor) {
  const iv=randomBytes(12)
  const cipher=createCipheriv('aes-256-gcm',key,iv)
  const data=Buffer.concat([cipher.update(JSON.stringify(cursor),'utf8'),cipher.final()])
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url')
}
function decode(raw: string, scope: string, page: boolean): Cursor | null {
  try {
    if (raw.length>16000) return null
    const data=Buffer.from(raw,'base64url')
    const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
    cipher.setAuthTag(data.subarray(12,28))
    const c=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString()) as Cursor
    return c.scope===scope && Boolean(c.page)===page ? c : null
  } catch { return null }
}

// Two disjoint ranges on the same index. Looking only at MAX(xid) misses an
// older transaction that was still open when a newer approval committed.
async function changes(db: DB,session: string,user: number,c: Cursor,limit: number) {
  const [,upper,pending] = c.snapshot.split(':')
  // History positions can be much older than the live cursor. Only explicit
  // invalidations affect them, regardless of the volume of intervening deltas.
  const filter = `team_session_id=$1 AND owner_id IN (0,$2) AND changed_xid IS DISTINCT FROM $5::bigint
    ${c.page ? "AND kind='reset' AND identity=''" : ''}`
  const params = [session,user,upper,pending ? pending.split(',') : [],c.own,limit+1]
  return (await db.query<{kind:string;identity:string}>(`
    SELECT kind,identity FROM team_interaction_changes WHERE ${filter} AND changed_xid >= $3
    UNION ALL SELECT kind,identity FROM team_interaction_changes WHERE ${filter} AND changed_xid = ANY($4::bigint[])
    LIMIT $6`,params)).rows
}

const privateLinks = `FROM team_private_interaction_links l
  JOIN attention_items i ON i.item_id=l.attention_item_id AND i.user_id=l.owner_user_id
  JOIN collaboration_calls c ON c.call_id=l.call_id AND c.team_session_id=l.team_session_id AND c.native_session_id=i.session_id
  JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
  JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.owner_user_id=i.user_id
  JOIN daemons d ON d.daemon_id=i.daemon_id AND d.user_id=i.user_id`
const ownerFilter = 'l.team_session_id=$1 AND l.owner_user_id=$2'
const pendingStates = "('open','snoozed','submitting','result_unknown')"
const noticeFilter = "kind='status' AND content='waiting_owner' AND native_source_event_id IS NOT NULL"

async function pageKeys(db: DB,session: string,user: number,limit: number,position?: PagePosition) {
  const events = new Set<string>(), items = new Set<string>()
  const next: PagePosition = {event:null,item:null}
  if (!position || position.event!==null) {
    const rows = (await db.query(`SELECT event_id,event_seq FROM collaboration_events
      WHERE team_session_id=$1 AND ${noticeFilter} ${position ? 'AND event_seq<$3' : ''}
      ORDER BY event_seq DESC LIMIT $2`,position ? [session,limit+1,position.event] : [session,limit+1])).rows
    for (const row of rows.slice(0,limit)) events.add(row.event_id)
    if (rows.length>limit) next.event=rows[limit-1].event_seq
  }
  if (!position || position.item!==null) {
    // Event-backed cards page by their immutable public sequence. Questions and
    // older private requests without a public notice page by the link's immutable key.
    const rows = (await db.query(`SELECT i.item_id,
      to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      ${privateLinks} WHERE ${ownerFilter}
      ${position ? 'AND (l.created_at,l.attention_item_id)<($4::timestamptz,$5::uuid)' : ''}
      AND (i.kind<>'approval' OR NOT EXISTS (
        SELECT 1 FROM collaboration_events n JOIN events src ON src.id=n.native_source_event_id
        JOIN sessions s ON s.session_id=src.session_id AND s.daemon_id=i.daemon_id AND s.user_id=i.user_id
        WHERE n.team_session_id=l.team_session_id AND n.call_id=l.call_id AND n.author_offer_id=c.offer_id
        AND n.kind='status' AND n.content='waiting_owner' AND src.event_type='approval_request' AND src.session_id=i.session_id
        AND (src.id=i.source_event_id OR (md5(src.payload->>'request_id')=md5(i.request_id) AND src.payload->>'request_id'=i.request_id))))
      ORDER BY l.created_at DESC,l.attention_item_id DESC LIMIT $3`,
      position ? [session,user,limit+1,...position.item!] : [session,user,limit+1])).rows
    for (const row of rows.slice(0,limit)) items.add(row.item_id)
    if (rows.length>limit) next.item=[rows[limit-1].at,rows[limit-1].item_id]
  }
  if (!position) {
    const active = await db.query(`SELECT i.item_id ${privateLinks} WHERE ${ownerFilter} AND i.state IN ${pendingStates}
      ORDER BY i.updated_at DESC,i.item_id DESC LIMIT $3`,[session,user,limit])
    for (const row of active.rows) items.add(row.item_id)
    const shared = await db.query(`SELECT n.event_id FROM collaboration_sessions s
      JOIN team_agent_offers o ON o.team_id=s.team_id
      JOIN attention_items i ON i.user_id=o.owner_user_id AND i.daemon_id=o.daemon_id AND i.kind='approval' AND i.state IN ${pendingStates}
      JOIN collaboration_events n ON n.native_source_event_id=i.source_event_id AND n.author_offer_id=o.offer_id
        AND n.team_session_id=s.team_session_id AND n.kind='status' AND n.content='waiting_owner'
      WHERE s.team_session_id=$1 ORDER BY n.event_seq DESC LIMIT $2`,[session,limit])
    for (const row of shared.rows) events.add(row.event_id)
  }
  return {events,items,next:next.item || next.event ? next : undefined}
}

async function hydrate(db: DB,session: string,user: number,events: Set<string>,items: Set<string>) {
  if (items.size) {
    const matched = await db.query(`SELECT DISTINCT n.event_id ${privateLinks}
      JOIN events src ON src.event_type='approval_request' AND src.session_id=i.session_id
        AND (src.id=i.source_event_id OR (md5(src.payload->>'request_id')=md5(i.request_id) AND src.payload->>'request_id'=i.request_id))
      JOIN collaboration_events n ON n.native_source_event_id=src.id AND n.team_session_id=l.team_session_id
        AND n.call_id=l.call_id AND n.kind='status' AND n.content='waiting_owner'
      WHERE ${ownerFilter} AND i.kind='approval' AND i.item_id=ANY($3::uuid[])`,[session,user,[...items]])
    for (const row of matched.rows) events.add(row.event_id)
  }
  const approvals = events.size ? await readTeamApprovalNotices(db,session,100,[...events]) : []
  const candidates = new Set(items)
  for (const n of approvals) if (n.item_id) candidates.add(n.item_id)
  const rows = candidates.size ? (await db.query(`SELECT i.*,l.call_id,a.state AS auto_state ${privateLinks}
    LEFT JOIN team_call_approval_attempts a ON a.item_id=i.item_id AND a.call_id=l.call_id
    WHERE ${ownerFilter} AND i.item_id=ANY($3::uuid[])
    ORDER BY (i.state IN ${pendingStates}) DESC,i.updated_at DESC,i.item_id DESC`,[session,user,[...candidates]])).rows : []
  return serializeTeamInteractions(rows,approvals)
}

function policyDigest(calls: pg.QueryResultRow[]) {
  return digest(calls.map(({approved,...rest})=>rest).sort((a,b)=>String(a.call_id).localeCompare(String(b.call_id))))
}

async function read(db: DB,session: string,user: number,limit: number,query: ApprovalHistoryQuery,services: Services) {
  const access = await services.authorize(db)
  const scope = digest([1,session,user,access])
  const meta = (await db.query(`SELECT txid_current_snapshot()::text AS snapshot,
    EXISTS(SELECT 1 FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
      WHERE c.team_session_id=$1 AND o.owner_user_id=$2 AND o.provider='claude-code'
      AND c.state IN ('accepted','dispatched') AND c.finished_at IS NULL) AS live`,[session,user])).rows[0]
  const cursor: Cursor = {scope,snapshot:meta.snapshot,own:null,policy:policyDigest([]),retry:[]}
  const raw = query.after ?? query.before
  const previous = raw===undefined ? null : decode(raw,scope,query.before!==undefined)
  const empty = {approval_groups_v1:true,items:[],shared_approvals:[],private_cursor:''}
  const reset = () => ({...empty,reset_required:true,sync_cursor:encode(cursor)})
  if (raw!==undefined && (!previous || BigInt(previous.snapshot.split(':')[1])>BigInt(cursor.snapshot.split(':')[1]))) return reset()
  let keys = previous ? await changes(db,session,user,previous,limit*2) : []
  if (keys.some(k=>k.kind==='reset') || keys.length>limit*2) return reset()
  const delta = query.after!==undefined
  const head = !previous
  let next: PagePosition | undefined
  let events = new Set<string>(), items = new Set<string>()
  const changedEvents = keys.filter(k=>k.kind==='event').map(k=>k.identity)
  const retryAll=previous?.retry===null
  const retryIds=new Set([...(previous?.retry ?? []),...changedEvents])
  const recovering=head || (delta && (retryAll || retryIds.size>0))
  if (recovering) cursor.retry=await services.recover(db,head || retryAll ? undefined : [...retryIds])
  if (head) await services.link(db)
  if (delta) {
    // Repairs above can create an item in this same transaction.
    if (recovering) keys=await changes(db,session,user,previous!,limit*2)
    if (keys.length>limit*2) return reset()
    events=new Set(keys.filter(k=>k.kind==='event').map(k=>k.identity))
    items=new Set(keys.filter(k=>k.kind==='item').map(k=>k.identity))
    if (items.size) await services.link(db,[...items])
  } else {
    const page=await pageKeys(db,session,user,limit,previous?.page)
    events=page.events; items=page.items; next=page.next
  }
  const data=await hydrate(db,session,user,events,items)
  const returnedItems=new Set(data.items.map(item=>item.item_id))
  const returnedEvents=new Set<string>(data.shared_approvals.map(n=>n.event_id))
  for (const item of data.items) if ('event_id' in item && item.event_id) returnedEvents.add(item.event_id)
  const removedItems=delta ? [...items].filter(id=>!returnedItems.has(id)) : []
  const removedEvents=delta ? [...events].filter(id=>!returnedEvents.has(id)) : []
  let calls: pg.QueryResultRow[] | undefined
  if (head || delta) {
    // Recheck sent attempts on the read snapshot: an item resolution can
    // commit after a racing dispatch has already dirtied the policy counter.
    const sent=meta.live && items.size>0 && (await db.query(`SELECT EXISTS (SELECT 1
      FROM team_call_approval_attempts WHERE item_id=ANY($1::uuid[]) AND state='sent') AS updated`,[[...items]])).rows[0].updated
    const full=head || sent || keys.some(k=>k.kind==='policy')
    const policies=meta.live ? await services.policies(db,full) : []
    cursor.policy=policyDigest(policies)
    if (full || cursor.policy!==previous?.policy) calls=full || !meta.live ? policies : await services.policies(db,true)
  }
  // When our link/repair writes fall beyond the assigned snapshot's xmax,
  // this actor already consumed them. Other actors still observe the change.
  if (head || items.size || recovering) {
    cursor.own=(await db.query('SELECT txid_current_if_assigned()::text AS xid')).rows[0].xid
  }
  return {...empty,...data,private_cursor:data.items.map(i=>`${i.item_id}:${i.revision}`).join(','),
    sync_cursor:encode(cursor),...(!delta ? {next_before:next ? encode({...cursor,page:next}) : null} : {}),
    ...(next ? {more_approvals:true} : {}),...(calls ? {approval_calls:calls} : {}),
    ...(removedItems.length ? {removed_item_ids:removedItems} : {}),...(removedEvents.length ? {removed_event_ids:removedEvents} : {})}
}

export async function readApprovalHistory(pool: pg.Pool,session: string,user: number,limit: number,query: ApprovalHistoryQuery,services: Services) {
  const db=await pool.connect()
  try {
    for (let attempt=0;;attempt++) {
      try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        const view=await read(db,session,user,limit,query,services)
        await db.query('COMMIT')
        return view
      } catch (error) {
        await db.query('ROLLBACK')
        const {code}=error as {code?: string}
        if (attempt>=2 || (code!=='40001' && code!=='40P01')) throw error
      }
    }
  } finally { db.release() }
}

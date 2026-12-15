import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { EVENT_BODY_COLUMNS, hydratePostgresEventRows } from '../session-history/postgres-reader.js'
import { str, streamDisplayId, type ShareEvent } from './model.js'
import { PAGE_BYTES, PAGE_ROWS } from './page.js'
import { ShareConflict } from './store.js'
import type { TurnRef } from './selection.js'

export interface Block { start:number; end:number; bytes:number; digest:string }
interface Head {
  id:string; type:string; digest:string; bytes:number; stream?:string; part?:string
  message?:string; call?:string; live?:boolean; event?:string; cold?:boolean
}
interface CatalogHead extends TurnRef {
  time:Date; prompt:string; proof:string; count:number; bytes:number; heads?:Head[]
}

// Bind the exact source identity, body (or immutable archive locator) and time.
// No SQL aggregate contains a conversation body. Even a one-turn session can
// contain thousands of repeated transport envelopes.
const proof = `encode(sha256(convert_to(jsonb_build_array(e.id,e.event_type,e.logical_source_session_id,
  extract(epoch from e.created_at),e.body_storage,e.body_manifest_id,e.body_chunk_ordinal,
  e.body_owner_user_id,e.body_session_id,e.body_activity_epoch,COALESCE(e.payload,e.body_header))::text,'UTF8')),'hex')`
export async function catalogHeads(pool:Pool, session:string, owner:number,
  options:{through?:string;after?:string;limit?:number;refs?:TurnRef[];plan?:boolean}={}) {
  const {through,after,limit,refs,plan} = options
  const {rows} = await pool.query<CatalogHead>(`
    WITH sources AS MATERIALIZED (
      SELECT logical_source_session_id,public.native_session_authority(logical_source_session_id,$2,NULL) AS auth
      FROM (SELECT DISTINCT logical_source_session_id FROM events WHERE session_id=$1 AND user_id=$2) AS origins
    ), base AS (
      SELECT e.id,e.logical_source_session_id,e.created_at,e.event_type,
        p->>'turn_id' AS turn,p->>'turn_status' AS status,${proof} AS digest,
        COALESCE(octet_length(e.payload::text),2048) AS bytes
        ${plan ? `,jsonb_build_object('stream',p->>'stream_id','part',p->>'part_id','message',p->>'message_id',
          'call',p->>'call_id','event',p->>'event_id','live',p->'streaming'='true'::jsonb,'cold',e.body_storage='cold') AS meta` : ''}
      FROM events e CROSS JOIN LATERAL (SELECT COALESCE(e.payload,e.body_header) AS p) AS body
      LEFT JOIN sources a USING(logical_source_session_id)
      WHERE e.session_id=$1 AND NOT e.owner_retired AND (e.user_id IS NULL OR
        (e.user_id=$2 AND a.auth->>'state'='current' AND a.auth->>'sessionId'=e.session_id))
        AND ($3::bigint IS NULL OR e.id<=$3) AND e.event_type IN ('user_text','agent_text','tool_call','tool_result','turn_status')
        AND COALESCE(p->>'actor_scope',CASE WHEN COALESCE(p->>'agent_id','')='' THEN 'root' END)='root'
        ${refs ? `AND (e.logical_source_session_id,p->>'turn_id') IN (
          SELECT logical_source_session_id,COALESCE(payload,body_header)->>'turn_id'
          FROM events WHERE session_id=$1 AND id=ANY($6::bigint[]))` : ''}
    )
    SELECT min(id)::text AS id,min(created_at) AS time,count(*)::int AS count,sum(bytes)::float8 AS bytes,
      min(id) FILTER(WHERE event_type='user_text') AS prompt,
      (array_agg(digest ORDER BY id) FILTER(WHERE event_type='user_text'))[1] AS proof,
      encode(sha256(convert_to(string_agg(digest,'' ORDER BY id),'UTF8')),'hex') AS version
      ${plan ? `,json_agg(meta || jsonb_build_object('id',id::text,'type',event_type,'digest',digest,'bytes',bytes)
        ORDER BY id) AS heads` : ''}
    FROM base WHERE turn<>'' GROUP BY logical_source_session_id,turn
    HAVING min(id)>$4::bigint AND bool_or(event_type='user_text')
      AND (array_agg(status ORDER BY id DESC) FILTER (WHERE event_type='turn_status'))[1]='completed'
    ORDER BY min(id) LIMIT $5`,[session,owner,through??null,after??'0',limit??null,...(refs?[refs.map(t=>t.id)]:[])])
  if (refs) {
    const expected = new Map(refs.map(t=>[t.id,t.version]))
    if (rows.length!==refs.length || rows.some(t=>expected.get(t.id)!==t.version)) throw new ShareConflict()
  }
  return rows
}

const digest = (proofs:string[]) => createHash('sha256').update(proofs.join('')).digest('hex')
interface Source extends ShareEvent {id:string; digest:string; payload:Record<string,unknown>}
// Never keep the whole envelope or a decoded archive chunk across IO batches.
async function* bodies(pool:Pool,session:string,ids:string[]) {
  for (let i=0;i<ids.length;i+=256) {
    const batch = ids.slice(i,i+256)
    const result = await pool.query<Source>(`
      SELECT e.id::text,e.session_id,e.event_type,e.payload,e.created_at,${EVENT_BODY_COLUMNS},${proof} AS digest
      FROM events e WHERE e.session_id=$1 AND e.id=ANY($2::bigint[])`,[session,batch])
    const rows = await hydratePostgresEventRows(pool,session,result.rows)
    const found = new Map(rows.map(r=>[String(r.id),r]))
    for (const id of batch) {
      const row=found.get(id)
      const p=row?.payload
      if (!row || !p || !str(p.turn_id) || (p.type && p.type!==row.event_type)
          || (p.actor_scope ? p.actor_scope!=='root' : !!p.agent_id)) throw new ShareConflict()
      yield row
    }
  }
}
export async function prompts(pool:Pool,session:string,heads:CatalogHead[]) {
  const result = []
  for await (const row of bodies(pool,session,heads.map(t=>t.prompt))) {
    const head:CatalogHead=heads[result.length]
    if (row.digest!==head.proof || row.event_type!=='user_text') throw new ShareConflict()
    const p=row.payload
    const question=str(p.snapshot??p.text??p.content)
    result.push({id:head.id,version:head.version,time:head.time,question:question.slice(0,240).replace(/[\uD800-\uDBFF]$/,''),answer:'',tools:[],matches:[]})
  }
  return result
}

// A stream (including its replay generations) and a tool call with its result
// are indivisible for projection and redaction. Group by first occurrence, even
// when two streams are interleaved. The stored manifest contains no identities
// from the payload, only IDs, page boundaries and SHA-256 commitments.
function blocks(heads:Head[]) {
  const units = new Map<string,Head[]>()
  const seen = new Set<string>()
  let previous:string|undefined
  for (const h of heads) {
    if (h.type==='turn_status') continue
    const event=h.event && JSON.stringify([h.type,h.event])
    if (event && seen.has(event)) continue
    if (event) seen.add(event)
    let key=h.id
    if (h.type==='user_text') key='user'
    else if (h.type==='agent_text') {
      if (h.stream) key='stream:'+streamDisplayId(h.stream)
      else if (h.part) key='part:'+(h.message??'')+':'+h.part
      else if (h.message) key='message:'+h.message
      else if (previous) key=previous
    } else if (h.call) key='tool:'+h.call
    previous = h.type==='agent_text' && h.live ? key : undefined
    const group=units.get(key)??[]
    group.push(h)
    units.set(key,group)
  }
  const pages:Block[]=[], ids:string[]=[], proofs:string[]=[]
  let bytes=0
  function flush() {
    pages.push({start:ids.length-proofs.length,end:ids.length,bytes,digest:digest(proofs)})
    proofs.length=0
    bytes=0
  }
  for (const group of units.values()) {
    const size=group.reduce((n,h)=>n+h.bytes,0)
    if (proofs.length && (proofs.length+group.length>PAGE_ROWS || bytes+size>PAGE_BYTES)) flush()
    for (const h of group) { ids.push(h.id); proofs.push(h.digest) }
    bytes+=size
  }
  if (proofs.length) flush()
  if (!pages.length) throw new ShareConflict()
  return {ids,pages}
}

export async function planTurns(pool:Pool,session:string,owner:number,refs:TurnRef[]) {
  const heads=await catalogHeads(pool,session,owner,{refs,plan:true})
  const plans=[]
  for (const {id,version,time,heads:source} of heads) {
    // Cold headers omit call_id. Resolve only missing group identities,
    // through the same archive reader and ownership gates as normal reads.
    const missing=source!.filter(h=>h.cold && h.type.startsWith('tool_'))
    let i=0
    for await (const row of bodies(pool,session,missing.map(h=>h.id))) {
      const h=missing[i++]
      if (row.digest!==h.digest) throw new ShareConflict()
      h.call=str(row.payload.call_id)
    }
    plans.push({id,version,time,...blocks(source!)})
  }
  return plans
}

const projectionKeys=['turn_id','event_id','msg_id','request_id','message_id','part_id','snapshot','content','text',
  'stream_id','chunk_seq','byte_offset','total_bytes','final','streaming','previous_event_id','revision','replace',
  'call_id','tool','input','output','result','error','status','is_error','exit_code']
export async function readBlocks(pool:Pool,session:string,work:{ids:string[];digest:string}[]) {
  const source = bodies(pool,session,work.flatMap(w=>w.ids))
  const result:ShareEvent[][]=[]
  for (const block of work) {
    const rows:ShareEvent[]=[], proofs:string[]=[]
    let turn:string|undefined
    for (const id of block.ids) {
      const row=(await source.next()).value
      if (!row || row.id!==id) throw new ShareConflict()
      proofs.push(row.digest)
      const payload:Record<string,unknown>={}
      for (const k of projectionKeys) if (k in row.payload) payload[k]=row.payload[k]
      turn??=str(payload.turn_id)
      if (turn!==payload.turn_id) throw new ShareConflict()
      rows.push({id,event_type:row.event_type,created_at:row.created_at,payload})
    }
    if (digest(proofs)!==block.digest) throw new ShareConflict()
    result.push(rows)
  }
  return result
}

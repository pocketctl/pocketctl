import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { redact, type Match } from '../redact-sensitive-text.js'
import { projectShareEvents, readable, str, type ShareEvent } from './model.js'
import { readSharePage, PAGE_BYTES, PAGE_ROWS, type Position, type SharePage } from './page.js'
import { catalogHeads, planTurns, prompts, readBlocks, type Block } from './turn-pages.js'
import { ShareConflict, type ShareRecord } from './store.js'

export interface TurnRef { id: string; version: string }
export interface ManifestEntry { ids: string[]; version: string; pages?: Block[] }
export interface ShareSettings {
  title: string; access: 'self' | 'public'; ttl_seconds: 900 | 86400 | 604800
  redact: boolean; turns: TurnRef[]
}
export interface PreparedShare extends Omit<ShareSettings,'turns'> {
  fingerprint: string; entries: ManifestEntry[]
}
export { redact, type Match }
const hash = (obj: unknown) => createHash('sha256').update(JSON.stringify(obj)).digest('hex')
export function parseSettings(value: unknown): ShareSettings | null {
  const b = value as Record<string,unknown> | null
  if (!b || typeof b.title !== 'string' || !b.title.trim() || b.title.length > 256 ||
      (b.access !== 'self' && b.access !== 'public') || typeof b.redact !== 'boolean' ||
      (!b.redact && b.confirmed !== true) ||
      (b.ttl_seconds !== 900 && b.ttl_seconds !== 86400 && b.ttl_seconds !== 604800) ||
      !Array.isArray(b.turns) || !b.turns.length || b.turns.some(t =>
        typeof t?.id !== 'string' || !/^[1-9]\d{0,18}$/.test(t.id) ||
        typeof t.version !== 'string' || !/^[a-f0-9]{64}$/.test(t.version))) return null
  const turns = b.turns.map(({id,version}) => ({id,version}))
  if (new Set(turns.map(t => t.id)).size !== turns.length) return null
  return { title:b.title.trim(), access:b.access, ttl_seconds:b.ttl_seconds, redact:b.redact, turns }
}

async function upper(pool: Pool, session: string) {
  return (await pool.query('SELECT COALESCE(max(id),0)::text AS last FROM events WHERE session_id=$1',[session])).rows[0].last as string
}

// Reassemble streams before redacting. Never persist message bodies or pass
// source envelopes, hidden metadata or unprocessed chunks to the viewer.
export function projectSelection(rows: ShareEvent[], masked: boolean, matches?: Match[]) {
  const first = rows[0]?.payload as Record<string,unknown> | undefined
  const turn = str(first?.turn_id)
  let status = ''
  for (const row of rows) {
    const p = row.payload as Record<string,unknown> | null
    if (!turn || p?.turn_id !== turn || (p.type && p.type !== row.event_type) ||
      (p.actor_scope ? p.actor_scope !== 'root' : !!p.agent_id)) throw new ShareConflict()
    if (row.event_type === 'turn_status') status = str(p.turn_status)
  }
  if (status !== 'completed') throw new ShareConflict()
  const events = projectBlock(rows, String(rows[0].id), masked, matches)
  if (!events.some(e => e.event_type === 'user_text')) throw new ShareConflict()
  return events
}

function projectBlock(rows: ShareEvent[], turnId: string, masked: boolean, matches?: Match[]) {
  const events: ShareEvent[] = []
  const clean = (s: string) => masked ? redact(s, matches) : s
  const add = (source: ShareEvent, event_type: string, fields: Record<string, unknown>) => {
    events.push({id:String(source.id),created_at:source.created_at,event_type,payload:{turn_id:turnId,...fields}})
  }
  for (const group of projectShareEvents(rows)) for (const item of group.items) {
    const source = item.records[0]
    if (item.kind === 'user' || item.kind === 'agent') {
      add(source, item.kind === 'user' ? 'user_text' : 'agent_text', {text:clean(item.text), streaming:!!item.incomplete})
    } else if (item.kind === 'tool') {
      const tool = clean(item.label), call_id = String(source.id)
      const call = item.records.find(r => r.event_type === 'tool_call')
      const result = item.records.find(r => r.event_type === 'tool_result')
      if (call) add(call,'tool_call',{tool,call_id,input:clean(readable(item.input))})
      if (result) add(result,'tool_result',{tool,call_id,output:clean(item.output ?? ''),is_error:!!item.failed,streaming:!!item.incomplete})
    }
  }
  return events
}
// Read adjacent short turns together, using the same byte, row, ownership
// and archive chunk bounds as the existing share reader. Keep bigint keys as
// strings, and restore manifest order even for interleaved turns.
const TURN_ROWS = 8192
async function* hydrateTurns<T extends {ids:string[]}>(pool: Pool, session: string, entries: T[]) {
  for (let i = 0; i < entries.length;) {
    const group: T[] = []
    let count = 0
    do {
      const entry = entries[i++]
      if (!entry.ids.length || entry.ids.length > TURN_ROWS) throw new ShareConflict()
      group.push(entry)
      count += entry.ids.length
    } while (i < entries.length && count + entries[i].ids.length <= PAGE_ROWS)
    const found = new Map<string,ShareEvent>()
    const ids = group.flatMap(entry=>entry.ids)
    let bytes = 0
    for (let offset=0; offset<ids.length; offset+=PAGE_ROWS) {
      const batch = ids.slice(offset,offset+PAGE_ROWS)
      const through = batch.reduce((a,b)=>BigInt(a)>BigInt(b)?a:b)
      let next: Position | undefined = {after:'0',through}
      while (next) {
        const page: SharePage = await readSharePage(pool,session,next,batch)
        for (const row of page.events) {
          bytes += Buffer.byteLength(JSON.stringify(row))
          if (bytes > 8 * 1024 * 1024) throw new ShareConflict()
          found.set(String(row.id),row)
        }
        next = page.next
      }
    }
    if (found.size !== ids.length) throw new ShareConflict()
    for (const entry of group) yield {entry, rows:entry.ids.map(id=>found.get(id)!)}
  }
}
function summary(events: ShareEvent[]) {
  const items = projectShareEvents(events).flatMap(t => t.items)
  return {
    question: items.filter(i=>i.kind==='user').map(i=>i.text).join('\n'),
    answer: items.filter(i=>i.kind==='agent').map(i=>i.text).join('\n'),
    tools: items.filter(i=>i.kind==='tool').map(i=>[i.label,i.input,i.output].filter(Boolean).join('\n')),
  }
}
export function fingerprint(settings: ShareSettings) { return hash(settings) }
export async function prepareShare(pool: Pool, session: string, owner: number, settings: ShareSettings): Promise<PreparedShare> {
  const {turns,title,...options} = settings
  const plans = await planTurns(pool,session,owner,turns)
  const entries = plans.map(({ids,version,pages})=>({ids,version,pages}))
  return {...options, title:settings.redact ? redact(title) : title, entries, fingerprint:fingerprint(settings)}
}

export async function selectedPage(pool: Pool, link: ShareRecord, cursor?: Position): Promise<SharePage> {
  const position = cursor ?? {after:'0',through:String(link.turn_count)}
  if (position.through !== String(link.turn_count)) throw new ShareConflict()
  const first = await pool.query('SELECT pages IS NOT NULL AS paged FROM session_share_turns WHERE share_id=$1 AND ordinal=1',[link.id])
  if (first.rows[0]?.paged) {
    const {completed,offset} = splitPosition(position)
    // Slice in Postgres so a detail request never ships every event ID
    // from this turn (or the next fifteen turns) back to the Relay.
    const {rows} = await pool.query<Slice & {ordinal:number}>(`
      SELECT ordinal,ids[1] AS turn,ids[(part->>'start')::int+1:(part->>'end')::int] AS ids,
             part->>'digest' AS digest,(part->>'bytes')::float8 AS bytes,
             page_index+1<jsonb_array_length(pages) AS more
      FROM session_share_turns
      CROSS JOIN LATERAL (SELECT CASE WHEN ordinal=$2::int+1 THEN $3::int ELSE 0 END AS page_index) AS pos
      CROSS JOIN LATERAL (SELECT pages->page_index AS part) AS selected
      WHERE share_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT 16`, [link.id,completed,offset])
    if (rows.some((r,i)=>r.ordinal!==completed+i+1)) throw new ShareConflict()
    const page = await contentPage(pool,link.session_id,rows,offset,!!link.redacted)
    const events = page.parts.flatMap(p=>p.events)
    // A verified block may consist entirely of message metadata. Its
    // position still advances. Missing blocks and digest failures must fail.
    if (!page.parts.length) throw new ShareConflict()
    return {position,events,next:advance(position,page)}
  }
  // Earlier configured links have a single digest over the entire projection.
  // A configured position counts whole turns and an offset inside the
  // current turn. Redact first, then seek to the requested visible events.
  let completed = Math.floor(Number(position.after)/TURN_ROWS)
  let offset = Number(position.after)%TURN_ROWS
  const {rows} = await pool.query<{ordinal:number;ids:string[];version:string}>(`
    SELECT ordinal,ids,version FROM session_share_turns
    WHERE share_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT 16`, [link.id,completed])
  const events: ShareEvent[] = []
  let bytes = 0
  for await (const {entry,rows:source} of hydrateTurns(pool,link.session_id,rows)) {
    if (entry.ordinal !== completed+1) throw new ShareConflict()
    const original = projectSelection(source,false)
    if (hash([entry.ids,original]) !== entry.version) throw new ShareConflict()
    const turn = link.redacted ? projectSelection(source,true) : original
    if (offset >= turn.length) throw new ShareConflict()
    if (events.length && (events.length+turn.length>PAGE_ROWS || bytes+Buffer.byteLength(JSON.stringify(turn))>PAGE_BYTES)) break
    for (; offset<turn.length; offset++) {
      const size = Buffer.byteLength(JSON.stringify(turn[offset]))
      if (events.length && (events.length === PAGE_ROWS || bytes+size>PAGE_BYTES)) break
      events.push(turn[offset])
      bytes += size
    }
    if (offset !== turn.length) break
    offset = 0
    completed++
    if (events.length === PAGE_ROWS || bytes >= PAGE_BYTES) break
  }
  if (!events.length) throw new ShareConflict()
  const after = String(completed*TURN_ROWS+offset)
  return {position,events,next:completed < link.turn_count! ? {after,through:position.through} : undefined}
}

// New cursors address a turn and a logical page within it. Keep legacy cursor
// arithmetic above unchanged so already-issued links and open readers survive.
const STRIDE=1_000_000_000
function splitPosition({after}:Position) {
  return {completed:Math.floor(Number(after)/STRIDE),offset:Number(after)%STRIDE}
}
function advance(position:Position,page:{done:number;offset:number}) {
  const completed=splitPosition(position).completed+page.done
  return completed<Number(position.through)
    ? {after:String(completed*STRIDE+page.offset),through:position.through} : undefined
}

interface Slice { ids:string[]; turn:string; bytes:number; digest:string; more:boolean }
async function contentPage(pool:Pool,session:string,entries:Slice[],offset:number,masked:boolean,inspect=false) {
  const work:Slice[]=[]
  let done=0, count=0, bytes=0
  for (const entry of entries) {
    if (!entry.digest || !entry.ids?.length) throw new ShareConflict()
    if (work.length && (count+entry.ids.length>PAGE_ROWS || bytes+entry.bytes>PAGE_BYTES)) break
    work.push(entry)
    count+=entry.ids.length
    bytes+=entry.bytes
    if (entry.more) { offset++; break }
    offset=0
    done++
  }
  const rows=await readBlocks(pool,session,work)
  const parts=rows.map((source,i)=>{
    const matches:Match[]=[]
    const events=projectBlock(source,work[i].turn,masked)
    const clean=inspect ? projectBlock(source,work[i].turn,true,matches) : undefined
    return {events,clean,matches}
  })
  return {parts,done,offset}
}

export function validRefs(refs:unknown):refs is TurnRef[] {
  return Array.isArray(refs) && refs.length>0 && refs.length<=20 &&
    refs.every(r=>typeof r?.id==='string' && /^[1-9]\d{0,18}$/.test(r.id) &&
      typeof r.version==='string' && /^[a-f0-9]{64}$/.test(r.version)) &&
    new Set(refs.map(r=>r.id)).size===refs.length
}
export async function inspectTurns(pool:Pool,session:string,owner:number,refs:TurnRef[],
  mode:'preview'|'detail'|'review'|'search',query:string,cursor?:Position) {
  if (mode==='preview') {
    const heads=await catalogHeads(pool,session,owner,{refs})
    return {turns:await prompts(pool,session,heads),next:undefined}
  }
  const position=cursor??{after:'0',through:String(refs.length)}
  const {completed,offset}=splitPosition(position)
  if (position.through!==String(refs.length) || completed>=refs.length) throw new ShareConflict()
  const plans=await planTurns(pool,session,owner,refs.slice(completed))
  if (plans.some((t,i)=>t.id!==refs[completed+i].id)) throw new ShareConflict()
  const slices=plans.map((plan,i)=>{
    const index=i===0?offset:0
    const part=plan.pages[index]
    if (!part) throw new ShareConflict()
    return {...part,ids:plan.ids.slice(part.start,part.end),turn:plan.ids[0],more:index+1<plan.pages.length}
  })
  const page=await contentPage(pool,session,slices,offset,false,mode!=='search')
  const turns=page.parts.map(({events,clean,matches},i)=>{
    const {id,time,version}=plans[i]
    const raw=summary(events)
    const found=mode==='search' && [raw.question,raw.answer,...raw.tools].some(s=>s.toLowerCase().includes(query.toLowerCase()))
    return {id,time,version,...(mode==='detail'?raw:{question:'',answer:'',tools:[]}),matches,
      masked:mode==='detail' && matches.length ? summary(clean!) : undefined,found}
  })
  return {turns,next:advance(position,page)}
}

export async function turnIndex(pool:Pool,session:string,owner:number) {
  const heads=await catalogHeads(pool,session,owner)
  return {turns:[],refs:heads.map(({id,version,time})=>({id,version,time}))}
}

// Existing clients still follow next and expect content fields. Preserve full
// summaries for short rounds, and return a safe prompt for oversized ones.
export async function turnCatalog(pool:Pool,session:string,owner:number,cursor?:Position) {
  const position=cursor??{after:'0',through:await upper(pool,session)}
  const heads=await catalogHeads(pool,session,owner,{...position,limit:21})
  const candidates=heads.slice(0,20)
  const turns=[]
  if (candidates.length) {
    if (candidates[0].count>PAGE_ROWS || candidates[0].bytes>PAGE_BYTES) {
      const [first]=await prompts(pool,session,candidates.slice(0,1))
      const matches:Match[]=[]
      const masked={question:redact(first.question,matches),answer:'',tools:[]}
      turns.push({...first,matches,masked})
    } else {
      let bytes=0,rows=0
      const refs=[]
      for (const t of candidates) {
        if ((bytes+=t.bytes)>PAGE_BYTES || (rows+=t.count)>PAGE_ROWS) break
        refs.push(t)
      }
      turns.push(...(await inspectTurns(pool,session,owner,refs,'detail','')).turns)
    }
  }
  return {turns,next:turns.length<heads.length?{after:turns.at(-1)!.id,through:position.through}:undefined}
}

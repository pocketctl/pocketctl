import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { projectShareEvents, readable, str, type ShareEvent } from './model.js'
import { readSharePage, PAGE_BYTES, PAGE_ROWS, type Position, type SharePage } from './page.js'
import { ShareConflict, type ShareRecord } from './store.js'

export interface TurnRef { id: string; version: string }
export interface ManifestEntry { ids: string[]; version: string }
export interface ShareSettings {
  title: string; access: 'self' | 'public'; ttl_seconds: 900 | 86400 | 604800
  redact: boolean; turns: TurnRef[]
}
export interface PreparedShare extends Omit<ShareSettings,'turns'> {
  fingerprint: string; entries: ManifestEntry[]
}
export type Match = { original: string; replacement: string }
const patterns: [RegExp,string][] = [
  [/\b(?:Bearer\s+[\w.~+/-]+=*|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{5,})/gi, '密钥'],
  [/(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization)["']?\s*[:=]\s*["']?[^"'\s,;&}\]]+/gi, '密钥'],
  [/[\w.+-]{1,128}@[\w.-]{1,253}\.[a-z]{2,63}\b/gi, '邮箱'],
  [/(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)/g, '手机号'],
  [/(?:\/(?:Users|home)\/|[a-z]:\\+Users\\+|~\/)[^"'\s，。；、<>)]+/gi, '本机路径'],
]
export function redact(text: string, matches?: Match[]) {
  for (const [pattern, label] of patterns) text = text.replace(pattern, original => {
    const replacement = `[${label}已隐藏]`
    matches?.push({original, replacement})
    return replacement
  })
  return text
}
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

// Only the root actor's explicit completion closes a round. Legacy events with
// no turn identity, child actors and other protocols cannot enter the manifest.
async function heads(pool: Pool, session: string, owner: number, through: string, after: string, limit: number) {
  const {rows} = await pool.query<{id:string;ids:string[]}>(`
    WITH base AS (
      SELECT id,logical_source_session_id,event_type,
        COALESCE(body_header->>'turn_id',payload->>'turn_id') AS turn,
        COALESCE(body_header->>'turn_status',payload->>'turn_status') AS status
      FROM events WHERE session_id=$1 AND (user_id=$2 OR user_id IS NULL) AND NOT owner_retired
        AND id <= $3::bigint AND event_type IN ('user_text','agent_text','tool_call','tool_result','turn_status')
        AND COALESCE(body_header->>'actor_scope',payload->>'actor_scope',
          CASE WHEN COALESCE(body_header->>'agent_id',payload->>'agent_id','')='' THEN 'root' END)='root'
    )
    SELECT min(id)::text AS id, array_agg(id::text ORDER BY id) AS ids FROM base
    WHERE turn<>'' GROUP BY logical_source_session_id,turn
    HAVING min(id)>$4::bigint AND bool_or(event_type='user_text')
      AND (array_agg(status ORDER BY id DESC) FILTER (WHERE event_type='turn_status'))[1]='completed'
    ORDER BY min(id) LIMIT $5`, [session,owner,through,after,limit])
  return rows
}
async function upper(pool: Pool, session: string) {
  return (await pool.query('SELECT COALESCE(max(id),0)::text AS last FROM events WHERE session_id=$1',[session])).rows[0].last as string
}

// Reassemble streams before redacting. Never persist message bodies or pass
// source envelopes, hidden metadata or unprocessed chunks to the viewer.
export function projectSelection(rows: ShareEvent[], masked: boolean, matches?: Match[]) {
  const events: ShareEvent[] = []
  const clean = (s: string) => masked ? redact(s, matches) : s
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
  const add = (source: ShareEvent, event_type: string, fields: Record<string, unknown>) => {
    events.push({id:String(source.id),created_at:source.created_at,event_type,payload:{turn_id:String(rows[0].id),...fields}})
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
  if (!events.some(e => e.event_type === 'user_text')) throw new ShareConflict()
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
export async function turnCatalog(pool: Pool, session: string, owner: number, cursor?: Position) {
  const position = cursor ?? {after:'0', through:await upper(pool,session)}
  const candidates = await heads(pool,session,owner,position.through,position.after,17)
  const turns = []
  let bytes = 0
  for await (const {entry:{id,ids},rows} of hydrateTurns(pool,session,candidates.slice(0,16))) {
    const matches: Match[] = []
    const events = projectSelection(rows,false)
    const masked = projectSelection(rows,true,matches)
    const item = {id, version:hash([ids,events]), time:events[0].created_at, ...summary(events),
      masked:matches.length ? summary(masked) : undefined, matches}
    turns.push(item)
    bytes += Buffer.byteLength(JSON.stringify(item))
    if (bytes >= PAGE_BYTES) break
  }
  return {turns, next: turns.length < candidates.length ? {after:turns.at(-1)!.id,through:position.through} : undefined}
}
export function fingerprint(settings: ShareSettings) { return hash(settings) }
export async function prepareShare(pool: Pool, session: string, owner: number, settings: ShareSettings): Promise<PreparedShare> {
  const {turns,title,...options} = settings
  const wanted = new Map(turns.map(t=>[t.id,t.version]))
  const entries: ManifestEntry[] = []
  const through = await upper(pool,session)
  let after = '0'
  while (wanted.size) {
    const chunk = await heads(pool,session,owner,through,after,256)
    if (!chunk.length) throw new ShareConflict()
    after = chunk.at(-1)!.id
    for await (const {entry:{id,ids},rows} of hydrateTurns(pool,session,chunk.filter(t=>wanted.has(t.id)))) {
      const version = wanted.get(id)!
      if (hash([ids,projectSelection(rows,false)]) !== version) throw new ShareConflict()
      if (settings.redact) projectSelection(rows,true)
      entries.push({ids,version})
      wanted.delete(id)
    }
  }
  return {...options, title:settings.redact ? redact(title) : title, entries, fingerprint:fingerprint(settings)}
}

export async function selectedPage(pool: Pool, link: ShareRecord, cursor?: Position): Promise<SharePage> {
  const position = cursor ?? {after:'0',through:String(link.turn_count)}
  if (position.through !== String(link.turn_count)) throw new ShareConflict()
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

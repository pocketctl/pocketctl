import { createHash } from 'node:crypto'

// Reading, replay and /around use physical event ids for pagination, but a
// visible row can consist of several physical events. Only persist proofs
// (bounded identities, counts, offsets, fingerprints), never the body.
export type Row = { id:string, type:string, source?:string, proof?:{length:number,hash:string}, payload:Record<string,any> }
// A null commit denotes an item followed by another unread item in the
// same physical span. Every item in the span must be seen before R can pass it.
export type Message = { id:string, key:string|null, commit?:string|null }
export type Calls = [string,string|null][]
const readable = new Set(['user_text','agent_text','question_request','approval_request','tool_result','agent_file_change','agent_plan','agent_todo'])
export function isRoot({payload:p}:Row) {
  return !p.agent_id && !p.is_subagent && (!p.actor_scope || p.actor_scope==='root') &&
    p.content_class!=='telemetry' && !p.resync
}
export function isReadable(row:Row) {
  return readable.has(row.type) && isRoot(row)
}
export function key(value:unknown):string|null {
  return typeof value==='string' && value.length>0 && value.length<=512 ? value : null
}
function pair(row:Row) {
  const p=row.payload
  return key(p.call_id) && key(p.turn_id) && JSON.stringify([row.source,p.turn_id,p.call_id,p.tool])
}
export function observeCall(calls:Map<string,string|null>,row:Row) {
  const id=pair(row)
  if (!id || !isRoot(row))return
  calls.set(id,calls.has(id) ? null : key(row.payload.event_id))
  if(calls.size>48)calls.delete(calls.keys().next().value!)
}
export function visibleKey(calls:Map<string,string|null>,row:Row) {
  const id=row.type==='tool_result' && pair(row)
  return (id && calls.get(id)) || key(row.payload.event_id)
}

export function streamField(type:string) {
  return type==='agent_text'?'text':type==='tool_result'?'output':type==='agent_file_change'?'diff':null
}
type Part = {id:string,seq:number,offset:number,length:number,hash:string,key:string|null,total?:number}
// Each sealed segment covers exactly 256 consecutive logical sequence numbers.
// A regular interval (including two alternately writing sessions) needs only
// first ID and stride. Irregular and reordered arrivals preserve the exact IDs.
const segmentSize=256
type Segment={id:string,step:string,count:number,ids?:string[]}
type Stream = {
  identity:string, first:string, next:number, bytes:number, key:string|null,
  runs?:Segment[],
  waiting:Part[], recent:Part[], complete:boolean
}
type PendingItem = Message & { stream?:string }
export type Scan = { base:string, through:string, calls:Calls, streams:Stream[], pending:PendingItem[] }

export function streamIdentity(row:Row) {
  const p=row.payload
  // Before the projection fix a command delta omitted the item ID, while
  // the terminal frame supplied it. Only the Codex call itself is a valid alias.
  const codex=row.type==='tool_result' && p.tool==='commandExecution' && key(p.turn_id) &&
    key(p.call_id) && typeof p.stream_id==='string' &&
    /^codex:[0-9]+:stream:tool_result:/.test(p.stream_id) && p.stream_id.endsWith(':'+p.call_id)
  const part=codex && (p.part_id==null || p.part_id==='')?p.call_id:p.part_id
  return JSON.stringify([row.source,row.type,p.stream_id,p.turn_id,p.call_id,part,p.message_id,
    p.tool,p.agent_id,p.actor_scope])
}
function startStream(row:Row):Stream {
  return {identity:streamIdentity(row),first:row.id,next:0,bytes:0,key:null,waiting:[],recent:[],complete:false}
}
export function fragment(row:Row):Part|undefined {
  const p=row.payload, field=streamField(row.type)
  if(!field || !key(p.stream_id) || !Number.isSafeInteger(p.chunk_seq) || p.chunk_seq<0 ||
      !Number.isSafeInteger(p.byte_offset) || p.byte_offset<0)return
  const value=p[field]??''
  if(typeof value!=='string')return
  const length=row.proof ? row.proof.length : Buffer.byteLength(value)
  if(!Number.isSafeInteger(length) || length<0)return
  if(p.final===true && (!Number.isSafeInteger(p.total_bytes) || p.total_bytes<0))return
  return {id:row.id,seq:p.chunk_seq,offset:p.byte_offset,length,key:key(p.event_id),
    hash:row.proof?.hash??createHash('sha256').update(value).digest('hex'),
    ...(p.final===true?{total:p.total_bytes}:{})}
}
// A bounded reordering buffer handles duplicate delivery and gap fills.
// Conflicting replays, unbounded gaps and unverifiable fragments fail closed.
function eventAt(segment:Segment,index:number):string {
  if(segment.ids)return segment.ids[index]
  return String(BigInt(segment.id)+BigInt(index)*BigInt(segment.step))
}
export function originalID(s:Stream,seq:number){
  if(!Number.isSafeInteger(seq)||seq<0)return
  const segment=s.runs?.[Math.floor(seq/segmentSize)]
  if(segment && seq%segmentSize<segment.count)return eventAt(segment,seq%segmentSize)
}
function retain(s:Stream,part:Part){
  const runs=s.runs??=[]
  if(part.seq%segmentSize===0){
    if(runs.length>=4096)return false
    runs.push({id:part.id,step:'0',count:1})
  }else{
    const last=runs.at(-1)!
    if(last.count===1)last.step=String(BigInt(part.id)-BigInt(last.id))
    if(!last.ids && eventAt(last,last.count)!==part.id){
      last.ids=Array.from({length:last.count},(_,i)=>eventAt(last,i))
    }
    last.ids?.push(part.id)
    last.count++
  }
  return true
}
function append(s:Stream,row:Row,originals?:Map<string,Row>) {
  const f=fragment(row)
  if (!f || streamIdentity(row)!==s.identity)return false
  const original=originalID(s,f.seq)
  const retained=original && originals?.get(original)
  if(original && (!retained || !isReadable(retained) || retained.payload.streaming!==true ||
      streamIdentity(retained)!==s.identity))return false
  const prior=(retained?fragment(retained):undefined) ?? (f.seq<s.next?s.recent:s.waiting).find(part=>part.seq===f.seq)
  if(prior)return prior.seq===f.seq && prior.offset===f.offset && prior.length===f.length && prior.hash===f.hash &&
    prior.key===f.key && prior.total===f.total
  if(s.complete || f.seq<s.next || s.waiting.length>=256)return false
  s.waiting.push(f)
  s.waiting.sort((a,b)=>a.seq-b.seq)
  while(s.waiting[0]?.seq===s.next) {
    const part=s.waiting.shift()!
    if(part.offset!==s.bytes)return false
    s.bytes+=part.length
    if(!s.key && s.bytes)s.key=part.key
    s.next++
    s.recent.push(part)
    if(s.recent.length>8 && !retain(s,s.recent.shift()!))return false
    if(part.total!==undefined){
      if(s.bytes!==part.total || s.waiting.length)return false
      s.complete=true
    }
  }
  return true
}
export function scanRows(scan:Scan,rows:Row[],originals?:Map<string,Row>) {
  const messages:Message[]=[]
  const calls=new Map(scan.calls)
  let blocked=false
  for(const row of rows){
    if(scan.pending.length>=4096){blocked=true;break}
    if (isRoot(row) && row.type==='event_delivery_error'){ blocked=true; break }
    if(row.type==='tool_call')observeCall(calls,row)
    if(isReadable(row)){
      if(row.payload.streaming===true){
        const identity=streamIdentity(row)
        let stream=scan.streams.find(item=>item.identity===identity)
        if(!stream){
          if(scan.streams.filter(item=>!item.complete).length>=8){blocked=true;break}
          stream=startStream(row)
          scan.streams.push(stream)
          scan.pending.push({id:row.id,key:null,stream:identity})
        }
        const duplicate=stream.complete
        if(!append(stream,row,originals)){ blocked=true; break }
        if(stream.complete && !duplicate){
          const i=scan.pending.findIndex(item=>item.stream===identity)
          if(!stream.bytes && row.type==='agent_text')scan.pending.splice(i,1)
          else {
            const anchor=stream.recent.find(part=>part.total!==undefined)?.id??row.id
            scan.pending[i]={id:anchor,key:visibleKey(calls,{...row,payload:{...row.payload,event_id:stream.key}})}
          }
        }
        if(duplicate && !scan.pending.length && messages.length){
          const last=messages.at(-1)!
          if(last.commit===undefined)last.id=row.id
          else last.commit=row.id
        }
      }else{
        scan.pending.push({id:row.id,key:visibleKey(calls,row)})
      }
      if(scan.pending.every(item=>!item.stream)){
        const group=scan.pending
        scan.pending=[]
        for(const [i,item] of group.entries()){
          if(group.length>1)messages.push({...item,commit:i===group.length-1?row.id:null})
          else messages.push({...item,id:row.payload.streaming===true?row.id:item.id})
        }
        scan.streams=scan.streams.filter(item=>item.complete).slice(-8)
      }
    }
    scan.through=row.id
    // A physical page is bounded by the query. Never stop seeking a gap
    // fill just because the first response page of visible keys is full.
    if(messages.length>=48)break
    if(scan.pending.length>=4096){blocked=true;break}
  }
  scan.calls=[...calls]
  return {messages,blocked}
}

// Require the same sequence, byte boundaries and terminal proof for a remote
// window as for read progress. Never label a dangling final chunk complete.
export function compactReadingRows<T extends Row>(rows:T[],prior:Calls) {
  const output:{row:T,ids:string[],partial:boolean,reading:string|null}[]=[]
  const calls=new Map<string,string|null>(prior)
  const grouped=new Map<string,T[]>()
  for(const row of rows){
    if(row.payload.streaming!==true || !streamField(row.type))continue
    const identity=streamIdentity(row)
    const group=grouped.get(identity)??[]
    group.push(row)
    grouped.set(identity,group)
  }
  const index=new Map(rows.map(r=>[r.id,r]))
  const emitted=new Set<string>()
  for(const first of rows){
    if(first.type==='tool_call')observeCall(calls,first)
    const field=streamField(first.type)
    if(!field || first.payload.streaming!==true){
      output.push({row:first,ids:[first.id],partial:false,reading:isReadable(first)?visibleKey(calls,first):null})
      continue
    }
    const identity=streamIdentity(first)
    if(emitted.has(identity))continue
    emitted.add(identity)
    const stream=startStream(first)
    const parts=grouped.get(identity)!
    if(!parts.every(row=>append(stream,row,index)) || !stream.complete || stream.bytes>256*1024){
      for(const row of parts)output.push({row,ids:[row.id],partial:true,reading:null})
      continue
    }
    const text:string[]=[]
    for(const {payload} of parts)text[payload.chunk_seq]=payload[field]??''
    const last=parts.find(row=>row.payload.final===true)!
    const row={...last,id:parts.at(-1)!.id,payload:{...last.payload,[field]:text.join('')}}
    const reading=isReadable(row)?visibleKey(calls,{...row,payload:{...row.payload,event_id:stream.key}}):null
    output.push({row,ids:parts.map(part=>part.id),partial:false,reading})
  }
  return output
}

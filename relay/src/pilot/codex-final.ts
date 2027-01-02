import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import type pg from 'pg'
import { authorize } from '../session-progress/history.js'
import { EVENT_BODY_COLUMNS, hydratePostgresEventRows, withSessionHistoryScope } from '../session-history/postgres-reader.js'
import { completeReviewFinal } from './review-stream.js'

export type FinalInput = {
  user:number; host:string; session:string; row:string; event:string; turn:string; native:string
  authorize:()=>Promise<boolean>
}
// Token-level GLM streams can exceed 256 rows in under 1 KiB of text.
// Retain the independent byte, cold-read, history and journal limits.
const maxTurnRows=512
type Part = Record<string,unknown>
type Row = {id:string; event_type:string; payload:Part}
const sha=(s:string)=>createHash('sha256').update(s)
const short=(s:string)=>sha(s).digest('hex').slice(0,16)
const validID=(v:unknown):v is string=>typeof v==='string' && !!v.trim() && v.length<=512 && !/[\0\r\n]/.test(v)
const decimal=(s:string)=>/^[1-9]\d{0,18}$/.test(s)
const simple=(p:Part)=>!p.secret && !p.redacted && !p.is_subagent && !p.agent_id && !p.tool_use_id &&
  !p.approval_id && !p.high_impact && (p.actor_scope??'root')==='root'

// The final has its own event row even when durable ingress omitted the
// repeated bytes. A completed turn and a continuous native stream are both
// required. Never infer completion from the last visible text.
export function verifiedAnswer(i:FinalInput,rows:Row[]):string|null {
  return checkTurn(i,rows)
}

// Never sort by process start time or by a later replay receipt. A recovered
// whole answer can be verified independently of a complete rollout mirror.
// Do not splice live deltas, statuses or usage across producer generations.
async function replayOrder(db:pg.Pool|pg.PoolClient,i:FinalInput,rows:Row[]) {
  const final=rows.find(r=>r.id===i.event)
  if(!final || rows.length>maxTurnRows ||
     !rows.every(r=>validID(r.payload.event_id) && r.payload.session_id===i.session &&
       (!('daemon_id' in r.payload)||r.payload.daemon_id===i.host)))return null
  // Bound both the lookup and any ambiguity per event. Retention can remove
  // provenance. Without it the collision remains unresolved.
  const selected=JSON.stringify(rows.map(({id,event_type,payload})=>({id,event_type,payload})))
  if(Buffer.byteLength(selected)>2097152)return null
  const evidence=await db.query(`SELECT e.id::text, b.daemon_generation::text,
    b.user_id=$2 AND b.daemon_id=$3 AND b.session_id=$4 AND b.event_type=e.event_type
    AND b.status=2 AND b.daemon_generation>0 AND b.seq>0 AND b.payload->'seq'=to_jsonb(b.seq)
    AND b.payload=s.payload AND (e.body_storage='cold' OR e.payload=s.payload) AND EXISTS (
      SELECT FROM event_inbox_receipt r WHERE r.inbox_id=b.inbox_id AND r.daemon_id=b.daemon_id
        AND r.daemon_generation=b.daemon_generation AND r.seq=b.seq) AS matches
    FROM jsonb_to_recordset($1::jsonb) s(id bigint,event_type text,payload jsonb)
    JOIN events e ON e.id=s.id AND e.event_type=s.event_type
    CROSS JOIN LATERAL
      (SELECT * FROM event_inbox WHERE materialized_event_id=e.id LIMIT 2) b
    WHERE e.user_id=$2 AND e.session_id=$4 AND NOT e.owner_retired
      AND e.logical_source_session_id=$4 AND e.effect_status IN ('completed','none')`,
    [selected,i.user,i.host,i.session])
  const generations=new Map<string,string>()
  for(const r of evidence.rows){
    if(r.matches!==true||generations.has(r.id))return null
    generations.set(r.id,r.daemon_generation)
  }
  const native=generations.get(i.event)
  if(!native||generations.size!==rows.length||new Set(generations.values()).size!==2)return null
  const other=rows.filter(r=>generations.get(r.id)!==native)
  if(!final.payload.codex_history_completion){
    // A real live answer can acquire one additional native accounting event
    // during runtime recovery. Drop it only when the already verified live
    // stream has the same immutable increment and its projection is intact.
    if(other.length!==1 || other[0].event_type!=='agent_text')return null
    const repeated=other[0]
    const original=rows.filter(r=>generations.get(r.id)===native)
    const matches=original.filter(r=>r.event_type==='agent_text' &&
      r.payload.content_class==='telemetry' && isDeepStrictEqual(r.payload.usage,repeated.payload.usage) &&
      isDeepStrictEqual(r.payload.usage_meta,repeated.payload.usage_meta))
    if(matches.length!==1 || !verifiedAnswer(i,original) ||
       !validID(final.payload.codex_home_id) ||
       [matches[0],repeated].some(({payload:p})=>p.codex_home_id!==final.payload.codex_home_id ||
         p.content_class!=='telemetry' || p.flow_scope!=='auxiliary' || !simple(p) ||
         ['text','snapshot','final','stream_id','part_id','previous_event_id','byte_offset','replace',
          'revision','message_phase','streaming','content_hash','approval_kind'].some(k=>k in p)))return null
    const {rows:proof}=await db.query(`SELECT f.source_event_id::text AS event,
      p.source_fact_key=f.fact_key AS original,
      (p.input,p.output,p.cache_read,p.cache_create,p.total)
        =(f.input-f.cache_read,f.output,f.cache_read,f.cache_create,f.reported_total)
        AND usage_codex_delta_turn_v1(f,COALESCE(e.payload,e.body_header),m.logical_usage_id)=$6 AS matches
      FROM token_usage_facts f JOIN usage_source_metadata m USING(fact_key)
      JOIN events e ON e.id=f.source_event_id
      JOIN usage_token_projection p ON (p.owner_user_id,p.daemon_id,p.source_session,p.logical_usage_id)
         =(m.owner_user_id,m.daemon_id,m.source_session,m.logical_usage_id)
      WHERE e.id=ANY($1::bigint[]) AND e.user_id=$2 AND e.session_id=$3 AND NOT e.owner_retired
        AND (f.user_id,f.daemon_id,f.session_id)=($2,$4,$3)
        AND (m.owner_user_id,m.daemon_id,m.source_session)=($2,$4,$3)
        AND m.logical_usage_id=$5 AND p.accounting_version='normalized-v1' AND p.quality='normalized'
        AND NOT p.attribution_revoked AND NOT session_usage_revoked($2,$3)
      LIMIT 3`,[[matches[0].id,repeated.id],i.user,i.session,i.host,
        (repeated.payload.usage_meta as Part|undefined)?.source_usage_id,i.native])
    if(proof.length!==2 || !proof.every(r=>r.matches===true && r.original===(r.event===matches[0].id)))return null
    return {ordered:original.sort((a,b)=>Number(a.payload.seq)-Number(b.payload.seq)),accounting:undefined}
  }
  // The first thread turn may have been completely hydrated before the
  // managed runtime recovered its last usage. Only accept that single
  // accounting envelope when the independent cumulative sample proves the
  // same counters and native end position. It contributes no answer bytes.
  if(other.length===1 && other[0].payload.content_class==='telemetry'){
    const p=other[0].payload, meta=p.usage_meta as Part|undefined
    const samples=rows.filter(r=>String(r.payload.event_id).startsWith('jsonl:') && r.payload.content_class==='telemetry')
    const total=(p.usage as Part|undefined)?.total_tokens
    const prefix=String(p.event_id).split(':').slice(0,2).join(':')
    const key=[prefix,'usage',i.session,i.native,''].join(':')
    if(other[0].event_type!=='agent_text'||!validID(p.codex_home_id)||p.codex_home_id!==final.payload.codex_home_id||
        !/^codex:[1-9]\d*$/.test(prefix)||!String(p.event_id).startsWith(key)||
        !/^[0-9a-f]{16}$/.test(String(p.event_id).slice(key.length))||
        p.turn_origin!=='native'||p.turn_confidence!=='native'||meta?.version!==1||
        meta.provider!=='codex-managed'||meta.mode!=='delta'||typeof total!=='number'||!Number.isSafeInteger(total)||total<=0||
        meta.source_usage_id!=='codex-last:'+sha(JSON.stringify([i.session,i.native,total])).digest('hex')||
        samples.length>1)return null
    // Never combine an answer with another generation's text or assume
    // missing counters are zero. A managed-only recovery may have exactly
    // one complete hydrated answer and a separately witnessed native total.
    if(p.codex_usage_total!==undefined && !isDeepStrictEqual(p.codex_usage_total,p.usage))return null
    if(samples.length){
      if(samples[0].payload.resync!==true||!isDeepStrictEqual(p.usage,samples[0].payload.usage))return null
    }else{
      const u=p.usage as Record<string,number>
      if(rows.length!==2||!p.codex_usage_total||meta.input_semantics!=='includes_cache'||
        !Object.entries(u).every(([k,v])=>['input_tokens','output_tokens','total_tokens','cache_read_tokens','reasoning_tokens'].includes(k)
          &&Number.isSafeInteger(v)&&v>=0)||
        u.input_tokens+u.output_tokens!==total||(u.cache_read_tokens??0)>u.input_tokens||
        (u.reasoning_tokens??0)>u.output_tokens)return null
    }
    const original=rows.filter(r=>r!==other[0])
    if(!verifiedAnswer(i,original))return null
    return {ordered:[...original.sort((a,b)=>Number(a.payload.seq)-Number(b.payload.seq)),other[0]],accounting:other[0]}
  }
  const mirror:Row[]=[],managed:Row[]=[]
  for(const r of rows){
    const p=r.payload
    if(generations.get(r.id)===native){
      if(r!==final && (p.content_class!=='telemetry'||!String(p.event_id).startsWith('codex:')))return null
      managed.push(r)
    }else{
      if(p.resync!==true || (r.event_type!=='turn_status'&&!String(p.event_id).startsWith('jsonl:')))return null
      mirror.push(r)
    }
  }
  const order=(a:Row,b:Row)=>Number(a.payload.seq)-Number(b.payload.seq)
  for(const group of [mirror,managed]){
    if(new Set(group.map(r=>r.payload.seq)).size!==group.length)return null
    group.sort(order)
  }
  const lifecycle=mirror.filter(r=>r.payload.content_class!=='telemetry')
  if(lifecycle.length!==3||lifecycle[0].payload.turn_status!=='running'||
     lifecycle[1].payload.content_class!=='dialogue'||lifecycle[2].payload.turn_status!=='completed')return null
  return {ordered:[...mirror,...managed],accounting:undefined}
}

function checkTurn(i:FinalInput,rows:Row[],replay?:{ordered:Row[],accounting?:Row}):string|null {
  const {session,turn,native,event}=i
  if (!validID(session)||!validID(native)||!decimal(event)||rows.length>maxTurnRows||
      turn!=='turn:v1:codex:'+sha([session,'','native',native].join('|')).digest('base64url')) return null
  let end:Part|undefined, completed=false, running=false, last=0n
  const parts:Part[]=[]
  // IDs establish storage identity. replayOrder already checked uniqueness
  // within both independent sequences and disallows cross-generation deltas.
  const sequenced=rows.some(r=>r.payload?.seq!==undefined)
  const seen=new Set<number>()
  for(const r of rows){
    const p=r.payload
    if(!decimal(r.id)||BigInt(r.id)<=last||!p||!simple(p)||p.turn_id!==turn||p.source_turn_id!==native||
      (p.session_id??session)!==session || (p.type??r.event_type)!==r.event_type) return null
    last=BigInt(r.id)
    if(sequenced){
      if(typeof p.seq!=='number'||!Number.isSafeInteger(p.seq)||p.seq<1||(!replay && seen.has(p.seq)))return null
      seen.add(p.seq)
    }
  }
  const ordered=replay?.ordered??(sequenced?[...rows].sort((a,b)=>Number(a.payload.seq)-Number(b.payload.seq)):rows)
  const usage:string[]=[]
  let mirrorText:string|undefined, replayDialogue=false
  for(const r of ordered){
    const p=r.payload
    if('codex_history_completion' in p && (r.id!==event || r.event_type!=='agent_text')) return null
    if(r.event_type==='turn_status'){
      const state=p.turn_status
      if(completed || (state!=='completed' && state!=='running') ||
          p.event_id!=='turn:'+sha(turn).digest('base64url').slice(0,16)+':status:'+state)return null
      if(state==='completed')completed=true
      else if(running)return null
      else running=true
      continue
    }
    // The local rollout reader can publish a second observation of the
    // managed turn. A mirror is never a candidate, delta, or completion
    // signal. Check its bytes only after the native chain has been proven.
    const mirror=typeof p.event_id==='string' && /^jsonl:[0-9a-f]{16}:[1-9]\d*:0$/.test(p.event_id)
    if(mirror){
      if(!sequenced || r.id===event || r.event_type!=='agent_text' || p.session_id!==session ||
        p.turn_confidence!=='native' || p.turn_origin!=='native' || p.actor_scope!=='root' ||
        ['snapshot','final','part_id','stream_id','revision','message_phase','streaming','content_hash',
         'approval_kind','superseded_stream_id','chunk_seq','replace','byte_offset','previous_event_id'].some(k=>k in p))return null
      if(p.content_class==='dialogue' && p.flow_scope==='main'){
        if(typeof p.text!=='string'||!p.text||'usage' in p||'usage_meta' in p||mirrorText!==undefined)return null
        replayDialogue=running && !completed && p.resync===true
        mirrorText=p.text
        continue
      }
      const meta=p.usage_meta as Part|undefined
      if(p.content_class!=='telemetry'||meta?.version!==1||meta.provider!=='codex'||
        meta.agent_type!=='codex'||meta.mode!=='cumulative')return null
    }
    // Managed usage shares the agent_text envelope. Never accept text,
    // part metadata, or an unrelated turn masquerading as accounting.
    if(r.event_type==='agent_text'&&p.content_class==='telemetry'){
      if(p.flow_scope!=='auxiliary'||p.actor_scope!=='root'||p.session_id!==session||
        typeof p.event_id!=='string'||!p.usage||typeof p.usage!=='object'||Array.isArray(p.usage)||
        ['text','snapshot','final','part_id','stream_id','revision','message_phase','streaming','content_hash','approval_kind'].some(k=>k in p))return null
      if(!mirror && r!==replay?.accounting)usage.push(p.event_id)
      continue
    }
    // The rollout reader may finish before the app-server snapshot arrives.
    // Only the selected attested whole answer may follow that terminal. The
    // replay pair, identical bytes and completion digest are checked below.
    if(completed && !(replayDialogue && r.id===event && p.final===true &&
        typeof p.codex_history_completion==='string'))return null
    if(r.event_type!=='agent_text'||(p.flow_scope??'main')!=='main'||(p.content_class??'dialogue')!=='dialogue')return null
    if(p.message_phase==='commentary'){
      if(r.id===event)return null
      continue
    }
    if((p.message_phase??'final_answer')!=='final_answer'||p.superseded_stream_id||end)return null
    if(r.id===event && p.final===true)end=p
    else if(p.final || r.id===event)return null
    else parts.push(p)
  }
  if(!end||!validID(end.part_id)||!validID(end.event_id)||
      !/^codex:[1-9]\d*:part:/.test(end.event_id)||end.revision!==parts.length+1)return null
  const generation=end.event_id.split(':')[1]
  const prefix='codex:'+generation
  const usagePrefix=[prefix,'usage',session,native,''].join(':')
  if(usage.some(key=>!key.startsWith(usagePrefix)||!/^[0-9a-f]{16}$/.test(key.slice(usagePrefix.length))))return null
  const stream=[prefix,'stream','agent_text',session,native,end.part_id].join(':')
  if((end.stream_id??stream)!==stream || parts.some(p=>p.stream_id!==stream || p.request_id && p.request_id!==end!.request_id))return null
  let text=end.text
  if(parts.length){
    const reconstructed=completeReviewFinal(session,native,{...end,text:undefined,snapshot:undefined},parts).text
    if(reconstructed===undefined || (text!==undefined && text!==reconstructed))return null
    text=reconstructed
  }else if(end.previous_event_id || end.chunk_seq || end.byte_offset || end.replace)return null
  if(typeof text!=='string'||!text.trim()||text.length>32000||Buffer.byteLength(text)>131072||
    (end.snapshot!==undefined && end.snapshot!==text)||(end.total_bytes??Buffer.byteLength(text))!==Buffer.byteLength(text)||
    end.content_hash!==short(text)||end.event_id!==[prefix,'part',short([session,native,end.part_id,'agent_text'].join('\0')),'final',end.content_hash].join(':'))return null
  // Only a single whole answer attested by daemon hydration can lack a
  // separate terminal. Reject partial live chains and contradictory states.
  if ('codex_history_completion' in end) {
    // A second, independent rollout reader can replay the entire lifecycle
    // after hydration. A lone start or an active live turn is never proof.
    const replayPair = completed && mirrorText===text && ordered.filter(r=>r.event_type==='turn_status').every(({payload:p})=>
      p.resync===true && p.turn_origin==='native' && p.turn_confidence==='native' &&
      p.session_id===session && p.actor_scope==='root' && p.content_class==='lifecycle' && p.flow_scope==='auxiliary' &&
      p.turn_reason===(p.turn_status==='running'?'task_started_event':'task_complete_event'))
    if((running && !replayPair) || parts.length || !sequenced || end.resync!==true || end.streaming!==true ||
       end.turn_origin!=='native' || end.turn_confidence!=='native' || end.session_id!==session ||
       end.stream_id!==stream || end.total_bytes!==Buffer.byteLength(text) ||
       end.codex_history_completion!==sha(['codex-history-v1','completed',session,native,turn,
          end.part_id,end.event_id,text].join('\0')).digest('hex'))return null
  } else if(!completed)return null
  if(mirrorText!==undefined && mirrorText!==text)return null
  return text
}

export async function readCodexFinal(db:pg.Pool|pg.PoolClient,i:FinalInput):Promise<string|null>{
  const current=async()=>{
    if(!await i.authorize())return false
    const row=await authorize(db,i.user,i.session,i.host)
    return !!row && String(row.id)===i.row && row.session_id===i.session && !row.managed_by_team &&
      row.agent_type==='codex' && ['daemon','terminal'].includes(row.source)
  }
  try{
    if(!decimal(i.event)||!decimal(i.row)||!validID(i.native)||!validID(i.turn)||!await current())return null
    const rows=(await db.query(`WITH window_ids AS MATERIALIZED (
       SELECT id FROM events WHERE session_id=$1 ORDER BY id DESC LIMIT 4096
      ), selected AS MATERIALIZED (
       SELECT id FROM events WHERE id IN (SELECT id FROM window_ids)
         AND session_id=$1 AND user_id=$2 AND NOT owner_retired
         AND event_type IN ('agent_text','turn_status')
         AND COALESCE(payload,body_header)->>'turn_id'=$3 ORDER BY id LIMIT $4
      )
      SELECT id::text,session_id,event_type,payload,effect_status,${EVENT_BODY_COLUMNS}
      FROM events WHERE id IN (SELECT id FROM selected)
        AND (SELECT count(*) FROM selected)<$4
        AND (SELECT count(*) FROM events WHERE id IN (SELECT id FROM selected) AND body_storage='cold')<=32
        AND (SELECT sum(pg_column_size(COALESCE(payload,body_header))) FROM events WHERE id IN (SELECT id FROM selected))<=2097152
      ORDER BY events.id`,[i.session,i.user,i.turn,maxTurnRows+1])).rows
    if(!rows.some(r=>r.id===i.event)||rows.some(r=>!['completed','none'].includes(r.effect_status)))return null
    const hydrated=await withSessionHistoryScope({userId:i.user,authorize:current},()=>hydratePostgresEventRows(db,i.session,rows))
    if(hydrated.length!==rows.length)return null
    let text=verifiedAnswer(i,hydrated)
    if(!text && (hydrated.some(r=>r.id===i.event && r.payload.codex_history_completion) ||
      hydrated.filter(r=>r.payload.content_class==='telemetry').length>=2)){
      const ordered=await replayOrder(db,i,hydrated)
      if(ordered)text=checkTurn(i,hydrated,ordered)
    }
    return text && await current()?text:null
  }catch{return null}
}

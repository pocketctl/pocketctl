import { createHash } from 'node:crypto'

type Part = Record<string,unknown>
const hash=(s:string)=>createHash('sha256').update(s).digest('hex').slice(0,16)

// Durable ingress may omit the repeated text on a native final. Reconstruct
// only an exact, bounded chain on this target turn. This is never a fallback
// for missing source materials or a changed final.
export function completeReviewFinal(session:string,native:string,end:Part,parts:Part[]) {
  if (end.text!==undefined || end.snapshot!==undefined) return end
  if (!end.streaming || end.final!==true || !end.replace || !end.part_id ||
      typeof end.event_id!=='string' || typeof end.content_hash!=='string' ||
      typeof end.part_id!=='string' || !/^codex:[0-9]+:part:/.test(end.event_id)) return end
  const prefix=end.event_id.split(':').slice(0,2).join(':')
  const part=hash([session,native,end.part_id,'agent_text'].join('\0'))
  const stream=[prefix,'stream','agent_text',session,native,end.part_id].join(':')
  if (end.stream_id!==stream || end.event_id!==prefix+':part:'+part+':final:'+end.content_hash) return end
  const deltas=parts.filter(p=>p.stream_id===stream && !p.final)
  if (!deltas.length || end.chunk_seq!==deltas.length || end.revision!==deltas.length+1) return end
  let text='',previous='',bytes=0
  for (const [i,p] of deltas.entries()) {
    if (p.part_id!==end.part_id || p.source_turn_id!==native || p.turn_id!==end.turn_id ||
        p.revision!==i+1 || p.streaming!==true || p.replace || p.secret || p.agent_id || p.is_subagent ||
        (p.actor_scope && p.actor_scope!=='root') || (p.flow_scope && p.flow_scope!=='main') ||
        (p.content_class && p.content_class!=='dialogue') || (p.previous_event_id??'')!==previous ||
        (p.chunk_seq??0)!==i || (p.byte_offset??0)!==bytes || typeof p.text!=='string' || !p.text) return end
    bytes+=Buffer.byteLength(p.text)
    if (bytes>131072) return end
    text+=p.text
    previous=[prefix,'part',part,i+1,hash(text)].join(':')
    if (p.event_id!==previous || (p.snapshot!==undefined && p.snapshot!==text)) return end
  }
  if (previous!==end.previous_event_id || end.byte_offset!==bytes || end.total_bytes!==bytes ||
      hash(text)!==end.content_hash) return end
  return {...end,text}
}

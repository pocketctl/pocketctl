import type pg from 'pg'
import type {MaterializationInput} from '../materialization/types.js'
export const callConflict = `DO UPDATE SET
 source_event_id=EXCLUDED.source_event_id,start_identity=CASE WHEN EXCLUDED.has_start AND EXCLUDED.start_revision>=usage_call_facts.start_revision THEN EXCLUDED.start_identity ELSE usage_call_facts.start_identity END,outcome_identity=CASE WHEN NOT EXCLUDED.has_start AND EXCLUDED.outcome_revision>=usage_call_facts.outcome_revision THEN EXCLUDED.outcome_identity ELSE usage_call_facts.outcome_identity END,quality=EXCLUDED.quality,start_revision=GREATEST(usage_call_facts.start_revision,EXCLUDED.start_revision),outcome_revision=GREATEST(usage_call_facts.outcome_revision,EXCLUDED.outcome_revision),revision=GREATEST(usage_call_facts.revision,EXCLUDED.revision),
 tool_kind=CASE WHEN EXCLUDED.has_start AND EXCLUDED.start_revision>=usage_call_facts.start_revision THEN EXCLUDED.tool_kind ELSE usage_call_facts.tool_kind END,
 tool_name=CASE WHEN EXCLUDED.has_start AND EXCLUDED.start_revision>=usage_call_facts.start_revision THEN EXCLUDED.tool_name ELSE usage_call_facts.tool_name END,
 mcp_server=CASE WHEN EXCLUDED.has_start AND EXCLUDED.start_revision>=usage_call_facts.start_revision THEN EXCLUDED.mcp_server ELSE usage_call_facts.mcp_server END,
 occurred_at=CASE WHEN usage_call_facts.has_start THEN usage_call_facts.occurred_at ELSE EXCLUDED.occurred_at END,
 has_start=usage_call_facts.has_start OR EXCLUDED.has_start,
 outcome=CASE WHEN NOT EXCLUDED.has_start AND (EXCLUDED.outcome_revision>usage_call_facts.outcome_revision OR usage_call_facts.outcome='unknown') THEN EXCLUDED.outcome ELSE usage_call_facts.outcome END
 WHERE EXCLUDED.start_revision>=usage_call_facts.start_revision OR EXCLUDED.outcome_revision>=usage_call_facts.outcome_revision`

export type Outcome='success'|'failure'|'unknown'
export interface CallState {hasStart:boolean;revision:number;outcome:Outcome;occurredAt:string}
export function mergeCall(previous:CallState|undefined,next:CallState):CallState {if(!previous)return next;if(next.revision<previous.revision)return next.hasStart&&!previous.hasStart?{...previous,hasStart:true,occurredAt:next.occurredAt}:previous;return {hasStart:previous.hasStart||next.hasStart,revision:Math.max(previous.revision,next.revision),outcome:next.revision>previous.revision||previous.outcome==='unknown'?next.outcome:previous.outcome,occurredAt:previous.hasStart?previous.occurredAt:next.occurredAt}}
export function explicitSkill(meta:Record<string,unknown>){return meta.evidence_kind==='native_skill_execution'&&typeof meta.skill_key==='string'&&typeof meta.skill_name==='string'}
type CallKey = [number, string, string, string, string]
const scope = 'owner_user_id=$1 AND daemon_id=$2 AND runtime=$3 AND source_session=$4 AND invocation_id=$5'

// Match the compact PG hash index on the complete, unambiguously encoded key.
function childrenOf(identity: 'i.identity' | 'd.identity') {
  return `previous_identity=${identity} AND previous_identity IS NOT NULL AND
    ARRAY[owner_user_id::text,daemon_id,runtime,source_session,invocation_id,previous_identity] =
    ARRAY[$1::int::text,$2::text,$3::text,$4::text,$5::text,${identity}]`
}

interface Endpoint {
  identity: string
  previous_identity: string | null
  epoch: string | null
  ancestry_depth: string | null
  ancestry_boundary: string | null
  verified_descendant: string | null
  child_witness: string | null
}

// A comparison can label at most one cold segment. The last stored predecessor
// remains its boundary, even at the limit. The next exact walk skips the
// labelled segment and can advance the next unfinished part of this path.
async function warmLegacyPath(db: Pick<pg.Pool, 'query'>, key: CallKey, seed: string, epoch: string) {
  const {rows} = await db.query<{identity: string; previous_identity: string | null}>(`
    WITH RECURSIVE legacy(identity, previous_identity, n) AS (
      SELECT event_identity,previous_identity,1 FROM usage_call_event_metadata
      WHERE ${scope} AND event_identity=$6 AND (ancestry_depth IS NULL OR ancestry_epoch IS DISTINCT FROM $7::uuid) UNION ALL
      SELECT p.event_identity,p.previous_identity,l.n+1 FROM legacy l CROSS JOIN LATERAL (
        SELECT event_identity,previous_identity FROM usage_call_event_metadata
        WHERE ${scope} AND event_identity=NULLIF(l.previous_identity,'') AND (ancestry_depth IS NULL OR ancestry_epoch IS DISTINCT FROM $7::uuid) LIMIT 1
      ) p WHERE l.n<32
    ) SELECT identity,previous_identity FROM legacy`, [...key, seed, epoch])
  const remaining = new Map(rows.map(edge => [edge.identity, edge.previous_identity]))
  const ids: string[] = []
  let boundary: string | null = seed
  while (boundary && remaining.has(boundary)) {
    ids.push(boundary)
    const next: string | null = remaining.get(boundary) || null
    remaining.delete(boundary)
    boundary = next
  }
  ids.reverse()
  // A set UPDATE joined to unnest can scan every edge of a large call even
  // when it changes only a few rows. Keep each cold write a full-key probe.
  for (let i=0; i<ids.length; i++) {
    const level = i+1
    const jumpDepth = Number(BigInt(level) & BigInt(level-1))
    await db.query(`UPDATE usage_call_event_metadata m SET
        verified_descendant=CASE WHEN m.ancestry_epoch=$11::uuid THEN m.verified_descendant END,
        ancestry_depth=$7,ancestry_boundary=$8,ancestry_jump=$9,ancestry_jump_depth=$10,ancestry_epoch=$11
      WHERE ${scope} AND event_identity=$6 AND (ancestry_depth IS NULL OR ancestry_epoch IS DISTINCT FROM $11)`,
    [...key,ids[i],level,boundary,jumpDepth?ids[jumpDepth-1]:null,jumpDepth||null,epoch])
  }
}

async function compareCallIdentities(
  db: Pick<pg.Pool, 'query'>, key: CallKey, currentId: string, incomingId: string,
): Promise<'earlier' | 'later' | 'unrelated'> {
  // Use the accepted edge even on conflicting replays. A leaf cannot precede
  // the other endpoint; this also rules out a cycle on direct forward appends.
  const {rows: [current, incoming]} = await db.query<Endpoint>(`SELECT i.identity,g.epoch,edge.previous_identity,
      CASE WHEN edge.ancestry_epoch=g.epoch THEN edge.verified_descendant END AS verified_descendant,
      CASE WHEN edge.ancestry_epoch=g.epoch THEN edge.ancestry_depth END AS ancestry_depth,
      CASE WHEN edge.ancestry_epoch=g.epoch THEN edge.ancestry_boundary END AS ancestry_boundary,
      (SELECT COALESCE(CASE WHEN ancestry_epoch=g.epoch THEN verified_descendant END,event_identity) FROM usage_call_event_metadata
       WHERE ${childrenOf('i.identity')} LIMIT 1) AS child_witness
    FROM unnest($6::text[]) WITH ORDINALITY AS i(identity, pos)
    LEFT JOIN (SELECT epoch FROM usage_call_graph_epochs WHERE ${scope}) g ON TRUE
    LEFT JOIN LATERAL (SELECT event_identity,previous_identity,verified_descendant,ancestry_epoch,ancestry_depth,ancestry_boundary FROM usage_call_event_metadata
      WHERE ${scope} AND event_identity=i.identity LIMIT 1) edge ON TRUE
    ORDER BY i.pos`, [...key, [currentId, incomingId]])
  let coldSeed: string | null = null

  async function precedes(earlier: Endpoint, later: Endpoint): Promise<boolean> {
    if (!later.previous_identity || earlier.child_witness === null) return false
    if (later.previous_identity === earlier.identity || earlier.child_witness === later.identity ||
        earlier.verified_descendant === later.identity) return true
    // A closed, labelled path can only contain shallower labelled ancestors.
    if (later.ancestry_depth !== null && later.ancestry_boundary === null &&
        (earlier.ancestry_depth === null || earlier.ancestry_boundary !== null ||
         BigInt(earlier.ancestry_depth) >= BigInt(later.ancestry_depth))) return false
    // Skip inside a labelled segment only when the target cannot be skipped.
    // Every segment boundary is an authoritative ancestor. UNION stops cycles,
    // including those formed when a previously missing boundary arrives.
    const result = await db.query(`WITH RECURSIVE chain(identity,cold_seed) AS (
      SELECT $6::text,$11::text UNION
      SELECT step.next,COALESCE(c.cold_seed, CASE WHEN m.ancestry_depth IS NULL OR m.ancestry_epoch IS DISTINCT FROM $10::uuid THEN c.identity END)
      FROM chain c CROSS JOIN LATERAL (
        SELECT previous_identity,ancestry_epoch,ancestry_depth,ancestry_boundary,ancestry_jump,ancestry_jump_depth
        FROM usage_call_event_metadata WHERE ${scope} AND event_identity=c.identity LIMIT 1
      ) m CROSS JOIN LATERAL (
        SELECT CASE
          WHEN $10::uuid IS NULL OR m.ancestry_depth IS NULL OR m.ancestry_epoch IS DISTINCT FROM $10 THEN m.previous_identity
          WHEN m.ancestry_boundary IS NOT DISTINCT FROM $8::text AND m.ancestry_depth>$9::bigint
            THEN CASE WHEN m.ancestry_jump_depth>=$9 THEN m.ancestry_jump ELSE m.previous_identity END
          ELSE m.ancestry_boundary END AS next
      ) step WHERE c.identity<>$7 AND step.next IS NOT NULL AND step.next<>''
    ) SELECT EXISTS(SELECT 1 FROM chain WHERE identity=$7) AS found,
      (SELECT cold_seed FROM chain WHERE cold_seed IS NOT NULL LIMIT 1) AS cold_seed`,
    [...key, later.previous_identity, earlier.identity, earlier.ancestry_boundary, earlier.ancestry_depth,
      earlier.epoch, later.ancestry_depth === null ? later.identity : null])
    coldSeed ??= result.rows[0].cold_seed
    return result.rows[0].found
  }

  // In a cycle both can precede one another. The old projector gives the
  // already-selected identity priority before considering forward movement.
  const reverse = await precedes(incoming, current)
  const forward = !reverse && await precedes(current, incoming)
  if (coldSeed && current.epoch) await warmLegacyPath(db,key,coldSeed,current.epoch)
  if (reverse && incoming.epoch && incoming.verified_descendant !== current.identity) {
    // Reverse replay extends this positive proof through its child even before
    // its own path has been labelled. Do not revalidate stale ancestry fields.
    await db.query(`UPDATE usage_call_event_metadata SET verified_descendant=$7,ancestry_epoch=$8::uuid,
      ancestry_depth=CASE WHEN ancestry_epoch=$8 THEN ancestry_depth END,
      ancestry_boundary=CASE WHEN ancestry_epoch=$8 THEN ancestry_boundary END,
      ancestry_jump=CASE WHEN ancestry_epoch=$8 THEN ancestry_jump END,
      ancestry_jump_depth=CASE WHEN ancestry_epoch=$8 THEN ancestry_jump_depth END
      WHERE ${scope} AND event_identity=$6`, [...key, incoming.identity, current.identity, incoming.epoch])
  }
  if (reverse) return 'earlier'
  return forward ? 'later' : 'unrelated'

}

/** Runs on the canonical event's transaction client, before ACK/checkpoint.
 * A replay of a completed event repairs this independent idempotent projection. */
export async function projectUsageCall(db:Pick<pg.Pool,'query'>,input:MaterializationInput,eventId:number){
 if(!['tool_call','tool_result'].includes(input.eventType)||input.userId===null||!input.sessionId)return
 // A child tool may carry its parent's session id. This projection has no
 // child dimension, so do not credit ambiguous calls to a personal pilot.
 if(process.env.POCKETCTL_PILOT_LOCAL==='1'&&(input.payload.agent_id||input.payload.is_subagent||
    input.payload.actor_scope&&input.payload.actor_scope!=='root'))return
 const source=(await db.query(`SELECT native_session_authority($1,$2,$3) AS value,
   EXISTS(SELECT FROM pg_class WHERE oid='public.usage_call_facts'::regclass AND relkind='v') AS records`,
   [input.sessionId,input.userId,input.daemonId])).rows[0]
 const authority=source?.value
 const sourceSession=authority?.state==='current'?authority.originSessionId??input.sessionId:input.sessionId
 const m=input.payload.call_meta as Record<string,unknown>|undefined
 // Legacy calls have no proven source clock/classification/revision. Do not guess.
 if(!m||m.version!==1||typeof m.invocation_id!=='string'||!m.invocation_id||m.invocation_id.length>200)return
 const runtime=String(input.context?.agentType??input.payload.agent??'unknown'),received=input.receivedAt??new Date();let occurred=new Date(String(m.occurred_at));let quality='source'
 if(!Number.isFinite(+occurred)||+occurred>+received+300000||+occurred<Date.UTC(2000,0,1)){occurred=received;quality='receipt_fallback'}
 let revision=Number.isSafeInteger(m.revision)&&Number(m.revision)>=0?Number(m.revision):0
 const start=input.eventType==='tool_call',kind=['builtin','mcp','unknown'].includes(String(m.tool_kind))?String(m.tool_kind):'unknown'
 let outcome:Outcome=['success','failure'].includes(String(m.outcome))?m.outcome as Outcome:'unknown'
 const eventIdentity=typeof input.payload.event_id==='string'?input.payload.event_id.slice(0,300):null,previousIdentity=typeof input.payload.previous_event_id==='string'?input.payload.previous_event_id.slice(0,300):null
 if(eventIdentity){
  await db.query(`INSERT INTO usage_call_event_metadata(owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[input.userId,input.daemonId,runtime,sourceSession,m.invocation_id,eventIdentity,previousIdentity])
  const key: CallKey = [input.userId, input.daemonId, runtime, sourceSession, m.invocation_id]
  // The edge trigger serializes this invocation before deriving ancestry,
  // including old writers and the first fact where no tuple yet exists.
  const prior=(await db.query(`SELECT * FROM usage_call_facts WHERE ${scope} FOR UPDATE`, key)).rows[0]
  if(prior){const phase=start?'start':'outcome',currentIdentity=prior[phase+'_identity'],currentRevision=Number(prior[phase+'_revision']);
   if(currentIdentity===eventIdentity)return
   const order=currentIdentity
    ? await compareCallIdentities(db,key,currentIdentity,eventIdentity)
    : 'unrelated'
   if(order==='earlier')return
   if(order==='later')revision=Math.max(revision,currentRevision+1)
   else if(currentRevision>=0&&revision<=currentRevision){if(revision<currentRevision)return;if(!start&&outcome!==prior.outcome){outcome='unknown';quality='revision_order_unverified';revision=currentRevision+1}else return}
  }
 }
 await db.query(`INSERT INTO usage_call_facts(owner_user_id,daemon_id,runtime,source_session,invocation_id,source_event_id,revision,tool_kind,tool_name,mcp_server,occurred_at,received_at,outcome,has_start,quality,start_revision,outcome_revision,start_identity,outcome_identity)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,CASE WHEN $14 THEN $7::bigint ELSE -1::bigint END,CASE WHEN NOT $14 THEN $7::bigint ELSE -1::bigint END,CASE WHEN $14 THEN $16::text END,CASE WHEN NOT $14 THEN $16::text END)
 ${source?.records ? '' : `ON CONFLICT(owner_user_id,daemon_id,runtime,source_session,invocation_id) ${callConflict}`}`,[input.userId,input.daemonId,runtime,sourceSession,m.invocation_id,eventId,revision,kind,String(m.tool_name??'unknown').slice(0,500),typeof m.mcp_server==='string'?m.mcp_server.slice(0,200):null,occurred,received,outcome,start,quality,eventIdentity])
 if(start&&explicitSkill(m))await db.query(`INSERT INTO usage_skill_facts(owner_user_id,daemon_id,runtime,source_session,skill_invocation_id,skill_key,skill_name,occurred_at,evidence_kind,evidence_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'native_skill_execution',1) ON CONFLICT DO NOTHING`,[input.userId,input.daemonId,runtime,sourceSession,m.invocation_id,String(m.skill_key).slice(0,200),String(m.skill_name).slice(0,500),occurred])

}

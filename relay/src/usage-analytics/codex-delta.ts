// A managed Codex delta names its native thread, turn and cumulative end
// position. Validate the immutable fact against the retained event before
// treating another delivery's receipt timestamp as incidental.
export const codexDeltaSQL = `
 CREATE OR REPLACE FUNCTION usage_codex_delta_turn_v1(f token_usage_facts, envelope jsonb, identity text)
 RETURNS text LANGUAGE SQL IMMUTABLE AS $delta$
 SELECT native
 FROM (SELECT envelope->>'source_turn_id' AS native, envelope->'usage_meta' AS m, envelope->'usage' AS u) evidence
 WHERE f.agent_type='codex' AND NOT f.session_attribution_revoked
   AND f.session_id ~ '^[A-Za-z0-9_-]{1,64}$' AND native ~ '^[A-Za-z0-9_-]{1,100}$'
   AND envelope @> jsonb_build_object('session_id',f.session_id,'actor_scope','root',
     'turn_origin','native','turn_confidence','native','content_class','telemetry','flow_scope','auxiliary')
   AND envelope->>'turn_id' = 'turn:v1:codex:' ||
     translate(encode(sha256(convert_to(f.session_id||'||native|'||native,'UTF8')),'base64'),'+/=','-_')
   AND COALESCE(envelope->>'is_subagent','false')='false'
   AND COALESCE(envelope->>'agent_id','')=''
   AND split_part(envelope->>'event_id',':',2) ~ '^[1-9][0-9]*$'
   AND envelope->>'event_id' = concat('codex:',split_part(envelope->>'event_id',':',2),
     ':usage:',f.session_id,':',native,':',split_part(envelope->>'event_id',':',6))
   AND split_part(envelope->>'event_id',':',6) ~ '^[a-f0-9]{16}$'
   AND m @> jsonb_build_object('version',1,'provider','codex-managed','mode','delta',
     'input_semantics','includes_cache','source_usage_id',identity,'revision',0)
   AND COALESCE(m->>'child_agent_id','')='' AND COALESCE(m->>'parent_session_id','')=''
   AND COALESCE(m->>'request_id','')=''
   AND f.reported_total>0 AND f.input::numeric+f.output=f.reported_total
   AND f.cache_read BETWEEN 0 AND f.input AND f.cache_create=0 AND f.reasoning BETWEEN 0 AND f.output
   AND u->'total_tokens'=to_jsonb(f.reported_total)
   AND COALESCE(u->'input_tokens','0')=to_jsonb(f.input)
   AND COALESCE(u->'output_tokens','0')=to_jsonb(f.output)
   AND COALESCE(u->'cache_read_tokens','0')=to_jsonb(f.cache_read)
   AND COALESCE(u->'cache_create_tokens','0')=to_jsonb(f.cache_create)
   AND COALESCE(u->'reasoning_tokens','0')=to_jsonb(f.reasoning)
 $delta$;
`

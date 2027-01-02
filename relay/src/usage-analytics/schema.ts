import {codexDeltaSQL} from './codex-delta.js'
import {usingRecordStore} from './daily-query.js'
import {layouts} from './record-layout.js'
import { hourlyUsageChangeSQL } from './hourly-changes.js'
import type pg from 'pg'
import {codexFactShapeSQL} from './codex-components.js'
const graphColumns = 'owner_user_id,daemon_id,runtime,source_session,invocation_id'
const graphFields = (row: string) => graphColumns.split(',').map(column => row+'.'+column).join(',')
export const prepareCallWitness = `
   NEW.verified_descendant:=NULL;
   IF TG_OP='UPDATE' THEN
     -- An older REPEATABLE READ writer may still derive a label from its
     -- earlier graph. Rotating a per-call nonce fences that label even when
     -- this statement's snapshot cannot see the concurrent insertion.
     INSERT INTO usage_call_graph_epochs(${graphColumns}) VALUES(${graphFields('OLD')})
       ON CONFLICT(${graphColumns}) DO UPDATE SET epoch=EXCLUDED.epoch;
     IF (${graphFields('OLD')}) IS DISTINCT FROM (${graphFields('NEW')}) AND NOT EXISTS (
       SELECT 1 FROM usage_call_event_metadata WHERE (${graphColumns})=(${graphFields('OLD')}) AND event_identity<>OLD.event_identity
     ) THEN DELETE FROM usage_call_graph_epochs WHERE (${graphColumns})=(${graphFields('OLD')}); END IF;
     NEW.ancestry_epoch:=NULL; NEW.ancestry_depth:=NULL; NEW.ancestry_boundary:=NULL; NEW.ancestry_jump:=NULL; NEW.ancestry_jump_depth:=NULL;
     RETURN NEW;
   END IF;
   -- Machine consolidation copies the complete source record, including its
   -- capture provenance. Import only its authoritative edge. This works for
   -- old consolidators that hold the target fact before copying metadata.
   IF NEW.original_daemon_id IS NOT NULL THEN
     NEW.ancestry_epoch:=NULL; NEW.ancestry_depth:=NULL; NEW.ancestry_boundary:=NULL; NEW.ancestry_jump:=NULL; NEW.ancestry_jump_depth:=NULL;
     RETURN NEW;
   END IF;
   -- Consolidation also retires source facts before its source edges. Follow
   -- the same order when a fact exists; the epoch row covers first creation.
   PERFORM 1 FROM usage_call_facts WHERE (${graphColumns})=(${graphFields('NEW')}) FOR UPDATE;
   -- Tuple locks are per invocation, including before the first fact exists.
   -- Bulk daemon moves do not accumulate one shared-memory advisory lock per call.
   SELECT epoch INTO NEW.ancestry_epoch FROM usage_call_graph_epochs WHERE (${graphColumns})=(${graphFields('NEW')}) FOR UPDATE;
   IF NOT FOUND THEN
     INSERT INTO usage_call_graph_epochs(${graphColumns}) VALUES(${graphFields('NEW')})
       ON CONFLICT(${graphColumns}) DO UPDATE SET epoch=usage_call_graph_epochs.epoch RETURNING epoch INTO NEW.ancestry_epoch;
   END IF;
   IF NULLIF(NEW.previous_identity,'') IS NULL THEN
     NEW.ancestry_depth:=1; NEW.ancestry_boundary:=NULL; NEW.ancestry_jump:=NULL; NEW.ancestry_jump_depth:=NULL;
     RETURN NEW;
   END IF;
   SELECT COALESCE(p.ancestry_depth+1,1), CASE WHEN p.ancestry_depth IS NULL THEN NULLIF(NEW.previous_identity,'') ELSE p.ancestry_boundary END,
     CASE WHEN p.ancestry_depth IS NULL THEN NULL WHEN merge.hops THEN j.ancestry_jump ELSE p.event_identity END,
     CASE WHEN p.ancestry_depth IS NULL THEN NULL WHEN merge.hops THEN j.ancestry_jump_depth ELSE p.ancestry_depth END
   INTO NEW.ancestry_depth,NEW.ancestry_boundary,NEW.ancestry_jump,NEW.ancestry_jump_depth
   FROM (VALUES (1)) seed(n)
   LEFT JOIN LATERAL (SELECT event_identity,ancestry_depth,ancestry_boundary,ancestry_jump,ancestry_jump_depth
     FROM usage_call_event_metadata WHERE (owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity)=
     (NEW.owner_user_id,NEW.daemon_id,NEW.runtime,NEW.source_session,NEW.invocation_id,NULLIF(NEW.previous_identity,'')) AND ancestry_epoch=NEW.ancestry_epoch LIMIT 1) p ON TRUE
   LEFT JOIN LATERAL (SELECT ancestry_jump,ancestry_jump_depth FROM usage_call_event_metadata
     WHERE (owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity)=
     (NEW.owner_user_id,NEW.daemon_id,NEW.runtime,NEW.source_session,NEW.invocation_id,p.ancestry_jump) AND ancestry_epoch=NEW.ancestry_epoch LIMIT 1) j ON TRUE
   -- Two equal consecutive jumps plus the new edge make a jump of 2*k+1.
   CROSS JOIN LATERAL (SELECT p.ancestry_depth-p.ancestry_jump_depth=p.ancestry_jump_depth-j.ancestry_jump_depth AS hops) merge;
   RETURN NEW;`

export const tokenConflict = `DO UPDATE SET source_fact_key=EXCLUDED.source_fact_key,source_revision_identity=EXCLUDED.source_revision_identity,revision=EXCLUDED.revision,agent_type=EXCLUDED.agent_type,model=EXCLUDED.model,occurred_at=EXCLUDED.occurred_at,received_at=EXCLUDED.received_at,time_basis=EXCLUDED.time_basis,input=EXCLUDED.input,output=EXCLUDED.output,cache_read=EXCLUDED.cache_read,cache_create=EXCLUDED.cache_create,total=EXCLUDED.total,requests=EXCLUDED.requests,request_id=EXCLUDED.request_id,quality=EXCLUDED.quality,parent_session_id=EXCLUDED.parent_session_id,child_agent_id=EXCLUDED.child_agent_id,attribution_revoked=usage_token_projection.attribution_revoked OR EXCLUDED.attribution_revoked`

export function projectTokenSQL(records:boolean) {
 return `
 ${codexFactShapeSQL}
 ${codexDeltaSQL}
 CREATE OR REPLACE FUNCTION usage_project_token_fact(f token_usage_facts) RETURNS VOID LANGUAGE plpgsql AS $usage$
 DECLARE source_identity TEXT; m JSONB; saved_shape TEXT; codex_shape TEXT; matching_event BOOLEAN; envelope JSONB; event_identity TEXT; previous_identity TEXT; identity TEXT; occurred TIMESTAMPTZ; basis TEXT:='receipt_fallback'; qual TEXT:='legacy_unverified'; inp BIGINT; outp BIGINT; cr BIGINT; cc BIGINT; req BIGINT; total_value BIGINT; prior usage_token_projection; native_turn TEXT; native_match BOOLEAN; rev BIGINT:=0;
 BEGIN
 IF NOT EXISTS(SELECT 1 FROM usage_analytics_state WHERE write_enabled) THEN RETURN;END IF;
 source_identity:=COALESCE((SELECT a->>'originSessionId' FROM (SELECT native_session_authority(f.session_id,f.user_id,f.daemon_id) AS a) q WHERE a->>'state'='current'),f.session_id);
 SELECT metadata,CASE WHEN owner_user_id=f.user_id AND daemon_id=f.daemon_id AND source_session=source_identity
     AND logical_usage_id=f.fact_key THEN metadata->>'codex_fact_shape_v1' END
   INTO m,saved_shape FROM usage_source_metadata WHERE fact_key=f.fact_key;
 SELECT COALESCE(payload,body_header),user_id=f.user_id AND session_id=f.session_id AND event_type='agent_text' AND NOT owner_retired
   INTO envelope,matching_event FROM events WHERE id=f.source_event_id;
 IF m IS NULL THEN m:=envelope->'usage_meta';END IF;
 event_identity:=COALESCE(NULLIF(m->>'event_identity',''),left(envelope->>'event_id',300));previous_identity:=COALESCE(NULLIF(m->>'previous_event_identity',''),left(envelope->>'previous_event_id',300));
 inp:=f.input;outp:=f.output;cr:=f.cache_read;cc:=f.cache_create;total_value:=inp+outp+cr+cc;occurred:=f.recorded_at;
 identity:=f.fact_key;
 IF jsonb_typeof(m)='object' AND m->>'version'='1' AND COALESCE(m->>'revision','0') ~ '^[0-9]{1,16}$' AND length(m->>'source_usage_id') BETWEEN 1 AND 200 AND m->>'mode' IN('delta','cumulative') THEN
  identity:=m->>'source_usage_id';rev:=GREATEST(COALESCE((m->>'revision')::bigint,0),0);qual:=CASE WHEN m->>'input_semantics' IN('includes_cache','excludes_cache') THEN 'normalized' ELSE 'unknown_cache_semantics' END;
  IF m->>'input_semantics'='includes_cache' THEN
   IF inp<cr+cc THEN qual:='invalid_inclusive_cache';ELSE inp:=inp-cr-cc;END IF;
  END IF;
  total_value:=inp+outp+cr+cc;
  BEGIN occurred:=(m->>'occurred_at')::timestamptz;EXCEPTION WHEN OTHERS THEN occurred:=NULL;END;
  IF occurred IS NOT NULL AND occurred>='2000-01-01'::timestamptz AND occurred<=f.recorded_at+INTERVAL '5 minutes' THEN basis:='source';ELSE occurred:=f.recorded_at;END IF;
  IF length(m->>'request_id') BETWEEN 1 AND 200 THEN req:=1;END IF;
 ELSE inp:=NULL;outp:=NULL;cr:=NULL;cc:=NULL;END IF;
 IF qual<>'normalized' THEN inp:=NULL;outp:=NULL;cr:=NULL;cc:=NULL;req:=NULL;total_value:=f.input+f.output+f.cache_read+f.cache_create;END IF;
 -- The logical identity stays the original fact. Source counters can be
 -- proved independently of the identity needed to count requests.
 IF qual='legacy_unverified' AND identity=f.fact_key THEN
   codex_shape:=COALESCE(saved_shape,CASE WHEN matching_event THEN usage_codex_fact_shape_v1(f,envelope) END);
   IF codex_shape IN ('components','total_only') THEN
     qual:='codex_fact_'||codex_shape;total_value:=f.reported_total;
     IF codex_shape='components' THEN inp:=f.input-f.cache_read;outp:=f.output;cr:=f.cache_read;cc:=f.cache_create;END IF;
   END IF;
 END IF;
 INSERT INTO usage_source_metadata(fact_key,owner_user_id,daemon_id,logical_usage_id,metadata,received_at,source_session)
 VALUES(f.fact_key,f.user_id,f.daemon_id,identity,jsonb_strip_nulls(jsonb_build_object(
   'codex_fact_shape_v1',codex_shape,
   'event_identity',event_identity,'previous_event_identity',previous_identity,
   'version',CASE WHEN qual IN('normalized','unknown_cache_semantics','invalid_inclusive_cache') THEN 1 ELSE 0 END,
   'provider',left(m->>'provider',100),
   'source_usage_id',CASE WHEN qual IN('normalized','unknown_cache_semantics','invalid_inclusive_cache') THEN identity END,
   'request_id',CASE WHEN req IS NOT NULL THEN left(m->>'request_id',200) END,'revision',rev,
   'mode',left(m->>'mode',20),'occurred_at',left(m->>'occurred_at',80),
   'model',left(m->>'model',200),'agent_type',left(m->>'agent_type',100),'input_semantics',left(m->>'input_semantics',30),
   'parent_session_id',CASE WHEN EXISTS(SELECT 1 FROM sessions s WHERE s.session_id=m->>'parent_session_id' AND s.user_id=f.user_id AND s.daemon_id=f.daemon_id) THEN left(m->>'parent_session_id',100) END,
   'child_agent_id',COALESCE(left(m->>'child_agent_id',100),CASE WHEN envelope->>'is_subagent'='true' THEN left(envelope->>'agent_id',100) END)
 )),f.recorded_at,source_identity) ON CONFLICT DO NOTHING;
 ${records ? `PERFORM pg_advisory_xact_lock(hashtextextended(
   jsonb_build_array('usage-token',f.user_id,f.daemon_id,source_identity,identity)::text,0));` : ''}
 SELECT * INTO prior FROM usage_token_projection WHERE owner_user_id=f.user_id AND daemon_id=f.daemon_id AND source_session=source_identity AND logical_usage_id=identity AND accounting_version='normalized-v1' FOR UPDATE;
 IF FOUND THEN
  -- Replaying the same immutable fact can precede the explicit migration.
  -- A newly recognized component shape is not an ambiguous provider revision.
  IF prior.source_fact_key=f.fact_key AND prior.logical_usage_id=f.fact_key AND
     (prior.quality IN ('codex_fact_components','codex_fact_total_only') OR
      (prior.quality='legacy_unverified' AND codex_shape IS NOT NULL)) THEN RETURN;END IF;
  IF usage_revision_precedes(f.user_id,f.daemon_id,source_identity,identity,event_identity,prior.source_revision_identity) THEN RETURN;END IF;
  IF event_identity IS NOT NULL AND event_identity=prior.source_revision_identity THEN RETURN;END IF;
  IF rev<=prior.revision THEN
   IF usage_revision_precedes(f.user_id,f.daemon_id,source_identity,identity,prior.source_revision_identity,event_identity) THEN rev:=prior.revision+1;
   ELSE
    IF rev>0 AND rev<prior.revision THEN RETURN;END IF;
    -- Ignore receipt time only for the same scoped, native managed delta.
    -- Keep the original fact and date, and never heal an ambiguous projection
    -- using an unordered delivery.
    native_match:=NULL;
    IF prior.quality='normalized' AND qual='normalized' AND rev=0 AND prior.revision=0
       AND prior.parent_session_id IS NULL AND prior.child_agent_id IS NULL
       AND NOT prior.attribution_revoked AND matching_event AND source_identity=f.session_id
       AND identity ~ '^codex-last:[a-f0-9]{64}$' THEN
     native_turn:=usage_codex_delta_turn_v1(f,envelope,identity);
     IF native_turn IS NOT NULL THEN
      SELECT EXISTS (
       SELECT 1 FROM token_usage_facts pf JOIN events pe ON pe.id=pf.source_event_id
       WHERE pf.fact_key=prior.source_fact_key AND pf.user_id=f.user_id AND pf.daemon_id=f.daemon_id
         AND pf.session_id=f.session_id AND pe.user_id=f.user_id AND pe.session_id=f.session_id
         AND pe.logical_source_session_id=f.session_id AND pe.event_type='agent_text' AND NOT pe.owner_retired
         AND usage_codex_delta_turn_v1(pf,COALESCE(pe.payload,pe.body_header),identity)=native_turn
         AND (COALESCE(pe.payload,pe.body_header)->>'turn_id',COALESCE(pe.payload,pe.body_header)->>'event_id')
             =(envelope->>'turn_id',prior.source_revision_identity)
         AND (pf.input,pf.output,pf.cache_read,pf.cache_create,pf.reasoning,pf.reported_total,pf.model)
             =(f.input,f.output,f.cache_read,f.cache_create,f.reasoning,f.reported_total,f.model)
         AND (prior.total,prior.model,prior.input,prior.output,prior.cache_read,prior.cache_create)
             =(total_value,COALESCE(NULLIF(left(m->>'model',200),''),'unknown'),inp,outp,cr,cc)
      ) INTO native_match;
     ELSE native_match:=FALSE;
     END IF;
     IF native_match AND prior.time_basis='receipt_fallback' AND basis='receipt_fallback'
        AND COALESCE(m->>'occurred_at','')=''
        AND EXISTS (SELECT 1 FROM usage_source_metadata sm WHERE sm.fact_key=prior.source_fact_key
          AND sm.owner_user_id=f.user_id AND sm.daemon_id=f.daemon_id AND sm.source_session=source_identity
          AND COALESCE(sm.metadata->>'occurred_at','')='') THEN RETURN;END IF;
    END IF;
    IF native_match IS FALSE OR (prior.total,prior.model,prior.occurred_at,prior.input,prior.output,prior.cache_read,prior.cache_create) IS DISTINCT FROM (total_value,COALESCE(NULLIF(left(m->>'model',200),''),'unknown'),occurred,inp,outp,cr,cc) THEN
     UPDATE usage_token_projection SET quality='revision_order_unverified',input=NULL,output=NULL,cache_read=NULL,cache_create=NULL WHERE owner_user_id=f.user_id AND daemon_id=f.daemon_id AND source_session=source_identity AND logical_usage_id=identity AND accounting_version='normalized-v1';
     INSERT INTO usage_collection_coverage(owner_user_id,daemon_id,agent_type,capability,from_at,to_exclusive,state,reason) VALUES(f.user_id,f.daemon_id,f.agent_type,'tokens',LEAST(occurred,f.recorded_at),GREATEST(occurred,f.recorded_at)+INTERVAL '1 microsecond','partial','revision_order_unverified') ON CONFLICT DO NOTHING;
    END IF;RETURN;
   END IF;
  END IF;
 END IF;
 INSERT INTO usage_token_projection(owner_user_id,daemon_id,source_session,logical_usage_id,source_fact_key,source_revision_identity,revision,agent_type,model,parent_session_id,child_agent_id,occurred_at,received_at,time_basis,input,output,cache_read,cache_create,total,requests,request_id,quality,attribution_revoked,original_daemon_id,original_daemon_basis)
 VALUES(f.user_id,f.daemon_id,source_identity,identity,f.fact_key,event_identity,rev,COALESCE(NULLIF(left(m->>'agent_type',100),''),f.agent_type,'unknown'),COALESCE(NULLIF(left(m->>'model',200),''),'unknown'),CASE WHEN EXISTS(SELECT 1 FROM sessions s WHERE s.session_id=m->>'parent_session_id' AND s.user_id=f.user_id AND s.daemon_id=f.daemon_id) THEN left(m->>'parent_session_id',100) END,COALESCE(left(m->>'child_agent_id',100),CASE WHEN envelope->>'is_subagent'='true' THEN left(envelope->>'agent_id',100) END),occurred,f.recorded_at,basis,inp,outp,cr,cc,total_value,req,CASE WHEN req IS NOT NULL THEN m->>'request_id' END,qual,(f.session_attribution_revoked OR session_usage_revoked(f.user_id,source_identity)),${records ? 'NULL,NULL' : `(SELECT original_daemon_id FROM usage_source_metadata WHERE fact_key=f.fact_key),(SELECT original_daemon_basis FROM usage_source_metadata WHERE fact_key=f.fact_key)`})
 ${records ? '' : `ON CONFLICT(owner_user_id,daemon_id,source_session,logical_usage_id,accounting_version) ${tokenConflict}`};
 ${records ? '' : `INSERT INTO usage_dirty_days VALUES(f.user_id,f.daemon_id,(occurred AT TIME ZONE 'UTC')::date,1) ON CONFLICT(owner_user_id,daemon_id,usage_date) DO UPDATE SET revision=usage_dirty_days.revision+1;
 IF prior.occurred_at IS NOT NULL THEN INSERT INTO usage_dirty_days VALUES(f.user_id,f.daemon_id,(prior.occurred_at AT TIME ZONE 'UTC')::date,1) ON CONFLICT(owner_user_id,daemon_id,usage_date) DO UPDATE SET revision=usage_dirty_days.revision+1;END IF;`}
 END $usage$;`
}

const callChildIndexReady = `EXISTS (
 SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am am ON am.oid=idx.relam
 WHERE i.indexrelid=to_regclass('public.usage_call_event_children_lookup')
   AND i.indrelid=to_regclass('public.usage_call_event_metadata') AND am.amname='hash'
   AND i.indisvalid AND i.indisready AND i.indislive AND i.indnkeyatts=1
   AND pg_get_expr(i.indexprs,i.indrelid)='ARRAY[(owner_user_id)::text, daemon_id, runtime, source_session, invocation_id, previous_identity]'
   AND pg_get_expr(i.indpred,i.indrelid)='(previous_identity IS NOT NULL)'
)`

export async function assertUsageCallWriterSchema(db: Pick<pg.Pool, 'query'>) {
 const switched=await db.query(`SELECT relkind='v' AS records FROM pg_class
    WHERE oid=to_regclass('public.usage_call_facts')`)
 if (switched.rows[0]?.records) {
   const active=await db.query(`SELECT count(*)::int AS n FROM unnest($1::text[],$2::text[]) m(name,store)
     JOIN pg_trigger t ON t.tgrelid=to_regclass('public.'||name)
     JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace ns ON ns.oid=p.pronamespace
     WHERE t.tgname='usage_record_write' AND t.tgenabled IN ('O','A') AND t.tgtype=93
       AND ns.nspname='usage_records' AND p.proname='write_'||store
       AND has_table_privilege(t.tgrelid,'SELECT') AND has_table_privilege(t.tgrelid,'INSERT')`,
     [layouts.map(t=>t.legacy),layouts.map(t=>t.store)])
   if (active.rows[0]?.n!==layouts.length) throw Error('usage_record_writer_not_ready')
   return
 }
 const {rows}=await db.query(`SELECT ${callChildIndexReady}
   AND EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
     WHERE a.attrelid=to_regclass('public.usage_call_graph_epochs') AND a.attname='epoch'
       AND a.atttypid='uuid'::regtype AND a.attnotnull AND NOT a.attisdropped AND pg_get_expr(d.adbin,d.adrelid)='gen_random_uuid()')
   AND EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=to_regclass('public.usage_call_graph_epochs') AND k.contype='p'
     AND (SELECT array_agg(a.attname::text ORDER BY col.ord) FROM unnest(k.conkey) WITH ORDINALITY col(num,ord)
       JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=col.num) =
       ARRAY['owner_user_id','daemon_id','runtime','source_session','invocation_id'])
   AND COALESCE(has_table_privilege(current_user,to_regclass('public.usage_call_graph_epochs'),'SELECT'),FALSE)
   AND COALESCE(has_table_privilege(current_user,to_regclass('public.usage_call_graph_epochs'),'INSERT'),FALSE)
   AND COALESCE(has_table_privilege(current_user,to_regclass('public.usage_call_graph_epochs'),'UPDATE'),FALSE)
   AND COALESCE(has_table_privilege(current_user,to_regclass('public.usage_call_graph_epochs'),'DELETE'),FALSE)
   AND (SELECT count(*)=5 FROM pg_attribute a WHERE a.attrelid=to_regclass('public.usage_call_event_metadata')
     AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AND (a.attname,a.atttypid) IN
     (('ancestry_epoch','uuid'::regtype),('ancestry_depth','bigint'::regtype),('ancestry_boundary','text'::regtype),('ancestry_jump','text'::regtype),('ancestry_jump_depth','bigint'::regtype)))
   AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass('public.usage_call_event_metadata')
     AND a.attname='verified_descendant' AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid='text'::regtype
     AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE'))
   AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('public.usage_call_event_metadata')
     AND t.tgname='usage_guard_call_witness' AND t.tgenabled IN ('O','A') AND t.tgtype=23
     AND t.tgfoid=to_regprocedure('public.usage_guard_call_witness()')
     AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
       WHERE a.attrelid=t.tgrelid AND a.attnum=ANY(t.tgattr)) =
       ARRAY['daemon_id','event_identity','invocation_id','owner_user_id','previous_identity','runtime','source_session'])
   AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('public.usage_call_event_metadata')
     AND t.tgname='usage_forget_deleted_call_witnesses' AND t.tgenabled IN ('O','A') AND t.tgtype=8
     AND t.tgfoid=to_regprocedure('public.usage_forget_deleted_call_witnesses()') AND t.tgoldtable='old_call_edges')
   AS ready`)
 if(!rows[0]?.ready)throw Error('usage_call_writer_migrator_required')
}

export async function initUsageAnalyticsSchema(db:Pick<pg.Pool,'query'>){await db.query(`
 CREATE TABLE IF NOT EXISTS usage_analytics_state(singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),version INT NOT NULL,revision BIGINT NOT NULL DEFAULT 0,write_enabled BOOLEAN NOT NULL DEFAULT FALSE);
 ALTER TABLE usage_analytics_state ADD COLUMN IF NOT EXISTS codex_components_version INT NOT NULL DEFAULT 0;
 ALTER TABLE usage_analytics_state ADD COLUMN IF NOT EXISTS codex_components_cursor TEXT;
 INSERT INTO usage_analytics_state(singleton,version) VALUES(TRUE,1) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS usage_owner_revisions(owner_user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,revision BIGINT NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS usage_source_metadata(
  fact_key TEXT PRIMARY KEY,owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,
  logical_usage_id TEXT NOT NULL,metadata JSONB NOT NULL,received_at TIMESTAMPTZ NOT NULL);
 CREATE TABLE IF NOT EXISTS usage_token_projection(
  owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,source_session TEXT NOT NULL,
  logical_usage_id TEXT NOT NULL,source_fact_key TEXT NOT NULL,accounting_version TEXT NOT NULL DEFAULT 'normalized-v1',
  source_revision_identity TEXT,revision BIGINT NOT NULL DEFAULT 0,agent_type TEXT NOT NULL,model TEXT NOT NULL,parent_session_id TEXT,child_agent_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,received_at TIMESTAMPTZ NOT NULL,time_basis TEXT NOT NULL,
  input BIGINT,output BIGINT,cache_read BIGINT,cache_create BIGINT,total BIGINT NOT NULL,requests BIGINT,
  request_id TEXT,quality TEXT NOT NULL,attribution_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(owner_user_id,daemon_id,source_session,logical_usage_id,accounting_version));
 ALTER TABLE usage_token_projection ADD COLUMN IF NOT EXISTS source_revision_identity TEXT;
 CREATE INDEX IF NOT EXISTS usage_tokens_owner_time ON usage_token_projection(owner_user_id,daemon_id,occurred_at);
 CREATE INDEX IF NOT EXISTS usage_tokens_session_time ON usage_token_projection(owner_user_id,source_session,occurred_at);
 CREATE TABLE IF NOT EXISTS usage_dirty_days(owner_user_id INT REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT,usage_date DATE,revision BIGINT NOT NULL DEFAULT 1,PRIMARY KEY(owner_user_id,daemon_id,usage_date));
 CREATE TABLE IF NOT EXISTS usage_call_facts(
  owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,runtime TEXT NOT NULL,source_session TEXT NOT NULL,
  invocation_id TEXT NOT NULL,source_event_id BIGINT,revision BIGINT NOT NULL DEFAULT 0,tool_kind TEXT NOT NULL CHECK(tool_kind IN('builtin','mcp','unknown')),
  tool_name TEXT NOT NULL,mcp_server TEXT,occurred_at TIMESTAMPTZ NOT NULL,received_at TIMESTAMPTZ NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN('success','failure','unknown')),has_start BOOLEAN NOT NULL,quality TEXT NOT NULL,
  attribution_revoked BOOLEAN NOT NULL DEFAULT FALSE,PRIMARY KEY(owner_user_id,daemon_id,runtime,source_session,invocation_id));
 ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS start_revision BIGINT NOT NULL DEFAULT -1;
 ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS outcome_revision BIGINT NOT NULL DEFAULT -1;
 ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS start_identity TEXT;
 ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS outcome_identity TEXT;
 CREATE TABLE IF NOT EXISTS usage_call_event_metadata(owner_user_id INT REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT,runtime TEXT,source_session TEXT,invocation_id TEXT,event_identity TEXT,previous_identity TEXT,PRIMARY KEY(owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity));
 CREATE TABLE IF NOT EXISTS usage_call_graph_epochs (
   owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   daemon_id text NOT NULL,runtime text NOT NULL,source_session text NOT NULL,invocation_id text NOT NULL,
   epoch uuid NOT NULL DEFAULT gen_random_uuid(),PRIMARY KEY(${graphColumns}));
 -- Existing shared writers already hold DML on the authoritative edges. New
 -- installations receive the same grants through the shared namespace setup.
 DO $roles$ DECLARE writer text; BEGIN
   FOR writer IN SELECT DISTINCT r.rolname FROM pg_class c
     CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) acl
     JOIN pg_roles r ON r.oid=acl.grantee WHERE c.oid='usage_call_event_metadata'::regclass
       AND acl.privilege_type='INSERT' AND r.rolname<>current_user
       AND has_table_privilege(r.oid,'usage_call_facts','UPDATE')
   LOOP EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON usage_call_graph_epochs TO %I',writer); END LOOP;
 END $roles$;
 -- Optional evidence only. Old rows and old writers need no backfill.
 ALTER TABLE usage_call_event_metadata ADD COLUMN IF NOT EXISTS verified_descendant TEXT,
   ADD COLUMN IF NOT EXISTS ancestry_epoch uuid, ADD COLUMN IF NOT EXISTS ancestry_depth bigint, ADD COLUMN IF NOT EXISTS ancestry_boundary text,
   ADD COLUMN IF NOT EXISTS ancestry_jump text, ADD COLUMN IF NOT EXISTS ancestry_jump_depth bigint;
 -- Each labelled segment ends at an explicit root (NULL boundary) or the
 -- first predecessor outside the segment. A later parent never changes a
 -- proof inside the segment. Across the boundary we resume the exact walk.
 CREATE OR REPLACE FUNCTION usage_guard_call_witness() RETURNS TRIGGER LANGUAGE plpgsql AS $witness$
 BEGIN
${prepareCallWitness}
 END $witness$;
 DROP TRIGGER IF EXISTS usage_guard_call_witness ON usage_call_event_metadata;
 CREATE TRIGGER usage_guard_call_witness BEFORE INSERT OR UPDATE OF owner_user_id,daemon_id,runtime,source_session,invocation_id,event_identity,previous_identity
   ON usage_call_event_metadata FOR EACH ROW EXECUTE FUNCTION usage_guard_call_witness();
 CREATE OR REPLACE FUNCTION usage_forget_deleted_call_witnesses() RETURNS TRIGGER LANGUAGE plpgsql AS $witness$
 BEGIN
   -- The FK retires epochs during owner cascade. For surviving owners, epoch
   -- changes serialize on the same rows as insertions, in canonical key order.
   INSERT INTO usage_call_graph_epochs(${graphColumns})
     SELECT DISTINCT ${graphFields('e')} FROM old_call_edges e JOIN users u ON u.id=e.owner_user_id
     ORDER BY ${graphFields('e')} ON CONFLICT(${graphColumns}) DO UPDATE SET epoch=EXCLUDED.epoch;
   DELETE FROM usage_call_graph_epochs g USING (
     SELECT DISTINCT ${graphFields('e')} FROM old_call_edges e JOIN users u ON u.id=e.owner_user_id
   ) gone WHERE (${graphFields('g')})=(${graphFields('gone')}) AND NOT EXISTS (
     SELECT 1 FROM usage_call_event_metadata m WHERE (${graphFields('m')})=(${graphFields('gone')}));
   RETURN NULL;
 END $witness$;
 DROP TRIGGER IF EXISTS usage_forget_deleted_call_witnesses ON usage_call_event_metadata;
 CREATE TRIGGER usage_forget_deleted_call_witnesses AFTER DELETE ON usage_call_event_metadata
   REFERENCING OLD TABLE AS old_call_edges FOR EACH STATEMENT EXECUTE FUNCTION usage_forget_deleted_call_witnesses();
 -- A full textual second B-tree can exceed PG's index tuple limit for an
 -- existing wide scope plus a long predecessor. HASH rechecks exact array
 -- equality on collision and has a fixed-size key.
 CREATE INDEX IF NOT EXISTS usage_call_event_children_lookup ON usage_call_event_metadata USING hash
   ((ARRAY[owner_user_id::text,daemon_id,runtime,source_session,invocation_id,previous_identity])) WHERE previous_identity IS NOT NULL;
 -- CREATE INDEX IF NOT EXISTS also accepts a leftover invalid or wrong index.
 DO $verify$ BEGIN IF NOT ${callChildIndexReady} THEN RAISE EXCEPTION 'usage_call_children_index_not_ready'; END IF; END $verify$;
 CREATE INDEX IF NOT EXISTS usage_calls_owner_time ON usage_call_facts(owner_user_id,daemon_id,occurred_at);
 CREATE INDEX IF NOT EXISTS usage_calls_session ON usage_call_facts(owner_user_id,source_session);
 CREATE TABLE IF NOT EXISTS usage_skill_facts(
  owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,runtime TEXT NOT NULL,source_session TEXT NOT NULL,
  skill_invocation_id TEXT NOT NULL,skill_key TEXT NOT NULL,skill_name TEXT NOT NULL,occurred_at TIMESTAMPTZ NOT NULL,
  evidence_kind TEXT NOT NULL,evidence_version INT NOT NULL,attribution_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(owner_user_id,daemon_id,runtime,source_session,skill_invocation_id));
 CREATE INDEX IF NOT EXISTS usage_skills_owner_time ON usage_skill_facts(owner_user_id,daemon_id,occurred_at);
 CREATE TABLE IF NOT EXISTS usage_collection_coverage(
  owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,agent_type TEXT NOT NULL,capability TEXT NOT NULL,
  from_at TIMESTAMPTZ NOT NULL,to_exclusive TIMESTAMPTZ NOT NULL,state TEXT NOT NULL CHECK(state IN('complete','partial','not_collected','unknown')),
  reason TEXT NOT NULL,source_cursor TEXT,last_synced_at TIMESTAMPTZ,PRIMARY KEY(owner_user_id,daemon_id,agent_type,capability,from_at),CHECK(from_at<to_exclusive));
 CREATE TABLE IF NOT EXISTS usage_backfill_checkpoints(owner_user_id INT REFERENCES users(id) ON DELETE CASCADE,cursor TEXT NOT NULL DEFAULT '',updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(owner_user_id));
 ALTER TABLE usage_source_metadata ADD COLUMN IF NOT EXISTS source_session TEXT;
 UPDATE usage_source_metadata m SET source_session=f.session_id FROM token_usage_facts f WHERE f.fact_key=m.fact_key AND m.source_session IS NULL;
 CREATE OR REPLACE FUNCTION usage_revision_precedes(p_owner INT,p_daemon TEXT,p_session TEXT,p_logical TEXT,p_earlier TEXT,p_later TEXT) RETURNS BOOLEAN LANGUAGE SQL STABLE AS $chain$
 WITH RECURSIVE chain(event_id,depth) AS(SELECT p_later,0 UNION ALL SELECT m.metadata->>'previous_event_identity',c.depth+1 FROM chain c JOIN usage_source_metadata m ON m.owner_user_id=p_owner AND m.daemon_id=p_daemon AND m.source_session=p_session AND m.logical_usage_id=p_logical AND m.metadata->>'event_identity'=c.event_id WHERE c.depth<64 AND m.metadata->>'previous_event_identity' IS NOT NULL)
 SELECT p_earlier IS NOT NULL AND EXISTS(SELECT 1 FROM chain WHERE event_id=p_earlier AND depth>0) $chain$;
 CREATE OR REPLACE FUNCTION usage_current_session(p_owner INT,p_daemon TEXT,p_source TEXT) RETURNS TEXT LANGUAGE SQL STABLE AS $authority$
 SELECT CASE WHEN session_usage_revoked(p_owner,p_source) THEN NULL WHEN EXISTS(SELECT 1 FROM session_aliases WHERE old_session_id=p_source) THEN CASE WHEN a->>'state'='current' THEN a->>'sessionId' END ELSE (SELECT session_id FROM sessions WHERE session_id=p_source AND user_id=p_owner AND daemon_id=p_daemon AND content_state NOT IN('deleting','deleted') AND NOT EXISTS(SELECT 1 FROM deleted_sessions WHERE session_id=p_source)) END FROM (SELECT CASE WHEN EXISTS(SELECT 1 FROM session_aliases WHERE old_session_id=p_source) THEN native_session_authority(p_source,p_owner,p_daemon) END AS a) q $authority$;
 CREATE OR REPLACE VIEW usage_session_authority AS
 SELECT s.user_id AS owner_user_id,s.daemon_id,s.session_id AS source_session,s.session_id AS current_session FROM sessions s WHERE s.user_id IS NOT NULL AND s.content_state NOT IN('deleting','deleted') AND NOT EXISTS(SELECT 1 FROM deleted_sessions d WHERE d.session_id=s.session_id)
 UNION ALL SELECT a.owner_user_id,s.daemon_id,a.old_session_id,s.session_id FROM session_aliases a CROSS JOIN LATERAL (SELECT native_session_authority(a.old_session_id,a.owner_user_id,a.original_daemon_id) AS authority) n JOIN sessions s ON s.session_id=n.authority->>'sessionId' AND s.user_id=a.owner_user_id WHERE NOT a.blocked AND n.authority->>'state'='current' AND s.content_state NOT IN('deleting','deleted') AND NOT session_usage_revoked(a.owner_user_id,a.old_session_id);
 CREATE OR REPLACE FUNCTION usage_source_daemon_provenance() RETURNS TRIGGER LANGUAGE plpgsql AS $provenance$ BEGIN
 IF TG_OP='INSERT' THEN NEW.original_daemon_id:=COALESCE(NEW.original_daemon_id,NEW.daemon_id);NEW.original_daemon_basis:=COALESCE(NEW.original_daemon_basis,'capture');
 ELSIF (NEW.original_daemon_id,NEW.original_daemon_basis) IS DISTINCT FROM(OLD.original_daemon_id,OLD.original_daemon_basis) THEN RAISE EXCEPTION 'immutable usage source daemon';END IF;RETURN NEW;END $provenance$;
 ALTER TABLE usage_source_metadata ADD COLUMN IF NOT EXISTS original_daemon_id TEXT;ALTER TABLE usage_source_metadata ADD COLUMN IF NOT EXISTS original_daemon_basis TEXT;UPDATE usage_source_metadata SET original_daemon_id=daemon_id,original_daemon_basis='observed_baseline' WHERE original_daemon_id IS NULL;DROP TRIGGER IF EXISTS usage_source_daemon_provenance ON usage_source_metadata;CREATE TRIGGER usage_source_daemon_provenance BEFORE INSERT OR UPDATE ON usage_source_metadata FOR EACH ROW EXECUTE FUNCTION usage_source_daemon_provenance();
 ALTER TABLE usage_token_projection ADD COLUMN IF NOT EXISTS original_daemon_id TEXT;ALTER TABLE usage_token_projection ADD COLUMN IF NOT EXISTS original_daemon_basis TEXT;UPDATE usage_token_projection SET original_daemon_id=daemon_id,original_daemon_basis='observed_baseline' WHERE original_daemon_id IS NULL;DROP TRIGGER IF EXISTS usage_source_daemon_provenance ON usage_token_projection;CREATE TRIGGER usage_source_daemon_provenance BEFORE INSERT OR UPDATE ON usage_token_projection FOR EACH ROW EXECUTE FUNCTION usage_source_daemon_provenance();
 ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS original_daemon_id TEXT;ALTER TABLE usage_call_facts ADD COLUMN IF NOT EXISTS original_daemon_basis TEXT;UPDATE usage_call_facts SET original_daemon_id=daemon_id,original_daemon_basis='observed_baseline' WHERE original_daemon_id IS NULL;DROP TRIGGER IF EXISTS usage_source_daemon_provenance ON usage_call_facts;CREATE TRIGGER usage_source_daemon_provenance BEFORE INSERT OR UPDATE ON usage_call_facts FOR EACH ROW EXECUTE FUNCTION usage_source_daemon_provenance();
 ALTER TABLE usage_skill_facts ADD COLUMN IF NOT EXISTS original_daemon_id TEXT;ALTER TABLE usage_skill_facts ADD COLUMN IF NOT EXISTS original_daemon_basis TEXT;UPDATE usage_skill_facts SET original_daemon_id=daemon_id,original_daemon_basis='observed_baseline' WHERE original_daemon_id IS NULL;DROP TRIGGER IF EXISTS usage_source_daemon_provenance ON usage_skill_facts;CREATE TRIGGER usage_source_daemon_provenance BEFORE INSERT OR UPDATE ON usage_skill_facts FOR EACH ROW EXECUTE FUNCTION usage_source_daemon_provenance();
 ALTER TABLE usage_call_event_metadata ADD COLUMN IF NOT EXISTS original_daemon_id TEXT;ALTER TABLE usage_call_event_metadata ADD COLUMN IF NOT EXISTS original_daemon_basis TEXT;UPDATE usage_call_event_metadata SET original_daemon_id=daemon_id,original_daemon_basis='observed_baseline' WHERE original_daemon_id IS NULL;DROP TRIGGER IF EXISTS usage_source_daemon_provenance ON usage_call_event_metadata;CREATE TRIGGER usage_source_daemon_provenance BEFORE INSERT OR UPDATE ON usage_call_event_metadata FOR EACH ROW EXECUTE FUNCTION usage_source_daemon_provenance();
 ${projectTokenSQL(false)}
 CREATE SEQUENCE IF NOT EXISTS usage_change_revision;
 CREATE TABLE IF NOT EXISTS usage_scope_changes(owner_user_id INT REFERENCES users(id) ON DELETE CASCADE,daemon_id TEXT NOT NULL,from_at TIMESTAMPTZ NOT NULL,to_exclusive TIMESTAMPTZ NOT NULL,revision BIGINT NOT NULL DEFAULT nextval('usage_change_revision'));
 CREATE INDEX IF NOT EXISTS usage_scope_changes_scope ON usage_scope_changes(owner_user_id,daemon_id,revision DESC);
 ${hourlyUsageChangeSQL}
 DROP TRIGGER IF EXISTS usage_scope_change ON usage_token_projection;CREATE TRIGGER usage_scope_change AFTER INSERT OR UPDATE OR DELETE ON usage_token_projection FOR EACH ROW EXECUTE FUNCTION usage_record_change();
 DROP TRIGGER IF EXISTS usage_scope_change ON usage_call_facts;CREATE TRIGGER usage_scope_change AFTER INSERT OR UPDATE OR DELETE ON usage_call_facts FOR EACH ROW EXECUTE FUNCTION usage_record_change();
 DROP TRIGGER IF EXISTS usage_scope_change ON usage_skill_facts;CREATE TRIGGER usage_scope_change AFTER INSERT OR UPDATE OR DELETE ON usage_skill_facts FOR EACH ROW EXECUTE FUNCTION usage_record_change();
 DROP TRIGGER IF EXISTS usage_scope_change ON usage_collection_coverage;CREATE TRIGGER usage_scope_change AFTER INSERT OR UPDATE OR DELETE ON usage_collection_coverage FOR EACH ROW EXECUTE FUNCTION usage_record_change();
 CREATE OR REPLACE FUNCTION usage_token_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $usage$ DECLARE owner_id INT; BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL;END IF;
 IF TG_OP='DELETE' THEN owner_id:=OLD.owner_user_id;ELSE owner_id:=NEW.owner_user_id;END IF;
 IF EXISTS(SELECT 1 FROM users WHERE id=owner_id) THEN INSERT INTO usage_owner_revisions VALUES(owner_id,1) ON CONFLICT(owner_user_id) DO UPDATE SET revision=usage_owner_revisions.revision+1;END IF;RETURN NULL;END $usage$;
 DROP TRIGGER IF EXISTS usage_token_revision ON usage_token_projection;
 CREATE TRIGGER usage_token_revision AFTER INSERT OR UPDATE OR DELETE ON usage_token_projection FOR EACH ROW EXECUTE FUNCTION usage_token_revision();
 DROP TRIGGER IF EXISTS usage_coverage_revision ON usage_collection_coverage;
 CREATE TRIGGER usage_coverage_revision AFTER INSERT OR UPDATE OR DELETE ON usage_collection_coverage FOR EACH ROW EXECUTE FUNCTION usage_token_revision();
 CREATE OR REPLACE FUNCTION usage_call_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $usage$ BEGIN
 IF TG_OP='INSERT' OR (NEW.tool_kind,NEW.tool_name,NEW.mcp_server,NEW.occurred_at,NEW.outcome,NEW.has_start,NEW.attribution_revoked) IS DISTINCT FROM (OLD.tool_kind,OLD.tool_name,OLD.mcp_server,OLD.occurred_at,OLD.outcome,OLD.has_start,OLD.attribution_revoked) THEN INSERT INTO usage_owner_revisions VALUES(NEW.owner_user_id,1) ON CONFLICT(owner_user_id) DO UPDATE SET revision=usage_owner_revisions.revision+1;END IF;RETURN NULL;END $usage$;
 DROP TRIGGER IF EXISTS usage_call_revision ON usage_call_facts;
 CREATE TRIGGER usage_call_revision AFTER INSERT OR UPDATE ON usage_call_facts FOR EACH ROW EXECUTE FUNCTION usage_call_revision();
 CREATE OR REPLACE FUNCTION usage_skill_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $usage$ BEGIN INSERT INTO usage_owner_revisions VALUES(NEW.owner_user_id,1) ON CONFLICT(owner_user_id) DO UPDATE SET revision=usage_owner_revisions.revision+1;RETURN NULL;END $usage$;
 DROP TRIGGER IF EXISTS usage_skill_revision ON usage_skill_facts;
 CREATE TRIGGER usage_skill_revision AFTER INSERT OR UPDATE ON usage_skill_facts FOR EACH ROW EXECUTE FUNCTION usage_skill_revision();
 CREATE OR REPLACE FUNCTION usage_token_fact_capture() RETURNS TRIGGER LANGUAGE plpgsql AS $usage$ BEGIN
 PERFORM usage_project_token_fact(NEW);RETURN NEW;END $usage$;
 -- Compatibility for writers predating session-level revocations. Transition
 -- rows collapse repeated updates of the same session into one projection update.
 CREATE OR REPLACE FUNCTION usage_token_attribution_capture() RETURNS TRIGGER LANGUAGE plpgsql AS $usage$ BEGIN
 WITH changed AS MATERIALIZED (
   SELECT DISTINCT n.user_id,n.daemon_id,n.session_id FROM usage_new n JOIN usage_old o USING(fact_key)
    WHERE n.session_attribution_revoked AND NOT o.session_attribution_revoked
 ), unmanaged AS MATERIALIZED (
   SELECT c.*,COALESCE((SELECT a->>'originSessionId' FROM
     (SELECT native_session_authority(c.session_id,c.user_id,c.daemon_id) a) resolved
     WHERE a->>'state'='current'),c.session_id) AS origin
   FROM changed c WHERE NOT session_usage_revoked(c.user_id,c.session_id)
 )
 UPDATE usage_token_projection p SET attribution_revoked=TRUE FROM unmanaged c WHERE
   p.owner_user_id=c.user_id AND p.source_session IN(c.session_id,c.origin) AND NOT p.attribution_revoked;
 RETURN NULL;END $usage$;
 DROP TRIGGER IF EXISTS usage_token_fact_capture ON token_usage_facts;
 CREATE TRIGGER usage_token_fact_capture AFTER INSERT ON token_usage_facts FOR EACH ROW EXECUTE FUNCTION usage_token_fact_capture();
 DROP TRIGGER IF EXISTS usage_token_attribution_capture ON token_usage_facts;
 CREATE TRIGGER usage_token_attribution_capture AFTER UPDATE ON token_usage_facts REFERENCING OLD TABLE AS usage_old NEW TABLE AS usage_new
 FOR EACH STATEMENT EXECUTE FUNCTION usage_token_attribution_capture();
 CREATE INDEX IF NOT EXISTS usage_token_revocation_source ON usage_token_projection(source_session,owner_user_id) WHERE NOT attribution_revoked;
 CREATE INDEX IF NOT EXISTS usage_call_revocation_source ON usage_call_facts(source_session,owner_user_id) WHERE NOT attribution_revoked;
 CREATE INDEX IF NOT EXISTS usage_skill_revocation_source ON usage_skill_facts(source_session,owner_user_id) WHERE NOT attribution_revoked;
 `)
 if(process.env.PERSONAL_USAGE_WRITE==='true')await db.query('UPDATE usage_analytics_state SET write_enabled=TRUE')
}
export async function readUsageAnalyticsSchemaCapabilities(db:Pick<pg.Pool,'query'>){
 const r=await db.query(`
  SELECT to_regclass('public.usage_analytics_state') IS NOT NULL AS ready,
   ${usingRecordStore} AS record_store,
   EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid=to_regclass('public.usage_scope_changes') AND attname='legacy_day'
      AND attnum>0 AND NOT attisdropped) AS history_watermark,
   EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid=to_regclass('public.usage_history_days') AND attname='token_composition_revision'
      AND attnum>0 AND NOT attisdropped) AS history_components,
   EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.usage_history_days')
     AND attname='hourly_payload' AND attnum>0 AND NOT attisdropped)
    AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.usage_scope_changes')
     AND attname='hourly_marker' AND attnum>0 AND NOT attisdropped) AS hourly_history,
   COALESCE(has_table_privilege(current_user,to_regclass('public.usage_revision_bases'),'SELECT'),false)
     AND COALESCE(has_table_privilege(current_user,to_regclass('public.usage_revision_dirty'),'SELECT'),false) AS compact_revision,
   COALESCE(has_table_privilege(current_user,to_regclass('public.usage_hourly_reports'),'SELECT'),false) AS reports
 `)
 if(!r.rows[0]?.ready)throw Error('usage_schema_migrator_required')
 const v=await db.query('SELECT version,write_enabled FROM usage_analytics_state')
 if(v.rows.length!==1||v.rows[0].version!==1)throw Error('usage_schema_unsupported')
 // The database switch activates token-fact triggers independently of the
 // process flag. A missing nextval capability otherwise rolls back ingress.
 if(v.rows[0].write_enabled===true||process.env.PERSONAL_USAGE_WRITE==='true'){
  const capability=await db.query("SELECT COALESCE(has_sequence_privilege(current_user,to_regclass('public.usage_change_revision'),'USAGE'),FALSE) AS ready")
  if(!capability.rows[0]?.ready)throw Error('usage_change_sequence_usage_required')
 }
 return {recordStore:r.rows[0].record_store===true,compactRevision:r.rows[0].compact_revision===true,reports:r.rows[0].reports===true,historyWatermark:r.rows[0].history_watermark===true,historyComponents:r.rows[0].history_components===true,hourlyHistory:r.rows[0].hourly_history===true}
}

export async function assertUsageAnalyticsSchema(db:Pick<pg.Pool,'query'>):Promise<void>{
 await readUsageAnalyticsSchemaCapabilities(db)
 if(process.env.PERSONAL_USAGE_WRITE==='true')await assertUsageCallWriterSchema(db)
}

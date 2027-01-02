-- Run with the Relay public-schema migrator using psql autocommit.
-- A mismatched or invalid existing index requires operator inspection.
\set ON_ERROR_STOP on
SET lock_timeout='2s';
SET statement_timeout='30min';
SET max_parallel_maintenance_workers=0;
CREATE TEMP TABLE team_approval_expected_indexes(name text,relation text,definition text);
INSERT INTO team_approval_expected_indexes VALUES
  ('idx_team_auto_approval_open','attention_items',$definition$btree (source_event_id) WHERE (((state)::text = 'open'::text) AND ((provider)::text = 'claude-code'::text) AND ((kind)::text = 'approval'::text) AND (source_event_id IS NOT NULL))$definition$),
  ('idx_team_auto_approval_reserved','team_call_approval_attempts',$definition$btree (call_id, policy_revision) WHERE (state = 'reserved'::text)$definition$),
  ('idx_team_interaction_call_notices','collaboration_events',$definition$btree (call_id, native_source_event_id) WHERE (((kind)::text = 'status'::text) AND (content = 'waiting_owner'::text))$definition$),
  ('idx_team_interaction_item_request','attention_items',$definition$btree (session_id, request_id) WHERE ((kind)::text = 'approval'::text)$definition$),
  ('idx_team_interaction_live_calls','collaboration_calls',$definition$btree (team_session_id, offer_id) WHERE (((state)::text = ANY ((ARRAY['accepted'::character varying, 'dispatched'::character varying])::text[])) AND (finished_at IS NULL))$definition$),
  ('idx_team_interaction_native_calls','collaboration_calls',$definition$btree (native_session_id, team_session_id) WHERE (native_session_id IS NOT NULL)$definition$),
  ('idx_team_interaction_request_hash','events',$definition$btree (session_id, event_type, md5((payload ->> 'request_id'::text)), id) WHERE ((event_type)::text = ANY ((ARRAY['approval_request'::character varying, 'approval_resolved'::character varying])::text[]))$definition$),
  ('idx_team_interaction_question_hash','events',$definition$btree (session_id, md5((payload ->> 'request_id'::text)), id) WHERE ((event_type)::text = 'question_resolved'::text)$definition$),
  ('idx_team_unconfirmed_native','attention_items',$definition$btree (item_id) WHERE (((context ->> 'team_native_request'::text) = 'true'::text) AND ((state)::text = 'resolved'::text) AND ((provider)::text = 'claude-code'::text) AND ((kind)::text = 'approval'::text) AND ((resolution ->> 'source'::text) = 'daemon'::text) AND ((resolution ->> 'reason'::text) = 'claude_result_unconfirmed'::text))$definition$),
  ('idx_team_private_interaction_pages','team_private_interaction_links',$definition$btree (team_session_id, owner_user_id, created_at DESC, attention_item_id DESC)$definition$);

SELECT format('CREATE INDEX CONCURRENTLY IF NOT EXISTS %I ON public.%I USING %s',name,relation,CASE name
    WHEN 'idx_team_interaction_live_calls' THEN $build$btree (team_session_id,offer_id) WHERE state IN ('accepted','dispatched') AND finished_at IS NULL$build$
    WHEN 'idx_team_interaction_request_hash' THEN $build$btree (session_id,event_type,md5(payload->>'request_id'),id) WHERE event_type IN ('approval_request','approval_resolved')$build$
    ELSE definition END)
  FROM team_approval_expected_indexes WHERE to_regclass('public.'||relation) IS NOT NULL ORDER BY name
\gexec

DO $verify$ DECLARE mismatch text; BEGIN
  SELECT s.name INTO mismatch FROM team_approval_expected_indexes s
    WHERE to_regclass('public.'||s.relation) IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.'||s.name) AND i.indrelid=to_regclass('public.'||s.relation) AND i.indisready AND i.indisvalid AND i.indislive
    AND NOT i.indisunique AND split_part(pg_get_indexdef(i.indexrelid),' USING ',2) IN (
      s.definition,
      -- PG13 logical restore casts each varchar literal to text instead of the array.
      -- Match only the two complete restored definitions, including their predicates.
      CASE s.name
        WHEN 'idx_team_interaction_live_calls' THEN $restored$btree (team_session_id, offer_id) WHERE (((state)::text = ANY (ARRAY[('accepted'::character varying)::text, ('dispatched'::character varying)::text])) AND (finished_at IS NULL))$restored$
        WHEN 'idx_team_interaction_request_hash' THEN $restored$btree (session_id, event_type, md5((payload ->> 'request_id'::text)), id) WHERE ((event_type)::text = ANY (ARRAY[('approval_request'::character varying)::text, ('approval_resolved'::character varying)::text]))$restored$
        ELSE s.definition
      END
    ))
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Incompatible or unfinished approval index: %',mismatch
    USING HINT='Inspect pg_index, pg_get_indexdef and pg_stat_progress_create_index before repairing an invalid or mismatched index.'; END IF;
END $verify$;
DROP TABLE pg_temp.team_approval_expected_indexes;
RESET statement_timeout;
RESET lock_timeout;
RESET max_parallel_maintenance_workers;

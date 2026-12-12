-- Run with psql autocommit as the Relay migrator, before schema migration.
\set ON_ERROR_STOP on
SET lock_timeout='2s';
SET statement_timeout='30min';
SET max_parallel_maintenance_workers=0;
SELECT to_regclass('public.collaboration_events') IS NOT NULL AS have_events \gset
\if :have_events
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_team_event_request
  ON public.collaboration_events(team_session_id,request_id) WHERE call_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_team_event_call_seq
  ON public.collaboration_events(team_session_id,call_id,event_seq DESC) WHERE call_id IS NOT NULL;
DO $chat$ DECLARE mismatch text; BEGIN
  SELECT spec.name INTO mismatch FROM (VALUES
    ('idx_team_event_request','btree (team_session_id, request_id) WHERE (call_id IS NOT NULL)'),
    ('idx_team_event_call_seq','btree (team_session_id, call_id, event_seq DESC) WHERE (call_id IS NOT NULL)')
  ) AS spec(name,definition)
  WHERE NOT EXISTS (SELECT 1 FROM pg_index i
    WHERE i.indexrelid=to_regclass('public.'||spec.name) AND i.indrelid='public.collaboration_events'::regclass
      AND i.indisready AND i.indisvalid AND i.indislive AND NOT i.indisunique
      AND split_part(pg_get_indexdef(i.indexrelid),' USING ',2)=spec.definition)
  LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Incompatible or unfinished team chat index: %',mismatch; END IF;
END $chat$;
\endif
RESET statement_timeout;
RESET lock_timeout;
RESET max_parallel_maintenance_workers;

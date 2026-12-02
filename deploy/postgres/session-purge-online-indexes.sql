-- Run using psql autocommit before the Relay schema migration on an existing database.
\set ON_ERROR_STOP on
SET lock_timeout = '2s';
SET max_parallel_maintenance_workers = 0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lifecycle_deletions_unsettled
  ON public.session_lifecycle_deletions(session_id)
  WHERE objects_completed_at IS NULL OR extensions_completed_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_purge_inbox_session
  ON public.event_inbox(session_id,inbox_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_purge_outbox_session
  ON public.realtime_outbox(session_id,outbox_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS token_usage_pending_revocation
  ON public.token_usage_facts(session_id,user_id) WHERE NOT session_attribution_revoked;
CREATE INDEX CONCURRENTLY IF NOT EXISTS usage_token_revocation_source
  ON public.usage_token_projection(source_session,owner_user_id) WHERE NOT attribution_revoked;
CREATE INDEX CONCURRENTLY IF NOT EXISTS usage_call_revocation_source
  ON public.usage_call_facts(source_session,owner_user_id) WHERE NOT attribution_revoked;
CREATE INDEX CONCURRENTLY IF NOT EXISTS usage_skill_revocation_source
  ON public.usage_skill_facts(source_session,owner_user_id) WHERE NOT attribution_revoked;

-- IF NOT EXISTS accepts a matching name even after an interrupted concurrent build.
DO $verify$
DECLARE invalid_name text;
BEGIN
  SELECT expected.name INTO invalid_name FROM (VALUES
    ('idx_lifecycle_deletions_unsettled'),('idx_purge_inbox_session'),('idx_purge_outbox_session'),
    ('token_usage_pending_revocation'),('usage_token_revocation_source'),
    ('usage_call_revocation_source'),('usage_skill_revocation_source')
  ) AS expected(name)
  WHERE NOT EXISTS(SELECT 1 FROM pg_index i WHERE i.indexrelid=to_regclass('public.' || expected.name)
    AND i.indisready AND i.indisvalid) LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'incomplete concurrent purge index: %',invalid_name; END IF;
END $verify$;

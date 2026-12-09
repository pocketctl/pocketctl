-- Apply on the existing Relay database with the public-schema migrator via
-- psql autocommit before upgrading a populated usage_call_event_metadata.
\set ON_ERROR_STOP on
SET lock_timeout='2s';
SET max_parallel_maintenance_workers=0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS usage_call_event_children_lookup
  ON public.usage_call_event_metadata USING hash
  ((ARRAY[owner_user_id::text,daemon_id,runtime,source_session,invocation_id,previous_identity]))
  WHERE previous_identity IS NOT NULL;

-- A matching name can belong to an interrupted build or a different definition.
DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am am ON am.oid=idx.relam
    WHERE i.indexrelid=to_regclass('public.usage_call_event_children_lookup')
      AND i.indrelid=to_regclass('public.usage_call_event_metadata') AND am.amname='hash'
      AND i.indisvalid AND i.indisready AND i.indislive AND i.indnkeyatts=1
      AND pg_get_expr(i.indexprs,i.indrelid)='ARRAY[(owner_user_id)::text, daemon_id, runtime, source_session, invocation_id, previous_identity]'
      AND pg_get_expr(i.indpred,i.indrelid)='(previous_identity IS NOT NULL)'
  ) THEN
    RAISE EXCEPTION 'usage_call_children_index_not_ready'
      USING HINT='Inspect pg_index and pg_stat_progress_create_index. For a finished invalid build of the expected index, DROP INDEX CONCURRENTLY public.usage_call_event_children_lookup and rerun this file.';
  END IF;
END $verify$;

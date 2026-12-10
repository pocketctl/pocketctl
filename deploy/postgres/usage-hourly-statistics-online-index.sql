-- Run with the Relay migrator in psql autocommit mode before upgrading an existing database.
\set ON_ERROR_STOP on
SET lock_timeout='2s';
SET max_parallel_maintenance_workers=0;
ALTER TABLE public.usage_scope_changes ADD COLUMN IF NOT EXISTS hourly_marker boolean NOT NULL DEFAULT false;
ALTER TABLE public.usage_scope_changes ADD COLUMN IF NOT EXISTS legacy_day boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS usage_scope_change_hour
  ON public.usage_scope_changes(owner_user_id,daemon_id,from_at,to_exclusive,legacy_day) WHERE hourly_marker;
DO $verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index i
    WHERE i.indexrelid=to_regclass('public.usage_scope_change_hour')
      AND i.indrelid='public.usage_scope_changes'::regclass AND i.indisunique
      AND i.indisvalid AND i.indisready AND i.indislive AND i.indnatts=5
      AND ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true) FROM generate_series(1,5) k)=ARRAY['owner_user_id','daemon_id','from_at','to_exclusive','legacy_day']
      AND pg_get_expr(i.indpred,i.indrelid)='hourly_marker') THEN
    RAISE EXCEPTION 'usage_scope_hour_index_not_ready';
  END IF;
END $verify$;

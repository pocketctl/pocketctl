-- Run with psql autocommit on an existing Relay database before the Team migration.
\set ON_ERROR_STOP on
SET lock_timeout = '2s';
SET max_parallel_maintenance_workers = 0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_team_agent_offers_daemon
  ON public.team_agent_offers(daemon_id);

-- PostgreSQL keeps the index name even when a concurrent build is interrupted.
DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am a ON a.oid = c.relam
    WHERE i.indexrelid = to_regclass('public.idx_team_agent_offers_daemon')
      AND i.indrelid = 'public.team_agent_offers'::regclass
      AND i.indisvalid AND i.indisready AND i.indpred IS NULL
      AND a.amname = 'btree' AND i.indnkeyatts = 1
      AND pg_get_indexdef(i.indexrelid, 1, true) = 'daemon_id'
  ) THEN RAISE EXCEPTION 'invalid or incompatible idx_team_agent_offers_daemon'; END IF;
END $verify$;

// The original ledger remains readable during a rolling upgrade. Its existing
// point and legacy-day entries retain their exact ranges and revisions.
export const hourlyUsageChangeSQL = `
  ALTER TABLE public.usage_scope_changes ADD COLUMN IF NOT EXISTS hourly_marker boolean NOT NULL DEFAULT false;
  ALTER TABLE public.usage_scope_changes ADD COLUMN IF NOT EXISTS legacy_day boolean NOT NULL DEFAULT false;
  CREATE UNIQUE INDEX IF NOT EXISTS usage_scope_change_hour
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

  CREATE SCHEMA IF NOT EXISTS usage_history_private;
  REVOKE ALL ON SCHEMA usage_history_private FROM PUBLIC;
  CREATE UNLOGGED TABLE IF NOT EXISTS usage_history_private.pending_hours (
    xid bigint NOT NULL, owner_user_id integer NOT NULL, daemon_id text NOT NULL,
    from_at timestamptz NOT NULL, to_exclusive timestamptz NOT NULL,
    legacy_day boolean NOT NULL DEFAULT false,
    PRIMARY KEY (xid,owner_user_id,daemon_id,from_at,to_exclusive,legacy_day)
  );
  REVOKE ALL ON TABLE usage_history_private.pending_hours FROM PUBLIC;

  CREATE OR REPLACE FUNCTION public.usage_record_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $change$
  BEGIN
    IF TG_RELID NOT IN ('public.usage_token_projection'::regclass,'public.usage_call_facts'::regclass,
        'public.usage_skill_facts'::regclass,'public.usage_collection_coverage'::regclass) THEN
      RAISE EXCEPTION 'unexpected usage scope source';
    END IF;
    IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
    INSERT INTO usage_history_private.pending_hours(xid,owner_user_id,daemon_id,from_at,to_exclusive)
    SELECT DISTINCT txid_current(),u.id,source.value->>'daemon_id',
      date_trunc('hour',span.start_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
      (date_trunc('hour',(coalesce((source.value->>'to_exclusive')::timestamptz,
        span.start_at+interval '1 microsecond')-interval '1 microsecond') AT TIME ZONE 'UTC')
        +interval '1 hour') AT TIME ZONE 'UTC'
    FROM (VALUES (to_jsonb(OLD)),(to_jsonb(NEW))) AS source(value)
    JOIN public.users u ON u.id=(source.value->>'owner_user_id')::integer
    CROSS JOIN LATERAL (SELECT coalesce((source.value->>'occurred_at')::timestamptz,
      (source.value->>'from_at')::timestamptz) AS start_at) span
    ON CONFLICT DO NOTHING;
    RETURN NULL;
  END $change$;
  REVOKE ALL ON FUNCTION public.usage_record_change() FROM PUBLIC;

  -- Charge expiry to the first new marker, even on hosts without a history
  -- worker. The same partial index bounds the lookup to this owner and host.
  -- Retired hosts retain their last markers until activity or account deletion.
  CREATE OR REPLACE FUNCTION usage_history_private.prune_hours() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $prune$
  DECLARE cutoff timestamptz := (date_trunc('day',now() AT TIME ZONE 'UTC') - interval '366 days') AT TIME ZONE 'UTC';
  BEGIN
    IF TG_RELID<>'public.usage_scope_changes'::regclass THEN RAISE EXCEPTION 'unexpected usage scope target'; END IF;
    WITH expired AS (
      SELECT ctid FROM public.usage_scope_changes WHERE hourly_marker
        AND owner_user_id=NEW.owner_user_id AND daemon_id=NEW.daemon_id AND from_at<cutoff AND to_exclusive<cutoff
      ORDER BY from_at,to_exclusive,legacy_day LIMIT 8 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.usage_scope_changes c USING expired WHERE c.ctid=expired.ctid;
    RETURN NULL;
  END $prune$;
  REVOKE ALL ON FUNCTION usage_history_private.prune_hours() FROM PUBLIC;
  DROP TRIGGER IF EXISTS prune_usage_hours ON public.usage_scope_changes;
  CREATE TRIGGER prune_usage_hours AFTER INSERT ON public.usage_scope_changes
    FOR EACH ROW WHEN (NEW.hourly_marker) EXECUTE FUNCTION usage_history_private.prune_hours();

  -- Defer contended global keys until all business writes have completed.
  -- A transaction crossing the hour boundary invalidates a published report
  -- atomically at commit, even when another writer allocated a revision first.
  CREATE OR REPLACE FUNCTION usage_history_private.flush_hours() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $flush$
  BEGIN
    IF TG_RELID<>'usage_history_private.pending_hours'::regclass OR NEW.xid<>txid_current() THEN
      RAISE EXCEPTION 'unexpected usage scope transaction';
    END IF;
    -- Either deferred trigger can fire first. Take day locks before marker
    -- locks in both cases, including transactions that mix legacy and live facts.
    IF to_regprocedure('usage_history_private.apply_pending_days()') IS NOT NULL THEN
      PERFORM usage_history_private.apply_pending_days();
    END IF;
    WITH pending AS (
      DELETE FROM usage_history_private.pending_hours WHERE xid=NEW.xid
      RETURNING owner_user_id,daemon_id,from_at,to_exclusive,legacy_day
    )
    INSERT INTO public.usage_scope_changes AS stored(owner_user_id,daemon_id,from_at,to_exclusive,legacy_day,hourly_marker)
    SELECT p.owner_user_id,p.daemon_id,p.from_at,p.to_exclusive,p.legacy_day,true
    FROM pending p JOIN public.users u ON u.id=p.owner_user_id
    ORDER BY p.owner_user_id,p.daemon_id,p.from_at,p.to_exclusive,p.legacy_day
    ON CONFLICT (owner_user_id,daemon_id,from_at,to_exclusive,legacy_day) WHERE hourly_marker
    DO UPDATE SET revision=greatest(stored.revision+1,EXCLUDED.revision);
    RETURN NULL;
  END $flush$;
  REVOKE ALL ON FUNCTION usage_history_private.flush_hours() FROM PUBLIC;
  DROP TRIGGER IF EXISTS flush_usage_hours ON usage_history_private.pending_hours;
  CREATE CONSTRAINT TRIGGER flush_usage_hours AFTER INSERT ON usage_history_private.pending_hours
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION usage_history_private.flush_hours();
`

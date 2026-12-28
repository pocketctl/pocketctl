-- PostgreSQL 13+. Read-only sampling. No session identifiers or payloads in output.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '200ms';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL jit = off;

SELECT now() AS measured_at,stats_reset FROM pg_stat_database WHERE datname=current_database();
SELECT s.relname,pg_total_relation_size(c.oid) AS total_bytes,
       pg_relation_size(c.oid) AS heap_bytes,pg_total_relation_size(c.reltoastrelid) AS toast_bytes,
       pg_indexes_size(c.oid) AS index_bytes,s.n_live_tup,s.n_dead_tup,s.last_autovacuum
FROM pg_stat_user_tables s JOIN pg_class c ON c.oid=s.relid
WHERE s.schemaname='public' AND s.relname IN ('events','extension_feed') ORDER BY 1;
SELECT s.relname,s.indexrelname,pg_relation_size(s.indexrelid) AS bytes,s.idx_scan,
       i.indisunique,i.indisvalid,i.indisprimary
FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid=s.indexrelid
WHERE s.schemaname='public' AND s.relname IN ('events','extension_feed')
ORDER BY 3 DESC;

-- All values below are for sampled pages only. Complete-value repetition is
-- diagnostic, never evidence that provenance columns can be removed.
WITH sample AS MATERIALIZED (
  SELECT body_storage,pg_column_size(payload) AS body_bytes,body_header,source_classification
  FROM public.events TABLESAMPLE SYSTEM(0.35) REPEATABLE(75212)
)
SELECT body_storage,count(*) AS sampled_rows,coalesce(sum(body_bytes),0) AS body_bytes,
       sum(pg_column_size(body_header)) AS header_bytes,
       sum(pg_column_size(source_classification)) AS classification_bytes,
       count(source_classification) AS classifications,count(DISTINCT source_classification) AS distinct_classifications
FROM sample GROUP BY 1;

-- Model the conservative pilot condition without acquiring the publisher clock.
WITH candidates AS MATERIALIZED (
  SELECT owner_user_id,topic,pg_column_size(payload) AS bytes
  FROM public.extension_feed TABLESAMPLE SYSTEM(1) REPEATABLE(75212)
  WHERE source_kind='canonical_event' AND topic IN ('session.event.v1','session.lifecycle.v1','turn.lifecycle.v1')
)
SELECT topic,count(*) AS sampled_rows,sum(bytes) AS payload_bytes,
       sum(bytes) FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM public.extension_installations i
         WHERE i.owner_user_id=c.owner_user_id OR (i.owner_user_id IS NULL
           AND i.status IN ('pending','active','paused')
           AND i.subscriptions && ARRAY['session.event.v1','session.lifecycle.v1','turn.lifecycle.v1',
             'session.deleted.v1','session.access.revoked.v1']::text[])
       )) AS uninstalled_bytes
FROM candidates c GROUP BY 1;
ROLLBACK;

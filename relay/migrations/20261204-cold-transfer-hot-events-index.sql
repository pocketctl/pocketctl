-- Prebuild outside a transaction before running the ordinary schema migration.
-- If an interrupted build left an invalid index, drop it concurrently and retry.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_hot_session_page
  ON public.events(session_id ASC,id DESC) INCLUDE(user_id,owner_retired) WHERE body_storage='hot';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index
    WHERE indexrelid='public.idx_events_hot_session_page'::regclass
      AND indrelid='public.events'::regclass AND indisready AND indisvalid) THEN
    RAISE EXCEPTION 'idx_events_hot_session_page is not ready for cold publication';
  END IF;
END $$;

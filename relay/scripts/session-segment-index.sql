-- Run outside a transaction as the table owner. Keep the exact turn comparison
-- in the reader: hashtext narrows the index lookup but can collide.
SET lock_timeout='3s';
SET statement_timeout='15min';
SET max_parallel_maintenance_workers=0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_segment_turn
  ON public.events (session_id, (hashtext(body_header->>'turn_id')))
  WHERE body_header->>'turn_id' IS NOT NULL;

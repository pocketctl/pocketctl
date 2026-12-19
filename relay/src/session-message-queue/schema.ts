import type pg from 'pg'
import { QUEUE_EVENT_FILTER } from './events.js'

const queueEventIndex = `IF NOT EXISTS idx_events_message_queue
  ON public.events(session_id,id) WHERE ${QUEUE_EVENT_FILTER}`

// Existing histories are large. Only the explicit migrator builds this index
// on a populated table, outside initDB's transaction and without blocking writes.
export async function migrateQueueEventIndex(pool: pg.Pool): Promise<void> {
  await pool.query(`CREATE INDEX CONCURRENTLY ${queueEventIndex}`)
  const { rows } = await pool.query(`SELECT 1 FROM pg_index
    WHERE indexrelid='public.idx_events_message_queue'::regclass
      AND indrelid='public.events'::regclass AND indisready AND indisvalid AND indislive`)
  if (!rows.length) throw Error('queue_event_index_not_ready')
}

export async function initMessageQueueSchema(pool: pg.Pool): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS session_message_queues (
    session_id VARCHAR(64) PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE ON UPDATE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS message_queue_owner ON session_message_queues(user_id);
  DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM public.events LIMIT 1) THEN
      CREATE INDEX ${queueEventIndex};
    END IF;
  END $$;`)
}

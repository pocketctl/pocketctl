import type pg from 'pg'

// No message body or client authority in these tables. A return ref is a lookup key only.
export async function initContinuity(pool:Pick<pg.Pool,'query'>){
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_read_positions(
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      session_row INT REFERENCES sessions(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64), read_id BIGINT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(user_id,session_row)
    );
    CREATE TABLE IF NOT EXISTS session_view_checkpoints(
      ref UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_row INT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,daemon_id VARCHAR(64),
      visit TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'opening',version BIGINT NOT NULL DEFAULT 0,
      synced BIGINT, start_id BIGINT, frozen BIGINT NOT NULL, offered BIGINT NOT NULL,
      basis TEXT NOT NULL, left_at TIMESTAMPTZ, returned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      touched TIMESTAMPTZ NOT NULL DEFAULT now(), last_interaction TIMESTAMPTZ, interaction_id BIGINT,
      UNIQUE(user_id, session_row, visit)
    );
    ALTER TABLE session_view_checkpoints ADD COLUMN IF NOT EXISTS displayed BIGINT;
    ALTER TABLE session_view_checkpoints ADD COLUMN IF NOT EXISTS read_scan JSONB;
    ALTER TABLE session_view_checkpoints ADD COLUMN IF NOT EXISTS read_seen JSONB;
    ALTER TABLE session_view_checkpoints ADD COLUMN IF NOT EXISTS last_offer_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS session_views_latest ON session_view_checkpoints(user_id, session_row,touched DESC);
    ALTER TABLE session_watch_terminals ADD COLUMN IF NOT EXISTS return_ref UUID;
    ALTER TABLE session_watch_terminals ADD COLUMN IF NOT EXISTS recipient INT;
    ALTER TABLE session_watch_terminals ADD COLUMN IF NOT EXISTS result_event BIGINT;
    CREATE UNIQUE INDEX IF NOT EXISTS session_result_ref ON session_watch_terminals(return_ref) WHERE return_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS session_results_page ON session_watch_terminals(recipient,created_at DESC,return_ref DESC) WHERE recipient IS NOT NULL;
    CREATE OR REPLACE FUNCTION clear_session_continuity() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.daemon_id IS DISTINCT FROM OLD.daemon_id
        OR NEW.source IS DISTINCT FROM OLD.source OR NEW.content_state IN ('deleted','deleting') THEN
        DELETE FROM session_read_positions WHERE session_row=OLD.id;
        DELETE FROM session_view_checkpoints WHERE session_row=OLD.id;
        UPDATE session_watch_terminals SET return_ref=NULL,recipient=NULL,result_event=NULL,device_ids=NULL WHERE session_row=OLD.id;
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS clear_session_continuity_trigger ON sessions;
    CREATE TRIGGER clear_session_continuity_trigger AFTER UPDATE OF daemon_id,user_id,source,content_state ON sessions
      FOR EACH ROW EXECUTE FUNCTION clear_session_continuity();
  `)
}

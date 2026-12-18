import type pg from 'pg'

export async function initSessionWatchSchema(db: Pick<pg.Pool, 'query'>): Promise<void> {
  await db.query(`
    CREATE INDEX IF NOT EXISTS devices_token_owner ON devices(device_token,last_seen_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS watch_team_session ON collaboration_session_agent_bindings(native_session_id)
      WHERE state='active' AND native_session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_watch_installations (
      installation_id UUID PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER UNIQUE REFERENCES devices(id) ON DELETE SET NULL,
      completion_enabled BOOLEAN NOT NULL,
      failure_enabled BOOLEAN NOT NULL,
      host_enabled BOOLEAN NOT NULL,
      live_enabled BOOLEAN NOT NULL,
      start_token TEXT UNIQUE,
      activity_token TEXT UNIQUE,
      registration_digest BYTEA,
      dismissed BOOLEAN NOT NULL DEFAULT FALSE,
      last_state JSONB,
      ended_phase TEXT NOT NULL DEFAULT 'completed',
      dirty BOOLEAN NOT NULL DEFAULT FALSE,
      next_send_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK(live_enabled=(registration_digest IS NOT NULL)),
      CHECK(live_enabled OR (start_token IS NULL AND activity_token IS NULL))
    );
    ALTER TABLE session_watch_installations ADD COLUMN IF NOT EXISTS installation_digest BYTEA;
    CREATE INDEX IF NOT EXISTS watch_installations_user ON session_watch_installations(user_id);
    CREATE INDEX IF NOT EXISTS watch_installations_pending ON session_watch_installations(next_send_at)
      WHERE dirty AND live_enabled;

    -- A stable numeric session row follows native renames. Null watch_id keeps
    -- only the current turn of an unwatched session for a mid-turn opt-in.
    CREATE TABLE IF NOT EXISTS session_watch_state (
      session_row INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      watch_id UUID,
      watched_at TIMESTAMPTZ,
      turn_hash BYTEA,
      phase TEXT,
      started_at TIMESTAMPTZ,
      ended_phase TEXT NOT NULL DEFAULT 'completed',
      last_event_id BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS watch_state_user ON session_watch_state(user_id);
    CREATE INDEX IF NOT EXISTS watch_state_subscribed ON session_watch_state(user_id) WHERE watch_id IS NOT NULL;

    -- Only a digest survives delivery. It guards against the same terminal
    -- appearing under a different event_id or a new subscription generation.
    CREATE TABLE IF NOT EXISTS session_watch_terminals (
      session_row INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_hash BYTEA NOT NULL,
      watch_id UUID,
      device_ids INTEGER[],
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(session_row,turn_hash)
    );
    ALTER TABLE session_watch_terminals ADD COLUMN IF NOT EXISTS failure BOOLEAN NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS watch_terminals_pending ON session_watch_terminals(created_at)
      WHERE device_ids IS NOT NULL;

    CREATE OR REPLACE FUNCTION mark_session_watch_changed() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='DELETE' THEN
        IF OLD.watch_id IS NOT NULL THEN
          UPDATE session_watch_installations SET dirty=true,ended_phase='completed'
            WHERE user_id=OLD.user_id AND live_enabled;
        END IF;
      ELSIF NEW.watch_id IS NOT NULL OR (TG_OP='UPDATE' AND OLD.watch_id IS NOT NULL) THEN
        IF TG_OP='INSERT' OR (OLD.watch_id,OLD.phase,OLD.started_at,OLD.turn_hash)
            IS DISTINCT FROM (NEW.watch_id,NEW.phase,NEW.started_at,NEW.turn_hash) THEN
          UPDATE session_watch_installations SET dirty=true,ended_phase=NEW.ended_phase
            WHERE user_id=NEW.user_id AND live_enabled;
        END IF;
      END IF;
      -- A task may finish and another start before the delivery loop polls.
      -- Reset a swipe as soon as the last watched task exits.
      IF TG_OP <> 'INSERT' AND OLD.watch_id IS NOT NULL AND OLD.phase IS NOT NULL
          AND (TG_OP='DELETE' OR NEW.watch_id IS NULL OR NEW.phase IS NULL) THEN
        UPDATE session_watch_installations SET dismissed=false,last_state=NULL
          WHERE user_id=OLD.user_id AND dismissed AND NOT EXISTS (
            SELECT FROM session_watch_state WHERE user_id=OLD.user_id AND watch_id IS NOT NULL AND phase IS NOT NULL
          );
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS session_watch_changed ON session_watch_state;
    CREATE TRIGGER session_watch_changed AFTER INSERT OR UPDATE OR DELETE ON session_watch_state
      FOR EACH ROW EXECUTE FUNCTION mark_session_watch_changed();

    -- Invalidations also happen outside the HTTP server, e.g. during lifecycle
    -- deletion. Drop the subscription in the writer's own transaction.
    CREATE OR REPLACE FUNCTION revoke_session_watch() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME='sessions' THEN
        IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.archived_at IS NOT NULL
          OR NEW.sync_stopped_at IS NOT NULL OR NEW.content_state IN ('deleting','deleted')
          OR NEW.is_subagent IS TRUE THEN
          DELETE FROM session_watch_state WHERE session_row=OLD.id;
        ELSIF NEW.session_id IS DISTINCT FROM OLD.session_id THEN
          UPDATE session_watch_installations SET dirty=true WHERE user_id=NEW.user_id AND live_enabled;
        ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('completed','exited','killed','error','idle','disconnected') THEN
          -- Heartbeat cleanup and registration reconciliation can close a
          -- session directly without a terminal event. Never infer success.
          UPDATE session_watch_state SET phase=NULL,started_at=NULL WHERE session_row=NEW.id AND phase IS NOT NULL;
        END IF;
      ELSIF TG_TABLE_NAME='session_sync_admissions' THEN
        DELETE FROM session_watch_state w USING sessions s WHERE s.id=w.session_row
          AND s.session_id=NEW.session_id AND w.user_id=NEW.user_id;
      ELSE
        DELETE FROM session_watch_state w USING sessions s WHERE s.id=w.session_row
          AND s.session_id=NEW.native_session_id;
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS session_watch_revoke ON sessions;
    CREATE TRIGGER session_watch_revoke AFTER UPDATE OF user_id,session_id,archived_at,sync_stopped_at,content_state,is_subagent,status ON sessions
      FOR EACH ROW EXECUTE FUNCTION revoke_session_watch();
    DROP TRIGGER IF EXISTS session_watch_sync_revoke ON session_sync_admissions;
    CREATE TRIGGER session_watch_sync_revoke AFTER INSERT OR UPDATE OF state ON session_sync_admissions
      FOR EACH ROW WHEN (NEW.state IN ('denied','stopped')) EXECUTE FUNCTION revoke_session_watch();
    DROP TRIGGER IF EXISTS session_watch_team_revoke ON collaboration_session_agent_bindings;
    CREATE TRIGGER session_watch_team_revoke AFTER INSERT OR UPDATE OF state,native_session_id ON collaboration_session_agent_bindings
      FOR EACH ROW WHEN (NEW.state='active' AND NEW.native_session_id IS NOT NULL) EXECUTE FUNCTION revoke_session_watch();
  `)
}

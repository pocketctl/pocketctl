import type pg from 'pg'

export async function initSessionFileSchema(db: Pick<pg.Pool, 'query'>) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS session_file_revocations (
      owner_id int NOT NULL, session_id varchar(64) NOT NULL, revoked_at timestamptz NOT NULL,
      PRIMARY KEY(owner_id,session_id),
      FOREIGN KEY(owner_id,session_id) REFERENCES sessions(user_id,session_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS session_files (
      owner_id int NOT NULL, session_id varchar(64) NOT NULL, file_id char(64) NOT NULL,
      daemon_id varchar(64) NOT NULL, generation bigint NOT NULL, turn_id varchar(256) NOT NULL,
      name varchar(255) NOT NULL, format varchar(16) NOT NULL, path_hashes text[] NOT NULL,
      state text NOT NULL CHECK(state IN ('uploading','ready','failed','removed')), reason varchar(32),
      attempt_hash text, object_key uuid, content_hash text, stored_hash text,
      bytes int NOT NULL DEFAULT 0, committed_at timestamptz, revision bigint NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(owner_id,session_id,file_id),
      FOREIGN KEY(owner_id,session_id) REFERENCES sessions(user_id,session_id) ON DELETE CASCADE,
      CHECK ((bytes>0)=(object_key IS NOT NULL)), CHECK(state<>'ready' OR object_key IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS session_file_user_fifo ON session_files(owner_id,committed_at,file_id) WHERE object_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS session_file_session_fifo ON session_files(owner_id,session_id,committed_at,file_id) WHERE object_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_file_uploads (
      upload_id uuid PRIMARY KEY, owner_id int NOT NULL, session_id varchar(64) NOT NULL, file_id char(64) NOT NULL,
      daemon_id varchar(64) NOT NULL, generation bigint NOT NULL, sha256 text NOT NULL, size int NOT NULL,
      state text NOT NULL CHECK(state IN ('uploading','receiving','staged','committed')),
      stored_hash text, stored_bytes int, object_key uuid, expires_at timestamptz NOT NULL DEFAULT now()+interval '15 min',
      FOREIGN KEY(owner_id,session_id,file_id) REFERENCES session_files ON DELETE CASCADE,
      UNIQUE(owner_id,session_id,file_id,generation)
    );
    CREATE INDEX IF NOT EXISTS session_file_uploads_expiring ON session_file_uploads(expires_at);
    CREATE TABLE IF NOT EXISTS session_file_daily (
      owner_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, day date NOT NULL,
      bytes bigint NOT NULL DEFAULT 0, PRIMARY KEY(owner_id,day)
    );
    CREATE TABLE IF NOT EXISTS session_file_usage (
      owner_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope text NOT NULL,
      bytes bigint NOT NULL DEFAULT 0, count int NOT NULL DEFAULT 0, PRIMARY KEY(owner_id,scope)
    );
    CREATE TABLE IF NOT EXISTS session_file_deletions (
      object_key uuid PRIMARY KEY, attempts int NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE session_file_deletions ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
    CREATE INDEX IF NOT EXISTS session_file_deletions_due ON session_file_deletions(next_at);
    CREATE OR REPLACE FUNCTION session_file_drop_object() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.object_key IS NOT NULL AND (TG_OP='DELETE' OR NEW.object_key IS DISTINCT FROM OLD.object_key) THEN
        INSERT INTO session_file_deletions(object_key) VALUES(OLD.object_key)
        ON CONFLICT(object_key) DO UPDATE SET revision=session_file_deletions.revision+1,next_at=now();
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS file_object_removed ON session_files;
    CREATE TRIGGER file_object_removed AFTER DELETE OR UPDATE OF object_key ON session_files
      FOR EACH ROW EXECUTE FUNCTION session_file_drop_object();
    DROP TRIGGER IF EXISTS staged_object_removed ON session_file_uploads;
    CREATE TRIGGER staged_object_removed AFTER DELETE ON session_file_uploads
      FOR EACH ROW EXECUTE FUNCTION session_file_drop_object();
    CREATE OR REPLACE FUNCTION session_file_account() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE who int; sid text; delta int; items int;
    BEGIN
      who=COALESCE(NEW.owner_id,OLD.owner_id); sid=COALESCE(NEW.session_id,OLD.session_id);
      delta=COALESCE(NEW.bytes,0)-COALESCE(OLD.bytes,0);
      IF delta=0 OR NOT EXISTS(SELECT FROM users WHERE id=who) THEN RETURN NULL; END IF;
      items=(COALESCE(NEW.bytes,0)>0)::int-(COALESCE(OLD.bytes,0)>0)::int;
      INSERT INTO session_file_usage(owner_id,scope,bytes,count) VALUES(who,'',delta,items),(who,sid,delta,items)
        ON CONFLICT(owner_id,scope) DO UPDATE SET bytes=session_file_usage.bytes+EXCLUDED.bytes,count=session_file_usage.count+EXCLUDED.count;
      DELETE FROM session_file_usage WHERE owner_id=who AND scope=sid AND count=0;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS session_file_usage_change ON session_files;
    CREATE TRIGGER session_file_usage_change AFTER INSERT OR DELETE OR UPDATE OF bytes ON session_files
      FOR EACH ROW EXECUTE FUNCTION session_file_account();

    -- Archive, accepted purge and account deletion converge here. Retain only
    -- the generation watermark on restore. Object deletion survives all FKs.
    CREATE OR REPLACE FUNCTION session_file_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.user_id IS NULL THEN RETURN NEW; END IF;
      IF OLD.session_id IS DISTINCT FROM NEW.session_id OR OLD.user_id IS DISTINCT FROM NEW.user_id THEN
        -- Keys and authenticated path digests are specific to the old session.
        DELETE FROM session_file_revocations WHERE owner_id=OLD.user_id AND session_id=OLD.session_id;
        DELETE FROM session_files WHERE owner_id=OLD.user_id AND session_id=OLD.session_id;
        RETURN NEW;
      END IF;
      IF NEW.archived_at IS NOT NULL OR NEW.content_state='deleting' OR NEW.daemon_id IS DISTINCT FROM OLD.daemon_id THEN
        IF OLD.agent_type NOT IN ('codex','codex-desktop') AND NOT EXISTS(
          SELECT FROM session_files WHERE owner_id=OLD.user_id AND session_id=OLD.session_id
        ) THEN RETURN NULL; END IF;
        INSERT INTO session_file_revocations(owner_id,session_id,revoked_at) VALUES(OLD.user_id,OLD.session_id,clock_timestamp())
          ON CONFLICT(owner_id,session_id) DO UPDATE SET revoked_at=EXCLUDED.revoked_at;
        -- Drop names and path hashes too. The FK removes staged uploads and
        -- both deletion triggers enqueue their object keys in this transaction.
        DELETE FROM session_files WHERE owner_id=OLD.user_id AND session_id=OLD.session_id;
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS session_file_identity_change ON sessions;
    CREATE TRIGGER session_file_identity_change BEFORE UPDATE OF session_id,user_id ON sessions
      FOR EACH ROW WHEN (OLD.session_id IS DISTINCT FROM NEW.session_id OR OLD.user_id IS DISTINCT FROM NEW.user_id)
      EXECUTE FUNCTION session_file_revoke();
    DROP TRIGGER IF EXISTS session_file_revoke_on_archive ON sessions;
    CREATE TRIGGER session_file_revoke_on_archive AFTER UPDATE OF archived_at,content_state,daemon_id ON sessions
      FOR EACH ROW WHEN (NEW.archived_at IS DISTINCT FROM OLD.archived_at OR NEW.content_state IS DISTINCT FROM OLD.content_state OR NEW.daemon_id IS DISTINCT FROM OLD.daemon_id)
      EXECUTE FUNCTION session_file_revoke();
  `)
}

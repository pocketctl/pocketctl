import type pg from 'pg'

export async function initLifecycleDeletionSchema(db:Pick<pg.Pool,'query'>):Promise<void>{
  await db.query(`CREATE TABLE IF NOT EXISTS session_lifecycle_deletions (
    session_id VARCHAR(128) PRIMARY KEY,user_id INT,daemon_id VARCHAR(64),operation_id UUID,
    database_deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),objects_completed_at TIMESTAMPTZ,extensions_completed_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_lifecycle_deletions_unsettled ON session_lifecycle_deletions(session_id)
    WHERE objects_completed_at IS NULL OR extensions_completed_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_lifecycle_deletions_user_page ON session_lifecycle_deletions(user_id,session_id);
  CREATE INDEX IF NOT EXISTS idx_purge_inbox_session ON event_inbox(session_id,inbox_id);
  CREATE INDEX IF NOT EXISTS idx_purge_outbox_session ON realtime_outbox(session_id,outbox_id);
  CREATE TABLE IF NOT EXISTS session_lifecycle_purge_progress (
    operation_id UUID PRIMARY KEY REFERENCES session_lifecycle_jobs(operation_id) ON DELETE CASCADE,
    daemon_id VARCHAR(64), historical_ids TEXT[] NOT NULL, delete_options JSONB NOT NULL,
    stage TEXT NOT NULL DEFAULT 'usage', page_size INT NOT NULL DEFAULT 100 CHECK(page_size BETWEEN 1 AND 100),
    consecutive_failures INT NOT NULL DEFAULT 0, accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
  );
  ALTER TABLE session_lifecycle_purge_progress
    ADD COLUMN IF NOT EXISTS inbox_cursor BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS inbox_single_until BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS inbox_deferred BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS inbox_retry_round INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS inbox_error TEXT,
    ADD COLUMN IF NOT EXISTS legacy_usage JSONB;
  CREATE TABLE IF NOT EXISTS session_lifecycle_usage_days (
    operation_id UUID NOT NULL REFERENCES session_lifecycle_purge_progress ON DELETE CASCADE,
    date date NOT NULL, input bigint NOT NULL, output bigint NOT NULL, cache_read bigint NOT NULL,
    cache_create bigint NOT NULL, requests bigint NOT NULL, settled boolean NOT NULL DEFAULT false,
    needs_past_rollup boolean NOT NULL DEFAULT false,
    PRIMARY KEY(operation_id,date)
  );
  DO $purge_roles$ DECLARE runtime name; BEGIN
    FOR runtime IN SELECT DISTINCT r.rolname FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid=a.grantee
      WHERE c.oid='session_lifecycle_jobs'::regclass AND a.privilege_type='UPDATE' AND r.rolname<>current_user
        AND has_table_privilege(r.oid,c.oid,'INSERT') AND has_table_privilege(r.oid,'sessions','DELETE')
    LOOP
      EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON session_lifecycle_purge_progress TO %I',runtime);
      EXECUTE format('GRANT SELECT,INSERT,UPDATE ON session_lifecycle_usage_days TO %I',runtime);
      EXECUTE format('GRANT SELECT,UPDATE(row_id,after_id,next_at,lease,last_result) ON session_segment_schedule TO %I',runtime);
      EXECUTE format('GRANT SELECT,UPDATE ON session_lifecycle_purge_control TO %I',runtime);
    END LOOP;
  END $purge_roles$;
  CREATE TABLE IF NOT EXISTS extension_session_deletions (
    request_id UUID PRIMARY KEY,provider_id TEXT NOT NULL,installation_id UUID NOT NULL,session_id VARCHAR(128) NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','acked')),requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    acked_at TIMESTAMPTZ,provider_receipt VARCHAR(512),UNIQUE(installation_id,session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_extension_session_deletion_pending ON extension_session_deletions(provider_id,requested_at,request_id) WHERE status='pending';
  CREATE OR REPLACE FUNCTION journal_session_deletion() RETURNS TRIGGER LANGUAGE plpgsql AS $$ DECLARE ids TEXT[];authority JSONB;BEGIN
    -- The materialization fence covers names separated by an owner change.
    -- Only the accepted authority set may reach this owner's deletion journal.
    IF OLD.content_state='deleting' THEN
      SELECT array_prepend(OLD.session_id::text,p.historical_ids) INTO ids
      FROM session_lifecycle_purge_progress p JOIN session_lifecycle_jobs j USING(operation_id)
      WHERE j.session_id=OLD.session_id AND j.user_id=OLD.user_id AND j.activity_epoch=OLD.activity_epoch
        LIMIT 1;
    ELSE
      authority=public.native_session_authority(OLD.session_id,OLD.user_id,OLD.daemon_id);
      IF authority->>'state'='current' THEN
        SELECT array_agg(sid) INTO ids FROM jsonb_array_elements_text(authority->'sessionIds') sid;
      END IF;
    END IF;
    ids=COALESCE(ids,ARRAY[OLD.session_id::text]);
    -- The small atomic path does not transition through 'deleting'. Its
    -- commit must also invalidate organization/list caches on other relays.
    IF OLD.content_state IS DISTINCT FROM 'deleting' AND OLD.user_id IS NOT NULL THEN
      INSERT INTO session_organization_settings(user_id,deletion_revision)
        SELECT id,1 FROM users WHERE id=OLD.user_id
        ON CONFLICT(user_id) DO UPDATE SET deletion_revision=session_organization_settings.deletion_revision+1;
    END IF;
    INSERT INTO deleted_sessions(session_id) SELECT unnest(ids) ON CONFLICT DO NOTHING;
    UPDATE session_archive_object_deletions SET deletion_subject_session_id=OLD.session_id
      WHERE user_id=OLD.user_id AND session_id=ANY(ids)
        AND deletion_subject_session_id IS DISTINCT FROM OLD.session_id;
    -- Include unreferenced/pruned and in-flight manifests under every storage name.
    DELETE FROM session_archive_manifests WHERE user_id=OLD.user_id AND session_id=ANY(ids)
      AND NOT EXISTS(SELECT 1 FROM events e WHERE e.body_manifest_id=session_archive_manifests.manifest_id)
      AND NOT EXISTS(SELECT 1 FROM session_document_versions v WHERE v.body_manifest_id=session_archive_manifests.manifest_id);
    INSERT INTO session_lifecycle_deletions(session_id,user_id,daemon_id) VALUES(OLD.session_id,OLD.user_id,OLD.daemon_id) ON CONFLICT DO NOTHING;
    IF OLD.user_id IS NOT NULL THEN
      PERFORM pg_notify('pocketctl_attention',json_build_object('entity','lifecycle','user_id',OLD.user_id,'item_id',OLD.session_id,'revision',1,'operation','removed')::text);
    END IF;
    INSERT INTO extension_session_deletions(request_id,provider_id,installation_id,session_id)
      SELECT gen_random_uuid(),provider_id,installation_id,sid FROM extension_installations CROSS JOIN unnest(ids) sid
      WHERE owner_user_id=OLD.user_id AND owner_scope_kind='personal' AND status IN ('pending','active','paused','revoking')
        AND 'session:deletion:read'=ANY(granted_scopes)
      ON CONFLICT(installation_id,session_id) DO NOTHING;
    RETURN OLD;
  END $$;
  DROP TRIGGER IF EXISTS session_deletion_journal ON sessions;
  -- PostgreSQL runs row triggers in name order. Read the live alias scope
  -- before native_session_alias_guard permanently retires its edges on delete.
  DROP TRIGGER IF EXISTS lifecycle_session_deletion_journal ON sessions;
  CREATE TRIGGER lifecycle_session_deletion_journal BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION journal_session_deletion();
  ALTER TABLE session_archive_object_deletions ALTER COLUMN next_attempt_at SET DEFAULT (NOW()+interval '10 minutes');`)
}

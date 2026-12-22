export const daemonUpdateSchema = `
  CREATE TABLE IF NOT EXISTS daemon_update_jobs (
    id uuid PRIMARY KEY,
    daemon_id text NOT NULL REFERENCES daemons(daemon_id) ON DELETE CASCADE,
    user_id integer NOT NULL,
    source_instance uuid NOT NULL,
    source_version text NOT NULL,
    target_version text NOT NULL,
    phase text NOT NULL DEFAULT 'queued',
    detail text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished boolean NOT NULL DEFAULT false
  );
  ALTER TABLE daemon_update_jobs ADD COLUMN IF NOT EXISTS recovery jsonb;
  CREATE UNIQUE INDEX IF NOT EXISTS daemon_update_one_active ON daemon_update_jobs (daemon_id) WHERE NOT finished;
  CREATE INDEX IF NOT EXISTS daemon_update_history ON daemon_update_jobs (daemon_id,user_id,created_at DESC);
  CREATE TABLE IF NOT EXISTS daemon_update_requests (
    user_id integer NOT NULL,
    daemon_id text NOT NULL,
    request_id uuid NOT NULL,
    job_id uuid NOT NULL REFERENCES daemon_update_jobs(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id,daemon_id,request_id)
  );
  DO $update_roles$ DECLARE runtime name; BEGIN
    FOR runtime IN SELECT DISTINCT r.rolname FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid=a.grantee
      WHERE c.oid='daemons'::regclass AND a.privilege_type='UPDATE' AND r.rolname<>current_user
        AND has_table_privilege(r.oid,c.oid,'INSERT')
    LOOP
      EXECUTE format('GRANT SELECT,INSERT,UPDATE ON daemon_update_jobs TO %I',runtime);
      EXECUTE format('GRANT SELECT,INSERT ON daemon_update_requests TO %I',runtime);
    END LOOP;
  END $update_roles$;
`

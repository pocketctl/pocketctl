import type pg from 'pg'

/** History contains only native ids. Keep them after call deletion or reassignment
 * so a reused id takes the conservative projection path. Existing installations
 * can seed only the ids still present at migration time. */
export async function initTeamNativeCallHistory(db: Pick<pg.Pool, 'query'>): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS team_call_native_history (native_session_id TEXT PRIMARY KEY);
    CREATE OR REPLACE FUNCTION record_team_call_native_history_v1() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE sid TEXT;
    BEGIN
      IF TG_OP='UPDATE' AND NEW.native_session_id IS NOT DISTINCT FROM OLD.native_session_id
        AND NEW.previous_native_session_id IS NOT DISTINCT FROM OLD.previous_native_session_id THEN
        RETURN NEW;
      END IF;
      FOR sid IN SELECT DISTINCT value FROM unnest(ARRAY[NEW.native_session_id,NEW.previous_native_session_id]) value
        WHERE value IS NOT NULL ORDER BY value LOOP
        PERFORM pg_advisory_xact_lock(1885566061,hashtext(sid));
        INSERT INTO team_call_native_history(native_session_id) VALUES(sid) ON CONFLICT DO NOTHING;
      END LOOP;
      RETURN NEW;
    END $$;
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='collaboration_calls'::regclass
        AND tgname='team_call_native_history_v1' AND tgenabled='A' AND tgattr<>''::int2vector) THEN
        DROP TRIGGER IF EXISTS team_call_native_history_v1 ON collaboration_calls;
        CREATE TRIGGER team_call_native_history_v1 BEFORE INSERT OR UPDATE OF native_session_id,previous_native_session_id ON collaboration_calls
          FOR EACH ROW EXECUTE FUNCTION record_team_call_native_history_v1();
        ALTER TABLE collaboration_calls ENABLE ALWAYS TRIGGER team_call_native_history_v1;
        INSERT INTO team_call_native_history(native_session_id)
          SELECT DISTINCT sid FROM collaboration_calls
            CROSS JOIN LATERAL unnest(ARRAY[native_session_id,previous_native_session_id]) sid
            WHERE sid IS NOT NULL ON CONFLICT DO NOTHING;
      END IF;
      -- A disabled/unavailable history writer must never be able to commit a
      -- bound call without its positive record (including during a rollout).
      IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='collaboration_calls'::regclass
        AND conname='team_call_native_history_fk') THEN
        ALTER TABLE collaboration_calls ADD CONSTRAINT team_call_native_history_fk
          FOREIGN KEY(native_session_id) REFERENCES team_call_native_history(native_session_id);
      END IF;
    END $$;
    -- A separate migrator may create this relation after the shared runtime
    -- role's original grants. Give existing call readers/writers only the
    -- corresponding history privileges; memberships inherit their grants.
    DO $$ DECLARE role_grant RECORD; BEGIN
      FOR role_grant IN SELECT DISTINCT r.rolname, CASE a.privilege_type
          WHEN 'SELECT' THEN 'SELECT' ELSE 'INSERT' END AS privilege
        FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
        JOIN pg_roles r ON r.oid=a.grantee
        WHERE c.oid='collaboration_calls'::regclass
          AND a.grantee<>(SELECT relowner FROM pg_class WHERE oid='team_call_native_history'::regclass)
          AND a.privilege_type IN ('SELECT','INSERT','UPDATE') LOOP
        EXECUTE format('GRANT %s ON team_call_native_history TO %I',role_grant.privilege,role_grant.rolname);
      END LOOP;
    END $$;`)
}

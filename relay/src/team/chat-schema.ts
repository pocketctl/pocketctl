import type pg from 'pg'

// Keep the canonical definitions in sync with team-chat-online-indexes.sql.
const indexes = `(VALUES
  ('idx_team_event_request','btree (team_session_id, request_id) WHERE (call_id IS NOT NULL)'),
  ('idx_team_event_call_seq','btree (team_session_id, call_id, event_seq DESC) WHERE (call_id IS NOT NULL)')
) AS spec(name,definition)`
const valid = `EXISTS (SELECT 1 FROM pg_index i
  WHERE i.indexrelid=to_regclass('public.'||spec.name)
    AND i.indrelid=to_regclass('public.collaboration_events')
    AND i.indisready AND i.indisvalid AND i.indislive AND NOT i.indisunique
    AND split_part(pg_get_indexdef(i.indexrelid),' USING ',2)=spec.definition)`
export const chatIndexesReady = `NOT EXISTS (SELECT 1 FROM ${indexes} WHERE NOT ${valid})`

// Never build an index on populated event history inside the bootstrap transaction.
export async function prepareChatIndexes(db: Pick<pg.Pool,'query'>, createEmpty = false) {
  await db.query(`DO $chat$ DECLARE missing RECORD; BEGIN
    IF to_regclass('public.collaboration_events') IS NULL THEN RETURN; END IF;
    FOR missing IN SELECT * FROM ${indexes} WHERE NOT ${valid} LOOP
      IF to_regclass('public.'||missing.name) IS NOT NULL THEN
        RAISE EXCEPTION 'Incompatible or unfinished team chat index: %',missing.name;
      END IF;
      IF EXISTS (SELECT FROM public.collaboration_events LIMIT 1) THEN
        RAISE EXCEPTION 'Prepare team chat index % outside the schema transaction',missing.name
          USING HINT='Run deploy/postgres/team-chat-online-indexes.sql using psql autocommit.';
      END IF;
      ${createEmpty ? "EXECUTE format('CREATE INDEX %I ON public.collaboration_events USING %s',missing.name,missing.definition);" : ''}
    END LOOP;
  END $chat$`)
}

export async function initTeamChatSchema(db: Pick<pg.Pool,'query'>) {
  await prepareChatIndexes(db, true)
  // Coalesced frames have no shared event or journal position. Keep their
  // transport identities across retries and Call changes, never their bodies.
  await db.query(`CREATE TABLE IF NOT EXISTS team_activity_receipts (
    team_session_id text NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
    request_id varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(team_session_id,request_id)
  );
  DO $receipt$ DECLARE writer RECORD; BEGIN
    FOR writer IN SELECT DISTINCT r.rolname
      FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
      JOIN pg_roles r ON r.oid=a.grantee
      WHERE c.oid='collaboration_events'::regclass AND a.privilege_type='INSERT'
        AND has_table_privilege(r.oid,'collaboration_calls','UPDATE')
        AND a.grantee<>(SELECT relowner FROM pg_class WHERE oid='team_activity_receipts'::regclass)
    LOOP
      EXECUTE format('GRANT SELECT, INSERT ON team_activity_receipts TO %I',writer.rolname);
    END LOOP;
  END $receipt$;`)
}

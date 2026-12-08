import type pg from 'pg'

/** Prepare references and query projections without permitting removal of hot
 * payloads yet. The NOT NULL retirement belongs to the reviewed publish gate. */
export async function initSessionHistoryBodySchema(db: Pick<pg.Pool, 'query'>): Promise<void> {
  await db.query(`
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_storage TEXT NOT NULL DEFAULT 'hot';
    CREATE INDEX IF NOT EXISTS idx_events_hot_session_page
      ON events(session_id ASC,id DESC) INCLUDE(user_id,owner_retired) WHERE body_storage='hot';
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_header JSONB NOT NULL DEFAULT '{}'::jsonb;
    -- NULL marks pre-migration headers (including nonempty, older projections).
    -- Upgrade them lazily on the next write instead of rewriting the event table.
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_header_version SMALLINT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_manifest_id UUID;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_chunk_ordinal INT;
    -- FK checks and object GC query references without a body_storage predicate.
    CREATE INDEX IF NOT EXISTS idx_events_archive_body_reference ON events(body_manifest_id,body_chunk_ordinal)
      WHERE body_manifest_id IS NOT NULL;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_owner_user_id INT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_activity_epoch BIGINT;

    ALTER TABLE events ADD COLUMN IF NOT EXISTS body_session_id VARCHAR(128);
    UPDATE events e SET body_session_id=m.session_id FROM session_archive_manifests m
      WHERE e.body_storage='cold' AND e.body_session_id IS NULL AND m.manifest_id=e.body_manifest_id
       AND m.user_id=e.body_owner_user_id AND m.session_id=e.session_id AND m.activity_epoch=e.body_activity_epoch;
    ALTER TABLE events DROP CONSTRAINT IF EXISTS events_body_location;
    ALTER TABLE events DROP CONSTRAINT IF EXISTS events_body_manifest_binding;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='events'::regclass AND conname='events_body_location') THEN
        ALTER TABLE events ADD CONSTRAINT events_body_location CHECK (
          (body_storage='hot' AND payload IS NOT NULL AND body_manifest_id IS NULL AND body_chunk_ordinal IS NULL
            AND body_owner_user_id IS NULL AND body_activity_epoch IS NULL AND body_session_id IS NULL)
          OR (body_storage='cold' AND payload IS NULL AND body_manifest_id IS NOT NULL AND body_chunk_ordinal IS NOT NULL AND body_chunk_ordinal>=0
            AND body_owner_user_id IS NOT NULL AND body_activity_epoch IS NOT NULL AND body_activity_epoch>=0 AND body_session_id IS NOT NULL));
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='events'::regclass AND conname='events_body_manifest_binding') THEN
        ALTER TABLE events ADD CONSTRAINT events_body_manifest_binding
          FOREIGN KEY(body_manifest_id,body_owner_user_id,body_session_id,body_activity_epoch)
          REFERENCES session_archive_manifests(manifest_id,user_id,session_id,activity_epoch);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='events'::regclass AND conname='events_body_chunk_binding') THEN
        ALTER TABLE events ADD CONSTRAINT events_body_chunk_binding
          FOREIGN KEY(body_manifest_id,body_chunk_ordinal) REFERENCES session_archive_chunks(manifest_id,ordinal);
      END IF;
    END $$;

    CREATE OR REPLACE FUNCTION session_event_body_header(input JSONB) RETURNS JSONB
      LANGUAGE SQL IMMUTABLE STRICT AS $$
      SELECT COALESCE((SELECT jsonb_object_agg(key,value) FROM jsonb_each(CASE WHEN jsonb_typeof(input)='object' THEN input ELSE '{}'::jsonb END)
        WHERE key=ANY(ARRAY['agent','agent_id','event_id','message_id','part_id','revision','streaming','model','effort','turn_id','actor_scope','dialogue_message_id','message_phase','turn_status','stream_id','chunk_seq','byte_offset','final','total_bytes','content_hash'])
          AND jsonb_typeof(value) IN ('string','number','boolean') AND pg_column_size(value)<=1024),'{}'::jsonb)
        -- Claude emits an independent accounting frame when a native record
        -- carries usage without a text block. Preserve usage and final identity
        -- so other blocks of that same native message remain discoverable.
        || CASE WHEN input->>'type'='agent_text' AND input->>'dialogue_message_id'<>''
          AND input#>'{usage_meta,version}'='1'::jsonb AND input#>>'{usage_meta,provider}'='claude-code'
          AND input#>>'{usage_meta,source_usage_id}'=input->>'dialogue_message_id'
          AND input#>>'{usage_meta,request_id}'=input->>'dialogue_message_id'
          AND input#>>'{usage_meta,mode}'='cumulative' AND jsonb_typeof(input->'usage')='object'
          AND CASE WHEN input ?| ARRAY['text','snapshot','stream_id','part_id'] THEN FALSE
            ELSE (input - ARRAY['type','session_id','turn_id','source_turn_id','turn_origin','turn_confidence',
            'actor_scope','flow_scope','content_class','classifier_version','dialogue_message_id','message_phase',
            'event_id','seq','memory_source','model','usage','usage_meta'])='{}'::jsonb END
          THEN '{"dialogue_usage_only":true}'::jsonb ELSE '{}'::jsonb END
        -- Keep only the operation category in the header. Commands, tool
        -- arguments, MCP server names and results stay in the original body.
        || CASE WHEN input->>'type' IN ('tool_call','tool_result') THEN
          jsonb_strip_nulls(jsonb_build_object('dialogue_operation', CASE
            WHEN input#>>'{call_meta,tool_kind}'='mcp'
              OR input->>'tool' ~* '^mcp__[^_[:space:]]+.*__[^[:space:]]+' THEN 'mcp'
            WHEN lower(input->>'tool')='skill' OR nullif(input#>>'{call_meta,skill_name}','') IS NOT NULL THEN 'skill'
            WHEN input->>'type'='tool_call' AND lower(input->>'tool') IN('bash','shell','exec_command','functions.exec_command','commandexecution')
              AND coalesce(input#>>'{input,command}',input#>>'{input,cmd}') ~ '^[[:space:]]*(git[[:space:]]+add[[:space:]]+[[:alnum:]_./* :+-]+(&&|;)[[:space:]]*)?git[[:space:]]+(-C[[:space:]]+[^[:space:]]+[[:space:]]+)?(commit|merge)([[:space:]]|$)' THEN 'git'
          END)) ELSE '{}'::jsonb END
        || CASE WHEN input ? 'usage' THEN jsonb_build_object('usage',COALESCE((SELECT jsonb_object_agg(key,value)
          FROM jsonb_each(CASE WHEN jsonb_typeof(input->'usage')='object' THEN input->'usage' ELSE '{}'::jsonb END)
          WHERE key=ANY(ARRAY['input_tokens','output_tokens','cache_read_tokens','cache_create_tokens','reasoning_tokens','total_tokens'])
            AND jsonb_typeof(value) IN ('number','string') AND length(value::text)<=24
            AND (value#>>'{}') ~ '^[0-9]+$'),'{}'::jsonb)) ELSE '{}'::jsonb END;
    $$;
    CREATE OR REPLACE FUNCTION maintain_session_event_body_header() RETURNS TRIGGER
      LANGUAGE plpgsql AS $$ BEGIN
        IF TG_OP='UPDATE' AND OLD.body_storage='cold' AND NEW.body_storage='cold' AND
          (NEW.body_session_id,NEW.body_manifest_id,NEW.body_chunk_ordinal,NEW.body_owner_user_id,NEW.body_activity_epoch)
          IS DISTINCT FROM(OLD.body_session_id,OLD.body_manifest_id,OLD.body_chunk_ordinal,OLD.body_owner_user_id,OLD.body_activity_epoch)
          THEN RAISE EXCEPTION 'immutable cold event locator';END IF;
        IF NEW.body_storage='cold' AND (TG_OP='INSERT' OR OLD.body_storage='hot') THEN
          NEW.body_session_id=COALESCE(NEW.body_session_id,NEW.session_id);
          IF NEW.body_session_id IS DISTINCT FROM NEW.session_id THEN RAISE EXCEPTION 'cold event route changed';END IF;
          IF NOT EXISTS(SELECT 1 FROM session_archive_manifests m JOIN session_archive_chunks c USING(manifest_id)
            WHERE m.manifest_id=NEW.body_manifest_id AND m.state='published' AND c.ordinal=NEW.body_chunk_ordinal)
            THEN RAISE EXCEPTION 'cold event manifest is not published'; END IF;
          IF EXISTS(SELECT 1 FROM session_archive_object_deletions q JOIN session_archive_chunks c ON c.object_key=q.object_key
            JOIN session_archive_manifests m USING(manifest_id) WHERE c.manifest_id=NEW.body_manifest_id AND c.ordinal=NEW.body_chunk_ordinal
              AND q.storage_namespace=m.storage_namespace) THEN RAISE EXCEPTION 'cold object is being collected'; END IF;
        END IF;
        IF NEW.body_storage='hot' THEN
          NEW.body_header=session_event_body_header(NEW.payload);
          NEW.body_header_version=1;
        ELSIF TG_OP='UPDATE' AND OLD.body_storage='hot' THEN NEW.body_header=session_event_body_header(OLD.payload);
        END IF;
        RETURN NEW;
      END $$;
    DROP TRIGGER IF EXISTS events_body_header ON events;
    CREATE TRIGGER events_body_header BEFORE INSERT OR UPDATE OF
      payload,body_header,body_header_version,body_storage,body_session_id,
      body_manifest_id,body_chunk_ordinal,body_owner_user_id,body_activity_epoch ON events
      FOR EACH ROW EXECUTE FUNCTION maintain_session_event_body_header();
    -- BEFORE triggers run by name. If the first one already rebuilt the header,
    -- its NEW version also skips this legacy repair on the same statement.
    DROP TRIGGER IF EXISTS events_body_header_legacy ON events;
    CREATE TRIGGER events_body_header_legacy BEFORE UPDATE ON events
      FOR EACH ROW WHEN (NEW.body_storage='hot' AND NEW.body_header_version IS DISTINCT FROM 1)
      EXECUTE FUNCTION maintain_session_event_body_header();
    CREATE INDEX IF NOT EXISTS idx_events_body_agent_id_desc ON events(session_id,((COALESCE(payload,body_header)->>'agent_id')),id DESC)
      WHERE COALESCE(payload,body_header)?'agent_id';
  `)
}

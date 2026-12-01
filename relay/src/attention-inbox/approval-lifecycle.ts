import type pg from 'pg'

/** Install after session organization and alias schemas. Status writers include
 * discovery, reconnect reconciliation, manual archive and lifecycle workers. */
export async function initApprovalLifecycleSchema(db: Pick<pg.Pool, 'query'>): Promise<void> {
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_attention_items_session ON attention_items(session_id, user_id);
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS approval_closed_through_event_id BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS approval_closure_reason TEXT;

    CREATE OR REPLACE FUNCTION attention_approval_expiry_reason(status TEXT, archived_at TIMESTAMPTZ)
    RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
      SELECT CASE WHEN archived_at IS NOT NULL THEN 'session_archived'
                  WHEN status IN ('exited','completed','failed','stopped','terminated','abandoned','error','killed')
                    THEN 'session_exited' END
    $$;

    CREATE OR REPLACE FUNCTION expire_session_approvals(sid TEXT, owner_id INTEGER, reason TEXT)
    RETURNS BIGINT LANGUAGE sql AS $$
      WITH expired AS (
        UPDATE attention_items SET state='expired', allowed_actions='[]', handled_at=NOW(), expires_at=NOW(),
          resolution=jsonb_build_object('source','session_lifecycle','reason',reason),
          snoozed_until=NULL, submitted_at=NULL, submission_deadline_at=NULL, submission_key=NULL,
          last_error_code=NULL, revision=revision+1, updated_at=NOW()
        WHERE user_id=owner_id AND kind='approval' AND state NOT IN ('resolved','expired')
          AND (session_id=sid OR session_id IN (
            SELECT jsonb_array_elements_text(public.native_session_authority(sid,owner_id)->'sessionIds')
            WHERE EXISTS (SELECT 1 FROM session_aliases WHERE next_session_id=sid)
          ))
        RETURNING user_id,item_id,revision
      )
      SELECT count(pg_notify('pocketctl_attention', json_build_object('user_id',user_id,
        'item_id',item_id,'revision',revision,'operation','changed')::text)) FROM expired
    $$;

    CREATE OR REPLACE FUNCTION sync_session_approvals() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    DECLARE reason TEXT := attention_approval_expiry_reason(NEW.status, NEW.archived_at);
    BEGIN
      IF reason IS NOT NULL THEN
        PERFORM expire_session_approvals(NEW.session_id, NEW.user_id, reason);
      ELSE
        -- A lagging projector must not open requests from before this resume.
        SELECT GREATEST(OLD.approval_closed_through_event_id, MAX(id))
          INTO NEW.approval_closed_through_event_id FROM events WHERE session_id=OLD.session_id;
        NEW.approval_closure_reason := attention_approval_expiry_reason(OLD.status, OLD.archived_at);
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS sync_session_approvals ON sessions;
    CREATE TRIGGER sync_session_approvals BEFORE UPDATE OF status,archived_at ON sessions
      FOR EACH ROW WHEN (attention_approval_expiry_reason(OLD.status,OLD.archived_at)
        IS DISTINCT FROM attention_approval_expiry_reason(NEW.status,NEW.archived_at))
      EXECUTE FUNCTION sync_session_approvals();

    CREATE OR REPLACE FUNCTION remove_session_attention_items(sid TEXT, aliases VARCHAR[], owner_id INTEGER)
    RETURNS BIGINT LANGUAGE sql AS $$
      WITH removed AS (
        DELETE FROM attention_items WHERE session_id=sid OR (session_id=ANY(aliases) AND user_id=owner_id)
        RETURNING user_id,item_id,revision
      )
      SELECT count(pg_notify('pocketctl_attention', json_build_object('user_id',user_id,
        'item_id',item_id,'revision',revision,'operation','removed','reason','session_deleted')::text)) FROM removed
    $$;
    CREATE OR REPLACE FUNCTION remove_deleted_session_attention() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM remove_session_attention_items(OLD.session_id, '{}', OLD.user_id);
      RETURN OLD;
    END $$;
    DROP TRIGGER IF EXISTS remove_deleted_session_attention ON sessions;
    CREATE TRIGGER remove_deleted_session_attention AFTER DELETE ON sessions
      FOR EACH ROW EXECUTE FUNCTION remove_deleted_session_attention();

    -- Repair approvals created before lifecycle transitions were observed.
    WITH pending AS (
      SELECT DISTINCT i.user_id, CASE WHEN EXISTS (SELECT 1 FROM session_aliases WHERE old_session_id=i.session_id)
        THEN public.native_session_authority(i.session_id,i.user_id,i.daemon_id)->>'sessionId'
        ELSE i.session_id END AS session_id
      FROM attention_items i WHERE i.kind='approval' AND i.state NOT IN ('resolved','expired')
    )
    SELECT expire_session_approvals(s.session_id,s.user_id,attention_approval_expiry_reason(s.status,s.archived_at))
      FROM pending JOIN sessions s USING(session_id,user_id)
      WHERE attention_approval_expiry_reason(s.status,s.archived_at) IS NOT NULL;

    WITH orphans AS (
      SELECT DISTINCT i.session_id,i.user_id FROM attention_items i WHERE i.kind='approval'
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id=i.session_id)
        AND NOT EXISTS (SELECT 1 FROM session_aliases a WHERE a.old_session_id=i.session_id
          AND public.native_session_authority(i.session_id,i.user_id,i.daemon_id)->>'state'='current')
    )
    SELECT remove_session_attention_items(NULL,ARRAY[session_id]::varchar[],user_id) FROM orphans;
  `)
}

/** Serialize actual delivery with expiration or deletion of the claimed approval.
 * A command queued on another Relay repeats this check just before sending. */
export async function lockPendingInboxApproval(
  db: Pick<pg.PoolClient, 'query'>, userId: number, daemonId: string, sessionId: string, requestId: string,
): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM sessions s
    JOIN attention_items i USING (session_id, user_id, daemon_id)
    WHERE s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3 AND i.request_id=$4 AND i.kind='approval'
      AND attention_approval_expiry_reason(s.status,s.archived_at) IS NULL
      AND i.state IN ('submitting','result_unknown') FOR SHARE OF s, i`, [userId, daemonId, sessionId, requestId])
  return result.rows.length > 0
}

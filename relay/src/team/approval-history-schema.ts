import {prepareApprovalIndexes} from './approval-history-indexes.js'
import type pg from 'pg'

// Keep the last transaction that changed each Team-visible identity. PostgreSQL
// snapshots include in-flight transactions, so writers in different transactions
// need no shared counter or commit-order lock. No request content is retained.
export async function initApprovalHistorySchema(db: Pick<pg.Pool, 'query'>) {
  await prepareApprovalIndexes(db,true)
  await db.query(`
    CREATE TABLE IF NOT EXISTS team_interaction_changes (
      team_session_id text NOT NULL REFERENCES collaboration_sessions ON DELETE CASCADE,
      kind text NOT NULL, identity text NOT NULL, owner_id integer NOT NULL,
      changed_xid bigint NOT NULL,
      PRIMARY KEY(team_session_id,kind,identity,owner_id)
    );
    CREATE INDEX IF NOT EXISTS idx_team_interaction_actor_xid
      ON team_interaction_changes(team_session_id,owner_id,changed_xid);

    CREATE OR REPLACE FUNCTION mark_team_interaction(sid text, k text, ident text, owner_id integer)
    RETURNS void LANGUAGE sql AS $$
      INSERT INTO team_interaction_changes
        SELECT sid,k,ident,owner_id,txid_current()
        WHERE EXISTS (SELECT 1 FROM collaboration_sessions WHERE team_session_id=sid)
        ON CONFLICT ON CONSTRAINT team_interaction_changes_pkey DO UPDATE SET changed_xid=EXCLUDED.changed_xid
          WHERE team_interaction_changes.changed_xid <> EXCLUDED.changed_xid
    $$;

    CREATE OR REPLACE FUNCTION mark_team_interaction_item(i attention_items)
    RETURNS void LANGUAGE plpgsql AS $$
    DECLARE target record;
    BEGIN
      FOR target IN
        SELECT c.team_session_id FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
         WHERE c.native_session_id=i.session_id AND o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
          AND ((COALESCE(c.dispatched_at,c.created_at)<=i.created_at AND (c.finished_at IS NULL OR c.finished_at>=i.created_at))
            OR EXISTS (SELECT 1 FROM collaboration_events n WHERE n.call_id=c.call_id AND n.native_source_event_id=i.source_event_id
              AND n.kind='status' AND n.content='waiting_owner'))
        UNION SELECT team_session_id FROM team_private_interaction_links WHERE attention_item_id=i.item_id
        ORDER BY 1
      LOOP
        PERFORM mark_team_interaction(target.team_session_id,'item',i.item_id::text,i.user_id);
      END LOOP;
      IF i.kind='approval' THEN
        PERFORM mark_team_interaction(n.team_session_id,'event',n.event_id,0)
          FROM collaboration_events n WHERE n.kind='status' AND n.content='waiting_owner'
          AND n.native_source_event_id IN (
            SELECT i.source_event_id UNION SELECT source.id FROM events source
            WHERE source.session_id=i.session_id AND source.event_type='approval_request'
            AND (md5(source.payload->>'request_id')=md5(i.request_id) AND source.payload->>'request_id'=i.request_id))
          ORDER BY n.team_session_id,n.event_id;
      END IF;
    END $$;
    -- These triggers also run under restricted ingress / lifecycle writer roles.
    -- Resolve tables and functions in the migration's trusted schema.
    CREATE OR REPLACE FUNCTION track_team_interaction_item() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF TG_OP='DELETE' THEN PERFORM mark_team_interaction_item(OLD);
      ELSE
        IF TG_OP='UPDATE' AND (NEW.user_id,NEW.daemon_id,NEW.session_id,NEW.source_event_id,NEW.request_id)
          IS DISTINCT FROM (OLD.user_id,OLD.daemon_id,OLD.session_id,OLD.source_event_id,OLD.request_id)
          THEN PERFORM mark_team_interaction_item(OLD); END IF;
        PERFORM mark_team_interaction_item(NEW);
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_item ON attention_items;
    CREATE TRIGGER team_history_item AFTER INSERT OR UPDATE OR DELETE ON attention_items
      FOR EACH ROW EXECUTE FUNCTION track_team_interaction_item();

    CREATE OR REPLACE FUNCTION track_team_interaction_link() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF TG_OP<>'INSERT' THEN PERFORM mark_team_interaction(OLD.team_session_id,'item',OLD.attention_item_id::text,OLD.owner_user_id); END IF;
      IF TG_OP<>'DELETE' THEN PERFORM mark_team_interaction(NEW.team_session_id,'item',NEW.attention_item_id::text,NEW.owner_user_id); END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_link ON team_private_interaction_links;
    CREATE TRIGGER team_history_link AFTER INSERT OR UPDATE OR DELETE ON team_private_interaction_links
      FOR EACH ROW EXECUTE FUNCTION track_team_interaction_link();

    CREATE OR REPLACE FUNCTION track_team_interaction_attempt() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      PERFORM mark_team_interaction_item(i) FROM attention_items i WHERE i.item_id=COALESCE(NEW.item_id,OLD.item_id);
      IF TG_OP<>'INSERT' AND OLD.state='sent' THEN
        PERFORM mark_team_interaction(c.team_session_id,'policy',c.call_id,o.owner_user_id)
          FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id) WHERE c.call_id=OLD.call_id;
      END IF;
      IF TG_OP<>'DELETE' AND NEW.state='sent' THEN
        PERFORM mark_team_interaction(c.team_session_id,'policy',c.call_id,o.owner_user_id)
          FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id) WHERE c.call_id=NEW.call_id;
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_attempt ON team_call_approval_attempts;
    CREATE TRIGGER team_history_attempt AFTER INSERT OR UPDATE OR DELETE ON team_call_approval_attempts
      FOR EACH ROW EXECUTE FUNCTION track_team_interaction_attempt();

    CREATE OR REPLACE FUNCTION mark_team_notice_items(sid text,source_id bigint)
    RETURNS void LANGUAGE sql AS $$
      SELECT mark_team_interaction(sid,'item',matched.item_id::text,matched.user_id)
        FROM (
          SELECT item_id,user_id FROM attention_items WHERE kind='approval' AND source_event_id=source_id
          UNION
          SELECT i.item_id,i.user_id FROM events src JOIN attention_items i
            ON i.session_id=src.session_id AND i.request_id=src.payload->>'request_id'
          WHERE src.id=source_id AND i.kind='approval'
        ) matched ORDER BY matched.item_id
    $$;
    CREATE OR REPLACE FUNCTION track_team_interaction_notice() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF TG_OP<>'INSERT' AND OLD.kind='status' AND OLD.content='waiting_owner'
        THEN PERFORM mark_team_interaction(OLD.team_session_id,'event',OLD.event_id,0);
          PERFORM mark_team_notice_items(OLD.team_session_id,OLD.native_source_event_id); END IF;
      IF TG_OP<>'DELETE' AND NEW.kind='status' AND NEW.content='waiting_owner'
        THEN PERFORM mark_team_interaction(NEW.team_session_id,'event',NEW.event_id,0);
          PERFORM mark_team_notice_items(NEW.team_session_id,NEW.native_source_event_id); END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_new_notice ON collaboration_events;
    CREATE TRIGGER team_history_new_notice AFTER INSERT ON collaboration_events
      FOR EACH ROW WHEN (NEW.kind='status' AND NEW.content='waiting_owner') EXECUTE FUNCTION track_team_interaction_notice();
    DROP TRIGGER IF EXISTS team_history_changed_notice ON collaboration_events;
    CREATE TRIGGER team_history_changed_notice AFTER UPDATE OF native_source_event_id,call_id,author_offer_id,kind,content,team_session_id ON collaboration_events
      FOR EACH ROW WHEN ((OLD.kind='status' AND OLD.content='waiting_owner') OR (NEW.kind='status' AND NEW.content='waiting_owner'))
      EXECUTE FUNCTION track_team_interaction_notice();
    DROP TRIGGER IF EXISTS team_history_delete_notice ON collaboration_events;
    CREATE TRIGGER team_history_delete_notice AFTER DELETE ON collaboration_events
      FOR EACH ROW WHEN (OLD.kind='status' AND OLD.content='waiting_owner') EXECUTE FUNCTION track_team_interaction_notice();

    CREATE OR REPLACE FUNCTION mark_team_interaction_source(sid text, eid bigint, etype text, rid text)
    RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      IF etype='approval_request' THEN
        PERFORM mark_team_interaction(n.team_session_id,'event',n.event_id,0) FROM collaboration_events n
          WHERE n.native_source_event_id=eid AND n.kind='status' AND n.content='waiting_owner'
          ORDER BY n.team_session_id,n.event_id;
      ELSIF etype='approval_resolved' AND rid IS NOT NULL THEN
        PERFORM mark_team_interaction(n.team_session_id,'event',n.event_id,0)
          FROM collaboration_events n WHERE n.native_source_event_id IN (
            SELECT src.id FROM events src WHERE src.session_id=sid AND src.event_type='approval_request' AND (md5(src.payload->>'request_id')=md5(rid) AND src.payload->>'request_id'=rid)
            UNION SELECT i.source_event_id FROM attention_items i WHERE i.session_id=sid AND i.kind='approval' AND i.request_id=rid)
          AND n.kind='status' AND n.content='waiting_owner' ORDER BY n.team_session_id,n.event_id;
      END IF;
    END $$;
    CREATE OR REPLACE FUNCTION track_team_interaction_source() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF TG_OP<>'INSERT' THEN PERFORM mark_team_interaction_source(OLD.session_id,OLD.id,OLD.event_type,OLD.payload->>'request_id'); END IF;
      IF TG_OP<>'DELETE' THEN PERFORM mark_team_interaction_source(NEW.session_id,NEW.id,NEW.event_type,NEW.payload->>'request_id'); END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_new_source ON events;
    CREATE TRIGGER team_history_new_source AFTER INSERT ON events FOR EACH ROW
      WHEN (NEW.event_type='approval_resolved') EXECUTE FUNCTION track_team_interaction_source();
    DROP TRIGGER IF EXISTS team_history_changed_source ON events;
    CREATE TRIGGER team_history_changed_source AFTER UPDATE OF payload,body_storage,session_id,event_type ON events FOR EACH ROW
      WHEN (OLD.event_type IN ('approval_request','approval_resolved') OR NEW.event_type IN ('approval_request','approval_resolved'))
      EXECUTE FUNCTION track_team_interaction_source();
    DROP TRIGGER IF EXISTS team_history_removed_source ON events;
    CREATE TRIGGER team_history_removed_source AFTER DELETE ON events FOR EACH ROW
      WHEN (OLD.event_type IN ('approval_request','approval_resolved')) EXECUTE FUNCTION track_team_interaction_source();

    -- Rare authority or lifecycle changes can affect arbitrary previously
    -- loaded pages, including requests that never had an Inbox projection.

    -- Call completion / session close only changes the fallback verdict of
    -- requests with neither an Inbox item nor a native receipt. Projected
    -- expirations are already captured by the Inbox item trigger.
    CREATE OR REPLACE FUNCTION mark_team_unprojected_approvals(call_key text) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE affected text[]; sid text; eid text;
    BEGIN
      SELECT array_agg(q.event_id ORDER BY q.event_id), min(q.team_session_id) INTO affected,sid FROM (
      SELECT n.event_id,n.team_session_id FROM collaboration_events n JOIN collaboration_calls c ON c.call_id=n.call_id
      JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.offer_id=n.author_offer_id
      JOIN events src ON src.id=n.native_source_event_id AND src.session_id=c.native_session_id
      WHERE n.call_id=call_key AND n.kind='status' AND n.content='waiting_owner' AND src.event_type='approval_request'
        AND NOT EXISTS (SELECT 1 FROM attention_items i WHERE i.kind='approval' AND i.session_id=src.session_id
          AND i.daemon_id=o.daemon_id AND i.user_id=o.owner_user_id
          AND (i.source_event_id=src.id OR i.request_id=src.payload->>'request_id'))
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.session_id=src.session_id AND r.event_type='approval_resolved'
          AND (md5(r.payload->>'request_id')=md5(src.payload->>'request_id') AND r.payload->>'request_id'=src.payload->>'request_id') AND r.id>src.id)
      LIMIT 201) q;
      IF cardinality(affected)>200 THEN PERFORM mark_team_interaction(sid,'reset','',0);
      ELSIF affected IS NOT NULL THEN
        FOREACH eid IN ARRAY affected LOOP PERFORM mark_team_interaction(sid,'event',eid,0); END LOOP;
      END IF;
    END $$;
    CREATE OR REPLACE FUNCTION invalidate_team_interaction_scope() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF TG_TABLE_NAME='collaboration_calls' THEN
        IF TG_OP='DELETE' THEN PERFORM mark_team_interaction(OLD.team_session_id,'reset','',0);
        ELSIF TG_OP='INSERT' OR OLD.native_session_id IS NULL THEN
          PERFORM mark_team_interaction(NEW.team_session_id,'item',i.item_id::text,i.user_id)
            FROM attention_items i JOIN team_agent_offers o ON o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
            WHERE o.offer_id=NEW.offer_id AND i.session_id=NEW.native_session_id
              AND i.created_at>=COALESCE(NEW.dispatched_at,NEW.created_at) ORDER BY i.item_id;
          PERFORM mark_team_unprojected_approvals(NEW.call_id);
        ELSIF (OLD.team_session_id,OLD.native_session_id,OLD.binding_id,OLD.offer_id,OLD.dispatched_at)
          IS DISTINCT FROM (NEW.team_session_id,NEW.native_session_id,NEW.binding_id,NEW.offer_id,NEW.dispatched_at) THEN
          PERFORM mark_team_interaction(OLD.team_session_id,'reset','',0);
          PERFORM mark_team_interaction(NEW.team_session_id,'reset','',0);
        ELSE PERFORM mark_team_unprojected_approvals(NEW.call_id);
        END IF;
      ELSIF TG_TABLE_NAME='sessions' THEN
        IF (OLD.user_id,OLD.daemon_id,OLD.agent_type) IS DISTINCT FROM (NEW.user_id,NEW.daemon_id,NEW.agent_type) THEN
          PERFORM mark_team_interaction(c.team_session_id,'reset','',0) FROM
            (SELECT DISTINCT team_session_id FROM collaboration_calls WHERE native_session_id=NEW.session_id ORDER BY 1) c;
        ELSE
          PERFORM mark_team_unprojected_approvals(c.call_id) FROM collaboration_calls c
            WHERE c.native_session_id=NEW.session_id ORDER BY c.team_session_id,c.call_id;
        END IF;
      ELSIF TG_TABLE_NAME='daemons' THEN
        PERFORM mark_team_interaction(c.team_session_id,'reset','',0) FROM
          (SELECT DISTINCT c.team_session_id FROM collaboration_calls c JOIN team_agent_offers o USING(offer_id)
           WHERE o.daemon_id=NEW.daemon_id ORDER BY 1) c;
      ELSIF TG_TABLE_NAME='team_agent_offers' THEN
        PERFORM mark_team_interaction(c.team_session_id,'reset','',0) FROM
          (SELECT DISTINCT team_session_id FROM collaboration_calls WHERE offer_id=NEW.offer_id ORDER BY 1) c;
      ELSE PERFORM mark_team_interaction(NEW.team_session_id,'reset','',0);
      END IF;
      RETURN NULL;
    END $$;
    DROP TRIGGER IF EXISTS team_history_call ON collaboration_calls;
    CREATE TRIGGER team_history_call AFTER UPDATE OF native_session_id,offer_id,binding_id,team_session_id,state,dispatched_at,finished_at ON collaboration_calls FOR EACH ROW
      WHEN ((OLD.native_session_id IS NOT NULL OR NEW.native_session_id IS NOT NULL) AND
        (OLD.native_session_id,OLD.offer_id,OLD.binding_id,OLD.team_session_id,(OLD.state IN ('dispatched','accepted')),OLD.dispatched_at,OLD.finished_at)
        IS DISTINCT FROM (NEW.native_session_id,NEW.offer_id,NEW.binding_id,NEW.team_session_id,(NEW.state IN ('dispatched','accepted')),NEW.dispatched_at,NEW.finished_at))
      EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_insert_call ON collaboration_calls;
    CREATE TRIGGER team_history_insert_call AFTER INSERT ON collaboration_calls FOR EACH ROW
      WHEN (NEW.native_session_id IS NOT NULL) EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_delete_call ON collaboration_calls;
    CREATE TRIGGER team_history_delete_call AFTER DELETE ON collaboration_calls FOR EACH ROW
      WHEN (OLD.native_session_id IS NOT NULL) EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_native ON sessions;
    CREATE TRIGGER team_history_native AFTER UPDATE OF user_id,daemon_id,agent_type,approval_closed_through_event_id,status,archived_at ON sessions FOR EACH ROW
      WHEN ((OLD.user_id,OLD.daemon_id,OLD.agent_type,OLD.approval_closed_through_event_id,
        attention_approval_expiry_reason(OLD.status,OLD.archived_at)) IS DISTINCT FROM
        (NEW.user_id,NEW.daemon_id,NEW.agent_type,NEW.approval_closed_through_event_id,attention_approval_expiry_reason(NEW.status,NEW.archived_at)))
      EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_daemon ON daemons;
    CREATE TRIGGER team_history_daemon AFTER UPDATE OF user_id,collaboration_capabilities ON daemons FOR EACH ROW
      WHEN ((OLD.user_id,OLD.collaboration_capabilities) IS DISTINCT FROM (NEW.user_id,NEW.collaboration_capabilities))
      EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_offer ON team_agent_offers;
    CREATE TRIGGER team_history_offer AFTER UPDATE OF owner_user_id,daemon_id,provider ON team_agent_offers FOR EACH ROW
      WHEN ((OLD.owner_user_id,OLD.daemon_id,OLD.provider) IS DISTINCT FROM (NEW.owner_user_id,NEW.daemon_id,NEW.provider))
      EXECUTE FUNCTION invalidate_team_interaction_scope();
    DROP TRIGGER IF EXISTS team_history_binding ON collaboration_session_agent_bindings;
    CREATE TRIGGER team_history_binding AFTER UPDATE OF owner_user_id ON collaboration_session_agent_bindings FOR EACH ROW
      WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id) EXECUTE FUNCTION invalidate_team_interaction_scope();

    DO $$ DECLARE role_name text; schema_name text; fn text; BEGIN
      SELECT n.nspname INTO schema_name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.oid='team_interaction_changes'::regclass;
      FOREACH fn IN ARRAY ARRAY['track_team_interaction_item','track_team_interaction_link','track_team_interaction_attempt',
        'track_team_interaction_notice','track_team_interaction_source','invalidate_team_interaction_scope']
      LOOP
        EXECUTE format('ALTER FUNCTION %I.%I() SET search_path = pg_catalog,%I,pg_temp',schema_name,fn,schema_name);
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%I() FROM PUBLIC',schema_name,fn);
      END LOOP;
      FOR role_name IN SELECT r.rolname FROM pg_class c
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
        JOIN pg_roles r ON r.oid=a.grantee WHERE c.oid='team_private_interaction_links'::regclass
          AND a.privilege_type='SELECT' AND r.rolname<>current_user
      LOOP EXECUTE format('GRANT SELECT ON team_interaction_changes TO %I',role_name); END LOOP;
    END $$;
  `)
}

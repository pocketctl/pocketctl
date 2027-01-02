import { personalTeamBindingSQL } from '../team/personal-session-binding.js'
import type { AttentionInteractionCommand } from './types.js'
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
        WHERE user_id=owner_id AND kind IN ('approval','question') AND state NOT IN ('resolved','expired')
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

    -- Optional native revalidation is a separate, typed event. A repeated
    -- request, an active session or a tool result is never a grant. Codex's
    -- public request ID includes an unguessable per-broker instance salt.
    CREATE OR REPLACE FUNCTION attention_codex_request_status(
      sid text, source_id bigint, request_type text, src jsonb
    ) RETURNS text LANGUAGE plpgsql STABLE AS $$
    DECLARE
      origin text := NULLIF(src->>'turn_id','');
      request_key text := NULLIF(src->>'event_id','');
      rid text := NULLIF(src->>'request_id','');
      latest text;
      started bigint;
      ended bigint;
      blocked boolean;
    BEGIN
      IF rid IS NULL OR request_type NOT IN ('approval_request','question_request')
        OR COALESCE(src->>'agent_id','')<>'' OR src->>'actor_scope'='subagent'
        OR (src ? 'session_id' AND src->>'session_id' IS DISTINCT FROM sid)
      THEN RETURN 'unknown'; END IF;

      -- Never reinterpret an old deep link or a bare WS response as the
      -- newest request with the same public ID, even during projector lag.
      IF EXISTS (SELECT FROM events r WHERE r.session_id=sid AND r.id<>source_id
        AND r.event_type IN ('approval_request','question_request','approval_resolved','question_resolved')
        AND NOT r.owner_retired AND r.payload->>'request_id'=rid)
      THEN RETURN 'unknown'; END IF;

      -- A reattached Codex broker publishes a different public request ID.
      -- Correlation can revoke authority, never transfer a decision or create
      -- authority. Refuse the previous binding even before inbox projection.
      IF request_type='approval_request' AND rid LIKE 'codex:%' AND src ? 'approval_ref' THEN
        IF origin IS NULL OR COALESCE(src->>'approval_ref','') !~ '^[0-9a-f]{64}$'
          OR EXISTS (
            SELECT FROM events other
            WHERE other.session_id=sid AND NOT other.owner_retired
              AND other.id<>source_id AND other.event_type='approval_request'
              AND other.payload->>'turn_id'=origin
              AND other.payload->>'approval_ref'=src->>'approval_ref'
              AND (other.id>source_id OR EXISTS (
                SELECT FROM attention_items prior
                WHERE prior.session_id=sid AND prior.source_event_id=other.id
                  AND (prior.state IN ('submitting','result_unknown','resolved')
                    OR EXISTS (SELECT FROM attention_action_receipts receipt WHERE receipt.item_id=prior.item_id))
              ) OR EXISTS (
                SELECT FROM events outcome WHERE outcome.session_id=sid AND NOT outcome.owner_retired
                  AND outcome.event_type='approval_resolved'
                  AND outcome.payload->>'request_id'=other.payload->>'request_id'
                  AND outcome.payload->>'turn_id'=origin
              ))
          ) THEN RETURN 'unknown'; END IF;
      END IF;

      IF origin IS NULL THEN
        -- Compatibility for pre-turn providers only, with a single source
        -- and no conflicting lifecycle. Never strip a managed turn binding.
        IF request_key IS NOT NULL OR rid LIKE 'codex:%' OR EXISTS (
          SELECT FROM events t WHERE t.session_id=sid AND t.event_type='turn_status'
            AND NOT t.owner_retired AND COALESCE(t.payload->>'agent_id','')=''
            AND COALESCE(t.payload->>'actor_scope','')<>'subagent')
        THEN RETURN 'unknown'; END IF;
        RETURN 'current';
      END IF;
      IF request_key IS NULL THEN RETURN 'unknown'; END IF;

      SELECT max(t.id), bool_or(t.payload->>'turn_status' IN ('interrupted','abandoned','interrupt_requested'))
        INTO ended,blocked FROM events t
        WHERE t.session_id=sid AND t.event_type='turn_status' AND NOT t.owner_retired
          AND left(t.payload->>'turn_id',512)=left(origin,512) AND t.payload->>'turn_id'=origin
          AND t.payload->>'turn_status' IS DISTINCT FROM 'running'
          AND COALESCE(t.payload->>'actor_scope','')<>'subagent' AND COALESCE(t.payload->>'agent_id','')='';
      IF blocked THEN RETURN 'unknown'; END IF;

      SELECT t.id,t.payload->>'turn_id' INTO started,latest FROM events t
        WHERE t.session_id=sid AND t.event_type='turn_status' AND NOT t.owner_retired
          AND t.payload->>'turn_status'='running' AND t.payload->>'resync' IS DISTINCT FROM 'true'
          AND COALESCE(t.payload->>'agent_id','')='' AND COALESCE(t.payload->>'actor_scope','')<>'subagent'
        ORDER BY t.id DESC LIMIT 1;
      IF ended IS NULL AND (started IS NULL OR latest=origin) THEN RETURN 'current'; END IF;

      -- Independent source assertion for the *same* broker, event key,
      -- public request, kind and source turn, scoped to one successor.
      -- The current Codex transport does not emit this optional assertion.
      IF latest<>origin AND latest<>'' AND request_key=request_type||':'||rid AND rid LIKE 'codex:%'
        AND EXISTS (
          SELECT FROM events v WHERE v.session_id=sid AND NOT v.owner_retired
            AND v.id>greatest(source_id,ended,started)
            AND v.event_type=replace(request_type,'_request','_revalidated')
            AND v.payload->>'event_id'<>'' AND v.payload->>'request_id'=rid
            AND v.payload->>'session_id'=sid AND v.payload->>'source_event_id'=request_key
            AND v.payload->>'previous_turn_id'=origin AND v.payload->>'turn_id'=latest
            AND v.payload->>'resync' IS DISTINCT FROM 'true'
            AND COALESCE(v.payload->>'agent_id','')='' AND COALESCE(v.payload->>'actor_scope','')<>'subagent')
        AND NOT EXISTS (
          SELECT FROM events t WHERE t.session_id=sid AND NOT t.owner_retired AND t.event_type='turn_status'
            AND t.payload->>'turn_id'=latest AND t.payload->>'turn_status' IS DISTINCT FROM 'running'
            AND COALESCE(t.payload->>'agent_id','')='' AND COALESCE(t.payload->>'actor_scope','')<>'subagent')
      THEN RETURN 'verified:'||latest; END IF;
      RETURN 'unknown';
    END $$;

    -- Repair approvals created before lifecycle transitions were observed.
    WITH pending AS (
      SELECT DISTINCT i.user_id, CASE WHEN EXISTS (SELECT 1 FROM session_aliases WHERE old_session_id=i.session_id)
        THEN public.native_session_authority(i.session_id,i.user_id,i.daemon_id)->>'sessionId'
        ELSE i.session_id END AS session_id
      FROM attention_items i WHERE i.kind IN ('approval','question') AND i.state NOT IN ('resolved','expired')
    )
    SELECT expire_session_approvals(s.session_id,s.user_id,attention_approval_expiry_reason(s.status,s.archived_at))
      FROM pending JOIN sessions s USING(session_id,user_id)
      WHERE attention_approval_expiry_reason(s.status,s.archived_at) IS NOT NULL;

    WITH orphans AS (
      SELECT DISTINCT i.session_id,i.user_id FROM attention_items i WHERE i.kind IN ('approval','question')
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id=i.session_id)
        AND NOT EXISTS (SELECT 1 FROM session_aliases a WHERE a.old_session_id=i.session_id
          AND public.native_session_authority(i.session_id,i.user_id,i.daemon_id)->>'state'='current')
    )
    SELECT remove_session_attention_items(NULL,ARRAY[session_id]::varchar[],user_id) FROM orphans;
  `)
}

/** Use with an owned session s and its item i. A historical private item
 * remains private when its Team binding is no longer active. */
export const personalItemSQL = `(
  i.context->>'team_native_request' IS DISTINCT FROM 'true'
  AND NOT EXISTS (SELECT 1 FROM team_private_interaction_links l WHERE l.attention_item_id=i.item_id)
  AND NOT EXISTS (SELECT 1 FROM collaboration_events e WHERE e.native_source_event_id=i.source_event_id
    AND e.kind='status' AND e.content='waiting_owner')
  AND ${personalTeamBindingSQL} IS NULL
)`

// Authenticated Team callers hold their own admission locks. Recheck the
// binding, participant and exact call again on the Relay owning the socket.
const teamItemSQL = `EXISTS (
  SELECT 1 FROM collaboration_calls c
  JOIN collaboration_sessions g ON g.team_session_id=c.team_session_id AND g.state IN ('active','paused')
  JOIN collaboration_teams t ON t.team_id=g.team_id AND t.state='active'
  JOIN collaboration_session_agent_bindings b ON b.binding_id=c.binding_id AND b.team_session_id=g.team_session_id
    AND b.offer_id=c.offer_id AND b.state='active'
  JOIN team_agent_offers o ON o.offer_id=c.offer_id AND o.owner_user_id=b.owner_user_id AND o.state='active'
  JOIN collaboration_team_memberships m ON m.team_id=t.team_id AND m.user_id=o.owner_user_id AND m.state='active'
  JOIN collaboration_session_participants p ON p.team_session_id=g.team_session_id AND p.user_id=o.owner_user_id AND p.state='active'
  JOIN users u ON u.id=o.owner_user_id AND u.team_enabled
  WHERE c.native_session_id=i.session_id AND o.owner_user_id=i.user_id AND o.daemon_id=i.daemon_id
    AND c.finished_at IS NULL AND (
      EXISTS (SELECT 1 FROM team_private_interaction_links l WHERE l.attention_item_id=i.item_id
        AND l.call_id=c.call_id AND l.binding_id=c.binding_id AND l.owner_user_id=i.user_id)
      OR EXISTS (SELECT 1 FROM collaboration_events e WHERE e.native_source_event_id=i.source_event_id
        AND e.call_id=c.call_id AND e.kind='status' AND e.content='waiting_owner'))
  FOR SHARE OF c,g,t,b,o,m,p,u
)`

/** Compare to the native source, not just a possibly lagging projection.
 * Session, daemon and item rows are locked by both callers. */
export const requestTurnStateSQL = `CASE WHEN s.agent_type='codex'
  THEN attention_codex_request_status(e.session_id,e.id,e.event_type,e.payload)
  ELSE 'current' END`
export const requestTurnOpenSQL = `((${requestTurnStateSQL}) <> 'unknown')`

// Read projection only. Never persist a cancellation or invent a receipt
// from a turn marker. Keep submitting decisions bound to their real receipt.
export const presentedStateSQL = `CASE
  WHEN i.provider='codex' AND i.state IN ('open','snoozed') AND NOT EXISTS (
    SELECT FROM events e WHERE e.id=i.source_event_id AND e.session_id=i.session_id AND NOT e.owner_retired
      AND (e.user_id IS NULL OR e.user_id=i.user_id) AND e.event_type=i.kind||'_request'
      AND e.payload->>'request_id'=i.request_id AND e.payload->>'event_id' IS NOT DISTINCT FROM i.source_event_key
      AND ${requestTurnOpenSQL}
  ) THEN 'result_unknown' ELSE i.state END`

export const liveInteractionSQL = `(
  s.agent_type=i.provider AND s.session_id NOT LIKE 'app-review-demo-%'
  AND s.session_id NOT LIKE 'pending-%' AND s.content_state NOT IN ('deleting','deleted')
  AND NOT COALESCE(s.is_subagent,false) AND s.parent_session_id IS NULL AND s.sync_stopped_at IS NULL AND s.source IS DISTINCT FROM 'observer'
  AND s.control_mode IS DISTINCT FROM 'legacy_read_only'
  AND (s.agent_type NOT IN ('codex','opencode') OR s.control_mode='managed')
  AND attention_approval_expiry_reason(s.status,s.archived_at) IS NULL
  AND i.source_event_id>s.approval_closed_through_event_id
  AND EXISTS (SELECT 1 FROM events e WHERE e.id=i.source_event_id AND e.session_id=i.session_id
    AND NOT e.owner_retired AND (e.user_id IS NULL OR e.user_id=i.user_id)
    AND e.event_type=i.kind||'_request' AND e.payload->>'request_id'=i.request_id
    AND (i.provider<>'codex' OR e.payload->>'event_id' IS NOT DISTINCT FROM i.source_event_key) AND ${requestTurnOpenSQL})
  AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id=i.session_id AND e.id>i.source_event_id
    AND e.event_type IN (i.kind||'_request',i.kind||'_resolved') AND e.payload->>'request_id'=i.request_id)
  AND (i.expires_at IS NULL OR i.expires_at>clock_timestamp())
)`

export function interactionScopeSQL(personal: boolean) {
  return personal ? personalItemSQL : teamItemSQL
}

export async function lockPendingInboxInteraction(
  db: Pick<pg.PoolClient, 'query'>, userId: number, daemonId: string, command: AttentionInteractionCommand, registrationId?: string,
): Promise<boolean> {
  const { claim } = command
  if (!claim?.itemId || !claim.key || typeof claim.personal !== 'boolean') return false
  const approval = command.type === 'approval_response'
  const action = approval ? command.action : command.type === 'question_reject' ? 'reject' : 'answer'
  // The owner of the socket calls us inside a READ COMMITTED transaction.
  // Acquire the relevant rows before reading event history. A lock wait can
  // span another commit and the original statement's snapshot won't see it.
  const locked = await db.query(`SELECT 1 FROM sessions s JOIN daemons d USING (daemon_id,user_id)
    JOIN attention_items i USING (session_id,user_id,daemon_id)
    JOIN attention_action_receipts r ON r.user_id=i.user_id AND r.item_id=i.item_id AND r.idempotency_key=i.submission_key
    WHERE s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3 AND i.item_id=$4 AND i.submission_key=$5
    FOR SHARE OF s,d,i,r`, [userId,daemonId,command.session_id,claim.itemId,claim.key])
  if (!locked.rows.length) return false
  // A row lock can wait past the deadline. Re-evaluate the clock after
  // acquiring all locks, including when the conflicting writer rolled back.
  const result = await db.query(`WITH locked_interaction AS MATERIALIZED (
    SELECT i.expires_at,i.submission_deadline_at FROM sessions s
    JOIN daemons d USING (daemon_id,user_id)
    JOIN attention_items i USING (session_id,user_id,daemon_id)
    JOIN attention_action_receipts r ON r.user_id=i.user_id AND r.item_id=i.item_id
      AND r.idempotency_key=i.submission_key AND r.action_id=$6 AND r.status='accepted'
    WHERE s.user_id=$1 AND s.daemon_id=$2 AND s.session_id=$3 AND i.request_id=$4 AND i.kind=$5
      AND i.item_id=$7 AND i.submission_key=$8 AND i.state='submitting'
      AND r.response->>'source_event_id'=i.source_event_id::text
      AND (r.response->>'registration_id') IS NOT DISTINCT FROM d.registration_id
      AND ($10::text IS NULL OR d.registration_id=$10)
      AND r.response->>'scope'=$9 AND i.allowed_actions @> jsonb_build_array(jsonb_build_object('id',$6::text))
      AND ${interactionScopeSQL(claim.personal)} AND ${liveInteractionSQL}
      FOR SHARE OF s,d,i,r
    ) SELECT 1 FROM locked_interaction
      WHERE submission_deadline_at>clock_timestamp() AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
    [userId, daemonId, command.session_id, command.request_id, approval ? 'approval' : 'question', action,
      claim.itemId, claim.key, claim.personal ? 'personal' : 'team', registrationId ?? null])
  return result.rows.length > 0
}

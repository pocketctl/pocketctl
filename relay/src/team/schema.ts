import { initTeamChatSchema } from './chat-schema.js'
import { initApprovalHistorySchema } from './approval-history-schema.js'
import { initTeamNativeCallHistory } from './native-call-history-schema.js'
import {initGroupAssignmentSchema} from './group-assignment-schema.js'
import { initTeamTaskReadinessSchema } from './task-readiness-schema.js'
import { initTeamTemplateSchema } from './template-schema.js'
import { initTeamDeliveryMemorySchema } from './delivery-memory-schema.js'
import type pg from 'pg'
import { initGitProjectSchema } from './git-projects.js'
import { initTeamDeliverySchema } from './delivery-schema.js'
import { initTeamAccountLifecycleSchema } from './account-lifecycle-schema.js'
import { initTeamEvidenceSchema } from './evidence-schema.js'
import { initTeamPlanSchema } from './plan-schema.js'

export async function initTeamSchema(db: Pick<pg.Pool, 'query'>): Promise<void> {
  await db.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS collaboration_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS collaboration_teams (
      team_id TEXT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      creator_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dissolved')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      dissolved_at TIMESTAMPTZ
    );

    ALTER TABLE collaboration_teams ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

    CREATE TABLE IF NOT EXISTS collaboration_team_memberships (
      membership_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'left', 'removed')),
      revision BIGINT NOT NULL DEFAULT 1,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      UNIQUE (team_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collaboration_memberships_user
      ON collaboration_team_memberships(user_id, state, team_id);

    CREATE TABLE IF NOT EXISTS collaboration_team_invitations (
      invitation_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      invited_by_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      recipient_user_id INT REFERENCES users(id) ON DELETE CASCADE,
      recipient_email VARCHAR(255),
      state VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
      revision BIGINT NOT NULL DEFAULT 1,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ,
      CHECK (recipient_user_id IS NOT NULL OR recipient_email IS NOT NULL)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_pending_invitation_user
      ON collaboration_team_invitations(team_id, recipient_user_id)
      WHERE state = 'pending' AND recipient_user_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_pending_invitation_email
      ON collaboration_team_invitations(team_id, lower(recipient_email))
      WHERE state = 'pending' AND recipient_user_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_collaboration_invitations_recipient
      ON collaboration_team_invitations(recipient_user_id, state, created_at DESC);

    ALTER TABLE collaboration_team_memberships ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'viewer'));
    ALTER TABLE collaboration_team_invitations ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'viewer'));
    UPDATE collaboration_team_memberships m SET role = 'admin'
      FROM collaboration_teams t WHERE m.team_id = t.team_id AND m.user_id = t.creator_user_id AND m.role <> 'admin';
    CREATE TABLE IF NOT EXISTS collaboration_role_audit (
      id BIGSERIAL PRIMARY KEY, team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      membership_id TEXT NOT NULL, actor_user_id INT NOT NULL, previous_role VARCHAR(16) NOT NULL,
      role VARCHAR(16) NOT NULL, request_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS collaboration_team_daemon_bindings (
      daemon_id VARCHAR(64) PRIMARY KEY REFERENCES daemons(daemon_id) ON DELETE RESTRICT,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_collaboration_daemon_bindings_team
      ON collaboration_team_daemon_bindings(team_id, owner_user_id);

    CREATE TABLE IF NOT EXISTS team_memory_bindings (
      binding_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      owner_scope_kind TEXT NOT NULL CHECK (owner_scope_kind IN ('personal', 'team', 'organization')),
      owner_scope_id UUID NOT NULL,
      installation_id UUID NOT NULL REFERENCES extension_installations(installation_id) ON DELETE RESTRICT,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'removed')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_by_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_team_memory_binding_active
      ON team_memory_bindings(team_id) WHERE state = 'active';
    CREATE INDEX IF NOT EXISTS idx_team_memory_bindings_installation
      ON team_memory_bindings(installation_id, state, team_id);

    CREATE TABLE IF NOT EXISTS team_agent_offers (
      offer_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64) NOT NULL REFERENCES daemons(daemon_id) ON DELETE RESTRICT,
      provider VARCHAR(32) NOT NULL CHECK (provider IN ('codex', 'claude-code', 'dsh', 'agentteams')),
      runtime_profile_id TEXT,
      capability_revision BIGINT NOT NULL DEFAULT 1,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    );
    -- Upgrade existing installations as well as fresh schemas. One ALTER keeps
    -- replacement of the provider constraint atomic.
    ALTER TABLE team_agent_offers
      DROP CONSTRAINT IF EXISTS team_agent_offers_provider_check,
      ADD CONSTRAINT team_agent_offers_provider_check CHECK (provider IN ('codex', 'claude-code', 'dsh', 'agentteams'));
    ALTER TABLE team_agent_offers
      ADD COLUMN IF NOT EXISTS slot_kind TEXT NOT NULL DEFAULT 'default' CHECK (slot_kind IN ('default','role')),
      ADD COLUMN IF NOT EXISTS role_name TEXT,
      ADD COLUMN IF NOT EXISTS role_name_key TEXT,
      ADD COLUMN IF NOT EXISTS avatar_key TEXT,
      ADD COLUMN IF NOT EXISTS prompt_revision INT NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS team_agent_role_prompts (
      offer_id TEXT NOT NULL REFERENCES team_agent_offers(offer_id) ON DELETE CASCADE,
      revision INT NOT NULL, prompt TEXT NOT NULL, PRIMARY KEY (offer_id,revision)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_team_role_name ON team_agent_offers(team_id,role_name_key)
      WHERE state='active' AND role_name_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_team_agent_default_runtime
      ON team_agent_offers(team_id, owner_user_id, daemon_id, provider, COALESCE(runtime_profile_id, ''))
      WHERE state = 'active' AND slot_kind='default';
    DROP INDEX IF EXISTS uq_team_agent_offer_active_runtime;
    CREATE INDEX IF NOT EXISTS idx_team_agent_offers_team
      ON team_agent_offers(team_id, state, created_at);
    -- Live materialization must also see historical offers on this daemon.
    CREATE INDEX IF NOT EXISTS idx_team_agent_offers_daemon ON team_agent_offers(daemon_id);

    CREATE TABLE IF NOT EXISTS team_tasks (
      task_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      creator_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      title VARCHAR(240) NOT NULL,
      background TEXT NOT NULL DEFAULT '',
      state VARCHAR(24) NOT NULL DEFAULT 'open'
        CHECK (state IN ('open', 'in_progress', 'completed', 'archived', 'deleted')),
      previous_state VARCHAR(24)
        CHECK (previous_state IS NULL OR previous_state IN ('open', 'in_progress', 'completed')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at TIMESTAMPTZ,
      UNIQUE (task_id, team_id)
    );
    CREATE INDEX IF NOT EXISTS idx_team_tasks_team_state
      ON team_tasks(team_id, state, updated_at DESC);

    CREATE TABLE IF NOT EXISTS team_task_holders (
      task_id TEXT NOT NULL REFERENCES team_tasks(task_id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      released_at TIMESTAMPTZ,
      PRIMARY KEY (task_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS collaboration_sessions (
      team_session_id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES collaboration_teams(team_id) ON DELETE CASCADE,
      creator_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      task_id TEXT,
      title VARCHAR(240) NOT NULL,
      state VARCHAR(16) NOT NULL DEFAULT 'active'
        CHECK (state IN ('active', 'paused', 'ended', 'archived')),
      revision BIGINT NOT NULL DEFAULT 1,
      latest_event_seq BIGINT NOT NULL DEFAULT 0,
      current_context_version BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (team_session_id, team_id),
      FOREIGN KEY (task_id, team_id) REFERENCES team_tasks(task_id, team_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collaboration_sessions_task
      ON collaboration_sessions(task_id) WHERE task_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS collaboration_session_participants (
      participant_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'removed')),
      revision BIGINT NOT NULL DEFAULT 1,
      added_by_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_at TIMESTAMPTZ,
      UNIQUE (team_session_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collaboration_participants_user
      ON collaboration_session_participants(user_id, state, team_session_id);

    CREATE TABLE IF NOT EXISTS collaboration_session_agent_bindings (
      binding_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      offer_id TEXT NOT NULL REFERENCES team_agent_offers(offer_id) ON DELETE RESTRICT,
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      native_session_id VARCHAR(64),
      state VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'removed', 'unavailable')),
      revision BIGINT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_active_session_offer
      ON collaboration_session_agent_bindings(team_session_id, offer_id) WHERE state = 'active';
    CREATE INDEX IF NOT EXISTS idx_collaboration_session_bindings_offer
      ON collaboration_session_agent_bindings(offer_id, state);

    CREATE TABLE IF NOT EXISTS collaboration_context_versions (
      context_version_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      version BIGINT NOT NULL,
      revision BIGINT NOT NULL,
      goal TEXT NOT NULL,
      consensus JSONB NOT NULL DEFAULT '[]'::jsonb,
      open_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
      context_references JSONB NOT NULL DEFAULT '[]'::jsonb,
      content_hash CHAR(64) NOT NULL,
      created_by_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (team_session_id, version)
    );
    -- Restoring an earlier body is a new immutable version. Content hashes
    -- verify snapshot contents; request IDs, not hashes, deduplicate writes.
    -- Also upgrade existing installations without changing their history.
    ALTER TABLE collaboration_context_versions
      DROP CONSTRAINT IF EXISTS collaboration_context_versions_team_session_id_content_hash_key;
    CREATE INDEX IF NOT EXISTS idx_collaboration_context_session
      ON collaboration_context_versions(team_session_id, version DESC);

    CREATE TABLE IF NOT EXISTS collaboration_events (
      event_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      event_seq BIGINT NOT NULL,
      kind VARCHAR(24) NOT NULL CHECK (kind IN ('member_message', 'agent_message', 'status', 'context', 'run', 'system')),
      author_user_id INT REFERENCES users(id) ON DELETE SET NULL,
      author_offer_id TEXT REFERENCES team_agent_offers(offer_id) ON DELETE SET NULL,
      target_mode VARCHAR(16) CONSTRAINT collaboration_events_target_mode_v3 CHECK (target_mode IN ('offers', 'all', 'discussion', 'readonly_offer', 'session_default')),
      target_offer_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      reference_event_id TEXT REFERENCES collaboration_events(event_id) ON DELETE SET NULL,
      reference_event_seq BIGINT,
      context_version BIGINT,
      call_id TEXT,
      content TEXT NOT NULL,
      request_id VARCHAR(128),
      request_hash CHAR(64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (team_session_id, event_seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_member_event_request
      ON collaboration_events(team_session_id, author_user_id, request_id)
      WHERE author_user_id IS NOT NULL AND request_id IS NOT NULL;
    -- UNIQUE(team_session_id,event_seq) also serves ordered replay reads.

    CREATE TABLE IF NOT EXISTS collaboration_runs (
      run_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      initiator_user_id INT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      coordinator_offer_id TEXT NOT NULL REFERENCES team_agent_offers(offer_id) ON DELETE RESTRICT,
      context_version BIGINT NOT NULL,
      state VARCHAR(24) NOT NULL DEFAULT 'ready'
        CHECK (state IN ('ready', 'running', 'waiting_input', 'blocked', 'paused', 'completed', 'failed', 'cancelled')),
      stop_requested BOOLEAN NOT NULL DEFAULT false,
      budget JSONB NOT NULL,
      calls_used INT NOT NULL DEFAULT 0,
      next_step INT NOT NULL DEFAULT 1,
      processed_call_step INT NOT NULL DEFAULT 0,
      revision BIGINT NOT NULL DEFAULT 1,
      waiting_question TEXT,
      terminal_reason TEXT,
      started_at TIMESTAMPTZ,
      deadline_at TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ,
      lease_owner TEXT,
      lease_token BIGINT NOT NULL DEFAULT 0,
      lease_expires_at TIMESTAMPTZ,
      next_wake_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_active_run_session
      ON collaboration_runs(team_session_id)
      WHERE state IN ('ready', 'running', 'waiting_input', 'blocked', 'paused');
    CREATE INDEX IF NOT EXISTS idx_collaboration_runs_worker
      ON collaboration_runs(next_wake_at, created_at)
      WHERE state IN ('ready', 'running') OR stop_requested;

    CREATE TABLE IF NOT EXISTS collaboration_calls (
      call_id TEXT PRIMARY KEY,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      run_id TEXT REFERENCES collaboration_runs(run_id) ON DELETE CASCADE,
      run_step INT,
      run_role VARCHAR(16) CHECK (run_role IS NULL OR run_role IN ('coordinator', 'worker')),
      event_id TEXT NOT NULL REFERENCES collaboration_events(event_id) ON DELETE CASCADE,
      offer_id TEXT NOT NULL REFERENCES team_agent_offers(offer_id) ON DELETE RESTRICT,
      binding_id TEXT REFERENCES collaboration_session_agent_bindings(binding_id) ON DELETE RESTRICT,
      native_session_id VARCHAR(64),
      provider_request_id TEXT,
      operation VARCHAR(16) CHECK (operation IS NULL OR operation IN ('create', 'message')),
      binding_revision BIGINT,
      offer_revision BIGINT,
      quota_reservation_id UUID,
      context_snapshot_hash CHAR(64),
      history_through_event_seq BIGINT NOT NULL DEFAULT 0,
      context_version BIGINT NOT NULL DEFAULT 0,
      state VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'dispatched', 'accepted', 'completed', 'failed', 'blocked', 'cancelled', 'uncertain')),
      outcome TEXT,
      dispatched_at TIMESTAMPTZ,
      accepted_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (event_id, offer_id)
    );
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS team_sync_paused_at TIMESTAMPTZ;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS team_pause_request TEXT;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS team_pause_sent_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_team_idle_by_host ON sessions(daemon_id,session_id)
      WHERE (status='idle' OR team_pause_request IS NOT NULL) AND sync_stopped_at IS NULL AND team_sync_paused_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_team_native_finish ON collaboration_calls(native_session_id,finished_at DESC) WHERE native_session_id IS NOT NULL;
    ALTER TABLE collaboration_runs ADD COLUMN IF NOT EXISTS strategy TEXT, ADD COLUMN IF NOT EXISTS topic TEXT;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS role_snapshot JSONB;
    ALTER TABLE collaboration_events ADD COLUMN IF NOT EXISTS author_role JSONB;
    -- Every call producer (including tasks and scheduled runs) freezes the same identity.
    CREATE OR REPLACE FUNCTION freeze_team_role() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      SELECT CASE WHEN role_name IS NOT NULL THEN jsonb_build_object(
        'name',role_name,'avatar',avatar_key,'revision',prompt_revision) END
      INTO NEW.role_snapshot FROM team_agent_offers WHERE offer_id=NEW.offer_id FOR SHARE;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS freeze_team_role ON collaboration_calls;
    CREATE TRIGGER freeze_team_role BEFORE INSERT ON collaboration_calls
      FOR EACH ROW EXECUTE FUNCTION freeze_team_role();
    CREATE OR REPLACE FUNCTION project_team_role() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      SELECT role_snapshot INTO NEW.author_role FROM collaboration_calls
        WHERE call_id=NEW.call_id AND offer_id=NEW.author_offer_id;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS project_team_role ON collaboration_events;
    CREATE TRIGGER project_team_role BEFORE INSERT ON collaboration_events
      FOR EACH ROW WHEN (NEW.author_offer_id IS NOT NULL) EXECUTE FUNCTION project_team_role();
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS quota_retry_at TIMESTAMPTZ;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS quota_waited_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_collaboration_calls_running ON collaboration_calls(team_session_id,binding_id)
      WHERE state IN ('accepted','dispatched','uncertain');
    CREATE INDEX IF NOT EXISTS idx_collaboration_calls_queue ON collaboration_calls(binding_id,created_at,call_id)
      WHERE state='pending';
    CREATE INDEX IF NOT EXISTS idx_collaboration_calls_pending
      ON collaboration_calls(state, created_at) WHERE state = 'pending';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_run_step
      ON collaboration_calls(run_id, run_step) WHERE run_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_active_binding_call
      ON collaboration_calls(binding_id)
      WHERE binding_id IS NOT NULL AND state IN ('dispatched', 'accepted', 'uncertain');

    CREATE TABLE IF NOT EXISTS collaboration_context_deliveries (
      delivery_id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL UNIQUE REFERENCES collaboration_calls(call_id) ON DELETE CASCADE,
      binding_id TEXT NOT NULL REFERENCES collaboration_session_agent_bindings(binding_id) ON DELETE RESTRICT,
      context_version BIGINT NOT NULL,
      content_hash CHAR(64) NOT NULL,
      history_through_event_seq BIGINT NOT NULL,
      payload_hash CHAR(64) NOT NULL,
      payload_bytes INT NOT NULL,
      truncated BOOLEAN NOT NULL DEFAULT false,
      state VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'dispatched', 'accepted', 'failed', 'uncertain')),
      outcome TEXT,
      dispatched_at TIMESTAMPTZ,
      receipt_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS collaboration_team_idempotency (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      operation VARCHAR(256) NOT NULL,
      request_id VARCHAR(128) NOT NULL,
      request_hash CHAR(64) NOT NULL,
      response JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, operation, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collaboration_team_idempotency_created
      ON collaboration_team_idempotency(created_at);
  `)
  await db.query(`
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS binding_id TEXT REFERENCES collaboration_session_agent_bindings(binding_id) ON DELETE RESTRICT;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS run_step INT;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS run_role VARCHAR(16);
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS operation VARCHAR(16);
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS codex_fresh_thread BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS previous_native_session_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_collaboration_calls_fresh_handoff
      ON collaboration_calls(binding_id,previous_native_session_id)
      WHERE codex_fresh_thread AND native_session_id IS NOT NULL;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS binding_revision BIGINT;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS offer_revision BIGINT;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS quota_reservation_id UUID;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS context_snapshot_hash CHAR(64);
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS history_through_event_seq BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
    ALTER TABLE collaboration_calls ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_active_binding_call
      ON collaboration_calls(binding_id)
      WHERE binding_id IS NOT NULL AND state IN ('dispatched', 'accepted', 'uncertain');
    CREATE UNIQUE INDEX IF NOT EXISTS uq_collaboration_run_step
      ON collaboration_calls(run_id, run_step) WHERE run_id IS NOT NULL;
    ALTER TABLE collaboration_team_idempotency
      ALTER COLUMN operation TYPE VARCHAR(256);
    -- Old Run and Context writers copied derived request IDs into the direct-message
    -- namespace. The authoritative operation receipt identifies exactly those
    -- events; do not infer their origin from a user-controlled ID prefix.
    -- Preserve events and cached responses, freeing only the internal key.
    UPDATE collaboration_events event SET request_id = NULL
      FROM collaboration_team_idempotency receipt
      WHERE receipt.user_id = event.author_user_id
        AND (receipt.operation LIKE 'team.run.%' OR receipt.operation LIKE 'team.context.create:%')
        AND receipt.response->'event'->>'id' = event.event_id
        AND event.request_id IS NOT NULL;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'collaboration_calls_run_id_fkey') THEN
        ALTER TABLE collaboration_calls ADD CONSTRAINT collaboration_calls_run_id_fkey
          FOREIGN KEY (run_id) REFERENCES collaboration_runs(run_id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'collaboration_calls_run_role_check') THEN
        ALTER TABLE collaboration_calls ADD CONSTRAINT collaboration_calls_run_role_check
          CHECK (run_role IS NULL OR run_role IN ('coordinator', 'worker'));
      END IF;
    END $$
  `)
  // Additive v2 migration: old bindings remain unresolved and old calls/runs
  // retain their exact execution contract. Application rollback keeps data.
  await db.query(`
    ALTER TABLE collaboration_session_agent_bindings
      ADD COLUMN IF NOT EXISTS config_updated_by_user_id INT REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS config_mode VARCHAR(16) NOT NULL DEFAULT 'default' CHECK (config_mode IN ('default','custom')),
      ADD COLUMN IF NOT EXISTS default_snapshot JSONB,
      ADD COLUMN IF NOT EXISTS config_override JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS requested_config JSONB,
      ADD COLUMN IF NOT EXISTS applied_config JSONB,
      ADD COLUMN IF NOT EXISTS config_revision BIGINT NOT NULL DEFAULT 1 CHECK (config_revision > 0),
      ADD COLUMN IF NOT EXISTS applied_revision BIGINT,
      ADD COLUMN IF NOT EXISTS applied_call_event_seq BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS config_capability_revision TEXT,
      ADD COLUMN IF NOT EXISTS config_status VARCHAR(16) NOT NULL DEFAULT 'unresolved' CHECK (config_status IN ('unresolved','pending','applied','rejected'));
    ALTER TABLE collaboration_sessions
      ADD COLUMN IF NOT EXISTS round_budget INT NOT NULL DEFAULT 3 CHECK (round_budget BETWEEN 1 AND 1000),
      ADD COLUMN IF NOT EXISTS rounds_used INT NOT NULL DEFAULT 0 CHECK (rounds_used >= 0),
      ADD COLUMN IF NOT EXISTS auto_reply BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS collaboration_session_preferences (
      user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      auto_reply BOOLEAN NOT NULL
    );
    ALTER TABLE collaboration_sessions ADD COLUMN IF NOT EXISTS retained_after_seq BIGINT NOT NULL DEFAULT 0 CHECK (retained_after_seq >= 0);
    ALTER TABLE collaboration_calls
      ADD COLUMN IF NOT EXISTS task_id TEXT REFERENCES team_tasks(task_id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS requested_config JSONB,
      ADD COLUMN IF NOT EXISTS config_revision BIGINT,
      ADD COLUMN IF NOT EXISTS config_hash CHAR(64),
      ADD COLUMN IF NOT EXISTS applied_config JSONB,
      ADD COLUMN IF NOT EXISTS applied_config_hash CHAR(64),
      ADD COLUMN IF NOT EXISTS execution_mode VARCHAR(16) CHECK (execution_mode IN ('discussion','review','execute'));
    ALTER TABLE team_agent_offers ADD COLUMN IF NOT EXISTS config_policy JSONB NOT NULL DEFAULT '{"overridable_fields":[]}'::jsonb;
    ALTER TABLE team_agent_offers ADD COLUMN IF NOT EXISTS config_policy_revision BIGINT NOT NULL DEFAULT 1;
    ALTER TABLE collaboration_runs
      ADD COLUMN IF NOT EXISTS mode VARCHAR(16) CHECK (mode IN ('discussion','review','execute')),
      ADD COLUMN IF NOT EXISTS participant_offer_ids JSONB,
      ADD COLUMN IF NOT EXISTS input_through_event_seq BIGINT,
      ADD COLUMN IF NOT EXISTS participant_configs JSONB,
      ADD COLUMN IF NOT EXISTS max_rounds INT CHECK (max_rounds > 0),
      ADD COLUMN IF NOT EXISTS rounds_used INT NOT NULL DEFAULT 0 CHECK (rounds_used >= 0),
      ADD COLUMN IF NOT EXISTS no_progress_count INT NOT NULL DEFAULT 0 CHECK (no_progress_count >= 0),
      ADD COLUMN IF NOT EXISTS progress_hash CHAR(64),
      ADD COLUMN IF NOT EXISTS progress_snapshot JSONB,
      ADD COLUMN IF NOT EXISTS structured_result JSONB;
    CREATE TABLE IF NOT EXISTS team_event_journal (
      journal_seq BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE REFERENCES collaboration_events(event_id) ON DELETE CASCADE,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_team_event_journal_session ON team_event_journal(team_session_id,journal_seq);
    CREATE TABLE IF NOT EXISTS team_event_cursors (
      node_id TEXT PRIMARY KEY,
      journal_seq BIGINT NOT NULL DEFAULT 0 CHECK (journal_seq >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS team_read_positions (
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_seq BIGINT NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(team_session_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_team_private_pending_native ON attention_items(session_id,request_id,item_id) WHERE context->>'team_native_request'='true' AND state IN ('open','snoozed','submitting','result_unknown');
    CREATE TABLE IF NOT EXISTS team_private_command_outbox (
      command_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64) NOT NULL REFERENCES daemons(daemon_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      command JSONB NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','expired')),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW()+INTERVAL '30 seconds',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(owner_user_id,session_id,request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_team_private_commands_pending ON team_private_command_outbox(daemon_id,created_at) WHERE state='pending';
    CREATE TABLE IF NOT EXISTS team_private_interaction_links (
      attention_item_id UUID PRIMARY KEY REFERENCES attention_items(item_id) ON DELETE CASCADE,
      team_session_id TEXT NOT NULL REFERENCES collaboration_sessions(team_session_id) ON DELETE CASCADE,
      binding_id TEXT NOT NULL REFERENCES collaboration_session_agent_bindings(binding_id) ON DELETE RESTRICT,
      call_id TEXT NOT NULL REFERENCES collaboration_calls(call_id) ON DELETE CASCADE,
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_team_private_interaction_owner ON team_private_interaction_links(owner_user_id,team_session_id);
    CREATE TABLE IF NOT EXISTS team_call_approval_policies (
      call_id TEXT PRIMARY KEY REFERENCES collaboration_calls(call_id) ON DELETE CASCADE,
      owner_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision INT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('off','all','search')),
      scope_key TEXT NOT NULL,
      remaining INT, expires_at TIMESTAMPTZ,
      last_scan TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_team_auto_approval_scan ON team_call_approval_policies(last_scan) WHERE mode <> 'off';
    CREATE TABLE IF NOT EXISTS team_call_approval_attempts (
      item_id UUID PRIMARY KEY REFERENCES attention_items(item_id) ON DELETE CASCADE,
      call_id TEXT NOT NULL REFERENCES collaboration_calls(call_id) ON DELETE CASCADE,
      policy_revision INT NOT NULL,
      action_key UUID NOT NULL DEFAULT gen_random_uuid(),
      item_revision INT NOT NULL,
      state TEXT NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','sent','skipped','failed'))
    );
    CREATE INDEX IF NOT EXISTS idx_team_auto_approval_call ON team_call_approval_attempts(call_id,policy_revision,state);
    -- Existing shared installations run migrations with a separate role.
    -- Carry over the Relay writer's approval permissions for the new tables.
    DO $approval_roles$ DECLARE writer TEXT; BEGIN
      FOR writer IN
        SELECT DISTINCT r.rolname FROM pg_class c
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
        JOIN pg_roles r ON r.oid=a.grantee
        WHERE c.oid='team_private_interaction_links'::regclass AND a.privilege_type='INSERT'
          AND r.rolname<>current_user
          AND has_table_privilege(r.oid,to_regclass('attention_action_receipts'),'INSERT')
          AND has_table_privilege(r.oid,to_regclass('attention_items'),'UPDATE')
      LOOP
        EXECUTE format('GRANT SELECT,INSERT,UPDATE ON team_call_approval_policies,team_call_approval_attempts TO %I',writer);
      END LOOP;
    END $approval_roles$;
    -- A trigger covers every event writer, including native projection and Run
    -- workers. No private payload or fabricated ingress inbox enters this log.
    CREATE OR REPLACE FUNCTION journal_team_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- Serialize journal allocation through commit. A bare BIGSERIAL allows
      -- transaction 12 to commit before 11, making a polling cursor skip 11.
      PERFORM pg_advisory_xact_lock(873621054);
      INSERT INTO team_event_journal(event_id,team_session_id) VALUES (NEW.event_id,NEW.team_session_id);
      PERFORM pg_notify('team_events', NEW.team_session_id);
      RETURN NEW;
    END $$;
    -- PostgreSQL 12/13 do not support CREATE OR REPLACE TRIGGER. Startup
    -- holds the schema advisory lock; both statements share this transaction.
    DROP TRIGGER IF EXISTS team_event_journal_append ON collaboration_events;
    CREATE TRIGGER team_event_journal_append AFTER INSERT ON collaboration_events
      FOR EACH ROW EXECUTE FUNCTION journal_team_event();
  `)

  // Existing installations have the original inline CHECK. Replace it once.
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='collaboration_events'::regclass
      AND conname='collaboration_events_target_mode_v3') THEN
      ALTER TABLE collaboration_events DROP CONSTRAINT IF EXISTS collaboration_events_target_mode_v2;
      ALTER TABLE collaboration_events DROP CONSTRAINT IF EXISTS collaboration_events_target_mode_check;
      ALTER TABLE collaboration_events ADD CONSTRAINT collaboration_events_target_mode_v3
        CHECK (target_mode IN ('offers', 'all', 'discussion', 'readonly_offer', 'session_default'));
    END IF;
  END $$`)

  // Keep attribution after the short-lived transport inbox is pruned. The
  // source FK is private metadata, never part of the shared event view.
  await db.query(`ALTER TABLE collaboration_events ADD COLUMN IF NOT EXISTS native_source_event_id BIGINT REFERENCES events(id) ON DELETE SET NULL`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_collaboration_events_native_source ON collaboration_events(native_source_event_id)`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_collaboration_events_approval_notice
    ON collaboration_events(team_session_id,event_seq DESC)
    WHERE kind='status' AND content='waiting_owner' AND native_source_event_id IS NOT NULL`)
  await db.query(`WITH exact_links AS (
    SELECT e.event_id,MIN(i.materialized_event_id) source_id
    FROM collaboration_events e JOIN collaboration_calls c ON c.call_id=e.call_id
    JOIN team_agent_offers o ON o.offer_id=c.offer_id
    JOIN event_inbox i ON i.daemon_id=o.daemon_id AND i.user_id=o.owner_user_id
      AND i.session_id=c.native_session_id
      AND ((e.kind='agent_message' AND i.event_type='agent_text')
        OR (e.kind='status' AND e.content='waiting_owner' AND i.event_type='approval_request'))
      AND e.request_id='transport:'||i.daemon_id||':'||i.daemon_generation||':'||i.seq
    JOIN events source ON source.id=i.materialized_event_id AND source.session_id=c.native_session_id
      AND source.event_type=i.event_type
    WHERE e.native_source_event_id IS NULL
    GROUP BY e.event_id HAVING count(DISTINCT i.materialized_event_id)=1
  ) UPDATE collaboration_events e SET native_source_event_id=l.source_id
    FROM exact_links l WHERE e.event_id=l.event_id AND e.native_source_event_id IS NULL`)

  await initTeamDeliverySchema(db)
  await initTeamAccountLifecycleSchema(db)
  await initTeamDeliveryMemorySchema(db)
  await initTeamPlanSchema(db)
  await initGroupAssignmentSchema(db)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_team_binding_active_native
    ON collaboration_session_agent_bindings(native_session_id,owner_user_id) WHERE state='active' AND native_session_id IS NOT NULL`)
  await db.query(`CREATE INDEX IF NOT EXISTS idx_team_code_call_native
    ON collaboration_calls(native_session_id) WHERE code_workspace IS NOT NULL AND native_session_id IS NOT NULL`)
  await initTeamTemplateSchema(db)
  await initTeamChatSchema(db)
  await initTeamNativeCallHistory(db)
  await initTeamEvidenceSchema(db)
  await initTeamTaskReadinessSchema(db)
  await initGitProjectSchema(db)
  await initApprovalHistorySchema(db)
}

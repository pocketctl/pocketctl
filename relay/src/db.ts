import {retryAdmission} from './ingress/transient.js'
import { receiptIdentity } from './ingress/event-policy.js'
import { initQuotaPolicy } from './quota-policy.js';
import { LEGACY_LOCAL_SESSION } from './legacy-session.js';
import { initSessionWatchSchema } from './session-watch/schema.js';
import { eventIngressDigests, subagentUsageDigests } from '@pocketctl/session-source';
import { prepareChatIndexes } from './team/chat-schema.js'
import {prepareApprovalIndexes} from './team/approval-history-indexes.js'
import { visibleDesktopSession, visibleSubagent } from './session-lifecycle/visibility.js'
import {consolidatePersonalUsage} from './usage-analytics/machine-consolidation.js';
import {initUsageTeamHistory} from './usage-analytics/team-history.js';
import { assertUsageCallWriterSchema, initUsageAnalyticsSchema } from './usage-analytics/schema.js';
import { initHistorySchema } from './usage-analytics/history-schema.js';
import {assertNativeInputStartCompatible,installNativeInputStart} from './shared-source/input-start.js'
import {initNativeSessionAliasSchema,assertNativeRetirementUpgradeInput} from './session-alias/schema.js';
import {installRelaySchemaContract} from './schema-runtime.js';
import { initMessageQueueSchema } from './session-message-queue/schema.js';
import { recordRegistration } from './platform-statistics/facts.js';
import {initMaintenanceSummarySchema} from './session-lifecycle/maintenance-summary.js';
import { initSessionShareSchema } from './session-share/store.js';
import { initPreferenceSchema } from './user-preferences.js';
import pg from 'pg';
import { revokeTeamAccount } from './team/account-lifecycle.js';
import { createHash } from 'crypto';
import type { SupportedLanguage } from './config/language.js';
import { sanitizeJSONBPayload } from './jsonb-payload.js';
import { initDurableIngressSchema } from './schema/durable-ingress.js';
import { reviewNoteSchema } from './agent-integration/review-notes.js';
import { personalIMSchema } from './agent-integration/im-repository.js';
import { initAttentionInboxSchema } from './attention-inbox/schema.js';
import { initApprovalLifecycleSchema } from './attention-inbox/approval-lifecycle.js';
import { initExtensionSchema } from './extensions/schema.js';
import { initSessionDocumentSchema } from './session-documents/schema.js';
import { initSessionFileSchema } from './session-files/schema.js';
import { initSessionOrganizationSchema } from './session-organization/schema.js';
import { initSessionLifecycleSchema } from './session-lifecycle/schema.js';
import { initSessionHistoryBodySchema } from './session-history/schema.js';
import { observeReplayScan } from './metrics.js';
import { EVENT_BODY_COLUMNS, historySessionSQL, hydratePostgresEventRows } from './session-history/postgres-reader.js';
import { initArchiveObjectJobSchema } from './session-archive/object-job-schema.js';
import { initSessionDocumentBodySchema } from './session-documents/body-schema.js';
import { initSessionUsageRetentionSchema, retainSessionUsageInTransaction, revokeOrDeferSessionUsage, captureUsageBeforePurge, retainedUsageDaysSQL } from './session-lifecycle/usage-retention.js';
import { initAttentionNotificationSchema } from './attention-inbox/notification-schema.js';
import { initLifecycleResumeSchema } from './session-lifecycle/resume-schema.js';
import {detachUnacknowledgedSessionReceipts, purgeInboxScope, purgeOutboxScope} from './session-lifecycle/purge-pages.js';
import {lockPurgeIngress} from './ingress/deleted-sessions.js';
import { initLifecycleDeletionSchema } from './session-lifecycle/deletion-schema.js';
import { initLifecycleDependencyFenceSchema } from './session-lifecycle/dependency-fence-schema.js';
import { initTeamSchema } from './team/schema.js';
import { extensionModeFromEnv } from './extensions/config.js';
import type { ExtensionMode } from './extensions/types.js';
import {
  extensionJournalEligibility,
  ExtensionJournalOwnerMissingError,
  type ExtensionJournalSink,
} from './extensions/journal.js';
import {
  isObserverAgentType,
  OBSERVER_READ_ONLY_CODE,
} from './session-observer-policy.js';
import type { DaemonSessionAccess, DaemonSessionPolicy } from './materialization/types.js';
import {
  CODE_HMAC_LENGTH,
  CODE_TTL_MS,
  FAILURE_WINDOW_MS,
  LOCKOUT_MS,
  MAX_VERIFY_ATTEMPTS,
  SEND_COOLDOWN_MS,
  digestEquals,
  type EmailChallengePurpose,
} from './config/verification.js';
import {
  countReplayLogicalItems,
  findCompleteForwardReplayBoundary,
  BackwardReplayScan,
  hasOpenForwardReplayStreams,
  hasOpenReplayStreams,
} from './replay-page.js';
const { Pool } = pg;

export interface DBConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  connectionTimeoutMillis?: number;
}

export interface PoolOptions {
  name?: string;
  max?: number;
  min?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMillis?: number;
}

export function createPool(config: DBConfig, options: PoolOptions = {}): pg.Pool {
  const requested = options.connectionTimeoutMillis ?? config.connectionTimeoutMillis
    ?? Number.parseInt(process.env.DB_CONNECTION_TIMEOUT_MS || '5000', 10);
  const connectionTimeoutMillis = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(60_000, Math.trunc(requested)))
    : 5_000;
  return new Pool({
    ...config,
    connectionTimeoutMillis,
    ...(options.min === undefined ? {} : { min: options.min }),
    ...(options.max === undefined ? {} : { max: options.max }),
    ...(options.name === undefined ? {} : { application_name: `pocketctl-relay-${options.name}` }),
    ...(options.statementTimeoutMillis === undefined ? {} : { statement_timeout: options.statementTimeoutMillis }),
  });
}

export async function initDB(pool: pg.Pool): Promise<void> {
  // PostgreSQL's IF NOT EXISTS checks are not sufficient for two fresh Relay
  // instances racing to create the same relation: both can reach the system
  // catalog insert and one will fail with a duplicate-key error. Keep the
  // complete schema bootstrap/upgrade on one connection under a database-wide
  // transaction lock so fresh installs and legacy upgrades are both serial.
  if (typeof pool.connect === 'function') {
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = await pool.connect();
      let retry = false;
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('pocketctl-schema-init-v1'))`);
        await prepareChatIndexes(client);
        await prepareApprovalIndexes(client);
        await assertNativeInputStartCompatible({query:client.query.bind(client)} as pg.Pool);
        await assertNativeRetirementUpgradeInput({query:client.query.bind(client)} as pg.Pool);
        await initDBUnlocked({ query: client.query.bind(client) } as pg.Pool);
        await installRelaySchemaContract({query:client.query.bind(client)} as pg.Pool);
        await client.query('COMMIT');
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve the schema initialization failure.
        }
        // Another already-running Relay/Worker can hold business locks in a
        // different order from bootstrap DDL. PostgreSQL aborts this whole
        // transaction on deadlock, so retry from BEGIN on a fresh client only
        // for that recoverable conflict; permanent schema errors remain fatal.
        if ((error as { code?: string })?.code !== '40P01' || attempt === 2) throw error;
        retry = true;
      } finally {
        client.release();
      }
      if (!retry) return;
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
    return;
  }
  // Lightweight unit-test doubles historically implement query only.
  await assertNativeInputStartCompatible(pool);
  await assertNativeRetirementUpgradeInput(pool);
  await initDBUnlocked(pool);
  await installRelaySchemaContract(pool);
}

import { daemonUpdateSchema } from "./daemon-update/schema.js";

async function initDBUnlocked(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daemons (
      id SERIAL PRIMARY KEY,
      daemon_id VARCHAR(64) UNIQUE NOT NULL,
      hostname VARCHAR(255),
      agents JSONB DEFAULT '[]',
      status VARCHAR(32) DEFAULT 'offline',
      last_heartbeat TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ${daemonUpdateSchema}
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      session_id VARCHAR(64) UNIQUE NOT NULL,
      daemon_id VARCHAR(64) REFERENCES daemons(daemon_id),
      agent_type VARCHAR(64),
      cwd TEXT,
      title TEXT,
      source VARCHAR(16) DEFAULT 'daemon',
      status VARCHAR(32) DEFAULT 'running',
      control_mode VARCHAR(32),
      capabilities JSONB,
      codex_home_id VARCHAR(64),
      codex_home_label TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY,
      session_id VARCHAR(64) NOT NULL,
      event_type VARCHAR(64) NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_daemon ON sessions(daemon_id);
    CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id, id);
    CREATE TABLE IF NOT EXISTS session_history_read_audit (
      id BIGSERIAL PRIMARY KEY,
      user_id INT,
      daemon_id VARCHAR(64) NOT NULL,
      source_session_id VARCHAR(64) NOT NULL,
      target_session_id VARCHAR(64) NOT NULL,
      outcome VARCHAR(32) NOT NULL,
      snapshot_max_event_id BIGINT,
      message_count INT NOT NULL DEFAULT 0,
      response_bytes INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_session_history_read_audit_user_created
      ON session_history_read_audit(user_id, created_at DESC);
  `);
  // Migration: add event_hash for deduplication
  await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS event_hash VARCHAR(32)`);
  // Durable post-insert effect ledger. The marker lives on the event row so
  // event insertion and `pending` creation are one atomic SQL statement.
  await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS effect_status VARCHAR(16) NOT NULL DEFAULT 'none'`);
  await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS effect_step INT NOT NULL DEFAULT 0`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_dedup ON events(session_id, event_hash)`);
  // Migration: add title and source columns to existing sessions table
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title TEXT`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title_source TEXT`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title_source_updated_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS source VARCHAR(16) DEFAULT 'daemon'`);
  // OpenCode's runtime agent (build/plan/...) is independent from agent_type.
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS active_agent VARCHAR(128)`);
  // Managed OpenCode control is an explicit daemon claim. Keep control_mode
  // nullable so historical rows remain safely distinguishable from managed.
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS control_mode VARCHAR(32)`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS capabilities JSONB`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS codex_home_id VARCHAR(64)`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS codex_home_label TEXT`);
  // Migration: add last_activity_at and exit_reason columns
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS turn_started_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS exit_reason VARCHAR(32)`);
  // Migration: add subagent_count column
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS subagent_count INT DEFAULT 0`);

  // Subagent relation: parent linkage on sessions + dedicated subagents table.
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_session_id VARCHAR(64)`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS is_subagent BOOLEAN DEFAULT false`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS root_session_id VARCHAR(64)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subagents (
      parent_session_id VARCHAR(64) NOT NULL,
      agent_id VARCHAR(64) NOT NULL,
      kind VARCHAR(20) NOT NULL DEFAULT 'claude_subagent',
      tool_use_id VARCHAR(64),
      agent_type VARCHAR(40),
      title VARCHAR(120),
      status VARCHAR(20) DEFAULT 'running',
      token_in BIGINT DEFAULT 0,
      token_out BIGINT DEFAULT 0,
      token_cache BIGINT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (parent_session_id, agent_id)
    )
  `);

  // P1a: subagents 补 cache_create 列（与 sessions.tok_cache_create 对齐，修复 cache_create 丢失）
  await pool.query(`ALTER TABLE subagents ADD COLUMN IF NOT EXISTS token_cache_create BIGINT DEFAULT 0`);
  // subagent_usage 幂等去重表。早期版本用 (daemon_id, seq) 主键去重，但 seq 是 daemon 进程内的
  // 自增计数器，incarnation 切换后 reset 从 0 开始，旧代码在 router 里整表 DELETE 这张表来避让，
  // 反而让从 offset 0 重放的累计 usage 全部重新累加 → subagents.token_* 滚到 10^16。
  // 现改为内容指纹 (daemon_id, usage_hash) 去重，与 events.event_hash 同构：同一份 per-turn usage
  // 无论被重放多少遍（relay 重启 / daemon incarnation 切换 / tailer 从 offset 0 重读 child JSONL）
  // 都只计入一次。已写入的旧摘要作为兼容键保留。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subagent_usage_seen (
      daemon_id   TEXT NOT NULL,
      usage_hash  CHAR(16) NOT NULL,
      seq         BIGINT,
      agent_id    TEXT,
      seen_at     TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (daemon_id, usage_hash)
    )
  `);
  // 在线表迁移：为旧表补列，并把 PK 从 (daemon_id, seq) 换成 (daemon_id, usage_hash)。
  // 注意顺序：必须先 DROP 旧 PK(含 seq)，再 ALTER seq DROP NOT NULL（PG13 不允许
  // 对主键列 DROP NOT NULL，42P16 错误）。
  await pool.query(`ALTER TABLE subagent_usage_seen ADD COLUMN IF NOT EXISTS usage_hash CHAR(16)`);
  await pool.query(`ALTER TABLE subagent_usage_seen ADD COLUMN IF NOT EXISTS agent_id TEXT`);
  await pool.query(`DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'subagent_usage_seen_pkey'
          AND conrelid = 'subagent_usage_seen'::regclass
          AND pg_get_constraintdef(oid) LIKE '%daemon_id, seq%'
      ) THEN
        ALTER TABLE subagent_usage_seen DROP CONSTRAINT subagent_usage_seen_pkey;
        ALTER TABLE subagent_usage_seen ADD PRIMARY KEY (daemon_id, usage_hash);
        ALTER TABLE subagent_usage_seen ALTER COLUMN seq DROP NOT NULL;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'subagent_usage_seen PK migrate skipped: %', SQLERRM;
    END $$`);

  // Phase 2: users table for authentication
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      display_name VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  // Synthetic lifecycle ledgers are not backed by a sessions row. Retain the
  // authenticated owner directly so account deletion cascades even if the
  // daemon was unregistered before the account itself is removed. This must
  // run after users exists so a fresh database can create the FK.
  await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS user_id INT REFERENCES users(id) ON DELETE CASCADE`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_events_user_id ON events(user_id) WHERE user_id IS NOT NULL`);
  // Browser WebSocket authentication crosses two independent HTTP requests.
  // Persist only the ticket digest so issuance and upgrade may land on
  // different Relay processes without exposing a reusable bearer secret.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS websocket_tickets (
      ticket_hash CHAR(64) PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email VARCHAR(255) NOT NULL,
      token_jti VARCHAR(255) NOT NULL,
      machine_id VARCHAR(255) NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_websocket_tickets_expiry ON websocket_tickets(expires_at)`);
  // Durable request-level push-effect grant. Agent event identity remains
  // event_id-based, while approval/question notifications retain the legacy
  // request_id dedup contract across Worker restarts. The winning event FK
  // bounds this table to the existing event retention/deletion lifecycle.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS request_push_effect (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      event_id BIGINT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, request_id)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_request_push_effect_event_id ON request_push_effect(event_id)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_outbox (
      id BIGSERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email_type VARCHAR(32) NOT NULL CONSTRAINT email_outbox_email_type_check CHECK (email_type = 'welcome'),
      recipient_email VARCHAR(255) NOT NULL,
      locale VARCHAR(2) NOT NULL CHECK (locale IN ('zh', 'en')),
      status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent')),
      attempt_count INT NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      message_id VARCHAR(255),
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, email_type)
    );
    CREATE INDEX IF NOT EXISTS idx_email_outbox_due
      ON email_outbox (status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_email_outbox_processing_locked
      ON email_outbox (locked_at) WHERE status = 'processing';
  `);
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'email_outbox_email_type_check'
          AND conrelid = 'email_outbox'::regclass
      ) THEN
        ALTER TABLE email_outbox
          ADD CONSTRAINT email_outbox_email_type_check CHECK (email_type = 'welcome');
      END IF;
    END $$
  `);
  // Phase 2: add user_id to sessions and daemons
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id INT`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS user_id INT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`);

  // Execution TTL is independent from retained outcome/replay authority.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_message_admissions (
      id UUID PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64) NOT NULL,
      session_id VARCHAR(64) NOT NULL,
      request_id VARCHAR(64) NOT NULL,
      msg_id TEXT,
      command_hash TEXT NOT NULL,
      kind VARCHAR(16) NOT NULL DEFAULT 'continue' CHECK (kind = 'continue'),
      state VARCHAR(16) NOT NULL DEFAULT 'issued' CHECK (state IN ('issued','completed','uncertain')),
      issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      outcome TEXT,
      UNIQUE(user_id, request_id)
    )
  `);
  await pool.query(`ALTER TABLE session_message_admissions ADD COLUMN IF NOT EXISTS claimed_outcome TEXT`);
  await pool.query(`ALTER TABLE session_message_admissions ADD COLUMN IF NOT EXISTS canonical_session_id VARCHAR(64)`);
  await pool.query(`ALTER TABLE session_message_admissions ADD COLUMN IF NOT EXISTS session_aliases JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await pool.query(`UPDATE session_message_admissions SET canonical_session_id = session_id WHERE canonical_session_id IS NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_session_message_admissions_canonical ON session_message_admissions(canonical_session_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_session_message_admissions_unresolved
    ON session_message_admissions(user_id, session_id) WHERE state IN ('issued','uncertain')`);
  // Short-lived, transactionally allocated quota slots. These close the race
  // where two clients on different hosts create or revive a session at once.
  // Admission happens before discovery. Store identity and decision only, never a
  // rejected session's title, directory, prompt or transcript.
  await pool.query(`
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS sync_stopped_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS session_sync_admissions (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64) NOT NULL,
      session_id VARCHAR(64) NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','admitted','denied','stopped')),
      changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, session_id)
    );
    ALTER TABLE session_sync_admissions ADD COLUMN IF NOT EXISTS registration_id TEXT;
    ALTER TABLE session_sync_admissions ADD COLUMN IF NOT EXISTS stop_receipt TEXT;
    CREATE INDEX IF NOT EXISTS session_sync_incomplete_stops ON session_sync_admissions(daemon_id,user_id)
      WHERE stop_receipt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS session_sync_pending ON session_sync_admissions(user_id,daemon_id) WHERE state='pending';
    CREATE OR REPLACE FUNCTION settle_session_sync_admission() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE session_sync_admissions SET state='admitted',changed_at=now()
        WHERE user_id=NEW.user_id AND session_id=NEW.session_id AND daemon_id=NEW.daemon_id AND state='pending';
      RETURN NEW;
    END $$;
    -- PostgreSQL 13 requires both statements in the schema transaction.
    DROP TRIGGER IF EXISTS settle_session_sync_admission ON sessions;
    CREATE TRIGGER settle_session_sync_admission
      AFTER INSERT OR UPDATE OF status ON sessions FOR EACH ROW
      -- Rediscovery after reconnect preserves the original daemon source.
      -- Settle its local claim too, or it will survive the end of the session.
      WHEN (NEW.source IN ('terminal','observer') OR (NEW.source='daemon' AND NEW.agent_type <> ''))
      EXECUTE FUNCTION settle_session_sync_admission();
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS quota_reservations (
      id UUID PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      resource VARCHAR(32) NOT NULL,
      operation VARCHAR(16) NOT NULL,
      daemon_id VARCHAR(64),
      session_id VARCHAR(64),
      request_id VARCHAR(64) NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, request_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_quota_reservations_active
    ON quota_reservations (user_id, resource, expires_at)
  `);
  // M-4: separate the grant TTL from the accounting state. expires_at only
  // bounds how long a daemon may still accept the grant; unsettled rows
  // (pending/uncertain) keep consuming the quota budget until an explicit,
  // audited settlement.
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS state VARCHAR(16) NOT NULL DEFAULT 'pending'`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS settlement_reason VARCHAR(32)`);
  // Creation metadata must survive a Relay restart between grant and daemon
  // outcome. It is captured from the authenticated client request, never from
  // the later daemon event that claims the reservation.
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS agent_type VARCHAR(64)`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS cwd TEXT`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS msg_id TEXT`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS command_hash TEXT`);
  await pool.query(`ALTER TABLE quota_reservations ADD COLUMN IF NOT EXISTS create_failure_reason VARCHAR(64)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_quota_reservations_expiring_receipts
    ON quota_reservations(user_id,settled_at) WHERE state='settled' AND (operation <> 'create' OR command_hash IS NULL)`);
  // Versioned cutover: legacy rows have no trustworthy outcome, so the first
  // strong-binding deployment keeps them counted as uncertain. The marker and
  // transition share the schema-init transaction, making this truly one-time
  // across restarts and multi-instance startup. Runtime pending rows are never
  // age-released by initDB.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS quota_reservation_migrations (
      key VARCHAR(64) PRIMARY KEY,
      completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    WITH cutover AS (
      INSERT INTO quota_reservation_migrations (key)
      VALUES ('strong-binding-v1')
      ON CONFLICT (key) DO NOTHING
      RETURNING key
    )
    UPDATE quota_reservations
    SET state = 'uncertain', settlement_reason = 'strong_binding_cutover'
    WHERE state = 'pending' AND EXISTS (SELECT 1 FROM cutover)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_quota_reservations_unsettled
    ON quota_reservations (user_id, resource)
    WHERE state IN ('pending', 'uncertain')
  `);

  // Phase 3: devices table for push notifications
  await pool.query(`
    CREATE TABLE IF NOT EXISTS devices (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_token VARCHAR(512) NOT NULL,
      platform VARCHAR(16) DEFAULT 'ios',
      device_name VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, device_token)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id)`);

  // Phase 3: add phone column to users for SMS auth
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(32)`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL`);

  // Daemon alias column
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS alias VARCHAR(64)`);

  // User plan and whitelist for daemon limit control
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan VARCHAR(16) DEFAULT 'free'`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS whitelist BOOLEAN DEFAULT false`);
  // Team pilot access is separate from subscription and concurrent quota.
  // Existing and new accounts stay closed until an operator grants access.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS team_enabled BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`CREATE TABLE IF NOT EXISTS team_access_audit (
    id BIGSERIAL PRIMARY KEY,
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    previous_enabled BOOLEAN NOT NULL,
    enabled BOOLEAN NOT NULL,
    operator VARCHAR(100) NOT NULL,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);

  // Session pin (pinned to top)
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_pinned ON sessions(user_id, pinned) WHERE pinned = true`);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_sessions_daemon_user_keyset_v2
    ON sessions (
      user_id,
      daemon_id,
      (COALESCE(is_subagent, false)),
      (CASE WHEN pinned THEN 1 ELSE 0 END) DESC,
      (COALESCE(pinned_at, '1970-01-01T00:00:00Z'::timestamptz)) DESC,
      (COALESCE(last_activity_at, created_at)) DESC,
      session_id DESC
    )
    WHERE session_id NOT LIKE 'pending-%'
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_subagents_parent_created
    ON subagents(parent_session_id, created_at)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_subagents_codex_child
    ON subagents(agent_id, parent_session_id) WHERE kind = 'codex_subagent'
  `);

  // C2: Token cost tracking — per-session cumulative cost (USD) from result events
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION DEFAULT 0`);

  // Token usage tracking (model-agnostic raw token counts; replaces the USD cost estimate
  // which was inaccurate across different models). Stores per-session cumulative totals
  // broken down by token type so the UI can show total + composition breakdown.
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS total_tokens BIGINT DEFAULT 0`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tok_input BIGINT DEFAULT 0`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tok_output BIGINT DEFAULT 0`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tok_cache_read BIGINT DEFAULT 0`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tok_cache_create BIGINT DEFAULT 0`);

  // sessions.model — resolved model for the session (from session_created). Drives
  // model-dimension aggregation (donut / top-model) on the token dashboard.
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model VARCHAR(64)`);
  await pool.query(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS effort VARCHAR(32)`);

  // token_daily_stats — immutable per-day/per-model rollup. Powers the token
  // dashboard's time-series/model/host aggregates without scanning events, and
  // survives session deletion (deleteSession compensates into this table first).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS token_daily_stats (
      user_id INT NOT NULL,
      daemon_id VARCHAR(64) NOT NULL,
      date DATE NOT NULL,
      model VARCHAR(64) NOT NULL,
      input BIGINT NOT NULL DEFAULT 0,
      output BIGINT NOT NULL DEFAULT 0,
      cache_read BIGINT NOT NULL DEFAULT 0,
      cache_create BIGINT NOT NULL DEFAULT 0,
      requests INT NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, daemon_id, date, model)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_token_daily_stats_user_date ON token_daily_stats(user_id, date)`);

  const records = (await pool.query(`SELECT relkind='v' AS active FROM pg_class
    WHERE oid=to_regclass('public.token_usage_facts')`)).rows[0]?.active === true;
  if (!records) await initLegacyTokenFacts(pool);

  // Session-level history follows the same sealed-date contract as the main
  // daily rollup. It exists separately because token_daily_stats aggregates
  // away the session dimension.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS token_session_daily_stats (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id VARCHAR(64) NOT NULL,
      date DATE NOT NULL,
      input BIGINT NOT NULL DEFAULT 0,
      output BIGINT NOT NULL DEFAULT 0,
      cache_read BIGINT NOT NULL DEFAULT 0,
      cache_create BIGINT NOT NULL DEFAULT 0,
      requests BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, session_id, date)
    )
  `);
  await pool.query(`ALTER TABLE token_session_daily_stats ADD COLUMN IF NOT EXISTS user_id INT`);
  await pool.query(`
    UPDATE token_session_daily_stats rollup
    SET user_id = session.user_id
    FROM sessions session
    WHERE rollup.user_id IS NULL
      AND session.session_id = rollup.session_id
      AND session.user_id IS NOT NULL
  `);
  // A pre-cutover row without a live owner cannot be served safely and cannot
  // be reconstructed from the aggregate alone.
  await pool.query(`DELETE FROM token_session_daily_stats WHERE user_id IS NULL`);
  await pool.query(`ALTER TABLE token_session_daily_stats ALTER COLUMN user_id SET NOT NULL`);
  await pool.query(`
    DO $$ BEGIN
      LOCK TABLE token_session_daily_stats IN ACCESS EXCLUSIVE MODE;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'token_session_daily_stats_user_id_fkey'
          AND conrelid = 'token_session_daily_stats'::regclass
      ) THEN
        ALTER TABLE token_session_daily_stats
          ADD CONSTRAINT token_session_daily_stats_user_id_fkey
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
      END IF;
    END $$
  `);
  await pool.query(`
    DO $$
    DECLARE
      primary_name TEXT;
      primary_has_user_id BOOLEAN;
    BEGIN
      LOCK TABLE token_session_daily_stats IN ACCESS EXCLUSIVE MODE;
      SELECT constraint_row.conname,
             EXISTS (
               SELECT 1
               FROM unnest(constraint_row.conkey) AS key(attnum)
               JOIN pg_attribute attribute
                 ON attribute.attrelid = constraint_row.conrelid
                AND attribute.attnum = key.attnum
               WHERE attribute.attname = 'user_id'
             )
      INTO primary_name, primary_has_user_id
      FROM pg_constraint constraint_row
      WHERE constraint_row.conrelid = 'token_session_daily_stats'::regclass
        AND constraint_row.contype = 'p';

      IF primary_name IS NOT NULL AND NOT primary_has_user_id THEN
        EXECUTE format('ALTER TABLE token_session_daily_stats DROP CONSTRAINT %I', primary_name);
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'token_session_daily_stats'::regclass AND contype = 'p'
      ) THEN
        ALTER TABLE token_session_daily_stats ADD PRIMARY KEY (user_id, session_id, date);
      END IF;
    END $$
  `);
  // The primary key above provides the same owner/session/date access path.

  // Singleton migration markers make one-time baseline conversions safe across
  // process restarts and multi-instance Relay startup.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS token_usage_accounting_state (
      key VARCHAR(64) PRIMARY KEY,
      completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // A date is not historical merely because midnight passed. Task 2 seals it
  // only after facts and rollup have been reconciled.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS token_daily_closures (
      date DATE PRIMARY KEY,
      status VARCHAR(16) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sealed', 'failed')),
      cutoff_at TIMESTAMPTZ,
      source_fact_count BIGINT,
      source_request_count BIGINT,
      rollup_request_count BIGINT,
      session_source_request_count BIGINT,
      session_rollup_request_count BIGINT,
      source_total BIGINT,
      rollup_total BIGINT,
      session_source_total BIGINT,
      session_rollup_total BIGINT,
      sealed_at TIMESTAMPTZ,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS source_request_count BIGINT`);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS rollup_request_count BIGINT`);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS session_source_request_count BIGINT`);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS session_rollup_request_count BIGINT`);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS session_source_total BIGINT`);
  await pool.query(`ALTER TABLE token_daily_closures ADD COLUMN IF NOT EXISTS session_rollup_total BIGINT`);

  // Report push dedup: tracks which daily/weekly report has been pushed to each
  // user, so the hourly report job is idempotent across relay restarts. The
  // PRIMARY KEY (user_id, report_type, period_key) makes the insert-and-push
  // pattern atomic: ON CONFLICT DO NOTHING returns rowCount 0 → already sent.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS report_sent (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      report_type VARCHAR(8) NOT NULL,
      period_key CHAR(8) NOT NULL,
      sent_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, report_type, period_key)
    )
  `);

  // Session delete tombstone table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS deleted_sessions (
      session_id VARCHAR(64) PRIMARY KEY,
      deleted_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // iOS waitlist table for landing page signups
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ios_waitlist (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ios_waitlist_email ON ios_waitlist(email)`);

  // OAuth Device Flow: token revocation table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti VARCHAR(64) PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id),
      revoked_at TIMESTAMPTZ DEFAULT NOW(),
      reason VARCHAR(32) NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_revoked_tokens_user ON revoked_tokens(user_id)`);
  // M-5: revocations carry the token type and its own expiry so cleanup can
  // not purge a still-valid refresh revocation on the 25h access schedule.
  await pool.query(`ALTER TABLE revoked_tokens ADD COLUMN IF NOT EXISTS token_type VARCHAR(16)`);
  await pool.query(`ALTER TABLE revoked_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
  // Legacy rows cannot prove their type: backfill them as refresh with the
  // conservative 8-day retention instead of risking an early 25h purge.
  await pool.query(
    `UPDATE revoked_tokens
     SET token_type = 'refresh', expires_at = revoked_at + interval '8 days'
     WHERE token_type IS NULL`,
  );

  // OAuth Device Flow: audit log table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGSERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id),
      action VARCHAR(32) NOT NULL,
      details JSONB DEFAULT '{}',
      ip VARCHAR(45),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action)`);

  // Daemon enhancements: token binding and machine tracking
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS active_token_jti VARCHAR(64)`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS machine_id VARCHAR(64)`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS arch VARCHAR(32)`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS version VARCHAR(32)`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS started_at BIGINT`);
  await pool.query(`ALTER TABLE daemons ADD COLUMN IF NOT EXISTS registration_id VARCHAR(64)`);
  // machine_id is an installation identity, while daemon_id identifies one
  // daemon process. It is intentionally non-unique: older deployments may
  // already have duplicate offline rows which are consolidated on reconnect.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_daemons_user_machine_id
    ON daemons (user_id, machine_id)
    WHERE machine_id IS NOT NULL AND machine_id <> 'unknown'`);

  // User daemon limit control
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS max_daemons INT DEFAULT 1`);

  // Email verification challenges: codes are stored only as peppered HMAC
  // digests bound to purpose + normalized email + optional user scope. The
  // failed-attempt budget survives resends (cooldowns update the digest but
  // never reset failed_attempts) so a locked challenge cannot be unlocked by
  // requesting a fresh code.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_verification_challenges (
      challenge_key VARCHAR(64) PRIMARY KEY,
      purpose VARCHAR(16) NOT NULL,
      normalized_email VARCHAR(254) NOT NULL,
      user_id INT,
      code_hmac CHAR(64) NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      last_sent_at TIMESTAMPTZ NOT NULL,
      failed_attempts INT NOT NULL DEFAULT 0,
      failure_window_started_at TIMESTAMPTZ,
      locked_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_email_challenges_expiry ON email_verification_challenges(expires_at)`);

  // Shared atomic window counters for send/verify rate limiting across Relay
  // instances (single-statement upsert keeps the check-and-count atomic).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_rate_limits (
      limit_key VARCHAR(160) PRIMARY KEY,
      window_started_at TIMESTAMPTZ NOT NULL,
      count INT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await initDurableIngressSchema(pool);
  await initAttentionInboxSchema(pool);
  await pool.query(personalIMSchema);
  await pool.query(reviewNoteSchema);
  await initSessionDocumentSchema(pool);
  await initSessionShareSchema(pool);
  await initSessionOrganizationSchema(pool);
  await initSessionLifecycleSchema(pool);
  await initNativeSessionAliasSchema(pool);
  await initApprovalLifecycleSchema(pool);
  await initSessionHistoryBodySchema(pool);
  await initMessageQueueSchema(pool);
  await initArchiveObjectJobSchema(pool);
  await initSessionDocumentBodySchema(pool);
  await initSessionUsageRetentionSchema(pool, records);
  await initAttentionNotificationSchema(pool);
  await initLifecycleResumeSchema(pool);
  await initLifecycleDeletionSchema(pool);
  await initSessionFileSchema(pool);
  // ADR-0003: extension tables exist in every flag mode so flipping
  // RELAY_EXTENSIONS never needs a schema deployment window.
  await initExtensionSchema(pool);
  await initMaintenanceSummarySchema(pool);
  // Team Memory bindings reference pre-existing Extension installations.
  await initTeamSchema(pool);
  await initQuotaPolicy(pool);
  await initSessionWatchSchema(pool);
  await pool.query(`
CREATE TABLE IF NOT EXISTS session_handoffs (
  seq bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_row text NOT NULL,
  request_id text NOT NULL,
  record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,request_id)
);
ALTER TABLE session_handoffs ADD COLUMN IF NOT EXISTS runtime_binding jsonb;
ALTER TABLE session_handoffs ADD COLUMN IF NOT EXISTS workspace_pin jsonb;
ALTER TABLE session_handoffs ADD COLUMN IF NOT EXISTS file_pin jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS session_handoffs_pending ON session_handoffs(user_id,source_row)
  WHERE record->>'phase' IN ('waiting','result_unknown');
CREATE INDEX IF NOT EXISTS session_handoffs_history ON session_handoffs(user_id,source_row,seq DESC);
`);
  if (records) {
    await assertUsageCallWriterSchema(pool);
  } else {
    await initUsageAnalyticsSchema(pool);
    await initHistorySchema(pool);
  }
  await initUsageTeamHistory(pool);
  // The lifecycle fence trigger targets collaboration_session_agent_bindings,
  // so it must run after the team schema has created that table.
  await initLifecycleDependencyFenceSchema(pool);
  await linkCodexSubagentSessions(pool);
  await initPreferenceSchema(pool);
  await installNativeInputStart(pool);
}

export interface EmailChallengeSendDecision {
  status: 'created' | 'cooldown';
  retryAfterMs: number;
}

/**
 * Create or refresh a challenge. The write is two single-statement operations
 * so concurrent sends on the same key resolve atomically: INSERT ON CONFLICT
 * DO NOTHING, then a guarded UPDATE whose cooldown predicate only one racer
 * can satisfy. failed_attempts / lockout state is deliberately preserved so
 * resending cannot reset an active attempt budget.
 */
export async function upsertEmailChallenge(
  pool: pg.Pool,
  params: {
    challengeKey: string;
    purpose: EmailChallengePurpose;
    normalizedEmail: string;
    userId: number | null;
    codeHmac: string;
    now: Date;
    ttlMs?: number;
    cooldownMs?: number;
  },
): Promise<EmailChallengeSendDecision> {
  const ttlMs = params.ttlMs ?? CODE_TTL_MS;
  const cooldownMs = params.cooldownMs ?? SEND_COOLDOWN_MS;
  const expiresAt = new Date(params.now.getTime() + ttlMs);

  const inserted = await pool.query(
    `INSERT INTO email_verification_challenges
       (challenge_key, purpose, normalized_email, user_id, code_hmac, expires_at, last_sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (challenge_key) DO NOTHING`,
    [params.challengeKey, params.purpose, params.normalizedEmail, params.userId,
     params.codeHmac, expiresAt, params.now],
  );
  if (inserted.rowCount && inserted.rowCount > 0) {
    return { status: 'created', retryAfterMs: 0 };
  }

  const updated = await pool.query(
    `UPDATE email_verification_challenges
     SET code_hmac = $2, expires_at = $3, last_sent_at = $4, updated_at = NOW()
     WHERE challenge_key = $1 AND last_sent_at <= $4::timestamptz - make_interval(secs => $5::float8)
     RETURNING last_sent_at`,
    [params.challengeKey, params.codeHmac, expiresAt, params.now, cooldownMs / 1000],
  );
  if (updated.rowCount && updated.rowCount > 0) {
    return { status: 'created', retryAfterMs: 0 };
  }

  const existing = await pool.query<{ last_sent_at: Date }>(
    `SELECT last_sent_at FROM email_verification_challenges WHERE challenge_key = $1`,
    [params.challengeKey],
  );
  const lastSent = existing.rows[0]?.last_sent_at
  const retryAfterMs = lastSent
    ? Math.max(1000, cooldownMs - (params.now.getTime() - new Date(lastSent).getTime()))
    : cooldownMs;
  return { status: 'cooldown', retryAfterMs };
}

export type EmailChallengeVerifyStatus = 'ok' | 'invalid' | 'expired' | 'locked' | 'not_found';

/**
 * Consume a challenge under FOR UPDATE: exactly one concurrent verify can
 * succeed; wrong codes burn the attempt budget, and exhausting it inside the
 * failure window locks the challenge (across resends) for LOCKOUT_MS. Expired
 * challenges keep their row — deleting it would also drop the accumulated
 * failure budget — and are reaped later by cleanExpiredEmailChallenges.
 */
export async function consumeEmailChallenge(
  pool: pg.Pool,
  params: {
    challengeKey: string;
    presentedCodeHmac: string;
    now: Date;
    maxAttempts?: number;
    windowMs?: number;
    lockoutMs?: number;
  },
): Promise<EmailChallengeVerifyStatus> {
  const maxAttempts = params.maxAttempts ?? MAX_VERIFY_ATTEMPTS;
  const windowMs = params.windowMs ?? FAILURE_WINDOW_MS;
  const lockoutMs = params.lockoutMs ?? LOCKOUT_MS;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{
      code_hmac: string;
      expires_at: Date;
      failed_attempts: number;
      failure_window_started_at: Date | null;
      locked_until: Date | null;
    }>(
      `SELECT code_hmac, expires_at, failed_attempts, failure_window_started_at, locked_until
       FROM email_verification_challenges
       WHERE challenge_key = $1
       FOR UPDATE`,
      [params.challengeKey],
    );
    const row = selected.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return 'not_found';
    }
    const nowMs = params.now.getTime();
    if (row.locked_until && new Date(row.locked_until).getTime() > nowMs) {
      await client.query('COMMIT');
      return 'locked';
    }
    if (new Date(row.expires_at).getTime() <= nowMs) {
      await client.query('COMMIT');
      return 'expired';
    }
    if (digestEquals(params.presentedCodeHmac, String(row.code_hmac).slice(0, CODE_HMAC_LENGTH))) {
      await client.query(
        'DELETE FROM email_verification_challenges WHERE challenge_key = $1',
        [params.challengeKey],
      );
      await client.query('COMMIT');
      return 'ok';
    }
    const windowStartedAt = row.failure_window_started_at
      ? new Date(row.failure_window_started_at).getTime()
      : null;
    const withinWindow = windowStartedAt !== null && nowMs - windowStartedAt <= windowMs;
    const nextAttempts = withinWindow ? Number(row.failed_attempts) + 1 : 1;
    const nextWindowStartedAt = withinWindow && windowStartedAt !== null
      ? new Date(windowStartedAt)
      : params.now;
    const lockedUntil = nextAttempts >= maxAttempts
      ? new Date(nowMs + lockoutMs)
      : null;
    await client.query(
      `UPDATE email_verification_challenges
       SET failed_attempts = $2, failure_window_started_at = $3, locked_until = $4, updated_at = NOW()
       WHERE challenge_key = $1`,
      [params.challengeKey, nextAttempts, nextWindowStartedAt, lockedUntil],
    );
    await client.query('COMMIT');
    return 'invalid';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface AuthRateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
  count: number;
}

/** Atomic fixed-window counter shared across Relay instances. */
export async function hitAuthRateLimit(
  pool: pg.Pool,
  params: { limitKey: string; limit: number; windowMs: number; now: Date },
): Promise<AuthRateLimitDecision> {
  const result = await pool.query<{ count: number; window_started_at: Date }>(
    `INSERT INTO auth_rate_limits (limit_key, window_started_at, count)
     VALUES ($1, $2, 1)
     ON CONFLICT (limit_key) DO UPDATE SET
       count = CASE
         WHEN auth_rate_limits.window_started_at <= $2::timestamptz - make_interval(secs => $3::float8)
         THEN 1 ELSE auth_rate_limits.count + 1 END,
       window_started_at = CASE
         WHEN auth_rate_limits.window_started_at <= $2::timestamptz - make_interval(secs => $3::float8)
         THEN $2 ELSE auth_rate_limits.window_started_at END,
       updated_at = NOW()
     RETURNING count, window_started_at`,
    [params.limitKey, params.now, params.windowMs / 1000],
  );
  const row = result.rows[0];
  const count = Number(row?.count ?? 0);
  const allowed = count <= params.limit;
  const retryAfterMs = allowed
    ? 0
    : Math.max(1000, new Date(row.window_started_at).getTime() + params.windowMs - params.now.getTime());
  return { allowed, retryAfterMs, count };
}

/** Maintenance-only cleanup; never call on the request hot path. */
export async function cleanExpiredEmailChallenges(pool: pg.Pool): Promise<number> {
  const result = await pool.query(
    `DELETE FROM email_verification_challenges
     WHERE expires_at < NOW() - interval '24 hours'
       AND (locked_until IS NULL OR locked_until < NOW() - interval '24 hours')`,
  );
  return result.rowCount ?? 0;
}

/** Maintenance-only cleanup for stale rate-limit windows. */
export async function cleanStaleAuthRateLimits(pool: pg.Pool): Promise<number> {
  const result = await pool.query(
    `DELETE FROM auth_rate_limits WHERE window_started_at < NOW() - interval '48 hours'`,
  );
  return result.rowCount ?? 0;
}

export type EmailBindResult = 'ok' | 'conflict' | 'invalid_code' | 'invalid_user';

/**
 * Bind an email to an account only after the authenticated user proves
 * ownership of the target address. The challenge consumption, the uniqueness
 * check and the users.email update run in one transaction: a raced address is
 * reported as conflict without overwriting the other owner, and a failed code
 * leaves both the account and the challenge budget intact.
 */
export async function bindUserEmailWithChallenge(
  pool: pg.Pool,
  params: {
    userId: number;
    email: string;
    presentedCodeHmac: string;
    challengeKey: string;
    now: Date;
    maxAttempts?: number;
    windowMs?: number;
    lockoutMs?: number;
  },
): Promise<EmailBindResult> {
  const maxAttempts = params.maxAttempts ?? MAX_VERIFY_ATTEMPTS;
  const windowMs = params.windowMs ?? FAILURE_WINDOW_MS;
  const lockoutMs = params.lockoutMs ?? LOCKOUT_MS;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<{
      code_hmac: string;
      expires_at: Date;
      failed_attempts: number;
      failure_window_started_at: Date | null;
      locked_until: Date | null;
    }>(
      `SELECT code_hmac, expires_at, failed_attempts, failure_window_started_at, locked_until
       FROM email_verification_challenges
       WHERE challenge_key = $1
       FOR UPDATE`,
      [params.challengeKey],
    );
    const row = selected.rows[0];
    const nowMs = params.now.getTime();
    const locked = Boolean(row?.locked_until && new Date(row.locked_until).getTime() > nowMs);
    const expired = Boolean(row && new Date(row.expires_at).getTime() <= nowMs);
    const codeMatches = Boolean(row)
      && digestEquals(params.presentedCodeHmac, String(row.code_hmac).slice(0, CODE_HMAC_LENGTH));

    if (!row || locked || expired || !codeMatches) {
      if (row && !locked && !expired) {
        // Wrong code: burn the attempt budget exactly like login challenges.
        const windowStartedAt = row.failure_window_started_at
          ? new Date(row.failure_window_started_at).getTime()
          : null;
        const withinWindow = windowStartedAt !== null && nowMs - windowStartedAt <= windowMs;
        const nextAttempts = withinWindow ? Number(row.failed_attempts) + 1 : 1;
        const nextWindowStartedAt = withinWindow && windowStartedAt !== null
          ? new Date(windowStartedAt)
          : params.now;
        const lockedUntil = nextAttempts >= maxAttempts ? new Date(nowMs + lockoutMs) : null;
        await client.query(
          `UPDATE email_verification_challenges
           SET failed_attempts = $2, failure_window_started_at = $3, locked_until = $4, updated_at = NOW()
           WHERE challenge_key = $1`,
          [params.challengeKey, nextAttempts, nextWindowStartedAt, lockedUntil],
        );
      }
      await client.query('COMMIT');
      return 'invalid_code';
    }

    const userExists = await client.query(
      'SELECT id FROM users WHERE id = $1',
      [params.userId],
    );
    if (!userExists.rowCount) {
      await client.query('ROLLBACK');
      return 'invalid_user';
    }

    let updated;
    try {
      updated = await client.query(
        `UPDATE users SET email = $2 WHERE id = $1
         AND NOT EXISTS (SELECT 1 FROM users other WHERE other.email = $2 AND other.id <> $1)
         RETURNING id`,
        [params.userId, params.email],
      );
    } catch (err: any) {
      // Concurrent claim won the unique index between check and update.
      if (err.code === '23505') {
        await client.query('ROLLBACK');
        return 'conflict';
      }
      throw err;
    }
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return 'conflict';
    }
    await client.query(
      'DELETE FROM email_verification_challenges WHERE challenge_key = $1',
      [params.challengeKey],
    );
    await client.query('COMMIT');
    return 'ok';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function upsertDaemon(pool: pg.Pool, daemonId: string, hostname: string, agents: any[], arch?: string, version?: string, startedAt?: number): Promise<void> {
  await pool.query(
    `INSERT INTO daemons (daemon_id, hostname, agents, status, last_heartbeat, arch, version, started_at)
     VALUES ($1, $2, $3, 'online', NOW(), $4, $5, $6)
     ON CONFLICT (daemon_id) DO UPDATE SET
       hostname = $2, agents = $3, status = 'online', last_heartbeat = NOW(),
       arch = COALESCE($4, daemons.arch), version = COALESCE($5, daemons.version), started_at = COALESCE($6, daemons.started_at)`,
    [daemonId, hostname, JSON.stringify(agents), arch || null, version || null, startedAt || null]
  );
}

export interface DaemonRegistrationActivation {
  daemonId: string;
  userId: number | null;
  hostname: string;
  agents: any[];
  arch?: string;
  version?: string;
  startedAt?: number;
  tokenJti?: string;
  machineId?: string;
  registrationId: string;
  collaborationCapabilities?: string[];
}

export interface DaemonRegistrationSnapshot {
  hostname: string | null;
  agents: any;
  status: string | null;
  last_heartbeat: Date | string | null;
  arch: string | null;
  version: string | null;
  started_at: number | null;
  active_token_jti: string | null;
  machine_id: string | null;
  last_login_at: Date | string | null;
  registration_id: string | null;
  collaboration_capabilities?: unknown;
}

export type DaemonRegistrationRestoreResult =
  | { status: 'confirmed_restored' }
  | { status: 'stale_successor' }
  | { status: 'sql_failure'; error: unknown };

/** Activation lost the shared token-revocation fence to a committed revoke. */
export class TokenRevokedDuringActivationError extends Error {
  constructor() {
    super('token revoked during daemon activation');
    this.name = 'TokenRevokedDuringActivationError';
  }
}

/** The same authenticated installation is already connected under another daemon id. */
export class MachineAlreadyOnlineError extends Error {
  constructor() {
    super('machine already has an online daemon');
    this.name = 'MachineAlreadyOnlineError';
  }
}

// PostgreSQL evaluates hashtext on the database server, so every relay uses the
// same key. Hash collisions only add harmless serialization; they cannot admit
// a revoked token. The namespace keeps these locks separate from other users of
// two-key advisory locks in the application.
const TOKEN_REVOCATION_LOCK_NAMESPACE = 1885566060;
const SESSION_MATERIALIZATION_LOCK_NAMESPACE = 1885566061;
const MACHINE_IDENTITY_LOCK_NAMESPACE = 1885566062;
const STABLE_MACHINE_ID = /^(?:machine-[a-f0-9]{32}|daemon-[a-f0-9]{8})$/;

function isStableMachineID(machineId: string | undefined): machineId is string {
  return typeof machineId === 'string' && STABLE_MACHINE_ID.test(machineId);
}

export async function lockTokenRevocationFence(client: pg.PoolClient, jti: string): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock($1, hashtext($2))`,
    [TOKEN_REVOCATION_LOCK_NAMESPACE, jti],
  );
}

export async function lockSessionMaterializationFence(
  client: { query(sql: string, params?: any[]): Promise<unknown> },
  sessionId: string,
): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock($1, hashtext($2))`,
    [SESSION_MATERIALIZATION_LOCK_NAMESPACE, sessionId],
  );
}

async function lockMachineIdentityFence(
  client: Pick<pg.PoolClient, 'query'>,
  userId: number,
  machineId: string,
): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock($1, hashtext($2))`,
    [MACHINE_IDENTITY_LOCK_NAMESPACE, `${userId}:${machineId}`],
  );
}

export async function nativeSessionFenceSet(db:Pick<pg.Pool,'query'>,ids:string[]):Promise<string[]>{
  return (await db.query('SELECT public.native_session_alias_set($1::text[]) AS ids',[ids])).rows[0].ids
}

/** Exact historical edge, not existence of an owned target, proves replay. */
export async function nativeRenameReplay(db:Pick<pg.Pool,'query'>,input:{oldSessionId:string;newSessionId:string;userId:number|null;daemonId:string}):Promise<string|null>{
  const row=(await db.query(`SELECT public.native_session_authority(a.old_session_id,$3,$4) AS authority
    FROM public.session_aliases a WHERE a.old_session_id=$1 AND a.next_session_id=$2
     AND a.owner_user_id IS NOT DISTINCT FROM $3::int AND a.request_daemon_id=$4 AND NOT a.blocked`,
    [input.oldSessionId,input.newSessionId,input.userId,input.daemonId])).rows[0]?.authority
  return row?.state==='current'?row.sessionId:null
}

/** Serialize durable materialization with explicit deletion for one session. */
export async function withSessionMaterializationFence<T>(
  pool: pg.Pool,
  sessionId: string,
  work: (client: pg.PoolClient) => Promise<T>,
  additionalSessionIds: string[] = [],
  lockTimeoutMs?: number,
): Promise<T> {
  // Lightweight unit fakes intentionally expose query only.
  if (typeof pool.connect !== 'function') return work(pool as unknown as pg.PoolClient)
  // No lock or transaction is held while waiting for another admission.
  const prepared = await retryAdmission(()=>nativeSessionFenceSet(pool, [sessionId, ...additionalSessionIds]))
  const client = await retryAdmission(()=>pool.connect())
  try {
    await client.query('BEGIN')
    if (lockTimeoutMs) await client.query("SELECT set_config('lock_timeout',$1,true)", [String(lockTimeoutMs)])
    for (const id of prepared) await lockSessionMaterializationFence(client, id)
    const fresh = await nativeSessionFenceSet(client, [sessionId, ...additionalSessionIds])
    if (JSON.stringify(prepared) !== JSON.stringify(fresh)) throw Object.assign(new Error('native_alias_set_changed'), {code:'55P03'})
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

/** Permanent security rejection: a daemon addressed another tenant's session. */
export class SessionOwnershipViolationError extends Error {
  readonly code = 'session_ownership_violation' as const;
  readonly permanent = true;
  constructor() {
    // The message is intentionally generic: it must not reveal whether the
    // target session exists, who owns it, or any daemon identity.
    super('daemon session authorization failed');
    this.name = 'SessionOwnershipViolationError';
  }
}

/** Permanent rejection: a durable session event referenced an unknown session. */
export class UnknownDaemonSessionError extends Error {
  readonly code = 'unknown_daemon_session' as const;
  readonly permanent = true;
  constructor(readonly availability: 'missing' | 'deleted' | 'alias' = 'missing') {
    super('daemon session not found');
    this.name = 'UnknownDaemonSessionError';
  }
}

/** A persisted tombstone is a terminal event discard, not a connection violation.
 * Keep the unknown-session wire code: tombstones deliberately have no owner metadata.
 */
export class DeletedDaemonSessionError extends UnknownDaemonSessionError {
  constructor() {
    super('deleted');
    this.name = 'DeletedDaemonSessionError';
  }
}

export type { DaemonSessionPolicy, DaemonSessionAccess } from './materialization/types.js';

interface DaemonSessionRow {
  user_id: number | null;
  daemon_id: string | null;
}

/** The single cross-tenant authorization rule for daemon session access. */
function daemonSessionAccessAllowed(
  existing: DaemonSessionRow,
  incoming: { userId: number | null; daemonId: string },
): boolean {
  if (incoming.userId !== null) {
    return existing.user_id === incoming.userId
      || (existing.user_id === null && existing.daemon_id === incoming.daemonId);
  }
  return existing.user_id === null && existing.daemon_id === incoming.daemonId;
}

/**
 * Authorize a daemon against one session id before any canonical write.
 * The exists/allowed split is evaluated in SQL; the guarded mutations in this
 * module remain the authoritative atomic enforcement, so a caller without a
 * surrounding transaction cannot introduce a TOCTOU takeover.
 */
export async function assertDaemonSessionAccess(
  queryable: Pick<pg.Pool, 'query'>,
  input: {
    sessionId: string;
    daemonId: string;
    userId: number | null;
    policy: DaemonSessionPolicy;
  },
): Promise<DaemonSessionAccess> {
  const result = await queryable.query(
    `SELECT
       CASE WHEN EXISTS(SELECT 1 FROM session_sync_admissions WHERE session_id=$1 AND user_id=$2::int AND state IN ('denied','stopped'))
              OR EXISTS(SELECT 1 FROM sessions WHERE session_id=$1 AND user_id=$2::int AND sync_stopped_at IS NOT NULL) THEN 'unsynced'
            WHEN EXISTS(SELECT 1 FROM deleted_sessions WHERE session_id=$1) THEN 'deleted'
            WHEN EXISTS(SELECT 1 FROM session_aliases WHERE old_session_id=$1) THEN 'alias'
       END AS session_retired,
       EXISTS (SELECT session_id FROM sessions WHERE session_id = $1) AS session_exists,
       EXISTS (
         SELECT session_id FROM sessions
         WHERE session_id = $1 AND (
           user_id = $2::int
           OR (user_id IS NULL AND daemon_id = $3)
         )
       ) AS session_allowed`,
    [input.sessionId, input.userId, input.daemonId],
  );
  const row = result.rows[0] as { session_retired?: 'deleted' | 'alias' | 'unsynced' | null; session_exists?: boolean | 't' | 'f'; session_allowed?: boolean | 't' | 'f' } | undefined;
  const exists = row
    ? row.session_exists === true || row.session_exists === 't'
    : (result.rowCount ?? 0) > 0;
  const allowed = row
    ? row.session_allowed === true || row.session_allowed === 't'
    : true;
  if (row?.session_retired === 'unsynced') throw new DeletedDaemonSessionError();
  if (row?.session_retired) throw new UnknownDaemonSessionError(row.session_retired);
  if (!exists) {
    if (input.policy === 'must_exist') throw new UnknownDaemonSessionError();
    return 'missing';
  }
  if (!allowed) throw new SessionOwnershipViolationError();
  return 'owned';
}

/** Commit all mutable connection identity in one generation transaction. */
export async function activateDaemonRegistration(  pool: pg.Pool,
  input: DaemonRegistrationActivation,
): Promise<DaemonRegistrationSnapshot | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // This is the authoritative revocation check. It shares a transaction lock
    // with every revokeToken write, closing the cross-relay SELECT/activation
    // window. It must precede every daemon read or mutation in this transaction.
    if (input.tokenJti) {
      await lockTokenRevocationFence(client, input.tokenJti);
      const revoked = await client.query(`SELECT 1 FROM revoked_tokens WHERE jti = $1`, [input.tokenJti]);
      if ((revoked.rowCount ?? 0) > 0) throw new TokenRevokedDuringActivationError();
    }
    if (input.userId !== null && isStableMachineID(input.machineId)) {
      await lockMachineIdentityFence(client, input.userId, input.machineId);
      const onlinePeer = await client.query(
        `SELECT daemon_id
         FROM daemons
         WHERE user_id = $1
           AND daemon_id <> $2
           AND status = 'online'
           AND (
             machine_id = $3
             OR (COALESCE(machine_id, '') IN ('', 'unknown') AND daemon_id = $3)
           )
         FOR UPDATE`,
        [input.userId, input.daemonId, input.machineId],
      );
      if ((onlinePeer.rowCount ?? onlinePeer.rows.length) > 0) {
        throw new MachineAlreadyOnlineError();
      }
    }
    const previous = await client.query(
      `SELECT hostname, agents, status, last_heartbeat, arch, version, started_at,
              active_token_jti, machine_id, last_login_at, registration_id, collaboration_capabilities
       FROM daemons WHERE daemon_id = $1 FOR UPDATE`,
      [input.daemonId],
    );
    const activated = await client.query(
      `INSERT INTO daemons
         (daemon_id, user_id, hostname, agents, status, last_heartbeat, arch, version, started_at,
          active_token_jti, machine_id, last_login_at, registration_id, collaboration_capabilities)
       VALUES ($1, $2, $3, $4, 'online', NOW(), $5, $6, $7, $8::varchar, $9,
               CASE WHEN $8::varchar IS NULL THEN NULL ELSE NOW() END, $10, $11::jsonb)
       ON CONFLICT (daemon_id) DO UPDATE SET
         user_id = COALESCE(daemons.user_id, EXCLUDED.user_id),
         hostname = EXCLUDED.hostname, agents = EXCLUDED.agents, status = 'online', last_heartbeat = NOW(),
         arch = COALESCE(EXCLUDED.arch, daemons.arch), version = COALESCE(EXCLUDED.version, daemons.version),
         started_at = EXCLUDED.started_at,
         active_token_jti = COALESCE(EXCLUDED.active_token_jti, daemons.active_token_jti),
         machine_id = COALESCE(EXCLUDED.machine_id, daemons.machine_id),
         last_login_at = CASE WHEN EXCLUDED.active_token_jti IS NULL THEN daemons.last_login_at ELSE NOW() END,
         registration_id = EXCLUDED.registration_id,
         collaboration_capabilities = EXCLUDED.collaboration_capabilities
       WHERE EXCLUDED.user_id IS NULL OR daemons.user_id IS NULL OR daemons.user_id = EXCLUDED.user_id
       RETURNING daemon_id`,
      [input.daemonId, input.userId, input.hostname, JSON.stringify(input.agents), input.arch || null,
       input.version || null, input.startedAt ?? null, input.tokenJti || null, input.machineId || null, input.registrationId,
       JSON.stringify(input.collaborationCapabilities ?? [])],
    );
    if (!activated.rows[0] && activated.rowCount === 0) throw new Error(`daemon owner changed during activation: ${input.daemonId}`);
    await client.query('COMMIT');
    return previous.rows[0] ?? null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export interface MachineDaemonConsolidationInput {
  userId: number;
  daemonId: string;
  machineId?: string;
}

export interface MachineDaemonConsolidationResult {
  mergedDaemonIds: string[];
}

/**
 * Fold offline legacy daemon rows for one authenticated installation into its
 * newly registered daemon row. This runs only after all registration steps
 * that can require activation compensation have succeeded; a failed
 * consolidation therefore rolls back on its own without losing the old host.
 */
export async function consolidateOfflineMachineDaemons(
  pool: pg.Pool,
  input: MachineDaemonConsolidationInput,
): Promise<MachineDaemonConsolidationResult> {
  if (!isStableMachineID(input.machineId)) return { mergedDaemonIds: [] };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Historical usage rebinding can exceed the control pool's 1s statement
    // budget. Keep the override transaction-local so COMMIT/ROLLBACK restores
    // the pooled connection, and retain a short wait for contended locks.
    // The existing machine identity fence still serializes same-host merges.
    await client.query(`SET LOCAL statement_timeout = '30s'`);
    await client.query(`SET LOCAL lock_timeout = '1s'`);
    await client.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE',[input.userId]);
    await lockMachineIdentityFence(client, input.userId, input.machineId);
    const current = await client.query(
      `SELECT daemon_id, alias FROM daemons
       WHERE daemon_id = $1 AND user_id = $2
       FOR UPDATE`,
      [input.daemonId, input.userId],
    );
    if ((current.rowCount ?? current.rows.length) === 0) {
      throw new Error(`activated daemon is no longer owned by user: ${input.daemonId}`);
    }
    const candidates = await client.query(
      `SELECT daemon_id, alias
       FROM daemons
       WHERE user_id = $1
         AND daemon_id <> $2
         AND status = 'offline'
         AND (
           machine_id = $3
           OR (COALESCE(machine_id, '') IN ('', 'unknown') AND daemon_id = $3)
         )
       FOR UPDATE`,
      [input.userId, input.daemonId, input.machineId],
    );
    const oldDaemonIds = candidates.rows.map((row: { daemon_id: string }) => row.daemon_id);
    if (oldDaemonIds.length === 0) {
      await client.query('COMMIT');
      return { mergedDaemonIds: [] };
    }

    const currentAlias = current.rows[0]?.alias as string | null | undefined;
    const legacyAlias = candidates.rows.find((row: { alias?: string | null }) => row.alias)?.alias as string | null | undefined;
    if ((!currentAlias || !currentAlias.trim()) && legacyAlias?.trim()) {
      await client.query(`UPDATE daemons SET alias = $1 WHERE daemon_id = $2`, [legacyAlias, input.daemonId]);
    }

    // A historical daemon row can predate tenant ownership and still be
    // referenced by sessions from another account. Never move those sessions
    // across accounts: detach them before deleting the legacy host, while only
    // this account's sessions are rebound to its new daemon id.
    await client.query(
      `UPDATE sessions SET daemon_id = NULL
       WHERE daemon_id = ANY($1::varchar[])
         AND (user_id IS NULL OR user_id <> $2)`,
      [oldDaemonIds, input.userId],
    );
    await client.query(
      `UPDATE sessions SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `UPDATE session_sync_admissions SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `UPDATE session_message_admissions SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `UPDATE quota_reservations SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await consolidatePersonalUsage(client,input.userId,input.daemonId,oldDaemonIds);
    await client.query(
      `UPDATE token_usage_facts SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `INSERT INTO token_daily_stats
         (user_id, daemon_id, date, model, input, output, cache_read, cache_create, requests)
       SELECT user_id, $1, date, model,
              SUM(input), SUM(output), SUM(cache_read), SUM(cache_create), SUM(requests)
       FROM token_daily_stats
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])
       GROUP BY user_id, date, model
       ON CONFLICT (user_id, daemon_id, date, model) DO UPDATE SET
         input = token_daily_stats.input + EXCLUDED.input,
         output = token_daily_stats.output + EXCLUDED.output,
         cache_read = token_daily_stats.cache_read + EXCLUDED.cache_read,
         cache_create = token_daily_stats.cache_create + EXCLUDED.cache_create,
         requests = token_daily_stats.requests + EXCLUDED.requests`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `DELETE FROM token_daily_stats
       WHERE user_id = $1 AND daemon_id = ANY($2::varchar[])`,
      [input.userId, oldDaemonIds],
    );
    await client.query(
      `INSERT INTO subagent_usage_seen (daemon_id, usage_hash, seq, agent_id, seen_at)
       SELECT $1, usage_hash, seq, agent_id, seen_at
       FROM subagent_usage_seen
       WHERE daemon_id = ANY($2::text[])
       ON CONFLICT (daemon_id, usage_hash) DO NOTHING`,
      [input.daemonId, oldDaemonIds],
    );
    await client.query(
      `DELETE FROM subagent_usage_seen WHERE daemon_id = ANY($1::text[])`,
      [oldDaemonIds],
    );

    // Both attention tables key the daemon into an account-scoped unique key.
    // Preserve the current daemon's record if the same request/generation
    // already exists, then move every remaining legacy record.
    await client.query(
      `DELETE FROM attention_items legacy
       USING attention_items current_item
       WHERE legacy.user_id = $1
         AND legacy.daemon_id = ANY($2::varchar[])
         AND current_item.user_id = legacy.user_id
         AND current_item.daemon_id = $3
         AND current_item.session_id = legacy.session_id
         AND current_item.request_id = legacy.request_id
         AND current_item.kind = legacy.kind`,
      [input.userId, oldDaemonIds, input.daemonId],
    );
    await client.query(
      `UPDATE attention_items SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `DELETE FROM attention_recovery_items legacy
       USING attention_recovery_items current_item
       WHERE legacy.user_id = $1
         AND legacy.daemon_id = ANY($2::varchar[])
         AND current_item.user_id = legacy.user_id
         AND current_item.daemon_id = $3
         AND current_item.registration_generation = legacy.registration_generation`,
      [input.userId, oldDaemonIds, input.daemonId],
    );
    await client.query(
      `UPDATE attention_recovery_items SET daemon_id = $1
       WHERE user_id = $2 AND daemon_id = ANY($3::varchar[])`,
      [input.daemonId, input.userId, oldDaemonIds],
    );
    await client.query(
      `DELETE FROM daemons
       WHERE user_id = $1 AND daemon_id = ANY($2::varchar[]) AND status = 'offline'`,
      [input.userId, oldDaemonIds],
    );
    await client.query('COMMIT');
    return { mergedDaemonIds: oldDaemonIds };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Restore a failed activation only while its exact generation is still current. */
function jsonbParameter(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? []);
}

export async function restoreDaemonRegistration(
  pool: pg.Pool,
  daemonId: string,
  registrationId: string,
  snapshot: DaemonRegistrationSnapshot | null,
): Promise<DaemonRegistrationRestoreResult> {
  try {
    const result = !snapshot
      ? await pool.query(`DELETE FROM daemons WHERE daemon_id = $1 AND registration_id = $2`, [daemonId, registrationId])
      : await pool.query(
        `UPDATE daemons SET
           hostname = $3, agents = $4, status = $5, last_heartbeat = $6, arch = $7, version = $8,
           started_at = $9, active_token_jti = $10, machine_id = $11, last_login_at = $12, registration_id = $13,
           collaboration_capabilities = $14::jsonb
         WHERE daemon_id = $1 AND registration_id = $2`,
        [daemonId, registrationId, snapshot.hostname, jsonbParameter(snapshot.agents), snapshot.status, snapshot.last_heartbeat,
         snapshot.arch, snapshot.version, snapshot.started_at, snapshot.active_token_jti, snapshot.machine_id,
         snapshot.last_login_at, snapshot.registration_id, jsonbParameter(snapshot.collaboration_capabilities)],
      );
    return (result.rowCount ?? 0) > 0
      ? { status: 'confirmed_restored' }
      : { status: 'stale_successor' };
  } catch (error) {
    return { status: 'sql_failure', error };
  }
}

export async function setDaemonOffline(pool: pg.Pool, daemonId: string, registrationId: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE daemons SET status = 'offline' WHERE daemon_id = $1 AND registration_id = $2`,
    [daemonId, registrationId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Generation-bound offline CAS with a PostgreSQL-enforced deadline.
 * statement_timeout cancels the query on the server, allowing the transaction
 * to roll back and the checked-out client to be released instead of merely
 * abandoning a still-running query in application code.
 */
export async function setDaemonOfflineWithTimeout(
  pool: pg.Pool,
  daemonId: string,
  registrationId: string,
  timeoutMs: number,
): Promise<boolean> {
  const safeTimeoutMs = Math.max(1, Math.min(2_147_483_647, Math.trunc(timeoutMs) || 1));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('statement_timeout', $1, true)`, [String(safeTimeoutMs)]);
    const result = await client.query(
      `UPDATE daemons SET status = 'offline' WHERE daemon_id = $1 AND registration_id = $2`,
      [daemonId, registrationId],
    );
    await client.query('COMMIT');
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function setDaemonReconnecting(pool: pg.Pool, daemonId: string): Promise<void> {
  await pool.query(`UPDATE daemons SET status = 'reconnecting' WHERE daemon_id = $1`, [daemonId]);
}

/** Delete a daemon (unregister from account). Sessions are preserved with daemon_id nulled. */
export async function deleteDaemon(pool: pg.Pool, userId: number, daemonId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [userId]);
    await client.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE',[userId]);
    const check = await client.query(`SELECT 1 FROM daemons WHERE daemon_id = $1 AND user_id = $2 FOR UPDATE`, [daemonId,userId]);
    if ((check.rowCount ?? 0) === 0) { await client.query('COMMIT'); return false; }
    const sessions = await client.query(`SELECT session_id FROM sessions WHERE daemon_id = $1 ORDER BY session_id`, [daemonId]);
    for (const row of sessions.rows) await lockSessionMaterializationFence(client,row.session_id);
    await client.query(`SELECT session_id FROM sessions WHERE daemon_id = $1 ORDER BY session_id FOR UPDATE`,[daemonId]);
    await client.query(`UPDATE session_message_admissions SET state = 'completed', completed_at = COALESCE(completed_at,NOW()), outcome = 'daemon_deleted'
      WHERE user_id = $1 AND daemon_id = $2`, [userId,daemonId]);
    await client.query(`DELETE FROM session_sync_admissions WHERE user_id=$1 AND daemon_id=$2 AND state IN ('pending','admitted')`,[userId,daemonId]);
    await client.query(`UPDATE sessions SET daemon_id = NULL, status = CASE WHEN status IN
      ('running','busy','retry','idle','waiting','waiting_approval','waiting_question') THEN 'completed' ELSE status END
      WHERE daemon_id = $1`, [daemonId]);
    await client.query(`DELETE FROM daemons WHERE daemon_id = $1`, [daemonId]);
    await client.query('COMMIT');
    return true;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function upsertDaemonAlias(pool: pg.Pool, userId: number, daemonId: string, alias: string | null): Promise<string | null> {
  // Verify daemon belongs to user
  const check = await pool.query(`SELECT 1 FROM daemons WHERE daemon_id = $1 AND user_id = $2`, [daemonId, userId]);
  if ((check.rowCount ?? 0) === 0) return undefined as any; // not found or not owned
  const normalizedAlias = alias && alias.trim() ? alias.trim().slice(0, 64) : null;
  await pool.query(`UPDATE daemons SET alias = $1 WHERE daemon_id = $2`, [normalizedAlias, daemonId]);
  return normalizedAlias;
}

export async function getDaemonAlias(pool: pg.Pool, daemonId: string): Promise<string | null> {
  const result = await pool.query(`SELECT alias FROM daemons WHERE daemon_id = $1`, [daemonId]);
  return result.rows[0]?.alias ?? null;
}

export async function updateHeartbeat(pool: pg.Pool, daemonId: string, registrationId: string): Promise<void> {
  await pool.query(`UPDATE daemons SET last_heartbeat = NOW() WHERE daemon_id = $1 AND registration_id = $2 AND status = 'online'`, [daemonId, registrationId]);
}

// Turn/classification enrichment is derived metadata attached by the daemon
// (plan stage 6): it must never participate in content-event identity, or the
// same source event would hash differently pre/post-upgrade and materialize a
// duplicate row.
const TURN_ENRICHMENT_FIELDS = new Set([
  'turn_id', 'source_turn_id', 'turn_status', 'turn_reason', 'turn_origin',
  'turn_confidence', 'previous_turn_id', 'continuation_reason',
  'actor_scope', 'flow_scope', 'content_class', 'classifier_version', 'local_submit_id',
]);

function stripTurnEnrichment(payload: any): any {
  let stripped = false;
  for (const key of Object.keys(payload ?? {})) {
    if (TURN_ENRICHMENT_FIELDS.has(key)) { stripped = true; break; }
  }
  if (!stripped) return payload;
  const clone: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!TURN_ENRICHMENT_FIELDS.has(key)) clone[key] = value;
  }
  return clone;
}

function eventHashInput(sessionId: string, eventType: string, payload: any): string {
  const receipt = receiptIdentity(sessionId,eventType,payload)
  if (receipt) return receipt
  const stableEventId = typeof payload?.event_id === 'string' ? payload.event_id : '';
  if (stableEventId) return `${sessionId}:${eventType}:event:${stableEventId}`;
  const stableRequestId = typeof payload?.request_id === 'string' ? payload.request_id : '';
  if (stableRequestId) return `${sessionId}:${eventType}:request:${stableRequestId}`;
  // Only discard transport seq when a stable business identity exists. Events
  // such as user_text may legitimately repeat with identical content, so their
  // seq remains part of the fallback fingerprint. Derived turn/classification
  // enrichment is stripped first so the fallback hash stays upgrade-stable.
  return `${sessionId}:${eventType}:${JSON.stringify(stripTurnEnrichment(payload))}`;
}

// During a rolling upgrade old workers can only find v1 keys. Flip the
// writer together after every worker and maintenance reader understands v2.
function ingressWriteKeys([current, legacy]: [string, string]): [preferred: string, alternate: string] {
  return process.env.POCKETCTL_PERSISTED_DIGEST_V2 === 'true' ? [current, legacy] : [legacy, current];
}

function eventWriteKeys(input: string): [string, string] {
  return ingressWriteKeys(eventIngressDigests(input));
}

function existingEventKey(session: string, preferred: string, alternate: string): string {
  return `COALESCE((SELECT event_hash FROM events
    WHERE session_id=${session}::text AND event_hash IN (${preferred}::text,${alternate}::text)
    ORDER BY (event_hash=${preferred}::text) DESC LIMIT 1),${preferred}::text)`;
}

export async function insertEvent(pool: pg.Pool, sessionId: string, eventType: string, payload: any): Promise<number> {
  const persistedPayload = sanitizeJSONBPayload(payload);
  const payloadStr = JSON.stringify(persistedPayload);
  const hashInput = eventHashInput(sessionId, eventType, persistedPayload);
  const [hash, alternateHash] = eventWriteKeys(hashInput);
  const result = await pool.query(
    `INSERT INTO events (session_id, event_type, payload, event_hash)
     VALUES ($1::text, $2, $3, ${existingEventKey('$1', '$4', '$5')})
     ON CONFLICT (session_id, event_hash) DO NOTHING
     RETURNING id`,
    [sessionId, eventType, payloadStr, hash, alternateHash]
  );
  if (result.rows.length > 0) {
    return result.rows[0].id;
  }
  return 0; // deduplicated
}

/**
 * Persist a daemon event with bounded retries. The relay forwards events to
 * clients immediately, but the DB write was previously fire-and-forget
 * (`insertEvent(...).catch(console.error)`) — a transient DB blip (e.g. a
 * Postgres restart during deploy) silently dropped the row, so the event
 * vanished on the next replay. Retrying across short backoffs rides out those
 * blips. Resolves with the inserted row id (0 if deduped) on durable success;
 * REJECTS after exhausting all attempts, so callers that gate a delivery ack on
 * persistence can withhold the ack and let the daemon replay the event later.
 */
export async function persistEvent(pool: pg.Pool, sessionId: string, eventType: string, payload: any, attempts = 5): Promise<number> {
  let delay = 100;
  for (let i = 0; i < attempts; i++) {
    try {
      return await insertEvent(pool, sessionId, eventType, payload);
    } catch (e) {
      if (i === attempts - 1) throw e; // exhausted → reject (caller withholds ack)
      await new Promise((r) => setTimeout(r, delay));
      delay *= 3; // 100 → 300 → 900 → 2700ms (~4s total budget)
    }
  }
  /* unreachable */ return 0;
}

/** Raised when a client event names a session the caller does not own. */
export class ClientEventOwnershipError extends Error {
  constructor() {
    super('session not found or not owned')
    this.name = 'ClientEventOwnershipError'
  }
}

/** Raised when a client-only event races with observer reclassification. */
export class ClientEventObserverReadOnlyError extends Error {
  readonly code = OBSERVER_READ_ONLY_CODE;
  readonly permanent = true;
  constructor() {
    super('observer session is read-only')
    this.name = 'ClientEventObserverReadOnlyError'
  }
}

export interface OwnedClientEventResult {
  eventId: number;
  inserted: boolean;
}

interface OwnedClientSessionRow {
  user_id: number | null;
  source: string | null;
}

async function persistOwnedClientEventInTransaction(
  client: Pick<pg.PoolClient, 'query'>,
  userId: number,
  sessionId: string,
  eventType: string,
  payload: any,
  journalSink: ExtensionJournalSink | null,
  session: OwnedClientSessionRow,
): Promise<OwnedClientEventResult> {
  const persistedPayload = sanitizeJSONBPayload(payload);
  const payloadStr = JSON.stringify(persistedPayload);
  const [hash, alternateHash] = eventWriteKeys(eventHashInput(sessionId, eventType, persistedPayload));
  const result = await client.query(
    `INSERT INTO events (session_id, event_type, payload, event_hash, user_id)
     VALUES ($1::text, $2, $3, ${existingEventKey('$1', '$4', '$6')}, $5)
     ON CONFLICT (session_id, event_hash) DO UPDATE
       SET user_id = events.user_id
     RETURNING id, (xmax = 0) AS inserted`,
    [sessionId, eventType, payloadStr, hash, userId, alternateHash],
  );
  const eventRow = result.rows[0];
  if (!eventRow) throw new Error('owned client event row unavailable');
  const inserted = eventRow.inserted === undefined || eventRow.inserted === true || eventRow.inserted === 't';
  if (inserted && eventType === 'user_text') {
    await advanceSessionActivity(client, sessionId, new Date());
  }
  if (journalSink) {
    const eligibility = extensionJournalEligibility({
      ownerUserId: session.user_id,
      ledgerSessionId: sessionId,
      sessionId,
      sessionSource: session.source,
    });
    if (!eligibility.journal) {
      if (eligibility.reason === 'skipped_no_owner') throw new ExtensionJournalOwnerMissingError()
    } else {
      await journalSink.appendCanonicalEvent(client, {
        sourceEventId: Number(eventRow.id),
        ownerUserId: userId,
        sessionId,
        eventType,
        occurredAt: null,
        payload,
      })
    }
  }
  return { eventId: Number(eventRow.id), inserted }
}

/**
 * ADR-0003 single client-event persistence: ownership check, dedup insert and
 * Source Journal append share one session-fenced transaction. The DO UPDATE
 * path returns the existing row so replay can repair an older missing journal
 * row without duplicating feed identity.
 */
export async function persistOwnedClientEvent(
  pool: pg.Pool,
  userId: number,
  sessionId: string,
  eventType: string,
  payload: any,
  journalSink: ExtensionJournalSink | null,
): Promise<OwnedClientEventResult> {
  return withSessionMaterializationFence(pool, sessionId, async (client) => {
    const session = await client.query<{ user_id: number | null; source: string | null }>(
      `SELECT user_id, source FROM sessions WHERE session_id = $1`,
      [sessionId],
    );
    const row = session.rows[0];
    if (!row || row.user_id !== userId || sessionId.startsWith('pending-')) {
      throw new ClientEventOwnershipError();
    }
    return persistOwnedClientEventInTransaction(
      client, userId, sessionId, eventType, payload, journalSink, row,
    )
  })
}

export interface OwnedLocalCommandPairResult {
  userText: OwnedClientEventResult;
  commandReceipt: OwnedClientEventResult;
}

/**
 * Persist one client-side slash-command projection as a single atomic unit.
 * The authoritative session row is re-read only after the cross-process fence
 * is held, closing the stale-policy window against observer reclassification.
 * Both canonical rows, activity, and both journal appends commit or roll back
 * together; the internal primitive avoids a nested advisory transaction.
 */
export async function persistOwnedLocalCommandPair(
  pool: pg.Pool,
  userId: number,
  sessionId: string,
  userTextPayload: any,
  commandReceiptPayload: any,
  journalSink: ExtensionJournalSink | null,
): Promise<OwnedLocalCommandPairResult> {
  return withSessionMaterializationFence(pool, sessionId, async (client) => {
    const session = await client.query<OwnedClientSessionRow & { agent_type: string | null }>(
      `SELECT user_id, agent_type, source FROM sessions WHERE session_id = $1`,
      [sessionId],
    );
    const row = session.rows[0];
    if (!row || row.user_id !== userId || sessionId.startsWith('pending-')) {
      throw new ClientEventOwnershipError();
    }
    if (isObserverAgentType(row.agent_type)) {
      throw new ClientEventObserverReadOnlyError();
    }
    const userText = await persistOwnedClientEventInTransaction(
      client, userId, sessionId, 'user_text', userTextPayload, journalSink, row,
    );
    const commandReceipt = await persistOwnedClientEventInTransaction(
      client, userId, sessionId, 'command_receipt', commandReceiptPayload, journalSink, row,
    );
    return { userText, commandReceipt }
  })
}

export interface PersistedEventEffect {
  rowID: number;
  inserted: boolean;
  completed: boolean;
  nextStep: number;
}

export async function advanceSessionActivity(pool: Pick<pg.Pool, 'query'>, sessionId: string, activityAt: Date): Promise<void> {
  if (!Number.isFinite(activityAt.getTime())) throw new Error('invalid session activity time');
  await pool.query(
    `UPDATE sessions
     SET last_activity_at = GREATEST(COALESCE(last_activity_at, $2::timestamptz), $2::timestamptz),
         last_business_activity_at = GREATEST(last_business_activity_at, $2::timestamptz),
         activity_verified = true,
         activity_epoch = activity_epoch + CASE
           WHEN last_activity_at IS NULL OR last_activity_at < $2::timestamptz OR NOT activity_verified THEN 1 ELSE 0 END,
         updated_at = NOW()
     WHERE session_id = $1`,
    [sessionId, activityAt],
  );
}

// Discovery carries source time, not a business activity edge. Never move a
// known newer time backwards. Older snapshots cannot verify ambiguous legacy
// timestamps; those rows stay excluded until provenance is explicitly audited.
export async function restoreSessionActivity(pool: Pick<pg.Pool, 'query'>, sessionId: string, activityAt: Date): Promise<void> {
  if (!Number.isFinite(activityAt.getTime())) throw new Error('invalid session activity time');
  await pool.query(
    `UPDATE sessions
     SET last_activity_at = GREATEST(last_activity_at, $2::timestamptz),
         activity_verified = activity_verified OR last_activity_at IS NULL OR last_activity_at <= $2::timestamptz,
         activity_epoch = activity_epoch + CASE
           WHEN last_activity_at IS NULL OR last_activity_at < $2::timestamptz
             OR (NOT activity_verified AND last_activity_at <= $2::timestamptz) THEN 1 ELSE 0 END,
         updated_at = NOW()
     WHERE session_id = $1`,
    [sessionId, activityAt],
  );
}

/**
 * Persist an event together with a durable pending-effect marker. Conflict
 * replay returns the existing marker, allowing an unfinished effect to resume
 * while a completed event remains a pure dedup/ack.
 */
export async function persistEventWithEffect(
  pool: pg.Pool,
  sessionId: string,
  eventType: string,
  payload: any,
  attempts = 5,
  userId: number | null = null,
  hashSessionId: string = sessionId,
  logicalSourceSessionId: string = sessionId,
): Promise<PersistedEventEffect> {
  const persistedPayload = sanitizeJSONBPayload(payload);
  const payloadStr = JSON.stringify(persistedPayload);
  const hashInput = eventHashInput(hashSessionId, eventType, persistedPayload);
  const [hash, alternateHash] = eventWriteKeys(hashInput);
  let delay = 100;
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await pool.query(
        `INSERT INTO events (session_id, event_type, payload, event_hash, effect_status, effect_step, user_id, logical_source_session_id)
         VALUES ($1::text, $2, $3, ${existingEventKey('$1', '$4', '$7')}, 'pending', 0, $5, $6)
         ON CONFLICT (session_id, event_hash) DO UPDATE
         SET event_hash = EXCLUDED.event_hash,
             user_id = events.user_id
         RETURNING id, (xmax = 0) AS inserted, effect_status, effect_step, user_id, owner_retired`,
        [sessionId, eventType, payloadStr, hash, userId, logicalSourceSessionId, alternateHash],
      );
      const row = result.rows[0];
      if (!row) throw new Error('event ledger row unavailable');
      if (row.owner_retired) throw new UnknownDaemonSessionError();
      if ('user_id' in row && row.user_id !== userId) throw new SessionOwnershipViolationError();
      const inserted = row.inserted === undefined || row.inserted === true || row.inserted === 't';
      return {
        rowID: Number(row.id),
        inserted,
        // `none` marks rows created before/without durable effects and must not
        // replay historical side effects after this migration.
        completed: ['completed', 'none', 'abandoned'].includes(row.effect_status),
        nextStep: Number(row.effect_step) || 0,
      };
    } catch (e) {
      if (i === attempts - 1) throw e;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 3;
    }
  }
  throw new Error('unreachable');
}

export async function advanceEventEffectStep(pool: pg.Pool, eventID: number, nextStep: number): Promise<void> {
  await pool.query(
    `UPDATE events SET effect_step = GREATEST(effect_step, $2) WHERE id = $1 AND effect_status = 'pending'`,
    [eventID, nextStep],
  );
}
type ContentBatchMember = { eventType: string; payload: Record<string, unknown>; userId: number }

function prepareContentBatch(sessionId: string, inputs: ContentBatchMember[]) {
  return inputs.map((input, ordinal) => {
    const payload = sanitizeJSONBPayload(input.payload)
    const [event_hash, alternate_hash] = eventWriteKeys(eventHashInput(sessionId, input.eventType, payload))
    return { ordinal, session_id: sessionId, event_type: input.eventType, payload, user_id: input.userId, event_hash, alternate_hash }
  })
}

// Resolve persisted keys once under the caller's session fence. Keep the
// requested key in the result so each receipt resolves to its canonical row.
const contentBatchKeys = `WITH members AS (
  SELECT d.*, ${existingEventKey('d.session_id', 'd.event_hash', 'd.alternate_hash')} AS stored_hash
  FROM jsonb_to_recordset($1::jsonb) AS d(ordinal int,session_id text,event_type text,payload jsonb,
    event_hash text,alternate_hash text,user_id int)
)`

/** Existing or repeated identities must use the exact canonical-replay and effect-resumption path. */
export async function persistFreshLiveContent(client: pg.PoolClient, sessionId: string, inputs: ContentBatchMember[]): Promise<number[]> {
  const members = prepareContentBatch(sessionId, inputs)
  const result = await client.query(`${contentBatchKeys}, written AS (
    INSERT INTO events (session_id,event_type,payload,event_hash,effect_status,effect_step,user_id,logical_source_session_id)
    SELECT session_id,event_type,payload,stored_hash,'pending',0,user_id,session_id
    FROM members ORDER BY ordinal ON CONFLICT(session_id,event_hash) DO NOTHING RETURNING id,event_hash
  )
  SELECT written.id,members.event_hash FROM members JOIN written ON written.event_hash=members.stored_hash`, [JSON.stringify(members)])
  const ids = new Map(result.rows.map(row => [row.event_hash, Number(row.id)]))
  if (result.rowCount !== members.length || ids.size !== members.length ||
      new Set(ids.values()).size !== members.length || members.some(member => !ids.has(member.event_hash))) {
    throw new Error('live identity requires canonical replay')
  }
  return members.map(member => ids.get(member.event_hash)!)
}

/** Caller holds the session fence and has proved this batch has no effects. */
export async function persistReplayContentBatch(client: Pick<pg.PoolClient, 'query'>, sessionId: string, inputs: ContentBatchMember[]): Promise<PersistedEventEffect[]> {
  const prepared = prepareContentBatch(sessionId, inputs);
  const result = await client.query(`${contentBatchKeys}, unique_members AS (
    SELECT DISTINCT ON (stored_hash) * FROM members ORDER BY stored_hash, ordinal
  ), written AS (
    INSERT INTO events(session_id,event_type,payload,event_hash,effect_status,effect_step,user_id)
    SELECT session_id,event_type,payload,stored_hash,'completed',0,user_id FROM unique_members ORDER BY ordinal
    ON CONFLICT(session_id,event_hash) DO UPDATE
    SET event_hash=EXCLUDED.event_hash,user_id=events.user_id
    RETURNING id,event_hash,user_id,owner_retired,(xmax=0) AS inserted,effect_status,effect_step
  )
  SELECT written.id,members.event_hash,written.user_id,written.owner_retired,
    written.inserted,written.effect_status,written.effect_step
  FROM members JOIN written ON written.event_hash=members.stored_hash`, [JSON.stringify(prepared)]);
  const indexed = new Map(result.rows.map(row => [row.event_hash, row]));
  return prepared.map(item => {
    const row = indexed.get(item.event_hash);
    // An older pending ledger can have unfinished effects even when today's
    // duplicate payload omits them. Roll back and run the original effect path.
    if (!row || row.owner_retired || !['completed', 'none', 'abandoned'].includes(row.effect_status) || Number(row.user_id) !== item.user_id) {
      throw new Error('replay content batch requires ordinary materialization');
    }
    return { rowID: Number(row.id), inserted: row.inserted === true || row.inserted === 't', completed: true, nextStep: Number(row.effect_step) || 0 };
  });
}

export async function completeEventEffect(pool: pg.Pool, eventID: number): Promise<void> {
  await pool.query(`UPDATE events SET effect_status = 'completed' WHERE id = $1 AND effect_status <> 'abandoned'`, [eventID]);
}

/**
 * Atomically grant one approval/question push effect per durable owner/request.
 * Callers hold the materialization transaction: a failed external push rolls
 * this insert back, so a fresh Worker can retry rather than being suppressed.
 */
export async function claimRequestPushEffect(
  pool: pg.Pool,
  userId: number,
  requestId: string,
  eventId: number,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO request_push_effect (user_id, request_id, event_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, request_id) DO NOTHING
     RETURNING event_id`,
    [userId, requestId, eventId],
  )
  return (result.rowCount ?? 0) === 1
}

export async function getEventEffectState(
  pool: pg.Pool,
  eventID: number,
): Promise<{ completed: boolean; nextStep: number; ownerRetired:boolean } | null> {
  const result = await pool.query(
    `SELECT effect_status, effect_step, owner_retired FROM events WHERE id = $1`,
    [eventID],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    completed: ['completed', 'none', 'abandoned'].includes(row.effect_status),
    ownerRetired:row.owner_retired===true,
    nextStep: Number(row.effect_step) || 0,
  };
}

/** Atomically checkpoint and apply the only non-idempotent generic DB effect. */
export async function incrementSessionTokensForEvent(
  pool: pg.Pool,
  eventID: number,
  nextStep: number,
  sessionId: string,
  u: TokenUsageDelta,
  factOptions: TokenUsageFactWriteOptions = {},
): Promise<void> {
  const inp = Math.max(0, u.input_tokens || 0);
  const out = Math.max(0, u.output_tokens || 0);
  const cr = Math.max(0, u.cache_read_tokens || 0);
  const cc = Math.max(0, u.cache_create_tokens || 0);
  const reasoning = Math.max(0, u.reasoning_tokens || 0);
  const reportedTotal = Math.max(0, u.total_tokens || 0);
  const total = inp + out + cr + cc;
  const result = await pool.query(
    `WITH session_target AS (
       SELECT session_id, user_id, daemon_id, agent_type, model
       FROM sessions WHERE session_id = $8 FOR UPDATE
     ), checkpoint AS (
       UPDATE events SET effect_step = $2
       WHERE id = $1 AND effect_status = 'pending' AND effect_step < $2
         AND EXISTS (SELECT 1 FROM session_target)
       RETURNING 1
     ), session_update AS (
       UPDATE sessions SET
       total_tokens = COALESCE(total_tokens, 0) + $3,
       tok_input = COALESCE(tok_input, 0) + $4,
       tok_output = COALESCE(tok_output, 0) + $5,
       tok_cache_read = COALESCE(tok_cache_read, 0) + $6,
       tok_cache_create = COALESCE(tok_cache_create, 0) + $7,
       updated_at = NOW()
       WHERE session_id = $8 AND EXISTS (SELECT 1 FROM checkpoint)
       RETURNING 1
     ), fact_insert AS (
       INSERT INTO token_usage_facts (
         fact_key, source_event_id, user_id, daemon_id, session_id, agent_type, model,
         usage_date, recorded_at, input, output, cache_read, cache_create,
         reasoning, reported_total, requests
       )
       SELECT
         COALESCE(NULLIF($13::text, ''), 'event:' || $1), $1,
         session_target.user_id, session_target.daemon_id, session_target.session_id,
         COALESCE(NULLIF(session_target.agent_type, ''), 'unknown'),
         COALESCE(NULLIF(session_target.model, ''), 'unknown'),
         (COALESCE($10::timestamptz, NOW()) AT TIME ZONE 'UTC')::date,
         COALESCE($10::timestamptz, NOW()), $4, $5, $6, $7, $11, $12, 1
       FROM session_target
       WHERE $9::boolean AND session_target.user_id IS NOT NULL
         AND session_target.daemon_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM checkpoint)
       ON CONFLICT DO NOTHING
       RETURNING 1
     )
     SELECT
       EXISTS (SELECT 1 FROM session_target) AS session_exists,
       EXISTS (SELECT 1 FROM checkpoint) AS claimed,
       EXISTS (SELECT 1 FROM session_update) AS applied`,
    [eventID, nextStep, total, inp, out, cr, cc, sessionId,
     factOptions.writeFact === true, factOptions.receivedAt ?? null,
     reasoning, reportedTotal, factOptions.factKey ?? null],
  );
  const outcome = result.rows[0];
  if (!outcome?.session_exists) throw new Error(`session missing for token effect: ${sessionId}`);
  if (outcome.claimed && !outcome.applied) throw new Error(`token effect checkpoint was not applied: ${sessionId}`);
}

export interface TokenUsageFactInput {
  factKey: string;
  userId: number | null;
  daemonId: string;
  sessionId: string;
  agentType?: string;
  model?: string;
  receivedAt?: Date | null;
  usage: TokenUsageDelta;
}

/** Checkpoint an immutable usage fact without mutating a session accumulator. */
export async function recordTokenUsageFactForEvent(
  pool: pg.Pool,
  eventID: number,
  nextStep: number,
  input: TokenUsageFactInput,
): Promise<void> {
  const usage = input.usage;
  await pool.query(
    `WITH checkpoint AS (
       UPDATE events SET effect_step = $2
       WHERE id = $1 AND effect_status = 'pending' AND effect_step < $2
       RETURNING 1
     ), fact_insert AS (
       INSERT INTO token_usage_facts (
         fact_key, source_event_id, user_id, daemon_id, session_id,
         agent_type, model, usage_date, recorded_at, input, output,
         cache_read, cache_create, reasoning, reported_total, requests
       )
       SELECT $3, $1, $4, $5, $6, COALESCE(NULLIF($7, ''), 'unknown'),
              COALESCE(NULLIF($8, ''), 'unknown'),
              (COALESCE($9::timestamptz, NOW()) AT TIME ZONE 'UTC')::date,
              COALESCE($9::timestamptz, NOW()), $10, $11, $12, $13, $14, $15, 1
       WHERE $4::int IS NOT NULL AND EXISTS (SELECT 1 FROM checkpoint)
       ON CONFLICT DO NOTHING
     )
     SELECT EXISTS (SELECT 1 FROM checkpoint) AS claimed`,
    [
      eventID, nextStep, input.factKey, input.userId, input.daemonId, input.sessionId,
      input.agentType || 'unknown', input.model || 'unknown', input.receivedAt ?? null,
      Math.max(0, usage.input_tokens || 0), Math.max(0, usage.output_tokens || 0),
      Math.max(0, usage.cache_read_tokens || 0), Math.max(0, usage.cache_create_tokens || 0),
      Math.max(0, usage.reasoning_tokens || 0), Math.max(0, usage.total_tokens || 0),
    ],
  );
}

export async function getEventsAfter(pool: pg.Pool, sessionId: string, lastSeq: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS} FROM events WHERE session_id = $1 AND id > $2 ORDER BY id ASC`,
    [sessionId, lastSeq]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

// session-history-pagination: backward queries (recent N / cursor-before N).
// Returns rows in id DESC order (newest first); client reverses for rendering.
export async function getRecentEvents(pool: pg.Pool, sessionId: string, limit: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS} FROM events WHERE session_id = $1 ORDER BY id DESC LIMIT $2`,
    [sessionId, limit]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

export async function getEventsBefore(pool: pg.Pool, sessionId: string, cursor: number, limit: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS} FROM events WHERE session_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3`,
    [sessionId, cursor, limit]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

export async function getLatestAgentPlan(pool: pg.Pool, sessionId: string): Promise<any | undefined> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS}
     FROM events
     WHERE session_id = $1 AND event_type = 'agent_plan'
     ORDER BY
       CASE
         WHEN jsonb_typeof(COALESCE(payload,body_header)->'revision') = 'number'
          AND (COALESCE(payload,body_header)->>'revision') ~ '^[1-9][0-9]*$'
         THEN (COALESCE(payload,body_header)->>'revision')::numeric
         ELSE NULL
       END DESC NULLS LAST,
       id DESC
     LIMIT 1`,
    [sessionId],
  );
  return (await hydratePostgresEventRows(pool, sessionId, result.rows))[0];
}

// Select compact metadata/IDs before loading payloads: sorting complete JSON
// bodies spills large session task histories to disk even when only a few heads win.
export async function getLatestAgentTaskLists(pool: pg.Pool, sessionId: string): Promise<any[]> {
  const result = await pool.query(LATEST_AGENT_TASK_LISTS_SQL, [sessionId]);
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

export const LATEST_AGENT_TASK_LISTS_SQL = `WITH latest_task_ids AS MATERIALIZED (
  SELECT DISTINCT ON (event_type, COALESCE(body_header->>'part_id', payload->>'part_id', event_type)) id
  FROM events WHERE session_id = $1 AND event_type IN ('agent_plan','agent_todo')
    AND COALESCE(COALESCE(payload,body_header)->>'agent_id', '') = ''
  ORDER BY event_type, COALESCE(body_header->>'part_id', payload->>'part_id', event_type),
    CASE WHEN event_type = 'agent_plan'
      AND (COALESCE(body_header->>'revision', payload->>'revision')) ~ '^[1-9][0-9]*$'
      THEN (COALESCE(body_header->>'revision', payload->>'revision'))::numeric ELSE 0 END DESC,
    id DESC
)
SELECT e.id, e.session_id, e.event_type, e.payload, e.created_at,
  ${EVENT_BODY_COLUMNS.split(', ').map(column => `e.${column}`).join(', ')}
FROM events e JOIN latest_task_ids ON latest_task_ids.id=e.id ORDER BY e.id`;

/** A real server-side deadline; hydration retains the original authenticated
 * reader and pool. The router additionally bounds acquisition and object I/O. */
export async function getLatestAgentTaskListsWithTimeout(pool: pg.Pool, sessionId: string): Promise<any[]> {
  const client = await pool.connect();
  let rows: any[];
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('statement_timeout', '1000', true)");
    rows = (await client.query(LATEST_AGENT_TASK_LISTS_SQL, [sessionId])).rows;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return hydratePostgresEventRows(pool, sessionId, rows);
}

export interface CompleteBackwardReplayPage {
  events: any[];
  oldestId: number;
  logicalCount: number;
  hasMore: boolean;
}

export interface CompleteForwardReplayPage {
  events: any[];
  oldestId: number;
  newestId: number;
  logicalCount: number;
  hasMore: boolean;
}

interface ReplayFilter {
  where: string;
  params: any[];
}

// PostgreSQL needs the explicit key predicate to use idx_events_body_agent_id_desc.
function subagentEventFilter(parameter: number): string {
  return `COALESCE(payload,body_header) ? 'agent_id' AND COALESCE(payload,body_header)->>'agent_id' = $${parameter}`;
}

function completeReplayFilter(sessionId: string, beforeId: number | undefined, agentId?: string): ReplayFilter {
  const params: any[] = [sessionId];
  const clauses = ['session_id = $1'];
  if (agentId) {
    params.push(agentId);
    clauses.push(subagentEventFilter(params.length));
  }
  if (beforeId !== undefined && beforeId > 0) {
    params.push(beforeId);
    clauses.push(`id < $${params.length}`);
  }
  return { where: clauses.join(' AND '), params };
}

async function readBackwardReplayHeads(
  pool: pg.Pool,
  sessionId: string,
  beforeId: number | undefined,
  limit: number,
  agentId?: string,
): Promise<any[]> {
  const filter = completeReplayFilter(sessionId, beforeId, agentId);
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, xmin::text AS replay_version, logical_source_session_id, ${EVENT_BODY_COLUMNS}
     FROM events
     WHERE ${filter.where}
     ORDER BY id DESC LIMIT $${filter.params.length + 1}`,
    [...filter.params, limit],
  );
  observeReplayScan('backward', result.rows);
  return result.rows;
}

async function hasOlderReplayEvent(
  pool: pg.Pool,
  sessionId: string,
  oldestId: number,
  agentId?: string,
): Promise<boolean> {
  const filter = completeReplayFilter(sessionId, oldestId, agentId);
  const result = await pool.query(
    `SELECT 1 FROM events WHERE ${filter.where} LIMIT 1`,
    filter.params,
  );
  return result.rows.length > 0;
}

/**
 * Builds one backward page that never begins in the middle of a chunked
 * content stream. The database is scanned newest-first for efficient cursor
 * pagination, then the selected contiguous interval is returned oldest-first.
 */
/** ZCode uploads subagent children as independent sessions: a replay_subagent
 * agent_id may BE a child session id rather than an agent bucket inside the
 * parent's events. Detect that storage shape so the router can replay the
 * child session directly. Claude/Codex agent ids never match a session row,
 * so they keep the parent-bucket path unchanged. */
export async function isIndependentChildSession(
  pool: pg.Pool,
  parentSessionId: string,
  agentId: string,
  userId: number,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT child.session_id FROM sessions child JOIN sessions parent ON parent.session_id = child.parent_session_id
     WHERE child.session_id = $1 AND child.is_subagent AND parent.session_id = $2
       AND ${historySessionSQL('child', '$3')} AND ${historySessionSQL('parent', '$3')}`,
    [agentId, parentSessionId, userId]
  )
  return (result.rowCount ?? 0) > 0
}

export async function getCompleteBackwardReplayPage(
  pool: pg.Pool,
  sessionId: string,
  beforeId: number | undefined,
  logicalLimit: number,
  agentId?: string,
  smallInitialPage = false,
): Promise<CompleteBackwardReplayPage> {
  const limit = Math.max(1, Math.trunc(logicalLimit));
  const baseLimit = Math.max(smallInitialPage && beforeId === undefined ? 24 : 100, limit * 2);
  const longStreamBatchSize = 256;
  const scan = new BackwardReplayScan();
  const rowsDesc: any[] = [];
  let scanCursor = beforeId;
  let scannedHeads = 0;
  let allowExpansion = baseLimit < longStreamBatchSize;

  while (true) {
    const longStream = allowExpansion
      ? scan.streamWithRemainingChunks(longStreamBatchSize) : undefined;
    // Align ordinary reads to the original windows, including after a wide read.
    // This keeps a failure in a later window from invalidating a complete page.
    const ordinaryLimit = baseLimit - (scannedHeads % baseLimit);
    const scanLimit = longStream ? longStreamBatchSize : ordinaryLimit;
    const heads = await readBackwardReplayHeads(pool, sessionId, scanCursor, scanLimit, agentId);

    // A sequence gap can put chunk zero much closer than predicted. A cold
    // head can also hide that boundary. Keep speculative rows beyond the
    // ordinary window out of archive IO and authority checks in either case.
    const containsColdBody = heads.some(row => row.payload == null || row.body_storage === 'cold');
    if (containsColdBody) allowExpansion = false;
    const uncertainBoundary = longStream && heads.length > ordinaryLimit && (containsColdBody ||
      heads.some(row => row.payload?.stream_id === longStream && row.payload.chunk_seq === 0));
    const consumed = uncertainBoundary ? heads.slice(0, ordinaryLimit) : heads;
    const rows = await hydratePostgresEventRows(pool, sessionId, consumed);
    const boundary = scan.consume(rows, limit);
    if (boundary) {
      rowsDesc.push(...rows.slice(0, boundary.endIndex + 1));
      const events = rowsDesc.reverse();
      const oldestId = events[0].id;
      return {
        events,
        oldestId,
        logicalCount: boundary.logicalCount,
        hasMore: await hasOlderReplayEvent(pool, sessionId, oldestId, agentId),
      };
    }

    rowsDesc.push(...rows);
    if (consumed.length === heads.length && heads.length < scanLimit) break;
    scannedHeads += consumed.length;
    // Retired or foreign heads can be filtered during hydration. Only the
    // consumed SQL rows establish the next cursor and physical end of history.
    scanCursor = consumed[consumed.length - 1].id;
  }

  if (rowsDesc.length === 0) {
    return { events: [], oldestId: beforeId ?? 0, logicalCount: 0, hasMore: false };
  }

  const events = [...rowsDesc].reverse();
  const oldestId = events[0].id;
  if (hasOpenReplayStreams(rowsDesc)) {
    console.warn('[history-replay] reached oldest event before stream boundary', {
      sessionId,
      agentId,
      oldestId,
    });
  }
  return {
    events,
    oldestId,
    logicalCount: scan.logicalCount,
    hasMore: await hasOlderReplayEvent(pool, sessionId, oldestId, agentId),
  };
}

function completeForwardReplayFilter(sessionId: string, afterId: number, agentId?: string): ReplayFilter {
  const params: any[] = [sessionId, Math.max(0, afterId)];
  const clauses = ['session_id = $1', 'id > $2'];
  if (agentId) {
    params.push(agentId);
    clauses.push(subagentEventFilter(params.length));
  }
  return { where: clauses.join(' AND '), params };
}

async function scanForwardReplayEvents(
  pool: pg.Pool,
  sessionId: string,
  afterId: number,
  limit: number,
  agentId?: string,
): Promise<any[]> {
  const filter = completeForwardReplayFilter(sessionId, afterId, agentId);
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, xmin::text AS replay_version, logical_source_session_id, ${EVENT_BODY_COLUMNS}
     FROM events
     WHERE ${filter.where}
     ORDER BY id ASC LIMIT $${filter.params.length + 1}`,
    [...filter.params, limit],
  );
  observeReplayScan('forward', result.rows);
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

async function hasNewerReplayEvent(
  pool: pg.Pool,
  sessionId: string,
  newestId: number,
  agentId?: string,
): Promise<boolean> {
  const filter = completeForwardReplayFilter(sessionId, newestId, agentId);
  const result = await pool.query(
    `SELECT 1 FROM events WHERE ${filter.where} LIMIT 1`,
    filter.params,
  );
  return result.rows.length > 0;
}

/**
 * Builds one forward page that never ends in the middle of a chunked content
 * stream. The returned interval is ordered oldest-first and can be appended
 * directly by clients that already hold `afterId`.
 */
export async function getCompleteForwardReplayPage(
  pool: pg.Pool,
  sessionId: string,
  afterId: number,
  logicalLimit: number,
  agentId?: string,
): Promise<CompleteForwardReplayPage> {
  const cursor = Math.max(0, Math.trunc(afterId));
  const limit = Math.max(1, Math.trunc(logicalLimit));
  const scanLimit = Math.max(100, limit * 2);
  const rowsAsc: any[] = [];
  let scanCursor = cursor;

  while (true) {
    const rows = await scanForwardReplayEvents(pool, sessionId, scanCursor, scanLimit, agentId);
    if (rows.length === 0) break;
    rowsAsc.push(...rows);

    const boundary = findCompleteForwardReplayBoundary(rowsAsc, limit);
    if (boundary) {
      const events = rowsAsc.slice(0, boundary.endIndex + 1);
      const oldestId = events[0].id;
      const newestId = events[events.length - 1].id;
      const bufferedNewerRows = boundary.endIndex + 1 < rowsAsc.length;
      return {
        events,
        oldestId,
        newestId,
        logicalCount: boundary.logicalCount,
        hasMore: bufferedNewerRows || await hasNewerReplayEvent(pool, sessionId, newestId, agentId),
      };
    }

    scanCursor = rows[rows.length - 1].id;
    if (rows.length < scanLimit) break;
  }

  if (rowsAsc.length === 0) {
    return { events: [], oldestId: cursor, newestId: cursor, logicalCount: 0, hasMore: false };
  }

  const oldestId = rowsAsc[0].id;
  const newestId = rowsAsc[rowsAsc.length - 1].id;
  if (hasOpenForwardReplayStreams(rowsAsc)) {
    console.warn('[history-replay] reached newest event before forward stream boundary', {
      sessionId,
      agentId,
      oldestId,
      newestId,
    });
  }
  return {
    events: rowsAsc,
    oldestId,
    newestId,
    logicalCount: countReplayLogicalItems(rowsAsc),
    hasMore: await hasNewerReplayEvent(pool, sessionId, newestId, agentId),
  };
}

export async function getSessionStatus(pool: pg.Pool, sessionId: string): Promise<string | null> {
  const result = await pool.query(
    `SELECT status FROM sessions WHERE session_id = $1`,
    [sessionId]
  );
  return result.rows[0]?.status ?? null;
}

export interface SessionRuntimePolicy {
  isSubagent?: boolean;
  daemonId: string | null;
  agentType: string;
  source: string | null;
  controlMode: string | null;
  capabilities: string[];
  syncStoppedAt?: Date | null;
  personalReadOnly?: boolean;
  status: string | null;
}

/**
 * Load the server-owned routing/control facts for one user session. Ownership
 * is part of the lookup itself: callers cannot first authorize one row and
 * later derive policy from a different tenant's row.
 */
export async function getSessionRuntimePolicy(
  pool: Pick<pg.Pool,'query'>,
  sessionId: string,
  userId: number,
): Promise<SessionRuntimePolicy | null> {
  const result = await pool.query(
    `WITH owned_session AS (
       SELECT 1 FROM sessions
       WHERE session_id = $1 AND user_id = $2 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')
     )
     SELECT s.daemon_id, s.agent_type, s.source, s.control_mode, s.capabilities, s.status, s.sync_stopped_at, s.is_subagent,
       (s.archived_at IS NOT NULL OR COALESCE(s.is_subagent,false) OR s.parent_session_id IS NOT NULL
         OR s.source='observer' OR d.daemon_id IS NULL) AS personal_read_only
     FROM sessions s LEFT JOIN daemons d ON d.daemon_id=s.daemon_id AND d.user_id=s.user_id
     WHERE EXISTS (SELECT 1 FROM owned_session)
       AND s.session_id = $1 AND s.user_id = $2 AND s.session_id NOT LIKE 'pending-%'`,
    [sessionId, userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    daemonId: typeof row.daemon_id === 'string' ? row.daemon_id : null,
    agentType: typeof row.agent_type === 'string' ? row.agent_type : '',
    source: typeof row.source === 'string' ? row.source : null,
    controlMode: typeof row.control_mode === 'string' ? row.control_mode : null,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    status: typeof row.status === 'string' ? row.status : null,
    ...(row.sync_stopped_at ? {syncStoppedAt: row.sync_stopped_at} : {}),
    ...(row.is_subagent ? {isSubagent: true} : {}),
    ...(row.personal_read_only ? {personalReadOnly:true} : {}),
  };
}

export async function getSessionRuntime(pool: pg.Pool, sessionId: string): Promise<{ status: string | null; turnStartedAt: string | null; lastActivityAt: string | null }> {
  const result = await pool.query(
    `SELECT status, turn_started_at, last_activity_at FROM sessions WHERE session_id = $1`,
    [sessionId]
  );
  const row = result.rows[0];
  return {
    status: row?.status ?? null,
    turnStartedAt: row?.turn_started_at ? new Date(row.turn_started_at).toISOString() : null,
    lastActivityAt: row?.last_activity_at ? new Date(row.last_activity_at).toISOString() : null,
  };
}

export async function getRecentSubagentEvents(pool: pg.Pool, sessionId: string, agentId: string, limit: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS}
     FROM events
     WHERE session_id = $1 AND ${subagentEventFilter(2)}
     ORDER BY id DESC LIMIT $3`,
    [sessionId, agentId, limit]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

export async function getSubagentEventsBefore(pool: pg.Pool, sessionId: string, agentId: string, cursor: number, limit: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS}
     FROM events
     WHERE session_id = $1 AND ${subagentEventFilter(2)} AND id < $3
     ORDER BY id DESC LIMIT $4`,
    [sessionId, agentId, cursor, limit]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}

export interface SessionListPage {
  sessions: any[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface SessionListCursor {
  version: 2;
  pinned: number;
  pinnedAt: string;
  activityAt: string;
  sessionId: string;
}

// 内部：带 children 聚合的列表（listSessions / listSessionsByUser 共用）
export async function listSessionsWithChildren(pool: pg.Pool, whereUser?: number): Promise<any[]> {
  const baseParams: any[] = [];
  const userClause = whereUser !== undefined ? 'AND s.user_id = $1' : '';
  if (whereUser !== undefined) baseParams.push(whereUser);
  const result = await pool.query(
    `SELECT s.session_id, s.daemon_id, s.agent_type, s.active_agent, s.cwd, s.title, s.source, s.status,
            s.sync_stopped_at, s.control_mode, s.capabilities, s.codex_home_id, s.codex_home_label,
            s.created_at, s.updated_at, s.last_activity_at, s.turn_started_at, s.exit_reason, s.subagent_count, s.pinned, s.pinned_at,
            s.project_id, s.archived_at, s.manual_rank, s.membership_changed_at, s.new_badge_pending,
            s.model, s.effort, s.parent_session_id, s.is_subagent, s.root_session_id,
            s.total_tokens, s.tok_input, s.tok_output, s.tok_cache_read, s.tok_cache_create,
            d.status AS daemon_status, d.hostname AS hostname, d.alias AS daemon_alias
     FROM sessions s
     LEFT JOIN daemons d ON s.daemon_id = d.daemon_id
     WHERE s.session_id NOT LIKE 'pending-%' AND s.content_state NOT IN ('deleting','deleted')
       AND s.archived_at IS NULL AND ${visibleDesktopSession('s')}
       AND COALESCE(s.is_subagent, false) = false ${userClause}
     ORDER BY s.pinned DESC, s.pinned_at DESC NULLS LAST, COALESCE(s.last_activity_at, s.created_at) DESC`,
    baseParams
  );
  // 一次查全部 subagents，按 parent 分组（避免 N+1）
  const subs = await pool.query(
    `SELECT parent_session_id, agent_id, kind, agent_type, title, status, token_in, token_out, token_cache, token_cache_create
     FROM subagents WHERE ${visibleSubagent} ORDER BY created_at ASC`
  );
  const { byParent, sumChildren } = groupSubagentsByParent(subs.rows);
  return result.rows.map((row: any) => serializeSessionRow(row, byParent, sumChildren));
}

function groupSubagentsByParent(rows: any[]): { byParent: Map<string, any[]>; sumChildren: Map<string, number> } {
  const byParent = new Map<string, any[]>();
  const sumChildren = new Map<string, number>();
  for (const r of rows) {
    // node-postgres returns BIGINT as strings. Normalize at the API boundary so
    // clients cannot accidentally concatenate token fields with JavaScript `+`.
    const tokenIn = Number(r.token_in || 0);
    const tokenOut = Number(r.token_out || 0);
    const tokenCache = Number(r.token_cache || 0);
    const tokenCacheCreate = Number(r.token_cache_create || 0);
    if (!byParent.has(r.parent_session_id)) byParent.set(r.parent_session_id, []);
    byParent.get(r.parent_session_id)!.push({
      agentId: r.agent_id, kind: r.kind, agentType: r.agent_type, title: r.title,
      status: r.status, tokenIn, tokenOut, tokenCache, tokenCacheCreate,
    });
    // 累加该 child 的四列 token 之和到其 parent 桶，用于把子用量并入 totalTokens。
    const childSum = tokenIn + tokenOut + tokenCache + tokenCacheCreate;
    sumChildren.set(r.parent_session_id, (sumChildren.get(r.parent_session_id) ?? 0) + childSum);
  }
  return { byParent, sumChildren };
}

function serializeSessionRow(row: any, byParent: Map<string, any[]>, sumChildren?: Map<string, number>): any {
  const childSum = sumChildren?.get(row.session_id) ?? 0;
  const children = byParent.get(row.session_id) || [];
  return {
    ...row,
    control_mode: row.control_mode ?? (row.agent_type === 'opencode' ? 'legacy_read_only' : null),
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    // totalTokens = 父会话自身用量 + Σ所有子智能体用量（让 UI 标注的「含子智能体」名副其实；
    // 父明细 tok_input/output/cache_* 不并子项，保留 breakdown 展开）。
    totalTokens: parseInt(row.total_tokens ?? 0, 10) + childSum,
    tokInput: parseInt(row.tok_input ?? 0, 10),
    tokOutput: parseInt(row.tok_output ?? 0, 10),
    tokCacheRead: parseInt(row.tok_cache_read ?? 0, 10),
    tokCacheCreate: parseInt(row.tok_cache_create ?? 0, 10),
    total_tokens: undefined, tok_input: undefined, tok_output: undefined, tok_cache_read: undefined, tok_cache_create: undefined,
    sort_pinned: undefined, sort_pinned_at: undefined, sort_activity_at: undefined,
    daemon_online: row.daemon_status === 'online',
    daemon_alias: row.daemon_alias ?? null,
    daemon_status: undefined,
    subagent_count: children.length,
    children,
  };
}

function decodeSessionListCursor(cursor?: string | null): SessionListCursor | null {
  if (!cursor || cursor === '0') return null;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed.version === 2 &&
      (parsed.pinned === 0 || parsed.pinned === 1) &&
      typeof parsed.pinnedAt === 'string' &&
      typeof parsed.activityAt === 'string' &&
      typeof parsed.sessionId === 'string'
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function encodeSessionListCursor(row: any): string {
  const cursor: SessionListCursor = {
    version: 2,
    pinned: Number(row.sort_pinned ?? 0),
    pinnedAt: new Date(row.sort_pinned_at).toISOString(),
    activityAt: new Date(row.sort_activity_at).toISOString(),
    sessionId: row.session_id,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Page top-level sessions for one daemon using a keyset cursor. */
export async function listSessionsPageByDaemon(pool: pg.Pool, opts: {
  userId?: number;
  daemonId: string;
  limit: number;
  cursor?: string | null;
}): Promise<SessionListPage> {
  const limit = Math.max(1, Math.min(opts.limit, 100));
  const cursor = decodeSessionListCursor(opts.cursor);
  const params: any[] = [opts.daemonId, limit + 1];
  const userClause = opts.userId !== undefined ? `AND s.user_id = $${params.length + 1}` : '';
  if (opts.userId !== undefined) params.push(opts.userId);
  let cursorClause = '';
  if (cursor) {
    const start = params.length + 1;
    params.push(cursor.pinned, cursor.pinnedAt, cursor.activityAt, cursor.sessionId);
    cursorClause = `
       AND (
         (CASE WHEN s.pinned THEN 1 ELSE 0 END),
         COALESCE(s.pinned_at, '1970-01-01T00:00:00Z'::timestamptz),
         COALESCE(s.last_activity_at, s.created_at),
         s.session_id
       ) < ($${start}, $${start + 1}::timestamptz, $${start + 2}::timestamptz, $${start + 3})`;
  }

  const queryStartedAt = Date.now();
  const result = await pool.query(
    `SELECT s.session_id, s.daemon_id, s.agent_type, s.active_agent, s.cwd, s.title, s.source, s.status,
            s.sync_stopped_at, s.control_mode, s.capabilities, s.codex_home_id, s.codex_home_label,
            s.created_at, s.updated_at, s.last_activity_at, s.exit_reason, s.subagent_count, s.pinned, s.pinned_at,
            s.project_id, s.archived_at, s.manual_rank, s.membership_changed_at, s.new_badge_pending,
            s.model, s.effort, s.parent_session_id, s.is_subagent, s.root_session_id,
            s.total_tokens, s.tok_input, s.tok_output, s.tok_cache_read, s.tok_cache_create,
            d.status AS daemon_status, d.hostname AS hostname, d.alias AS daemon_alias,
            CASE WHEN s.pinned THEN 1 ELSE 0 END AS sort_pinned,
            COALESCE(s.pinned_at, '1970-01-01T00:00:00Z'::timestamptz) AS sort_pinned_at,
            COALESCE(s.last_activity_at, s.created_at) AS sort_activity_at
     FROM sessions s
     LEFT JOIN daemons d ON s.daemon_id = d.daemon_id
     WHERE s.session_id NOT LIKE 'pending-%' AND s.content_state NOT IN ('deleting','deleted')
       AND s.archived_at IS NULL AND ${visibleDesktopSession('s')}
       AND s.daemon_id = $1
       AND COALESCE(s.is_subagent, false) = false
       ${userClause}
       ${cursorClause}
     ORDER BY CASE WHEN s.pinned THEN 1 ELSE 0 END DESC,
              COALESCE(s.pinned_at, '1970-01-01T00:00:00Z'::timestamptz) DESC,
              COALESCE(s.last_activity_at, s.created_at) DESC,
              s.session_id DESC
     LIMIT $2`,
    params
  );
  if (process.env.SESSION_LIST_DEBUG === '1') {
    console.log('[session_list] page query', {
      daemonId: opts.daemonId,
      limit,
      cursor: !!cursor,
      rows: result.rows.length,
      elapsedMs: Date.now() - queryStartedAt,
    });
  }

  const pageRows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  const parentIds = pageRows.map((row: any) => row.session_id);
  let byParent = new Map<string, any[]>();
  let sumChildren = new Map<string, number>();
  if (parentIds.length > 0) {
    const childrenStartedAt = Date.now();
    const subs = await pool.query(
      `SELECT parent_session_id, agent_id, kind, agent_type, title, status, token_in, token_out, token_cache, token_cache_create
       FROM subagents WHERE parent_session_id = ANY($1) AND ${visibleSubagent} ORDER BY created_at ASC`,
      [parentIds]
    );
    if (process.env.SESSION_LIST_DEBUG === '1') {
      console.log('[session_list] children query', {
        daemonId: opts.daemonId,
        parents: parentIds.length,
        rows: subs.rows.length,
        elapsedMs: Date.now() - childrenStartedAt,
      });
    }
    ({ byParent, sumChildren } = groupSubagentsByParent(subs.rows));
  }

  return {
    sessions: pageRows.map((row: any) => serializeSessionRow(row, byParent, sumChildren)),
    hasMore,
    nextCursor: hasMore ? encodeSessionListCursor(pageRows[pageRows.length - 1]) : null,
  };
}

/** 取一个会话的 token 拆分 —— parent.totalTokens = 父会话自身用量 + Σ各子代理用量；
 *  parent.tokInput/Output/CacheRead/CacheCreate 仅父会话自身明细（不并子项，供 breakdown 展开）；
 *  children 为各子代理明细。未知 session 返回 null。 */
export async function getSessionTokenBreakdown(pool: pg.Pool, userId: number, sessionId: string): Promise<{
  parent: { totalTokens: number; tokInput: number; tokOutput: number; tokCacheRead: number; tokCacheCreate: number };
  children: Array<{ agentId: string; agentType: string; title: string; tokenIn: number; tokenOut: number; tokenCache: number; tokenCacheCreate: number }>;
} | null> {
  const sess = await pool.query(
    `SELECT total_tokens, tok_input, tok_output, tok_cache_read, tok_cache_create
     FROM sessions WHERE session_id = $1 AND user_id = $2 AND content_state NOT IN ('deleting','deleted')`,
    [sessionId, userId]
  );
  if ((sess.rowCount ?? 0) === 0) return null;
  const r = sess.rows[0];
  const children = await listSubagentsByParent(pool, sessionId);
  // totalTokens 含子代理：Σ各 child 的四列之和。
  const childSum = children.reduce((acc: number, c: any) =>
    acc + Number(c.tokenIn || 0) + Number(c.tokenOut || 0)
      + Number(c.tokenCache || 0) + Number(c.tokenCacheCreate || 0), 0);
  return {
    parent: {
      totalTokens: parseInt(r.total_tokens ?? 0, 10) + childSum,
      tokInput: parseInt(r.tok_input ?? 0, 10),
      tokOutput: parseInt(r.tok_output ?? 0, 10),
      tokCacheRead: parseInt(r.tok_cache_read ?? 0, 10),
      tokCacheCreate: parseInt(r.tok_cache_create ?? 0, 10),
    },
    children,
  };
}

export async function upsertSession(pool: pg.Pool, sessionId: string, daemonId: string, agentType: string, cwd: string, status: string, title?: string, source?: string, exitReason?: string, userId?: number, model?: string, controlMode?: string, capabilities?: string[], codexHomeId?: string, codexHomeLabel?: string, terminalStartedAt?: string, forkedFromId?: unknown): Promise<void> {
  if(userId!=null)await pool.query('SELECT public.adopt_native_session_owner($1,$2,$3)',[sessionId,userId,daemonId]);
  await assertDaemonSessionAccess(pool,{sessionId,daemonId,userId:userId??null,policy:'allow_create'});
  const result = await pool.query(
    `INSERT INTO sessions (session_id, daemon_id, agent_type, cwd, title, source, status, exit_reason, user_id, model, control_mode, capabilities, codex_home_id, codex_home_label, new_badge_pending, created_at, updated_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14,
       ($6::varchar(16) = 'terminal' AND $15::timestamptz IS NOT NULL
        AND $15::timestamptz >= (SELECT enabled_at FROM session_organization_cutover WHERE key='terminal-new-v1')
        AND $15::timestamptz <= NOW() + interval '5 minutes'), NOW(), NOW()
     ON CONFLICT (session_id) DO UPDATE SET
       daemon_id = $2,
       status = $7,
       turn_started_at = CASE
         WHEN $7 IN ('idle', 'exited', 'completed', 'failed', 'stopped', 'terminated', 'abandoned', 'error', 'killed')
           THEN NULL
         ELSE sessions.turn_started_at
       END,
       agent_type = COALESCE(NULLIF($3, ''), sessions.agent_type),
       cwd = COALESCE(NULLIF($4, ''), sessions.cwd),
       title = COALESCE($5, sessions.title),
       source = CASE
         WHEN sessions.source = 'daemon' AND $6::varchar(16) = 'terminal' AND sessions.agent_type <> '' THEN sessions.source
         ELSE COALESCE($6, sessions.source)
       END,
       new_badge_pending = CASE
         WHEN sessions.source = 'daemon' AND sessions.agent_type = ''
           AND sessions.new_badge_seen_at IS NULL AND EXCLUDED.new_badge_pending
           THEN true ELSE sessions.new_badge_pending END,
       exit_reason = CASE
         WHEN $7 IN ('exited', 'completed', 'error', 'killed')
           THEN COALESCE($8, sessions.exit_reason)
         ELSE NULL
       END,
       user_id = CASE WHEN $9 IS NOT NULL THEN $9 ELSE sessions.user_id END,
       model = COALESCE($10, sessions.model),
       control_mode = COALESCE($11, sessions.control_mode),
       capabilities = COALESCE($12::jsonb, sessions.capabilities),
       codex_home_id = COALESCE($13, sessions.codex_home_id),
       codex_home_label = COALESCE($14, sessions.codex_home_label),
       updated_at = NOW()
     WHERE sessions.user_id = EXCLUDED.user_id
        OR (sessions.user_id IS NULL AND sessions.daemon_id = EXCLUDED.daemon_id)
     RETURNING session_id`,
    [sessionId, daemonId, agentType, cwd, title || null, source || 'daemon', status, exitReason || null, userId || null, model || null, controlMode || null, capabilities ? JSON.stringify(capabilities) : null, codexHomeId || null, codexHomeLabel || null, terminalStartedAt || null]
  );
  // A conflict update refused by the ownership guard returns zero rows. That
  // is a permanent security rejection, never a silent success.
  if ((result.rowCount ?? 0) === 0 && !result.rows[0]) {
    throw new SessionOwnershipViolationError();
  }
  if (agentType === 'codex' || agentType === 'codex-desktop') {
    await linkCodexSubagentSessions(pool, sessionId);
    if (agentType === 'codex' && userId != null && typeof forkedFromId === 'string'
        && /^[a-zA-Z0-9_-]{1,64}$/.test(forkedFromId) && forkedFromId !== sessionId) {
      await pool.query(`INSERT INTO codex_session_forks(child_id,origin_id) VALUES ($1,$2)
        ON CONFLICT (child_id) DO NOTHING`, [sessionId, forkedFromId]);
    }
  }
}

/**
 * Reclassify historical facts only after the ownership-guarded observer upsert
 * has established the exact session identity. The materializer calls this in
 * the same per-session fenced transaction and effect step as that upsert, so a
 * crash cannot checkpoint one half without the other. No accounting value or
 * source event is rewritten.
 */
export async function reclassifyCodexDesktopTokenUsageFacts(
  pool: pg.Pool,
  sessionId: string,
  userId: number,
): Promise<void> {
  await pool.query(
    `UPDATE token_usage_facts AS fact
     SET agent_type = 'codex-desktop'
     FROM sessions AS session
     WHERE session.session_id = $1
       AND session.user_id = $2
       AND session.agent_type = 'codex-desktop'
       AND fact.session_id = session.session_id
       AND fact.user_id = session.user_id
       AND fact.agent_type = 'codex'`,
    [sessionId, userId],
  )
}

export async function updateSessionControl(pool: pg.Pool, sessionId: string, controlMode: string, capabilities: string[]): Promise<void> {
  await pool.query(
    // Opening a session refreshes its control claim. A no-op must not
    // advance the revision used by concurrent handoff history checks.
    `UPDATE sessions SET control_mode = $1, capabilities = $2::jsonb, updated_at = NOW()
     WHERE session_id = $3 AND (control_mode IS DISTINCT FROM $1 OR capabilities IS DISTINCT FROM $2::jsonb)`,
    [controlMode, JSON.stringify(capabilities), sessionId],
  );
}

export async function ensureDaemonSessionIdentity(pool: pg.Pool, sessionId: string, daemonId: string, userId?: number): Promise<void> {
  if(userId!=null)await pool.query('SELECT public.adopt_native_session_owner($1,$2,$3)',[sessionId,userId,daemonId]);
  await assertDaemonSessionAccess(pool,{sessionId,daemonId,userId:userId??null,policy:'allow_create'});
  const result = await pool.query(
    `INSERT INTO sessions (session_id, daemon_id, agent_type, cwd, source, status, user_id, created_at, updated_at)
     VALUES ($1, $2, '', '', 'daemon', 'running', $3, NOW(), NOW())
     ON CONFLICT (session_id) DO UPDATE SET
       daemon_id = $2,
       source = 'daemon',
       user_id = CASE WHEN $3 IS NOT NULL THEN $3 ELSE sessions.user_id END,
       updated_at = NOW()
     WHERE sessions.user_id = EXCLUDED.user_id
        OR (sessions.user_id IS NULL AND sessions.daemon_id = EXCLUDED.daemon_id)
     RETURNING session_id`,
    [sessionId, daemonId, userId || null]
  );
  if (!result.rows[0] && (result.rowCount ?? 0) === 0) {
    throw new SessionOwnershipViolationError();
  }
}

/**
 * Atomically rename a daemon session under the cross-tenant ownership rule:
 * the old id must be owned by the calling daemon/user, the new id must be
 * free, and events migrate only when the session row update succeeded. Row
 * locks are taken in sorted id order so two crossing renames cannot deadlock.
 * Accepts the session-materialization fence client (caller-owned transaction)
 * or a standalone Pool (own transaction).
 */
export async function renameOwnedDaemonSession(
  queryable: pg.Pool | Pick<pg.PoolClient, 'query'>,
  input: {
    oldSessionId: string;
    newSessionId: string;
    daemonId: string;
    userId: number | null;
  },
): Promise<boolean> {
  // A PoolClient from the session fence exposes release(); a standalone Pool
  // does not. Both happen to expose connect(), so release is the discriminator.
  const isPool = typeof (queryable as pg.Pool).connect === 'function'
    && !('release' in (queryable as object));
  const client: Pick<pg.PoolClient, 'query'> = isPool
    ? await (queryable as pg.Pool).connect()
    : (queryable as Pick<pg.PoolClient, 'query'>);
  const run = async (): Promise<boolean> => {
    const ids = await nativeSessionFenceSet(client,[input.oldSessionId,input.newSessionId]);
    for(const id of ids) await lockSessionMaterializationFence(client,id);
    if(input.userId!=null)await client.query('SELECT public.adopt_native_session_owner($1,$2,$3)',[input.oldSessionId,input.userId,input.daemonId]);
    const [first, second] = [input.oldSessionId, input.newSessionId].sort();
    const locked = await client.query(
      `SELECT session_id, user_id, daemon_id FROM sessions
       WHERE session_id IN ($1, $2) ORDER BY session_id FOR UPDATE`,
      [first, second],
    );
    const byId = new Map<string, DaemonSessionRow & { session_id: string }>(
      locked.rows.map((row) => [String(row.session_id), row]),
    );
    const oldRow = byId.get(input.oldSessionId);
    const newRow = byId.get(input.newSessionId);
    if (!oldRow) {
      // Replaying an already-applied rename is idempotent when we still own
      // the renamed row; any other missing old id is a permanent rejection.
      if (await nativeRenameReplay(client,input)) return false;
      throw new UnknownDaemonSessionError();
    }
    if (!daemonSessionAccessAllowed(oldRow, input)) throw new SessionOwnershipViolationError();
    if (newRow || (await client.query('SELECT 1 FROM session_aliases WHERE old_session_id=$1 UNION ALL SELECT 1 FROM deleted_sessions WHERE session_id=$1',[input.newSessionId])).rows.length) throw new SessionOwnershipViolationError();
    if(ids.length>=32) throw new SessionOwnershipViolationError();
    await client.query(`INSERT INTO session_aliases(old_session_id,next_session_id,owner_user_id,original_daemon_id,request_daemon_id) VALUES($1,$2,$3,$4,$5)`,[input.oldSessionId,input.newSessionId,oldRow.user_id,oldRow.daemon_id,input.daemonId]);
    const moved = await client.query(
      `UPDATE sessions SET
         session_id = $2,
         daemon_id = $3,
         user_id = COALESCE($4::int, sessions.user_id),
         updated_at = NOW()
       WHERE session_id = $1`,
      [input.oldSessionId, input.newSessionId, input.daemonId, input.userId],
    );
    if ((moved.rowCount ?? 0) === 0) throw new UnknownDaemonSessionError();
    await client.query(
      `UPDATE session_sync_admissions SET session_id = $2
       WHERE session_id = $1 AND user_id = $3 AND daemon_id = $4`,
      [input.oldSessionId,input.newSessionId,input.userId,input.daemonId],
    );
    await client.query(
      `UPDATE session_message_admissions
       SET canonical_session_id = $2,
           session_aliases = CASE WHEN session_aliases ? $1 THEN session_aliases ELSE session_aliases || to_jsonb($1::text) END
       WHERE COALESCE(canonical_session_id,session_id) = $1 AND user_id = $3 AND daemon_id = $4`,
      [input.oldSessionId,input.newSessionId,input.userId,input.daemonId],
    );
    await client.query(
      `UPDATE events SET session_id = $2 WHERE session_id = $1`,
      [input.oldSessionId, input.newSessionId],
    );
    return true;
  };
  try {
    const prepared=await nativeSessionFenceSet(client,[input.oldSessionId,input.newSessionId]);
    if (isPool) await client.query('BEGIN');
    for(const id of prepared)await lockSessionMaterializationFence(client,id);
    if(JSON.stringify(prepared)!==JSON.stringify(await nativeSessionFenceSet(client,[input.oldSessionId,input.newSessionId])))throw Object.assign(new Error('native_alias_set_changed'),{code:'55P03'});
    const renamed = await run();
    if (isPool) await client.query('COMMIT');
    return renamed;
  } catch (error) {
    if (isPool) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (isPool) (client as pg.PoolClient).release();
  }
}

/** Increment subagent_count for a session. */
export async function incrementSubagentCount(pool: pg.Pool, sessionId: string): Promise<void> {
  await pool.query(
    `UPDATE sessions SET subagent_count = subagent_count + 1, updated_at = NOW() WHERE session_id = $1`,
    [sessionId]
  );
}

/** Upsert a subagent row keyed by (parent_session_id, agent_id). */
export async function upsertSubagent(pool: pg.Pool, parentSessionId: string, agentId: string, kind: string, toolUseId?: string, agentType?: string, title?: string): Promise<void> {
  await pool.query(
    `INSERT INTO subagents (parent_session_id, agent_id, kind, tool_use_id, agent_type, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
     ON CONFLICT (parent_session_id, agent_id) DO UPDATE SET
       kind = $3,
       tool_use_id = COALESCE($4, subagents.tool_use_id),
       agent_type = COALESCE($5, subagents.agent_type),
       title = COALESCE($6, subagents.title),
       updated_at = NOW()`,
    [parentSessionId, agentId, kind, toolUseId || null, agentType || null, title || null]
  );
}

/** Persist a child turn lifecycle, creating a placeholder when lifecycle
 * arrives before subagent_discovered. The later relation upsert preserves it. */
export async function upsertSubagentStatus(
  pool: Pick<pg.Pool, 'query'>,
  parentSessionId: string,
  agentId: string,
  status: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO subagents (parent_session_id, agent_id, status, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (parent_session_id, agent_id) DO UPDATE SET
       status = EXCLUDED.status,
       updated_at = NOW()`,
    [parentSessionId, agentId, status],
  )
}

export interface SubagentRelation {
  parentSessionId: string;
  agentId: string;
  rootSessionId: string;
  kind: string;
  toolUseId?: string;
  agentType?: string;
  title?: string;
}

export async function getCodexSubagentParent(
  db: Pick<pg.Pool, 'query'>, childId: string, daemonId: string, userId: number | null,
): Promise<string | null> {
  const result = await db.query(
    `SELECT parent.session_id FROM sessions child JOIN sessions parent ON parent.session_id = child.parent_session_id
      WHERE child.session_id = $1 AND child.is_subagent AND child.daemon_id = $2
        AND child.user_id IS NOT DISTINCT FROM $3::int
        AND parent.daemon_id = child.daemon_id AND parent.user_id IS NOT DISTINCT FROM child.user_id`,
    [childId, daemonId, userId],
  );
  return result.rows[0]?.session_id ?? null;
}

// Codex discovery stores children under the root conversation in subagents.
// Reconcile either endpoint as it arrives. Omitting the ID repairs already
// persisted duplicate rows during migration, without replaying history or usage.
async function linkCodexSubagentSessions(db: Pick<pg.Pool, 'query'>, sessionId?: string): Promise<void> {
  await db.query(
    `UPDATE sessions AS child
        SET is_subagent = true, parent_session_id = parent.session_id,
            root_session_id = COALESCE(parent.root_session_id, parent.session_id)
       FROM subagents AS link
       JOIN sessions AS parent ON parent.session_id = link.parent_session_id
      WHERE link.kind = 'codex_subagent' AND link.agent_id = child.session_id
        AND child.session_id <> parent.session_id AND child.agent_type = 'codex'
        AND parent.agent_type IN ('codex', 'codex-desktop')
        AND child.daemon_id = parent.daemon_id AND child.user_id IS NOT DISTINCT FROM parent.user_id
        AND (child.parent_session_id IS NULL OR child.parent_session_id = parent.session_id)
        AND (child.is_subagent, child.parent_session_id, child.root_session_id) IS DISTINCT FROM
            (true, parent.session_id, COALESCE(parent.root_session_id, parent.session_id))
        AND NOT EXISTS (SELECT 1 FROM subagents AS other
                         WHERE other.kind = 'codex_subagent' AND other.agent_id = link.agent_id
                           AND other.parent_session_id <> link.parent_session_id)
        ${sessionId === undefined ? '' : 'AND (link.agent_id = $1 OR link.parent_session_id = $1)'}`,
    sessionId === undefined ? [] : [sessionId],
  );
}

/** Apply one subagent relation on the caller's existing transaction. */
export async function reconcileSubagentInTransaction(
  client: Pick<pg.PoolClient, 'query'>,
  relation: SubagentRelation,
): Promise<void> {
  await client.query(
    `INSERT INTO subagents (parent_session_id, agent_id, kind, tool_use_id, agent_type, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
     ON CONFLICT (parent_session_id, agent_id) DO UPDATE SET
       kind = EXCLUDED.kind,
       tool_use_id = COALESCE(EXCLUDED.tool_use_id, subagents.tool_use_id),
       agent_type = COALESCE(EXCLUDED.agent_type, subagents.agent_type),
       title = COALESCE(EXCLUDED.title, subagents.title),
       updated_at = NOW()`,
    [relation.parentSessionId, relation.agentId, relation.kind,
      relation.toolUseId ?? null, relation.agentType ?? null, relation.title ?? null]
  );
  if (relation.kind === 'codex_subagent') {
    await linkCodexSubagentSessions(client, relation.agentId);
    // Remove only pre-event_id Codex history written by older daemons. New
    // stable events are protected even if they arrive while this transaction
    // is running; Claude history is outside this migration.
    await client.query(
      `DELETE FROM events
       WHERE session_id = $1
         AND ${subagentEventFilter(2)}
         AND COALESCE(COALESCE(payload,body_header)->>'event_id', '') = ''`,
      [relation.parentSessionId, relation.agentId]
    );
  } else {
    await client.query(
      `UPDATE sessions AS child
       SET is_subagent = true, parent_session_id = $1, root_session_id = $2, updated_at = NOW()
       FROM sessions AS parent
       WHERE child.session_id = $3 AND parent.session_id = $1
         AND child.session_id <> parent.session_id
         AND child.user_id IS NOT DISTINCT FROM parent.user_id
         AND child.daemon_id = parent.daemon_id`,
      [relation.parentSessionId, relation.rootSessionId, relation.agentId]
    );
  }
  await client.query(
    `UPDATE sessions SET subagent_count = (
       SELECT COUNT(*)::int FROM subagents WHERE parent_session_id = $1
     ), updated_at = NOW()
     WHERE session_id = $1`,
    [relation.parentSessionId]
  );
}

/** Reconcile one child relation and any legacy top-level session row.
 * Token totals are rebuilt from rollout subagent_usage events; copying the
 * legacy session snapshot here would double-count the first history replay. */
export async function reconcileSubagent(pool: pg.Pool, relation: SubagentRelation): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (relation.kind === 'codex_subagent' || relation.kind === 'sdk_session') {
      const ids = await nativeSessionFenceSet(client, [relation.parentSessionId, relation.agentId]);
      for (const id of ids) await lockSessionMaterializationFence(client, id);
    }
    await reconcileSubagentInTransaction(client, relation);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Accumulate token usage into a subagent row. Uses INSERT ON CONFLICT so it
 *  is idempotent and self-creates the row if subagent_usage arrives before
 *  subagent_discovered (out-of-order or discovery dropped on backpressure).
 *  P1a: 补 cache_create 列（修复此前被丢弃的 cache_create_tokens）。 */
export async function addSubagentUsage(pool: pg.Pool, parentSessionId: string, agentId: string, inputTokens: number, outputTokens: number, cacheRead: number, cacheCreate: number): Promise<void> {
  await pool.query(
    `INSERT INTO subagents (parent_session_id, agent_id, token_in, token_out, token_cache, token_cache_create, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (parent_session_id, agent_id) DO UPDATE SET
       token_in = subagents.token_in + $3,
       token_out = subagents.token_out + $4,
       token_cache = subagents.token_cache + $5,
       token_cache_create = subagents.token_cache_create + $6,
       updated_at = NOW()`,
    [parentSessionId, agentId, inputTokens, outputTokens, cacheRead, cacheCreate]
  );
}

export interface SubagentUsageRecord {
  daemonId: string;
  seq?: number;
  eventId: string;
  parentSessionId: string;
  agentId: string;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreate: number;
}

/** Durably deduplicate and accumulate one child usage record in one transaction. */
export async function recordSubagentUsageInTransaction(
  client: Pick<pg.PoolClient, 'query'>,
  usage: SubagentUsageRecord,
): Promise<boolean> {
  const hashInput = usage.eventId
    ? `${usage.parentSessionId}:${usage.agentId}:event:${usage.eventId}`
    : `${usage.parentSessionId}:${usage.agentId}:${usage.inputTokens}:${usage.outputTokens}:${usage.cacheRead}:${usage.cacheCreate}`;
  const [usageHash, alternateHash] = ingressWriteKeys(subagentUsageDigests(hashInput));
  const seen = await client.query(
    `INSERT INTO subagent_usage_seen (daemon_id, usage_hash, seq, agent_id)
     SELECT $1::text, $2::char(16), $3, $4
     WHERE NOT EXISTS (SELECT 1 FROM subagent_usage_seen
       WHERE daemon_id=$1::text AND usage_hash IN ($2::char(16),$5::char(16)))
     ON CONFLICT DO NOTHING
     RETURNING usage_hash`,
    [usage.daemonId, usageHash, usage.seq ?? null, usage.agentId, alternateHash]
  );
  if ((seen.rowCount ?? 0) === 0) {
    return false;
  }
  await client.query(
    `INSERT INTO subagents (parent_session_id, agent_id, token_in, token_out, token_cache, token_cache_create, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (parent_session_id, agent_id) DO UPDATE SET
       token_in = subagents.token_in + $3,
       token_out = subagents.token_out + $4,
       token_cache = subagents.token_cache + $5,
       token_cache_create = subagents.token_cache_create + $6,
       updated_at = NOW()`,
    [usage.parentSessionId, usage.agentId, usage.inputTokens, usage.outputTokens, usage.cacheRead, usage.cacheCreate]
  );
  return true;
}

export async function recordSubagentUsage(pool: pg.Pool, usage: SubagentUsageRecord): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const applied = await recordSubagentUsageInTransaction(client, usage);
    await client.query('COMMIT');
    return applied;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** List subagents for one parent session (camelCased for clients). */
export async function listSubagentsByParent(pool: pg.Pool, parentSessionId: string): Promise<any[]> {
  const result = await pool.query(
    `SELECT agent_id, kind, agent_type, title, status, token_in, token_out, token_cache, token_cache_create
     FROM subagents WHERE parent_session_id = $1 AND ${visibleSubagent} ORDER BY created_at ASC`,
    [parentSessionId]
  );
  return result.rows.map((r: any) => ({
    agentId: r.agent_id, kind: r.kind, agentType: r.agent_type, title: r.title,
    status: r.status, tokenIn: r.token_in, tokenOut: r.token_out,
    tokenCache: r.token_cache, tokenCacheCreate: r.token_cache_create,
  }));
}

/** Mark sessions as completed if their daemon has been offline for > 5 minutes. */
export async function cleanStaleSessions(pool: pg.Pool, connected: readonly string[] = []): Promise<void> {
  // A crashed Relay may never have persisted its disconnect. Reconcile on
  // registration, preserving live sockets and other Relays' recent heartbeats.
  // Keep the age check in the UPDATE so a concurrent reconnect wins.
  await pool.query(`
    UPDATE daemons SET status = 'offline'
    WHERE status = 'online' AND last_heartbeat <= NOW() - INTERVAL '5 minutes'
      AND daemon_id <> ALL($1::varchar[])`, [connected]);
  await pool.query(`
    UPDATE sessions SET status = 'completed', turn_started_at = NULL, updated_at = NOW()
    WHERE status IN ('running', 'busy', 'retry')
      AND NOT EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.user_id=sessions.user_id AND a.session_id=sessions.session_id AND a.state='admitted')
      AND NOT ($2::boolean AND EXISTS (SELECT 1 FROM users u CROSS JOIN quota_policy_current h JOIN quota_policy_versions v USING(version)
        WHERE u.id=sessions.user_id AND NOT COALESCE(u.whitelist,false)
          AND v.policy->'plans'->(CASE WHEN u.plan='pro' THEN 'pro' ELSE 'free' END)->>'maxConcurrentSessions' IS NOT NULL))
      AND daemon_id <> ALL($1::varchar[])
      AND daemon_id NOT IN (SELECT daemon_id FROM daemons WHERE status = 'online' AND last_heartbeat > NOW() - INTERVAL '5 minutes')
  `, [connected,process.env.QUOTA_ENFORCEMENT==='enforce' && process.env.POCKETCTL_MODE!=='self-hosted']);
  // Also purge ghost pending-* sessions older than 10 minutes
  await pool.query(`
    DELETE FROM sessions
    WHERE session_id LIKE 'pending-%'
      AND created_at < NOW() - INTERVAL '10 minutes'
  `);
}

/**
 * Reconcile a daemon's sessions against the live set it reports on (re)connect.
 * A sync-capable census can also close missing pre-policy local idle rows
 * which have no previous registration in session_sync_admissions.
 * Any session this daemon owns that is still 'running'/'busy'/'retry' in the DB but NOT
 * in `activeSessionIds` is a zombie: its agent process ended without a terminal
 * session_status (daemon restart / machine sleep / crash mid-turn), so the row
 * is frozen "executing" forever — cleanStaleSessions can't help while the daemon
 * is online. Close them. An empty `activeSessionIds` (daemon has no live sessions)
 * correctly closes all of this daemon's lingering executing rows.
 * Returns the closed session IDs so the caller can notify clients.
 */
export async function reconcileDaemonSessions(
  pool: pg.Pool,
  daemonId: string,
  activeSessionIds: string[],
  registrationId: string,
  syncCapable = false,
  emptyDesktopIds: string[] = [],
): Promise<string[]> {
  const client = await retryAdmission(()=>pool.connect());
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `SELECT registration_id FROM daemons
       WHERE daemon_id = $1 AND registration_id = $2
       FOR UPDATE`,
      [daemonId, registrationId],
    );
    if (!claim.rows[0]) {
      await client.query('COMMIT');
      return [];
    }
    // A reconnect may retire an unmaterialized claim from an older
    // registration. A concurrent grant made by this connection must survive.
    await client.query(`DELETE FROM session_sync_admissions WHERE daemon_id=$1
      AND state='pending' AND registration_id IS DISTINCT FROM $3
      AND session_id <> ALL($2::text[])`,[daemonId,activeSessionIds,registrationId]);
    const res = await client.query(
      `UPDATE sessions SET status = 'completed', turn_started_at = NULL, updated_at = NOW()
       WHERE daemon_id = $1
         AND (status IN ('running', 'busy', 'retry')
             OR ($4::boolean AND source='daemon' AND status IN ('idle','waiting','waiting_approval','waiting_question'))
             OR ($4::boolean AND status='idle' AND user_id=(SELECT user_id FROM daemons WHERE daemon_id=$1)
               AND ${LEGACY_LOCAL_SESSION})
             OR (status IN ('idle','waiting','waiting_approval','waiting_question')
              AND EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.session_id=sessions.session_id
                AND a.user_id=sessions.user_id AND a.state='admitted' AND a.registration_id IS DISTINCT FROM $3)))
         AND NOT EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.session_id=sessions.session_id
            AND a.user_id=sessions.user_id AND a.registration_id=$3)
         AND session_id NOT LIKE 'pending-%'
         AND session_id <> ALL($2::text[])
       RETURNING session_id`,
      [daemonId, activeSessionIds,registrationId,syncCapable],
    );
    const closed = new Set<string>(res.rows.map(row => row.session_id));
    if (emptyDesktopIds.length) {
      // Only the matching daemon generation can retract an obsolete discovery.
      // A missing active ID alone is never evidence that a conversation is empty.
      // Keep both the session and its events so delayed input can restore it.
      const hidden = await client.query(`
        UPDATE sessions s SET exit_reason='empty_codex_desktop', updated_at=now()
        WHERE s.daemon_id=$1 AND s.user_id=(SELECT user_id FROM daemons WHERE daemon_id=$1)
          AND s.session_id=ANY($2::varchar[]) AND s.session_id<>ALL($3::text[])
          AND s.status='completed' AND s.exit_reason IS NULL AND s.sync_stopped_at IS NULL
          AND s.agent_type='codex-desktop' AND s.source='observer' AND s.control_mode='legacy_read_only'
          AND s.content_state='hot' AND s.last_business_activity_at IS NULL
          AND s.archived_at IS NULL AND NOT s.pinned AND s.project_id IS NULL
          AND s.title_source IS NULL AND (COALESCE(s.title,'')='' OR s.title='Terminal Session-' || right(s.session_id,8))
          AND COALESCE(s.model,'')='' AND COALESCE(s.total_tokens,0)=0
          AND NOT COALESCE(s.is_subagent,false) AND s.parent_session_id IS NULL AND COALESCE(s.subagent_count,0)=0
          AND NOT EXISTS (SELECT 1 FROM subagents WHERE parent_session_id=s.session_id)
          AND NOT EXISTS (SELECT 1 FROM session_sync_admissions a WHERE a.session_id=s.session_id
            AND a.user_id=s.user_id AND a.registration_id=$4)
          AND NOT EXISTS (SELECT 1 FROM event_inbox i WHERE i.session_id=s.session_id AND i.status IN (0,1))
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id=s.session_id
            AND e.event_type NOT IN ('session_discovered','session_status','session_meta'))
        RETURNING s.session_id,s.user_id`, [daemonId,emptyDesktopIds,activeSessionIds,registrationId]);
      if (hidden.rows.length) {
        // Invalidate cached list pages on all Relay processes.
        await client.query(`INSERT INTO session_organization_settings(user_id,deletion_revision)
          VALUES($1,1) ON CONFLICT(user_id) DO UPDATE
          SET deletion_revision=session_organization_settings.deletion_revision+1`, [hidden.rows[0].user_id]);
        for (const row of hidden.rows) closed.add(row.session_id);
      }
    }
    await client.query('COMMIT');
    return [...closed];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// --- Phase 2: User management ---

export interface User {
  id: number;
  email: string;
  phone?: string | null;
  display_name?: string | null;
  plan?: string;
  created_at?: Date | string;
}

export interface WelcomeEmailJob {
  id: string;
  userId: number;
  recipientEmail: string;
  locale: SupportedLanguage;
  attemptCount: number;
}

export async function createUserWithWelcomeEmail(
  pool: pg.Pool,
  email: string,
  passwordHash: string,
  displayName: string | undefined,
  locale: SupportedLanguage,
): Promise<User> {
  const normalizedEmail = email.trim().toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<User>(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id, email, phone, display_name, plan, created_at`,
      [normalizedEmail, passwordHash, displayName || null],
    );
    const user = result.rows[0];
    await recordRegistration(client, user.id, user.created_at!);
    await client.query(
      `INSERT INTO email_outbox (user_id, email_type, recipient_email, locale)
       VALUES ($1, 'welcome', $2, $3)
       ON CONFLICT (user_id, email_type) DO NOTHING`,
      [user.id, normalizedEmail, locale],
    );
    await client.query('COMMIT');
    return user;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the transaction failure; rollback is best-effort on a broken connection.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function claimWelcomeEmails(
  pool: pg.Pool,
  limit: number,
  leaseCutoff: Date,
): Promise<WelcomeEmailJob[]> {
  const result = await pool.query(
    `WITH claimable AS (
       SELECT id
       FROM email_outbox
       WHERE email_type = 'welcome'
         AND (
           (status = 'pending' AND next_attempt_at <= NOW())
           OR (status = 'processing' AND locked_at < $2)
         )
       ORDER BY next_attempt_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE email_outbox AS outbox
     SET status = 'processing',
         attempt_count = outbox.attempt_count + 1,
         locked_at = NOW(),
         updated_at = NOW()
     FROM claimable
     WHERE outbox.id = claimable.id
     RETURNING outbox.id,
               outbox.user_id AS "userId",
               outbox.recipient_email AS "recipientEmail",
               outbox.locale,
               outbox.attempt_count AS "attemptCount"`,
    [limit, leaseCutoff],
  );
  return result.rows;
}

export async function markWelcomeEmailSent(
  pool: pg.Pool,
  id: string,
  attemptCount: number,
  messageId: string,
): Promise<void> {
  await pool.query(
    `UPDATE email_outbox
     SET status = 'sent', message_id = $3, sent_at = NOW(), locked_at = NULL,
         last_error = NULL, updated_at = NOW()
     WHERE id = $1 AND attempt_count = $2 AND status = 'processing'`,
    [id, attemptCount, messageId],
  );
}

export async function rescheduleWelcomeEmail(
  pool: pg.Pool,
  id: string,
  attemptCount: number,
  nextAttemptAt: Date,
  error: string,
): Promise<void> {
  await pool.query(
    `UPDATE email_outbox
     SET status = 'pending', next_attempt_at = $3, last_error = $4,
         locked_at = NULL, updated_at = NOW()
     WHERE id = $1 AND attempt_count = $2 AND status = 'processing'`,
    [id, attemptCount, nextAttemptAt, error.slice(0, 1000)],
  );
}

export async function createUser(pool: pg.Pool, email: string, passwordHash: string, displayName?: string): Promise<any> {
  const result = await pool.query(
    `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id, email, phone, display_name, plan, created_at`,
    [email, passwordHash, displayName || null]
  );
  return result.rows[0];
}

export async function getUserByEmail(pool: pg.Pool, email: string): Promise<any | null> {
  const result = await pool.query(
    `SELECT id, email, phone, password_hash, display_name, plan, created_at FROM users WHERE email = $1`,
    [email]
  );
  return result.rows[0] || null;
}

export async function getUserById(pool: pg.Pool, id: number): Promise<any | null> {
  const result = await pool.query(
    `SELECT id, email, phone, display_name, plan, created_at FROM users WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/** Return whether an authenticated user id still belongs to a live account. */
export async function userExists(pool: pg.Pool, userId: number): Promise<boolean> {
  const result = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1) AS exists`,
    [userId],
  );
  return result.rows[0]?.exists === true;
}

/**
 * Permanently remove one account and every directly associated record.
 *
 * Several legacy tables predate user foreign keys, so deletion cannot rely on
 * ON DELETE CASCADE alone. Capture the owned session/daemon ids while holding
 * the user-row lock, then remove their dependent rows in the same transaction.
 */
export class NativeArchiveCustodyRepairRequiredError extends Error {
  readonly code='native_archive_custody_repair_required';
  constructor(){super('native archive custody repair required');this.name='NativeArchiveCustodyRepairRequiredError';}
}

export async function deleteUserAccount(pool: pg.Pool, userId: number): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const user = await client.query(
      `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    if ((user.rowCount ?? 0) === 0) {
      await client.query('COMMIT');
      return false;
    }

    const sessions = await client.query(
      `SELECT session_id FROM sessions WHERE user_id = $1`,
      [userId],
    );
    const daemons = await client.query(
      `SELECT daemon_id FROM daemons WHERE user_id = $1`,
      [userId],
    );
    const sessionIds = sessions.rows.map((row: any) => row.session_id as string);
    const daemonIds = daemons.rows.map((row: any) => row.daemon_id as string);
    // Immutable originals can remain under another owner's current route.
    // Discover every affected component, lock in one order, then rediscover;
    // deletion filters below remain exact original-owner predicates.
    const affectedNames = async ():Promise<string[]> => {
      const rows=await client.query(`SELECT session_id FROM sessions WHERE user_id=$1
        UNION SELECT session_id FROM events WHERE user_id=$1 OR body_owner_user_id=$1
        UNION SELECT logical_source_session_id FROM events WHERE user_id=$1
        UNION SELECT session_id FROM session_documents WHERE user_id=$1
        UNION SELECT session_id FROM session_document_uploads WHERE user_id=$1
        UNION SELECT session_id FROM session_archive_manifests WHERE user_id=$1
        UNION SELECT old_session_id FROM session_aliases WHERE owner_user_id=$1`,[userId]);
      return [...new Set((await Promise.all(rows.rows.map(row=>nativeSessionFenceSet(client,[row.session_id])))).flat())].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
    };
    const accountAliasIds=await affectedNames();
    for (const sessionId of accountAliasIds) await lockSessionMaterializationFence(client,sessionId);
    if(JSON.stringify(accountAliasIds)!==JSON.stringify(await affectedNames()))throw Error('account_native_component_changed');
    // Existing mixed chunks cannot be repaired by erasing one original row:
    // the immutable object would still contain its bytes beside another
    // owner's live fact. Refuse before every destructive business operation.
    const mixed=await client.query(`SELECT 1 FROM events e WHERE e.body_storage='cold' AND
      ((e.user_id=$1 AND e.body_owner_user_id IS DISTINCT FROM $1::int)
       OR(e.body_owner_user_id=$1 AND e.user_id IS NOT NULL AND e.user_id<>$1)) LIMIT 1`,[userId]);
    if(mixed.rows.length)throw new NativeArchiveCustodyRepairRequiredError();

    await revokeTeamAccount(client,userId);
    // Provider deletion evidence remains transactional and precedes erasure.
    await revokeExtensionDataForUser(client,userId);

    const quotaFailureLedgerIds = daemonIds.map((daemonId) => {
      const namespace = createHash('sha256')
        .update(JSON.stringify([userId, daemonId]))
        .digest('hex')
        .slice(0, 48);
      return `quota-failure:${namespace}`;
    });

    await client.query(
      `DELETE FROM realtime_outbox
       WHERE inbox_id IN (SELECT inbox_id FROM event_inbox WHERE user_id = $1)`,
      [userId],
    );
    await client.query(`DELETE FROM event_inbox WHERE user_id = $1`, [userId]);
    await client.query(
      `DELETE FROM session_document_upload_chunks
       WHERE version_id IN (
         SELECT version_id FROM session_document_uploads WHERE user_id = $1
       )`,
      [userId],
    );
    await client.query(`DELETE FROM session_document_uploads WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM session_document_versions WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM session_documents WHERE user_id = $1`, [userId]);
    await client.query(
      `DELETE FROM events e WHERE user_id=$1 OR (user_id IS NULL AND
        (session_id = ANY($2::varchar[]) OR (body_storage='cold' AND body_owner_user_id=$1
          AND EXISTS(SELECT 1 FROM session_archive_manifests m JOIN session_archive_chunks c USING(manifest_id)
            WHERE m.user_id=$1 AND m.manifest_id=e.body_manifest_id AND m.session_id=e.body_session_id
              AND m.activity_epoch=e.body_activity_epoch AND c.ordinal=e.body_chunk_ordinal))))`,
      [userId,[...sessionIds, ...quotaFailureLedgerIds]],
    );
    await client.query(`DELETE FROM subagents WHERE parent_session_id = ANY($1::varchar[])`, [sessionIds]);
    await client.query(`DELETE FROM subagent_usage_seen WHERE daemon_id = ANY($1::text[])`, [daemonIds]);
    await client.query(`DELETE FROM deleted_sessions WHERE session_id = ANY($1::varchar[])`, [sessionIds]);
    await client.query(`DELETE FROM token_session_daily_stats WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM token_daily_stats WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM audit_log WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM revoked_tokens WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM session_archive_manifests WHERE user_id=$1`,[userId]);
    await client.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM daemons WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the deletion failure; rollback is best-effort on a broken connection.
    }
    throw error;
  } finally {
    client.release();
  }
}

/** Update user's display name */
export async function updateDisplayName(pool: pg.Pool, userId: number, displayName: string): Promise<void> {
  await pool.query(`UPDATE users SET display_name = $1 WHERE id = $2`, [displayName, userId]);
}

/** Update user's email (bind email) */
export async function updateEmail(pool: pg.Pool, userId: number, email: string): Promise<void> {
  await pool.query(`UPDATE users SET email = $1 WHERE id = $2`, [email, userId]);
}

/** Get user's plan and whitelist status for daemon limit control */
export async function getUserPlanAndWhitelist(pool: pg.Pool, userId: number): Promise<{ plan: string; whitelist: boolean }> {
  const result = await pool.query(
    `SELECT plan, whitelist FROM users WHERE id = $1`,
    [userId]
  );
  if (result.rows.length === 0) {
    return { plan: 'free', whitelist: false };
  }
  return {
    plan: result.rows[0].plan || 'free',
    whitelist: result.rows[0].whitelist || false,
  };
}

/** Get user profile including subscription plan */
export async function getUserProfile(pool: pg.Pool, userId: number): Promise<{ id: number; email: string; phone: string | null; display_name: string | null; plan: string } | null> {
  const result = await pool.query(
    `SELECT id, email, phone, display_name, plan FROM users WHERE id = $1`,
    [userId]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    id: row.id,
    email: row.email,
    phone: row.phone ?? null,
    display_name: row.display_name ?? null,
    plan: row.plan || 'free',
  };
}

export async function bindDaemonToUser(pool: pg.Pool, daemonId: string, userId: number): Promise<void> {
  await pool.query(`UPDATE daemons SET user_id = $1 WHERE daemon_id = $2`, [userId, daemonId]);
}

export async function listSessionsByUser(pool: pg.Pool, userId: number): Promise<any[]> {
  return listSessionsWithChildren(pool, userId);
}

// --- Session deletion ---

/**
 * ADR-0003 narrow helper: clear a session's extension content and journal a
 * generic tombstone, when Extension delivery is active, inside the caller's
 * fenced transaction. Runs before the
 * canonical session deletes so the Relay never keeps exposing deleted
 * content through Feed or Snapshot. The tombstone source row survives to be
 * projected into the shared feed so providers can reconcile.
 */
export async function purgeExtensionContentForSession(
  client: Pick<pg.PoolClient, 'query'>,
  sessionId: string,
  options: { emitTombstone?: boolean; historicalIds?: string[] } = {},
): Promise<void> {
  const owner = await client.query<{ user_id: number | null }>(
    `SELECT user_id FROM sessions WHERE session_id = $1`,
    [sessionId],
  );
  const ownerId = owner.rows[0]?.user_id ?? null;
  // Unprojected journal content for this session must not outlive it.
  await client.query(
    `DELETE FROM extension_source_outbox WHERE source_kind = 'canonical_event'
       AND (session_id = $1 OR (session_id = ANY($2::varchar[]) AND owner_user_id = $3))`,
    [sessionId, options.historicalIds ?? [], ownerId],
  );
  // Feed content rows (tombstone rows keep a different source_kind).
  await client.query(
    `DELETE FROM extension_feed WHERE source_kind = 'canonical_event'
       AND (session_id = $1 OR (session_id = ANY($2::varchar[]) AND owner_user_id = $3))`,
    [sessionId, options.historicalIds ?? [], ownerId],
  );
  if (options.emitTombstone !== false && ownerId !== null && ownerId !== undefined) {
    await client.query(
      `INSERT INTO extension_source_outbox
         (source_kind, source_id, owner_user_id, session_id, event_type, occurred_at, payload)
       VALUES ('session_deleted', 'session_deleted:' || $2, $1, $2::varchar(64), 'session_deleted', NOW(), $3::jsonb)
       ON CONFLICT (source_kind, source_id) DO NOTHING`,
      [ownerId, sessionId, JSON.stringify({ session_id: sessionId })],
    );
  }
}

/**
 * ADR-0003/ADR-0005 account deletion: create provider purge requests (no
 * content, no user FK — they must survive the account), revoke and detach
 * personal installations (never cascade-delete; shared Team/Organization
 * installations carry no owner and survive untouched), revoke scope
 * memberships while advancing the owning scopes' authorization epochs, then
 * clear the user's extension journal and feed rows explicitly.
 */
export async function revokeExtensionDataForUser(
  client: Pick<pg.PoolClient, 'query'>,
  userId: number,
): Promise<void> {
  await client.query(`
    INSERT INTO extension_purge_requests
      (request_id, provider_id, installation_id, reason, expires_at)
    SELECT gen_random_uuid(), provider_id, installation_id, 'account_deleted',
           NOW() + INTERVAL '30 days'
    FROM extension_installations
    WHERE owner_user_id = $1 AND status <> 'revoked'
    ON CONFLICT (provider_id, installation_id, reason) DO NOTHING
  `, [userId]);
  await client.query(
    `UPDATE extension_installations
     SET status = 'revoked', owner_user_id = NULL,
         config_version = config_version + 1, updated_at = NOW()
     WHERE owner_user_id = $1 AND status <> 'revoked'`,
    [userId],
  );
  // Revoke scope memberships and advance every affected scope's authorization
  // epoch so outstanding v2 grants fail at the next mirror comparison.
  await client.query(`
    UPDATE extension_organizations
    SET authorization_epoch = authorization_epoch + 1, revision = revision + 1, updated_at = NOW()
    WHERE EXISTS (
      SELECT 1 FROM extension_scope_memberships m
      WHERE m.scope_kind = 'organization'
        AND m.scope_id = extension_organizations.organization_id
        AND m.user_id = $1 AND m.state <> 'revoked'
    )
  `, [userId]);
  await client.query(`
    UPDATE extension_teams
    SET authorization_epoch = authorization_epoch + 1, revision = revision + 1, updated_at = NOW()
    WHERE EXISTS (
      SELECT 1 FROM extension_scope_memberships m
      WHERE m.scope_kind = 'team'
        AND m.scope_id = extension_teams.team_id
        AND m.user_id = $1 AND m.state <> 'revoked'
    )
  `, [userId]);
  await client.query(`
    INSERT INTO extension_scope_outbox (scope_kind, scope_id, topic, payload)
    SELECT m.scope_kind, m.scope_id, 'scope.membership.v2',
           jsonb_build_object(
             'membership_id', m.membership_id,
             'event_type', 'membership_state_changed',
             'membership_revision', m.membership_revision + 1,
             'state', 'revoked',
             'roles', to_jsonb(m.roles),
             'authorization_epoch', CASE m.scope_kind
               WHEN 'organization' THEN o.authorization_epoch
               ELSE t.authorization_epoch
             END
           )
    FROM extension_scope_memberships m
    LEFT JOIN extension_organizations o
      ON m.scope_kind = 'organization' AND o.organization_id = m.scope_id
    LEFT JOIN extension_teams t
      ON m.scope_kind = 'team' AND t.team_id = m.scope_id
    WHERE m.user_id = $1 AND m.state <> 'revoked'
  `, [userId]);
  await client.query(
    `UPDATE extension_scope_memberships
     SET state = 'revoked', membership_revision = membership_revision + 1,
         revoked_at = NOW(), updated_at = NOW()
     WHERE user_id = $1 AND state <> 'revoked'`,
    [userId],
  );
  await client.query(`DELETE FROM extension_source_outbox WHERE owner_user_id = $1`, [userId]);
  await client.query(`DELETE FROM extension_feed WHERE owner_user_id = $1`, [userId]);
}

export async function deleteSession(
  pool: pg.Pool,
  sessionId: string,
  options: {
    usageFactsAuthoritative?: boolean;
    writeUsageFacts?: boolean;
    extensionMode?: ExtensionMode;
  } = {},
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await deleteSessionInTransaction(client,sessionId,options);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function captureSessionInboxUsage(client: pg.PoolClient,sessionId: string,historicalIds: string[],ownerId: number|null,{inboxIds}:{inboxIds?:string[]}={}) {
    const params=inboxIds?[sessionId,historicalIds,ownerId,inboxIds]:[sessionId,historicalIds,ownerId];
    const eligibleInbox=`
      FROM event_inbox inbox
      LEFT JOIN token_usage_accounting_state baseline ON baseline.key = 'baseline-v1'
      WHERE ${inboxIds?'inbox.inbox_id=ANY($4::bigint[]) AND ':''}${purgeInboxScope}
        AND (
          inbox.status IN (0, 1)
          OR (inbox.status = 2 AND inbox.received_at >= baseline.completed_at)
          OR (inbox.status = 3 AND inbox.last_error='lifecycle_abandoned_stale')
        )
        AND inbox.event_type = 'agent_text'
        AND inbox.user_id IS NOT NULL AND inbox.payload ? 'usage'`;
    // Most purged inbox pages contain no billable input. The selected rows
    // are already locked by the caller, so a negative probe needs no day-close fence.
    if(inboxIds && !(await client.query(`SELECT 1 ${eligibleInbox} LIMIT 1`,params)).rowCount)return;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('token-usage-accounting-global'))`);
    const staged=await captureUsageBeforePurge(client,`
      SELECT 'inbox:' || inbox_id, inbox.materialized_event_id, inbox.user_id, inbox.daemon_id, $1::varchar,
             COALESCE(NULLIF(inbox.payload->>'agent', ''), NULLIF((SELECT agent_type FROM sessions WHERE session_id=$1), ''), 'unknown'),
             COALESCE(NULLIF(inbox.payload->>'model', ''), NULLIF((SELECT model FROM sessions WHERE session_id=$1), ''), 'unknown'),
             (inbox.received_at AT TIME ZONE 'UTC')::date, inbox.received_at,
             GREATEST(COALESCE((inbox.payload->'usage'->>'input_tokens')::bigint, 0), 0),
             GREATEST(COALESCE((inbox.payload->'usage'->>'output_tokens')::bigint, 0), 0),
             GREATEST(COALESCE((inbox.payload->'usage'->>'cache_read_tokens')::bigint, 0), 0),
             GREATEST(COALESCE((inbox.payload->'usage'->>'cache_create_tokens')::bigint, 0), 0),
             GREATEST(COALESCE((inbox.payload->'usage'->>'reasoning_tokens')::bigint, 0), 0),
             GREATEST(COALESCE((inbox.payload->'usage'->>'total_tokens')::bigint, 0), 0),
             1
      ${eligibleInbox}
    `,params);
    if(staged)await client.query(`UPDATE session_usage_revocations SET stage=0,retry_after_key=NULL,last_failure_key=NULL,attempts=0,next_attempt_at=clock_timestamp(),last_error='inbox_capture_pending'
      WHERE source_session=$1 AND scope_owner=0`,[sessionId]);
}

export async function prepareSessionDeletionUsage(client: pg.PoolClient,sessionId: string,historicalIds: string[],ownerId: number|null,options: NonNullable<Parameters<typeof deleteSession>[2]> & {skipInboxCapture?:boolean;acceptedDaemonId?:string|null}) {
    await retainSessionUsageInTransaction(client,sessionId,!options.usageFactsAuthoritative,Boolean(options.usageFactsAuthoritative && options.writeUsageFacts),options.acceptedDaemonId);
    if(options.writeUsageFacts&&!options.skipInboxCapture)await captureSessionInboxUsage(client,sessionId,historicalIds,ownerId);
    await revokeOrDeferSessionUsage(client,sessionId,historicalIds,ownerId,Boolean(options.writeUsageFacts));
    // Compensate: roll this session's TODAY usage into token_daily_stats before
    // deleting events. Past days are already captured in stats by cron/backfill
    // (independent of events, so deleting them is safe); only today (not yet rolled
    // up) needs compensation — otherwise deleting the session shrinks today's total.
    const daemon=options.acceptedDaemonId===undefined?'s.daemon_id':'$2::varchar';
    if (!options.usageFactsAuthoritative) await client.query(`
      INSERT INTO token_daily_stats (user_id, daemon_id, date, model, input, output, cache_read, cache_create, requests)
       SELECT s.user_id, ${daemon}, (NOW() AT TIME ZONE 'UTC')::date,
             COALESCE(s.model, 'unknown'),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0)),
             COUNT(*)
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE e.session_id = $1 AND e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage'
         AND (e.created_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date
        AND s.user_id IS NOT NULL AND ${daemon} IS NOT NULL
      GROUP BY s.user_id, ${daemon}, COALESCE(s.model, 'unknown')
      ON CONFLICT (user_id, daemon_id, date, model) DO UPDATE SET
        input = token_daily_stats.input + EXCLUDED.input,
        output = token_daily_stats.output + EXCLUDED.output,
        cache_read = token_daily_stats.cache_read + EXCLUDED.cache_read,
        cache_create = token_daily_stats.cache_create + EXCLUDED.cache_create,
        requests = token_daily_stats.requests + EXCLUDED.requests
    `, options.acceptedDaemonId===undefined?[sessionId]:[sessionId,options.acceptedDaemonId]);
}

/** Caller owns the transaction; shared by manual and lifecycle deletion. */
export async function deleteSessionInTransaction(
  client: pg.PoolClient,
  sessionId: string,
  options: NonNullable<Parameters<typeof deleteSession>[2]> & { completedPurgePages?: { historicalIds: string[] } } = {},
): Promise<void> {
    const aliasIds=await nativeSessionFenceSet(client,[sessionId]);
    for(const id of aliasIds) await lockSessionMaterializationFence(client,id);
    const historical=(await client.query('SELECT owner_user_id,original_daemon_id FROM session_aliases WHERE old_session_id=$1',[sessionId])).rows[0];
    if(historical){
      const authority=(await client.query('SELECT public.native_session_authority($1,$2,$3) AS authority',[sessionId,historical.owner_user_id,historical.original_daemon_id])).rows[0].authority;
      if(authority?.state!=='current')throw new UnknownDaemonSessionError();
      sessionId=authority.sessionId;
    }
    const session = (await client.query(
      'SELECT user_id, daemon_id FROM sessions WHERE session_id = $1 FOR UPDATE', [sessionId],
    )).rows[0];
    // The fence spans former owners too. Only authenticated aliases may authorize deletion.
    let historicalIds: string[] = options.completedPurgePages?.historicalIds ?? [];
    if (!options.completedPurgePages && session && aliasIds.length > 1) {
      const { rows } = await client.query(
        'SELECT public.native_session_authority($1,$2,$3) AS authority', [sessionId, session.user_id, session.daemon_id],
      );
      if (rows[0]?.authority?.state === 'current') {
        historicalIds = rows[0].authority.sessionIds.filter((id: string) => id !== sessionId);
      }
    }
    const routeParams = [sessionId, historicalIds, session?.user_id ?? null];
    if (!options.completedPurgePages) await lockPurgeIngress(client,[sessionId,...historicalIds]);
    if (!options.completedPurgePages) await prepareSessionDeletionUsage(client,sessionId,historicalIds,session?.user_id??null,options);
    await client.query(`DELETE FROM quota_reservations
      WHERE user_id = $3 AND (session_id = $1 OR session_id = ANY($2::varchar[]))
        AND state = 'settled' AND (operation <> 'create' OR command_hash IS NULL) AND settled_at <= NOW() - interval '24 hours'`, routeParams);
    // The resumable worker already committed these pages under the deletion
    // barrier; repeating the broad scans here would monopolize its final slice.
    if(!options.completedPurgePages){
      await client.query(
        `DELETE FROM realtime_outbox o WHERE ${purgeOutboxScope}`,
        routeParams,
      );
      // Only the acknowledged prefix may lose its transport receipts.
      await detachUnacknowledgedSessionReceipts(client,routeParams);
      await client.query(`DELETE FROM event_inbox inbox WHERE ${purgeInboxScope}`, routeParams);
      await client.query(
        `DELETE FROM session_document_upload_chunks
         WHERE version_id IN (
           SELECT version_id FROM session_document_uploads WHERE session_id = $1
         )`,
        [sessionId],
      );
      await client.query(`DELETE FROM session_document_uploads WHERE session_id = $1`, [sessionId]);
      await client.query(`DELETE FROM session_document_versions WHERE session_id = $1`, [sessionId]);
      await client.query(`DELETE FROM session_documents WHERE session_id = $1`, [sessionId]);
      await client.query('DELETE FROM events WHERE session_id = $1',[sessionId]);
    }
    await client.query('SELECT remove_session_attention_items($1,$2::varchar[],$3)', routeParams);
    await client.query(`DELETE FROM subagents
      WHERE parent_session_id=ANY($1::varchar[]) OR agent_id=ANY($1::varchar[])`, [[sessionId,...historicalIds]]);
    const ownedStorageNames=[sessionId,...historicalIds];
    await client.query(`UPDATE session_archive_object_deletions q SET deletion_subject_session_id=$1
      FROM sessions s WHERE s.session_id=$1 AND q.user_id=s.user_id AND q.session_id=ANY($2::text[])
        AND q.deletion_subject_session_id IS DISTINCT FROM $1`,[sessionId,ownedStorageNames]);
    await client.query(`DELETE FROM session_archive_manifests m USING sessions s WHERE s.session_id=$1 AND m.user_id=s.user_id AND m.session_id=ANY($2::text[])`,[sessionId,ownedStorageNames]);
    // ADR-0003: extension content is purged in the same fenced transaction;
    // shadow/enabled additionally journal a generic provider tombstone.
    const extensionMode = options.extensionMode ?? extensionModeFromEnv();
    await purgeExtensionContentForSession(client, sessionId, {
      emitTombstone: extensionMode !== 'off',
      historicalIds,
    });
    await client.query(`DELETE FROM token_session_daily_stats
      WHERE session_id = $1 OR (session_id = ANY($2::varchar[]) AND user_id = $3)`, routeParams);
    await client.query(`UPDATE session_message_admissions
      SET state = 'completed', completed_at = NOW(), outcome = 'user_deleted'
      WHERE COALESCE(canonical_session_id,session_id) = $1 AND state <> 'completed'`, [sessionId]);
    await client.query(`DELETE FROM sessions WHERE session_id = $1`, [sessionId]);
    await client.query(
      `INSERT INTO deleted_sessions (session_id) VALUES ($1) ON CONFLICT (session_id) DO UPDATE SET deleted_at = NOW()`,
      [sessionId]
    );
}

export async function isSessionDeleted(pool: pg.Pool, sessionId: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM deleted_sessions WHERE session_id = $1`, [sessionId]);
  return result.rows.length > 0;
}

/**
 * Resolve the owning daemon_id for a session from the DB. Used as a fallback
 * when the in-memory sessionToDaemon map misses (relay restart, daemon
 * reconnect with stale entries, …). Returns null for unknown / deleted sessions.
 */
export async function getSessionDaemonId(pool: pg.Pool, sessionId: string): Promise<string | null> {
  const result = await pool.query(`SELECT daemon_id FROM sessions WHERE session_id = $1 AND content_state NOT IN ('deleting','deleted')`, [sessionId]);
  if ((result.rowCount ?? 0) === 0) return null;
  return result.rows[0].daemon_id ?? null;
}

// --- Title generation ---

/** Check if a session still has a default-generated title (Terminal Session-*) */
export async function hasDefaultTitle(pool: pg.Pool, sessionId: string): Promise<boolean> {
  const result = await pool.query(
    // NULL 也算默认: terminal session 的默认标题因时序竞争可能未写入 (session_discovered
    // 不带 title → INSERT NULL)。若不把 NULL 当默认，这类 session 会被判为「已有自定义标题」
    // 而永久跳过 AI 生成 (2fec2498 案例)。
    `SELECT 1 FROM sessions WHERE session_id = $1 AND COALESCE(title_source, '') NOT IN ('manual', 'codex-desktop', 'codex', 'claude-code', 'claude-code-manual') AND (title LIKE 'Terminal Session-%' OR title IS NULL OR BTRIM(title) = '')`,
    [sessionId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Update session title only if it still has the default pattern. Returns true if updated. */
export async function updateTitleIfDefault(pool: pg.Pool, sessionId: string, newTitle: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE sessions SET title = $1, title_source = 'ai', updated_at = NOW() WHERE session_id = $2 AND COALESCE(title_source, '') NOT IN ('manual', 'codex-desktop', 'codex', 'claude-code', 'claude-code-manual') AND (title LIKE 'Terminal Session-%' OR title IS NULL OR BTRIM(title) = '')`,
    [newTitle, sessionId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** A subagent row's title is "default" when NULL (subagents table has no default value). */
export async function hasDefaultSubagentTitle(pool: pg.Pool, parentSessionId: string, agentId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM subagents WHERE parent_session_id = $1 AND agent_id = $2 AND title IS NULL`,
    [parentSessionId, agentId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Update a subagent's title only if still default (NULL). Returns true if a row was updated. */
export async function updateSubagentTitleIfDefault(pool: pg.Pool, parentSessionId: string, agentId: string, newTitle: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE subagents SET title = $1, updated_at = NOW() WHERE parent_session_id = $2 AND agent_id = $3 AND title IS NULL`,
    [newTitle, parentSessionId, agentId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Sync a native Desktop name without replacing manual/unknown titles or newer source updates. */
export async function updateCodexDesktopTitle(pool: pg.Pool, sessionId: string, title: string, updatedAt: string): Promise<boolean> {
  if (!title.trim() || !Number.isFinite(Date.parse(updatedAt))) return false;
  const result = await pool.query(
    `UPDATE sessions SET title = $1, title_source = 'codex-desktop', title_source_updated_at = $3::timestamptz
     WHERE session_id = $2 AND agent_type = 'codex-desktop' AND source = 'observer'
       AND title_source IS DISTINCT FROM 'manual'
       AND (title_source IN ('codex-desktop', 'ai') OR title IS NULL OR title LIKE 'Terminal Session-%')
       AND (title_source_updated_at IS NULL OR title_source_updated_at < $3::timestamptz
         OR (title_source_updated_at = $3::timestamptz AND title IS DISTINCT FROM $1))`,
    [title.trim(), sessionId, updatedAt],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Native CLI names outrank fallback, but never Web renames or Claude custom names. */
export async function updateNativeCLITitle(pool: pg.Pool, sessionId: string, title: string, source: string, updatedAt?: string): Promise<boolean> {
  if (!title.trim() || !['codex', 'claude-code', 'claude-code-manual'].includes(source)) return false;
  if (source === 'codex' && (!updatedAt || !Number.isFinite(Date.parse(updatedAt)))) return false;
  const result = await pool.query(
    `UPDATE sessions SET title = $1, title_source = $3, updated_at = NOW(), title_source_updated_at = $4::timestamptz
     WHERE session_id = $2 AND title_source IS DISTINCT FROM 'manual'
       AND agent_type = CASE WHEN $3 = 'codex' THEN 'codex' ELSE 'claude-code' END
       AND (title IS NULL OR BTRIM(title) = '' OR title LIKE 'Terminal Session-%'
         OR title_source IN ('ai', 'codex', 'claude-code', 'claude-code-manual'))
       AND (title_source IS DISTINCT FROM 'claude-code-manual' OR $3 = 'claude-code-manual')
       AND ($3 <> 'codex' OR title_source_updated_at IS NULL OR title_source_updated_at <= $4::timestamptz)
       AND (title IS DISTINCT FROM $1 OR title_source IS DISTINCT FROM $3
         OR ($3 = 'codex' AND title_source_updated_at IS DISTINCT FROM $4::timestamptz))`,
    [title.trim(), sessionId, source, source === 'codex' ? updatedAt : null],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Unconditionally update session title (user rename), with ownership check. Returns true if updated. */
export async function updateSessionTitle(pool: pg.Pool, userId: number, sessionId: string, title: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE sessions SET title = $1, title_source = 'manual', updated_at = NOW() WHERE session_id = $2 AND user_id = $3 AND session_id NOT LIKE 'pending-%'`,
    [title, sessionId, userId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Set session pinned state, with ownership check. Returns true if updated. */
export async function setSessionPin(pool: pg.Pool, userId: number, sessionId: string, pinned: boolean): Promise<boolean> {
  if (typeof pool.connect !== 'function') {
    // Lightweight query-only test doubles keep the legacy single-statement contract.
    const result = await pool.query(`UPDATE sessions SET pinned = $1, pinned_at = CASE WHEN $1 THEN NOW() ELSE NULL END, updated_at = NOW()
      WHERE session_id = $2 AND user_id = $3 AND archived_at IS NULL AND session_id NOT LIKE 'pending-%'`,[pinned,sessionId,userId]);
    return (result.rowCount ?? 0) > 0;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1,$2)', [47011,userId]);
    const target = (await client.query(`SELECT s.project_id,s.pinned,COALESCE(p.order_mode,settings.ungrouped_order_mode,'activity') AS order_mode
      FROM sessions s LEFT JOIN session_projects p ON p.id=s.project_id
      LEFT JOIN session_organization_settings settings ON settings.user_id=s.user_id
      WHERE s.session_id=$1 AND s.user_id=$2 AND s.archived_at IS NULL AND s.session_id NOT LIKE 'pending-%' FOR UPDATE OF s`,[sessionId,userId])).rows[0];
    if (!target) { await client.query('COMMIT'); return false; }
    let rank: number | null = null;
    if (target.order_mode === 'manual' && target.pinned !== pinned) {
      const position = (await client.query(`SELECT MIN(manual_rank) AS first_rank FROM sessions
        WHERE user_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND pinned=$3 AND session_id<>$4 AND archived_at IS NULL`,
        [userId,target.project_id,pinned,sessionId])).rows[0].first_rank;
      rank = Number(position ?? 1024) - 1024;
    }
    await client.query(`UPDATE sessions SET pinned=$1,pinned_at=CASE WHEN $1 THEN NOW() ELSE NULL END,
      manual_rank=COALESCE($4,manual_rank),updated_at=NOW(),organization_revision=organization_revision+1
      WHERE session_id=$2 AND user_id=$3`,[pinned,sessionId,userId,rank]);
    if (target.project_id) await client.query('UPDATE session_projects SET revision=revision+1 WHERE id=$1 AND user_id=$2',[target.project_id,userId]);
    else await client.query('UPDATE session_organization_settings SET ungrouped_revision=ungrouped_revision+1 WHERE user_id=$1',[userId]);
    await client.query('COMMIT');
    return true;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

/** Check if a session belongs to the given user. */
export async function isSessionOwnedByUser(pool: pg.Pool, userId: number, sessionId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM sessions WHERE session_id = $1 AND user_id = $2 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')`,
    [sessionId, userId]
  );
  return (result.rowCount ?? 0) > 0;
}

/** Get all events for a session (for export). */
export async function getSessionAllEvents(pool: pg.Pool, sessionId: string): Promise<any[]> {
  const result = await pool.query(
    `SELECT id, session_id, event_type, payload, created_at, ${EVENT_BODY_COLUMNS} FROM events WHERE session_id = $1 ORDER BY id ASC`,
    [sessionId]
  );
  return hydratePostgresEventRows(pool, sessionId, result.rows);
}


/// Minimal identities remain durable beyond offline resync and backup replay.
export async function cleanStaleTombstones(pool: pg.Pool): Promise<number> {
  return 0;
}

// --- Phase 3: Device management for push notifications ---

export async function registerDevice(pool: pg.Pool, userId: number, deviceToken: string, platform: string, deviceName?: string): Promise<void> {
  if (/^[A-Fa-f0-9]+$/.test(deviceToken)) deviceToken = deviceToken.toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A token can move between accounts on a shared phone. Serialise the
    // takeover, revoke the old live capability and leave unrelated devices alone.
    await client.query('SELECT pg_advisory_xact_lock(1697551,hashtext($1))',[deviceToken]);
    await client.query(`DELETE FROM session_watch_installations i USING devices d
      WHERE i.device_id=d.id AND d.device_token=$1 AND d.user_id<>$2`,[deviceToken,userId]);
    await client.query('DELETE FROM devices WHERE device_token=$1 AND user_id<>$2',[deviceToken,userId]);
    await client.query(
      `INSERT INTO devices (user_id, device_token, platform, device_name, last_seen_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_id, device_token) DO UPDATE SET last_seen_at = NOW(), device_name = COALESCE($4, devices.device_name)`,
      [userId, deviceToken, platform, deviceName || null]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function removeDevice(pool: pg.Pool, userId: number, deviceToken: string): Promise<boolean> {
  if (/^[A-Fa-f0-9]+$/.test(deviceToken)) deviceToken = deviceToken.toLowerCase();
  // Scope the delete to the caller's own devices — without the user_id predicate
  // any authenticated user could delete another user's push device (DoS: victim
  // stops receiving offline/session-complete pushes).
  const r = await pool.query(`DELETE FROM devices WHERE device_token = $1 AND user_id = $2`, [deviceToken, userId]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * System-internal removal of a device token reported invalid by APNs (410/400).
 * Not user-scoped on purpose: the token is dead at the provider, so the owner is
 * irrelevant and not available at the call site. Never reachable from a client
 * request — only the push pipeline calls this.
 */
export async function removeInvalidDeviceToken(pool: pg.Pool, deviceToken: string): Promise<void> {
  await pool.query(`DELETE FROM devices WHERE device_token = $1`, [deviceToken]);
}

export async function getDevicesByUser(pool: pg.Pool, userId: number): Promise<any[]> {
  const result = await pool.query(
    `SELECT d.id,d.user_id,d.device_token,d.platform,d.device_name,d.created_at,d.last_seen_at,
       COALESCE(i.completion_enabled,false) AS completion_enabled,
       COALESCE(i.failure_enabled,true) AS failure_enabled, COALESCE(i.host_enabled,true) AS host_enabled
     FROM (SELECT * FROM devices WHERE user_id=$1) d
     LEFT JOIN session_watch_installations i ON i.device_id=d.id AND i.user_id=d.user_id
     WHERE NOT EXISTS(SELECT FROM devices newer WHERE newer.device_token=d.device_token
       AND (newer.last_seen_at,newer.id)>(d.last_seen_at,d.id))`,
    [userId]
  );
  return result.rows;
}

// --- iOS Waitlist ---

export async function addToIOSWaitlist(pool: pg.Pool, email: string): Promise<{ inserted: boolean; message: string }> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail.includes('@')) {
    return { inserted: false, message: '无效的邮箱地址' };
  }
  try {
    await pool.query(
      `INSERT INTO ios_waitlist (email) VALUES ($1) ON CONFLICT (email) DO NOTHING`,
      [normalizedEmail]
    );
    return { inserted: true, message: '已加入等候列表' };
  } catch {
    return { inserted: false, message: '提交失败，请稍后再试' };
  }
}

// --- Token Revocation ---

/** Check if a token's jti has been revoked. */
export async function isTokenRevoked(pool: pg.Pool, jti: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM revoked_tokens WHERE jti = $1`, [jti]);
  return (result.rowCount ?? 0) > 0;
}

/** Revocation lookup with a PostgreSQL-enforced deadline and owned client. */
export async function isTokenRevokedWithTimeout(
  pool: pg.Pool,
  jti: string,
  timeoutMs: number,
): Promise<boolean> {
  const safeTimeoutMs = Math.max(1, Math.min(2_147_483_647, Math.trunc(timeoutMs) || 1));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('statement_timeout', $1, true)`, [String(safeTimeoutMs)]);
    const result = await client.query(`SELECT 1 FROM revoked_tokens WHERE jti = $1`, [jti]);
    await client.query('COMMIT');
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Conservative retention upper bounds when the caller has no JWT exp handy. */
export const REVOCATION_DEFAULT_RETENTION_MS = {
  access: 24 * 3600_000,
  refresh: 7 * 24 * 3600_000,
} as const;

/**
 * Revoke a token by jti (M-5). When the caller knows the token's type/exp it
 * must pass them so cleanup keeps the row exactly as long as the token could
 * still be presented; without them the issuing TTL upper bound is used.
 */
export async function revokeToken(
  pool: pg.Pool,
  jti: string,
  userId: number,
  reason: string,
  options?: { tokenType?: 'access' | 'refresh'; expiresAt?: Date },
): Promise<void> {
  const tokenType = options?.tokenType
    ?? (reason === 'rotation' || reason === 'logout' ? 'refresh' : 'access');
  const expiresAt = options?.expiresAt
    ?? new Date(Date.now() + REVOCATION_DEFAULT_RETENTION_MS[tokenType]);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockTokenRevocationFence(client, jti);
    await client.query(
      `INSERT INTO revoked_tokens (jti, user_id, reason, token_type, expires_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [jti, userId, reason, tokenType, expiresAt]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Decide what to do when a refresh request reuses an already-rotated jti.
 *
 * Tolerance policy (supports one account running multiple daemons): do NOT
 * permanently breach. A daemon that failed to persist its last refreshed token
 * (e.g. SaveAuth I/O error) will reuse the previous one — that's a stale-local
 * token, not theft. Breaching on the first reuse permanently locks the daemon
 * out (3×4001 → authRejectStopThreshold → park), which is how a whole account
 * can silently lose a host. Instead: record an audit entry so reuse stays
 * observable for real theft detection, and let the refresh proceed (issue a new
 * token) so the daemon self-heals on its next refresh.
 *
 * Returns true to block the refresh (genuine breach — reserved for future
 * multi-IP reuse heuristics), false to tolerate and continue.
 */
export async function handleRefreshReuse(pool: pg.Pool, userId: number, jti: string): Promise<boolean> {
  await insertAuditLog(pool, userId, 'refresh_reuse_tolerated', {
    jti,
    message: 'refresh token reuse tolerated — daemon likely has a stale local token; issuing a new token so it can self-heal',
  });
  return false;
}

/**
 * Revoke the access token currently bound to a daemon (force_kick / new_login
 * eviction). Looks up daemons.active_token_jti and revokes that specific jti, so
 * the kicked daemon can't reconnect with its old token while the user's other
 * sessions (web/iOS) stay valid.
 *
 * Replaces the previous `revokeToken(pool, '', userId, ...)` pattern, which
 * inserted an empty-jti row that `isTokenRevoked` (WHERE jti = $1) could never
 * match — making force_kick/new_login revocation a silent no-op.
 */
export async function revokeDaemonToken(pool: pg.Pool, daemonId: string, userId: number, reason: string): Promise<void> {
  const r = await pool.query(`SELECT active_token_jti FROM daemons WHERE daemon_id = $1`, [daemonId]);
  const jti = r.rows[0]?.active_token_jti as string | null | undefined;
  if (!jti) return; // legacy/api-key daemon with no bound token — nothing to revoke
  await revokeToken(pool, jti, userId, reason);
}

/** Revoke ALL tokens for a user (breach detection). */
export async function revokeAllUserTokens(pool: pg.Pool, userId: number, reason: string): Promise<void> {
  // We can't revoke tokens without their jti, but we can log the event.
  // The actual revocation happens when we roll the JWT_SECRET or when tokens naturally expire.
  // For now, we at minimum insert audit log entries for all known tokens.
  await pool.query(
    `INSERT INTO audit_log (user_id, action, details) VALUES ($1, 'revoke_all', $2)`,
    [userId, JSON.stringify({ reason })]
  );
}

/** M-5 cleanup: a revocation row is purged only after its own token has
 *  expired plus a 1h clock-skew margin. Rows without an expiry (should not
 *  exist after the backfill) are never purged. */
export async function cleanRevokedTokens(pool: pg.Pool): Promise<{ accessPurged: number; refreshPurged: number }> {
  const accessResult = await pool.query(
    `DELETE FROM revoked_tokens
     WHERE token_type = 'access' AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '1 hour'`
  );
  const refreshResult = await pool.query(
    `DELETE FROM revoked_tokens
     WHERE (token_type = 'refresh' OR token_type IS NULL) AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '1 hour'`
  );
  return {
    accessPurged: accessResult.rowCount ?? 0,
    refreshPurged: refreshResult.rowCount ?? 0,
  };
}

// --- Audit Log ---

/** Insert an audit log entry. */
export async function insertAuditLog(
  pool: pg.Pool,
  userId: number | null,
  action: string,
  details: Record<string, any> = {},
  ip?: string
): Promise<void> {
  await pool.query(
    `INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1, $2, $3, $4)`,
    [userId, action, JSON.stringify(details), ip || null]
  );
}

// --- Daemon Token Binding ---

/** Update the active token jti on a daemon row. */
export async function bindTokenToDaemon(pool: pg.Pool, daemonId: string, jti: string, machineId?: string): Promise<void> {
  await pool.query(
    `UPDATE daemons SET active_token_jti = $1, machine_id = COALESCE($2, machine_id), last_login_at = NOW() WHERE daemon_id = $3`,
    [jti, machineId || null, daemonId]
  );
}

// --- C2: Token cost tracking ---

/** Update an existing session's status/exit_reason — UPDATE-ONLY (never INSERT).
 *  session_status events must not materialise a session row: a session_id that
 *  was never announced via session_created/session_discovered is a ghost (e.g.
 *  Claude Code writes a transient ~/.claude/sessions/<pid>.json on --continue
 *  whose <id>.jsonl never appears, so the daemon's tailer never resolves and no
 *  session_discovered is ever emitted — only session_status). Upserting on those
 *  produced phantom rows with empty cwd/agent/title showing "status + time, no
 *  messages". Returns true if an existing row was updated. */
export async function updateSessionStatus(pool: pg.Pool, sessionId: string, daemonId: string, status: string, exitReason?: string, userId?: number, turnStartedAt?: string): Promise<boolean> {
  const res = await pool.query(
    `WITH input AS (
       SELECT $3::varchar AS status, $6::timestamptz AS turn_started_at
     ), locked_target AS (
       SELECT user_id, daemon_id FROM sessions WHERE session_id = $1 FOR UPDATE
     ), guarded_update AS (
       UPDATE sessions SET
         daemon_id = $2,
         status = input.status,
         exit_reason = CASE
           WHEN input.status IN ('exited', 'completed', 'error', 'killed')
             THEN COALESCE($4, sessions.exit_reason)
           ELSE NULL
         END,
         user_id = COALESCE($5::int, sessions.user_id),
         turn_started_at = CASE
           WHEN input.status IN ('running', 'busy', 'retry', 'waiting', 'waiting_approval', 'waiting_question')
             THEN COALESCE(input.turn_started_at, sessions.turn_started_at, NOW())
           ELSE NULL
         END,
         updated_at = NOW()
       FROM input, locked_target
       WHERE sessions.session_id = $1
         AND (locked_target.user_id = $5::int
           OR (locked_target.user_id IS NULL AND locked_target.daemon_id = $2))
       RETURNING 1
     )
     SELECT
       EXISTS (SELECT 1 FROM locked_target) AS row_exists,
       EXISTS (SELECT 1 FROM guarded_update) AS updated`,
    [sessionId, daemonId, status, exitReason || null, userId || null, turnStartedAt || null]
  );
  const outcome = res.rows[0];
  // Lightweight fakes that answer only the legacy rowCount keep their boolean
  // semantics; the real database distinguishes missing vs foreign rows.
  if (!outcome) return (res.rowCount ?? 0) > 0;
  const rowExists = outcome.row_exists === true || outcome.row_exists === 't';
  const updated = outcome.updated === true || outcome.updated === 't';
  if (updated) return true;
  if (rowExists) throw new SessionOwnershipViolationError();
  return false;
}

export const SESSION_STATUS_SUPPRESSED_EFFECT_STEP = 1_000_000_000;

/**
 * Atomically records whether a session_status referred to a real session.
 * A missing-session decision is encoded in the event effect ledger so later
 * replay cannot start delivering the historical ghost after a session appears.
 */
export async function updateSessionStatusForEvent(
  pool: pg.Pool,
  eventID: number,
  nextStep: number,
  sessionId: string,
  daemonId: string,
  status: string,
  exitReason?: string,
  userId?: number,
  turnStartedAt?: string,
): Promise<{ sessionExists: boolean; suppressed: boolean }> {
  const result = await pool.query(
    `WITH input AS (
       SELECT $6::varchar AS status, $9::timestamptz AS turn_started_at
     ), locked_target AS (
       SELECT user_id, daemon_id FROM sessions WHERE session_id = $4 FOR UPDATE
     ), session_status_decision AS (
       UPDATE sessions SET
         daemon_id = $5,
         status = input.status,
         exit_reason = CASE
           WHEN input.status IN ('exited', 'completed', 'error', 'killed')
             THEN COALESCE($7, sessions.exit_reason)
           ELSE NULL
         END,
         user_id = COALESCE($8::int, sessions.user_id),
         turn_started_at = CASE
           WHEN input.status IN ('running', 'busy', 'retry', 'waiting', 'waiting_approval', 'waiting_question')
             THEN COALESCE(input.turn_started_at, sessions.turn_started_at, NOW())
           ELSE NULL
         END,
         updated_at = NOW()
       FROM input, locked_target
       WHERE sessions.session_id = $4
         AND (locked_target.user_id = $8::int
           OR (locked_target.user_id IS NULL AND locked_target.daemon_id = $5))
       RETURNING 1
     ), ledger_decision AS (
       UPDATE events SET effect_step = CASE
         WHEN EXISTS (SELECT 1 FROM session_status_decision)
           THEN GREATEST(effect_step, $2)
         ELSE $3
       END
       WHERE id = $1 AND effect_status = 'pending'
       RETURNING effect_step
     )
     SELECT
       EXISTS (SELECT 1 FROM session_status_decision) AS session_exists,
       COALESCE((SELECT effect_step >= $3 FROM ledger_decision), false) AS suppressed,
       (EXISTS (SELECT 1 FROM locked_target)
         AND NOT EXISTS (SELECT 1 FROM session_status_decision)) AS foreign_owner`,
    [
      eventID,
      nextStep,
      SESSION_STATUS_SUPPRESSED_EFFECT_STEP,
      sessionId,
      daemonId,
      status,
      exitReason || null,
      userId || null,
      turnStartedAt || null,
    ],
  );
  const outcome = result.rows[0];
  if (!outcome) {
    const sessionExists = (result.rowCount ?? 0) > 0;
    return { sessionExists, suppressed: !sessionExists };
  }
  if (outcome.foreign_owner === true || outcome.foreign_owner === 't') {
    // A foreign existing session is never "unknown": it is a permanent
    // ownership violation and must not be encoded as ghost suppression.
    throw new SessionOwnershipViolationError();
  }
  return {
    sessionExists: outcome?.session_exists === true || outcome?.session_exists === 't',
    suppressed: outcome?.suppressed === true || outcome?.suppressed === 't',
  };
}

/** Update session cumulative cost (called on session_status carrying cost_usd from result event). */
export async function updateSessionCost(pool: pg.Pool, sessionId: string, costUsd: number): Promise<void> {
  await pool.query(`UPDATE sessions SET cost_usd = $1, updated_at = NOW() WHERE session_id = $2`, [costUsd, sessionId]);
}

/** Update the session's resolved model (on a mid-session /model switch). Unlike
 *  upsertSession (which uses COALESCE and cannot overwrite), this writes unconditionally. */
export async function updateSessionModel(pool: pg.Pool, sessionId: string, model: string): Promise<void> {
  await pool.query(`UPDATE sessions SET model = $1, updated_at = NOW() WHERE session_id = $2`, [model, sessionId]);
}

/** Sparse metadata must not erase fields omitted by a model-only refresh. */
// A null effort explicitly restores a native default; undefined preserves sparse metadata.
export async function updateSessionMetadata(pool: pg.Pool, sessionId: string, model?: string, effort?: string | null): Promise<void> {
  await pool.query(
    `UPDATE sessions SET model = COALESCE($2, model), effort = COALESCE($3, effort) WHERE session_id = $1`,
    [sessionId, model?.trim() || null, effort === null ? '' : effort?.trim() || null],
  );
}

/** Persist an OpenCode agent switch only after the daemon confirms it. */
export async function updateSessionActiveAgent(pool: pg.Pool, sessionId: string, activeAgent: string): Promise<void> {
  await pool.query(
    `UPDATE sessions SET active_agent = $1, updated_at = NOW() WHERE session_id = $2`,
    [activeAgent, sessionId],
  );
}

/** Increment session cost by a delta (for per-turn cost accumulation from assistant usage). */
export async function incrementSessionCost(pool: pg.Pool, sessionId: string, delta: number): Promise<void> {
  await pool.query(`UPDATE sessions SET cost_usd = COALESCE(cost_usd, 0) + $1, updated_at = NOW() WHERE session_id = $2`, [delta, sessionId]);
}

/** Token usage breakdown carried by agent_text events (matches daemon ContextUsage JSON tags). */
export interface TokenUsageDelta {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_create_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

export interface TokenUsageFactWriteOptions {
  writeFact?: boolean;
  /** Server-controlled durable-ingress receipt time; never daemon wall clock. */
  receivedAt?: Date | null;
  /** Durable inbox identity when available; legacy inline events use event id. */
  factKey?: string;
}

/** Accumulate per-turn token usage into sessions (total + per-type columns).
 *  Model-agnostic raw token counts — no pricing assumptions. */
export async function incrementSessionTokens(pool: pg.Pool, sessionId: string, u: TokenUsageDelta): Promise<void> {
  const inp = Math.max(0, u.input_tokens || 0);
  const out = Math.max(0, u.output_tokens || 0);
  const cr = Math.max(0, u.cache_read_tokens || 0);
  const cc = Math.max(0, u.cache_create_tokens || 0);
  const total = inp + out + cr + cc;
  if (total <= 0) return;
  await pool.query(
    `UPDATE sessions SET
       total_tokens = COALESCE(total_tokens, 0) + $1,
       tok_input = COALESCE(tok_input, 0) + $2,
       tok_output = COALESCE(tok_output, 0) + $3,
       tok_cache_read = COALESCE(tok_cache_read, 0) + $4,
       tok_cache_create = COALESCE(tok_cache_create, 0) + $5,
       updated_at = NOW()
     WHERE session_id = $6`,
    [total, inp, out, cr, cc, sessionId]
  );
}

/** Backfill sessions token columns from agent_text usage events.
 *  Sums input/output/cache_read/cache_create per session into the token columns.
 *  Model-agnostic (raw token counts). Runs once on relay startup. */
export async function backfillSessionTokens(pool: pg.Pool): Promise<number> {
  // Once V2 is activated, retained events are no longer the source of truth
  // for lifetime counters. Live materialization owns those counters; replaying
  // legacy history at every startup is both unbounded and potentially lossy.
  const baseline = await pool.query(
    `SELECT key FROM token_usage_accounting_state WHERE key = 'baseline-v1' LIMIT 1`,
  );
  if (baseline.rows.length > 0) return 0;
  const result = await pool.query(`
    WITH agg AS (
      SELECT session_id,
             SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'input_tokens')::bigint, 0)) AS inp,
             SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'output_tokens')::bigint, 0)) AS outp,
             SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'cache_read_tokens')::bigint, 0)) AS cr,
             SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'cache_create_tokens')::bigint, 0)) AS cc
      FROM events
      WHERE event_type = 'agent_text' AND COALESCE(payload,body_header) ? 'usage'
      GROUP BY session_id
    )
    UPDATE sessions SET
      total_tokens = agg.inp + agg.outp + agg.cr + agg.cc,
      tok_input = agg.inp,
      tok_output = agg.outp,
      tok_cache_read = agg.cr,
      tok_cache_create = agg.cc,
      updated_at = NOW()
    FROM agg WHERE sessions.session_id = agg.session_id
  `);
  return result.rowCount ?? 0;
}

/** Backfill sessions.model for sessions that have no model recorded. Sources,
 *  in priority order:
 *   1. session_created events (daemon-spawned sessions announce their model at create time)
 *   2. session_model_changed events (a mid-session /model switch — authoritative for the
 *      current model) and session_meta (initial or refreshed native metadata;
 *      session_discovered may carry no model)
 *   3. agent_text events (last resort: the model id on the most recent assistant turn —
 *      covers terminal sessions whose model was never explicitly announced)
 *  Idempotent. Run on startup. */
export async function backfillSessionModel(pool: pg.Pool): Promise<number> {
  // Keyset only sessions with missing metadata, then use the existing
  // (session_id, id) event index. Never sort the entire event history at startup.
  // Child events share the parent session_id, including assistant usage frames.
  const rootEvent = `COALESCE(COALESCE(payload,body_header)->>'agent_id', '') = ''
    AND COALESCE(COALESCE(payload,body_header)->>'is_subagent', 'false') <> 'true'
    AND COALESCE(COALESCE(payload,body_header)->>'actor_scope', '') <> 'subagent'`;
  let cursor = '';
  let updated = 0;
  for (;;) {
    const page = await pool.query<{ session_id: string; model: string | null; effort: string | null }>(`
      SELECT session_id, model, effort FROM sessions
      WHERE session_id > $1 AND (model IS NULL OR effort IS NULL)
      ORDER BY session_id LIMIT 25
    `, [cursor]);
    if (page.rows.length === 0) break;
    const ids = page.rows.map(row => row.session_id);
    cursor = ids[ids.length - 1];
    const effortIds = page.rows.filter(row => row.effort === null).map(row => row.session_id);
    const modelIds = page.rows.filter(row => row.model === null).map(row => row.session_id);
    // Existing sessions can already have metadata events even though older
    // Relay versions never copied them into the list projection.
    if (effortIds.length > 0) await pool.query(`
      WITH latest AS (
        SELECT DISTINCT ON (session_id) session_id, COALESCE(payload,body_header)->>'effort' AS effort
        FROM events WHERE session_id = ANY($1::text[]) AND event_type = 'session_meta'
          AND ${rootEvent} AND NULLIF(BTRIM(COALESCE(payload,body_header)->>'effort'), '') IS NOT NULL
        ORDER BY session_id, id DESC
      )
      UPDATE sessions s SET effort = latest.effort FROM latest
      WHERE s.session_id = latest.session_id AND s.effort IS NULL
    `, [effortIds]);
    if (modelIds.length === 0) continue;
    const result = await pool.query(`
      WITH candidates AS (
        SELECT session_id, model,
               ROW_NUMBER() OVER (
                 PARTITION BY session_id
                 ORDER BY CASE source
                            WHEN 'session_created'        THEN 1
                            WHEN 'session_model_changed'   THEN 2
                            WHEN 'session_meta'            THEN 2
                            WHEN 'agent_text'              THEN 3
                          END,
                          created_at DESC
               ) AS rn
        FROM (
          SELECT session_id, COALESCE(payload,body_header)->>'model' AS model, event_type AS source, created_at
          FROM events
          WHERE session_id = ANY($1::text[]) AND event_type IN ('session_created', 'session_model_changed', 'session_meta', 'agent_text')
            AND ${rootEvent} AND COALESCE(payload,body_header) ? 'model' AND COALESCE(payload,body_header)->>'model' <> ''
        ) e
      )
      UPDATE sessions s SET model = c.model
      FROM (SELECT session_id, model FROM candidates WHERE rn = 1) c
      WHERE s.session_id = c.session_id AND s.model IS NULL
    `, [modelIds]);
    updated += result.rowCount ?? 0;
  }
  return updated;
}

/** Backfill token_daily_stats from past-day events (idempotent: ON CONFLICT DO NOTHING,
 *  since past days are immutable — cron already captured them). Run after
 *  backfillSessionModel so sessions.model is populated. */
export async function backfillTokenDailyStats(pool: pg.Pool): Promise<number> {
  const result = await pool.query(`
    INSERT INTO token_daily_stats (user_id, daemon_id, date, model, input, output, cache_read, cache_create, requests)
    SELECT s.user_id, s.daemon_id, date_trunc('day', e.created_at)::date,
           COALESCE(s.model, 'unknown'),
           SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0)),
           SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0)),
           SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0)),
           SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0)),
           COUNT(*)
    FROM events e JOIN sessions s ON s.session_id = e.session_id
    WHERE e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage'
      AND e.created_at < date_trunc('day', NOW())
      AND s.user_id IS NOT NULL AND s.daemon_id IS NOT NULL
    GROUP BY s.user_id, s.daemon_id, date_trunc('day', e.created_at)::date, COALESCE(s.model, 'unknown')
    ON CONFLICT (user_id, daemon_id, date, model) DO NOTHING
  `);
  return result.rowCount ?? 0;
}

/** Aggregate one day's events into token_daily_stats (idempotent: DO NOTHING — a past
 *  day's events are immutable once rolled up). pg advisory lock serializes multi-instance
 *  relays so the same day isn't double-aggregated. */
export async function aggregateDayIntoStats(pool: pg.Pool, date: Date): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(98172634)');
    const result = await client.query(`
      INSERT INTO token_daily_stats (user_id, daemon_id, date, model, input, output, cache_read, cache_create, requests)
      SELECT s.user_id, s.daemon_id, $1::date,
             COALESCE(s.model, 'unknown'),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0)),
             COUNT(*)
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage'
        AND date_trunc('day', e.created_at) = $1::date
        AND s.user_id IS NOT NULL AND s.daemon_id IS NOT NULL
      GROUP BY s.user_id, s.daemon_id, COALESCE(s.model, 'unknown')
      ON CONFLICT (user_id, daemon_id, date, model) DO NOTHING
    `, [date.toISOString().slice(0, 10)]);
    return result.rowCount ?? 0;
  } finally {
    await client.query('SELECT pg_advisory_unlock(98172634)');
    client.release();
  }
}

/** Retired compatibility entry point. Switching lifecycle off must never
 * reactivate event-age deletion; canonical history follows session activity. */
export async function cleanStaleEvents(pool: pg.Pool, days = 90): Promise<number> {
  return 0;
}

// ---- Token dashboard aggregation ----
// Query-time merge: past days from token_daily_stats + today from events
// (deleted sessions still contribute via same-day compensation rows in stats).

/**
 * Reads one live accounting date from the immutable fact ledger. The V2
 * dashboard uses its combined one-query path; this focused helper remains for
 * diagnostics and reconciliation.
 */
export async function getTokenUsageFactDailySeries(
  pool: pg.Pool,
  userId: number,
  date: string,
  daemonId: string | null = null,
): Promise<any[]> {
  const useDaemon = !!daemonId && daemonId !== 'all';
  const params: any[] = [userId, date];
  if (useDaemon) params.push(daemonId);
  const daemonPredicate = useDaemon ? 'AND daemon_id = $3' : '';
  const result = await pool.query(
    `SELECT usage_date AS date,
            SUM(input) AS input,
            SUM(output) AS output,
            SUM(cache_read) AS cache_read,
            SUM(requests) AS requests
     FROM token_usage_facts
     WHERE user_id = $1 AND usage_date = $2::date ${daemonPredicate}
     GROUP BY usage_date
     ORDER BY usage_date`,
    params,
  );
  return result.rows.map((r: any) => ({
    date: r.date,
    input: Number(r.input) || 0,
    output: Number(r.output) || 0,
    cache_read: Number(r.cache_read) || 0,
    requests: Number(r.requests) || 0,
  }));
}

export async function getTokenDailySeries(pool: pg.Pool, userId: number, daemonId: string | null, days = 30): Promise<any[]> {
  const useD = !!daemonId && daemonId !== 'all';
  const params: any[] = [userId];
  if (useD) params.push(daemonId);
  params.push(days);
  const dStats = useD ? 'AND daemon_id = $2' : '';
  const dEvt = useD ? 'AND s.daemon_id = $2' : '';
  const dp = useD ? '$3' : '$2';
  const result = await pool.query(`
    SELECT date, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_create) AS cache_create, SUM(requests) AS requests
    FROM (
      SELECT date, input, output, cache_read, cache_create, requests FROM token_daily_stats
      WHERE user_id = $1 ${dStats} AND date >= CURRENT_DATE - (${dp}::int) AND date <= CURRENT_DATE
      UNION ALL
      SELECT date_trunc('day', e.created_at)::date,
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint,0)),
             COUNT(*)
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE e.event_type='agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id = $1 ${dEvt}
        AND date_trunc('day', e.created_at) = CURRENT_DATE
      GROUP BY 1
    ) t GROUP BY date ORDER BY date`, params);
  return result.rows.map((r: any) => ({ date: r.date, input: +r.input, output: +r.output, cache_read: +r.cache_read, cache_create: +r.cache_create, requests: +r.requests }));
}

export async function getTokenByModel(pool: pg.Pool, userId: number, daemonId: string | null): Promise<any[]> {
  const useD = !!daemonId && daemonId !== 'all';
  const params: any[] = [userId];
  if (useD) params.push(daemonId);
  const dStats = useD ? 'AND daemon_id = $2' : '';
  const dEvt = useD ? 'AND s.daemon_id = $2' : '';
  const result = await pool.query(`
    SELECT model, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(requests) AS requests
    FROM (
      SELECT model, input, output, cache_read, requests FROM token_daily_stats WHERE user_id = $1 ${dStats}
      UNION ALL
      SELECT COALESCE(s.model,'unknown'),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0)),
             COUNT(*)
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE e.event_type='agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id = $1 ${dEvt}
        AND date_trunc('day', e.created_at) = CURRENT_DATE
      GROUP BY 1
    ) t GROUP BY model ORDER BY SUM(input) DESC`, params);
  const rows = result.rows.map((r: any) => ({ model: r.model, input: +r.input, output: +r.output, cache_read: +r.cache_read, requests: +r.requests, total: (+r.input) + (+r.output) }));
  const tot = rows.reduce((s: number, r: any) => s + r.total, 0) || 1;
  rows.forEach((r: any) => { r.pct = +(r.total / tot * 100).toFixed(1); });
  return rows;
}

export async function getTokenByDaemon(pool: pg.Pool, userId: number): Promise<any[]> {
  const result = await pool.query(`
    SELECT daemon_id, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(requests) AS requests
    FROM (
      SELECT daemon_id, input, output, cache_read, requests FROM token_daily_stats WHERE user_id = $1
      UNION ALL
      SELECT s.daemon_id,
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0)),
             SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0)),
             COUNT(*)
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE e.event_type='agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id = $1
        AND date_trunc('day', e.created_at) = CURRENT_DATE
      GROUP BY 1
    ) t GROUP BY daemon_id`, [userId]);
  const ids = result.rows.map((r: any) => r.daemon_id);
  let nameMap: Record<string, any> = {};
  if (ids.length) {
    const nm = await pool.query(`SELECT daemon_id, hostname, alias FROM daemons WHERE daemon_id = ANY($1)`, [ids]);
    nameMap = Object.fromEntries(nm.rows.map((r: any) => [r.daemon_id, r]));
  }
  return result.rows.map((r: any) => ({ daemon_id: r.daemon_id, hostname: nameMap[r.daemon_id]?.hostname || '', alias: nameMap[r.daemon_id]?.alias || '', input: +r.input, output: +r.output, cache_read: +r.cache_read, requests: +r.requests, total: (+r.input) + (+r.output) }));
}

/** Per-session daily token trend (from events; only within the 90-day retention). */
export async function getSessionTokenTrend(pool: pg.Pool, sessionId: string, days = 30): Promise<any[]> {
  const result = await pool.query(`
    SELECT date_trunc('day', created_at)::date AS date,
           SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'input_tokens')::bigint,0)) AS input,
           SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'output_tokens')::bigint,0)) AS output,
           SUM(COALESCE((COALESCE(payload,body_header)->'usage'->>'cache_read_tokens')::bigint,0)) AS cache_read,
           COUNT(*) AS requests
    FROM events
    WHERE session_id = $1 AND event_type='agent_text' AND COALESCE(payload,body_header) ? 'usage'
      AND created_at >= NOW() - ($2 || ' days')::interval
    GROUP BY 1 ORDER BY 1`, [sessionId, days]);
  return result.rows.map((r: any) => ({ date: r.date, input: +r.input, output: +r.output, cache_read: +r.cache_read, requests: +r.requests }));
}

/** User-level token usage summary: cumulative total + today/week/month deltas.
 *  All deltas come from per-turn agent_text usage (input+output+cache_read+cache_create),
 *  so BOTH PTY/attach sessions and -p sessions are attributed correctly. Model-agnostic. */
export async function getTokenSummary(
  pool: pg.Pool,
  userId: number,
  daemonId: string | null = null,
): Promise<{ total: number; today: number; thisWeek: number; thisMonth: number }> {
  const useDaemon = !!daemonId && daemonId !== 'all';
  const params: any[] = [userId];
  if (useDaemon) {
    params.push(daemonId);
  }
  const daemonPredicate = useDaemon ? 'AND s.daemon_id = $2' : '';

  const result = await pool.query(`
    WITH turn_tokens AS (
      SELECT e.created_at,
             (COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0)) AS delta
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE NOT EXISTS(SELECT 1 FROM session_usage_retention_totals t WHERE t.user_id=s.user_id AND t.session_id=s.session_id) AND e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id = $1 ${daemonPredicate}
      UNION ALL
      SELECT (date::timestamp AT TIME ZONE 'UTC'),input+output+cache_read+cache_create
      FROM ${retainedUsageDaysSQL} WHERE user_id=$1 ${useDaemon ? 'AND daemon_id=$2' : ''}
    )
    SELECT
      COALESCE(SUM(delta), 0) AS total,
      COALESCE(SUM(CASE WHEN created_at >= date_trunc('day', NOW()) THEN delta ELSE 0 END), 0) AS today,
      COALESCE(SUM(CASE WHEN created_at >= date_trunc('week', NOW()) THEN delta ELSE 0 END), 0) AS this_week,
      COALESCE(SUM(CASE WHEN created_at >= date_trunc('month', NOW()) THEN delta ELSE 0 END), 0) AS this_month
    FROM turn_tokens
  `, params);
  const r = result.rows[0] || {};
  return {
    total: parseInt(r.total ?? 0, 10),
    today: parseInt(r.today ?? 0, 10),
    thisWeek: parseInt(r.this_week ?? 0, 10),
    thisMonth: parseInt(r.this_month ?? 0, 10),
  };
}

function normalizeAgentType(raw: string | null | undefined): string {
  const lower = (raw ?? '').trim().toLowerCase();
  switch (lower) {
    case 'claude-code':
    case 'claude_code':
    case 'claudecode':
    case 'claude':
      return 'claude-code';
    case 'opencode':
    case 'open_code':
    case 'open-code':
      return 'opencode';
    default:
      return lower || 'unknown';
  }
}

/** Daemon-level token usage: cumulative total + today/month deltas + per-session breakdown
 *  with full token composition (input/output/cache_read/cache_create).
 *  Also returns per-agent aggregated usage, so clients can show agent-scoped
 *  numbers without recomputing from session lists.
 */
export interface TokenDaemonAccountingSnapshot {
  summary: { total: number; today: number; thisMonth: number }
  byAgentToday: Array<{ agent_type: string; today: number }>
}

export async function getTokensByDaemon(
  pool: pg.Pool,
  userId: number,
  daemonId: string,
  accounting?: TokenDaemonAccountingSnapshot,
): Promise<{
  total: number; today: number; thisMonth: number;
  sessions: Array<{ session_id: string; title: string; total_tokens: number; tok_input: number; tok_output: number; tok_cache_read: number; tok_cache_create: number; model: string; agent_type: string; status: string; created_at: Date; children?: any[] }>;
  byAgent?: Array<{ agent_type: string; total: number; today: number; cache_read: number; cache_create: number }>;
} | null> {
  const own = await pool.query(`SELECT 1 FROM daemons WHERE daemon_id = $1 AND user_id = $2`, [daemonId, userId]);
  if ((own.rowCount ?? 0) === 0) return null;

  const totals = accounting
    ? { rows: [{
      total: accounting.summary.total,
      today: accounting.summary.today,
      this_month: accounting.summary.thisMonth,
    }] }
    : await pool.query(`
    WITH turn_tokens AS (
      SELECT e.created_at,
             (COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0) +
              COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0)) AS delta
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE NOT EXISTS(SELECT 1 FROM session_usage_retention_totals t WHERE t.user_id=s.user_id AND t.session_id=s.session_id) AND e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id = $1 AND s.daemon_id = $2
      UNION ALL SELECT (date::timestamp AT TIME ZONE 'UTC'),input+output+cache_read+cache_create
      FROM ${retainedUsageDaysSQL} WHERE user_id=$1 AND daemon_id=$2
    )
    SELECT
      COALESCE(SUM(delta), 0) AS total,
      COALESCE(SUM(CASE WHEN created_at >= date_trunc('day', NOW()) THEN delta ELSE 0 END), 0) AS today,
      COALESCE(SUM(CASE WHEN created_at >= date_trunc('month', NOW()) THEN delta ELSE 0 END), 0) AS this_month
    FROM turn_tokens
  `, [userId, daemonId]);

  const sess = await pool.query(`
    SELECT session_id, COALESCE(title, '') AS title,
           COALESCE(total_tokens, 0) AS total_tokens,
           COALESCE(tok_input, 0) AS tok_input,
           COALESCE(tok_output, 0) AS tok_output,
           COALESCE(tok_cache_read, 0) AS tok_cache_read,
           COALESCE(tok_cache_create, 0) AS tok_cache_create,
           COALESCE(model, '') AS model,
           COALESCE(agent_type, '') AS agent_type,
           COALESCE(status, '') AS status,
           created_at, COALESCE(parent_session_id, '') AS parent_session_id
    FROM sessions
    WHERE user_id = $1 AND daemon_id = $2 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')
    ORDER BY COALESCE(last_activity_at, created_at) DESC
  `, [userId, daemonId]);

  const byAgentTotals = await pool.query(`
    SELECT COALESCE(agent_type, '') AS agent_type,
           COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS total_tokens,
           COALESCE(SUM(COALESCE(tok_cache_read, 0)), 0) AS tok_cache_read,
           COALESCE(SUM(COALESCE(tok_cache_create, 0)), 0) AS tok_cache_create
    FROM (
      SELECT agent_type,total_tokens,tok_cache_read,tok_cache_create FROM sessions s
      WHERE user_id = $1 AND daemon_id = $2 AND session_id NOT LIKE 'pending-%' AND NOT EXISTS(SELECT 1 FROM session_usage_retention_totals t WHERE t.user_id=s.user_id AND t.session_id=s.session_id)
      UNION ALL SELECT agent_type,total_tokens,tok_cache_read,tok_cache_create FROM session_usage_retention_totals
      WHERE user_id=$1 AND daemon_id=$2
    ) retained_totals
    GROUP BY COALESCE(agent_type, '')
  `, [userId, daemonId]);

  const byAgentToday = accounting
    ? { rows: accounting.byAgentToday }
    : await pool.query(`
    SELECT COALESCE(agent_type, '') AS agent_type,COALESCE(SUM(delta),0) AS today FROM (
      SELECT s.agent_type,
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0)
        + COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0)
        + COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0)
        + COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint,0) AS delta
      FROM events e JOIN sessions s ON s.session_id=e.session_id
      WHERE NOT EXISTS(SELECT 1 FROM session_usage_retention_totals t WHERE t.user_id=s.user_id AND t.session_id=s.session_id) AND e.event_type='agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage' AND s.user_id=$1 AND s.daemon_id=$2
      UNION ALL SELECT agent_type,input+output+cache_read+cache_create FROM ${retainedUsageDaysSQL}
      WHERE user_id=$1 AND daemon_id=$2
    ) retained_turns GROUP BY COALESCE(agent_type,'')`,[userId,daemonId]);

  const byAgentMap = new Map<string, { agent_type: string; total: number; today: number; cache_read: number; cache_create: number }>();
  for (const r of byAgentTotals.rows as any[]) {
    const key = normalizeAgentType(r.agent_type ?? '');
    const existing = byAgentMap.get(key);
    if (existing) {
      existing.total += parseInt(r.total_tokens ?? 0, 10);
      existing.cache_read += parseInt(r.tok_cache_read ?? 0, 10);
      existing.cache_create += parseInt(r.tok_cache_create ?? 0, 10);
    } else {
      byAgentMap.set(key, {
        agent_type: key,
        total: parseInt(r.total_tokens ?? 0, 10),
        today: 0,
        cache_read: parseInt(r.tok_cache_read ?? 0, 10),
        cache_create: parseInt(r.tok_cache_create ?? 0, 10),
      });
    }
  }
  for (const r of byAgentToday.rows as any[]) {
    const key = normalizeAgentType(r.agent_type ?? '');
    const existing = byAgentMap.get(key);
    if (existing) {
      existing.today += parseInt(r.today ?? 0, 10);
    } else {
      byAgentMap.set(key, {
        agent_type: key,
        total: 0,
        today: parseInt(r.today ?? 0, 10),
        cache_read: 0,
        cache_create: 0,
      });
    }
  }
  const byAgent = Array.from(byAgentMap.values()).sort((a, b) => b.total - a.total);

  const parentSessionIds = (sess.rows as any[])
    .filter((r) => r.parent_session_id === '')
    .map((r) => r.session_id);
  const subagentRows = parentSessionIds.length > 0
    ? await pool.query(
      `SELECT parent_session_id, agent_id, kind, agent_type, title, status,
              token_in, token_out, token_cache, token_cache_create
       FROM subagents
       WHERE parent_session_id = ANY($1::text[]) AND ${visibleSubagent}
       ORDER BY created_at ASC`,
      [parentSessionIds],
    )
    : { rows: [] };
  const { byParent, sumChildren } = groupSubagentsByParent(subagentRows.rows);

  const t = totals.rows[0] || {};
  return {
    total: parseInt(t.total ?? 0, 10),
    today: parseInt(t.today ?? 0, 10),
    thisMonth: parseInt(t.this_month ?? 0, 10),
    sessions: (sess.rows as any[]).map((r) => ({
      session_id: r.session_id,
      title: r.title,
      total_tokens: parseInt(r.total_tokens ?? 0, 10) + (sumChildren.get(r.session_id) ?? 0),
      tok_input: parseInt(r.tok_input ?? 0, 10),
      tok_output: parseInt(r.tok_output ?? 0, 10),
      tok_cache_read: parseInt(r.tok_cache_read ?? 0, 10),
      tok_cache_create: parseInt(r.tok_cache_create ?? 0, 10),
      model: r.model,
      agent_type: r.agent_type,
      status: r.status,
      created_at: r.created_at,
      children: r.parent_session_id === '' ? (byParent.get(r.session_id) ?? []) : [],
    })),
    byAgent,
  };
}

/** Per-daemon session counts (active running/busy/retry + total) for a user. */
export async function getSessionCountsByUser(pool: pg.Pool, userId: number): Promise<Record<string, { active: number; total: number }>> {
  const result = await pool.query(`
    SELECT daemon_id,
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status IN ('running','busy','retry'))::int AS active
    FROM sessions
    WHERE user_id = $1 AND daemon_id IS NOT NULL AND session_id NOT LIKE 'pending-%'
    GROUP BY daemon_id
  `, [userId]);
  const map: Record<string, { active: number; total: number }> = {};
  for (const row of result.rows) {
    map[row.daemon_id] = { active: row.active ?? 0, total: row.total ?? 0 };
  }
  return map;
}

// ---- Report push (daily/weekly token-usage digest, Pro-only) ----

/** List all user IDs eligible for Pro-only pushes (plan != 'free' OR whitelist).
 *  Used by the hourly report job to fan out to every Pro user. */
export async function listProUserIds(pool: pg.Pool): Promise<number[]> {
  const result = await pool.query(
    `SELECT id FROM users WHERE plan != 'free' OR whitelist = true`
  );
  return result.rows.map((r: any) => r.id);
}

/** A user's token totals for a single UTC day (input+output+cache_read+cache_create).
 *  Merges rolled token_daily_stats with today's live events (same pattern as
 *  getTokenDailySeries). Returns null if the user had no usage that day. */
export async function getUserDailyTokens(pool: pg.Pool, userId: number, dateStr: string): Promise<{ total: number; requests: number } | null> {
  // dateStr is 'YYYY-MM-DD' in UTC. token_daily_stats.date is a DATE column;
  // today's events are matched by date_trunc('day', created_at).
  const result = await pool.query(`
    SELECT
      COALESCE(SUM(input + output + cache_read + cache_create), 0) AS total,
      COALESCE(SUM(requests), 0) AS requests
    FROM (
      SELECT input, output, cache_read, cache_create, requests
      FROM token_daily_stats WHERE user_id = $1 AND date = $2::date
      UNION ALL
      SELECT
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint, 0),
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint, 0),
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint, 0),
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint, 0),
        1
      FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE s.user_id = $1
        AND e.event_type = 'agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage'
        AND date_trunc('day', e.created_at) = $2::date
    ) merged
  `, [userId, dateStr]);
  const total = Number(result.rows[0]?.total ?? 0);
  const requests = Number(result.rows[0]?.requests ?? 0);
  if (total === 0 && requests === 0) return null;
  return { total, requests };
}

/** A user's token totals for the 7-day window ending at the end of dateStr (inclusive).
 *  dateStr is the last day of the ISO week (Sunday). Reads token_daily_stats only —
 *  past days are fully rolled up, so no live-events merge needed for a weekly look-back. */
export async function getUserWeeklyTokens(pool: pg.Pool, userId: number, weekEndDateStr: string): Promise<{ total: number; requests: number } | null> {
  const result = await pool.query(`
    SELECT
      COALESCE(SUM(input + output + cache_read + cache_create), 0) AS total,
      COALESCE(SUM(requests), 0) AS requests
    FROM token_daily_stats
    WHERE user_id = $1 AND date > ($2::date - 7) AND date <= $2::date
  `, [userId, weekEndDateStr]);
  const total = Number(result.rows[0]?.total ?? 0);
  const requests = Number(result.rows[0]?.requests ?? 0);
  if (total === 0 && requests === 0) return null;
  return { total, requests };
}

/** Atomically record a report push. Returns true if this insert won (i.e. this is
 *  the first push for this user/type/period — caller should proceed to notifyUser).
 *  Returns false if a row already existed (already sent — skip, idempotent). */
export async function markReportSent(pool: pg.Pool, userId: number, reportType: 'daily' | 'weekly', periodKey: string): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO report_sent (user_id, report_type, period_key) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, report_type, period_key) DO NOTHING`,
    [userId, reportType, periodKey]
  );
  return (result.rowCount ?? 0) > 0;
}

export function parseDBUrl(url: string): DBConfig {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: parseInt(parsed.port || '5432'),
      database: parsed.pathname.slice(1),
      user: parsed.username,
      password: parsed.password,
    };
  } catch {
    return { host: 'localhost', port: 5432, database: 'pocketctl', user: 'postgres', password: '' };
  }
}

async function initLegacyTokenFacts(pool: pg.Pool) {
  // Immutable per-usage facts. Writes remain behind a disabled-by-default
  // feature flag; V2 reads admit a past date only after explicit reconciliation
  // and sealing.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS token_usage_facts (
      fact_key TEXT PRIMARY KEY,
      source_event_id BIGINT,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      daemon_id VARCHAR(64) NOT NULL,
      session_id VARCHAR(64) NOT NULL,
      session_attribution_revoked BOOLEAN NOT NULL DEFAULT false,
      agent_type VARCHAR(64) NOT NULL DEFAULT 'unknown',
      model VARCHAR(128) NOT NULL DEFAULT 'unknown',
      usage_date DATE NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL,
      input BIGINT NOT NULL DEFAULT 0 CHECK (input >= 0),
      output BIGINT NOT NULL DEFAULT 0 CHECK (output >= 0),
      cache_read BIGINT NOT NULL DEFAULT 0 CHECK (cache_read >= 0),
      cache_create BIGINT NOT NULL DEFAULT 0 CHECK (cache_create >= 0),
      reasoning BIGINT NOT NULL DEFAULT 0 CHECK (reasoning >= 0),
      reported_total BIGINT NOT NULL DEFAULT 0 CHECK (reported_total >= 0),
      requests BIGINT NOT NULL DEFAULT 1 CHECK (requests >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Compatibility with the pre-cutover Task 1 shape, where source_event_id
  // was the primary key and synthetic migration facts were not yet possible.
  await pool.query(`ALTER TABLE token_usage_facts ADD COLUMN IF NOT EXISTS fact_key TEXT`);
  await pool.query(`ALTER TABLE token_usage_facts ADD COLUMN IF NOT EXISTS requests BIGINT NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE token_usage_facts ADD COLUMN IF NOT EXISTS session_attribution_revoked BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`
    UPDATE token_usage_facts
    SET fact_key = 'event:' || source_event_id
    WHERE fact_key IS NULL AND source_event_id IS NOT NULL
  `);
  await pool.query(`ALTER TABLE token_usage_facts ALTER COLUMN fact_key SET NOT NULL`);
  await pool.query(`
    DO $$
    DECLARE
      primary_name TEXT;
      primary_has_fact_key BOOLEAN;
    BEGIN
      LOCK TABLE token_usage_facts IN ACCESS EXCLUSIVE MODE;
      SELECT constraint_row.conname,
             EXISTS (
               SELECT 1
               FROM unnest(constraint_row.conkey) AS key(attnum)
               JOIN pg_attribute attribute
                 ON attribute.attrelid = constraint_row.conrelid
                AND attribute.attnum = key.attnum
               WHERE attribute.attname = 'fact_key'
             )
      INTO primary_name, primary_has_fact_key
      FROM pg_constraint constraint_row
      WHERE constraint_row.conrelid = 'token_usage_facts'::regclass
        AND constraint_row.contype = 'p';

      IF primary_name IS NOT NULL AND NOT primary_has_fact_key THEN
        EXECUTE format('ALTER TABLE token_usage_facts DROP CONSTRAINT %I', primary_name);
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'token_usage_facts'::regclass AND contype = 'p'
      ) THEN
        ALTER TABLE token_usage_facts ADD PRIMARY KEY (fact_key);
      END IF;
    END $$
  `);
  await pool.query(`ALTER TABLE token_usage_facts ALTER COLUMN source_event_id DROP NOT NULL`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_facts_source_event ON token_usage_facts(source_event_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_token_usage_facts_user_date ON token_usage_facts(user_id, usage_date)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_token_usage_facts_user_daemon_date ON token_usage_facts(user_id, daemon_id, usage_date)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_token_usage_facts_date ON token_usage_facts(usage_date)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_token_usage_facts_session_date ON token_usage_facts(session_id, usage_date)`);
}

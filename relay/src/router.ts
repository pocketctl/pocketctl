import {ReviewChallenges,challengeType,answerType} from './pilot/review-challenge.js'
import {deliveryType} from './pilot/remote-delivery.js'
import {HostChecks, probeType, resultType, type HostReader} from './pilot/remote-host.js'
import {checkoutFailure,lockConflict,retryAdmission} from './ingress/transient.js'
import { issuePilotTicket } from './pilot/dispatch.js'
import { canSend, enrolled, allowed, createLookupRevision, capability as pilotCapability } from './pilot/policy.js';
import { receiptStatus } from './session-message-receipts.js'
import { personalControlDenied } from './session-message-admissions.js'
import { confirmTeamPause } from './team/sync-pause.js';
import { deferToolOutputs, readToolOutput } from './tool-output.js';
import { compactCompletedText } from './replay-page.js';
import { makeHistoryWindow, validateHistoryWindows } from './history-window.js';
import { acceptOwnedSessionDeletion } from './session-lifecycle/manual-purge.js';
import { slowAckReporter, purgeAckDelayMs } from './session-lifecycle/purge-pressure.js'
import { adoptionCommands, adoptionTarget, publicAdoption, validAdoptionCommand } from './session-adoption.js';
import { MessageQueueService } from './session-message-queue/service.js';
import { recordHumanDecision } from './platform-statistics/facts.js';
import { platformStatisticsConfig } from './platform-statistics/config.js';
import { SessionDocumentReadLimiter } from './session-documents/routes.js';
import type { WebSocket } from 'ws';
import {
  handleMemoryContextGrantMessage,
  handleMemoryCodegraphGrantMessage,
  handleMemoryMcpGrantMessage,
  handleSessionRegistrationMessage,
  type MemoryCodegraphGrantBroker,
  type MemoryContextGrantBroker,
  type MemoryMcpGrantBroker,
} from './extensions/grant-service.js';
import type pg from 'pg';
import { controlPoolTimeouts, inputGuard, queueHoldDuration, queueHoldFailures, sessionAccessCheckFailures, sessionInterruptFailures, ephemeralSessionRejections, replayPageBytes, replayPageReads } from './metrics.js';
import type { RelayPools } from './db-pools.js';
import { randomUUID, randomBytes } from 'crypto';
import {
  admitLocalSync, canDeliverSyncStop, confirmSessionSyncStop, prepareSyncStop, readSessionSync,
  stopTimeoutMs, syncCapability, waitForRemoteSyncStop,
} from './session-sync.js';
import { withSessionHistoryScope } from './session-history/postgres-reader.js';
import { MessageRequestLog, logMessageReceipt } from './message-request-log.js';
import { readSessionCreateResult, readOwnedSessionRename } from './session-create-result.js';
import { computerUseReport } from './computer-use.js';
import { messageCommandHash, admitSessionMessage, isCollaborationManagedSession, resolveMessageSessionId, type MessageAdmissionDecision } from './session-message-admissions.js';
import { isAppReviewDemoDaemon, isAppReviewDemoSession } from './config/app-review-demo.js';
import * as db from './db.js';
import { sanitizeJSONBPayload } from './jsonb-payload.js';
import { generateTitle, generateSubagentTitle } from './title.js';
import { notifyUser, daemonOfflinePush, daemonOnlinePush } from './push.js';
import { PushDeduper } from './push-deduper.js';
import { accountQuota } from './quota-policy.js';
import { quotaEnforcementMode } from './entitlements.js';
import {
  claimBoundDaemonSlot,
  getQuotaSnapshot,
  markQuotaReservationUncertain,
  QuotaReservationBindingError,
  reserveConcurrentSession,
  settleQuotaReservation,
  type QuotaReservationBinding,
  type QuotaSettlementReason,
} from './quota.js';
import { classifyDaemonEvent, normalizeSessionId } from './ingress/event-policy.js';
import type { PriorityClass } from './ingress/types.js';
import type { AckCheckpoint } from './ingress/types.js';
import { BoundedExecutor, ExecutorOverloadedError } from './ingress/bounded-executor.js';
import { AuthLeaseManager } from './ingress/auth-lease.js';
import type { AuthLeaseOptions } from './ingress/auth-lease.js';
import { negotiateUsageSync, usageCapability, type UsageSync } from './ingress/usage-sync.js';
import { InboxRepository } from './ingress/inbox-repository.js';
import { IngressController, type IngressTarget } from './ingress/controller.js';
import { createTeamEventProjector } from './team/event-projector.js';
import { EventMaterializer, publicSessionPayload } from './materialization/event-materializer.js';
import {
  isSessionDocumentArtifactEvent,
  SessionDocumentArtifactMaterializer,
  SessionDocumentProtocolError,
  type SessionDocumentObservation,
} from './session-documents/materializer.js';
import { createExtensionJournalSinkFromEnv, type ExtensionJournalSink } from './extensions/journal.js';
import type {
  MaterializationContext,
  MaterializationInput,
  MaterializedDelivery,
} from './materialization/types.js';
import type {
  AttentionInteractionCommand,
  AttentionInteractionRouteResult,
} from './attention-inbox/types.js';
import { isDecision, type DetailInteractionRouter } from './attention-inbox/interaction-routing.js'
import { lockPendingInboxInteraction } from './attention-inbox/approval-lifecycle.js';
import {
  isCreateCapableAgentType,
  isObserverAgentType,
  isObserverSessionMessageAllowed,
  OBSERVER_READ_ONLY_CODE,
} from './session-observer-policy.js';
import {
  handleSessionHistoryReadMessage,
  type SessionHistoryReadBroker,
} from './session-history-read.js';
import type { TeamEvent } from './team/types.js';
import type { TeamSubscriptionAuthorizer } from './team/subscription.js';

function daemonAgentInventory(msg: any): { agents: any[]; collaborationCapabilities: string[] } {
    const agentTypes: string[] = Array.isArray(msg.agents) ? msg.agents.filter((value: unknown) => typeof value === 'string') : [];
    const agentVersions: Record<string, string> = msg.agent_versions || {};
    const agentLatests: Record<string, string> = msg.agent_latests || {};
    const agentManageable: Record<string, boolean> = msg.agent_manageable || {};
    const agents = agentTypes.map((t: string) => ({
      type: t,
      version: agentVersions[t] || '',
      latest: agentLatests[t] || '',
      team_config: msg.team_agent_configs?.[t],
      manageable: agentManageable[t] !== false, // 缺省 true，兼容旧 daemon
    }));

    const collaborationCapabilities = Array.isArray(msg.capabilities)
      ? [...new Set(msg.capabilities.filter((capability: unknown) => capability === probeType || capability === syncCapability || capability === 'team_sync_pause_v1' || capability === 'team_collaboration_dispatch_v1' || capability === 'team_collaboration_context_v1' || capability === 'team_collaboration_reconcile_v1' || capability === 'team_collaboration_dsh_v1' || capability === 'team_codex_context_fresh_v1' || capability === 'team_codex_context_idle_v1' || capability === 'team_collaboration_config_v2' || capability === 'team_private_interactions_v2' || capability === 'team_task_delivery_v1' || capability === 'team_task_steps_v1' || capability === 'team_external_agentteams_v1' || capability === 'team_external_agentteams_steps_v1'))] as string[]
      : [];
    return { agents, collaborationCapabilities };
}

import { applyReceipt, latestJob, uuid as updateUUID } from './daemon-update/jobs.js';

const inputTransports = ['input_receipt_v2', 'targeted_interrupt_v1']
interface DaemonConnection {
  durableAck?: { checkpoint: AckCheckpoint; window: number };
  inputTransports?: string[]; supportsSessionSync?: boolean; usageSync?:UsageSync; supportsDaemonUpdate?: boolean; updateInstance?: string; updateDirty?: boolean; updateProof?: { id:string; nonce:string; phase:string }; updatePoll?: ReturnType<typeof setTimeout>; updateQuery?: boolean; supportsSessionAdoption?: boolean; supportsDocumentResolve?: boolean; supportsDirectoryBrowse?: boolean; collaborationCapabilities: string[]; ws: WebSocket; daemonId: string; hostname: string; agents: any[]; userId: number | null; os?: string; ip?: string; port?: string; arch?: string; version?: string; startedAt?: number; registrationId: string; tokenJti?: string; lastHeartbeatAt: number }
interface SessionListStatus {
  type: 'session_status'
  session_id: string
  daemon_id: string
  status: string
  last_activity_at?: string
  turn_started_at?: string
}

interface SessionListWatch {
  ids: Set<string>
  pending?: Map<string, SessionListStatus>
}

interface ClientConnection {
  inputReceiptV2?: boolean;
  // Queue dispatch borrows client routing but cannot acknowledge a user's receipt.
  queueDispatch: boolean;
  lastQuotaRevision?: number;
  listWatch?: SessionListWatch;
  ws: WebSocket;
  subscribedSessions: Set<string>;
  subscribedTeamSessions: Set<string>;
  userId: number | null;
  locale: string;
}
interface OpenCodeRuntimeTelemetry { fallbackReasons: Record<string, number>; healthOK: number; healthFailed: number }
interface DaemonMetrics { cpuPct: number; memPct: number; diskPct: number; updatedAt: number; openCodeRuntime?: OpenCodeRuntimeTelemetry }

const openCodeFallbackCategories = new Set([
  'unsupported_arguments', 'daemon_unavailable', 'runtime_unavailable',
  'session_busy', 'invalid_request', 'native_response',
]);
const INITIAL_REPLAY_PAYLOAD_WARNING_BYTES = 1_048_576;
const INITIAL_REPLAY_DURATION_WARNING_MS = 1_000;
const SESSION_DOCUMENT_UNAVAILABLE_REASONS = new Set([
  'too_large', 'invalid_encoding', 'path_outside_root', 'unsupported', 'read_failed',
]);
/** Event types forwarded to a subagent detail view when replaying an
 * independent child session (zcode model). Lifecycle noise (discovered/
 * status/meta) belongs to the child session itself, not the bucket view. */
const SUBAGENT_CHILD_REPLAY_TYPES = new Set([
  'user_text', 'agent_text', 'agent_reasoning',
  'tool_call', 'tool_result', 'agent_file', 'agent_todo', 'error',
]);

function nonNegativeCounter(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function sanitizeOpenCodeRuntimeTelemetry(value: unknown): OpenCodeRuntimeTelemetry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const fallbackReasons: Record<string, number> = {};
  if (raw.fallback_reasons && typeof raw.fallback_reasons === 'object') {
    for (const [reason, count] of Object.entries(raw.fallback_reasons as Record<string, unknown>)) {
      if (openCodeFallbackCategories.has(reason)) fallbackReasons[reason] = nonNegativeCounter(count);
    }
  }
  return {
    fallbackReasons,
    healthOK: nonNegativeCounter(raw.health_ok),
    healthFailed: nonNegativeCounter(raw.health_failed),
  };
}
interface PendingSessionOperation {
  commandHash?: string;
  requestId: string;
  reservationId: string | null;
  daemonId: string;
  userId: number | null;
  sessionId: string | null;
  origin: WebSocket;
  operation: 'create' | 'resume';
  agentType: string;
  cwd: string;
  timeout?: ReturnType<typeof setTimeout>;
}

interface DaemonSeqState {
  startedAt: number;
  persistedHigh: number;
  pending: Set<number>;
  effects: Map<number, () => Promise<void> | void>;
  draining: boolean;
  drainPromise?: Promise<void>;
  lockRetry?: ReturnType<typeof setTimeout>;
  retryAt?: {seq:number;count:number};
  inflight: Set<number>;
  baselineSet: boolean;
  accepting: boolean;
}

interface QueuedDaemonMessage {
  daemonId: string;
  msg: any;
  originWs: WebSocket;
  originStartedAt: number | undefined;
  bytes: number;
  receivedAt: Date;
}

interface DaemonRevocationGateState {
  promise: Promise<boolean>;
  queue: QueuedDaemonMessage[];
  queuedBytes: number;
  closed: boolean;
}

export interface RouterOptions {
  teamSubscriptionAuthorizer?: TeamSubscriptionAuthorizer;
  onPrivateResolution?: () => void;
  onClientConnected?: (userId: number | null, socket: WebSocket) => void;
  teamDispatchBroker?: {
    handleDaemonEvent(daemonId: string, ownerUserId: number, message: Record<string, unknown>, daemonGeneration?: number, materializedEventId?: number | null): Promise<void>;
    handleDaemonDisconnected(daemonId: string): Promise<void>;
  };
  /** Session-bound context grant broker (Phase 2); absent disables the leg. */
  memoryContextGrantBroker?: MemoryContextGrantBroker;
  /** Agent MCP grant broker; absent disables the memory_mcp_grant leg. */
  memoryMcpGrantBroker?: MemoryMcpGrantBroker;
  /** Phase 4 source-sync grant broker; absent disables the memory_codegraph_grant leg. */
  memoryCodegraphGrantBroker?: MemoryCodegraphGrantBroker;
  /** Same-account, read-only Relay transcript broker; absent is fail-closed. */
  sessionHistoryReadBroker?: SessionHistoryReadBroker;
  observeIngressClass?: (daemonId: string, priority: PriorityClass) => void;
  authLeaseOptions?: AuthLeaseOptions;
  tokenUsageFactsAuthoritative?: boolean;
  writeTokenUsageFacts?: boolean;
  recoveryObserver?: AttentionRecoveryTransitionObserver;
  /** ADR-0003 Source Journal sink; undefined resolves from RELAY_EXTENSIONS. */
  extensionJournalSink?: ExtensionJournalSink | null;
  transport?: {
    maxEventBytes?: number;
    maxChunkBytes?: number;
    replayBatchMaxEvents?: number;
    replayBatchMaxBytes?: number;
  };
  durableIngress?: {
    mode?: 'off' | 'canary' | 'on';
    canaryDaemonIds?: Iterable<string>;
    eventWindow?: number;
    controller?: IngressController;
    repository?: Pick<InboxRepository, 'persistBatch' | 'seedCheckpoint'>;
  };
  sessionDocuments?: {
    /** `shadow` validates and observes records without durable body storage. */
    mode?: 'off' | 'shadow' | 'on';
    /** Backwards-compatible test/config shorthand for on/off. */
    enabled?: boolean;
    maxDocumentBytes?: number;
    observeShadow?: (observation: SessionDocumentObservation) => void;
  };
}

export interface AttentionRecoveryTransitionObserver {
  confirmedOffline(input: {
    userId: number
    daemonId: string
    registrationGeneration: string
    daemonDisplayName: string
  }): Promise<void>
  confirmedOnline(input: {
    userId: number
    daemonId: string
    registrationGeneration: string
  }): Promise<void>
}

export interface FlagConfig {
  mode: 'off' | 'canary' | 'on';
  daemonIds: Set<string>;
}

export function parseDurableIngressFlag(
  env: Record<string, string | undefined> = process.env,
): FlagConfig {
  const rawMode = env.RELAY_DURABLE_INGRESS ?? 'off';
  if (rawMode !== 'off' && rawMode !== 'canary' && rawMode !== 'on') {
    throw new Error(`invalid RELAY_DURABLE_INGRESS: ${rawMode}`);
  }
  return {
    mode: rawMode,
    daemonIds: new Set(
      (env.RELAY_DURABLE_INGRESS_DAEMONS ?? '')
        .split(',')
        .map((daemonId) => daemonId.trim())
        .filter(Boolean),
    ),
  };
}

export function resolveDurableIngressFlag(config: FlagConfig, daemonId: string): boolean {
  if (config.mode === 'off') return false;
  if (config.mode === 'on') return true;
  if (config.mode === 'canary') return config.daemonIds.has(daemonId);
  throw new Error(`invalid RELAY_DURABLE_INGRESS: ${String(config.mode)}`);
}

function isRelayPools(value: RelayPools | pg.Pool): value is RelayPools {
  return 'control' in value && 'ingest' in value && 'query' in value && 'worker' in value;
}

export class Router {
  private readonly messageRequestLog = new MessageRequestLog();
  readonly reviewChallenges=new ReviewChallenges()
  private readonly hostChecks=new HostChecks()
  private disconnectPilot(id:string){
    this.reviewChallenges.disconnect(id)
    this.hostChecks.disconnect(id)
  }
  pilotConnection(host:string,user:number){
    const d=this.daemons.get(host)
    if(!d?.tokenJti||d.userId!==user||d.ws.readyState!==1||!d.collaborationCapabilities.includes(probeType))return null
    const leased=this.authLeases.isUsable(d.registrationId)
    if(!leased||this.daemonRevocationGates.has(d.registrationId)){
      if(process.env.POCKETCTL_PILOT_TRACE==='1')
        console.info('[pilot-connection]',JSON.stringify({at:Date.now(),result:leased?'gate':'lease_unusable'}))
      return null
    }
    return d.registrationId
  }
  deliverReview(user:number,host:string,connection:string,frame:object){
    const daemon=this.daemons.get(host)
    if(!daemon||connection!==this.pilotConnection(host,user))throw Error('unavailable')
    this.send(daemon.ws,frame)
  }
  readonly readPilotHost:HostReader=async(pool,user,p,correlation)=>{
    const daemon=this.daemons.get(p.daemon_id)
    if(!daemon?.tokenJti||daemon.userId!==user)throw Error('unavailable')
    const current=()=>this.daemons.get(p.daemon_id)===daemon&&daemon.ws.readyState===1&&
      daemon.collaborationCapabilities.includes(probeType)&&this.authLeases.isUsable(daemon.registrationId)&&
      !this.daemonRevocationGates.has(daemon.registrationId)
    return this.hostChecks.inspect(pool,user,p,{connection:daemon.registrationId,current,
      send:data=>{if(!current())throw Error('unavailable');this.send(daemon.ws,data)}},correlation)
  }
  private daemons = new Map<string, DaemonConnection>();
  private readonly fileTokens = new Map<string, DaemonConnection>();
  fileUploadsEnabled = false;

  async fileHost(token: string) {
    const d = this.fileTokens.get(token);
    if (!this.fileUploadsEnabled || !d?.userId || !d.tokenJti || !this.liveDaemonUpdater(d.daemonId,d.userId)
      || this.daemons.get(d.daemonId)!==d || await db.isTokenRevoked(this.controlPool,d.tokenJti)) return;
    const current = await this.controlPool.query("SELECT 1 FROM daemons WHERE daemon_id=$1 AND user_id=$2 AND registration_id=$3 AND status='online'",[d.daemonId,d.userId,d.registrationId]);
    if (current.rowCount && this.daemons.get(d.daemonId)===d && d.ws.readyState===1)
      return {userId:d.userId,daemonId:d.daemonId,registrationId:d.registrationId,tokenJti:d.tokenJti};
  }

  retryFile(user:number,host:string,sid:string,file:string,generation:number):boolean {
    const d=this.daemons.get(host);
    if (!d || !this.fileUploadsEnabled || !this.liveDaemonUpdater(host,user) || ![...this.fileTokens.values()].includes(d)) return false;
    this.send(d.ws,{type:'session_file_retry',session_id:sid,file_id:file,generation});
    return true;
  }
  private daemonMetrics = new Map<string, DaemonMetrics>();
  private memoryMcpGrantBroker?: MemoryMcpGrantBroker;
  private memoryContextGrantBroker?: MemoryContextGrantBroker;
  private memoryCodegraphGrantBroker?: MemoryCodegraphGrantBroker;
  private sessionHistoryReadBroker?: SessionHistoryReadBroker;
  private teamSubscriptionAuthorizer?: TeamSubscriptionAuthorizer;
  private readonly onPrivateResolution?: () => void;
  private readonly onClientConnected?: RouterOptions['onClientConnected'];
  private teamDispatchBroker?: RouterOptions['teamDispatchBroker'];
  private messageQueue?: MessageQueueService;
  startMessageQueue(): void {
    if (this.messageQueue) return;
    this.messageQueue = new MessageQueueService(
      this.controlPool,
      (id, user) => {
        const daemon = this.daemons.get(id);
        return !!daemon && daemon.ws.readyState === 1 && this.sameUser(daemon.userId, user);
      },
      async (userId, sessionId, item, daemonId) => {
        let rejection: string | undefined;
        // Reuse the ordinary owner's authorization, quota admission and routing.
        // This transport only captures synchronous pre-dispatch rejections;
        // durable daemon evidence reconciles the claimed item afterwards.
        const virtual = {
          readyState: 1,
          send: (data: string) => {
            const response = JSON.parse(data);
            if (response.type === 'user_message_nack' || response.type === 'error') {
              rejection = response.reason ?? response.error ?? 'rejected';
            }
          },
          close: () => {},
        } as unknown as WebSocket;
        this.registerClient(virtual, userId, 'queue');
        try {
          await this.routeUserMessage(virtual, {
            type: 'user_message', session_id: sessionId, daemon_id: daemonId, content: item.content,
            msg_id: item.request_id, request_id: item.request_id, queue_dispatch: true,
            ...(item.steer ? { queue_steer: true, queue_turn_id: item.expected_turn_id } : {}),
          });
        } finally { this.clients.delete(virtual); }
        return rejection;
      },
      (userId, sessionId, state) => this.broadcastToUser(userId, {
        type: 'message_queue_state', session_id: sessionId,
        version: state.version, items: state.items, blocked: state.blocked,
      }),
      id => this.daemons.get(id)?.inputTransports?.includes('input_receipt_v2') === true,
    );
    this.messageQueue.start();
  }
  private clients = new Map<WebSocket, ClientConnection>();
  private quotaRevision = 0;
  // Only in-flight immutable reads are shared. Owner and full cursor/scope are
  // part of every key; completed results are never a cross-navigation cache.
  private replayReads = new Map<string, Promise<any>>();
  private replayReplies = new WeakMap<WebSocket, Map<string, Promise<void>>>();
  private taskSnapshotReplies = new WeakMap<WebSocket, Map<string, Promise<void>>>();
  private taskSnapshotReads = new Map<string, Promise<any[]>>();

  private sessionToDaemon = new Map<string, string>();
  private invocationRequests = new Map<string, {
    client: WebSocket; daemonId: string; daemonWs: WebSocket; sessionId: string;
    requestId: string; fingerprint: string; hostQuotaKind?: 'zcode'|'codex'|'reset'|'history';
    historyScope?: string; reply?: any; timer: ReturnType<typeof setTimeout>;
  }>();
  private documentResolveLimiter = new SessionDocumentReadLimiter(20, 10);
  // Rollback stops remote acquisition only. Host-local CLI and inspection of
  // existing operations (including cancel) remain available.
  private readonly adoptionStartsEnabled = process.env.RELAY_CODEX_SESSION_ADOPTION_START !== 'off';
  private adoptionRequests = new Map<string, { client: WebSocket; userId: number; daemonId: string; daemonWs: WebSocket; sessionId: string; operationId?: string; requestId: string; timer: ReturnType<typeof setTimeout> }>();
  private computerUseRequests = new Map<string, { client: WebSocket; userId: number; daemonId: string; daemonWs: WebSocket; sessionId: string; requestId: string; timer: NodeJS.Timeout }>();
  private documentRequests = new Map<string, { client: WebSocket; daemonId: string; daemonWs: WebSocket; sessionId: string; requestId: string; timer: ReturnType<typeof setTimeout> }>();
  private directoryRequests = new Map<string, { client: WebSocket; daemonId: string; daemonWs: WebSocket; requestId: string; timer: ReturnType<typeof setTimeout> }>();
  private pendingSessionCreate = new Map<string, WebSocket>();
  private pendingSessionMeta = new Map<string, { agent_type: string; cwd: string }>();
  private pendingSessionOperations = new Map<string, PendingSessionOperation>();
  private detailInteractions?: DetailInteractionRouter;
  setDetailInteractions(router: DetailInteractionRouter) { this.detailInteractions = router }

  private pendingInteractionClients = new Map<string, { ws: WebSocket; attempt?: string; clientAttempt?: string; timer?: NodeJS.Timeout }[]>();
  private pendingOriginClient = new Map<string, WebSocket>(); // pending session_id → origin client (for session_id_changed 补发)
  private takeoverTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; newDaemonId: string; newHostname: string }>();
  // Pending offline-transition timers, keyed by daemonId. On WS close we defer
  // the offline side-effects (DB offline, push, broadcast) behind a grace window
  // so a relay restart or brief network blip doesn't flap the daemon offline.
  // A re-register for the same daemonId cancels the timer.
  private pendingOfflineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Set during graceful shutdown to suppress offline pushes (the daemons are
  // about to reconnect to the new process — not genuinely offline).
  private shuttingDown = false;
  private readonly heartbeatTimeoutMs = positiveInteger(process.env.DAEMON_HEARTBEAT_TIMEOUT_MS, 45_000);
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private teamEventQueue: Promise<void> = Promise.resolve();
  private teamSubscriptionRevalidationRunning = false;
  // Per-daemon event delivery cursor for at-least-once delivery. `persistedHigh`
  // is the highest *contiguous* seq that has been durably persisted; it is what
  // event_ack reports, so the daemon only trims its outbound buffer/spool once an
  // event is safely in the DB (ack-after-persist). `pending` holds out-of-order
  // persisted seqs above the mark; `effects` holds matching post-insert work.
  // Both drain contiguously so promise completion cannot reorder live delivery.
  // `startedAt` detects a daemon process restart (seq resets): when it changes we
  // reset the cursor. The DB row dedup is handled separately by the
  // events.event_hash unique index.
  private daemonSeq = new Map<string, DaemonSeqState>();
  private daemonRegistrationChains = new Map<string, Promise<void>>();
  private daemonRevocationGates = new Map<string, DaemonRevocationGateState>();
  private authLeases: AuthLeaseManager;
  private readonly observeIngressClass?: (daemonId: string, priority: PriorityClass) => void;
  private pool: pg.Pool;
  private controlPool: pg.Pool;
  private ingestPool: pg.Pool;
  private queryPool: pg.Pool;
  private workerPool: pg.Pool;
  private readonly durableIngress: IngressController;
  private readonly durableInbox: Pick<InboxRepository, 'persistBatch' | 'seedCheckpoint'>;
  private readonly durableIngressMode: 'off' | 'canary' | 'on';
  private readonly durableIngressCanaries: Set<string>;
  private readonly durableIngressEventWindow: number;
  private readonly maxEventBytes: number;
  private readonly maxChunkBytes: number;
  private readonly replayBatchMaxEvents: number;
  private readonly replayBatchMaxBytes: number;
  private readonly sessionDocumentsMode: 'off' | 'shadow' | 'on';
  private readonly sessionDocumentShadow?: SessionDocumentArtifactMaterializer;
  private legacyPersist = new BoundedExecutor({
    maxConcurrent: positiveInteger(process.env.RELAY_LEGACY_PERSIST_CONCURRENCY, 8),
    maxPending: nonNegativeInteger(process.env.RELAY_LEGACY_PERSIST_QUEUE_MAX, 1_024),
  });

  private interactionAttempt(msg: { type: string; interaction_attempt_id?: unknown }): string | undefined {
    if (!isDecision(msg.type) && msg.type !== 'mcp_elicitation_response') return undefined
    const id = msg.interaction_attempt_id
    return typeof id === 'string' && updateUUID.test(id) ? id : undefined
  }

  private interactionClientKey(sessionId: string, requestId: string, operation: string): string {
    return `${sessionId}\u0000${requestId}\u0000${operation}`;
  }

  private trackInteractionClient(sessionId: string, requestId: string, operation: string, ws: WebSocket, attempt?: string, clientAttempt?: string): void {
    if (!requestId) return;
    const key = this.interactionClientKey(sessionId, requestId, operation);
    const pending = this.pendingInteractionClients.get(key) ?? [];
    const timer = attempt ? setTimeout(() => {
      this.takeInteractionClient(sessionId, requestId, operation, attempt)
    }, 90_000) : undefined
    timer?.unref()
    // Only the Relay's opaque ID routes a result. A client's own ID is
    // meaningful only on the socket that supplied it, even if two IDs collide.
    pending.push({ ws, attempt, timer, clientAttempt });
    this.pendingInteractionClients.set(key, pending);
  }

  private takeInteractionClient(sessionId: string, requestId: string, operation: string, attempt?: string) {
    const key = this.interactionClientKey(sessionId, requestId, operation);
    const pending = this.pendingInteractionClients.get(key);
    if (!pending?.length) return undefined
    // Updated daemons echo the opaque attempt ID. Older daemons use FIFO.
    const index = attempt ? pending.findIndex(item => item.attempt === attempt) : 0
    if (index === -1) return undefined
    const [origin] = pending.splice(index, 1)
    if (origin.timer) clearTimeout(origin.timer)
    if (!pending.length) this.pendingInteractionClients.delete(key)
    return origin
  }

  // Grace window before a disconnected daemon is declared offline.
  private readonly offlineGraceMs = parseInt(process.env.DAEMON_OFFLINE_GRACE_MS || '30000', 10);
  private readonly offlineWriteTimeoutMs = parseInt(process.env.DAEMON_OFFLINE_WRITE_TIMEOUT_MS || '1000', 10);
  private readonly revocationCheckTimeoutMs = parseInt(process.env.DAEMON_REVOCATION_CHECK_TIMEOUT_MS || '1000', 10);
  private readonly revocationGateMaxMessages = Math.max(
    1, parseInt(process.env.DAEMON_REVOCATION_GATE_MAX_MESSAGES || '64', 10) || 64,
  );
  private readonly revocationGateMaxBytes = Math.max(
    1, parseInt(process.env.DAEMON_REVOCATION_GATE_MAX_BYTES || '1048576', 10) || 1_048_576,
  );

  // Process startup time. During the startup grace window below, daemons that
  // exist in the DB but haven't re-registered into memory yet (because this
  // process just restarted) are shown optimistically online so clients don't
  // see their host list flicker/empty during a relay restart.
  private readonly startedAt = Date.now()
  private readonly listGraceMs = parseInt(process.env.RELAY_LIST_GRACE_MS || '60000', 10)

  // Push dedup: same requestId pushed only once per TTL window. Guards the
  // ack-async / no-seq / persist-retry gaps that seq dedup can't cover for the
  // user-facing push side-effect.
  private pushDeduper = new PushDeduper();
  private readonly tokenUsageFactsAuthoritative: boolean;
  private readonly writeTokenUsageFacts: boolean;
  private readonly recoveryObserver?: AttentionRecoveryTransitionObserver;

  // Daemon ids that finalized a genuine offline (grace window elapsed). Used
  // to push "online" only on a real offline→online transition, not on every
  // WS reconnect (network flap / relay restart). In-memory, so a relay restart
  // naturally suppresses the first online push — desirable.
  private knownOffline = new Set<string>();
  private materializer: EventMaterializer;
  private readonly extensionJournalSink: ExtensionJournalSink | null;

  constructor(pools: RelayPools | pg.Pool, options: RouterOptions = {}) {
    this.tokenUsageFactsAuthoritative = options.tokenUsageFactsAuthoritative === true;
    this.writeTokenUsageFacts = options.writeTokenUsageFacts === true;
    this.recoveryObserver = options.recoveryObserver;
    const normalized = isRelayPools(pools) ? pools : {
      control: pools, ingest: pools, query: pools, worker: pools,
    };
    this.controlPool = normalized.control;
    this.memoryMcpGrantBroker = options.memoryMcpGrantBroker;
    this.memoryContextGrantBroker = options.memoryContextGrantBroker;
    this.memoryCodegraphGrantBroker = options.memoryCodegraphGrantBroker;
    this.sessionHistoryReadBroker = options.sessionHistoryReadBroker;
    this.teamSubscriptionAuthorizer = options.teamSubscriptionAuthorizer;
    this.onPrivateResolution = options.onPrivateResolution;
    this.onClientConnected = options.onClientConnected;
    this.teamDispatchBroker = options.teamDispatchBroker;
    this.ingestPool = normalized.ingest;
    this.queryPool = normalized.query;
    this.workerPool = normalized.worker;
    this.pool = normalized.query;
    this.maxEventBytes = this.positiveTransportOption(
      options.transport?.maxEventBytes, 1_048_576,
    );
    this.maxChunkBytes = this.positiveTransportOption(
      options.transport?.maxChunkBytes, 131_072,
    );
    this.replayBatchMaxEvents = this.positiveTransportOption(
      options.transport?.replayBatchMaxEvents, 50,
    );
    this.replayBatchMaxBytes = this.positiveTransportOption(
      options.transport?.replayBatchMaxBytes, 524_288,
    );
    this.sessionDocumentsMode = options.sessionDocuments?.mode
      ?? (options.sessionDocuments?.enabled === true ? 'on' : 'off');
    if (this.sessionDocumentsMode === 'shadow') {
      this.sessionDocumentShadow = new SessionDocumentArtifactMaterializer(
        {
          beginUpload: async () => ({ status: 'shadow' }),
          recordUnavailable: async (input) => {
            if (!SESSION_DOCUMENT_UNAVAILABLE_REASONS.has(input.reasonCode)) {
              throw new SessionDocumentProtocolError('document_reason is unsupported');
            }
            return { status: 'shadow' };
          },
          storeChunk: async () => ({ status: 'shadow' }),
          commitUpload: async (input) => ({ status: 'shadow', versionId: input.versionId }),
        },
        {
          maxDocumentBytes: this.positiveTransportOption(
            options.sessionDocuments?.maxDocumentBytes, 2 * 1024 * 1024,
          ),
          maxChunkBytes: this.maxChunkBytes,
        },
        options.sessionDocuments?.observeShadow,
      );
    }
    this.extensionJournalSink = options.extensionJournalSink !== undefined
      ? options.extensionJournalSink
      : createExtensionJournalSinkFromEnv();
    this.materializer = new EventMaterializer({
      pool: this.ingestPool,
      historyReaderFallback: this.pool,
      effectPool: this.pool,
      writeTokenUsageFacts: this.writeTokenUsageFacts,
      teamEventProjector: this.teamDispatchBroker ? createTeamEventProjector(this.teamDispatchBroker) : undefined,
      extensionJournalSink: this.extensionJournalSink,
      hooks: {
        bindSession: (sessionId, daemonId) => this.sessionToDaemon.set(sessionId, daemonId),
        renameSession: (oldSessionId, sessionId, daemonId) => {
          this.sessionToDaemon.set(sessionId, daemonId);
          this.sessionToDaemon.delete(oldSessionId);
          for (const [, client] of this.clients) {
            if (client.subscribedSessions.delete(oldSessionId)) client.subscribedSessions.add(sessionId);
          }
          const origin = this.pendingOriginClient.get(oldSessionId);
          if (origin) {
            this.pendingOriginClient.set(sessionId, origin);
            this.pendingOriginClient.delete(oldSessionId);
          }
        },
        prepareSessionCreated: (sessionId, daemonId, requestId) => {
          const pending = this.findPendingSessionOperation(daemonId, requestId ?? undefined);
          const origin = pending?.origin ?? (!requestId ? this.pendingSessionCreate.get(daemonId) : undefined);
          if (!origin) return;
          this.clients.get(origin)?.subscribedSessions.add(sessionId);
          this.pendingOriginClient.set(sessionId, origin);
        },
        releasePendingOperation: async (identity) => {
          const pending = this.findPendingSessionOperation(
            identity.daemonId, identity.requestId, identity.userId,
          );
          if (!pending || pending.operation !== identity.operation
            || pending.reservationId !== identity.reservationId
            || (pending.operation === 'resume' && pending.sessionId !== identity.sessionId)) return;
          if (pending.timeout) clearTimeout(pending.timeout);
          await this.broadcastQuotaStatus(identity.userId);
          this.pendingSessionOperations.delete(this.pendingOperationKey(
            pending.userId, pending.daemonId, pending.requestId,
          ));
        },
        clearPendingSession: (daemonId) => {
          this.pendingSessionMeta.delete(daemonId);
          this.pendingSessionCreate.delete(daemonId);
        },
        broadcastQuota: (userId) => this.broadcastQuotaStatus(userId),
        shouldPush: (requestId) => this.pushDeduper.shouldPush(requestId),
        forgetPush: (requestId) => this.pushDeduper.forget(requestId),
        clearInteractionOrigin: (sessionId, requestId, operation) => {
          this.takeInteractionClient(sessionId, requestId, operation);
        },
      },
    });
    this.observeIngressClass = options.observeIngressClass;
    this.authLeases = new AuthLeaseManager(options.authLeaseOptions);
    const flag = options.durableIngress?.mode === undefined
      ? parseDurableIngressFlag()
      : {
        mode: options.durableIngress.mode,
        daemonIds: new Set(options.durableIngress.canaryDaemonIds ?? []),
      };
    this.durableIngressMode = flag.mode;
    this.durableIngressCanaries = flag.daemonIds;
    this.durableIngressEventWindow = options.durableIngress?.eventWindow ?? 128;
    this.durableInbox = options.durableIngress?.repository ?? new InboxRepository(this.ingestPool);
    this.durableIngress = options.durableIngress?.controller ?? new IngressController({
      chunkFlushDelayMs: Number(process.env.RELAY_LIVE_CHUNK_FLUSH_MS),
      repository: this.durableInbox,
      onAckDelay: slowAckReporter(this.ingestPool,purgeAckDelayMs(process.env.SESSION_LIFECYCLE_PURGE_ACK_DELAY_MS)),
      sendAck: (_, checkpoint, window, target) => this.sendDurableAck(target, checkpoint, window),
      sendFlowControl: (target, state) => this.sendDurableFlowControl(target, state),
      disconnectRetryable: (target, reason, retryAfterMs) => this.disconnectDurableIngress(target, reason, retryAfterMs),
    });
    this.pushDeduper.startSweeping();
    this.heartbeatTimer = setInterval(() => {
      if (!this.teamSubscriptionRevalidationRunning && this.teamSubscriptionAuthorizer) {
        this.teamSubscriptionRevalidationRunning = true;
        void this.revalidateTeamSubscriptions()
          .catch(error => console.error('[team] subscription revalidation failed', { error }))
          .finally(() => { this.teamSubscriptionRevalidationRunning = false; });
      }
      const now = Date.now();
      for (const [daemonId, daemon] of this.daemons) {
        if (now - daemon.lastHeartbeatAt < this.heartbeatTimeoutMs) continue;
        console.info('[daemon] heartbeat expired', { daemonId, lastHeartbeatAt: daemon.lastHeartbeatAt });
        // Fence/remove this registration synchronously before terminating its socket.
        // A late close or reconnect must never evict a newer registration.
        this.unregisterDaemon(daemonId, daemon.ws);
        const timer = this.pendingOfflineTimers.get(daemonId);
        if (timer) clearTimeout(timer);
        this.pendingOfflineTimers.delete(daemonId);
        void this.finalizeDaemonOffline(daemonId, daemon).catch(console.error);
        daemon.ws.terminate();
      }
    }, 5_000);
    this.heartbeatTimer.unref?.();
  }

  private positiveTransportOption(value: number | undefined, fallback: number): number {
    return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback;
  }

  private ownerLocale(sessionId: string): string | undefined {
    for (const [, client] of this.clients) {
      if (client.subscribedSessions.has(sessionId) && client.userId) return client.locale;
    }
    return undefined;
  }

  private async generateSessionTitleDelivery(
    input: MaterializationInput,
  ): Promise<Record<string, unknown> | null> {
    const sessionId = input.sessionId ?? '';
    const userMessage = typeof input.payload.user_message === 'string' ? input.payload.user_message : '';
    const assistantMessage = typeof input.payload.assistant_message === 'string' ? input.payload.assistant_message : '';
    if (!userMessage || !assistantMessage || !await db.hasDefaultTitle(this.pool, sessionId)) {
      console.info('[title] skipped', { reason: !userMessage || !assistantMessage ? 'missing_content' : 'title_already_present' });
      return null;
    }
    const title = await generateTitle(userMessage, assistantMessage, this.ownerLocale(sessionId));
    if (!title) { console.warn('[title] generation failed'); return null; }
    if (!await db.updateTitleIfDefault(this.pool, sessionId, title)) { console.info('[title] update superseded'); return null; }
    console.info('[title] generated and saved');
    return { type: 'session_title_update', session_id: sessionId, title };
  }

  private async generateSubagentTitleDelivery(
    input: MaterializationInput,
  ): Promise<Record<string, unknown> | null> {
    const sessionId = input.sessionId ?? '';
    const agentId = typeof input.payload.agent_id === 'string' ? input.payload.agent_id : '';
    const userMessage = typeof input.payload.user_message === 'string' ? input.payload.user_message : '';
    const agentType = typeof input.payload.subagent_type === 'string' ? input.payload.subagent_type : '';
    if (!agentId || !userMessage || !await db.hasDefaultSubagentTitle(this.pool, sessionId, agentId)) return null;
    const title = await generateSubagentTitle(userMessage, agentType, this.ownerLocale(sessionId));
    if (!title || !await db.updateSubagentTitleIfDefault(this.pool, sessionId, agentId, title)) return null;
    return {
      type: 'subagent_title_update',
      session_id: sessionId,
      agent_id: agentId,
      parent_session_id: sessionId,
      title,
    };
  }

  private logBestEffortFailure(scope: string, error: unknown): void {
    const errorName = error instanceof Error ? error.name : typeof error;
    console.error(`[router] ${scope} failed`, { errorName });
  }

  /**
   * Title-related ephemeral events never reach the durable materializer, so
   * they authorize here: a missing or foreign session has no title read, no
   * generation call, no delivery, and no title-row mutation.
   */
  private async authorizeEphemeralTitleSession(
    daemonId: string, sessionId: string,
    message: 'generate_title_request' | 'generate_subagent_title_request' | 'session_title_update' | 'codex_rate_limits_changed',
  ): Promise<boolean> {
    const daemon = this.daemons.get(daemonId);
    try {
      await db.assertDaemonSessionAccess(this.pool, {
        sessionId,
        daemonId,
        userId: daemon?.userId ?? null,
        policy: 'must_exist',
      });
      return true;
    } catch (error) {
      if (error instanceof db.SessionOwnershipViolationError
        || error instanceof db.UnknownDaemonSessionError) {
        ephemeralSessionRejections.inc({ message, reason: error.name });
        console.error('[router] ephemeral title event rejected', {
          daemonId, message,
          availability: error instanceof db.UnknownDaemonSessionError ? error.availability : 'foreign',
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return false;
      }
      throw error;
    }
  }

  private runEphemeralTitleEffect(
    daemonId: string,
    msg: Record<string, unknown>,
    audience: 'user' | 'session',
    effect: (input: MaterializationInput) => Promise<Record<string, unknown> | null>,
  ): void {
    const sessionId = normalizeSessionId(msg.session_id);
    const input: MaterializationInput = {
      inboxId: 0,
      userId: this.daemons.get(daemonId)?.userId ?? null,
      daemonId,
      sessionId,
      eventType: String(msg.type ?? ''),
      payload: msg,
    };
    void effect(input)
      .then((payload) => {
        if (!payload) return;
        this.deliverMaterializedEvent({
          eventId: null,
          userId: input.userId,
          audience,
          sessionId,
          requestId: typeof msg.request_id === 'string' ? msg.request_id : null,
          ordinal: 0,
          deliveryKey: `ephemeral:${daemonId}:${String(msg.seq ?? '')}:${input.eventType}`,
          type: String(payload.type ?? input.eventType),
          payload,
        });
      })
      .catch((error) => this.logBestEffortFailure(input.eventType, error));
  }

  private applyRuntimeMutation(delivery: MaterializedDelivery): void {
    const sessionId = delivery.sessionId ?? '';
    const daemonId = delivery.daemonId ?? '';
    if (sessionId && daemonId && [
      'session_created',
      'session_discovered',
      'session_model_changed',
      'session_status',
      'subagent_discovered',
    ].includes(delivery.type)) {
      this.sessionToDaemon.set(sessionId, daemonId);
    }
    if (delivery.type === 'session_id_changed' && sessionId && daemonId) {
      const oldSessionId = typeof delivery.payload.old_session_id === 'string'
        ? delivery.payload.old_session_id
        : '';
      this.sessionToDaemon.set(sessionId, daemonId);
      if (oldSessionId) {
        this.sessionToDaemon.delete(oldSessionId);
        for (const [, client] of this.clients) {
          if (client.subscribedSessions.delete(oldSessionId)) client.subscribedSessions.add(sessionId);
        }
        const origin = this.pendingOriginClient.get(oldSessionId);
        if (origin) {
          this.pendingOriginClient.set(sessionId, origin);
          this.pendingOriginClient.delete(oldSessionId);
        }
      }
    }
    if (delivery.type === 'session_created' && sessionId) {
      const pending = this.findPendingSessionOperation(daemonId, delivery.requestId ?? undefined, delivery.userId);
      const origin = pending?.origin ?? (!delivery.requestId ? this.pendingSessionCreate.get(daemonId) : undefined);
      if (origin) {
        this.clients.get(origin)?.subscribedSessions.add(sessionId);
        this.pendingOriginClient.set(sessionId, origin);
      }
      if (pending?.timeout) clearTimeout(pending.timeout);
      if (pending) this.pendingSessionOperations.delete(this.pendingOperationKey(
        pending.userId, pending.daemonId, pending.requestId,
      ));
      this.pendingSessionMeta.delete(daemonId);
      this.pendingSessionCreate.delete(daemonId);
    }
    if (delivery.type === 'session_create_failed') {
      const pending = this.findPendingSessionOperation(
        daemonId, delivery.requestId ?? undefined, delivery.userId,
      );
      if (pending?.operation === 'create') {
        if (pending.timeout) clearTimeout(pending.timeout);
        this.pendingSessionOperations.delete(this.pendingOperationKey(
          pending.userId, pending.daemonId, pending.requestId,
        ));
        this.pendingSessionCreate.delete(daemonId);
        this.pendingSessionMeta.delete(daemonId);
      }
    }
    if (delivery.type === 'approval_resolved' || delivery.type === 'question_resolved') {
      const operations = delivery.type === 'approval_resolved' ? ['approval_response'] : ['question_response','question_reject']
      for (const operation of operations) {
        while (this.takeInteractionClient(sessionId, delivery.requestId ?? '', operation)) { /* discard all stale attempts */ }
      }
    }
    if (delivery.payload.reason !== 'resolved_elsewhere') {
      if (delivery.type === 'mcp_elicitation_resolved') {
        this.takeInteractionClient(sessionId, delivery.requestId ?? '', 'mcp_elicitation_response',
          typeof delivery.payload.interaction_attempt_id === 'string' ? delivery.payload.interaction_attempt_id : undefined)
      }
    }
  }

  async prepareDurableDeliveries(deliveries: readonly MaterializedDelivery[]): Promise<void> {
    // The worker has already settled each business effect. Only the display
    // snapshot is shared, and only within this claim. Failure still rolls back.
    const owners = new Set<number>();
    for (const delivery of deliveries) {
      if (delivery.inboxId && delivery.userId !== null
        && ['session_created', 'session_create_failed', 'session_discovered', 'session_status', 'user_message_receipt'].includes(delivery.type)) {
        owners.add(delivery.userId);
      }
    }
    for (const owner of owners) await this.broadcastQuotaStatus(owner);
  }

  async deliverDurableMaterializedEvent(delivery: MaterializedDelivery): Promise<boolean> {
    await this.prepareDurableDeliveries([delivery]);
    return this.deliverMaterializedEvent(delivery)
  }

  deliverMaterializedEvent(delivery: MaterializedDelivery): boolean {
    if (delivery.sessionId) this.messageQueue?.notifyEvent(delivery.sessionId, delivery.type)
    this.applyRuntimeMutation(delivery);
    if (delivery.type === 'approval_resolved' || delivery.type === 'question_resolved') {
      this.onPrivateResolution?.();
    }
    if (delivery.audience === 'interaction-origin') {
      const operation = String(delivery.payload.operation ?? '');
      const attempt = typeof delivery.payload.interaction_attempt_id === 'string'
        ? delivery.payload.interaction_attempt_id : undefined
      // Without an echoed attempt, FIFO would assign a late rejection to a
      // different decision. Leave the request pending authoritative replay.
      if (isDecision(operation) && this.detailInteractions && !attempt) return true
      const pending = this.takeInteractionClient(
        delivery.sessionId ?? '', delivery.requestId ?? '', operation, attempt,
      );
      const origin = pending?.ws
      const target = origin && this.clients.get(origin);
      if (origin?.readyState === 1 && target && !target.queueDispatch && this.sameUser(target.userId, delivery.userId)) {
        this.send(origin, pending?.clientAttempt
          ? { ...delivery.payload, interaction_attempt_id: pending.clientAttempt }
          : delivery.payload);
        return true;
      }
      // A private attempt result must not resolve another device's pending
      // card. The durable resolution is replayed separately to the session.
      if (operation === 'mcp_elicitation_response' || (isDecision(operation) && attempt)) return true;
      // The origin map is intentionally process-local. After a Relay restart,
      // recover to exactly one connected client belonging to the durable owner;
      // never acknowledge the outbox row merely because the original socket is
      // absent, and never cross the existing sameUser isolation boundary.
      for (const [clientWs, client] of this.clients) {
        if (client.queueDispatch || clientWs.readyState !== 1 || !this.sameUser(client.userId, delivery.userId)) continue;
        this.send(clientWs, delivery.payload);
        return true;
      }
      return false;
    }
    const raw = delivery.payload;
    // Browsing the personal list subscribes only to status metadata for the
    // authenticated rows it contains. It never subscribes to session content.
    const listStatus: SessionListStatus | undefined = delivery.type === 'session_status'
      && delivery.sessionId && typeof raw.status === 'string' && raw.resync !== true
      ? { type: 'session_status', session_id: delivery.sessionId, daemon_id: delivery.daemonId ?? '',
          status: raw.status,
          ...(typeof raw.last_activity_at === 'string' ? { last_activity_at: raw.last_activity_at } : {}),
          ...(typeof raw.turn_started_at === 'string' ? { turn_started_at: raw.turn_started_at } : {}) }
      : undefined;
    for (const [clientWs, client] of this.clients) {
      if (clientWs.readyState !== 1) continue;
      const watch = client.listWatch;
      if (watch && listStatus && delivery.userId !== null && client.userId === delivery.userId) {
        watch.pending?.set(listStatus.session_id, listStatus);
        if (delivery.audience === 'session' && !client.subscribedSessions.has(listStatus.session_id)
          && watch.ids.has(listStatus.session_id)) this.send(clientWs, listStatus);
      }
      const selected = delivery.audience === 'user'
        ? this.sameUser(client.userId, delivery.userId)
        : delivery.userId != null && client.userId === delivery.userId
          && client.subscribedSessions.has(delivery.sessionId ?? '');
      if (!selected) continue;
      if (delivery.type === 'session_created' && delivery.sessionId) {
        client.subscribedSessions.add(delivery.sessionId);
      }
      this.send(clientWs, delivery.payload);
    }
    // Session/user broadcasts are snapshots: an empty current audience is an
    // explicit terminal condition and reconnect replay remains DB-driven.
    return true;
  }

  private pendingOperationKey(userId: number | null, daemonId: string, requestId: string): string {
    return JSON.stringify([userId, daemonId, requestId]);
  }

  private findPendingSessionOperation(
    daemonId: string,
    requestId?: string,
    userId?: number | null,
  ): PendingSessionOperation | undefined {
    if (!requestId) return undefined;
    const expectedUserId = userId !== undefined ? userId : this.daemons.get(daemonId)?.userId;
    if (expectedUserId === undefined) return undefined;
    const exact = this.pendingSessionOperations.get(this.pendingOperationKey(expectedUserId, daemonId, requestId));
    if (exact?.daemonId !== daemonId) return undefined;
    if (userId !== undefined && exact.userId !== userId) return undefined;
    return exact;
  }

  private materializationContext(
    daemonId: string,
    payload: Record<string, unknown>,
  ): MaterializationContext {
    const requestId = typeof payload.request_id === 'string' ? payload.request_id : undefined;
    const userId = this.daemons.get(daemonId)?.userId ?? null;
    const pending = this.findPendingSessionOperation(daemonId, requestId, userId);
    const meta = this.pendingSessionMeta.get(daemonId);
    return {
      agentType: pending?.agentType ?? meta?.agent_type ?? '',
      cwd: pending?.cwd ?? meta?.cwd ?? '',
      requestId: pending?.requestId ?? requestId,
      reservationId: pending?.reservationId ?? null,
      quotaOperation: pending?.operation,
      hostname: this.daemons.get(daemonId)?.hostname ?? 'unknown',
    };
  }

  /**
   * M-4: closing a pending operation needs an explicit accounting outcome.
   * 'settled' frees the reservation for a confirmed reason (daemon-acknowledged
   * failure or a materialized success). 'uncertain' keeps the reservation
   * counted — a timed-out or vanished daemon gets no free slot it may still
   * be using; only audited reconciliation can settle it later.
   */
  private async settlePendingSessionOperation(
    pending: PendingSessionOperation | undefined,
    outcome: { kind: 'settled'; reason: QuotaSettlementReason } | { kind: 'uncertain'; reason: string },
  ): Promise<void> {
    if (!pending) return;
    if (pending.reservationId) {
      if (pending.userId === null) return;
      const binding: QuotaReservationBinding = {
        reservationId: pending.reservationId,
        userId: pending.userId,
        daemonId: pending.daemonId,
        requestId: pending.requestId,
        operation: pending.operation,
        sessionId: pending.sessionId,
      };
      let matched: boolean;
      if (outcome.kind === 'settled') {
        matched = (await settleQuotaReservation(this.pool, binding, outcome.reason)).matched;
      } else {
        matched = (await markQuotaReservationUncertain(this.pool, binding, outcome.reason)).matched;
      }
      if (!matched) return;
      if (pending.timeout) clearTimeout(pending.timeout);
      await this.broadcastQuotaStatus(pending.userId);
    } else if (pending.timeout) {
      clearTimeout(pending.timeout);
    }
    this.pendingSessionOperations.delete(this.pendingOperationKey(
      pending.userId, pending.daemonId, pending.requestId,
    ));
  }

  private trackPendingSessionOperation(pending: PendingSessionOperation, expiresAt: number | null): void {
    if (expiresAt) {
      const timeout = setTimeout(() => {
        const current = this.pendingSessionOperations.get(this.pendingOperationKey(
          pending.userId, pending.daemonId, pending.requestId,
        ));
        if (current !== pending) return;
        if (pending.origin.readyState === 1) {
          if (pending.operation === 'create') {
            this.send(pending.origin, { type: 'session_create_pending', request_id: pending.requestId, daemon_id: pending.daemonId, reason: 'request_in_progress', retryable: true });
          } else {
            this.send(pending.origin, { type: 'user_message_nack', request_id: pending.requestId, reason: 'timeout' });
          }
        }
        void this.settlePendingSessionOperation(pending, { kind: 'uncertain', reason: 'grant_timeout' })
          .catch((e) => console.error('mark quota reservation uncertain:', e));
      }, Math.min(2_147_483_647, Math.max(1, expiresAt - Date.now())));
      timeout.unref?.();
      pending.timeout = timeout;
    }
    this.pendingSessionOperations.set(this.pendingOperationKey(
      pending.userId, pending.daemonId, pending.requestId,
    ), pending);
  }

  async refreshQuotaPolicy(): Promise<void> {
    const users = new Set<number>()
    for(const client of this.clients.values()) if(client.userId) users.add(client.userId)
    for(const daemon of this.daemons.values()) if(daemon.userId && !daemon.supportsSessionSync)users.add(daemon.userId)
    for(const userId of users){
      const legacy=[...this.daemons.values()].filter(d=>d.userId===userId && !d.supportsSessionSync)
      if(legacy.length && (await accountQuota(this.controlPool,userId)).enforced.maxConcurrentSessions!==null){
        for(const d of legacy) d.ws.close(4009,'upgrade_required')
      }
      await this.broadcastQuotaStatus(userId)
    }
  }

  async broadcastQuotaStatus(userId: number, only?: WebSocket): Promise<void> {
    const recipients: ClientConnection[] = [];
    for (const client of this.clients.values()) {
      if (client.userId === userId && !client.queueDispatch && client.ws.readyState === 1
        && (!only || only === client.ws)) recipients.push(client);
    }
    if (!recipients.length) return;
    const revision = ++this.quotaRevision;
    const {plan, version, revision:policyRevision, limits, enforced} = await accountQuota(this.pool,userId);
    const quota = await getQuotaSnapshot(this.pool,userId,limits);
    for (const client of recipients) {
      // A slow initial snapshot must not overwrite a newer live update or
      // follow a socket that has changed identity while the reads were in flight.
      if (this.clients.get(client.ws) !== client || (client.lastQuotaRevision ?? 0) > revision) continue;
      client.lastQuotaRevision = revision;
      this.send(client.ws, { type: 'quota_status', plan, policy_version:version, policy_revision:policyRevision, max_agents_per_team:enforced.maxAgentsPerTeam, ...quota });
    }
  }

  /** Mark the relay as shutting down so offline pushes are suppressed. */
  beginShutdown(): void { this.shuttingDown = true; }

  async stopDurableIngress(options: { flushDeadlineMs: number }): Promise<void> {
    await this.durableIngress.stop(options);
  }

  private durableIngressEnabledFor(daemonId: string): boolean {
    return resolveDurableIngressFlag({
      mode: this.durableIngressMode,
      daemonIds: this.durableIngressCanaries,
    }, daemonId);
  }

  private sendDurableAck(target: IngressTarget, checkpoint: AckCheckpoint, window: number): void {
    const daemon = this.activeDurableTarget(target);
    if (!daemon?.durableAck || daemon.ws.readyState !== 1 ||
        checkpoint.daemonId !== target.daemonId || checkpoint.daemonGeneration !== target.daemonGeneration ||
        checkpoint.ackSeq < daemon.durableAck.checkpoint.ackSeq) return;
    daemon.durableAck = { checkpoint, window };
    this.send(daemon.ws, {
      type: 'event_ack', up_to_seq: checkpoint.ackSeq,
      event_window: Math.min(window, this.durableIngressEventWindow),
      daemon_generation: checkpoint.daemonGeneration,
    });
  }

  private sendDurableFlowControl(target: IngressTarget, state: import('./ingress/types.js').FlowControlState): void {
    const daemon = this.activeDurableTarget(target);
    if (!daemon || daemon.ws.readyState !== 1) return;
    this.send(daemon.ws, {
      type: 'flow_control', window: state.window,
      retry_after_ms: state.retryAfterMs, reason: state.reason,
      ...(state.blockedSeq === undefined ? {} : { blocked_seq: state.blockedSeq }),
      daemon_generation: target.daemonGeneration,
    });
  }

  private disconnectDurableIngress(target: IngressTarget, reason: string, retryAfterMs: number): void {
    const daemon = this.activeDurableTarget(target);
    if (!daemon || daemon.ws.readyState !== 1) return;
    this.send(daemon.ws, {
      type: 'disconnect', reason, retryable: true, retry_after_ms: retryAfterMs,
      daemon_generation: target.daemonGeneration,
    });
    daemon.ws.close(1013, reason);
  }

  private activeDurableTarget(target: IngressTarget): DaemonConnection | undefined {
    const daemon = this.daemons.get(target.daemonId);
    if (!daemon
      || daemon.registrationId !== target.registrationId
      || daemon.startedAt !== target.daemonGeneration) return undefined;
    return daemon;
  }

  /** Release background resources (push dedup sweeper). Call on shutdown. */
  stop(): void {
    for (const daemon of this.daemons.values()) clearTimeout(daemon.updatePoll);
    this.pushDeduper.stop();
    this.messageQueue?.stop();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const timer of this.pendingOfflineTimers.values()) clearTimeout(timer);
    this.pendingOfflineTimers.clear();
  }

  /**
   * Push only to Pro/whitelisted users. Reads plan and skips free users.
   * Used for Pro-gated pushes (daemon online, high-risk warning, reports).
   * Regular approval/session-status pushes bypass this (free users get those).
   */
  private async maybePushToPro(userId: number, payload: import('./push.js').PushPayload): Promise<void> {
    const { plan, whitelist } = await db.getUserPlanAndWhitelist(this.pool, userId);
    if (!whitelist && plan === 'free') return;
    await notifyUser(this.pool, userId, payload);
  }

  /** Notify all connected daemons AND clients that the relay is restarting
   *  (expected disconnect). Daemons use it as a fast-reconnect trigger; clients
   *  currently ignore the unknown message type (silently dropped) — this is
   *  forward-compatible plumbing for a future client-side fast path. */
  broadcastRelayRestarting(): void {
    for (const [, daemon] of this.daemons) {
      if (daemon.ws.readyState === 1) this.send(daemon.ws, { type: 'relay_restarting' });
    }
    for (const [clientWs] of this.clients) {
      if (clientWs.readyState === 1) this.send(clientWs, { type: 'relay_restarting' });
    }
  }

  /**
   * Force-terminate every daemon and client WebSocket immediately — no close
   * frame, no 30s closeTimeout wait. Used during graceful shutdown so the old
   * process exits in <1s instead of blocking on ws.close() drain when a peer
   * doesn't promptly ack the close (half-open socket, nginx not relaying the
   * close frame, etc.). ws.terminate() destroys the underlying socket at once.
   */
  terminateAllConnections(): void {
    for (const [, daemon] of this.daemons) {
      const ws = daemon.ws as any
      if (typeof ws.terminate === 'function') ws.terminate()
    }
    for (const [clientWs] of this.clients) {
      const ws = clientWs as any
      if (typeof ws.terminate === 'function') ws.terminate()
    }
  }

  /** Close and unregister every live socket belonging to one deleted user. */
  terminateUserConnections(userId: number, code = 4001, reason = 'account deleted'): void {
    for (const [clientWs, client] of [...this.clients]) {
      if (!this.sameUser(client.userId, userId)) continue;
      this.clients.delete(clientWs);
      if (clientWs.readyState === 1) clientWs.close(code, reason);
    }
    for (const [daemonId, daemon] of [...this.daemons]) {
      if (!this.sameUser(daemon.userId, userId)) continue;
      this.disconnectPilot(daemon.registrationId)
      this.daemons.delete(daemonId);
      this.daemonMetrics.delete(daemonId);
      this.knownOffline.delete(daemonId);
      const offlineTimer = this.pendingOfflineTimers.get(daemonId);
      if (offlineTimer) clearTimeout(offlineTimer);
      this.pendingOfflineTimers.delete(daemonId);
      if (daemon.ws.readyState === 1) daemon.ws.close(code, reason);
    }
  }

  /** Refresh metadata on the current socket without resetting registration,
   * authentication leases, event cursors, or active Team dispatches. */
  refreshDaemonAgents(ws: WebSocket, msg: any, userId: number | null): Promise<boolean> {
    return this.withDaemonRegistrationLock(msg.daemon_id, async () => {
      const daemon = this.daemons.get(msg.daemon_id);
      if (!daemon || daemon.ws !== ws || ws.readyState !== 1 || !userId || daemon.userId !== userId
        || (daemon.startedAt || 0) !== (msg.started_at || 0)) return false;
      if (daemon.tokenJti && !this.authLeases.isUsable(daemon.registrationId)) {
        this.failClosedExpiredAuthLease(daemon.daemonId, daemon);
        return false;
      }
      try {
        if (daemon.tokenJti && await db.isTokenRevoked(this.controlPool, daemon.tokenJti)) {
          this.rejectDaemonConnection(daemon.daemonId, 'token_revoked');
          return false;
        }
        const { agents, collaborationCapabilities } = daemonAgentInventory(msg);
        const updated = await this.controlPool.query(
          `UPDATE daemons SET agents = $1::jsonb, collaboration_capabilities = $2::jsonb
           WHERE daemon_id = $3 AND user_id = $4 AND registration_id = $5 AND status = 'online'`,
          [JSON.stringify(agents), JSON.stringify(collaborationCapabilities), daemon.daemonId, userId, daemon.registrationId],
        );
        if (updated.rowCount !== 1 || this.daemons.get(daemon.daemonId) !== daemon || ws.readyState !== 1) return false;
        daemon.agents = agents;
        daemon.collaborationCapabilities = collaborationCapabilities;
        const alias = await db.getDaemonAlias(this.controlPool, daemon.daemonId);
        if (this.daemons.get(daemon.daemonId) !== daemon || ws.readyState !== 1) return false;
        this.broadcastToUser(userId, { type: 'daemon_status', daemon_id: daemon.daemonId, status: 'online',
          hostname: daemon.hostname, agents, alias, os: daemon.os, ip: daemon.ip });
        return true;
      } catch (error) {
        // Reconnect resends the latest snapshot if persistence/broadcast fails.
        if (this.daemons.get(daemon.daemonId) === daemon) this.sendRetryableDisconnect(daemon.daemonId, 'agent_inventory_unavailable', 1000);
        console.error('refresh daemon inventory:', error);
        return false;
      }
    });
  }

  registerDaemon(ws: WebSocket, msg: any, userId: number | null, tokenJti?: string, machineId?: string): Promise<boolean> {
    const daemonId = msg.daemon_id;
    return this.withDaemonRegistrationLock(daemonId, () =>
      this.registerDaemonLocked(ws, msg, userId, tokenJti, machineId));
  }

  private withDaemonRegistrationLock<T>(daemonId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.daemonRegistrationChains.get(daemonId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.daemonRegistrationChains.set(daemonId, tail);
    void tail.finally(() => {
      if (this.daemonRegistrationChains.get(daemonId) === tail) this.daemonRegistrationChains.delete(daemonId);
    });
    return result;
  }

  private async registerDaemonLocked(ws: WebSocket, msg: any, userId: number | null, tokenJti?: string, machineId?: string): Promise<boolean> {
    const daemonId = msg.daemon_id;
    const hostname = msg.hostname || 'unknown';
    const previousDaemon = this.daemons.get(daemonId);

    // H-3: daemons must register with a real authenticated user. The legacy
    // null-user (global API key) identity is gone; no owner recovery from
    // persisted daemon rows, no activation, no socket replacement.
    if (!userId) {
      this.send(ws, { type: 'register_rejected', reason: 'auth_required', retryable: false, message: 'daemon registration requires user authentication' });
      ws.close(4001, 'authentication required');
      return false;
    }

    // Authentication may have completed before this socket waited behind a
    // force-kick in the per-daemon chain. Recheck the same JTI inside the lock,
    // before quota admission or any activation mutation.
    if (tokenJti) {
      try {
        if (await db.isTokenRevoked(this.controlPool, tokenJti)) {
          this.send(ws, { type: 'register_rejected', reason: 'token_revoked', retryable: false });
          ws.close(4001, 'token revoked');
          return false;
        }
      } catch (e) {
        console.error('registration token recheck:', e);
        this.send(ws, { type: 'disconnect', reason: 'token_check_unavailable', retryable: true });
        ws.close(1011, 'token check unavailable');
        return false;
      }
    }

    // Cancel any pending offline transition — the daemon reconnected within the
    // grace window, so it must not be flapped offline (no push, no broadcast).
    const pendingOffline = this.pendingOfflineTimers.get(daemonId);
    if (pendingOffline) { clearTimeout(pendingOffline); this.pendingOfflineTimers.delete(daemonId); }
    const { agents, collaborationCapabilities } = daemonAgentInventory(msg);

    const daemonOS = msg.os || 'unknown';
    const daemonIP = msg.ip || 'unknown';
    const daemonPort = msg.port || '';
    const daemonArch = msg.arch || '';
    const daemonVersion = msg.version || '';
    const daemonStartedAt = msg.started_at || 0;

    const registrationId = randomUUID();

    // Count every persisted binding, including offline hosts. Claiming the row
    // and checking the limit share a user-scoped transaction, closing the race
    // where two machines try to take the final slot simultaneously.
    if (userId) {
      try {
        const { plan, limits:entitlements } = await accountQuota(this.controlPool, userId);
        const enforcement = quotaEnforcementMode();
        // A legacy watcher uploads content before an account can decline it.
        // Require preflight only for accounts with a finite sync limit.
        const needsSyncUpgrade = entitlements.maxConcurrentSessions !== null &&
          !(Array.isArray(msg.capabilities) && msg.capabilities.includes(syncCapability));
        if (enforcement === 'enforce' && (msg.supports_quota_grant !== true || needsSyncUpgrade)) {
          this.send(ws, {
            type: 'register_rejected', reason: 'upgrade_required', retryable: false,
            message: '当前 daemon 版本不支持会话额度协议，请升级 pocketctl 后重试',
          });
          ws.close(4009, 'upgrade_required');
          return false;
        }
        const decision = await claimBoundDaemonSlot(this.controlPool, {
          userId, daemonId, machineId, hostname, agents,
          arch: daemonArch, version: daemonVersion, startedAt: daemonStartedAt,
          publishedLimits:true, limit: enforcement === 'enforce' ? entitlements.maxBoundDaemons : null,
        });
        if (!decision.allowed) {
          this.send(ws, {
            type: 'register_rejected',
            reason: decision.reason,
            resource: 'bound_hosts',
            plan,
            used: decision.used,
            limit: decision.limit,
            retryable: false,
            message: decision.reason === 'host_quota_exceeded'
              ? `当前套餐最多连接 ${decision.limit} 台主机`
              : decision.reason === 'machine_already_online'
                ? '该设备已有在线 daemon，请先停止另一实例后重试'
                : '该主机已绑定其他账号',
          });
          ws.close(4008, decision.reason);
          return false;
        }
        if (enforcement === 'observe' && entitlements.maxBoundDaemons !== null && !decision.reconnect && decision.used > entitlements.maxBoundDaemons) {
          db.insertAuditLog(this.controlPool, userId, 'quota_would_reject', {
            resource: 'bound_hosts', operation: 'register', used: decision.used - 1,
            limit: entitlements.maxBoundDaemons, daemon_id: daemonId,
          }).catch(console.error);
        }
      } catch (e) {
        console.error('daemon quota check:', e);
        this.send(ws, { type: 'register_rejected', reason: 'quota_check_failed', retryable: true, message: '主机额度检查失败' });
        ws.close(4011, 'quota check failed');
        return false;
      }
    }

    // The server installs a provisional socket identity before awaiting us. A
    // close during quota admission must not activate a dead socket.
    if (ws.readyState !== 1) return false;

    let activationSnapshot: db.DaemonRegistrationSnapshot | null;
    try {
      activationSnapshot = await db.activateDaemonRegistration(this.controlPool, {
        daemonId, userId, hostname, agents, arch: daemonArch, version: daemonVersion,
        startedAt: daemonStartedAt, tokenJti, machineId, registrationId, collaborationCapabilities,
      });
    } catch (e) {
      console.error('activateDaemonRegistration:', e);
      if (e instanceof db.TokenRevokedDuringActivationError) {
        this.send(ws, { type: 'register_rejected', reason: 'token_revoked', retryable: false });
        ws.close(4001, 'token revoked');
        return false;
      }
      if (e instanceof db.MachineAlreadyOnlineError) {
        this.send(ws, {
          type: 'register_rejected', reason: 'machine_already_online', retryable: false,
          message: '该设备已有在线 daemon，请先停止另一实例后重试',
        });
        ws.close(4008, 'machine already online');
        return false;
      }
      this.send(ws, { type: 'register_rejected', reason: 'activation_failed', retryable: true });
      ws.close(4011, 'activation failed');
      return false;
    }
    const restoreActivation = async (): Promise<db.DaemonRegistrationRestoreResult> => {
      let result: db.DaemonRegistrationRestoreResult = { status: 'sql_failure', error: new Error('not attempted') };
      for (let attempt = 0; attempt < 3; attempt++) {
        result = await db.restoreDaemonRegistration(this.controlPool, daemonId, registrationId, activationSnapshot);
        if (result.status !== 'sql_failure') return result;
        console.error('restoreDaemonRegistration:', result.error);
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
      return result;
    };
    const failClosedLocalGenerations = (reason: string) => {
      const current = this.daemons.get(daemonId);
      if (previousDaemon && current?.ws === previousDaemon.ws && current.registrationId === previousDaemon.registrationId) {
        this.cancelDaemonRevocationGate(previousDaemon.registrationId);
        this.disconnectPilot(previousDaemon.registrationId)
        this.daemons.delete(daemonId);
        this.daemonMetrics.delete(daemonId);
        const oldCursor = this.daemonSeq.get(daemonId);
        if (oldCursor) oldCursor.accepting = false;
        this.daemonSeq.delete(daemonId);
      }
      if (previousDaemon?.ws.readyState === 1) previousDaemon.ws.close(4013, reason);
      if (ws.readyState === 1) ws.close(4013, reason);
    };
    const compensateActivation = async (): Promise<boolean> => {
      const result = await restoreActivation();
      if (result.status === 'confirmed_restored') return true;
      // CAS miss proves another generation won in the DB; SQL failure leaves
      // DB state unknown. In both cases this relay must stop its old/contender
      // generations without touching an identity-guarded local successor.
      failClosedLocalGenerations(result.status === 'stale_successor'
        ? 'registration superseded'
        : 'activation compensation failed');
      return false;
    };
    if (ws.readyState !== 1) {
      await compensateActivation();
      return false;
    }
    const durableIngressEnabled = this.durableIngressEnabledFor(daemonId);
    let durableAck: DaemonConnection['durableAck'];
    if (durableIngressEnabled) {
      try {
        // Bootstrap a restored spool only on first registration. An existing
        // checkpoint must never be advanced by a reconnecting client's claim.
        const checkpoint = await this.durableInbox.seedCheckpoint(
          daemonId,
          Math.max(0, Number(daemonStartedAt) || 0),
          Number.isSafeInteger(msg.acked_seq) && msg.acked_seq > 0 ? msg.acked_seq : 0,
          true,
        );
        durableAck = { checkpoint, window: this.durableIngressEventWindow };
      } catch (e) {
        console.error('seed durable ingress checkpoint:', e);
        await compensateActivation();
        this.send(ws, { type: 'register_rejected', reason: 'durable_ingress_unavailable', retryable: true });
        ws.close(1011, 'durable ingress unavailable');
        return false;
      }
    }
    db.cleanStaleSessions(this.controlPool, [daemonId, ...this.daemons.keys()]).catch(console.error);

    // Initialise/reset the event delivery cursor. A changed started_at means the
    // daemon process restarted (its seq counter reset to 0), so we reset `high`;
    // a plain reconnect of the same process keeps the cursor so replayed events
    // are still recognised as duplicates.
    const prevSeq = this.daemonSeq.get(daemonId);
    if (!prevSeq || prevSeq.startedAt !== daemonStartedAt) {
      // New daemon incarnation (non-graceful restart / rebuild / fresh install):
      // seqCtr resets to 0. We deliberately do NOT clear subagent_usage_seen here —
      // dedup is now keyed on content (usage_hash), not seq, so replayed usage from
      // a from-scratch child-JSONL re-tail is correctly recognised as already-counted.
      // Clearing the table here was the amplifier behind the subagents.token_* runaway.
      // Seed the persisted mark from the daemon's reported durable baseline. A
      // daemon that reconnects (after the grace window dropped our entry) or
      // restarts from its spool replays only its unacked tail; without this the
      // contiguous mark would stall on the phantom gap before that tail.
      const baseline = Math.max(0, Number(msg.acked_seq) || 0);
      if (prevSeq) {
        // Stop old persistence completions from joining this incarnation. If an
        // old effect is already running, let it settle before installing the
        // new cursor so it cannot overwrite newer state. A failed effect
        // resolves the drain and remains pending in the DB ledger for replay.
        prevSeq.accepting = false;
        if (prevSeq.drainPromise) {
          const retireMs = Math.max(100, Number(process.env.DAEMON_CURSOR_RETIRE_MS) || 5_000);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const retired = await Promise.race([
            prevSeq.drainPromise.then(() => true),
            new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), retireMs); timer.unref?.(); }),
          ]);
          if (timer) clearTimeout(timer);
          if (!retired) {
            const restored = await compensateActivation();
            if (restored) {
              prevSeq.accepting = true;
              if (!prevSeq.draining && prevSeq.pending.has(prevSeq.persistedHigh + 1)) {
                prevSeq.drainPromise = this.drainPersisted(daemonId, prevSeq);
                void prevSeq.drainPromise;
              }
            }
            this.send(ws, { type: 'register_rejected', reason: 'previous_effect_draining', retryable: true });
            ws.close(4012, 'previous effect still draining');
            return false;
          }
        }
        if (ws.readyState !== 1) {
          const restored = await compensateActivation();
          if (restored) {
            prevSeq.accepting = true;
            if (!prevSeq.draining && prevSeq.pending.has(prevSeq.persistedHigh + 1)) {
              prevSeq.drainPromise = this.drainPersisted(daemonId, prevSeq);
              void prevSeq.drainPromise;
            }
          }
          return false;
        }
        prevSeq.pending.clear();
        prevSeq.effects.clear();
        prevSeq.inflight.clear();
      }
      this.daemonSeq.set(daemonId, {
        startedAt: daemonStartedAt, persistedHigh: baseline, pending: new Set(), effects: new Map(),
        draining: false, inflight: new Set(), baselineSet: baseline > 0 || msg.acked_seq === 0, accepting: true,
      });
    }

    try {
      await db.consolidateOfflineMachineDaemons(this.controlPool, { userId, daemonId, machineId });
    } catch (e) {
      console.error('consolidate offline machine daemons:', e);
      await compensateActivation();
      this.send(ws, { type: 'register_rejected', reason: 'machine_consolidation_failed', retryable: true });
      ws.close(1011, 'machine consolidation failed');
      return false;
    }

    if (previousDaemon && previousDaemon.ws !== ws) {
      this.cancelDaemonRevocationGate(previousDaemon.registrationId);
    }
    const supportsSessionAdoption = Array.isArray(msg.capabilities) && msg.capabilities.includes('codex_session_adoption_v1');
    if (previousDaemon?.updatePoll) clearTimeout(previousDaemon.updatePoll);
    const supportsDaemonUpdate = updateUUID.test(msg.update_instance ?? '') && Array.isArray(msg.capabilities) && msg.capabilities.includes('daemon_update_v1');
    const usageSync = durableIngressEnabled && tokenJti && process.env.RELAY_USAGE_SYNC_SHADOW_DAEMONS && Number.isSafeInteger(daemonStartedAt) && daemonStartedAt>0
      ? await negotiateUsageSync(this.ingestPool, {userId,daemonId,registrationId,tokenJti,store:msg.usage_store},msg.capabilities)
        .catch(() => { console.warn('[usage-sync] shadow unavailable'); return undefined })
      : undefined;
    const supportsSessionSync = !!userId && Array.isArray(msg.capabilities) && msg.capabilities.includes(syncCapability);
    const transports = inputTransports.filter(cap => Array.isArray(msg.capabilities) && msg.capabilities.includes(cap))
    // A commit may have finished while the replacement was registering.
    if (durableAck && previousDaemon?.startedAt === daemonStartedAt && previousDaemon?.durableAck &&
        previousDaemon.durableAck.checkpoint.ackSeq > durableAck.checkpoint.ackSeq) {
      durableAck = previousDaemon.durableAck;
    }
    const priorProbe=this.daemons.get(daemonId)
    if(priorProbe)this.disconnectPilot(priorProbe.registrationId)
    this.daemons.set(daemonId, { durableAck, inputTransports: transports, supportsSessionSync, usageSync, updateInstance: msg.update_instance, supportsDaemonUpdate, supportsSessionAdoption, supportsDocumentResolve: msg.supports_document_resolve === true, supportsDirectoryBrowse: msg.supports_directory_browse === true, collaborationCapabilities, ws, daemonId, hostname, agents, userId, os: daemonOS, ip: daemonIP, port: daemonPort, arch: daemonArch, version: daemonVersion, startedAt: daemonStartedAt, registrationId, tokenJti, lastHeartbeatAt: Date.now() });
    if (tokenJti) this.authLeases.confirm(registrationId);
    console.log('[ws] daemon registered', daemonId, 'agents:', JSON.stringify(agents), 'userId:', userId);
    if (previousDaemon && previousDaemon.ws !== ws) {
      const reason = previousDaemon.startedAt === daemonStartedAt
        ? 'replaced by reconnect'
        : 'replaced by new incarnation';
      previousDaemon.ws.close(4009, reason);
    }

    // Advertise at-least-once delivery support so the daemon retains an unacked
    // buffer and trims it on our event_ack (rather than legacy trim-on-write).
    let sessionFileToken: string | undefined;
    if (userId && tokenJti && this.fileUploadsEnabled && msg.codex_session_files_v1 === true) {
      const token = randomBytes(32).toString('hex');
      this.fileTokens.set(token,this.daemons.get(daemonId)!);
      ws.once('close',()=>this.fileTokens.delete(token));
      sessionFileToken = token;
    }
    const streamTransport = {
      ...(sessionFileToken ? {codex_session_files_v1:true,session_file_token:sessionFileToken} : {}),
      max_event_bytes: this.maxEventBytes,
      max_chunk_bytes: this.maxChunkBytes,
    };
    const documentCapabilities = this.sessionDocumentsMode !== 'off' && durableIngressEnabled
      ? ['session_document_snapshot_v1']
      : [];
    const adoptionCapabilities = supportsSessionAdoption ? ['codex_session_adoption_v1'] : [];
    adoptionCapabilities.push(...transports)
    if (supportsSessionSync) adoptionCapabilities.push(syncCapability);
    else if (!userId && Array.isArray(msg.capabilities) && msg.capabilities.includes(syncCapability)) adoptionCapabilities.push('session_sync_unmetered');
    if (supportsDaemonUpdate) adoptionCapabilities.push('daemon_update_v1');
    this.send(ws, durableIngressEnabled
      ? {
        type: 'register_ack', status: 'ok', connection_id: daemonId, supports_event_ack: true,
        usage_epoch: usageSync ? registrationId : undefined,
        capabilities: [...(usageSync ? [usageCapability] : []), 'durable_inbox', 'ack_watermark', 'flow_control', 'tool_output_stream_v1', ...documentCapabilities, ...adoptionCapabilities],
        event_window: this.durableIngressEventWindow,
        daemon_generation: Math.max(0, Number(daemonStartedAt) || 0),
        ...streamTransport,
      }
      : {
        type: 'register_ack', status: 'ok', connection_id: daemonId, supports_event_ack: true,
        capabilities: ['tool_output_stream_v1', ...documentCapabilities, ...adoptionCapabilities],
        ...streamTransport,
      });
    // An interrupted detach may have succeeded on the host. Ask only for
    // evidence of the earlier decision. A probe never initiates another stop.
    if (supportsSessionSync && userId) {
      void this.controlPool.query(`SELECT session_id,stop_receipt FROM session_sync_admissions
        WHERE user_id=$1 AND daemon_id=$2 AND stop_receipt IS NOT NULL`,[userId,daemonId])
        .then(({rows})=>{
          if (this.daemons.get(daemonId)?.ws !== ws) return
          for (const row of rows) this.send(ws,{type:'session_sync_probe',session_id:row.session_id,request_id:row.stop_receipt})
        }).catch(console.error)
    }
    if (supportsDaemonUpdate && userId) this.dispatchDaemonUpdate(daemonId, userId);
    if (userId) this.broadcastQuotaStatus(userId).catch(console.error);
    if (userId && this.recoveryObserver) {
      void this.recoveryObserver.confirmedOnline({
        userId,
        daemonId,
        registrationGeneration: registrationId,
      }).catch((e) => console.error('[attention-inbox] recovery online projection:', e));
    }

    // Rebuild the session→daemon routing table for this daemon. The in-memory
    // map is volatile (lost on relay restart; stale entries survive disconnects),
    // so historical sessions owned by this daemon would otherwise be unroutable
    // until a fresh session_status/session_discovered event re-registers them.
    // Two sources: (1) the active session IDs the daemon just reported in its
    // register message, and (2) the DB-backed sessions.daemon_id column, which
    // covers sessions created before this connection.
    this.rebuildSessionRoutes(daemonId, msg.active_session_ids).catch((e) => {
      console.error('rebuildSessionRoutes:', e);
    });

    // Reconcile zombie sessions: the daemon's reported live set is authoritative.
    // Any running/busy DB row this daemon owns but no longer has (agent ended
    // mid-turn without a terminal status) gets closed and pushed to clients.
    // Guard on Array so legacy daemons (no active_session_ids) are left untouched.
    if (Array.isArray(msg.active_session_ids)) {
      const emptyDesktopIds: string[] = userId && Array.isArray(msg.empty_codex_desktop_session_ids)
        ? msg.empty_codex_desktop_session_ids.filter((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 64)
        : [];
      db.reconcileDaemonSessions(this.controlPool, daemonId, msg.active_session_ids, registrationId, supportsSessionSync, emptyDesktopIds)
        .then((closed) => {
          const active = this.daemons.get(daemonId);
          if (!active || active.ws !== ws || active.registrationId !== registrationId) return;
          if (userId) void this.broadcastQuotaStatus(userId).catch(console.error);
          if (!closed.length) return;
          if (userId && emptyDesktopIds.length && closed.some(id => emptyDesktopIds.includes(id))) {
            this.broadcastToUser(userId, { type: 'session_organization_changed', daemon_id: daemonId });
          }
          console.log(`[router] reconciled ${closed.length} zombie session(s) for daemon ${daemonId}`);
          for (const sid of closed) {
            for (const [clientWs, client] of this.clients) {
              if (clientWs.readyState === 1 && this.sameUser(client.userId, userId)) {
                this.send(clientWs, { type: 'session_status', session_id: sid, status: 'completed' });
              }
            }
          }
        })
        .catch((e) => console.error('reconcileDaemonSessions:', e));
    }

    // Activation and register_ack above are the registration commit point.
    // Alias lookup/broadcast is best-effort and must never reject or hang the
    // per-daemon registration chain after that point.
    const announce = (alias:string|null) => {
      const active = this.daemons.get(daemonId);
      if (!active || active.ws !== ws || active.registrationId !== registrationId) return;
      for (const [clientWs, client] of this.clients) {
        if (clientWs.readyState === 1 && this.sameUser(client.userId, userId)) {
          this.send(clientWs, { type: 'daemon_status', daemon_id: daemonId, status: 'online', hostname, agents, alias, os: daemonOS, ip: daemonIP, arch: daemonArch, version: daemonVersion, started_at: daemonStartedAt, last_heartbeat: active.lastHeartbeatAt });
        }
      }
    }
    void db.getDaemonAlias(this.controlPool, daemonId).then(announce,async e=>{
      if(!checkoutFailure(e))throw e
      announce(await retryAdmission(()=>db.getDaemonAlias(this.controlPool,daemonId)))
    }).catch(e=>console.error('getDaemonAlias:',e));

    // Push "online" only on a genuine offline→online transition. A flap
    // reconnect inside the grace window never ran finalize, so knownOffline
    // has no entry → no push. A relay restart loses this set, so the first
    // reconnect after restart also doesn't push (desirable — daemons aren't
    // "back", they just reconnected to the new process). Pro-only.
    const wasOffline = this.knownOffline.delete(daemonId);
    if (wasOffline && userId && !this.shuttingDown) {
      this.maybePushToPro(userId, daemonOnlinePush(hostname, daemonId)).catch(console.error);
    }
    return true;
  }

  /**
   * Unregister a daemon. `closedWs` is the WebSocket whose 'close' event
   * triggered this. We compare it against the registered connection BEFORE
   * deleting: when a daemon reconnects (new socket registers the same
   * daemonId), the OLD socket's delayed 'close' event must NOT evict the NEW
   * connection — otherwise the relay permanently marks the daemon offline
   * even though it is alive, because the daemon never re-sends register.
   */
  unregisterDaemon(daemonId: string, closedWs?: WebSocket): void {
    const daemon = this.daemons.get(daemonId);
    // A close for a socket that no longer owns this daemonId belongs to a
    // stale/previous connection — ignore it entirely.
    if (closedWs && daemon && daemon.ws !== closedWs) {
      return;
    }
    if (!daemon) return;
    // Closing our sockets during a Relay restart is not evidence that the
    // daemon or its accepted native invocation disappeared. Preserve that
    // durable state; actual daemon loss outside a drain remains uncertain.
    if (!this.shuttingDown) {
      void this.teamDispatchBroker?.handleDaemonDisconnected(daemonId)
        .catch((error) => console.error('[team-dispatch] disconnect reconciliation failed', error));
    }
    this.cancelDaemonRevocationGate(daemon.registrationId);

    // Clean up any pending takeover timer
    const takeover = this.takeoverTimers.get(daemonId);
    if (takeover) {
      clearTimeout(takeover.timer);
      this.takeoverTimers.delete(daemonId);
    }

    // Immediate (not deferred): an in-flight session_create on this daemon has
    // failed — the origin client must not wait out the grace window for it.
    this.pendingSessionCreate.delete(daemonId);
    this.pendingSessionMeta?.delete(daemonId);
    for (const pending of [...this.pendingSessionOperations.values()]) {
      if (pending.daemonId !== daemonId) continue;
      if (pending.origin.readyState === 1) {
        if (pending.operation === 'create') {
          this.send(pending.origin, { type: 'session_create_pending', request_id: pending.requestId, daemon_id: pending.daemonId, reason: 'request_in_progress', retryable: true });
        } else {
          this.send(pending.origin, { type: 'user_message_nack', request_id: pending.requestId, reason: 'daemon_offline' });
        }
      }
      void this.settlePendingSessionOperation(pending, { kind: 'uncertain', reason: 'daemon_offline' })
        .catch((e) => console.error('mark quota reservation uncertain:', e));
    }

    // Defer the offline declaration behind the grace window. The daemon entry
    // stays in this.daemons (holding the dead socket; routing no-ops via the
    // readyState guard) so a reconnect within the window restores it without a
    // visible offline→online flap. registerDaemon cancels this timer on reconnect.
    if (this.pendingOfflineTimers.has(daemonId)) return;
    // The socket whose closure we're reacting to. When called without an explicit
    // closedWs, fall back to the entry's current socket so the reconnect check
    // below still works (a reconnect swaps in a different socket object).
    const closedSocket = closedWs ?? daemon.ws;
    const timer = setTimeout(() => {
      this.pendingOfflineTimers.delete(daemonId);
      // If the daemon reconnected on a new socket, the entry now holds a live
      // socket different from the one that closed — do not declare it offline.
      const current = this.daemons.get(daemonId);
      if (current && current.ws !== closedSocket) return;
      void this.finalizeDaemonOffline(daemonId, daemon);
    }, this.offlineGraceMs);
    this.pendingOfflineTimers.set(daemonId, timer);
  }

  /**
   * Finalize the offline transition for a daemon whose grace window elapsed
   * without a reconnect: remove it from the map, persist offline, push (unless
   * shutting down), broadcast offline, and drop/notify its routed sessions.
   */
  private async finalizeDaemonOffline(daemonId: string, daemon: DaemonConnection): Promise<void> {
    const current = this.daemons.get(daemonId);
    if (!current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId) return;
    const hostname = daemon.hostname || 'unknown';
    const userId = daemon.userId ?? null;
    this.cancelDaemonRevocationGate(daemon.registrationId);
    if(daemon)this.disconnectPilot(daemon.registrationId)
    this.daemons.delete(daemonId);
    this.daemonSeq.delete(daemonId);
    this.daemonMetrics.delete(daemonId);

    const markedOffline = await this.setDaemonOfflineWithRetry(daemonId, daemon.registrationId);
    // A registration may have won after the captured generation was removed
    // from memory but before its DB CAS ran. Never publish stale offline state.
    if (!markedOffline || this.daemons.has(daemonId)) return;

    if (userId && this.recoveryObserver && !this.shuttingDown) {
      void this.recoveryObserver.confirmedOffline({
        userId,
        daemonId,
        registrationGeneration: daemon.registrationId,
        daemonDisplayName: hostname,
      }).catch((e) => console.error('[attention-inbox] recovery offline projection:', e));
    }

    // Push notification for daemon offline — suppressed during relay shutdown
    // (the daemon is about to reconnect to the new process, not truly offline).
    if (userId && !this.shuttingDown) {
      notifyUser(this.pool, userId, daemonOfflinePush(hostname, daemonId)).catch(console.error);
    }
    // Mark as genuinely offline so a subsequent reconnect can push "online".
    // Only set when finalize actually ran — a grace-window flap reconnect
    // never reaches here, so it won't trigger an online push (no false "back").
    this.knownOffline.add(daemonId);
    if (userId) void this.broadcastQuotaStatus(userId).catch(console.error);

    // Broadcast offline status with alias (async fetch)
    db.getDaemonAlias(this.pool, daemonId).then((alias) => {
      if (this.daemons.has(daemonId)) return;
      for (const [clientWs, client] of this.clients) {
        if (clientWs.readyState === 1 && this.sameUser(client.userId, userId)) {
          this.send(clientWs, { type: 'daemon_status', daemon_id: daemonId, status: 'offline', hostname, last_seen_at: new Date().toISOString(), alias });
        }
      }
    }).catch(console.error);

    const affectedSessions: string[] = [];
    for (const [sessionId, dId] of this.sessionToDaemon) {
      if (dId === daemonId) affectedSessions.push(sessionId);
    }
    for (const sessionId of affectedSessions) {
      // Drop now-unroutable entries: the daemon is gone, so leaving them would
      // point future messages at a dead socket (resolved to "daemon offline").
      // A daemon reconnect (or the DB fallback) repopulates them when needed.
      // Clients receive daemon_status for this connectivity change; preserving
      // the last session_status keeps transport loss separate from lifecycle.
      this.sessionToDaemon.delete(sessionId);
    }
  }

  /**
   * A daemon can explicitly announce a graceful local stop before its socket
   * closes. In that case clients should see offline immediately instead of
   * waiting for the reconnect grace window used for network flaps.
   */
  private finalizeDaemonShutdown(daemonId: string): void {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) return;

    // Reconcile Team calls and pending commands before removing the registry
    // entry: the later socket close becomes a no-op once offline is finalized.
    this.unregisterDaemon(daemonId, daemon.ws);

    const timer = this.pendingOfflineTimers.get(daemonId);
    if (timer) {
      clearTimeout(timer);
      this.pendingOfflineTimers.delete(daemonId);
    }

    void this.finalizeDaemonOffline(daemonId, daemon);
  }

  private async setDaemonOfflineWithRetry(daemonId: string, registrationId: string): Promise<boolean> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await db.setDaemonOfflineWithTimeout(
          this.controlPool, daemonId, registrationId, this.offlineWriteTimeoutMs,
        );
      } catch {
        if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
      }
    }
    // Keep the terminal event bounded. Database errors can include request data.
    console.error(JSON.stringify({ event: 'daemon_offline_write_failed', attempts: maxAttempts }));
    return false;
  }

  /**
   * Rebuild session→daemon routing entries for a freshly (re)connected daemon.
   * Merges two sources: the active session IDs the daemon reported in its
   * register message, and every session the DB still attributes to this daemon.
   * Idempotent — only adds entries, never removes unrelated ones.
   */
  private async rebuildSessionRoutes(daemonId: string, reportedIds?: string[]): Promise<void> {
    const sessionIds = new Set<string>(reportedIds || []);
    try {
      const rows = await this.pool.query(
        `SELECT session_id FROM sessions WHERE daemon_id = $1 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')`,
        [daemonId]
      );
      for (const r of rows.rows) sessionIds.add(r.session_id);
    } catch (e) {
      console.error('rebuildSessionRoutes query:', e);
    }
    let added = 0;
    for (const sid of sessionIds) {
      if (!this.sessionToDaemon.has(sid)) {
        this.sessionToDaemon.set(sid, daemonId);
        added++;
      }
    }
    if (added) console.log(`[router] rebuilt routes for daemon ${daemonId}: +${added} sessions`);
  }

  registerClient(ws: WebSocket, userId: number | null, source: 'socket' | 'queue' = 'socket'): void {
    // server.ts registers the socket at authentication and on every frame.
    // The pending session-list snapshot checks the connection by identity.
    if (this.clients.get(ws)?.userId === userId) return;
    this.clients.set(ws, {
      ws,
      queueDispatch: source === 'queue',
      subscribedSessions: new Set(),
      subscribedTeamSessions: new Set(),
      userId,
      locale: 'zh',
    });
    if (source === 'socket') this.onClientConnected?.(userId, ws);
  }
  unregisterClient(ws: WebSocket): void {
    this.clients.delete(ws);
    for (const [id, pending] of this.adoptionRequests) {
      if (pending.client === ws) { clearTimeout(pending.timer); this.adoptionRequests.delete(id); }
    }
    for (const [id, pending] of this.computerUseRequests) {
      if (pending.client === ws) { clearTimeout(pending.timer); this.computerUseRequests.delete(id); }
    }
    for (const [id, pending] of this.documentRequests) { if (pending.client === ws) { clearTimeout(pending.timer); this.documentRequests.delete(id); } }
    for (const [id,pending] of this.invocationRequests) { if(pending.client === ws) {clearTimeout(pending.timer);this.invocationRequests.delete(id);} }
    for (const [id, pending] of this.directoryRequests) {
      if (pending.client !== ws) continue;
      clearTimeout(pending.timer); this.directoryRequests.delete(id);
      if (pending.daemonWs.readyState === 1) this.send(pending.daemonWs, { type: 'cancel_directory', request_id: id });
    }
  }

  /**
   * Advance the per-daemon ack water-mark to the highest *contiguous* persisted
   * seq. event_ack reports this, so the daemon trims its outbound buffer/spool
   * only once an event is durably stored. Out-of-order completions wait in
   * `pending` until the gap before them fills. A missing seq has no watermark
   * effect, but its durable callback runs immediately for legacy daemons.
   */
  private markPersisted(daemonId: string, seq?: number, effect?: () => Promise<void> | void, state?: DaemonSeqState): void {
    if (!seq) {
      if (effect) void Promise.resolve(effect()).catch((e) => {
        if (e instanceof QuotaReservationBindingError) {
          console.error('[router] quota outcome permanently rejected', { daemonId, code: e.code });
          this.rejectDaemonConnection(daemonId, e.code);
          return;
        }
        console.error('durable effect:', e);
      });
      return;
    }
    const st = state ?? this.daemonSeq.get(daemonId);
    if (!st || !st.accepting || this.daemonSeq.get(daemonId) !== st) return;
    if (seq <= st.persistedHigh) {
      st.inflight.delete(seq);
      return;
    }
    st.pending.add(seq);
    if (effect) st.effects.set(seq, effect);
    if (!st.draining) {
      st.drainPromise = this.drainPersisted(daemonId, st);
      void st.drainPromise;
    }
  }

  private async drainPersisted(daemonId: string, st: DaemonSeqState): Promise<void> {
    if (st.draining) return;
    st.draining = true;
    try {
      while (st.accepting && st.pending.has(st.persistedHigh + 1)) {
        const seq = st.persistedHigh + 1;
        const durableEffect = st.effects.get(seq);
        if (durableEffect) {
          try {
            await durableEffect();
          } catch (e) {
            if (e instanceof db.DeletedDaemonSessionError) {
              // Deletion won the race with a deferred effect. Consume only this
              // contiguous event and continue draining other sessions.
              console.warn('[router] deleted session effect discarded', { daemonId, seq });
              st.pending.delete(seq);
              st.effects.delete(seq);
              st.persistedHigh = seq;
              st.inflight.delete(seq);
              continue;
            }
            if (e instanceof QuotaReservationBindingError
              || e instanceof db.SessionOwnershipViolationError
              || e instanceof db.UnknownDaemonSessionError) {
              // The ledger is durable but the claimed quota outcome is
              // permanently contradictory, or the post-fence mutation found
              // a permanent ownership violation. Advance exactly this poison
              // sequence, ACK it, then close so replay cannot pin the spool.
              st.pending.delete(seq);
              st.effects.delete(seq);
              st.persistedHigh = seq;
              st.inflight.delete(seq);
              const reason = e instanceof QuotaReservationBindingError
                ? e.code
                : 'session_ownership_violation';
              console.error('[router] daemon effect permanently rejected', {
                daemonId, errorName: e.name, code: e.code,
              });
              const daemon = this.daemons.get(daemonId);
              if (daemon?.ws.readyState === 1 && !daemon.durableAck) {
                this.send(daemon.ws, { type: 'event_ack', up_to_seq: st.persistedHigh });
              }
              this.rejectDaemonConnection(daemonId, reason);
              return;
            }
            if (!st.lockRetry && (lockConflict(e)||checkoutFailure(e))) {
              const count=st.retryAt?.seq===seq ? st.retryAt.count+1 : 1
              st.retryAt={seq,count}
              if(count>3){
                st.inflight.delete(seq)
                console.error('[router] effect retry exhausted',{daemonId,generation:st.startedAt,seq})
                if(this.daemonSeq.get(daemonId)===st && st.accepting)this.sendRetryableDisconnect(daemonId,'relay_overloaded',1000)
                return
              }
              st.lockRetry = setTimeout(() => {
                st.lockRetry = undefined;
                if (this.daemonSeq.get(daemonId) === st && st.accepting && !st.draining) {
                  st.drainPromise = this.drainPersisted(daemonId, st);
                }
              }, 1000);
              st.lockRetry.unref?.();
            }
            // Keep pending/effect at this seq and withhold the contiguous ack.
            // Clearing in-flight permits a replay to refresh and retry it.
            st.inflight.delete(seq);
            console.error('durable effect:', e);
            return;
          }
        }
        st.pending.delete(seq);
        st.effects.delete(seq);
        st.persistedHigh = seq;
        st.inflight.delete(seq);
      }
    } finally {
      st.draining = false;
      st.drainPromise = undefined;
    }
  }

  /**
   * Persist a daemon event and advance the ack water-mark ONLY on durable
   * success. If persistEvent exhausts its retries it rejects — we then withhold
   * the ack so the daemon keeps the event buffered and replays it on reconnect
   * (where it is re-persisted), rather than acking-then-losing it.
   *
   * Ownership violations are permanent security rejections: the sequence is
   * marked permanently handled (so the contiguous ACK keeps progressing and
   * the daemon spool is not poisoned) and the offending connection is closed
   * without revealing whether the target session exists.
   */
  private persistAndAck(
    daemonId: string,
    seq: number | undefined,
    sessionId: string,
    type: string,
    payload: any,
    originatingState?: DaemonSeqState,
    receivedAt: Date = new Date(),
  ): void {
    const state = originatingState ?? this.daemonSeq.get(daemonId);
    const input: MaterializationInput = {
      inboxId: 0, userId: this.daemons.get(daemonId)?.userId ?? null, daemonId,
      daemonGeneration: state?.startedAt ?? this.daemons.get(daemonId)?.startedAt,
      sessionId, eventType: type, payload, receivedAt, context: this.materializationContext(daemonId, payload),
    };
    const runMaterialize = async (): Promise<import('./materialization/types.js').MaterializationResult> => {
      const legacyCreate = type === 'session_created';
      let retryDelay = 250;
      for (let attempt=0;;attempt++) {
        try {
          return await this.legacyPersist.run(daemonId, () => this.materializer.materialize(input, undefined, { deferEffects: true, legacyCreate }));
        } catch (error) {
          if (!legacyCreate || seq || attempt>=4 || !lockConflict(error)) throw error;
          // A received unsequenced create has no daemon ACK/replay owner.
          // Release the pool/worker between attempts. Every attempt rechecks
          // the original durable owner, host and request and only writes Relay.
          await new Promise<void>(resolve => { setTimeout(resolve, retryDelay).unref(); });
          retryDelay = Math.min(5000, retryDelay * 2);
        }
      }
    };
    const settle = (result: import('./materialization/types.js').MaterializationResult): void => {
      const applyAndDeliver = async () => {
        await result.applyEffects?.();
        if (result.eventId !== null && !result.inserted && result.completed) return;
        for (const delivery of result.deliveries) this.deliverMaterializedEvent(delivery);
        await result.finalizeEffect?.();
      };
      if (!state && result.eventId === null) {
        void applyAndDeliver().catch((e) => console.error('durable effect:', e));
        return;
      }
      this.markPersisted(daemonId, seq, applyAndDeliver, state);
    };
    const failWith = (e: unknown): void => {
      if (e instanceof db.DeletedDaemonSessionError) {
        console.warn('[router] deleted session event discarded', {
          daemonId, event_type: type, session_id: sessionId, seq: seq ?? null,
        });
        // A tombstone is already durable. Consume a sequenced stale event via
        // the normal contiguous cursor; an unsequenced resync needs no ACK.
        // Never close the shared connection or reveal deletion to the daemon.
        this.markPersisted(daemonId, seq, undefined, state);
        return;
      }
      if (e instanceof ExecutorOverloadedError) {
        this.sendRetryableDisconnect(daemonId, 'relay_overloaded', 500);
        return;
      }
      if (e instanceof db.SessionOwnershipViolationError || e instanceof db.UnknownDaemonSessionError
        || e instanceof QuotaReservationBindingError) {
        // Server-side correlation only; never include message payload or secrets.
        console.error('[router] daemon event permanently rejected', {
          daemonId,
          errorName: e.name,
          code: (e as { code?: string }).code,
          event_type: type, session_id: sessionId,
          request_id: typeof payload.request_id === 'string' ? payload.request_id : null,
          seq: seq ?? null, phase: 'materialize',
        });
        const permanentState = state ?? this.daemonSeq.get(daemonId);
        const reason = e instanceof QuotaReservationBindingError
          ? e.code
          : 'session_ownership_violation';
        const rejectAfterAck = (ackSeq?: number) => {
          const activeDaemon = this.daemons.get(daemonId);
          if (ackSeq && activeDaemon?.ws.readyState === 1 && !activeDaemon.durableAck) {
            this.send(activeDaemon.ws, { type: 'event_ack', up_to_seq: ackSeq });
          }
          this.rejectDaemonConnection(daemonId, reason);
        };
        if (!seq || !permanentState || this.daemonSeq.get(daemonId) !== permanentState
          || !permanentState.accepting || seq <= permanentState.persistedHigh) {
          rejectAfterAck(seq && permanentState ? permanentState.persistedHigh : undefined);
          return;
        }
        // Queue the permanent rejection at its contiguous sequence instead of
        // closing early while a lower durable effect is still in flight.
        this.markPersisted(daemonId, seq, () => {
          // This terminal effect runs only after every lower sequence has
          // completed, so acknowledging this poison sequence is now safe.
          rejectAfterAck(seq);
        }, permanentState);
        return;
      }
      if(checkoutFailure(e)||lockConflict(e)){
        console.error('[router] ingress unavailable',{daemonId,generation:state?.startedAt,seq:seq??null,type,phase:'materialize'})
        if(seq && state?.accepting && this.daemonSeq.get(daemonId)===state)this.sendRetryableDisconnect(daemonId,'relay_overloaded',1000)
        return
      }
      console.error('persistAndAck:', e);
    };
    const first = runMaterialize();
    this.trackPersistInflight(daemonId, seq, first);
    first.then(settle, (e) => {
      if (seq) state?.inflight.delete(seq);
      if (e instanceof db.UnknownDaemonSessionError && !(e instanceof db.DeletedDaemonSessionError) && seq) {
        // The legacy inline path materializes same-daemon events concurrently,
        // so a lower-seq lifecycle event (e.g. session_created) can still be
        // in flight when this event probes the session. Wait for it and retry
        // once before classifying the session as permanently unknown.
        const earlier = this.pendingEarlierPersists(daemonId, seq);
        if (earlier) {
          void earlier.then(() => {
            const retry = runMaterialize();
            this.trackPersistInflight(daemonId, seq, retry);
            retry.then(settle, failWith);
          });
          return;
        }
      }
      failWith(e);
    });
  }

  /** In-flight inline materializations per daemon, keyed by transport seq. */
  private persistInflight = new Map<string, Map<number, Promise<unknown>>>();

  private trackPersistInflight(daemonId: string, seq: number | undefined, promise: Promise<unknown>): void {
    if (!seq) return;
    let bySeq = this.persistInflight.get(daemonId);
    if (!bySeq) {
      bySeq = new Map();
      this.persistInflight.set(daemonId, bySeq);
    }
    const tracked = bySeq;
    // The tracked promise only gates later unknown-session retries; it must
    // never surface the settlement (or rejection) itself.
    const settled = Promise.resolve(promise).then(() => undefined, () => undefined);
    tracked.set(seq, settled.finally(() => { tracked.delete(seq); }));
  }

  private pendingEarlierPersists(daemonId: string, seq: number): Promise<unknown[]> | null {
    const bySeq = this.persistInflight.get(daemonId);
    if (!bySeq) return null;
    const earlier = [...bySeq.entries()]
      .filter(([inflightSeq]) => inflightSeq < seq)
      .map(([, promise]) => promise);
    if (earlier.length === 0) return null;
    return Promise.allSettled(earlier);
  }

  /** Policy-close a daemon connection for a security rejection. */
  private rejectDaemonConnection(daemonId: string, reason: string): void {
    const daemon = this.daemons.get(daemonId);
    if (!daemon || daemon.ws.readyState !== 1) return;
    this.send(daemon.ws, { type: 'kicked', reason, retryable: false });
    daemon.ws.close(1008, reason);
  }

  private sendRetryableDisconnect(daemonId: string, reason: string, retryAfterMs: number): void {
    const daemon = this.daemons.get(daemonId);
    if (!daemon || daemon.ws.readyState !== 1) return;
    this.send(daemon.ws, { type: 'relay_overloaded', reason, retryable: true, retry_after_ms: retryAfterMs });
    daemon.ws.close(1013, reason);
  }

  private cancelDaemonRevocationGate(registrationId: string): void {
    this.authLeases.remove(registrationId);
    const state = this.daemonRevocationGates.get(registrationId);
    if (!state) return;
    state.closed = true;
    state.queue.length = 0;
    state.queuedBytes = 0;
    if (this.daemonRevocationGates.get(registrationId) === state) {
      this.daemonRevocationGates.delete(registrationId);
    }
  }

  private failClosedDaemonRevocationGate(
    daemonId: string,
    daemon: DaemonConnection,
    state: DaemonRevocationGateState,
    code: number,
    closeReason: string,
    kickedReason: string,
    messageType: 'kicked' | 'disconnect' = 'kicked',
  ): void {
    if (state.closed) return;
    this.cancelDaemonRevocationGate(daemon.registrationId);
    const current = this.daemons.get(daemonId);
    if (!current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId) return;
    const cursor = this.daemonSeq.get(daemonId);
    if (cursor) cursor.accepting = false;
    this.send(daemon.ws, { type: messageType, reason: kickedReason, retryable: messageType === 'disconnect' });
    daemon.ws.close(code, closeReason);
    void this.finalizeDaemonOffline(daemonId, daemon)
      .catch((e) => console.error('heartbeat fail-closed cleanup:', e));
  }

  private failClosedExpiredAuthLease(daemonId: string, daemon: DaemonConnection): void {
    const current = this.daemons.get(daemonId);
    if (!current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId) return;
    this.cancelDaemonRevocationGate(daemon.registrationId);
    const cursor = this.daemonSeq.get(daemonId);
    if (cursor) cursor.accepting = false;
    this.send(daemon.ws, { type: 'disconnect', reason: 'token_check_unavailable', retryable: true });
    daemon.ws.close(1011, 'token check unavailable');
    void this.finalizeDaemonOffline(daemonId, daemon)
      .catch((e) => console.error('expired auth lease cleanup:', e));
  }

  private settleDaemonRevocationGate(
    daemonId: string,
    daemon: DaemonConnection,
    state: DaemonRevocationGateState,
    admitted: boolean,
  ): void {
    if (state.closed) return;
    const current = this.daemons.get(daemonId);
    if (!admitted || !current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId) {
      this.cancelDaemonRevocationGate(daemon.registrationId);
      return;
    }
    const queued = state.queue.splice(0);
    state.queuedBytes = 0;
    state.closed = true;
    if (this.daemonRevocationGates.get(daemon.registrationId) === state) {
      this.daemonRevocationGates.delete(daemon.registrationId);
    }
    for (const item of queued) {
      this.handleDaemonMessage(
        item.daemonId, item.msg, item.originWs, item.originStartedAt, true, item.receivedAt,
      );
    }
  }

  private startDaemonRevocationGate(daemonId: string, daemon: DaemonConnection): DaemonRevocationGateState {
    const state: DaemonRevocationGateState = {
      promise: Promise.resolve(false), queue: [], queuedBytes: 0, closed: false,
    };
    state.promise = db.isTokenRevokedWithTimeout(
      this.controlPool, daemon.tokenJti!, this.revocationCheckTimeoutMs,
    ).then((revoked) => {
      const current = this.daemons.get(daemonId);
      if (!current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId) return false;
      if (revoked) {
        this.failClosedDaemonRevocationGate(
          daemonId, daemon, state, 4001, 'token revoked', 'token_revoked',
        );
        return false;
      }
      this.authLeases.confirm(daemon.registrationId);
      return true;
    }).catch((e) => {
      console.error('heartbeat token recheck:', e);
      if (this.authLeases.onLookupUnavailable(daemon.registrationId) === 'keep') return true;
      this.failClosedDaemonRevocationGate(
        daemonId, daemon, state, 1011, 'token check unavailable', 'token_check_unavailable', 'disconnect',
      );
      return false;
    });
    this.daemonRevocationGates.set(daemon.registrationId, state);
    void state.promise.then((admitted) => {
      this.settleDaemonRevocationGate(daemonId, daemon, state, admitted);
    }).catch((e) => console.error('daemon revocation gate settle:', e));
    return state;
  }

  private enqueueDaemonRevocationGate(
    daemonId: string,
    daemon: DaemonConnection,
    state: DaemonRevocationGateState,
    msg: any,
    originWs: WebSocket,
    originStartedAt: number | undefined,
    receivedAt: Date,
  ): void {
    if (state.closed) return;
    let bytes = this.revocationGateMaxBytes + 1;
    try { bytes = Buffer.byteLength(JSON.stringify(msg), 'utf8'); } catch { /* overflow below */ }
    if (state.queue.length >= this.revocationGateMaxMessages
      || state.queuedBytes + bytes > this.revocationGateMaxBytes) {
      this.failClosedDaemonRevocationGate(
        daemonId, daemon, state, 1011, 'revocation gate overflow', 'token_check_overflow',
      );
      return;
    }
    state.queue.push({ daemonId, msg, originWs, originStartedAt, bytes, receivedAt });
    state.queuedBytes += bytes;
  }

  private acceptDaemonHeartbeat(daemonId: string, daemon: DaemonConnection, msg: any): void {
    const current = this.daemons.get(daemonId);
    const cursor = this.daemonSeq.get(daemonId);
    if (!current || current.ws !== daemon.ws || current.registrationId !== daemon.registrationId || !cursor?.accepting) return;
    daemon.lastHeartbeatAt = Date.now();
    this.send(daemon.ws, { type: 'pong' });
    db.updateHeartbeat(this.controlPool, daemonId, daemon.registrationId).catch(console.error);
    const openCodeRuntime = sanitizeOpenCodeRuntimeTelemetry(msg.opencode_runtime);
    if (msg.cpu_pct !== undefined || openCodeRuntime) {
      const previous = this.daemonMetrics.get(daemonId);
      this.daemonMetrics.set(daemonId, {
        cpuPct: msg.cpu_pct ?? previous?.cpuPct ?? 0,
        memPct: msg.mem_pct ?? previous?.memPct ?? 0,
        diskPct: msg.disk_pct ?? previous?.diskPct ?? 0,
        updatedAt: Date.now(),
        openCodeRuntime: openCodeRuntime ?? previous?.openCodeRuntime,
      });
    }
    if (daemon.durableAck) {
      const { checkpoint, window } = daemon.durableAck;
      if (checkpoint.ackSeq > 0) this.sendDurableAck({
        daemonId, registrationId: daemon.registrationId, userId: daemon.userId,
        daemonGeneration: checkpoint.daemonGeneration,
      }, checkpoint, window);
      return;
    }
    if (cursor.persistedHigh > 0) this.send(daemon.ws, { type: 'event_ack', up_to_seq: cursor.persistedHigh });
    this.markPersisted(daemonId, msg.seq);
  }

  liveDaemonUpdater(host: string, owner: number) {
    const d = this.daemons.get(host);
    if (!d || d.userId !== owner || d.ws.readyState !== 1 ||
        (d.tokenJti && (!this.authLeases.isUsable(d.registrationId) || this.daemonRevocationGates.has(d.registrationId)))) return undefined;
    return { version: d.version ?? '', supported: !!d.supportsDaemonUpdate, instance: d.updateInstance ?? '' };
  }

  dispatchDaemonUpdate(host: string, owner: number): void {
    const d = this.daemons.get(host);
    if (!d?.supportsDaemonUpdate || d.userId !== owner || d.ws.readyState !== 1) return;
    if (d.updateQuery) { d.updateDirty = true; return }
    if (d.updatePoll) clearTimeout(d.updatePoll);
    d.updateQuery = true;
    const again = (delay = 3000) => {
      if (this.daemons.get(host) !== d || d.ws.readyState !== 1) return;
      d.updatePoll = setTimeout(() => this.dispatchDaemonUpdate(host,owner), delay);
      d.updatePoll.unref?.();
    };
    void latestJob(this.controlPool,host,owner,true,d.registrationId).then(job => {
      if (!job || this.daemons.get(host) !== d || d.ws.readyState !== 1) return;
      if (!this.liveDaemonUpdater(host,owner)) { again(); return; }
      const current = (d.version ?? '').replace(/^v/,'');
      const late = job.phase === 'needs_attention'
      // Confirmation can only inspect an existing journal. Never send a new
      // installation request to a host that needs operator attention.
      if (late && (job.detail !== 'restored_service_unhealthy' || job.source_instance === d.updateInstance ||
          job.source_version.replace(/^v/,'') !== current)) { d.updateProof = undefined; return }
      const confirm = late || job.source_instance !== d.updateInstance && (job.phase === 'verifying' && job.target_version.replace(/^v/,'') === current ||
        job.phase === 'restored' && job.source_version.replace(/^v/,'') === current);
      if (!confirm) d.updateProof = undefined;
      else if (d.updateProof?.id !== job.id || d.updateProof.phase !== job.phase)
        d.updateProof = {id:job.id, phase:job.phase, nonce:randomUUID()};
      this.send(d.ws,{update_challenge:d.updateProof?.nonce,type:confirm ? 'daemon_update_confirm' : 'daemon_update', request_id:job.id,
        target_version:job.target_version,source_version:job.source_version});
      again(late ? 30000 : 3000);
    }).catch(e => { console.error('[daemon-update] dispatch:', e); again() })
      .finally(() => { d.updateQuery = false; if (d.updateDirty) { d.updateDirty=false; this.dispatchDaemonUpdate(host,owner) } });
  }

  handleDaemonMessage(
    daemonId: string,
    msg: any,
    originWs?: WebSocket,
    originStartedAt?: number,
    revocationAdmitted = false,
    receivedAt: Date = new Date(),
  ): void {
    let originDaemon: DaemonConnection | undefined;
    if (originWs) {
      const daemon = this.daemons.get(daemonId);
      const cursor = this.daemonSeq.get(daemonId);
      if (!daemon || daemon.ws !== originWs || daemon.startedAt !== originStartedAt
        || !cursor || cursor.startedAt !== originStartedAt || !cursor.accepting) return;
      originDaemon = daemon;
    }
    if (!revocationAdmitted && originDaemon?.tokenJti
      && !this.authLeases.isUsable(originDaemon.registrationId)) {
      this.failClosedExpiredAuthLease(daemonId, originDaemon);
      return;
    }
    // A ping creates one shared per-generation revocation gate before any seq
    // admission. Messages arriving behind that check are replayed in arrival
    // order only on success; failure admits none and therefore leaves no gap.
    if (!revocationAdmitted && originDaemon?.tokenJti) {
      const pending = this.daemonRevocationGates.get(originDaemon.registrationId);
      if (pending || (msg.type === 'ping' && this.authLeases.shouldRefresh(originDaemon.registrationId))) {
        const gate = pending ?? this.startDaemonRevocationGate(daemonId, originDaemon);
        this.enqueueDaemonRevocationGate(
          daemonId, originDaemon, gate, msg, originWs!, originStartedAt, receivedAt,
        );
        return;
      }
    }
    if(msg.type===challengeType){
      if(originDaemon?.tokenJti && originDaemon.ws===originWs)this.reviewChallenges.receive(originDaemon.registrationId,msg)
      return
    }
    if(msg.type===resultType){
      if(originDaemon)this.hostChecks.receive(originDaemon.registrationId,msg)
      return
    }
    if(msg.type==='team_sync_paused'){
      const host=this.daemons.get(daemonId)
      if(host?.userId&&host.ws===originWs&&host.collaborationCapabilities.includes('team_sync_pause_v1')
        &&normalizeSessionId(msg.request_id)&&normalizeSessionId(msg.session_id)
        &&(msg.ok===true || (msg.ok===false && msg.paused===false))){
        const user=host.userId
        void confirmTeamPause(this.controlPool,user,daemonId,msg.session_id,msg.request_id,msg.ok)
          .then(async changed=>{if(changed)await this.broadcastQuotaStatus(user)}).catch(console.error)
      }
      return
    }
    if (msg.type === 'session_sync_admit' || msg.type === 'session_sync_detached' || msg.type === 'session_sync_retire') {
      const host = this.daemons.get(daemonId)
      if (!host?.supportsSessionSync || !host.userId || host.ws!==originWs || !normalizeSessionId(msg.request_id)
        || !normalizeSessionId(msg.session_id)) return
      const user = host.userId
      if (msg.type === 'session_sync_retire') {
        void this.controlPool.query(`DELETE FROM session_sync_admissions WHERE user_id=$1
          AND daemon_id=$2 AND session_id=$3 AND registration_id=$4 AND state='pending'`,
          [user,daemonId,msg.session_id,host.registrationId])
          .then(()=>this.broadcastQuotaStatus(user)).catch(console.error)
        return
      }
      if (msg.type === 'session_sync_detached') {
        const call = this.syncStops.get(msg.request_id)
        if (call && call.daemon===host && call.user===user && call.session===msg.session_id) call.finish(msg.ok===true)
        else if (msg.ok===true) void this.settleSyncStop(user,host,msg.session_id,msg.request_id).catch(console.error)
        else if (msg.ok===false) {
          // Fail the remote wait promptly. Keep the ticket for a reconnect
          // probe, since the daemon may have detached before its drain failed.
          void this.controlPool.query(`UPDATE team_private_command_outbox SET state='expired'
            WHERE owner_user_id=$1 AND daemon_id=$2 AND session_id=$3 AND request_id=$4
              AND command->>'type'='session_sync_detach' AND command->>'registration_id'=$5`,
            [user,daemonId,msg.session_id,msg.request_id,host.registrationId]).catch(console.error)
        }
        return
      }
      const respond = (decision:string) => {
        if (this.daemons.get(daemonId)===host) this.send(host.ws,{
          type:'session_sync_decision', session_id:msg.session_id,request_id:msg.request_id,decision,
        })
      }
      void admitLocalSync(this.controlPool,user,daemonId,msg.session_id,host.registrationId,msg.active!==false)
        .then(decision=>{
          respond(decision)
          if (decision==='allowed') void this.broadcastQuotaStatus(user).catch(console.error)
        },()=>respond('unavailable'))
      return
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('session_sync_')) return;
    if (msg.type === 'usage_sync_chunk') {
      const sync=originDaemon?.usageSync
      if (sync && originWs) {
        void this.durableIngress.acceptUsage(sync,msg).then(ack=>{
          if (ack && this.daemons.get(daemonId)?.usageSync===sync) this.send(originWs,ack)
        }).catch(() => console.warn('[usage-sync] shadow replacement withheld'))
      }
      return
    }
    if (msg.type === 'daemon_update_status') {
      const terminal = msg.phase === 'succeeded' || msg.phase === 'rolled_back';
      const proof = originDaemon?.updateProof;
      const verified = !!proof && proof.id === msg.request_id && proof.nonce === msg.update_challenge &&
        (msg.phase === 'succeeded' ? proof.phase === 'verifying' : ['restored','needs_attention'].includes(proof.phase));
      if (originDaemon?.supportsDaemonUpdate && originDaemon.userId && (!terminal || verified))
        void applyReceipt(this.controlPool,daemonId,originDaemon.userId,{version:originDaemon.version ?? '',instance:originDaemon.updateInstance!, registration:originDaemon.registrationId},msg,
            verified && proof?.phase === 'needs_attention' && msg.phase === 'rolled_back')
          .catch(e => console.error('[daemon-update] receipt:',e));
      return;
    }
    msg = sanitizeJSONBPayload(msg);
    if (msg.type === 'user_message_receipt') {
      logMessageReceipt(this.daemons.get(daemonId)?.userId ?? null, daemonId, msg);
    }
    if (this.writeTokenUsageFacts
      && msg.type === 'agent_text'
      && msg.usage != null
      && (!Number.isSafeInteger(msg.seq) || msg.seq <= 0)) {
      this.sendRetryableDisconnect(daemonId, 'token_usage_requires_seq', 5_000);
      return;
    }
    const policy = classifyDaemonEvent(msg);
    const documentArtifact = isSessionDocumentArtifactEvent(String(msg.type ?? ''));
    let durableIngressOwnsAck = false;
    if (documentArtifact && this.sessionDocumentsMode === 'shadow' && this.sessionDocumentShadow) {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      if (msg.seq && daemon) {
        const target: IngressTarget = {
          daemonId,
          registrationId: daemon.registrationId,
          userId: daemon.userId,
          daemonGeneration: Math.max(0, Number(daemon.startedAt) || 0),
        };
        // Persist only a transport receipt. The document body and capture
        // metadata are deliberately excluded from the durable envelope while
        // the normal checkpoint remains contiguous across shadow records.
        const receiptPayload = {
          type: String(msg.type ?? ''),
          session_id: normalizeSessionId(msg.session_id),
          event_id: typeof msg.event_id === 'string' ? msg.event_id : undefined,
          seq: msg.seq,
        };
        const accepted = this.durableIngress.accept(target, receiptPayload, {}, { receiptOnly: true });
        if (accepted.kind === 'backpressured') {
          this.sendDurableFlowControl(target, accepted.state);
          if (accepted.state.reason !== 'event_too_large') {
            this.disconnectDurableIngress(target, accepted.state.reason, accepted.state.retryAfterMs);
          }
          return;
        }
      }
      void this.sessionDocumentShadow.materialize({
        inboxId: 0,
        userId: daemon?.userId ?? null,
        daemonId,
        daemonGeneration: Math.max(0, Number(daemon?.startedAt) || 0),
        sessionId: normalizeSessionId(msg.session_id),
        eventType: String(msg.type ?? ''),
        payload: msg,
        receivedAt,
        context: this.materializationContext(daemonId, msg),
      }).catch((error) => {
        console.warn('[session-document] shadow record rejected', {
          recordType: String(msg.type ?? ''),
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
      return;
    }
    if (msg.seq) {
      try {
        this.observeIngressClass?.(daemonId, policy.priority);
      } catch (e) {
        console.error('observe ingress class:', e);
      }
      // Durable ingress takes ownership before the legacy in-flight cursor and
      // persist-and-effect path. This is deliberately an early return: running
      // both paths would produce two independent persistence/ack side effects.
      if (this.durableIngressEnabledFor(daemonId)) {
        const daemon = originDaemon ?? this.daemons.get(daemonId);
        if (daemon) {
          const target: IngressTarget = {
            daemonId,
            registrationId: daemon.registrationId,
            userId: daemon.userId,
            daemonGeneration: Math.max(0, Number(daemon.startedAt) || 0),
          };
          const accepted = this.durableIngress.accept(
            target, msg, this.materializationContext(daemonId, msg),
          );
          if (accepted.kind === 'accepted') {
            durableIngressOwnsAck = true;
            if (policy.durable) return;
          }
          if (accepted.kind === 'backpressured') {
            this.sendDurableFlowControl(target, accepted.state);
            if (accepted.state.reason !== 'event_too_large') {
              this.disconnectDurableIngress(
                target, accepted.state.reason, accepted.state.retryAfterMs,
              );
            }
            return;
          }
        }
      }
    }
    // Never let an unsupported document body fall through to ordinary event
    // persistence, replay, exports, or broadcasts. A sequenced record is a
    // terminal no-op on a legacy/disabled Relay so later traffic can advance.
    if (documentArtifact) {
      if (msg.seq && !durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    // At-least-once dedup keyed on the *persisted* water-mark: a seq at or below
    // it has already been durably stored, so a reconnect replay of it is a
    // duplicate — drop it. A seq above the mark (received before but its persist
    // failed, or genuinely new) is (re)processed; the events.event_hash unique
    // index independently prevents duplicate DB rows. The mark advances only via
    // markPersisted (after the DB write), never synchronously on receipt.
    let messageState: DaemonSeqState | undefined;
    if (msg.seq && !durableIngressOwnsAck) {
      const st = this.daemonSeq.get(daemonId);
      if (st) {
        if (msg.seq <= st.persistedHigh) return;
        if (st.inflight.has(msg.seq)) return;
        // Establish the contiguity floor from the FIRST seq seen on a fresh entry
        // (set synchronously, in receive order, so it's the lowest). This covers
        // legacy daemons that don't report acked_seq and any daemon that replays
        // only its unacked tail (seq > 1) — without it the mark would stall on the
        // phantom gap below that tail. Guarded by baselineSet so a burst arriving
        // before the first persist can't mis-floor past an unpersisted seq.
        if (!st.baselineSet) { st.persistedHigh = msg.seq - 1; st.baselineSet = true; }
        st.inflight.add(msg.seq);
        messageState = st;
      }
    }

    if (msg.type === 'ping') {
      const daemon = this.daemons.get(daemonId);
      if (daemon) this.acceptDaemonHeartbeat(daemonId, daemon, msg);
      return;
    }

    if (msg.type === 'daemon_shutdown') {
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      this.finalizeDaemonShutdown(daemonId);
      return;
    }

    // Read-only session transcript brokerage. This is control-plane traffic:
    // it is never inserted into events or broadcast into either session. The
    // caller identity comes only from the authenticated daemon connection.
    if (msg.type === 'session_history_read') {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      if (!daemon || !originWs) return;
      const requestId = typeof msg.request_id === 'string'
        ? msg.request_id.slice(0, 128)
        : undefined;
      if (!this.sessionHistoryReadBroker) {
        this.send(originWs, {
          type: 'session_history_read_error',
          ...(requestId ? { request_id: requestId } : {}),
          code: 'feature_disabled',
        });
        return;
      }
      void handleSessionHistoryReadMessage(
        this.sessionHistoryReadBroker,
        { userId: daemon.userId, daemonId },
        msg,
        (payload) => {
          if (this.daemons.get(daemonId) === daemon && originWs.readyState === originWs.OPEN
            && (!daemon.tokenJti || this.authLeases.isUsable(daemon.registrationId))) originWs.send(payload);
        },
      ).catch((error) => this.logBestEffortFailure?.('session_history_read', error));
      return;
    }

    // Agent MCP grant brokerage: control-plane only, derived entirely from
    // the authenticated daemon connection; never persisted to events.
    if (msg.type === 'memory_mcp_grant') {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      const broker = this.memoryMcpGrantBroker;
      if (!daemon || !broker || !originWs) return;
      void handleMemoryMcpGrantMessage(
        broker, daemon, msg, (payload) => { if (originWs.readyState === originWs.OPEN) originWs.send(payload) },
      ).catch((error) => this.logBestEffortFailure?.('memory_mcp_grant', error));
      return;
    }

    // Handle cancel_takeover: old daemon confirms it has stopped
    // Phase 2 session-bound context grant brokerage: same control-plane
    // rules as memory_mcp_grant — identity from the authenticated daemon,
    // session ownership verified inside the broker's SQL boundary.
    if (msg.type === 'memory_context_grant') {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      const broker = this.memoryContextGrantBroker;
      if (!daemon || !originWs) return;
      void handleMemoryContextGrantMessage(
        broker, daemon, msg, (payload) => { if (originWs.readyState === originWs.OPEN) originWs.send(payload) },
      ).catch(() => undefined);
      return;
    }

    // Phase 4 least-privilege source-sync grant brokerage: identity derives
    // from the authenticated daemon; the payload may never carry repository
    // content, paths, or commit facts (strict request allowlist).
    if (msg.type === 'memory_codegraph_grant') {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      const broker = this.memoryCodegraphGrantBroker;
      if (!daemon || !broker || !originWs) return;
      void handleMemoryCodegraphGrantMessage(
        broker, daemon, msg, (payload) => { if (originWs.readyState === originWs.OPEN) originWs.send(payload) },
      ).catch(() => undefined);
      return;
    }

    // Two-phase managed-session registration ack (Phase 2): durable session
    // row first, then a bounded ready ack. Never an authorization token.
    if (msg.type === 'session_registration') {
      const daemon = originDaemon ?? this.daemons.get(daemonId);
      if (!daemon || daemon.userId === null || !originWs) return;
      void handleSessionRegistrationMessage(
        { pool: this.controlPool, reportError: error => this.logBestEffortFailure('session_registration', error) }, { userId: daemon.userId, daemonId }, msg,
        (payload) => { if (originWs.readyState === originWs.OPEN) originWs.send(payload) },
      ).catch(error => this.logBestEffortFailure('session_registration_reply', error));
      return;
    }

    if (msg.type === 'cancel_takeover') {
      const takeover = this.takeoverTimers.get(daemonId);
      if (takeover) {
        clearTimeout(takeover.timer);
        this.takeoverTimers.delete(daemonId);
        console.log(`[router] takeover cancelled by ${daemonId} — new daemon ${takeover.newDaemonId} accepted immediately`);
      }
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }

    const sessionId = normalizeSessionId(msg.session_id);
    if (sessionId && msg.type === 'generate_title_request') {
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      void this.authorizeEphemeralTitleSession(daemonId, sessionId, 'generate_title_request').then((allowed) => {
        if (!allowed) return;
        this.runEphemeralTitleEffect(
          daemonId, msg, 'user', (input) => this.generateSessionTitleDelivery(input),
        );
      }).catch((error) => this.logBestEffortFailure('generate_title_request authorization', error));
      return;
    }
    if (sessionId && msg.type === 'generate_subagent_title_request') {
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      void this.authorizeEphemeralTitleSession(daemonId, sessionId, 'generate_subagent_title_request').then((allowed) => {
        if (!allowed) return;
        this.runEphemeralTitleEffect(
          daemonId, msg, 'session', (input) => this.generateSubagentTitleDelivery(input),
        );
      }).catch((error) => this.logBestEffortFailure('generate_subagent_title_request authorization', error));
      return;
    }
    if (sessionId && msg.type === 'session_title_update') {
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      const sender = this.daemons.get(daemonId);
      const { title_attempt: attempt, ...publicTitle } = msg;
      void this.authorizeEphemeralTitleSession(daemonId, sessionId, 'session_title_update').then(async (allowed) => {
        if (!sender || this.daemons.get(daemonId) !== sender) return;
        if (!allowed) {
          // An identical private signal for missing, retired and foreign ids.
          // Do not reveal existence, owner, canonical id or tombstone state.
          if (typeof attempt === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(attempt)) {
            this.send(sender.ws, { type: 'session_title_deferred', session_id: sessionId, request_id: attempt });
          }
          return;
        }
        if (msg.title_source === 'codex-desktop') {
          if (typeof msg.title !== 'string' || typeof msg.title_updated_at !== 'string' ||
            !await db.updateCodexDesktopTitle(this.pool, sessionId, msg.title, msg.title_updated_at)) return;
        } else if (['codex', 'claude-code', 'claude-code-manual'].includes(msg.title_source)) {
          if (typeof msg.title !== 'string' || !msg.title.trim()) return;
          if (!await db.updateNativeCLITitle(this.pool, sessionId, msg.title, msg.title_source, msg.title_updated_at)) return;
        } else {
          const result = await this.pool.query(
            `UPDATE sessions SET title = $1
             WHERE session_id = $2 AND COALESCE(title_source, '') NOT IN ('manual', 'codex-desktop', 'codex', 'claude-code', 'claude-code-manual')
               AND (title LIKE 'Terminal Session-%' OR title IS NULL OR BTRIM(title) = '')`,
            [String(msg.title ?? ''), sessionId],
          );
          if (!(result.rowCount ?? 0)) return;
        }
        this.deliverMaterializedEvent({
          eventId: null,
          userId: sender.userId ?? null,
          audience: 'user',
          sessionId,
          requestId: typeof msg.request_id === 'string' ? msg.request_id : null,
          ordinal: 0,
          deliveryKey: `ephemeral:${daemonId}:${String(msg.seq ?? '')}:session_title_update`,
          type: 'session_title_update',
          payload: publicTitle,
        });
      }).catch((error) => this.logBestEffortFailure('session_title_update authorization', error));
      return;
    }
    if (msg.type === 'codex_rate_limits_changed') {
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      const daemon = this.daemons.get(daemonId);
      void (sessionId ? this.authorizeEphemeralTitleSession(daemonId, sessionId, 'codex_rate_limits_changed') : Promise.resolve(true)).then(allowed => {
        if (!allowed || !daemon?.userId || this.daemons.get(daemonId) !== daemon) return;
        this.broadcastToUser(daemon.userId, { type: 'codex_rate_limits_changed',
          ...(sessionId ? {session_id:sessionId} : {codex_home_id:msg.codex_home_id}), daemon_id: daemonId, resync: msg.resync === true });
      }).catch(error => this.logBestEffortFailure('quota invalidation authorization', error));
      return;
    }
    if (msg.type === 'invocation_result') {
      const pending = this.invocationRequests.get(msg.request_id);
      const daemon = this.daemons.get(daemonId);
      if (pending && pending.daemonId === daemonId && pending.daemonWs === daemon?.ws && pending.sessionId === (sessionId ?? '') && !pending.reply) {
        const client = this.clients.get(pending.client);
        if (client && daemon && this.sameUser(client.userId, daemon.userId)) {
          clearTimeout(pending.timer);
          pending.reply = pending.sessionId === ''
            ? { type: 'invocation_result', daemon_id: daemonId, request_id: pending.requestId,
                ...(msg.error ? {error: ['quota_unavailable','quota_credentials_unavailable','quota_authentication_required','quota_account_changed','busy','invalid_request','request_id_conflict','quota_reset_unavailable','quota_reset_unknown','quota_reset_unsupported'].includes(msg.error) ? msg.error : 'quota_unavailable'} : {
                  invocation: pending.hostQuotaKind === 'history' ? sanitizeCodexHistory(msg.invocation, pending.historyScope) :
                    pending.hostQuotaKind === 'reset' ? sanitizeQuotaReset(msg.invocation) : pending.hostQuotaKind === 'codex' ? sanitizeCodexQuota(msg.invocation) : { kind: msg.invocation?.kind, scope_id: msg.invocation?.scope_id,
                    ...(msg.invocation?.status === 'unsupported' && msg.invocation?.binding_required === true ? {binding_required:true} : {}),
                    observed_at: msg.invocation?.observed_at, status: msg.invocation?.status, level: msg.invocation?.level, reset_supported:msg.invocation?.reset_supported===true,reset_cards:sanitizeZcodeResetCards(msg.invocation?.reset_cards),
                    windows: Array.isArray(msg.invocation?.windows) ? msg.invocation.windows.slice(0,2).map((w:any)=>({id:w.id,remaining_percent:w.remaining_percent,resets_at:w.resets_at})) : [] },
                }) }
            : { ...msg, request_id: pending.requestId };
          this.send(pending.client, pending.reply);
          pending.timer = setTimeout(() => this.invocationRequests.delete(msg.request_id), 60_000);
          pending.timer.unref?.();
        }
      }
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    if (msg.type === 'session_adoption_result') {
      void this.deliverAdoptionResult(daemonId, msg);
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    if (msg.type === 'computer_use_report') {
      const pending = this.computerUseRequests.get(msg.request_id);
      const daemon = this.daemons.get(daemonId);
      if (pending && daemon && pending.daemonId === daemonId && pending.daemonWs === daemon.ws
        && pending.sessionId === msg.session_id && pending.userId === daemon.userId
        && this.clients.get(pending.client)?.userId === pending.userId) {
        clearTimeout(pending.timer);
        this.computerUseRequests.delete(msg.request_id);
        const report = computerUseReport(msg.computer_use_report);
        const reason = msg.reason === 'runtime_not_attached' || msg.reason === 'busy' ? msg.reason : 'unavailable'
        this.send(pending.client, { type: 'computer_use_report', session_id: pending.sessionId,
          request_id: pending.requestId, ...(report ? { computer_use_report: report } : { reason }) });
      }
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    if (msg.type === 'session_document_resolved') {
      const pending = this.documentRequests.get(msg.request_id);
      const daemon = this.daemons.get(daemonId);
      if (pending && pending.daemonId === daemonId && pending.daemonWs === daemon?.ws) {
        clearTimeout(pending.timer); this.documentRequests.delete(msg.request_id);
        const client = this.clients.get(pending.client);
        if (client && daemon && this.sameUser(client.userId, daemon.userId)) {
          this.send(pending.client, { type: 'session_document_resolved', request_id: pending.requestId,
            session_id: pending.sessionId, document_id: msg.document_id, version_id: msg.version_id, reason: msg.reason });
        }
      }
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    if (!sessionId) {
      if (msg.type === 'session_create_failed') {
        this.persistAndAck(daemonId, msg.seq, '', msg.type, msg, messageState, receivedAt);
        return;
      }
      if (msg.type === 'directory_result') {
        const pending = this.directoryRequests.get(msg.request_id);
        const daemon = this.daemons.get(daemonId);
        if (pending && pending.daemonId === daemonId && pending.daemonWs === daemon?.ws) {
          clearTimeout(pending.timer);
          this.directoryRequests.delete(msg.request_id);
          const client = this.clients.get(pending.client);
          if (client && daemon && this.sameUser(client.userId, daemon.userId)) {
            this.send(pending.client, { ...msg, daemon_id: daemonId, request_id: pending.requestId });
          }
        }
        if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
        return;
      }
      // Host-level selector responses have no session_id; request_id lets the
      // originating dialog correlate the broadcast response.
      if (msg.type === 'model_list' || msg.type === 'codex_home_list') {
        const daemon = this.daemons.get(daemonId);
        if (daemon?.userId) this.broadcastToUser(daemon.userId, { ...msg, daemon_id: daemonId });
        this.markPersisted(daemonId, msg.seq);
        return;
      }
      if (msg.type === 'error') {
        const pendingClient = this.pendingSessionCreate.get(daemonId);
        if (pendingClient && pendingClient.readyState === 1) {
          this.send(pendingClient, msg);
        }
      }
      // upgrade_result: broadcast to same-user clients (no session_id)
      if (msg.type === 'upgrade_result') {
        const d = this.daemons.get(daemonId);
        const uid = d?.userId ?? null;
        for (const [clientWs, client] of this.clients) {
          if (clientWs.readyState === 1 && this.sameUser(client.userId, uid)) this.send(clientWs, msg);
        }
      }
      // These control/forward messages aren't persisted; ack the seq immediately
      // (no-op if they carry none) so the daemon's buffer can't stall on them.
      if (!durableIngressOwnsAck) this.markPersisted(daemonId, msg.seq);
      return;
    }
    this.persistAndAck(daemonId, msg.seq, sessionId, msg.type, msg, messageState, receivedAt);
  }

  private async routeAdoption(client: WebSocket, userId: number | null, msg: any): Promise<void> {
    const base = { type: 'session_adoption_result', session_id: msg.session_id, request_id: msg.request_id };
    const reject = (error: string) => this.send(client, { ...base, error });
    if (!userId) return reject('forbidden');
    if (!validAdoptionCommand(msg)) return reject('invalid_request');
    try {
      await db.withSessionMaterializationFence(this.controlPool, msg.session_id, async sql => {
        const target = await adoptionTarget(sql, userId, msg.session_id, msg.type === 'session_adopt_status');
        if (!target.daemonId) return reject(target.error || 'forbidden');
        const daemonId = target.daemonId;
        const daemon = this.daemons.get(daemonId);
        if (this.clients.get(client)?.userId !== userId) return;
        if (!daemon || daemon.ws.readyState !== 1 || daemon.userId !== userId) return reject('daemon_offline');
        if (daemon.tokenJti && !this.authLeases.isUsable(daemon.registrationId)) return reject('forbidden');
        if (!daemon.supportsSessionAdoption) return reject('daemon_upgrade_required');
        if (!this.adoptionStartsEnabled && msg.type === 'session_adopt') return reject('remote_start_paused');
        if (this.adoptionRequests.size >= 512 || [...this.adoptionRequests.values()].filter(p => p.client === client).length >= 4) return reject('busy');
        const id = randomUUID();
        const timer = setTimeout(() => {
          this.adoptionRequests.delete(id);
          if (this.clients.get(client)?.userId === userId) reject('unverified');
        }, 15000);
        timer.unref?.();
        this.adoptionRequests.set(id, { client, userId, daemonId, daemonWs: daemon.ws, sessionId:msg.session_id,
          operationId: msg.operation_id, requestId:msg.request_id, timer });
        this.send(daemon.ws, { ...msg, request_id: id, ...(msg.type === 'session_adopt' ? { adoption_request_id:msg.request_id } : {}) });
      });
    } catch { reject('unverified'); }
  }

  private async deliverAdoptionResult(daemonId: string, msg: any): Promise<void> {
    const pending = this.adoptionRequests.get(msg.request_id);
    if (!pending || pending.daemonId !== daemonId || this.daemons.get(daemonId)?.ws !== pending.daemonWs
      || msg.session_id !== pending.sessionId) return;
    clearTimeout(pending.timer);
    this.adoptionRequests.delete(msg.request_id);
    const deliver = (body: Record<string, unknown>) => {
      if (this.clients.get(pending.client)?.userId === pending.userId && this.daemons.get(daemonId)?.ws === pending.daemonWs)
        this.send(pending.client, {type:'session_adoption_result', request_id:pending.requestId, session_id:pending.sessionId, ...body});
    };
    try {
      await db.withSessionMaterializationFence(this.controlPool, pending.sessionId, async sql => {
        const target = await adoptionTarget(sql, pending.userId, pending.sessionId, true);
        if (target.daemonId !== daemonId) return deliver({error:'forbidden'});
        const adoption = publicAdoption(msg.adoption, pending.sessionId);
        if (!adoption || (pending.operationId && pending.operationId !== adoption.operation_id))
          return deliver({error:msg.error === 'invalid_request' ? 'invalid_request' : 'unverified'});
        if (this.adoptionStartsEnabled) deliver({adoption});
        else deliver({adoption:{...adoption, start_enabled:false,
          allowed_actions:adoption.allowed_actions.filter(action => action === 'cancel')}});
      });
    } catch { deliver({error:'unverified'}); }
  }

  private syncStops = new Map<string, {
    daemon: DaemonConnection; session: string; user: number
    finish: (ok: boolean) => void
  }>();

  private async settleSyncStop(user:number,daemon:DaemonConnection,session:string,receipt:string) {
    const at=await confirmSessionSyncStop(this.controlPool,user,daemon.daemonId,session,receipt,daemon.registrationId)
    return at ? this.notifySyncStopped(user,session,at) : null
  }

  private async notifySyncStopped(user:number,session:string,at:Date) {
    const result={session_id:session,sync_stopped_at:at}
    this.sessionToDaemon.delete(session)
    for (const c of this.clients.values()) {
      if (c.userId===user && !c.queueDispatch && c.ws.readyState===1) {
        this.send(c.ws,{type:'session_sync_stopped',...result})
      }
    }
    await this.broadcastQuotaStatus(user).catch(console.error)
    return result
  }

  private async syncCommand(client: ClientConnection, msg: any): Promise<void> {
    const user = client.userId
    const request = normalizeSessionId(msg.request_id)
    const reply = (result: object) => {
      if (this.clients.get(client.ws) === client) this.send(client.ws, {
        type: msg.type + '_result', request_id: request, ...result,
      })
    }
    if (!user || !request) return reply({ok:false})
    try {
      const items = await readSessionSync(this.controlPool,user,this.heartbeatTimeoutMs)
      if (this.clients.get(client.ws)!==client) return
      if (msg.type==='session_sync_list') return reply({ok:true,items})
      if (isAppReviewDemoSession(msg.session_id)) return reply({ok:false})
      const item = items.find(s => s.session_id===msg.session_id && s.can_stop)
      if (!item) {
        const policy = typeof msg.session_id==='string' ? await db.getSessionRuntimePolicy(this.controlPool,msg.session_id,user) : null
        return reply(policy?.syncStoppedAt ? {ok:true,session_id:msg.session_id,sync_stopped_at:policy.syncStoppedAt} : {ok:false})
      }
      const daemon = this.daemons.get(item.daemon_id)
      const receipt = randomUUID()
      const prepared = await prepareSyncStop(this.controlPool,user,item.daemon_id,item.session_id,
        receipt,daemon?.registrationId,this.heartbeatTimeoutMs)
      if (!prepared) return reply({ok:false})
      if (!prepared.local) {
        const at = await waitForRemoteSyncStop(this.controlPool,user,item.daemon_id,item.session_id,receipt)
        if (!at) return reply({ok:false})
        return reply({ok:true,...await this.notifySyncStopped(user,item.session_id,at)})
      }
      if (!daemon?.supportsSessionSync || daemon.userId!==user || daemon.ws.readyState!==1 ||
          this.daemons.get(item.daemon_id)!==daemon || this.clients.get(client.ws)!==client) return reply({ok:false})
      const ok = await new Promise<boolean>(resolve=>{
        const finish = (value:boolean) => {
          clearTimeout(timer)
          this.syncStops.delete(receipt)
          resolve(value)
        }
        const timer = setTimeout(()=>finish(false),stopTimeoutMs)
        timer.unref()
        this.syncStops.set(receipt,{daemon,session:item.session_id,user,finish})
        this.send(daemon.ws,{type:'session_sync_detach',session_id:item.session_id,request_id:receipt})
      })
      if (!ok) return reply({ok:false})
      const result = await this.settleSyncStop(user,daemon,item.session_id,receipt)
      reply(result ? {ok:true,...result} : {ok:false})
    } catch { reply({ok:false}) }
  }

  async handleClientMessage(clientWs: WebSocket, msg: any): Promise<void> {
    if (msg?.type===probeType||msg?.type===resultType||msg?.type===deliveryType||msg?.type===challengeType||msg?.type===answerType||msg?.type==='pilot_review_delivery_v1')return
    if (msg?.type === 'user_message') {
      // Dispatch flags are set only after the queue has made a durable claim.
      if ('queue_dispatch' in msg || 'queue_steer' in msg || 'queue_turn_id' in msg) {
        this.send(clientWs, { type: 'user_message_nack', session_id: msg.session_id,
          msg_id: msg.msg_id, request_id: msg.request_id ?? msg.msg_id, reason: 'invalid_request' });
        return;
      }
      return this.routeUserMessage(clientWs, msg);
    }
    return this.handleClientMessageLogged(clientWs, msg);
  }

  private async routeUserMessage(clientWs: WebSocket, msg: any): Promise<void> {
    return this.messageRequestLog.run(clientWs, this.clients.get(clientWs)?.userId ?? null, msg,
      () => this.handleClientMessageLogged(clientWs, msg));
  }

  private async handleClientMessageLogged(clientWs: WebSocket, msg: any): Promise<void> {
    // These privileged operations are exclusively emitted from an admitted durable job.
    if (typeof msg.type === 'string' && msg.type.startsWith('daemon_update')) return;
    const client = this.clients.get(clientWs);
    if (!client) return;
    if (msg && typeof msg==='object') {
      for(const k of Object.keys(msg))if(k.toLowerCase()==='pilot_ticket')delete msg[k]
    }
    if (msg.type === 'session_create_status' || msg.type === 'session_create_result') {
      const { request_id: requestId, daemon_id: daemonId } = msg;
      const user = client.userId;
      if (typeof requestId !== 'string' || !requestId || requestId.length > 64
          || typeof daemonId !== 'string' || !daemonId || user === null) return;
      const scoped = enrolled(user);
      const revision = scoped ? createLookupRevision(user, daemonId) : null;
      if (scoped && (!revision || msg.session_id !== undefined)) {
        return this.sessionPolicyFailure(clientWs, msg, 'denied');
      }
      const result = await readSessionCreateResult(this.pool, {
        userId: user, daemonId, requestId, projectId: msg.project_id ?? null, reviewOnly: scoped,
      });
      if (this.clients.get(clientWs) !== client) return;
      if (scoped && (revision !== createLookupRevision(user, daemonId) || !result ||
          result.reason === 'quota_reservation_binding_conflict')) {
        return this.sessionPolicyFailure(clientWs, msg, 'denied');
      }
      this.send(clientWs, result ?? {
        type: 'session_create_pending', request_id: requestId, daemon_id: daemonId, reason: 'request_unknown', retryable: true,
      });
      return;
    }
    if (enrolled(client.userId) && pilotCapability(msg)) {
      const user = client.userId
      const policy = typeof msg.session_id === 'string'
        ? await db.getSessionRuntimePolicy(this.controlPool, msg.session_id, user).catch(() => null) : null
      if (process.env.POCKETCTL_PILOT_TICKETS && policy?.daemonId===process.env.POCKETCTL_PILOT_DAEMON &&
          ((msg.type==='message_queue' && msg.action!=='read') || String(msg.type).startsWith('message_queue_') ||
           (pilotCapability(msg)==='approval' && (msg.type!=='approval_response' || !['reject','cancel'].includes(msg.action) || msg.approved))))
        return this.sessionPolicyFailure(clientWs,msg,'denied')
      if (!canSend(user, msg, policy, msg.daemon_id)
          || (policy && await isCollaborationManagedSession(this.controlPool, user, msg.session_id).catch(() => true))) {
        return this.sessionPolicyFailure(clientWs, msg, 'denied')
      }
      if (this.clients.get(clientWs) !== client) return
    }
    if ((msg.type === 'set_locale' || msg.type === 'replay') && msg.input_receipt_v2 === true)
      client.inputReceiptV2 = true
    if (msg.type==='session_sync_list' || msg.type==='session_sync_stop') return this.syncCommand(client,msg);
    if (typeof msg.type==='string' && msg.type.startsWith('session_sync_')) return;
    // Deletion retries authenticate against the checkpoint or receipt after the session becomes invisible.
    if (msg.type === 'session_delete') {
      const sessionId = msg.session_id;
      if (typeof sessionId !== 'string' || !sessionId) { this.send(clientWs, { type: 'error', error: 'session_id required' }); return; }
      if (client.userId === null) {
        this.send(clientWs, { type: 'error', session_id: sessionId, error: 'forbidden' });
        return;
      }
      try {
        const accepted = await acceptOwnedSessionDeletion(this.controlPool, client.userId, sessionId, {
          usageFactsAuthoritative: this.tokenUsageFactsAuthoritative,
          writeUsageFacts: this.writeTokenUsageFacts,
          extensionMode: this.extensionJournalSink === null ? 'off' : 'enabled',
        });
        if (!accepted) {
          this.send(clientWs, { type: 'error', session_id: sessionId, error: 'session not found or not owned' });
          return;
        }
        this.sessionToDaemon.delete(sessionId);
        for (const [ws, c] of this.clients) {
          if (ws.readyState === 1 && this.sameUser(c.userId, client.userId)) {
            c.subscribedSessions.delete(sessionId);
            this.send(ws, { type: 'session_deleted', session_id: sessionId });
          }
        }
      } catch (error) {
        console.error('[router] session delete failed', { errorName: error instanceof Error ? error.name : 'unknown' });
        this.send(clientWs, { type: 'error', session_id: sessionId, error: 'session delete unavailable' });
      }
      return;
    }

    if (adoptionCommands.has(msg.type)) return this.routeAdoption(clientWs, client.userId, msg);
    if (msg.type === 'session_adoption_result') return;
    if (['read_zcode_quota','read_codex_reset_history','read_codex_host_rate_limits','consume_codex_reset_credit','consume_selected_codex_reset_credit','consume_zcode_reset_credit','read_quota_reset_result'].includes(msg.type)) {
      const resetCommand=['consume_codex_reset_credit','consume_selected_codex_reset_credit','consume_zcode_reset_credit','read_quota_reset_result'].includes(msg.type);
      const history = msg.type === 'read_codex_reset_history';
      const codexCommand = history || ['read_codex_host_rate_limits','consume_codex_reset_credit','consume_selected_codex_reset_credit'].includes(msg.type);
      const reject = (error:string) => this.send(clientWs, {type:'invocation_result',request_id:msg.request_id,daemon_id:msg.daemon_id,error});
      if (client.userId == null) { reject('forbidden'); return; }
      if (typeof msg.daemon_id !== 'string' || !msg.daemon_id || msg.daemon_id.length > 256
        || typeof msg.request_id !== 'string' || !msg.request_id || msg.request_id.length > 128
        || msg.session_id != null || (codexCommand && msg.codex_home_id != null && (typeof msg.codex_home_id !== 'string' || (msg.codex_home_id !== '' && !/^codex-home-[a-f0-9]{24}$/.test(msg.codex_home_id))))) { reject('invalid_request'); return; }
      const targeted = msg.type === "consume_selected_codex_reset_credit";
      if (targeted && (typeof msg.card_ref !== "string" || !/^[a-f0-9]{64}$/.test(msg.card_ref))) { reject("invalid_request"); return; }
      if (history && (typeof msg.quota_scope_id !== 'string' || !/^[a-f0-9]{32}$/.test(msg.quota_scope_id))) {
        reject('invalid_request'); return;
      }
      if(resetCommand&&(typeof msg.quota_scope_id!=='string'||!/^[a-f0-9]{32}$/.test(msg.quota_scope_id)||typeof msg.idempotency_key!=='string'||!/^[A-Za-z0-9_-]{16,64}$/.test(msg.idempotency_key)||(msg.type==='consume_zcode_reset_credit'&&!['FIVE_HOUR','WEEK'].includes(msg.reset_type)))){reject('invalid_request');return;}
      const daemon=this.daemons.get(msg.daemon_id);
      if (!daemon) { reject('daemon_unreachable'); return; }
      if (!this.sameUser(client.userId,daemon.userId)) { reject('forbidden'); return; }
      if (daemon.ws.readyState !== 1) { reject('daemon_unreachable'); return; }
      const fingerprint=JSON.stringify([msg.type,msg.daemon_id,msg.codex_home_id ?? '',msg.quota_scope_id??'',msg.idempotency_key??'',msg.reset_type??'',msg.card_ref??'']);
      const existing=[...this.invocationRequests.values()].find(p=>p.client===clientWs&&p.requestId===msg.request_id);
      if (existing) { if(existing.fingerprint!==fingerprint)reject('request_id_conflict');else if(existing.reply)this.send(clientWs,existing.reply);return; }
      if(this.invocationRequests.size>=2048||[...this.invocationRequests.values()].filter(p=>p.client===clientWs&&!p.reply).length>=4){reject('busy');return;}
      const id=randomUUID();
      const timer=setTimeout(()=>{this.invocationRequests.delete(id);reject(resetCommand?'quota_reset_unknown':'quota_unavailable');},20_000);timer.unref?.();
      this.invocationRequests.set(id, {
        client: clientWs, daemonId: msg.daemon_id, daemonWs: daemon.ws, sessionId: '',
        requestId: msg.request_id, fingerprint, timer,
        historyScope: history ? msg.quota_scope_id : undefined,
        hostQuotaKind: history ? 'history' : resetCommand ? 'reset' : codexCommand ? 'codex' : 'zcode',
      });
      this.send(daemon.ws, {
        type: msg.type, request_id: id,
        ...(targeted ? {card_ref: msg.card_ref} : {}),
        ...(codexCommand ? {codex_home_id: msg.codex_home_id ?? ''} : {}),
        ...(history || resetCommand ? {quota_scope_id: msg.quota_scope_id} : {}),
        ...(resetCommand ? {idempotency_key: msg.idempotency_key} : {}),
        ...(msg.type === 'consume_zcode_reset_credit' ? {reset_type: msg.reset_type} : {}),
      });
      return;
    }
    // These envelopes are authored only by the authenticated Team dispatcher.
    // The personal-session fallback must never become a second dispatch API.
    if (String(msg?.type ?? '').startsWith('collaboration_')
      || ['collaboration', 'team_context', 'team_config', 'applied_config', 'config_hash', 'config_revision']
        .some(key => Object.prototype.hasOwnProperty.call(msg ?? {}, key))) {
      this.send(clientWs, { type: 'error', request_id: msg?.request_id,
        code: 'team_internal_command_forbidden', error: 'internal Team command is not a client operation' });
      return;
    }
    if (msg.type === 'message_queue') {
      const reply = (value: Record<string, unknown>) => this.send(clientWs, {
        type: 'message_queue_state', session_id: msg.session_id, request_id: msg.request_id, ...value,
      });
      if (client.userId == null || typeof msg.session_id !== 'string' || !this.messageQueue) {
        reply({ error: 'queue_unavailable' });
        return;
      }
      if (msg.session_id.length > 64 || typeof msg.request_id !== 'string' || !msg.request_id || msg.request_id.length > 128) {
        reply({ error: 'invalid_request' });
        return;
      }
      const started = Date.now()
      try {
        const state = await this.messageQueue.command(client.userId, msg.session_id, msg);
        reply({
          version: state.version, items: state.items, blocked: state.blocked,
          ...(msg.action === 'read' ? { queue_lookup_v1: true } : {}),
          ...(state.lookup ? { lookup: state.lookup } : {}),
        })
      } catch (error) {
        const known = ['queue_unavailable', 'daemon_offline', 'invalid_request', 'request_id_conflict',
          'queue_limit', 'queue_changed', 'already_started', 'execution_unresolved'];
        const code = error instanceof Error && known.includes(error.message) ? error.message : 'queue_result_unknown'
        if (code === 'queue_result_unknown') this.reportSessionFailure(msg, code, started, error)
        reply({ error: code });
      }
      return;
    }
    let interrupt: { daemon:DaemonConnection; hold?:Awaited<ReturnType<MessageQueueService['hold']>> } | undefined
    const targeted = msg.type === 'session_interrupt' && msg.interrupt_version !== undefined
    if (msg.type === 'session_interrupt' && (
        (targeted && (msg.interrupt_version !== 1 || !msg.expected_turn_id || !normalizeSessionId(msg.session_id)
          || typeof msg.request_id !== 'string' || !msg.request_id.trim() || msg.request_id.length > 128))
        || (msg.expected_turn_id !== undefined && (typeof msg.expected_turn_id !== 'string'
          || !msg.expected_turn_id.trim() || msg.expected_turn_id.length > 128)))) {
      this.send(clientWs, { type: 'error', operation: msg.type, session_id: msg.session_id, request_id: msg.request_id,
        code: 'invalid_request', error: 'Invalid interrupt target' })
      return
    }
    if (targeted) {
      try {
        const policy = client.userId && await db.getSessionRuntimePolicy(this.controlPool,msg.session_id,client.userId)
        const daemon = policy && policy.daemonId && this.daemons.get(policy.daemonId)
        if (!policy || personalControlDenied(policy) || policy.agentType!=='codex'
            || !policy.capabilities.includes('targeted_interrupt_v1') || !daemon || daemon.ws.readyState!==1
            || !daemon.inputTransports?.includes('targeted_interrupt_v1')
            || daemon.userId!==client.userId || (msg.daemon_id && msg.daemon_id!==policy.daemonId)
            || await isCollaborationManagedSession(this.controlPool,client.userId!,msg.session_id)) {
          this.sessionPolicyFailure(clientWs,msg,'denied')
          return
        }
        if (!this.messageQueue) {
          this.send(clientWs,{type:'error',operation:msg.type,session_id:msg.session_id,request_id:msg.request_id,
            code:'queue_hold_failed',error:'queue_hold_failed',retryable:false})
          return
        }
        interrupt={daemon}
      } catch {
        this.sessionPolicyFailure(clientWs,msg,'unavailable')
        return
      }
    }
    if ((msg.type === 'session_interrupt' || (msg.type === 'user_message' && msg.retry_of_turn_id))
      && client.userId != null && typeof msg.session_id === 'string' && this.messageQueue) {
      const started = Date.now()
      try {
        const stats = await this.messageQueue.hold(client.userId, msg.session_id,
          ...(msg.daemon_id === undefined ? [] : [msg.daemon_id]))
        if (interrupt) interrupt.hold=stats
        console.info('[router] session queue hold complete', {
          session_id: msg.session_id.slice(0, 64), request_id: String(msg.request_id ?? '').slice(0, 128),
          operation: msg.type, duration_ms: Date.now() - started, ...stats,
        })
      } catch (error) {
        queueHoldFailures.inc()
        if (msg.type === 'session_interrupt') sessionInterruptFailures.inc()
        this.reportSessionFailure(msg, 'queue_hold_failed', started, error)
        this.send(clientWs, { type: 'error', session_id: msg.session_id, request_id: msg.request_id,
          operation: msg.type, code: 'queue_hold_failed', error: 'queue_hold_failed', retryable: !targeted,
          ...(msg.type === 'user_message' ? { msg_id: msg.msg_id, reason: 'queue_hold_failed' } : {}) });
        return;
      } finally {
        queueHoldDuration.observe(Date.now() - started)
      }
    }
    if (msg.type === 'team_collaboration_subscribe' || msg.type === 'team_collaboration_unsubscribe') {
      const teamSessionId = typeof msg.team_session_id === 'string' ? msg.team_session_id : '';
      if (!client.userId || !teamSessionId || !this.teamSubscriptionAuthorizer) {
        this.send(clientWs, { type: 'team_collaboration_subscription_error', team_session_id: teamSessionId, error: 'forbidden' });
        return;
      }
      if (msg.type === 'team_collaboration_unsubscribe') {
        client.subscribedTeamSessions.delete(teamSessionId);
        this.send(clientWs, { type: 'team_collaboration_subscription', team_session_id: teamSessionId, subscribed: false });
        return;
      }
      if (!await this.teamSubscriptionAuthorizer.canSubscribe(client.userId, teamSessionId)) {
        client.subscribedTeamSessions.delete(teamSessionId);
        this.send(clientWs, { type: 'team_collaboration_subscription_error', team_session_id: teamSessionId, error: 'not_found' });
        return;
      }
      client.subscribedTeamSessions.add(teamSessionId);
      // Register before reading the high water so frames racing the ACK are
      // buffered by v2 clients and old clients retain their v1 subscription.
      try {
        const highWater = await this.teamSubscriptionAuthorizer?.sharedHighWater?.(client.userId!,teamSessionId);
        this.send(clientWs, { type: 'team_collaboration_subscription', team_session_id: teamSessionId, subscribed: true, protocol: 'team_collaboration_v1', ...(highWater === undefined ? {} : {shared_high_water:highWater}) });
      } catch {
        client.subscribedTeamSessions.delete(teamSessionId);
        this.send(clientWs,{type:'team_collaboration_subscription_error',team_session_id:teamSessionId,error:'not_found'});
      }
      return;
    }
    if (msg.type === 'user_message' && client.userId !== null) {
      try {
        const canonical = await resolveMessageSessionId(this.pool,client.userId,msg);
        if (canonical && canonical !== msg.session_id) msg = {...msg,session_id:canonical};
        this.messageRequestLog.route(msg.session_id);
      } catch {
        this.send(clientWs,{type:'user_message_nack',msg_id:msg.msg_id,request_id:msg.request_id ?? msg.msg_id,
          reason:'quota_check_failed',retryable:true});
        return;
      }
    }
    const sessionId = typeof msg.session_id === 'string' && msg.session_id
      ? msg.session_id
      : null;
    // An Inbox submission acquires its own materialization fence. Never call
    // it from the already-fenced legacy branch, even on retries or conflicts.
    if (this.detailInteractions && isDecision(msg.type)) {
      if (!sessionId || client.userId === null) return this.sessionPolicyFailure(clientWs, msg, 'denied')
      try {
        const outcome = await this.detailInteractions.route(client.userId, msg)
        if (this.clients.get(clientWs) !== client) return
        if (outcome !== 'detail') {
          const pending = ['submitted','already_submitted','already_submitting'].includes(outcome)
          this.send(clientWs, { type: pending ? 'interaction_result' : 'error', operation: msg.type,
            session_id: sessionId, request_id: msg.request_id, final: false,
            interaction_attempt_id: this.interactionAttempt(msg),
            ...(pending ? { status: 'submitted' } : { code: outcome, error: 'Refresh interaction' }) })
          return
        }
      } catch {
        this.sessionPolicyFailure(clientWs, msg, 'unavailable')
        return
      }
    }
    const needsControlFence = sessionId !== null
      && msg.type !== 'local_command_log'
      && msg.type !== 'computer_use_check'
      && msg.type !== 'read_codex_rate_limits'
      // Catalog reads use the query pool's ownership check. Keep observer
      // restrictions below and keep invoke_command inside the control fence.
      && msg.type !== 'list_invocations'
      && msg.type !== 'user_message'
      && !isObserverSessionMessageAllowed(msg.type);
    if (!needsControlFence || client.userId === null) {
      await this.handleClientMessageWithRuntimePolicy(clientWs, msg, null);
      return;
    }
    const started = Date.now()
    try {
      await db.withSessionMaterializationFence(this.controlPool, sessionId, async (lockedClient) => {
        const policy = await db.getSessionRuntimePolicy(
          lockedClient as unknown as pg.Pool,
          sessionId,
          client.userId!,
        );
        if (!policy) {
          this.sessionPolicyFailure(clientWs, msg, 'denied');
          return;
        }
        if (interrupt && (policy.daemonId!==interrupt.daemon.daemonId || policy.agentType!=='codex'
            || !policy.capabilities.includes('targeted_interrupt_v1')
            || this.daemons.get(policy.daemonId)!==interrupt.daemon)) {
          this.send(clientWs,{type:'error',operation:msg.type,session_id:msg.session_id,request_id:msg.request_id,
            code:'interrupt_turn_changed',error:'interrupt_turn_changed',queue_hold:interrupt.hold?.queue_hold,retryable:false})
          return
        }
        await this.handleClientMessageWithRuntimePolicy(clientWs, msg, policy, lockedClient, interrupt);
      });
    } catch (error) {
      this.reportSessionFailure(msg, 'session_control_unavailable', started, error)
      this.sessionPolicyFailure(clientWs, msg, 'unavailable')
    }
  }

  private reportSessionFailure(msg: any, code: string, started: number, error: unknown): void {
    // pg-pool uses distinct errors for waiting for a slot and opening a connection.
    const poolTimeout = !(error instanceof Error) ? undefined
      : error.message === 'timeout exceeded when trying to connect' ? 'wait'
      : error.message === 'Connection terminated due to connection timeout' ? 'connect' : undefined
    if ((code === 'queue_hold_failed' || code === 'session_control_unavailable') && poolTimeout) {
      controlPoolTimeouts.inc()
    }
    const dbCode = (error as { code?: unknown } | null)?.code
    // Never log driver messages, query parameters or user content.
    console.warn('[router] session operation failed', {
      session_id: typeof msg.session_id === 'string' ? msg.session_id.slice(0, 64) : undefined,
      request_id: String(msg.request_id ?? msg.req_id ?? '').slice(0, 128),
      operation: String(msg.type).slice(0, 64), code, error_code: code, duration_ms: Date.now() - started,
      ...(poolTimeout ? { pool_timeout: poolTimeout } : {}),
      db_error_code: typeof dbCode === 'string' && /^[A-Z0-9_]{5,24}$/.test(dbCode) ? dbCode : undefined,
    })
  }

  private sessionPolicyFailure(ws: WebSocket, msg: any, reason: 'denied' | 'unavailable'): void {
    const unavailable = reason === 'unavailable'
    if (unavailable) sessionAccessCheckFailures.inc()
    if (unavailable && msg.type === 'get_tool_output') {
      this.send(ws, { type: 'tool_output_detail', session_id: msg.session_id,
        request_id: msg.request_id, call_id: msg.call_id, error: 'tool_output_unavailable' })
      return
    }
    if (msg.type === 'session_interrupt') sessionInterruptFailures.inc()
    const invocation = ['list_invocations', 'invoke_command', 'read_codex_rate_limits'].includes(msg.type)
    const replay = unavailable && ['replay', 'replay_subagent'].includes(msg.type)
    const code = !unavailable ? 'session_access_denied'
      : replay ? 'history_unavailable'
      : msg.type === 'invoke_command' ? 'invocation_timeout' : 'session_control_unavailable'
    this.send(ws, {
      type: invocation ? 'invocation_result' : replay ? 'replay_end' : 'error',
      operation: msg.type, session_id: msg.session_id, request_id: msg.request_id, req_id: msg.req_id,
      interaction_attempt_id: this.interactionAttempt(msg),
      ...(replay ? { agent_id: msg.agent_id, count: 0, has_more: false, last_seq: msg.last_seq ?? 0 } : {}),
      code, error: unavailable ? code : 'session not found or not owned',
      // A transaction error can occur after a mutation has already been forwarded.
      retryable: unavailable && (replay || ['list_invocations', 'get_session_meta', 'list_commands'].includes(msg.type)),
    })
  }

  private async handleClientMessageWithRuntimePolicy(
    clientWs: WebSocket,
    msg: any,
    sessionRuntimePolicy: db.SessionRuntimePolicy | null,
    controlTransaction?: pg.PoolClient,
    interrupt?: {daemon:DaemonConnection;hold?:Awaited<ReturnType<MessageQueueService['hold']>>},
  ): Promise<void> {
    const client = this.clients.get(clientWs);
    if (!client) return;
    // Authorization chokepoint: every client message that references an existing
    // session_id must be owned by the requesting user. This single gate closes
    // both the replay IDOR (越权读历史对话) and the generic client→daemon routing
    // bypass (越权注入/控制他人会话) — previously authorization was scattered per
    // command and the generic fall-through route checked nothing at all.
    // Subscription is also deferred until after the check, so a non-owner can't
    // silently attach to another user's live event stream.
    if (['replay', 'replay_task_snapshot', 'replay_subagent', 'get_session_meta', 'get_tool_output'].includes(msg.type)
      && (!normalizeSessionId(msg.session_id) || msg.session_id.includes('\0'))) {
      this.send(clientWs, { type: 'error', error: 'session not found or not owned' });
      return;
    }
    if (msg.session_id) {
      if (client.userId == null) {
        // Anonymous/API-key connections (userId=null) may not act on a specific
        // session. Real clients always carry a userId (prod requires a token).
        this.send(clientWs, { type: ['list_invocations','invoke_command','read_codex_rate_limits'].includes(msg.type) ? 'invocation_result' : 'error', session_id: msg.session_id, request_id: msg.request_id,
            ...(msg.type === 'mcp_elicitation_response' ? { operation: msg.type } : {}), error: 'forbidden' });
        return;
      }
      if (!sessionRuntimePolicy) {
        const started = Date.now()
        try {
          sessionRuntimePolicy = await db.getSessionRuntimePolicy(this.pool, msg.session_id, client.userId)
          if (this.clients.get(clientWs) !== client) return
          if (!sessionRuntimePolicy && (msg.type === 'replay' || msg.type === 'get_session_meta')) {
            const renamed = await readOwnedSessionRename(this.pool, client.userId, msg.session_id)
            if (this.clients.get(clientWs) !== client) return
            if (renamed) {
              this.send(clientWs, { type: 'session_id_changed', old_session_id: msg.session_id, ...renamed })
              return
            }
          }
        } catch (error) {
          this.reportSessionFailure(msg, 'session_query_unavailable', started, error)
          if (this.clients.get(clientWs) === client) this.sessionPolicyFailure(clientWs, msg, 'unavailable')
          return
        }
        if (!sessionRuntimePolicy) {
          this.sessionPolicyFailure(clientWs, msg, 'denied')
          return
        }
      }
      if (sessionRuntimePolicy.syncStoppedAt && !['replay','replay_subagent','replay_task_snapshot','get_session_meta','get_tool_output','session_pin','session_document_resolve'].includes(msg.type)) {
        // A client opening history may request command metadata before it
        // receives the read-only snapshot. Keep that out of the transcript.
        if (msg.type === 'list_commands') {
          this.send(clientWs, { type: 'command_list', session_id: msg.session_id, commands: [] });
          return;
        }
        if (msg.type === 'list_invocations') {
          this.send(clientWs, { type: 'invocation_result', session_id: msg.session_id, request_id: msg.request_id,
            code: 'invocations_unsupported', error: 'sync_stopped' });
          return;
        }
        this.send(clientWs, {type:msg.type==='user_message'?'user_message_nack':'error',code:'sync_stopped',reason:'sync_stopped',
          retryable:false,session_id:msg.session_id,request_id:msg.request_id,msg_id:msg.msg_id});
        return;
      }
      if (isObserverAgentType(sessionRuntimePolicy.agentType)
        && !isObserverSessionMessageAllowed(msg.type)) {
        if (msg.type === 'user_message') {
          this.send(clientWs, {
            type: 'user_message_nack',
            session_id: msg.session_id,
            request_id: msg.request_id,
            msg_id: msg.msg_id,
            reason: OBSERVER_READ_ONLY_CODE,
            retryable: false,
          });
        } else {
          this.send(clientWs, {
            type: 'error',
            session_id: msg.session_id,
            request_id: msg.request_id,
            operation: msg.type,
            code: OBSERVER_READ_ONLY_CODE,
            reason: OBSERVER_READ_ONLY_CODE,
            error: 'observer session is read-only',
          });
        }
        return;
      }
      const personalAction = ['approval_response','question_response','question_reject','mcp_elicitation_response',
        'interactive_response','session_interrupt','session_kill','invoke_command'].includes(msg.type)
      // Each operation checks its own capabilities. Receipt support is
      // independent of the right to interrupt or answer an interaction.
      if (personalAction && (personalControlDenied(sessionRuntimePolicy)
        || (msg.daemon_id && msg.daemon_id !== sessionRuntimePolicy.daemonId)
        || await isCollaborationManagedSession(controlTransaction ?? this.pool,client.userId,msg.session_id))) {
        this.sessionPolicyFailure(clientWs,msg,'denied')
        return
      }
      if (['set_session_model','set_effort','set_permission_config','set_session_agent'].includes(msg.type)
        && await isCollaborationManagedSession(this.pool,client.userId,msg.session_id)) {
        this.send(clientWs,{type:'error',session_id:msg.session_id,request_id:msg.request_id,
          code:'collaboration_session_requires_team_dispatch',error:'Team configuration must use its Binding authorization'});
        return;
      }
      if (!['user_message', 'session_document_resolve', 'computer_use_check', 'computer_use_retry', 'get_tool_output'].includes(msg.type)) client.subscribedSessions.add(msg.session_id);
    }
    if (msg.type === 'get_tool_output') {
      const owner = client.userId!
      if (typeof msg.request_id !== 'string' || !msg.request_id || msg.request_id.length > 128 ||
          typeof msg.call_id !== 'string' || msg.call_id.length > 512) return
      let output: string | undefined
      try {
        if (!sessionRuntimePolicy?.isSubagent) output = await withSessionHistoryScope({ userId: owner },
          () => readToolOutput(this.pool, owner, msg.session_id, msg.call_id, msg.output_ref))
      } catch { /* Report locally without exposing database errors or output. */ }
      if (this.clients.get(clientWs) !== client || client.userId !== owner) return
      this.send(clientWs, { type: 'tool_output_detail', session_id: msg.session_id,
        request_id: msg.request_id, call_id: msg.call_id,
        ...(output === undefined ? { error: 'tool_output_unavailable' } : { version: msg.output_ref.version, output }) })
      return
    }
    if (msg.type === 'replay') {
      // Detached archives can still replay, but cannot validate hot history windows.
      const lazy = msg.lazy_tool_results === true && !msg.agent_id &&
        !sessionRuntimePolicy?.isSubagent && !!sessionRuntimePolicy?.daemonId
      withSessionHistoryScope({ userId: client.userId! }, () => this.handleReplay(
        clientWs, msg.session_id, msg.last_seq, msg.req_id, msg.direction, msg.limit,
        msg.task_snapshot === true, msg.web_history === true, msg.resume_from, lazy))
      return
    }
    if (msg.type === 'replay_task_snapshot') { withSessionHistoryScope({ userId: client.userId! }, () => this.sendTaskSnapshot(clientWs, msg.session_id, msg.req_id)); return; }
    if (msg.type === 'replay_subagent') { withSessionHistoryScope({ userId: client.userId! }, () => this.handleReplaySubagent(clientWs, msg.session_id, msg.agent_id, msg.last_seq, msg.req_id, msg.limit, msg.direction)); return; }
    if (msg.type === 'list_sessions') { this.handleListSessions(clientWs, client.userId, msg); return; }
    if (msg.type === 'list_daemons') { console.log('[router] list_daemons from user', client.userId, 'daemons in map:', this.daemons.size); this.handleListDaemons(clientWs, client.userId); return; }
    if (msg.type === 'set_locale') {
      if (msg.locale) { client.locale = msg.locale; }
      return;
    }

    if (msg.type === 'local_command_log') {
      // Locally-handled slash command (/model, /cost, /status): the user msg + receipt
      // are built client-side (no daemon round-trip). Persist both as owned events so
      // they survive refresh, then broadcast to OTHER same-user clients for
      // multi-device sync. Origin already rendered both locally, so skip echoing
      // back to avoid duplicates. Broadcast happens only after BOTH rows (and
      // their extension journal appends) have committed durably.
      const sessionId = msg.session_id;
      if (!sessionId || client.userId == null) return;
      const userEvt = { type: 'user_text', session_id: sessionId, text: msg.user_text };
      const receiptEvt = { type: 'command_receipt', session_id: sessionId, command: msg.command, receipt_status: msg.receipt_status, message: msg.message };
      try {
        await db.persistOwnedLocalCommandPair(
          this.ingestPool,
          client.userId,
          sessionId,
          userEvt,
          receiptEvt,
          this.extensionJournalSink,
        );
      } catch (error) {
        if (error instanceof db.ClientEventObserverReadOnlyError) {
          this.send(clientWs, {
            type: 'error',
            session_id: sessionId,
            request_id: msg.request_id,
            operation: msg.type,
            code: OBSERVER_READ_ONLY_CODE,
            reason: OBSERVER_READ_ONLY_CODE,
            error: 'observer session is read-only',
          });
          return;
        }
        if (error instanceof db.ClientEventOwnershipError) {
          this.send(clientWs, {
            type: 'error', session_id: sessionId, error: 'session not found or not owned',
          });
          return;
        }
        console.error('[router] local_command_log persistence failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return;
      }
      for (const [ws, c] of this.clients) {
        if (ws === clientWs || ws.readyState !== 1) continue;
        if (this.sameUser(c.userId, client.userId)) {
          this.send(ws, userEvt);
          this.send(ws, receiptEvt);
        }
      }
      return;
    }

    if (msg.type === 'session_pin') {
      const sessionId = msg.session_id;
      if (!sessionId) { this.send(clientWs, { type: 'error', error: 'session_id required' }); return; }
      const pinned = !!msg.pinned;
      db.setSessionPin(this.pool, client.userId!, sessionId, pinned).then((ok) => {
        if (!ok) { this.send(clientWs, { type: 'error', error: 'session not found or not owned' }); return; }
        for (const [ws, c] of this.clients) {
          if (ws.readyState === 1 && this.sameUser(c.userId, client.userId)) {
            this.send(ws, { type: 'session_pinned', session_id: sessionId, pinned });
          }
        }
        this.broadcastToUser(client.userId!, { type:'session_organization_changed', session_id:sessionId });
      }).catch(console.error);
      return;
    }

    if (msg.type === 'daemon_restart') {
      const daemonId = msg.daemon_id;
      if (!daemonId) { this.send(clientWs, { type: 'error', error: 'daemon_id required' }); return; }
      const daemon = this.daemons.get(daemonId);
      if (!daemon || !this.sameUser(daemon.userId, client.userId)) {
        this.send(clientWs, { type: 'error', error: 'daemon not found or not owned' });
        return;
      }
      // Send restart command to daemon
      this.send(daemon.ws, { type: 'daemon_restart' });
      // Update status to reconnecting
      db.setDaemonReconnecting?.(this.pool, daemonId).catch(() => {});
      this.broadcastToUser(client.userId!, { type: 'daemon_status', daemon_id: daemonId, status: 'reconnecting' });
      return;
    }

    // Recovery always enters the ordinary personal creation/quota pipeline.
    // Never forward a client-supplied daemon command, grant, prompt or cwd.
    if (msg.type === 'computer_use_recovery_create' || msg.computer_use_retry !== undefined) {
      this.send(clientWs, { type: 'error', request_id: msg.request_id, error: 'invalid_request' });
      return;
    }
    if (msg.type === 'computer_use_check' || msg.type === 'computer_use_retry') {
      const retry = msg.type === 'computer_use_retry';
      const requestId = msg.request_id, sessionId = msg.session_id;
      const reject = (reason: string) => this.send(clientWs, { type: retry ? 'session_create_failed' : 'computer_use_report',
        request_id: requestId, session_id: sessionId, reason });
      const daemonId = sessionRuntimePolicy?.daemonId;
      if (client.userId == null || !normalizeSessionId(sessionId) || !daemonId
        || typeof requestId !== 'string' || !requestId || requestId.length > 128
        || sessionRuntimePolicy?.agentType !== 'codex' || sessionRuntimePolicy.controlMode !== 'managed'
        || isAppReviewDemoSession(sessionId) || await isCollaborationManagedSession(this.pool,client.userId,sessionId)) {
        reject('unavailable'); return;
      }
      const daemon = this.daemons.get(daemonId);
      if (!daemon || daemon.ws.readyState !== 1 || daemon.userId !== client.userId || this.clients.get(clientWs) !== client) {
        reject('daemon_offline'); return;
      }
      if (!retry) {
        if (this.computerUseRequests.size >= 512 || [...this.computerUseRequests.values()].some(r => r.client === clientWs && r.sessionId === sessionId)) {
          reject('busy'); return;
        }
        const id = randomUUID();
        const timer = setTimeout(() => {
          this.computerUseRequests.delete(id);
          if (this.clients.get(clientWs) === client) reject('timeout');
        }, 8000);
        timer.unref();
        this.computerUseRequests.set(id, { client: clientWs, userId: client.userId, daemonId, daemonWs: daemon.ws, requestId, sessionId, timer });
        this.send(daemon.ws, { type: 'computer_use_check', session_id: sessionId, request_id: id });
        return;
      }
      if (typeof msg.generation !== 'string' || !/^[1-9]\d{0,19}$/.test(msg.generation)) { reject('invalid_request'); return; }
      msg = { type: 'session_create', agent: 'codex', request_id: requestId, daemon_id: daemonId,
        computer_use_retry: { source_id: sessionId, generation: msg.generation } };
    }

    if (msg.type === 'session_document_resolve') {
      const reject = (reason: string) => this.send(clientWs, { type: 'session_document_resolved', request_id: msg.request_id, session_id: msg.session_id, reason });
      if (client.userId == null || typeof msg.request_id !== 'string' || !msg.request_id || msg.request_id.length > 128
        || !normalizeSessionId(msg.session_id) || typeof msg.path !== 'string' || !msg.path || msg.path.length > 4096 || msg.path.includes('\0')) { reject('invalid_request'); return; }
      // A stopped session exposes only history already held by Relay.
      if (['codex','codex-desktop'].includes(sessionRuntimePolicy?.agentType ?? '') || sessionRuntimePolicy?.syncStoppedAt || this.sessionDocumentsMode !== 'on') { reject('unsupported'); return; }
      if (!this.documentResolveLimiter.allow(client.userId, msg.session_id)) { reject('rate_limited'); return; }
      // Runtime policy was loaded by the session ownership gate above. Never
      // trust a client-supplied daemon_id or workspace root for document reads.
      const daemonId = sessionRuntimePolicy?.daemonId;
      const daemon = daemonId ? this.daemons.get(daemonId) : undefined;
      if (!daemonId || !daemon || daemon.ws.readyState !== 1 || !this.sameUser(client.userId, daemon.userId)) { reject('daemon_offline'); return; }
      if (!daemon.supportsDocumentResolve) { reject('unsupported'); return; }
      if (this.documentRequests.size >= 512 || [...this.documentRequests.values()].filter(p => p.client === clientWs).length >= 2) { reject('busy'); return; }
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.documentRequests.delete(id);
        if (clientWs.readyState === 1) reject('timeout');
      }, 15_000);
      timer.unref?.();
      this.documentRequests.set(id, { client: clientWs, daemonId, daemonWs: daemon.ws, sessionId: msg.session_id, requestId: msg.request_id, timer });
      this.send(daemon.ws, { type: 'session_document_resolve', session_id: msg.session_id, request_id: id, path: msg.path });
      return;
    }

    if (['list_directories', 'validate_directory', 'cancel_directory'].includes(msg.type)) {
      const requestId = msg.request_id;
      const daemonId = msg.daemon_id;
      const reject = (reason: string) => this.send(clientWs, { type: 'directory_result', request_id: requestId, daemon_id: daemonId, reason });
      if (typeof requestId !== 'string' || !requestId || requestId.length > 128 || typeof daemonId !== 'string') { reject('invalid_request'); return; }
      // Cancel/replace only this client's own request; relay-generated IDs keep
      // two tabs with colliding request IDs isolated at the daemon too.
      for (const [id, pending] of this.directoryRequests) {
        if (pending.client === clientWs && pending.requestId === requestId) {
          clearTimeout(pending.timer); this.directoryRequests.delete(id);
          if (pending.daemonWs.readyState === 1) this.send(pending.daemonWs, { type: 'cancel_directory', request_id: id });
        }
      }
      if (msg.type === 'cancel_directory') return;
      const daemon = this.daemons.get(daemonId);
      if (!daemon || daemon.ws.readyState !== 1 || !this.sameUser(daemon.userId, client.userId)) { reject('daemon_offline'); return; }
      if (!daemon.supportsDirectoryBrowse) { reject('unsupported'); return; }
      if (typeof msg.path !== 'string' || msg.path.length > 8192
        || (msg.query != null && (typeof msg.query !== 'string' || msg.query.length > 256))
        || (msg.cursor != null && (typeof msg.cursor !== 'string' || msg.cursor.length > 16384))
        || (msg.limit != null && (!Number.isInteger(msg.limit) || msg.limit < 1 || msg.limit > 200))) { reject('invalid_request'); return; }
      if ([...this.directoryRequests.values()].filter(p => p.client === clientWs).length >= 4 || this.directoryRequests.size >= 1024) { reject('busy'); return; }
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.directoryRequests.delete(id);
        if (daemon.ws.readyState === 1) this.send(daemon.ws, { type: 'cancel_directory', request_id: id });
        if (clientWs.readyState === 1) reject('timeout');
      }, 10_000);
      timer.unref?.();
      this.directoryRequests.set(id, { client: clientWs, daemonId, daemonWs: daemon.ws, requestId, timer });
      this.send(daemon.ws, { type: msg.type, request_id: id, path: msg.path, query: msg.query, cursor: msg.cursor, limit: msg.limit, fallback: msg.fallback === true });
      return;
    }

    if (msg.type === 'list_models' || msg.type === 'list_codex_homes') {
      // Host-level query (no session_id): route to the target daemon by daemon_id.
      // The reply (model_list) is broadcast back to the owner's clients below.
      const daemonId = msg.daemon_id;
      if (!daemonId) return;
      const daemon = this.daemons.get(daemonId);
      if (daemon && daemon.ws.readyState === 1 && this.sameUser(daemon.userId, client.userId)) {
        this.send(daemon.ws, msg);
      }
      return;
    }

    if (msg.type === 'session_create') {
      const requestedProject = msg.project_id === undefined ? null : msg.project_id;
      if (requestedProject !== null) {
        const valid = typeof requestedProject === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedProject)
          && client.userId !== null
          && (await this.pool.query('SELECT 1 FROM session_projects WHERE id=$1 AND user_id=$2', [requestedProject, client.userId])).rowCount === 1;
        if (!valid) {
          this.send(clientWs, { type: 'session_create_failed', request_id: msg.request_id, reason: 'invalid_project', retryable: false });
          return;
        }
      }
      const requestId = typeof msg.request_id === 'string' && msg.request_id
        ? msg.request_id
        : randomUUID();
      if (isAppReviewDemoDaemon(msg.daemon_id)) {
        this.send(clientWs, {
          type: 'session_create_failed',
          request_id: requestId,
          reason: 'demo_read_only',
          error: 'App Review 演示数据为只读模式',
        });
        return;
      }
      if (isObserverAgentType(msg.agent)) {
        this.send(clientWs, {
          type: 'session_create_failed',
          request_id: requestId,
          reason: OBSERVER_READ_ONLY_CODE,
          retryable: false,
          error: 'observer agents are read-only',
        });
        return;
      }
      const createAgentType = msg.agent === '' || msg.agent == null
        ? 'claude-code'
        : msg.agent;
      if (!isCreateCapableAgentType(createAgentType)) {
        this.send(clientWs, {
          type: 'session_create_failed',
          request_id: requestId,
          reason: 'unsupported_agent',
          retryable: false,
          error: 'unsupported agent',
        });
        return;
      }
      const commandHash = messageCommandHash({ ...msg, agent: createAgentType });
      const existingResult = async (daemonId: string) => {
        if (client.userId === null) return false;
        const result = await readSessionCreateResult(this.pool, {
          userId: client.userId, requestId, daemonId, projectId: requestedProject, commandHash,
        });
        if (!result) return false;
        if (result.session_id) client.subscribedSessions.add(result.session_id);
        this.send(clientWs, result);
        return true;
      };
      if (msg.daemon_id && await existingResult(msg.daemon_id)) return;
      if (msg.fork_from != null) {
        const source = typeof msg.fork_from === 'string' && client.userId != null
          ? await db.getSessionRuntimePolicy(this.pool,msg.fork_from,client.userId).catch(() => null) : null;
        if (!source || source.syncStoppedAt || source.agentType !== 'codex' || source.daemonId !== msg.daemon_id) {
          this.send(clientWs,{type:'session_create_failed',request_id:msg.request_id,reason:'invalid_fork_source',error:'fork source not owned by selected host'});return;
        }
      }

      // An explicit host is binding. Only legacy clients without a host may auto-route.
      let targetDaemon: { id: string; daemon: DaemonConnection } | null = null;
      if (msg.daemon_id) {
        const d = this.daemons.get(msg.daemon_id);
        if (d && d.ws.readyState === 1 && this.sameUser(client.userId, d.userId)) {
          targetDaemon = { id: msg.daemon_id, daemon: d };
        }
      }
      if (!targetDaemon && !msg.daemon_id) {
        for (const [dId, d] of this.daemons) {
          if (d.ws.readyState === 1 && this.sameUser(client.userId, d.userId)) {
            targetDaemon = { id: dId, daemon: d };
            break;
          }
        }
      }
      if (!targetDaemon) {
        this.send(clientWs, {
          type: 'session_create_failed', request_id: requestId,
          reason: 'daemon_offline', dispatched: false, error: 'no daemons available',
        });
        return;
      }
      const { id: daemonId } = targetDaemon;
      const pendingCreate = this.findPendingSessionOperation(daemonId, requestId, client.userId);
      if (pendingCreate) {
        const matched = pendingCreate.operation === 'create' && pendingCreate.commandHash === commandHash;
        this.send(clientWs, { request_id: requestId, daemon_id: daemonId,
          type: matched ? 'session_create_pending' : 'session_create_failed',
          reason: matched ? 'request_in_progress' : 'quota_reservation_binding_conflict', retryable: matched });
        return;
      }
      let reservationId: string | null = null;
      let expiresAt: number | null = null;
      let reusedReservation = false;
      if (client.userId !== null) {
        const { plan, limits:entitlements } = await accountQuota(this.pool, client.userId);
        const enforcement = quotaEnforcementMode();
        if (enforcement === 'observe' && entitlements.maxConcurrentSessions !== null) {
          const snapshot = await getQuotaSnapshot(this.pool, client.userId, entitlements);
          const usage = snapshot.resources.concurrent_sessions;
          if (usage.used + (usage.reserved || 0) >= entitlements.maxConcurrentSessions) {
            db.insertAuditLog(this.pool, client.userId, 'quota_would_reject', {
              resource: 'concurrent_sessions', operation: 'create', used: usage.used,
              reserved: usage.reserved || 0, limit: entitlements.maxConcurrentSessions,
              daemon_id: daemonId, request_id: requestId,
            }).catch(console.error);
          }
        }
        const decision = await reserveConcurrentSession(this.pool, {
          userId: client.userId,
          requestId,
          operation: 'create',
          daemonId,
          commandHash,
          agentType: createAgentType,
          cwd: msg.cwd || '',
          projectId: requestedProject,
          publishedLimits:true, limit: enforcement === 'enforce' ? entitlements.maxConcurrentSessions : null,
        }).catch((error: unknown) => {
          // PostgreSQL denied the reservation before this attempt could send.
          // Other failures (including a lost COMMIT response) remain unknown.
          if ((error as { code?: string } | null)?.code !== '42501') throw error;
          console.error('[quota] create reservation denied (42501)');
          this.send(clientWs, {
            type: 'session_create_failed', request_id: requestId,
            reason: 'quota_reservation_denied', dispatched: false, retryable: false,
          });
          return null;
        });
        if (!decision) return;
        if (!decision.allowed) {
          if (decision.reason === 'invalid_project') {
            this.send(clientWs, { type: 'session_create_failed', request_id: requestId, reason: decision.reason, retryable: false });
            return;
          }
          if (decision.reason === 'quota_request_already_finalized' && await existingResult(daemonId)) return;
          if (decision.reason === 'quota_reservation_binding_conflict'
            || decision.reason === 'quota_request_already_finalized') {
            this.send(clientWs, {
              type: 'session_create_failed', request_id: requestId,
              reason: decision.reason, retryable: false,
              error: decision.reason === 'quota_request_already_finalized'
                ? 'request_id already reached a terminal quota outcome'
                : 'request_id is already bound to another quota operation',
            });
            return;
          }
          this.send(clientWs, {
            type: 'session_create_failed',
            request_id: requestId,
            reason: decision.reason,
            resource: 'concurrent_sessions',
            plan,
            used: decision.used,
            reserved: decision.reserved,
            limit: decision.limit,
            retryable: true,
            error: client.locale?.startsWith('en')
              ? `The free plan can sync up to ${decision.limit} sessions at a time.`
              : `当前套餐最多同时同步 ${decision.limit} 个会话`,
          });
          void this.broadcastQuotaStatus(client.userId).catch(console.error);
          return;
        }
        reservationId = decision.reservationId;
        expiresAt = decision.expiresAt;
        reusedReservation = decision.reused;
      }
      // Quota admission awaits DB work. Recheck the exact connection before
      // sending; a replacement or disconnected host must never receive it.
      const currentTarget = this.daemons.get(daemonId);
      if (!reusedReservation && (currentTarget !== targetDaemon.daemon || currentTarget.ws.readyState !== 1 || !this.sameUser(currentTarget.userId, client.userId))) {
        if (reservationId && client.userId !== null) {
          await settleQuotaReservation(this.pool, { reservationId, userId: client.userId, daemonId, requestId, operation: 'create', sessionId: null, failureReason: 'unavailable_before_dispatch' }, 'session_create_failed');
        }
        this.send(clientWs, { type: 'session_create_failed', request_id: requestId, reason: 'daemon_offline', dispatched: false, error: 'selected daemon unavailable' });
        return;
      }
      this.trackPendingSessionOperation({
        commandHash,
        requestId,
        reservationId,
        daemonId,
        userId: client.userId,
        sessionId: null,
        origin: clientWs,
        operation: 'create',
        agentType: createAgentType,
        cwd: msg.cwd || '',
      }, expiresAt);
      if (client.userId !== null) this.broadcastQuotaStatus(client.userId).catch(console.error);
      this.pendingSessionCreate.set(daemonId, clientWs);
      this.pendingSessionMeta = this.pendingSessionMeta || new Map();
      this.pendingSessionMeta.set(daemonId, { agent_type: createAgentType, cwd: msg.cwd || '' });
      if (reusedReservation) {
        // The durable row proves this exact request was already admitted, but
        // cannot prove whether the pre-crash Relay delivered the command.
        // Choose at-most-once execution: attach this client to the existing
        // outcome and never make an official daemon reject a duplicate grant.
        this.send(clientWs, {
          type: 'session_create_pending', request_id: requestId, daemon_id: daemonId,
          reason: 'request_in_progress', retryable: true,
        });
        return;
      }
      const { project_id: _projectId, ...daemonMessage } = msg;
      if (!canSend(client.userId, msg, null, daemonId)) return this.sessionPolicyFailure(clientWs, msg, 'denied')
      if (process.env.POCKETCTL_PILOT_TICKETS && (!await issuePilotTicket(this.controlPool,clientWs,client.userId,daemonId,daemonMessage)
        || !canSend(client.userId,msg,null,daemonId) || this.daemons.get(daemonId)!==targetDaemon.daemon || this.clients.get(clientWs)!==client))
        return this.sessionPolicyFailure(clientWs,msg,'denied')
      this.send(targetDaemon.daemon.ws, {
        ...daemonMessage,
        ...(msg.computer_use_retry ? { type: 'computer_use_recovery_create' } : {}),
        agent: createAgentType,
        request_id: requestId,
        quota_grant: {
          reservation_id: reservationId ?? `unlimited-${requestId}`,
          expires_at: expiresAt ?? (Date.now() + 20_000),
          operation: 'create',
        },
      });
      return;
    }

    if (msg.session_id) {
      if (isAppReviewDemoSession(msg.session_id)) {
        if (msg.type === 'user_message') {
          this.send(clientWs, {
            type: 'user_message_nack', msg_id: msg.msg_id,
            reason: 'demo_read_only', error: 'App Review 演示数据为只读模式',
          });
        } else {
          this.send(clientWs, {
            type: 'error', session_id: msg.session_id,
            code: 'demo_read_only', error: 'App Review 演示数据为只读模式',
          });
        }
        return;
      }
      // Route to the owning daemon. The in-memory sessionToDaemon map is the
      // fast path, but it is volatile (cleared on relay restart, stale after a
      // daemon reconnect with a new id, never pruned on disconnect). Fall back
      // to the DB-backed daemon_id so historical sessions remain routable.
      let daemonId = sessionRuntimePolicy?.daemonId
        ?? this.sessionToDaemon.get(msg.session_id)
        ?? null;
      if (!daemonId) {
        try { daemonId = await db.getSessionDaemonId(this.pool, msg.session_id); }
        catch (e) { console.error('getSessionDaemonId:', e); }
        if (daemonId) {
          // Warm the cache so subsequent messages skip the DB round-trip.
          this.sessionToDaemon.set(msg.session_id, daemonId);
        }
      }
      if (daemonId) {
        this.messageRequestLog.route(msg.session_id, daemonId);
        const daemon = this.daemons.get(daemonId);
        if (daemon && daemon.ws.readyState === 1 && daemon.userId === client.userId) {
          let outbound = msg;
          if (msg.type === 'user_message' && client.userId !== null) {
            if (msg.daemon_id && msg.daemon_id !== daemonId) {
              this.sessionPolicyFailure(clientWs,msg,'denied')
              return
            }
            if (await isCollaborationManagedSession(this.pool, client.userId, msg.session_id)) {
              this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id,
                request_id: msg.request_id, reason: 'collaboration_session_requires_team_dispatch', retryable: false });
              return;
            }
            const requestId = typeof msg.request_id === 'string' && msg.request_id
              ? msg.request_id
              : (typeof msg.msg_id === 'string' && msg.msg_id ? msg.msg_id : randomUUID());
            this.messageRequestLog.route(msg.session_id, daemonId, requestId);
            const { plan, limits:entitlements } = await accountQuota(this.pool, client.userId);
            let admitted: MessageAdmissionDecision;
            try {
              admitted = await admitSessionMessage(this.pool, {
                userId: client.userId, daemonId, sessionId: msg.session_id, requestId,
                command: msg,
                publishedLimits:true, limit: quotaEnforcementMode() === 'enforce' ? entitlements.maxConcurrentSessions : null,
              });
            } catch (error) {
              console.error('[router] session message admission failed', {
                event_type: msg.type, session_id: msg.session_id, request_id: requestId,
                phase: 'admission', errorName: error instanceof Error ? error.name : 'unknown',
              });
              this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id,
                request_id: requestId, reason: 'quota_check_failed', retryable: true });
              return;
            }
            if (admitted.kind === 'conflict' || admitted.kind === 'forbidden') {
              if (admitted.kind === 'conflict') inputGuard.inc({reason: 'request_conflict'})
              this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id,
                request_id: requestId, reason: admitted.kind === 'conflict'
                  ? 'quota_reservation_binding_conflict' : admitted.reason ?? 'session_not_found', retryable: false });
              return;
            }
            const decision = admitted.kind === 'resume' ? admitted.decision : {
              allowed: true as const, reservationId: admitted.admission.id,
              expiresAt: admitted.admission.expiresAt.getTime(), reused: admitted.reused,
            };
            if (!decision.allowed) {
              this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id,
                request_id: requestId, session_id:msg.session_id, ...decision, plan,
                retryable: decision.reason === 'concurrent_session_quota_exceeded' });
              if (decision.reason==='concurrent_session_quota_exceeded') void this.broadcastQuotaStatus(client.userId).catch(console.error);
              return;
            }
            client.subscribedSessions.add(msg.session_id);
            if (decision.reused) {
              inputGuard.inc({reason: 'reused_admission'})
              this.messageRequestLog.record('admitted', { reused: true, admission_kind: admitted.kind });
              // A durable admission proves registration only. Never send it again.
              this.send(clientWs, { type: 'user_message_ack', msg_id: msg.msg_id,
                request_id: requestId, reason: 'request_in_progress' });
              return;
            }
            this.messageRequestLog.record('admitted', { reused: false, admission_kind: admitted.kind });
            if (admitted.kind === 'resume') {
              if (quotaEnforcementMode() === 'observe' && entitlements.maxConcurrentSessions !== null) {
                const snapshot = await getQuotaSnapshot(this.pool, client.userId, entitlements);
                const usage = snapshot.resources.concurrent_sessions;
                if (usage.used + (usage.reserved || 0) > entitlements.maxConcurrentSessions) {
                  db.insertAuditLog(this.pool, client.userId, 'quota_would_reject', {
                    resource: 'concurrent_sessions', operation: 'resume', used: usage.used,
                    reserved: usage.reserved || 0, limit: entitlements.maxConcurrentSessions,
                    daemon_id: daemonId, request_id: requestId, session_id: msg.session_id,
                  }).catch(console.error);
                }
              }
              this.trackPendingSessionOperation({ requestId, reservationId: decision.reservationId,
                daemonId, userId: client.userId, sessionId: msg.session_id, origin: clientWs,
                operation: 'resume', agentType: '', cwd: '' }, decision.expiresAt);
            }
            this.broadcastQuotaStatus(client.userId).catch(console.error);
            outbound = { ...msg, request_id: requestId, quota_grant: {
              reservation_id: decision.reservationId, expires_at: decision.expiresAt, operation: 'resume',
            } };
          }
          if (msg.type === 'mcp_elicitation_response') {
            if (typeof msg.request_id !== 'string' || !msg.request_id || daemon.ws.readyState !== 1 || daemon.ws.bufferedAmount > 4 * 1024 * 1024) {
              this.send(clientWs, { type: 'error', operation: msg.type, session_id: msg.session_id,
                request_id: msg.request_id, interaction_attempt_id: this.interactionAttempt(msg),
                code: 'daemon_unreachable', error: 'Interaction delivery unavailable' })
              return
            }
            const attempt = randomUUID()
            outbound = { ...outbound, interaction_attempt_id: attempt }
            this.trackInteractionClient(msg.session_id, msg.request_id, msg.type, clientWs, attempt, this.interactionAttempt(msg))
          } else if (isDecision(msg.type) && this.detailInteractions) {
            if (!controlTransaction || client.userId === null
              || !await this.detailInteractions.canDeliverDetail(controlTransaction, client.userId, msg, daemonId)) {
              this.sessionPolicyFailure(clientWs, msg, 'denied')
              return
            }
            const attempt = randomUUID()
            outbound = { ...outbound, interaction_attempt_id: attempt }
            this.trackInteractionClient(msg.session_id, msg.request_id, msg.type, clientWs, attempt, this.interactionAttempt(msg))
          } else if ((isDecision(msg.type) || msg.type === 'interactive_response') && typeof msg.request_id === 'string') {
            this.trackInteractionClient(msg.session_id, msg.request_id, msg.type, clientWs);
          }
          if (['list_invocations', 'invoke_command', 'read_codex_rate_limits'].includes(msg.type)) {
            const reject = (error: string) => this.send(clientWs, {type:'invocation_result', session_id:msg.session_id, request_id:msg.request_id, error});
            if (typeof msg.request_id !== 'string' || !msg.request_id || msg.request_id.length > 128 || (msg.type === 'invoke_command' && (typeof msg.content !== 'string' || msg.content.length > 32768)) || (msg.invocation_id != null && (typeof msg.invocation_id !== 'string' || msg.invocation_id.length > 128))) { reject('invalid_request'); return; }
            // Use the originating request UUID for the durable timeline receipt.
            // The transport request retains its separate relay-generated identity.
            const receiptID = msg.type === 'invoke_command' && msg.record_command_receipt === true
              && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(msg.request_id) ? msg.request_id : undefined;
            const fingerprint = JSON.stringify([msg.type,msg.session_id,msg.content,msg.invocation_id,receiptID]);
            const existing = [...this.invocationRequests.values()].find(p => p.client === clientWs && p.requestId === msg.request_id);
            if (existing) { if (existing.fingerprint !== fingerprint) reject('request_id_conflict'); else if (existing.reply) this.send(clientWs,existing.reply); return; }
            if (this.invocationRequests.size >= 2048 || [...this.invocationRequests.values()].filter(p => p.client === clientWs && !p.reply).length >= 4) { reject('busy'); return; }
            const id = randomUUID();
            const timer = setTimeout(() => {
              this.invocationRequests.delete(id);
              this.send(clientWs, { type: 'invocation_result', session_id: msg.session_id, request_id: msg.request_id,
                code: 'invocation_timeout', error: '调用超时，请刷新后确认状态' });
            }, 20_000); timer.unref?.();
            this.invocationRequests.set(id,{client:clientWs,daemonId,daemonWs:daemon.ws,sessionId:msg.session_id,requestId:msg.request_id,fingerprint,timer});
            if (!canSend(client.userId, msg, sessionRuntimePolicy, daemonId)) return this.sessionPolicyFailure(clientWs, msg, 'denied')
            this.send(daemon.ws,{type:msg.type,session_id:msg.session_id,request_id:id,content:msg.content,invocation_id:msg.invocation_id,command_receipt_id:receiptID});
            return;
          }
          if (this.clients.get(clientWs) !== client || this.daemons.get(daemonId) !== daemon) return
          if (daemon.ws.readyState !== 1) {
            // Admission can yield while the daemon disconnects. Record the
            // skipped write without calling send or implying agent acceptance.
            if (msg.type === 'user_message') this.messageRequestLog.sent(daemon.ws, outbound, false)
            return
          }
          if (interrupt && (interrupt.daemon!==daemon || daemon.ws.bufferedAmount > 4*1024*1024)) {
            this.send(clientWs,{type:'error',operation:msg.type,session_id:msg.session_id,request_id:msg.request_id,
              code:'daemon_unreachable',queue_hold:interrupt.hold?.queue_hold,retryable:false})
            return
          }
          if (!canSend(client.userId, msg, sessionRuntimePolicy, daemonId)) return this.sessionPolicyFailure(clientWs, msg, 'denied')
          if (process.env.POCKETCTL_PILOT_TICKETS && (!await issuePilotTicket(controlTransaction??this.controlPool,clientWs,client.userId,daemonId,outbound)
            || !canSend(client.userId,msg,sessionRuntimePolicy,daemonId) || this.daemons.get(daemonId)!==daemon || this.clients.get(clientWs)!==client))
            return this.sessionPolicyFailure(clientWs,msg,'denied')
          if (platformStatisticsConfig().enabled && client.userId !== null
            && ['approval_response', 'question_response', 'question_reject', 'interactive_response'].includes(msg.type)
            && typeof msg.request_id === 'string' && msg.request_id.length > 0) {
            // Drive commands already hold this session's fence while validating its runtime policy.
            if (!controlTransaction || daemon.ws.readyState !== 1 || daemon.ws.bufferedAmount > 4 * 1024 * 1024) {
              this.send(clientWs, { type: 'error', operation: msg.type, session_id: msg.session_id,
                request_id: msg.request_id, interaction_attempt_id: this.interactionAttempt(msg),
                code: 'daemon_unreachable', error: 'Interaction delivery unavailable' });
              return;
            }
            this.send(daemon.ws, outbound);
            await recordHumanDecision(controlTransaction, { userId: client.userId, sessionId: msg.session_id, requestId: msg.request_id, type: msg.type });
          } else this.send(daemon.ws, outbound);
          if (msg.type === 'session_interrupt') {
            if (interrupt?.hold) {
              this.send(clientWs,{type:'session_interrupt_receipt',session_id:msg.session_id,request_id:msg.request_id,
                expected_turn_id:msg.expected_turn_id,status:'forwarded',queue_hold:interrupt.hold.queue_hold,
                queue_version:interrupt.hold.queue_version,remaining:interrupt.hold.queue_length})
            }
            console.info('[router] session interrupt forwarded', {
              session_id: msg.session_id, daemon_id: daemonId, request_id: typeof msg.request_id === 'string' ? msg.request_id.slice(0, 128) : undefined,
              expected_turn_id: msg.expected_turn_id,
            })
          }
          // L2 (web-post-send-feedback): ack so the web client clears its ack-timeout.
          if (msg.type === 'user_message' && msg.msg_id) {
            this.send(clientWs, { type: 'user_message_ack', msg_id: msg.msg_id });
          }
          return;
        }
        // daemon_id 已知但 daemon WS 不在线 → daemon 不可达(可重试/等待重连)。
        // user_message 走 nack 让 web 回滚乐观 UI;其它命令回带 code 的 error。
        if (msg.type === 'user_message' && msg.msg_id) {
          this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id, reason: 'daemon_offline' });
        } else {
          if (msg.type === 'session_interrupt') sessionInterruptFailures.inc()
          this.send(clientWs, {
            type: ['list_invocations','invoke_command','read_codex_rate_limits'].includes(msg.type) ? 'invocation_result' : 'error', session_id: msg.session_id, request_id: msg.request_id,
            ...(isDecision(msg.type) || msg.type === 'mcp_elicitation_response' || msg.type === 'session_interrupt'
              ? { operation: msg.type, interaction_attempt_id: this.interactionAttempt(msg) } : {}),
            code: 'daemon_unreachable',
            error: 'daemon offline or reconnecting',
          });
        }
        return;
      }
      // daemon_id 查不到 → 会话不存在(历史已清/ID 错误),无需重试。
      if (msg.type === 'user_message' && msg.msg_id) {
        this.send(clientWs, { type: 'user_message_nack', msg_id: msg.msg_id, reason: 'session_not_found' });
      } else {
        if (msg.type === 'session_interrupt') sessionInterruptFailures.inc()
        this.send(clientWs, {
          type: ['list_invocations','invoke_command','read_codex_rate_limits'].includes(msg.type) ? 'invocation_result' : 'error', session_id: msg.session_id, request_id: msg.request_id,
          ...(msg.type === 'mcp_elicitation_response' || msg.type === 'session_interrupt' ? { operation: msg.type } : {}),
          code: 'session_not_found',
          error: 'session not found',
        });
      }
      return;
    }
    this.send(clientWs, { type: 'error', error: 'session not found or daemon offline' });
  }

  /**
   * Submit a normalized Attention Inbox response through the same live daemon
   * connection used by existing WebSocket clients. This deliberately does not
   * register a synthetic client or track an interaction origin: final state is
   * still driven by the daemon's durable resolution event.
   */
  async submitAttentionInboxInteraction(
    userId: number,
    command: AttentionInteractionCommand,
    automatic = false,
  ): Promise<AttentionInteractionRouteResult> {
    let attempted = false
    try {
      return await db.withSessionMaterializationFence(
        this.controlPool,
        command.session_id,
        async (lockedClient): Promise<AttentionInteractionRouteResult> => {
          const policy = await db.getSessionRuntimePolicy(
            lockedClient as unknown as pg.Pool,
            command.session_id,
            userId,
          ).catch(() => null);
          if (!policy) return { accepted: false, code: 'session_not_found' };
          if (isObserverAgentType(policy.agentType)) {
            return { accepted: false, code: OBSERVER_READ_ONLY_CODE };
          }
          if (!['approval_response', 'question_response', 'question_reject'].includes(command.type)) {
            return { accepted: false, code: 'interaction_unsupported' };
          }

          const daemonId = policy.daemonId;
          if (daemonId) this.sessionToDaemon.set(command.session_id, daemonId);
          if (!daemonId) return { accepted: false, code: 'daemon_unreachable' };
          const daemon = this.daemons.get(daemonId)
          if (this.detailInteractions?.acceptsInboxActions === false || policy.personalReadOnly || policy.syncStoppedAt
            || !await lockPendingInboxInteraction(lockedClient, userId, daemonId, command, daemon?.registrationId)
            || this.daemons.get(daemonId) !== daemon) return { accepted: false, code: 'approval_inactive' }

          if (!canSend(userId, {...command}, policy)
              || (automatic && enrolled(userId) && !allowed(userId, 'automatic', daemonId, policy.source)))
            return { accepted:false, code:'approval_inactive' }
          if (!daemon || daemon.ws.readyState !== 1 || daemon.userId !== userId) {
            if(!await this.isSharedTeamDaemonOnline(daemonId,userId))return {accepted:false,code:'daemon_unreachable'};
            // Only Inbox's already claimed, owner-authorized action reaches
            // this path. The outbox carries delivery, never approval truth.
            if (enrolled(userId)) return { accepted:false, code:'approval_inactive' }
            const queued = await lockedClient.query(`WITH queued AS (
                INSERT INTO team_private_command_outbox(owner_user_id,daemon_id,session_id,request_id,command)
                VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(owner_user_id,session_id,request_id) DO NOTHING RETURNING 1
              ) SELECT pg_notify('team_private_commands','') FROM queued`,[userId,daemonId,command.session_id,command.request_id,JSON.stringify(command)]);
            if (!queued.rows.length) return { accepted:false, code:'approval_inactive' }
            attempted = true
            if (!automatic) await recordHumanDecision(lockedClient, { userId, sessionId: command.session_id, requestId: command.request_id, type: command.type });
            return {accepted:true};
          }

          // Rebuild the outbound object so API-only or caller-controlled fields can
          // never leak into the daemon protocol.
          if (daemon.ws.bufferedAmount > 4 * 1024 * 1024) return { accepted: false, code: 'daemon_unreachable' };
          const outgoing=attentionNativeCommand(command,daemon.collaborationCapabilities,policy.agentType)
          if(process.env.POCKETCTL_PILOT_TICKETS && daemonId===process.env.POCKETCTL_PILOT_DAEMON &&
             (automatic || !command.claim?.personal || !this.detailInteractions ||
              !await issuePilotTicket(lockedClient,command,userId,daemonId,outgoing,command.claim.itemId) ||
              !canSend(userId,outgoing,policy) || this.daemons.get(daemonId)!==daemon || daemon.ws.readyState!==1))
            return {accepted:false,code:'approval_inactive'}
          attempted = true
          this.send(daemon.ws,outgoing)
          if (!automatic) await recordHumanDecision(lockedClient, { userId, sessionId: command.session_id, requestId: command.request_id, type: command.type });
          return { accepted: true };
        },
      );
    } catch (error) {
      if (attempted) throw error
      return { accepted: false, code: 'daemon_unreachable' };
    }
  }

  private shareReplayRead<T>(reads: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
    const existing = reads.get(key);
    if (existing) return existing;
    if (reads.size >= 128) return Promise.reject(new Error('history read capacity exceeded'));
    const pending = work();
    reads.set(key, pending);
    void pending.then(() => reads.delete(key), () => reads.delete(key));
    return pending;
  }

  private async readTaskSnapshot(clientWs: WebSocket, sessionId: string): Promise<any[]> {
    const owner = this.clients.get(clientWs)?.userId;
    if (owner == null) throw new Error('authenticated history scope required');
    const pending = this.shareReplayRead(this.taskSnapshotReads, JSON.stringify([owner, sessionId]), async () => {
      const rows = await db.getLatestAgentTaskListsWithTimeout(this.pool, sessionId);
      // Authorize the completed snapshot inside the same total deadline. A
      // blocked sessions lookup must not retain the response after body success.
      if (!await db.getSessionRuntimePolicy(this.pool, sessionId, owner)) {
        throw new Error('task snapshot no longer authorized');
      }
      return rows;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bound connection acquisition and cold-object IO as well as the server
      // query. Late work stays in the bounded map until it actually finishes.
      const rows = await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('task snapshot deadline')), 1500);
      })]);
      if (this.clients.get(clientWs)?.userId !== owner) throw new Error('history account changed');
      return rows;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private shareReplayReply(clientWs: WebSocket, replies: WeakMap<WebSocket, Map<string, Promise<void>>>, key: string, work: () => Promise<void>): Promise<void> {
    let socketReplies = replies.get(clientWs);
    if (!socketReplies) { socketReplies = new Map(); replies.set(clientWs, socketReplies); }
    return this.shareReplayRead(socketReplies, key, work);
  }

  private sendTaskSnapshot(clientWs: WebSocket, sessionId: string, reqId?: number): Promise<void> {
    return this.shareReplayReply(clientWs, this.taskSnapshotReplies,
      JSON.stringify([this.clients.get(clientWs)?.userId, sessionId, reqId]),
      () => this.performTaskSnapshot(clientWs, sessionId, reqId)).catch(() => {
        this.send(clientWs, { type: 'task_snapshot', session_id: sessionId,
          ...(reqId === undefined ? {} : { req_id: reqId }), status: 'error',
          error: 'task_snapshot_unavailable', retryable: true });
      });
  }

  private async performTaskSnapshot(clientWs: WebSocket, sessionId: string, reqId?: number): Promise<void> {
    const owner = this.clients.get(clientWs)?.userId;
    let result: any;
    try {
      const rows = await this.readTaskSnapshot(clientWs, sessionId);
      result = { status: 'complete', events: rows.map(row => row.payload) };
    } catch {
      result = { status: 'error', error: 'task_snapshot_unavailable', retryable: true };
    }
    // The bounded read rechecks ownership; also fence socket identity changes.
    if (owner == null || this.clients.get(clientWs)?.userId !== owner) return;
    const envelope = (value: any) => ({ type: 'task_snapshot', session_id: sessionId,
      ...(reqId === undefined ? {} : { req_id: reqId }), ...value });
    if (result.status === 'error' || result.events.length === 0) {
      this.send(clientWs, envelope(result));
      return;
    }
    const { frames } = this.buildReplayBatches(result.events, event => event, events => envelope({ status: 'complete', events }));
    frames.forEach((frame, index) => this.send(clientWs, {
      ...frame, status: index === frames.length - 1 ? 'complete' : 'partial',
    }));
  }

  private handleReplay(clientWs: WebSocket, sessionId: string, lastSeq: number, reqId?: number, direction?: string, limit?: number, independentTasks = false, webHistory = false, resumeFrom?: unknown, lazyToolResults = false): Promise<void> {
    return this.shareReplayReply(clientWs, this.replayReplies,
      JSON.stringify([this.clients.get(clientWs)?.userId, sessionId, lastSeq ?? 0, reqId, direction, limit, independentTasks, webHistory, resumeFrom, lazyToolResults]),
      () => this.performReplay(clientWs, sessionId, lastSeq, reqId, direction, limit, independentTasks, webHistory, resumeFrom, lazyToolResults)).catch(() => {
        this.send(clientWs, { type: 'replay_end', session_id: sessionId,
          ...(reqId === undefined ? {} : { req_id: reqId }), count: 0, last_seq: lastSeq,
          has_more: false, error: 'history_unavailable', retryable: true });
      });
  }

  private async performReplay(clientWs: WebSocket, sessionId: string, lastSeq: number, reqId?: number, direction?: string, limit?: number, independentTasks = false, webHistory = false, resumeFrom?: unknown, lazyToolResults = false): Promise<void> {
    const startedAt = Date.now();
    const owner = this.clients.get(clientWs)?.userId;
    const withReq = (obj: any) => reqId !== undefined ? { ...obj, req_id: reqId } : obj;
    const isBackward = direction === 'backward';
    const isPagedForward = direction === 'forward' && limit !== undefined && limit > 0;
    const isInitial = isBackward && (!lastSeq || lastSeq <= 0);
    const lim = (isBackward || isPagedForward) && limit && limit > 0 ? limit : 100;
    try {
      const smallInitialPage = webHistory && isInitial && lim <= 20;
      const key = JSON.stringify([owner, sessionId, lastSeq ?? 0, direction ?? '', lim, isPagedForward, smallInitialPage]);
      const pageKind = isInitial ? 'initial' : isBackward ? 'backward' : isPagedForward ? 'forward' : 'catchup';
      replayPageReads.inc({ page: pageKind, result: this.replayReads.has(key) ? 'shared' : 'requested' });
      let { runtime, currentStatus, events, logicalCount, replayLastSeq, replayNewestSeq, hasMore } =
        await this.shareReplayRead(this.replayReads, key, async () => {
          const runtime = await db.getSessionRuntime(this.pool, sessionId);
          const currentStatus = runtime.status;
          let events: any[];
          let logicalCount = 0;
          let replayLastSeq = lastSeq;
          let replayNewestSeq = lastSeq ?? 0;
          let hasMore = false;
          if (isBackward) {
            const page = await db.getCompleteBackwardReplayPage(
              this.pool,
              sessionId,
              lastSeq && lastSeq > 0 ? lastSeq : undefined,
              lim, undefined, smallInitialPage,
            );
            events = page.events;
            logicalCount = page.logicalCount;
            replayLastSeq = page.oldestId;
            replayNewestSeq = page.events.length > 0 ? page.events[page.events.length - 1].id : (lastSeq ?? 0);
            hasMore = page.hasMore;

          } else if (isPagedForward) {
            const page = await db.getCompleteForwardReplayPage(
              this.pool,
              sessionId,
              lastSeq ?? 0,
              lim,
            );
            events = page.events;
            logicalCount = page.logicalCount;
            replayLastSeq = page.newestId;
            replayNewestSeq = page.newestId;
            hasMore = page.hasMore;
          } else {
            events = await db.getEventsAfter(this.pool, sessionId, lastSeq ?? 0);
            replayNewestSeq = events.length > 0 ? events[events.length - 1].id : (lastSeq ?? 0);
          }
          return { runtime, currentStatus, events, logicalCount, replayLastSeq, replayNewestSeq, hasMore };
        });
      if (owner == null || this.clients.get(clientWs)?.userId !== owner) return;
      if (resumeFrom !== undefined) {
        if (!webHistory || !isPagedForward || !await validateHistoryWindows(this.pool, owner, sessionId, Number(lastSeq), resumeFrom)) {
          this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId, history_reset_required: true }));
          return;
        }
        if (this.clients.get(clientWs)?.userId !== owner) return;
        this.send(clientWs, withReq({ type: 'replay_resume_accepted', session_id: sessionId }));
      }
      const historyWindow = webHistory ? makeHistoryWindow(events, owner, sessionId) : undefined;
      replayNewestSeq = events.reduce((newest: number, event: any) => Math.max(newest, event.id), replayNewestSeq);
      const batchHeader = Buffer.byteLength(JSON.stringify(withReq({ type: 'replay_batch', session_id: sessionId,
        events: [], last_seq: Number.MAX_SAFE_INTEGER, direction: 'backward' })));
      const projected = events.map((row: any) => {
        const payload = publicSessionPayload(row.event_type ?? row.payload?.type, row.payload)
        return payload === row.payload ? row : { ...row, payload }
      })
      const summarized = webHistory && lazyToolResults ? deferToolOutputs(projected, owner, sessionId) : projected
      const wireEvents = webHistory && isBackward ? compactCompletedText(summarized, this.replayBatchMaxBytes - batchHeader) : summarized;
      const { frames: batches, bytes } = this.buildReplayBatches<any>(wireEvents, row => row.payload, (payloads, first, last) => withReq({
        type: 'replay_batch', session_id: sessionId, events: payloads,
        last_seq: isBackward ? (first.replay_first_id ?? first.id) : last.id,
        direction: direction || 'forward',
      }));
      replayPageBytes.observe({ page: pageKind }, bytes);
      this.observeInitialReplayPage({ sessionId, isInitialPage: isInitial,
        eventCount: events.length, logicalCount, batchCount: batches.length,
        payloadBytes: bytes,
        durationMs: Date.now() - startedAt, hasMore });
      if (!await this.sendReplayFrames(clientWs, batches)) return;
      let taskFields = {};
      let supplementalCount = 0;
      if (isInitial || resumeFrom !== undefined) {
        if (independentTasks) taskFields = { task_snapshot_status: 'pending' };
        else {
          try {
            const lists = await this.readTaskSnapshot(clientWs, sessionId);
            if (this.clients.get(clientWs)?.userId !== owner) return;
            const supplemental = lists.filter(list => !events.some((event: any) => event.id === list.id));
            supplementalCount = supplemental.length;
            const extra = this.buildReplayBatches(supplemental, row => row.payload, payloads => withReq({
              type: 'replay_batch', session_id: sessionId, events: payloads,
              last_seq: replayLastSeq, direction: 'backward',
            })).frames;
            if (!await this.sendReplayFrames(clientWs, extra)) return;
            taskFields = { task_snapshot_status: 'complete' };
          } catch {
            taskFields = { task_snapshot_status: 'error', task_snapshot_retryable: true };
          }
        }
      }
      if (this.clients.get(clientWs)?.userId !== owner) return;
      this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId,
        count: events.length + supplementalCount, logical_count: logicalCount, ...(historyWindow ? { history_window: historyWindow } : {}),
        last_seq: isBackward ? replayLastSeq : (events.at(-1)?.id ?? replayLastSeq),
        newest_seq: replayNewestSeq, has_more: hasMore, status: currentStatus,
        turn_started_at: runtime.turnStartedAt, last_activity_at: runtime.lastActivityAt, ...taskFields }));
      if ((isInitial || resumeFrom !== undefined) && independentTasks) await this.sendTaskSnapshot(clientWs, sessionId, reqId);
    } catch (err) {
      console.error('replay error:', err);
      this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId, count: 0, last_seq: lastSeq, has_more: false, error: 'history_unavailable', retryable: true }));
    }
  }

  private observeInitialReplayPage(metrics: {
    sessionId: string;
    isInitialPage: boolean;
    eventCount: number;
    logicalCount: number;
    batchCount: number;
    payloadBytes: number;
    durationMs: number;
    hasMore: boolean;
  }): void {
    if (!metrics.isInitialPage) return;
    if (metrics.payloadBytes < INITIAL_REPLAY_PAYLOAD_WARNING_BYTES
      && metrics.durationMs < INITIAL_REPLAY_DURATION_WARNING_MS) return;
    const { isInitialPage: _isInitialPage, ...observed } = metrics;
    console.warn('[history-replay] initial page threshold exceeded', observed);
  }

  private async handleReplaySubagent(clientWs: WebSocket, sessionId: string, agentId: string, lastSeq?: number, reqId?: number, limit?: number, direction?: string): Promise<void> {
    const client = this.clients.get(clientWs);
    if (client?.userId == null) return;
    const withReq = (obj: any) => reqId !== undefined ? { ...obj, req_id: reqId } : obj;
    const lim = limit && limit > 0 ? limit : 100;
    const isPagedForward = direction === 'forward' && limit !== undefined && limit > 0;
    if (typeof agentId !== 'string' || !agentId || agentId.includes('\0')) {
      this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId, agent_id: agentId, count: 0, logical_count: 0, last_seq: lastSeq ?? 0, newest_seq: lastSeq ?? 0, has_more: false }));
      return;
    }
    try {
      // ZCode children are independent sessions: when the agent_id is itself a
      // child session of this parent, replay the child's own events instead of
      // filtering the parent's bucket by payload agent_id (which would return
      // nothing). Content events are agent_id-tagged so the web routes them
      // into the subagent bucket; lifecycle noise is dropped.
      const independentChild = await db.isIndependentChildSession(this.pool, sessionId, agentId, client.userId);
      const querySessionId = independentChild ? agentId : sessionId;
      const queryAgentId = independentChild ? undefined : agentId;
      const page = isPagedForward
        ? await db.getCompleteForwardReplayPage(this.pool, querySessionId, lastSeq ?? 0, lim, queryAgentId)
        : await db.getCompleteBackwardReplayPage(
            this.pool,
            querySessionId,
            lastSeq && lastSeq > 0 ? lastSeq : undefined,
            lim,
            queryAgentId,
          );
      if (this.clients.get(clientWs) !== client) return;
      let events = page.events;
      if (independentChild) {
        events = events
          .filter(e => SUBAGENT_CHILD_REPLAY_TYPES.has(e.event_type))
          .map(e => ({ ...e, payload: { ...e.payload, agent_id: agentId } }));
      }
      const pageOldestId = page.oldestId;
      const pageNewestId = 'newestId' in page
        ? page.newestId
        : (page.events.length > 0 ? page.events[page.events.length - 1].id : (lastSeq ?? 0));
      if (events.length === 0) {
        this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId, agent_id: agentId, count: 0, logical_count: 0, last_seq: isPagedForward ? pageNewestId : pageOldestId, newest_seq: pageNewestId, has_more: page.hasMore }));
        return;
      }
      const { frames: batches } = this.buildReplayBatches(events, row => row.payload, (payloads, first, last) => withReq({
          type: 'replay_batch',
          session_id: sessionId,
          agent_id: agentId,
          events: payloads,
          last_seq: isPagedForward ? last.id : first.id,
          direction: isPagedForward ? 'forward' : 'backward',
      }));
      if (!await this.sendReplayFrames(clientWs, batches)) return;
      this.send(clientWs, withReq({
        type: 'replay_end',
        session_id: sessionId,
        agent_id: agentId,
        count: events.length,
        logical_count: independentChild ? events.length : page.logicalCount,
        last_seq: isPagedForward ? pageNewestId : pageOldestId,
        newest_seq: pageNewestId,
        has_more: page.hasMore,
      }));
    } catch (err) {
      console.error('replay_subagent error:', err);
      this.send(clientWs, withReq({ type: 'replay_end', session_id: sessionId, agent_id: agentId, count: 0, last_seq: lastSeq ?? 0, has_more: false, error: 'history_unavailable', retryable: true }));
    }
  }

  private buildReplayBatches<T>(
    rows: T[], payloadOf: (row: T) => unknown,
    envelope: (payloads: unknown[], first: T, last: T) => any,
  ): { frames: any[]; bytes: number } {
    const frames: any[] = [];
    let bytes = 0;
    let offset = 0;
    let pending: unknown[] = [];
    let payloadBytes = 0;
    let frameBytes = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const payload = payloadOf(row);
      // PostgreSQL returns JSON values. Undefined array members encode as null.
      const size = Buffer.byteLength(JSON.stringify(payload) ?? 'null');
      const headerSize = (first: T) => Buffer.byteLength(JSON.stringify(envelope([], first, row)));
      let header = headerSize(rows[offset]);
      if (pending.length && (pending.length >= this.replayBatchMaxEvents ||
        header + payloadBytes + 1 + size > this.replayBatchMaxBytes)) {
        frames.push(envelope(pending, rows[offset], rows[i - 1]));
        bytes += frameBytes;
        offset = i;
        pending = [];
        payloadBytes = 0;
        header = headerSize(row);
      }
      payloadBytes += (pending.length ? 1 : 0) + size;
      pending.push(payload);
      frameBytes = header + payloadBytes;
    }
    if (pending.length) {
      frames.push(envelope(pending, rows[offset], rows[rows.length - 1]));
      bytes += frameBytes;
    }
    return { frames, bytes };
  }

  private async handleListSessions(clientWs: WebSocket, userId: number | null, msg: any = {}): Promise<void> {
    try {
      // H-3: a null user (legacy identity) must never enumerate sessions.
      // Fail closed for both the global and per-daemon listings.
      if (userId == null) {
        this.send(clientWs, { type: 'error', error: 'authentication required' });
        return;
      }
      if (typeof msg.daemon_id === 'string' && msg.daemon_id.length > 0) {
        const page = await db.listSessionsPageByDaemon(this.pool, {
          userId: userId ?? undefined,
          daemonId: msg.daemon_id,
          limit: Number.isFinite(Number(msg.limit)) ? Number(msg.limit) : 30,
          cursor: typeof msg.cursor === 'string' ? msg.cursor : null,
        });
        this.send(clientWs, {
          type: 'session_list',
          sessions: page.sessions,
          daemon_id: msg.daemon_id,
          has_more: page.hasMore,
          next_cursor: page.nextCursor,
        });
        return;
      }
      const client = this.clients.get(clientWs);
      const watch = msg.watch_status === true && client?.userId === userId
        ? (client.listWatch ??= { ids: new Set<string>() }) : undefined;
      const pending = new Map<string, SessionListStatus>();
      if (watch) watch.pending = pending;
      try {
        const sessions = await db.listSessionsByUser(this.pool, userId);
        if (watch) {
          if (watch.pending !== pending || this.clients.get(clientWs) !== client) return;
          watch.ids = new Set(sessions.map(row => row.session_id));
          // A status transition delivered while the snapshot was loading must
          // not be overwritten by that snapshot when the client receives it.
          for (const row of sessions) {
            const update = pending.get(row.session_id);
            if (!update) continue;
            row.status = update.status;
            if (update.last_activity_at) row.last_activity_at = update.last_activity_at;
            if (update.turn_started_at) row.turn_started_at = update.turn_started_at;
          }
        }
        this.send(clientWs, { type: 'session_list', sessions });
      } finally {
        if (watch?.pending === pending) watch.pending = undefined;
      }
    } catch (err) { console.error('list_sessions error:', err); this.send(clientWs, { type: 'error', error: 'failed to list sessions' }); }
  }

  /** Check if two user IDs match (both null = legacy, same ID = same user) */
  private async handleListDaemons(clientWs: WebSocket, userId: number | null): Promise<void> {
    try {
      const daemonList: any[] = [];
      const seenIds = new Set<string>();

      // 在线主机:遍历内存 map,逐个用 buildDaemonForUser 组装(保证与单主机
      // HTTP 接口返回字段完全一致)。userId 为 null(未认证)时跳过。
      if (userId) {
        for (const [daemonId, daemon] of this.daemons) {
          if (!this.sameUser(daemon.userId, userId)) continue;
          const entry = await this.buildDaemonForUser(daemonId, userId);
          if (entry) { daemonList.push(entry); seenIds.add(daemonId); }
        }

        // 离线主机:补 DB 里该用户名下、不在内存 map 中的 daemon。
        // 启动宽限期内乐观置 online,避免 relay 刚重启时列表闪烁/清空。
        try {
          const result = await this.pool.query(
            `SELECT daemon_id FROM daemons WHERE user_id = $1`,
            [userId]
          )
          for (const row of result.rows) {
            if (seenIds.has(row.daemon_id)) continue
            const entry = await this.buildDaemonForUser(row.daemon_id, userId)
            if (entry) daemonList.push(entry)
          }
        } catch (e) { console.error('list_daemons db:', e) }
      }

      console.log('[router] list_daemons sending', daemonList.length, 'daemons to user', userId);
    this.send(clientWs, { type: 'daemon_list', daemons: daemonList });
    } catch (err) { console.error('list_daemons error:', err); }
  }

  /**
   * 组装单个 daemon 的快照对象,供 WS 的 list_daemons 与 HTTP 单主机查询共用。
   * 在线(内存 map 里有)→ 带完整字段含 cpu/mem/disk 指标;
   * 离线(仅 DB 里有)→ 字段较少。
   * optimistic=true(默认,WS 全量列表用):relay 启动宽限期内乐观置 online,
   *   防止 relay 刚重启时整页列表闪烁/清空;
   * optimistic=false(HTTP 单主机刷新用):如实返回 DB 记录的真实 status——
   *   能走到离线分支说明内存 map 里没有活跃连接,该主机此刻就是离线的,
   *   单卡刷新的核心诉求是看真实状态,乐观值反而会误导。
   * 返回 null 表示该 daemon 不存在或不属于该用户(调用方据此回 404)。
   */
  async buildDaemonForUser(daemonId: string, userId: number, optimistic = true): Promise<any | null> {
    // 1) 在线:走内存 map,字段最全
    const conn = this.daemons.get(daemonId);
    if (conn && this.sameUser(conn.userId, userId)) {
      const alias = await db.getDaemonAlias(this.pool, daemonId);
      const metrics = this.daemonMetrics.get(daemonId);
      const countsRow = await this.pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status IN ('running','busy','retry'))::int AS active
         FROM sessions
         WHERE user_id = $1 AND daemon_id = $2 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')`,
        [userId, daemonId]
      );
      const counts = countsRow.rows[0];
      return {
        daemon_id: conn.daemonId,
        hostname: conn.hostname,
        agents: conn.agents,
        daemon_online: true,
        daemon_alias: alias,
        status: 'online',
        os: conn.os || 'unknown',
        ip: conn.ip || 'unknown',
        port: conn.port || '',
        arch: conn.arch || '',
        version: conn.version || '',
        started_at: conn.startedAt || 0,
        last_heartbeat: conn.lastHeartbeatAt,
        cpu_pct: metrics?.cpuPct ?? null,
        mem_pct: metrics?.memPct ?? null,
        disk_pct: metrics?.diskPct ?? null,
        active_sessions: counts?.active ?? 0,
        total_sessions: counts?.total ?? 0,
      };
    }

    // 2) 离线:查 DB,校验归属,启动宽限期内乐观 online
    try {
      const result = await this.pool.query(
        `SELECT daemon_id, hostname, agents, alias, status, last_heartbeat, user_id
         FROM daemons WHERE daemon_id = $1`,
        [daemonId]
      );
      const row = result.rows[0];
      if (!row || row.user_id !== userId) return null;

      const countsRow = await this.pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status IN ('running','busy','retry'))::int AS active
         FROM sessions
         WHERE user_id = $1 AND daemon_id = $2 AND session_id NOT LIKE 'pending-%' AND content_state NOT IN ('deleting','deleted')`,
        [userId, daemonId]
      );
      const counts = countsRow.rows[0];
      // 乐观:仅 WS 全量列表在启动宽限期内用,防列表闪烁;
      // 单主机刷新如实返回真实 status(走到这里 = 内存无活跃连接 = 已离线)。
      const inStartupWindow = (Date.now() - this.startedAt) < this.listGraceMs;
      const dbOnline = row.status === 'online' && Date.now() - new Date(row.last_heartbeat).getTime() < this.heartbeatTimeoutMs;
      // Restart grace can preserve recent online presence, never resurrect an
      // explicitly offline host or a stale heartbeat from before the restart.
      const optimisticOnline = optimistic && inStartupWindow && dbOnline;
      const demoOnline = isAppReviewDemoDaemon(row.daemon_id);
      const isOnline = demoOnline || optimisticOnline || (!optimistic && dbOnline);
      return {
        daemon_id: row.daemon_id,
        hostname: row.hostname,
        agents: row.agents || [],
        daemon_online: isOnline,
        daemon_alias: row.alias,
        status: isOnline ? 'online' : 'offline',
        last_seen_at: row.last_heartbeat,
        active_sessions: counts?.active ?? 0,
        total_sessions: counts?.total ?? 0,
      };
    } catch (e) {
      console.error('buildDaemonForUser db:', e);
      return null;
    }
  }

  /** Force-kick a daemon from the Web settings page. */
  // C4c: forward agent upgrade request to daemon. Result pushed back via upgrade_result event.
  async handleUpgrade(daemonId: string, userId: number, agent: string): Promise<{ success: boolean; error?: string }> {
    const daemon = this.daemons.get(daemonId);
    if (!daemon || daemon.userId !== userId) {
      return { success: false, error: 'forbidden' };
    }
    if (daemon.ws.readyState !== 1) {
      return { success: false, error: 'daemon offline' };
    }
    this.send(daemon.ws, { type: 'upgrade_agent', agent: agent || 'claude-code' });
    return { success: true };
  }

  async handleForceKick(daemonId: string, userId: number): Promise<{ success: boolean; error?: string }> {
    return this.withDaemonRegistrationLock(daemonId, () => this.handleForceKickLocked(daemonId, userId));
  }

  private async handleForceKickLocked(daemonId: string, userId: number): Promise<{ success: boolean; error?: string }> {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) {
      return { success: false, error: 'daemon not found or offline' };
    }
    if (daemon.userId !== userId) {
      return { success: false, error: 'forbidden' };
    }

    // Revoke the token captured with this exact in-memory generation. Reading
    // daemons.active_token_jti after an await could revoke a replacement token.
    let revoked = !daemon.tokenJti;
    if (daemon.tokenJti) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await db.revokeToken(this.controlPool, daemon.tokenJti, userId, 'force_kick');
          revoked = true;
          break;
        } catch (e) {
          console.error('force_kick revoke:', e);
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        }
      }
    }
    if (!revoked) {
      // Keep the existing generation online and usable: claiming success after
      // a failed revoke would let the still-valid token reconnect immediately.
      return { success: false, error: 'token revocation failed' };
    }

    // Audit is observability, not the security commit. Never keep the daemon
    // alive or hold the registration chain while waiting for audit storage.
    void db.insertAuditLog(this.pool, userId, 'force_kick', {
      daemon_id: daemonId,
      hostname: daemon.hostname,
      registration_id: daemon.registrationId,
    }).catch((e) => console.error('force_kick audit:', e));

    // Cancel any pending takeover timer only after the revoke security commit.
    const takeover = this.takeoverTimers.get(daemonId);
    if (takeover) {
      clearTimeout(takeover.timer);
      this.takeoverTimers.delete(daemonId);
    }

    if (daemon.ws.readyState === 1) {
      this.send(daemon.ws, {
        type: 'kicked',
        reason: 'force_kick',
        message: '管理员已强制下线此设备',
        grace_period_seconds: 0,
      });
      daemon.ws.close();
    }

    // Unregister only the generation captured before the awaits. Registration
    // shares this lock, but identity guards also protect cross-relay successors.
    const current = this.daemons.get(daemonId);
    if (current?.ws === daemon.ws && current.registrationId === daemon.registrationId) {
      this.cancelDaemonRevocationGate(daemon.registrationId);
      this.disconnectPilot(daemon.registrationId)
      this.daemons.delete(daemonId);
      this.daemonSeq.delete(daemonId);
      this.daemonMetrics.delete(daemonId);
    }
    const offlineTimer = this.pendingOfflineTimers.get(daemonId);
    if (offlineTimer) {
      clearTimeout(offlineTimer);
      this.pendingOfflineTimers.delete(daemonId);
    }
    // Cleanup is not part of the revoke/close security commit. Keep it outside
    // the registration chain; bounded attempts and the generation CAS make a
    // late completion harmless to a replacement.
    void this.setDaemonOfflineWithRetry(daemonId, daemon.registrationId)
      .catch((e) => console.error('force_kick offline cleanup:', e));

    return { success: true };
  }

  async handleDeleteDaemon(daemonId: string, userId: number): Promise<{ success: boolean; error?: string }> {
    const daemon = this.daemons.get(daemonId);
    if (daemon && daemon.userId !== userId) {
      return { success: false, error: 'forbidden' };
    }

    if (daemon) this.cancelDaemonRevocationGate(daemon.registrationId);

    if (daemon?.ws.readyState === 1) {
      this.send(daemon.ws, {
        type: 'kicked',
        reason: 'host_unbound',
        message: '该主机已从账号中删除，请重新登录后再连接',
        grace_period_seconds: 0,
      });
      daemon.ws.close();
    }

    const takeover = this.takeoverTimers.get(daemonId);
    if (takeover) {
      clearTimeout(takeover.timer);
      this.takeoverTimers.delete(daemonId);
    }
    const offlineTimer = this.pendingOfflineTimers.get(daemonId);
    if (offlineTimer) {
      clearTimeout(offlineTimer);
      this.pendingOfflineTimers.delete(daemonId);
    }

    try {
      await db.revokeDaemonToken(this.controlPool, daemonId, userId, 'user_revoke');
      const deleted = await db.deleteDaemon(this.controlPool, userId, daemonId);
      if (!deleted) return { success: false, error: 'daemon not found or not owned' };
    } catch (e) {
      console.error('delete daemon:', e);
      return { success: false, error: 'failed to delete daemon' };
    }

    if(daemon)this.disconnectPilot(daemon.registrationId)
    this.daemons.delete(daemonId);
    this.daemonMetrics.delete(daemonId);
    this.knownOffline.delete(daemonId);
    this.broadcastQuotaStatus(userId).catch(console.error);
    return { success: true };
  }

  async isSharedTeamDaemonOnline(daemonId:string,owner:number):Promise<boolean>{
    if(this.ownsTeamDaemon(daemonId,owner))return true;
    const row=(await this.pool.query(`SELECT status,last_heartbeat FROM daemons WHERE daemon_id=$1 AND user_id=$2`,[daemonId,owner])).rows[0];
    return Boolean(row && row.status==='online' && Date.now()-new Date(row.last_heartbeat).getTime()<this.heartbeatTimeoutMs);
  }

  async drainTeamPrivateCommands():Promise<number>{
    const ids=[...this.daemons.values()].filter(d=>d.ws.readyState===1).map(d=>d.daemonId);
    if(!ids.length)return 0;
    const decisions: pg.QueryResultRow[] = []
    let count = 0
    const client=await this.controlPool.connect();
    try{
      await client.query('BEGIN');
      const rows=(await client.query(`SELECT * FROM team_private_command_outbox WHERE state='pending' AND daemon_id=ANY($1::text[]) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20`,[ids])).rows;
      count = rows.length
      for(const row of rows){
        const daemon=this.daemons.get(row.daemon_id);
        if(!daemon||daemon.userId!==Number(row.owner_user_id)||daemon.ws.readyState!==1)continue;
        if(new Date(row.expires_at).getTime()<=Date.now()){await client.query(`UPDATE team_private_command_outbox SET state='expired',command=command-'answers' WHERE command_id=$1`,[row.command_id]);continue;}
        const command=row.command;
        if(command?.type==='session_sync_detach'){
          if(command.registration_id!==daemon.registrationId)continue;
          const allowed=daemon.supportsSessionSync && await canDeliverSyncStop(client,Number(row.owner_user_id),
            row.daemon_id,row.session_id,row.request_id,daemon.registrationId,this.heartbeatTimeoutMs);
          if(!allowed || this.daemons.get(row.daemon_id)!==daemon || daemon.ws.readyState!==1){
            await client.query("UPDATE team_private_command_outbox SET state='expired' WHERE command_id=$1",[row.command_id]);
            continue;
          }
          this.send(daemon.ws,{type:'session_sync_detach',session_id:row.session_id,request_id:row.request_id});
          await client.query("UPDATE team_private_command_outbox SET state='delivered' WHERE command_id=$1",[row.command_id]);
          continue;
        }
        if(!['approval_response','question_response','question_reject'].includes(command?.type)||command.session_id!==row.session_id||command.request_id!==row.request_id)continue;
        // Consume the right to dispatch durably BEFORE any socket write.
        // A crash in either phase must never make a possibly sent row pending.
        await client.query("UPDATE team_private_command_outbox SET state='expired',command='{}' WHERE command_id=$1",[row.command_id])
        decisions.push(row)
      }
      await client.query('COMMIT')
    } catch(error) { await client.query('ROLLBACK'); throw error } finally { client.release() }

    for (const row of decisions) {
      await db.withSessionMaterializationFence(this.controlPool, row.session_id, async locked => {
        const userId = Number(row.owner_user_id)
        const daemon = this.daemons.get(row.daemon_id)
        const policy = await db.getSessionRuntimePolicy(locked as unknown as pg.Pool, row.session_id, userId)
        if (!daemon || daemon.userId !== userId || !policy || policy.daemonId !== row.daemon_id
          || policy.personalReadOnly || policy.syncStoppedAt || isObserverAgentType(policy.agentType)
          || this.detailInteractions?.acceptsInboxActions === false
          || !await lockPendingInboxInteraction(locked, userId, row.daemon_id, row.command, daemon.registrationId)
          || new Date(row.expires_at).getTime() <= Date.now()
          || this.daemons.get(row.daemon_id) !== daemon || daemon.ws.readyState !== 1
          || daemon.ws.bufferedAmount > 4 * 1024 * 1024) return
        if (enrolled(userId)) return // older outbox rows lack an authenticated automation scope
        this.send(daemon.ws, attentionNativeCommand(row.command, daemon.collaborationCapabilities, policy.agentType))
        await locked.query("UPDATE team_private_command_outbox SET state='delivered' WHERE command_id=$1",[row.command_id])
      })
    }
    return count
  }

  localPauseDaemons(): string[] {
    return Array.from(this.daemons).filter(([,d]) => d.ws.readyState===1 && d.supportsSessionSync
      && d.collaborationCapabilities.includes('team_sync_pause_v1')).map(([id])=>id)
  }

  ownsTeamDaemon(daemonId:string,ownerUserId:number):boolean {
    const daemon=this.daemons.get(daemonId);
    return Boolean(daemon && daemon.userId===ownerUserId && daemon.ws.readyState===1);
  }

  sendTeamCommand(daemonId: string, ownerUserId: number, capability: string, command: Record<string, unknown>): boolean {
    const daemon = this.daemons.get(daemonId);
    if (!daemon || daemon.ws.readyState !== 1 || daemon.userId !== ownerUserId
      || !daemon.collaborationCapabilities.includes(capability)) return false;
    if (enrolled(ownerUserId) && !allowed(ownerUserId, 'automatic', daemonId, 'daemon')) return false
    this.send(daemon.ws, command);
    return true;
  }

  isTeamDaemonOnline(daemonId: string, ownerUserId: number): boolean {
    const daemon = this.daemons.get(daemonId);
    return Boolean(daemon && daemon.ws.readyState === 1 && daemon.userId === ownerUserId);
  }

  /** Broadcast a message to all clients of the given user. */
  broadcastToUser(userId: number, data: any): void {
    for (const [ws, c] of this.clients) {
      if (ws.readyState === 1 && this.sameUser(c.userId, userId)) {
        this.send(ws, data);
      }
    }
  }

  broadcastTeamEvent(teamSessionId: string, participantUserIds: number[], event: unknown): Promise<void> {
    // Direct producers may have captured an older audience. Never revoke a
    // newly joined member merely because that earlier list omitted them.
    return this.queueTeamEvents([{ teamSessionId, event }], new Set(participantUserIds))
      .catch(error => console.error('[team] event delivery failed', { error }));
  }

  broadcastTeamEvents(events: TeamEvent[], db: pg.PoolClient): Promise<void> {
    return this.queueTeamEvents(events.map(event => ({teamSessionId:event.team_session_id, event})), undefined, db);
  }

  private queueTeamEvents(events: {teamSessionId:string; event:unknown}[], audience?: Set<number>, db?: pg.PoolClient) {
    const work = this.teamEventQueue.then(async () => {
      const byUser = new Map<number, ClientConnection[]>();
      for (const client of this.clients.values()) {
        const {userId, ws} = client;
        if (ws.readyState !== 1 || userId === null || (audience && !audience.has(userId))) continue;
        const connections = byUser.get(userId) ?? [];
        connections.push(client);
        byUser.set(userId, connections);
      }
      if (!byUser.size || !events.length) return;
      const rooms = new Set(events.map(e => e.teamSessionId));
      const allowed = await this.authorizeTeamClients([...rooms], [...byUser.keys()], db);
      // No await between this fresh authorization and the ordered sends.
      // Recheck the socket and its current subscriptions after the query.
      for (const [user, clients] of byUser) {
        for (const client of clients) {
          if (this.clients.get(client.ws) !== client) continue;
          for (const room of client.subscribedTeamSessions) {
            if (rooms.has(room) && !allowed.get(room)?.has(user)) this.dropTeamSubscription(client, room);
          }
        }
      }
      for (const {teamSessionId, event} of events) {
        const members = allowed.get(teamSessionId);
        if (!members) continue;
        for (const user of members) {
          for (const client of byUser.get(user) ?? []) {
            const {ws, subscribedTeamSessions} = client;
            if (this.clients.get(ws) !== client || ws.readyState !== 1) continue;
            this.send(ws, { type:'team_collaboration_session_changed', team_session_id:teamSessionId });
            if (subscribedTeamSessions.has(teamSessionId)) {
              this.send(ws, { type:'team_collaboration_event', protocol:'team_collaboration_v1', team_session_id:teamSessionId, event });
            }
          }
        }
      }
    });
    // Roll back a failed journal batch, but keep the queue usable for its retry.
    this.teamEventQueue = work.catch(() => {});
    return work;
  }

  private async authorizeTeamClients(rooms: string[], users: number[], db?: pg.PoolClient) {
    const authorizer = this.teamSubscriptionAuthorizer;
    if (authorizer?.authorizedParticipants) return authorizer.authorizedParticipants(rooms, users, db);
    const allowed = new Map<string, Set<number>>();
    if (!authorizer) return allowed;
    for (const room of rooms) {
      const members = new Set<number>();
      for (const user of users) {
        if (await authorizer.canSubscribe(user, room)) members.add(user);
      }
      allowed.set(room, members);
    }
    return allowed;
  }

  private dropTeamSubscription(client: ClientConnection, teamSessionId: string) {
    if (client.subscribedTeamSessions.delete(teamSessionId)) {
      this.send(client.ws, {type:'team_collaboration_access_revoked', team_session_id:teamSessionId});
    }
  }

  revokeTeamSubscription(teamSessionId: string, userId: number): void {
    for (const client of this.clients.values()) {
      if (client.userId === userId) this.dropTeamSubscription(client, teamSessionId);
    }
  }

  async revalidateTeamSubscriptions(): Promise<void> {
    if (!this.teamSubscriptionAuthorizer) return;
    const subscriptions = [...this.clients.values()]
      .filter(c => c.userId !== null && c.ws.readyState === 1 && c.subscribedTeamSessions.size)
      .map(client => ({client, rooms:[...client.subscribedTeamSessions]}));
    if (!subscriptions.length) return;
    const rooms = [...new Set(subscriptions.flatMap(s => s.rooms))];
    const users = [...new Set(subscriptions.map(s => s.client.userId!))];
    const allowed = await this.authorizeTeamClients(rooms, users);
    for (const {client, rooms} of subscriptions) {
      if (this.clients.get(client.ws) !== client) continue;
      for (const room of rooms) {
        if (!allowed.get(room)?.has(client.userId!)) this.dropTeamSubscription(client, room);
      }
    }
  }

  private sameUser(a: number | null, b: number | null): boolean {
    if (a === null && b === null) return true;  // both legacy
    return a === b;
  }

  // A single complete logical stream can exceed the socket's hard limit.
  // Yield on a real write completion before enqueueing the rest of a large
  // page. Never hold a database lease or emit replay_end for a partial page.
  private async sendReplayFrames(ws: WebSocket, frames: unknown[]): Promise<boolean> {
    const registration = this.clients.get(ws);
    const current = () => ws.readyState === 1 && registration && this.clients.get(ws) === registration;
    for (const frame of frames) {
      if (!current()) return false;
      if (!(ws.bufferedAmount >= 1024 * 1024)) {
        this.send(ws, frame);
        continue;
      }
      const ok = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          if (current()) ws.close(1013, 'client_backpressure_reconnect');
          resolve(false);
        }, 5000);
        try {
          this.send(ws, frame, error => {
            clearTimeout(timer);
            if (error && current()) ws.close(1013, 'client_backpressure_reconnect');
            resolve(!error);
          });
        } catch (err) {
          clearTimeout(timer);
          throw err;
        }
      });
      if (!ok) return false;
    }
    return !!current();
  }

  private send(ws: WebSocket, data: any, written?: (err?: Error) => void): void {
    const client = this.clients.get(ws)
    if (client) {
      // Stored capabilities belong to a session, never to a replacement
      // daemon registration. Historical frames cannot renew control.
      const projectControl = (row: any, historical = false) => {
        if (!Array.isArray(row?.capabilities) || !row.capabilities.some((c: string) => inputTransports.includes(c))) return row
        const host = row.daemon_id ?? this.sessionToDaemon.get(row.session_id)
        const current = host && this.daemons.get(host)
        const live = !historical && current && current.userId === client.userId && current.ws.readyState === 1
        return { ...row, capabilities: row.capabilities.filter((cap: string) => !inputTransports.includes(cap)
          || (live && current.inputTransports?.includes(cap))) }
      }
      if (data.type === 'session_list' && Array.isArray(data.sessions)) {
        data = { ...data, sessions: data.sessions.map((row: any) => projectControl(row)) }
      } else if (data.type === 'replay_batch') {
        data = { ...data, events: data.events.map((row: any) => projectControl(row, true)) }
      } else if (data.session_id) data = projectControl(data)
    }
    if (client && (data.type === 'user_message_receipt' || data.type === 'replay_batch')) {
      const project = (event: any) => {
        if (event?.type !== 'user_message_receipt' || receiptStatus(event) !== 'unknown') return event
        return client.inputReceiptV2 ? {...event,status:'unknown',retryable:false} : null
      }
      if (data.type === 'replay_batch') data = {...data,events:data.events.map(project).filter(Boolean)}
      else if (!(data = project(data))) return
    }
    if (ws.readyState !== 1) {
      this.messageRequestLog.sent(ws, data, false);
      return;
    }
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      ws.close(1013, 'client_backpressure_reconnect');
      written?.(new Error('backpressure'));
      return;
    }
    if (written) ws.send(JSON.stringify(data), written);
    else ws.send(JSON.stringify(data));
    this.messageRequestLog.sent(ws, data, true);
  }
}

// Older native daemons use the original boolean Claude Hook reply. Preserve
// that protocol for already admitted Inbox requests after a daemon rollback.
function attentionNativeCommand(command:Record<string,any>,capabilities?:string[],provider?:string):Record<string,unknown>{
 const base={type:command.type,session_id:command.session_id,request_id:command.request_id,
   ...(command.claim?.personal ? {interaction_attempt_id:randomUUID()} : {})}
 if(command.type==='approval_response'){
  if(['claude-code','dsh'].includes(provider??'')&&!capabilities?.includes('team_private_interactions_v2')&&['once','reject'].includes(command.action))return {...base,approved:command.action==='once'}
  return {...base,action:command.action}
 }
 if(command.type==='question_response')return {...base,answers:command.answers}
 return base
}

// Deliberately omit credentials, account IDs, upsells and redeemable credit IDs.
function sanitizeCodexQuota(value:any):any {
 if(value?.kind!=='codex_rate_limits')return null;
 return {kind:value.kind,codex_home_id:value.codex_home_id,reset_supported:value.reset_supported===true,scope_id:value.scope_id,observed_at:value.observed_at,status:value.status,plan_type:value.plan_type,exhausted:value.exhausted,usage_notice:value.usage_notice==null?null:{remaining_percent:value.usage_notice.remaining_percent,duration_minutes:value.usage_notice.duration_minutes,resets_at:value.usage_notice.resets_at},
 buckets:Array.isArray(value.buckets)?value.buckets.slice(0,32).map((b:any)=>({id:b.id,name:b.name,plan_type:b.plan_type,exhausted:b.exhausted,windows:Array.isArray(b.windows)?b.windows.slice(0,2).map((w:any)=>({remaining_percent:w.remaining_percent,duration_minutes:w.duration_minutes,resets_at:w.resets_at})):[]})):[],
 reset_credits:value.reset_credits==null?null:{available_count:value.reset_credits.available_count,credits:Array.isArray(value.reset_credits.credits)?value.reset_credits.credits.slice(0,64).map((c:any)=>({expires_at:c.expires_at,...(typeof c.card_ref === "string" && /^[a-f0-9]{64}$/.test(c.card_ref) ? {card_ref:c.card_ref} : {})})):null}};
}

function sanitizeQuotaReset(value:any):any{
 if(value?.kind!=='quota_reset'||typeof value.scope_id!=='string'||!/^[a-f0-9]{32}$/.test(value.scope_id)||!['reset','alreadyRedeemed','nothingToReset','noCredit','unknown','notFound','unsupported'].includes(value.outcome))return null;
 return {kind:'quota_reset',scope_id:value.scope_id,outcome:value.outcome};
}
function resetEvents(rows: unknown, codex: boolean) {
  const kinds = codex ? ['granted', 'used'] : ['FIVE_HOUR', 'WEEK'];
  if (!Array.isArray(rows) || rows.length > (codex ? 512 : 2)) return undefined;
  const events: {kind:string; occurred_at:number}[] = [];
  for (const row of rows) {
    if (!kinds.includes(row?.kind) || !Number.isSafeInteger(row.occurred_at)
        || row.occurred_at <= 0 || row.occurred_at > 253402300799) return undefined;
    if (!codex && events.some(event => event.kind === row.kind)) return undefined;
    events.push({kind: row.kind, occurred_at: row.occurred_at});
  }
  return events;
}
function sanitizeCodexHistory(value: any, scope: string | undefined) {
  if (!scope || value?.kind !== 'codex_reset_history' || value.scope_id !== scope) return null;
  const events = resetEvents(value.events, true);
  return events ? {kind: 'codex_reset_history', scope_id: scope, events} : null;
}
function sanitizeZcodeResetCards(value:any):any{
 if(!value||!['ok','unavailable','authentication_required'].includes(value.status))return null;
 const recent = value.status === 'ok' ? resetEvents(value.recent_uses, false) : undefined;
 return {status:value.status,...(recent ? {recent_uses:recent} : {}),cards:value.status==='ok'&&Array.isArray(value.cards)?value.cards.slice(0,2).map((c:any)=>({reset_type:c.reset_type,available_count:c.available_count,expires_at:Array.isArray(c.expires_at)?c.expires_at.slice(0,64):[]})):null};
}

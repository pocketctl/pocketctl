import { ensurePlatformStatisticsSchema } from './platform-statistics/schema.js'
import { startPlatformStatisticsCollector } from './platform-statistics/collector.js'
import { createWorkerMetricsServer } from './worker-observability.js'
import { hostname } from 'node:os'
import { pathToFileURL } from 'node:url'
import type pg from 'pg'
import { createPool, parseDBUrl } from './db.js'
import {relaySharedTarget,assertSharedRelayRuntime,assertRelaySchemaContract} from './schema-runtime.js'
import { InboxRepository } from './ingress/inbox-repository.js'
import { createInboxWorker } from './inbox-worker.js'
import { InboxRetention } from './inbox-retention.js'
import { EventMaterializer } from './materialization/event-materializer.js'
import { RealtimeOutboxWriter } from './materialization/realtime-outbox.js'
import type { RuntimeMaterializationHooks } from './materialization/types.js'
import {
  assertTokenUsageFeatureDependencies,
  tokenUsageFeatures,
} from './config/token-usage.js'
import { assertTokenUsageWriteContinuity } from './token-usage/lifecycle.js'
import { extensionV2ModeFromEnv, resolveExtensionConfig } from './extensions/config.js'
import { assertExtensionSchema } from './extensions/schema.js'
import { projectFeedBatch, observeProjectorBacklog, recordProjectorRetry } from './extensions/feed-projector.js'
import { runFeedRetentionOnce } from './extensions/retention.js'
import { createExtensionProjectorRuntime } from './extensions/runtime.js'
import { resolveSessionDocumentConfig } from './session-documents/config.js'
import { SessionDocumentArtifactMaterializer } from './session-documents/materializer.js'
import { SessionDocumentRepository } from './session-documents/repository.js'
import { assertSessionDocumentSchema } from './session-documents/schema.js'
import { sessionDocumentBytes, sessionDocumentRecords } from './metrics.js'
import { TeamDispatchService } from './team/dispatch-service.js'
import { createTeamEventProjector, fenceLiveTextTeamProjection } from './team/event-projector.js'
import { TeamMemorySourceProjector } from './team/memory-source-projector.js'
import { resolveTeamCollaborationConfig, teamDeliveryMemoryEnabled, teamExternalExecutorEnabled } from './team/config.js'
import { createTeamRunWorker } from './team/run-worker.js'
import { sessionLifecycleConfig } from './session-lifecycle/config.js'
import { assertSessionLifecycleSchema } from './session-lifecycle/schema.js'
import { installConfiguredHistoryReader,configuredArchiveStorage } from './session-history/runtime.js'
import { createSessionLifecycleWorker } from './session-lifecycle/worker.js'
import { assertUsageCallWriterSchema } from './usage-analytics/schema.js'
import { assertHistorySchema } from './usage-analytics/history-schema.js'
import { createHistoryWorker } from './usage-analytics/history-worker.js'

const EXTENSION_PROJECTOR_INTERVAL_MS = 500

const RETENTION_INTERVAL_MS = 60_000
// Connection checkout remains 1s; a claimed durable batch needs enough time
// to complete its transactional materialization without a false timeout.
export const EVENT_WORKER_STATEMENT_TIMEOUT_MS = 30_000

export function createStandaloneMaterializationHooks(): RuntimeMaterializationHooks {
  // Request-ID dedup is authoritative in events(session_id,event_hash) plus
  // effect_status/effect_step. Process-local state would reset with the Worker.
  return {}
}

interface RetentionLoopOptions {
  retention: { runOnce(): Promise<unknown> };
  intervalMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function createRetentionLoop(options: RetentionLoopOptions) {
  const intervalMs = Math.max(1, Math.trunc(options.intervalMs ?? RETENTION_INTERVAL_MS))
  const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
  let timer: ReturnType<typeof setTimeout> | undefined
  let activeRun: Promise<void> | undefined
  let stopped = true
  let nextDelayMs = intervalMs

  const schedule = (delayMs: number): void => {
    if (stopped || timer) return
    timer = setTimer(() => {
      timer = undefined
      void runOnce()
        .catch((error) => console.error('[inbox-retention] cleanup failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }))
        .finally(() => schedule(nextDelayMs))
    }, delayMs)
    timer.unref?.()
  }

  const runOnce = async (): Promise<void> => {
    if (activeRun) return activeRun
    nextDelayMs = intervalMs
    const run = options.retention.runOnce().then(value => {
      if (!value || typeof value !== 'object') return
      const stats = value as { moreWork?: boolean; failures?: unknown[] }
      if (stats.failures?.length) console.error('[inbox-retention] partial cleanup', value)
      else console.info('[inbox-retention] cleanup completed', value)
      // Failed stages back off inside InboxRetention; healthy full batches
      // must keep draining independently.
      if (stats.moreWork) nextDelayMs = Math.min(1000, intervalMs)
    })
    activeRun = run
    try {
      await run
    } finally {
      if (activeRun === run) activeRun = undefined
    }
  }

  return {
    start(): void {
      if (!stopped) return
      stopped = false
      schedule(0)
    },
    async stop(): Promise<void> {
      stopped = true
      if (timer) {
        clearTimer(timer)
        timer = undefined
      }
      await activeRun
    },
  }
}

interface WorkerRuntimeDeps {
  observability?: {start(): Promise<void>; stop(): Promise<void>};
  assertSchemaReady(): Promise<void>;
  worker: { start(): void; stop(): Promise<void> };
  retention: { start(): void; stop(): Promise<void> };
  /** ADR-0003 feed projector; absent in off mode. */
  extensionProjector?: { start(): void; stop(): Promise<void> };
  teamRunWorker?: { start(): void; stop(): Promise<void> };
  lifecycleWorker?: { start(): void; stop(): Promise<void> };
  usageHistoryWorker?: { start(): void; stop(): Promise<void> };
  pool: { end(): Promise<void> };
}

export function createWorkerRuntime(deps: WorkerRuntimeDeps) {
  let started = false
  let workerStarted = false
  let retentionStarted = false
  let closed = false
  let stopRun: Promise<void> | undefined

  const closePool = async (): Promise<void> => {
    if (closed) return
    closed = true
    await deps.pool.end()
  }

  return {
    async start(): Promise<void> {
      if (started) return
      try {
        await deps.assertSchemaReady()
        await deps.observability?.start()
        deps.worker.start()
        workerStarted = true
        deps.retention.start()
        retentionStarted = true
        deps.extensionProjector?.start()
        deps.teamRunWorker?.start()
        deps.lifecycleWorker?.start()
        deps.usageHistoryWorker?.start()
        started = true
      } catch (error) {
        await Promise.allSettled([
          ...(deps.observability ? [deps.observability.stop()] : []),
          ...(workerStarted ? [deps.worker.stop()] : []),
          ...(retentionStarted ? [deps.retention.stop()] : []),
          ...(deps.extensionProjector ? [deps.extensionProjector.stop()] : []),
          ...(deps.teamRunWorker ? [deps.teamRunWorker.stop()] : []),
          ...(deps.lifecycleWorker ? [deps.lifecycleWorker.stop()] : []),
          ...(deps.usageHistoryWorker ? [deps.usageHistoryWorker.stop()] : []),
        ])
        workerStarted = false
        retentionStarted = false
        await closePool()
        throw error
      }
    },
    async stop(_signal = 'shutdown'): Promise<void> {
      if (stopRun) return stopRun
      stopRun = (async () => {
        let drainFailure: unknown
        if (started) {
          const drained = await Promise.allSettled([
            ...(deps.observability ? [deps.observability.stop()] : []),
            deps.worker.stop(),
            deps.retention.stop(),
            ...(deps.extensionProjector ? [deps.extensionProjector.stop()] : []),
            ...(deps.teamRunWorker ? [deps.teamRunWorker.stop()] : []),
            ...(deps.lifecycleWorker ? [deps.lifecycleWorker.stop()] : []),
            ...(deps.usageHistoryWorker ? [deps.usageHistoryWorker.stop()] : []),
          ])
          drainFailure = drained.find((result) => result.status === 'rejected')?.reason
          started = false
          workerStarted = false
          retentionStarted = false
        }
        await closePool()
        if (drainFailure !== undefined) throw drainFailure
      })()
      return stopRun
    },
  }
}

export async function assertDurableIngressSchema(pool: Pick<pg.Pool, 'query'>): Promise<void> {
  const result = await pool.query<{ ready: boolean }>(`
    SELECT
      to_regclass('event_inbox') IS NOT NULL
      AND to_regclass('event_inbox_receipt') IS NOT NULL
      AND to_regclass('daemon_ack_checkpoint') IS NOT NULL
      AND to_regclass('realtime_outbox') IS NOT NULL
      AND to_regclass('request_push_effect') IS NOT NULL
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('ingress_retention_status')
        AND conname='ingress_retention_status_stage_v2' AND convalidated)
      AND (SELECT count(*) = 4 FROM pg_index WHERE indisvalid AND indisready
        AND indexrelid IN (to_regclass('idx_event_inbox_receipt_inbox_id'),
          to_regclass('idx_event_inbox_receipt_retention'),
          to_regclass('idx_event_inbox_retention_state'),
          to_regclass('idx_realtime_outbox_delivered_retention')))
      AND to_regclass('idx_event_inbox_stream_unresolved') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid=to_regclass(table_name))
          AND table_name = 'event_inbox'
          AND column_name = 'materialization_context'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid=to_regclass(table_name))
          AND table_name = 'realtime_outbox'
          AND column_name = 'event_id'
          AND is_nullable = 'YES'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid=to_regclass(table_name))
          AND table_name = 'realtime_outbox'
          AND column_name = 'audience'
          AND character_maximum_length >= 18
      ) AS ready
  `)
  if (result.rows[0]?.ready !== true) throw new Error('durable ingress schema not ready')
}

function strictPositiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive decimal integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a positive decimal integer`)
  return value
}

function nonNegativeEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw new Error(`${name} must be a non-negative decimal integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a non-negative decimal integer`)
  return value
}

export async function main(): Promise<void> {
  const lifecycleConfig=sessionLifecycleConfig(process.env)
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const shardCount = strictPositiveEnvInt('RELAY_WORKER_SHARD_COUNT', 1)
  const shardIndex = nonNegativeEnvInt('RELAY_WORKER_SHARD_INDEX', 0)
  if (shardIndex >= shardCount) throw new Error('RELAY_WORKER_SHARD_INDEX must be less than RELAY_WORKER_SHARD_COUNT')
  const tokenFeatures = tokenUsageFeatures(process.env)
  assertTokenUsageFeatureDependencies(tokenFeatures, process.env.RELAY_DURABLE_INGRESS ?? 'off')
  // ADR-0003: the worker owns the feed projector, so its extension flag and
  // numeric bounds must validate at startup like the API server's.
  const extensionConfig = resolveExtensionConfig(process.env)
  const sessionDocumentConfig = resolveSessionDocumentConfig(process.env)
  const teamConfig = resolveTeamCollaborationConfig(process.env)
  const pool = createPool(parseDBUrl(databaseUrl), {
    name: 'event-worker',
    max: strictPositiveEnvInt('DB_WORKER_POOL_MAX', 8),
    connectionTimeoutMillis: 1_000,
    statementTimeoutMillis: EVENT_WORKER_STATEMENT_TIMEOUT_MS,
  })
  const repository = new InboxRepository(pool)
  installConfiguredHistoryReader(pool,lifecycleConfig)
  const workerId = process.env.RELAY_WORKER_ID || `${hostname()}:${process.pid}`
  const lifecycleWorker=createSessionLifecycleWorker(pool,lifecycleConfig,configuredArchiveStorage(pool),process.env.JWT_SECRET??'worker-internal-no-cursors',{
    workerId:`${workerId}:lifecycle`,deleteOptions:{writeUsageFacts:tokenFeatures.writeFacts,usageFactsAuthoritative:tokenFeatures.dashboardV2,extensionMode:extensionConfig.mode},
    onReport:report=>console.info('[session-lifecycle]',report),
  })
  const teamProjector = teamConfig.collaboration === 'on'
    ? createTeamEventProjector(new TeamDispatchService(pool, { send: () => false }, {}, {
      memorySources: new TeamMemorySourceProjector(teamConfig.memoryBridge === 'on'
        && extensionConfig.mode === 'enabled' && extensionV2ModeFromEnv() === 'enabled', {
        acceptedDeliveriesEnabledForTeam: teamId => teamDeliveryMemoryEnabled(teamConfig, teamId),
      }),
    }))
    : undefined
  const worker = createInboxWorker({
    streamConcurrency: strictPositiveEnvInt('RELAY_WORKER_STREAM_CONCURRENCY', 1),
    repository,
    materializer: new EventMaterializer({
      pool,
      hooks: createStandaloneMaterializationHooks(),
      teamEventProjector: teamProjector,
      fenceLiveTextTeamProjection: teamProjector ? fenceLiveTextTeamProjection : undefined,
      writeTokenUsageFacts: tokenFeatures.writeFacts,
    }),
    ...(sessionDocumentConfig.captureMode === 'on' ? {
      artifactMaterializer: new SessionDocumentArtifactMaterializer(
        new SessionDocumentRepository(pool, sessionDocumentConfig),
        {
          maxDocumentBytes: sessionDocumentConfig.maxDocumentBytes,
          maxChunkBytes: strictPositiveEnvInt('MAX_CHUNK_BYTES', 131_072),
        },
        (observation) => {
          sessionDocumentRecords.inc({ record_type: observation.type, state: observation.state })
          sessionDocumentBytes.observe({ record_type: observation.type }, observation.byteCount)
          console.info('[session-document] artifact materialized', observation)
        },
        pool,
      ),
    } : {}),
    outboxWriter: new RealtimeOutboxWriter(pool),
    workerId,
    shardCount,
    shardIndex,
  })
  const retention = createRetentionLoop({
    retention: new InboxRetention(pool),
    intervalMs: RETENTION_INTERVAL_MS,
  })
  const extensionProjector = extensionConfig.mode === 'off' ? undefined : createExtensionProjectorRuntime({
    mode: extensionConfig.mode,
    intervalMs: EXTENSION_PROJECTOR_INTERVAL_MS,
    runOnce: async () => {
      const result = await projectFeedBatch(pool, { batchSize: extensionConfig.projectorBatchSize })
      await observeProjectorBacklog(pool).catch(() => undefined)
      return result
    },
    onError: (error) => {
      recordProjectorRetry(error instanceof Error ? error.name : 'unknown')
      console.error('[extension-projector] batch failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      })
    },
    retention: {
      everyMs: 60_000,
      runOnce: () => runFeedRetentionOnce(pool, {
        retentionDays: extensionConfig.feedRetentionDays,
        contentDays: extensionConfig.feedContentDays,
      }),
    },
    onRetentionError: (error) => {
      console.error('[extension-retention] pass failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      })
    },
  })
  const teamRunWorker = teamConfig.autorun === 'on'
    ? createTeamRunWorker(pool, { workerId: `${workerId}:team-run`, externalEnabledForTeam: teamId => teamExternalExecutorEnabled(teamConfig, teamId) })
    : undefined
  const usageHistoryWorker = process.env.PERSONAL_USAGE_HISTORY_WRITE === 'true' ? (() => {
    // A slow background query cannot consume the inbox worker's last client.
    const historyPool = createPool(parseDBUrl(databaseUrl), {
      name:'usage-history', max:1, connectionTimeoutMillis:1000, statementTimeoutMillis:2000,
    })
    const history = createHistoryWorker(historyPool)
    return {
      start: history.start,
      async stop(){try{await history.stop()}finally{await historyPool.end()}},
    }
  })() : undefined
  let stopStatistics = () => {}
  const runtime = createWorkerRuntime({
    observability: process.env.RELAY_WORKER_METRICS_PORT
      ? createWorkerMetricsServer(pool, strictPositiveEnvInt('RELAY_WORKER_METRICS_PORT', 8081)) : undefined,
    assertSchemaReady: async () => {
      if(await relaySharedTarget(pool)){await assertSharedRelayRuntime(pool);await assertRelaySchemaContract(pool)}
      else if(process.env.PERSONAL_USAGE_WRITE==='true')await assertUsageCallWriterSchema(pool)
      await assertDurableIngressSchema(pool)
      await assertSessionLifecycleSchema(pool)
      await assertTokenUsageWriteContinuity(pool, tokenFeatures)
      if (usageHistoryWorker) await assertHistorySchema(pool, { write: true })
      if (sessionDocumentConfig.captureMode === 'on') await assertSessionDocumentSchema(pool)
      if (extensionConfig.mode !== 'off') await assertExtensionSchema(pool)
      if (teamConfig.autorun === 'on') {
        const result = await pool.query<{ ready: boolean }>(
          `SELECT to_regclass('collaboration_runs') IS NOT NULL
             AND to_regclass('uq_collaboration_run_step') IS NOT NULL AS ready`,
        )
        if (result.rows[0]?.ready !== true) throw new Error('team automatic collaboration schema not ready')
      }
    },
    worker,
    retention,
    extensionProjector,
    teamRunWorker,
    lifecycleWorker,
    usageHistoryWorker,
    pool,
  })
  await ensurePlatformStatisticsSchema(pool)
  stopStatistics = await startPlatformStatisticsCollector(pool, 'materializer')
  await runtime.start()

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    stopStatistics()
    void runtime.stop(signal).then(
      () => { process.exitCode = 0 },
      (error) => {
        console.error('[event-worker] shutdown failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        })
        process.exitCode = 1
      },
    )
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error('[event-worker] startup failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    })
    process.exitCode = 1
  })
}

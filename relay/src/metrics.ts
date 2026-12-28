import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client'

// This registry is intentionally process-local and only records bounded,
// aggregate dimensions. Do not add daemon, user, session, request, event, or
// host identifiers as labels.
export const registry = new Registry()
collectDefaultMetrics({ register: registry, prefix: 'pocketctl_' })

export const inputRecovery = new Counter({
  name: 'pocketctl_relay_input_recovery_total',
  help: 'Individual inputs checked by authorized receipt lookup, including unresolved results',
  labelNames: ['result'], registers: [registry],
})
export const inputConfirmation = new Histogram({
  name: 'pocketctl_relay_input_confirmation_seconds',
  help: 'Continue grant to definitive event delay sampled by receipt lookup, in seconds',
  buckets: [0.1, 0.5, 1, 3, 10, 30, 60, 300, 3600], registers: [registry],
})
export const inputGuard = new Counter({
  name: 'pocketctl_relay_input_guard_total',
  help: 'Duplicate dispatch, conflict or turn mismatch prevented before forwarding',
  labelNames: ['reason'], registers: [registry],
})

export const queueHoldFailures = new Counter({
  name: 'pocketctl_relay_queue_hold_failed_total',
  help: 'Failed queue holds before a stop or interrupted retry', registers: [registry],
})
export const queueHoldDuration = new Histogram({
  name: 'pocketctl_relay_queue_hold_duration_ms',
  help: 'Queue hold duration in milliseconds, including connection and lock waits',
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000], registers: [registry],
})
export const queueCursorLag = new Histogram({
  name: 'pocketctl_relay_queue_cursor_lag',
  help: 'Relevant events behind the queue cursor at reconciliation, measured by rows consumed',
  buckets: [0, 1, 5, 25, 100, 500, 1000, 5000], registers: [registry],
})
export const sessionInterruptFailures = new Counter({
  name: 'pocketctl_relay_session_interrupt_failed_total',
  help: 'Interrupt requests rejected or unconfirmed by the Relay control path', registers: [registry],
})
export const sessionAccessCheckFailures = new Counter({
  name: 'pocketctl_relay_session_access_check_failed_total',
  help: 'Session access checks unavailable due to a backend failure, excluding access denials', registers: [registry],
})
export const controlPoolTimeouts = new Counter({
  name: 'pocketctl_relay_db_control_pool_timeout_total',
  help: 'Control connection checkout timeouts during session control and queue holds', registers: [registry],
})

export const ephemeralSessionRejections = new Counter({
  name: 'pocketctl_relay_ephemeral_session_rejections_total',
  help: 'Rejected session-scoped ephemeral notifications by known message and reason',
  labelNames: ['message', 'reason'] as const,
  registers: [registry],
})

export const replayPageReads = new Counter({
  name: 'pocketctl_relay_replay_page_reads_total',
  help: 'Main-session replay read requests by direction and in-flight read reuse',
  labelNames: ['page', 'result'] as const,
  registers: [registry],
})

const replayScanRows = new Histogram({
  name: 'pocketctl_relay_history_scan_rows',
  help: 'Physical event heads returned by each main or subagent paged history scan, before authorization and hydration',
  labelNames: ['direction'] as const,
  buckets: [0, 1, 25, 50, 100, 200, 256, 512, 1024],
  registers: [registry],
})

const replayColdHeads = new Counter({
  name: 'pocketctl_relay_history_cold_heads_total',
  help: 'Cold event heads returned by paged history scans, including speculative heads',
  labelNames: ['direction'] as const,
  registers: [registry],
})

export function observeReplayScan(direction: 'forward' | 'backward', rows: { body_storage?: string }[]): void {
  replayScanRows.observe({ direction }, rows.length)
  const cold = rows.reduce((count, row) => count + Number(row.body_storage === 'cold'), 0)
  if (cold) replayColdHeads.inc({ direction }, cold)
}

export const replayPageBytes = new Histogram({
  name: 'pocketctl_relay_replay_page_bytes',
  help: 'Serialized main-session history event envelopes per page, before socket delivery',
  labelNames: ['page'] as const,
  buckets: [4096, 16384, 65536, 262144, 1048576, 4194304, 16777216],
  registers: [registry],
})

export const ingressEvents = new Counter({
  name: 'pocketctl_relay_ingress_events_total',
  help: 'Durable ingress events by bounded priority and result',
  labelNames: ['priority', 'result'] as const,
  registers: [registry],
})

export const ackLatency = new Histogram({
  name: 'pocketctl_relay_ack_latency_seconds',
  help: 'Ingress receive to durable ACK latency',
  buckets: [.01, .025, .05, .1, .25, .5, 1, 2, 5],
  registers: [registry],
})

export const ingressQueueDepth = new Gauge({
  name: 'pocketctl_relay_ingress_queue_depth',
  help: 'Current in-process durable ingress queue depth',
  registers: [registry],
})

export const ingressBatchSize = new Histogram({
  name: 'pocketctl_relay_ingress_batch_size',
  help: 'Durable ingress batch size',
  buckets: [1, 4, 16, 32, 64, 128, 256],
  registers: [registry],
})

export const inboxPoolWait = new Histogram({
  name: 'pocketctl_inbox_pool_wait_seconds',
  help: 'Time waiting for an inbox database pool client',
  buckets: [.001, .005, .01, .025, .05, .1, .25, .5, 1, 2, 5],
  registers: [registry],
})

export const inboxClaimSeconds = new Histogram({
  name: 'pocketctl_inbox_claim_seconds',
  help: 'Inbox claim statement latency',
  buckets: [.001, .0025, .005, .01, .025, .05, .1, .25, .5, 1, 2, 5],
  registers: [registry],
})

export const inboxOldestSeconds = new Gauge({
  name: 'pocketctl_inbox_oldest_seconds',
  help: 'Age of the oldest claimed or pending inbox row observed by a worker',
  registers: [registry],
})

export const workerBacklog = new Gauge({
  name: 'pocketctl_inbox_worker_backlog',
  help: 'Rows claimed by the inbox worker in its most recent batch',
  registers: [registry],
})

export const workerBatchSize = new Histogram({
  name: 'pocketctl_inbox_worker_batch_size',
  help: 'Inbox worker claimed batch size',
  buckets: [1, 4, 16, 32, 64, 128, 256],
  registers: [registry],
})

export const workerRetries = new Counter({
  name: 'pocketctl_inbox_worker_retries_total',
  help: 'Inbox worker retry and dead-letter outcomes by bounded category',
  labelNames: ['outcome'] as const,
  registers: [registry],
})

export const workerClaimedRows = new Counter({
  name: 'pocketctl_inbox_worker_claimed_rows_total',
  help: 'Inbox rows claimed by the worker across bounded drain passes',
  registers: [registry],
})

export const workerLiveHandoffs = new Counter({
  name: 'pocketctl_inbox_worker_live_handoffs_total',
  help: 'Live successor claims acknowledged by the predecessor completion transaction',
  registers: [registry],
})

export const workerDrainPasses = new Histogram({
  name: 'pocketctl_inbox_worker_drain_passes',
  help: 'Productive claim passes per inbox worker drain run',
  buckets: [0, 1, 2, 4, 8, 16, 32],
  registers: [registry],
})

export const sessionDocumentRecords = new Counter({
  name: 'pocketctl_session_document_records_total',
  help: 'Document artifact records by bounded record type and outcome',
  labelNames: ['record_type', 'state'] as const,
  registers: [registry],
})

export const sessionDocumentBytes = new Histogram({
  name: 'pocketctl_session_document_record_bytes',
  help: 'Declared or decoded bytes in document artifact records',
  labelNames: ['record_type'] as const,
  buckets: [0, 1024, 4096, 16384, 65536, 262144, 1048576, 2097152],
  registers: [registry],
})

export const sessionDocumentUploadsExpired = new Counter({
  name: 'pocketctl_session_document_uploads_expired_total',
  help: 'Expired incomplete or failed document upload assemblies removed',
  registers: [registry],
})

export const tokenUsageShadowComparisons = new Counter({
  name: 'pocketctl_token_usage_shadow_comparisons_total',
  help: 'Token dashboard shadow comparisons by aggregate result',
  labelNames: ['result'] as const,
  registers: [registry],
})

export const tokenUsageDayClosures = new Counter({
  name: 'pocketctl_token_usage_day_closures_total',
  help: 'UTC token accounting day closure attempts by bounded result',
  labelNames: ['result'] as const,
  registers: [registry],
})

export const attentionRecoveryTransitions = new Counter({
  name: 'pocketctl_attention_recovery_transitions_total',
  help: 'Recovery projection transitions by bounded outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
})

export const attentionRecoveryQuickResolutions = new Counter({
  name: 'pocketctl_attention_recovery_quick_resolutions_total',
  help: 'Recovery items resolved within 60 seconds, used as a false-positive proxy',
  registers: [registry],
})

export const attentionRecoveryOpen = new Gauge({
  name: 'pocketctl_attention_recovery_open',
  help: 'Current number of open recovery items observed by maintenance',
  registers: [registry],
})

// ADR-0003 extension platform projector metrics. Labels stay bounded: topics
// come from the frozen allowlist and outcomes from a closed set. No user,
// session, installation, provider version, or feed identifiers appear here.
export const extensionSourceBacklog = new Gauge({
  name: 'pocketctl_extension_source_backlog',
  help: 'Unprojected extension source journal rows',
  registers: [registry],
})

export const extensionFeedProjected = new Counter({
  name: 'pocketctl_extension_feed_projected_total',
  help: 'Extension feed rows projected by bounded topic and result',
  labelNames: ['topic', 'result'] as const,
  registers: [registry],
})

export const extensionProjectorBatchSize = new Histogram({
  name: 'pocketctl_extension_projector_batch_size',
  help: 'Extension projector batch size',
  buckets: [1, 4, 16, 32, 64, 128, 256, 500],
  registers: [registry],
})

export const extensionProjectorLagSeconds = new Gauge({
  name: 'pocketctl_extension_projector_lag_seconds',
  help: 'Age of the oldest unprojected extension source row in seconds',
  registers: [registry],
})

export const extensionProjectorRetries = new Counter({
  name: 'pocketctl_extension_projector_retries_total',
  help: 'Extension projector batch retries by bounded outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
})

// ADR-0003 provider control-plane metrics. The provider label only ever
// carries catalog allowlist ids (unknown ids collapse to 'unknown').
export function boundedProviderLabel(providerId: string | undefined | null): string {
  const ALLOWED = new Set(['pocketctl-memory'])
  return ALLOWED.has(providerId ?? '') ? (providerId as string) : 'unknown'
}

export const memoryContextGrantRequests = new Counter({
  name: 'pocketctl_relay_memory_context_grants_total',
  help: 'Daemon Context grant decisions before Memory compilation',
  labelNames: ['result'] as const,
  registers: [registry],
})

export const extensionProviderStatusReports = new Counter({
  name: 'pocketctl_extension_provider_status_reports_total',
  help: 'Provider status reports by bounded provider and result',
  labelNames: ['provider', 'result'] as const,
  registers: [registry],
})

export const extensionFeedPulls = new Counter({
  name: 'pocketctl_extension_feed_pull_total',
  help: 'Extension feed pulls by bounded provider and result',
  labelNames: ['provider', 'result'] as const,
  registers: [registry],
})

export const extensionFeedAcks = new Counter({
  name: 'pocketctl_extension_feed_ack_total',
  help: 'Extension feed acks by bounded provider and result',
  labelNames: ['provider', 'result'] as const,
  registers: [registry],
})

export const extensionPurgePending = new Gauge({
  name: 'pocketctl_extension_purge_pending',
  help: 'Pending provider purge requests',
  registers: [registry],
})

export const extensionUsageIngested = new Counter({
  name: 'pocketctl_extension_usage_ingested_total',
  help: 'Provider usage facts ingested by allowlisted operation and result',
  labelNames: ['operation', 'result'] as const,
  registers: [registry],
})

// Emit zero-value gauges immediately so a freshly started Relay has a stable
// diagnostic surface before the first ingress event or worker poll.
ingressQueueDepth.set(0)
inboxOldestSeconds.set(0)
workerBacklog.set(0)
attentionRecoveryOpen.set(0)
extensionSourceBacklog.set(0)
extensionProjectorLagSeconds.set(0)
extensionPurgePending.set(0)

export function observeInboxOldest(rows: ReadonlyArray<{ receivedAt: Date }>, now: Date): void {
  if (rows.length === 0) {
    inboxOldestSeconds.set(0)
    return
  }
  const oldest = Math.min(...rows.map((row) => row.receivedAt.getTime()))
  inboxOldestSeconds.set(Math.max(0, (now.getTime() - oldest) / 1000))
}

// --- ADR-0005 Phase 3 scope observability (§11.2) ------------------------------
// Fixed allowlist labels only: never installation, Organization, Team,
// membership, user, Claim, candidate, policy, or repository identifiers.

export const extensionScopeMutationsTotal = new Counter({
  name: 'pocketctl_extension_scope_mutations_total',
  help: 'Scope/membership/lifecycle mutations by kind and result.',
  labelNames: ['kind', 'result'],
  registers: [registry],
})

export const extensionV2GrantsTotal = new Counter({
  name: 'pocketctl_extension_v2_grants_total',
  help: 'Federated v2 grants minted by caller, result, and bounded scope-count bucket.',
  labelNames: ['caller', 'result', 'scope_count_bucket'],
  registers: [registry],
})

// Team collaboration metrics intentionally use closed-set labels only. Request,
// run, call, session, Team, user, daemon, and provider identifiers belong in
// structured correlation logs, never Prometheus labels.
export const teamDispatchTotal = new Counter({
  name: 'pocketctl_team_dispatch_total',
  help: 'Team Agent dispatch attempts by operation and bounded outcome.',
  labelNames: ['operation', 'outcome'] as const,
  registers: [registry],
})

export const teamDispatchLatencySeconds = new Histogram({
  name: 'pocketctl_team_dispatch_latency_seconds',
  help: 'Time from a pending Team call claim attempt to transport dispatch.',
  labelNames: ['operation', 'outcome'] as const,
  buckets: [.01, .025, .05, .1, .25, .5, 1, 2, 5, 10],
  registers: [registry],
})

export const teamReceiptLatencySeconds = new Histogram({
  name: 'pocketctl_team_receipt_latency_seconds',
  help: 'Time from Team call dispatch to an authenticated daemon receipt.',
  labelNames: ['operation', 'status'] as const,
  buckets: [.01, .025, .05, .1, .25, .5, 1, 2, 5, 10, 30],
  registers: [registry],
})

export const teamUncertainTotal = new Counter({
  name: 'pocketctl_team_uncertain_total',
  help: 'Team operations entering an uncertain state by bounded reason.',
  labelNames: ['reason'] as const,
  registers: [registry],
})

export const teamDuplicateSuppressedTotal = new Counter({
  name: 'pocketctl_team_duplicate_suppressed_total',
  help: 'Duplicate Team work suppressed before execution by bounded source.',
  labelNames: ['source'] as const,
  registers: [registry],
})

export const teamProgressDifferencesTotal = new Counter({
  name: 'pocketctl_team_progress_differences_total',
  help: 'Settled Team rounds with different no-progress decisions under v1 and v2.',
  labelNames: ['direction'] as const,
  registers: [registry],
})

export const teamBudgetStopsTotal = new Counter({
  name: 'pocketctl_team_budget_stops_total',
  help: 'Automatic Team runs stopped by a frozen budget dimension.',
  labelNames: ['dimension'] as const,
  registers: [registry],
})

export const teamContextInjectionFailuresTotal = new Counter({
  name: 'pocketctl_team_context_injection_failures_total',
  help: 'Team context preparation or authenticated receipt failures by bounded stage.',
  labelNames: ['stage'] as const,
  registers: [registry],
})

import type pg from 'pg'
import { queueCursorLag } from '../metrics.js'
import { getSessionRuntimePolicy, isSessionDeleted, type SessionRuntimePolicy } from '../db.js'
import { isCollaborationManagedSession } from '../session-message-admissions.js'
import { QUEUE_EVENTS, QUEUE_EVENT_FILTER, QUEUE_EVENT_PAGE } from './events.js'
import { claimQueue, claimSteer, DISPATCH_TIMEOUT_MS, releaseEmptyHold, emptyQueue, mutateQueue, reduceQueueEvent, type QueueState, type QueueItem } from './state.js'

type LockedOperation = (client: pg.PoolClient, state: QueueState, policy: SessionRuntimePolicy) => Promise<void>

const PAGE_SIZE = 100
const POLL_MS = 1_000
const WAKE_DELAY_MS = 25

export class MessageQueueService {
  private timer?: NodeJS.Timeout
  private started = false
  private ticking = false
  private wakePending = false
  private afterSession: string | null = null
  private nextDeadline = Infinity
  private readonly activeSessions = new Set<string>()

  constructor(
    private pool: pg.Pool,
    private online: (daemonId: string, userId: number) => boolean,
    private dispatch: (userId: number, sessionId: string, item: QueueItem) => Promise<string | undefined>,
    private changed: (userId: number, sessionId: string, state: QueueState) => void,
  ) {}

  start(): void {
    if (this.started) return
    this.started = true
    this.schedule(POLL_MS)
  }

  stop(): void {
    this.started = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.activeSessions.clear()
    this.afterSession = null
    this.wakePending = false
  }

  private schedule(delay: number): void {
    if (!this.started || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.tick()
    }, delay)
    this.timer.unref()
  }

  // Hints only. Polling still covers another Relay's writes, missing delivery
  // notifications, daemon reconnects and dispatches that time out silently.
  notifyEvent(sessionId: string, eventType: string): void {
    if (this.activeSessions.has(sessionId) && QUEUE_EVENTS.includes(eventType)) this.wake()
  }

  private wake(): void {
    if (!this.started || this.wakePending) return
    this.wakePending = true
    if (this.ticking || this.afterSession !== null) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.schedule(WAKE_DELAY_MS)
  }

  private async authorize(client: pg.PoolClient, userId: number, sessionId: string, requireCapability = true): Promise<SessionRuntimePolicy> {
    const db = client as unknown as pg.Pool
    const policy = await getSessionRuntimePolicy(db, sessionId, userId)
    if (!policy?.daemonId) throw Error('queue_unavailable')
    if (!requireCapability) return policy
    if (!['claude-code', 'codex', 'opencode', 'dsh'].includes(policy.agentType)
      || !policy.capabilities.includes('message_queue_v1') || policy.controlMode === 'legacy_read_only'
      || await isSessionDeleted(db, sessionId) || await isCollaborationManagedSession(db, userId, sessionId)) {
      throw Error('queue_unavailable')
    }
    const sub = await client.query('SELECT 1 FROM subagents WHERE agent_id=$1 LIMIT 1', [sessionId])
    if (sub.rows.length) throw Error('queue_unavailable')
    return policy
  }

  private canSteer(policy: SessionRuntimePolicy): boolean {
    return policy.agentType === 'codex' && policy.controlMode === 'managed'
      && policy.capabilities.includes('message_steer_v1') && ['running', 'busy'].includes(policy.status ?? '')
  }

  async command(userId: number, sessionId: string, command: any): Promise<QueueState> {
    let claimed: QueueItem | undefined
    const result = await this.lock(userId, sessionId, async (_client, state, policy) => {
      if (command.action !== 'read') {
        if (!this.online(policy.daemonId!, userId)) throw Error('daemon_offline')
        if (command.action === 'steer') claimed = claimSteer(state, command, this.canSteer(policy))
        else mutateQueue(state, command)
      }
    })
    if (!claimed && (command.action === 'enqueue' || command.action === 'resume')) this.wake()
    return claimed ? this.routeClaim(userId, sessionId, claimed) : result
  }

  // Serialize with enqueue, cancellation and routing, including the first
  // enqueue when there isn't a row yet. Never replay history on the stop path.
  async hold(userId: number, sessionId: string) {
    const started = Date.now()
    const diagnostics = { queue_length: 0, queue_cursor: null as string | null, events_scanned: 0, pool_wait_ms: 0 }
    const held = await this.withQueueLock(sessionId, async client => {
      const { rows } = await client.query<{ state: QueueState }>(
        'SELECT state FROM session_message_queues WHERE session_id=$1 AND user_id=$2 FOR UPDATE',
        [sessionId, userId])
      const state = rows[0]?.state
      diagnostics.queue_length = state?.items.length ?? 0
      diagnostics.queue_cursor = state?.cursor ?? null
      if (!state || !state.items.length || state.blocked === 'stopped') return
      await this.authorize(client, userId, sessionId, false)
      state.blocked = 'stopped'
      state.version++
      await client.query(`UPDATE session_message_queues SET state=$3,updated_at=NOW()
        WHERE session_id=$1 AND user_id=$2`, [sessionId, userId, JSON.stringify(state)])
      return state
    }, () => { diagnostics.pool_wait_ms = Date.now() - started })
    if (held) this.changed(userId, sessionId, held)
    return diagnostics
  }

  private async withQueueLock<T>(sessionId: string, work: (client: pg.PoolClient) => Promise<T>, acquired?: () => void): Promise<T> {
    const client = await this.pool.connect()
    try {
      acquired?.()
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 742))', [sessionId])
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

  private async lock(userId: number, sessionId: string, fn: LockedOperation): Promise<QueueState> {
    const { result, changed } = await this.withQueueLock(sessionId, async client => {
      const policy = await this.authorize(client, userId, sessionId)
      const rows = await client.query('SELECT state FROM session_message_queues WHERE session_id=$1 AND user_id=$2 FOR UPDATE', [sessionId, userId])
      let result: QueueState
      const previousVersion = rows.rows[0]?.state.version ?? 0
      if (rows.rows.length) {
        result = rows.rows[0].state
        releaseEmptyHold(result)
      } else {
        const max = await client.query(`SELECT COALESCE(MAX(id),0)::text AS id FROM events
          WHERE session_id=$1 AND ${QUEUE_EVENT_FILTER}`, [sessionId])
        result = emptyQueue(!['idle', 'completed', 'exited', 'error', 'killed'].includes(policy.status ?? ''), max.rows[0].id)
        if (['error', 'killed'].includes(policy.status ?? '')) result.blocked = policy.status!
      }
      // Drain the entire bounded history window before permitting dispatch. A
      // page boundary must not mistake an intermediate terminal for current idle.
      let scanned = 0
      let more = true
      while (more) {
        const events = await client.query(QUEUE_EVENT_PAGE, [sessionId, result.cursor])
        for (const event of events.rows) {
          reduceQueueEvent(result, event)
          result.cursor = event.id
          result.version++
        }
        scanned += events.rows.length
        more = events.rows.length === 500
      }
      queueCursorLag.observe(scanned)
      // At first read the cursor may already cover turn/completed while
      // sessions.status still reflects running. For a named turn, require
      // a newer root idle AND the current DB status. This never removes
      // a running/uncertain item or fabricates its dispatch/terminal proof.
      const idle = ['idle', 'completed', 'exited'].includes(policy.status ?? '')
      if (idle && result.busy && (!result.busy_turn_id || result.idle_after_turn === result.busy_turn_id)) {
        result.busy = false
        delete result.busy_turn_id
        delete result.idle_after_turn
        result.version++
      }
      await fn(client, result, policy)
      if (result.items.length === 0 && rows.rows.length) releaseEmptyHold(result)
      // The first read establishes a ledger cursor. Subsequent reads and
      // successful routing of an already committed claim need no rewrite.
      const changed = result.version !== previousVersion
      if (!rows.rows.length || changed) {
        await client.query(`INSERT INTO session_message_queues(session_id,user_id,state) VALUES($1,$2,$3)
          ON CONFLICT(session_id) DO UPDATE SET state=EXCLUDED.state,updated_at=NOW()`, [sessionId, userId, JSON.stringify(result)])
      }
      return { result, changed }
    })
    if (changed) this.changed(userId, sessionId, result)
    return result
  }

  private routeClaim(userId: number, sessionId: string, claimed: QueueItem): Promise<QueueState> {
    return this.lock(userId, sessionId, async (_client, state, policy) => {
      const item = state.items.find(i => i.request_id === claimed.request_id)
      if (!item || item.state !== 'dispatching') return
      const online = this.online(policy.daemonId!, userId)
      if (item.steer) {
        if (state.blocked || !online || !this.canSteer(policy)
          || (item.expected_turn_id && item.expected_turn_id !== state.busy_turn_id)) {
          item.state = 'failed'
          state.blocked ||= 'steer_unavailable'
          state.version++
          return
        }
      } else if (state.blocked || state.busy || !online) {
        item.state = 'pending'
        delete item.request_id
        delete item.started_at
        delete item.turn_id
        delete item.terminal
        state.version++
        return
      }
      // Keep the queue lock through routing to order stop/cancel against dispatch.
      const error = await this.dispatch(userId, sessionId, claimed)
      if (error) {
        item.state = 'failed'
        state.blocked = error
        state.version++
      }
    })
  }

  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    let more = false
    if (this.afterSession === null) {
      this.wakePending = false
      this.nextDeadline = Infinity
    }
    try {
      // Rotate by immutable key within a scan, never by writing updated_at.
      // These are scheduling hints only. The locked path rechecks ownership,
      // runtime capability, the entire event tail and the dispatch claim.
      const { rows } = await this.pool.query(`WITH page AS MATERIALIZED (
          SELECT session_id,user_id,state FROM session_message_queues
          WHERE ($1::varchar IS NULL OR session_id > $1) AND jsonb_array_length(state->'items') > 0
          ORDER BY session_id LIMIT $2
        )
        SELECT q.session_id,q.user_id,s.daemon_id,items.oldest_dispatch,
          (((q.state->>'busy')::boolean AND s.status IN ('idle','completed','exited')
            AND (q.state->>'busy_turn_id' IS NULL OR q.state->>'idle_after_turn' = q.state->>'busy_turn_id'))
           OR EXISTS (SELECT 1 FROM events e WHERE e.session_id=q.session_id
             AND e.id > (q.state->>'cursor')::bigint AND e.${QUEUE_EVENT_FILTER})) AS reconcile,
          (items.pending AND NOT (q.state->>'busy')::boolean AND q.state->>'blocked'='') AS ready
        FROM page q JOIN sessions s ON s.session_id=q.session_id
        CROSS JOIN LATERAL (
          SELECT bool_and(item->>'state'='pending') AS pending,
            min((item->>'started_at')::bigint) FILTER (WHERE item->>'state'='dispatching') AS oldest_dispatch
          FROM jsonb_array_elements(q.state->'items') item
        ) items
        ORDER BY q.session_id`, [this.afterSession, PAGE_SIZE + 1])
      if (this.afterSession === null) this.activeSessions.clear()
      more = rows.length > PAGE_SIZE
      this.afterSession = more ? rows[PAGE_SIZE - 1].session_id : null
      for (const row of rows.slice(0, PAGE_SIZE)) {
        if (this.started) this.activeSessions.add(row.session_id)
        try {
          // claimQueue expires strictly after the timeout. Keep the nearest
          // future deadline across pages, including when the daemon is offline.
          const deadline = row.oldest_dispatch == null ? Infinity : Number(row.oldest_dispatch) + DISPATCH_TIMEOUT_MS + 1
          const expired = deadline <= Date.now()
          if (!expired) this.nextDeadline = Math.min(this.nextDeadline, deadline)
          if (!expired && !row.reconcile && !(row.ready && this.online(row.daemon_id, row.user_id))) continue
          let claimed: QueueItem | undefined
          await this.lock(row.user_id, row.session_id, async (_client, state, policy) => {
            claimed = claimQueue(state, this.online(policy.daemonId!, row.user_id))
          })
          // Commit the dispatch claim first. Crashes/timeouts after this point
          // become unknown; another worker must never resend the same item.
          if (claimed) await this.routeClaim(row.user_id, row.session_id, claimed)
        } catch (error) {
          console.error('[message-queue] session reconciliation failed', error instanceof Error ? error.message : 'unknown')
        }
      }
    } catch (error) {
      this.afterSession = null
      console.error('[message-queue] tick failed', error instanceof Error ? error.message : 'unknown')
    } finally {
      this.ticking = false
      const delay = Math.min(this.wakePending ? WAKE_DELAY_MS : POLL_MS, Math.max(0, this.nextDeadline - Date.now()))
      this.schedule(more ? 0 : delay)
    }
  }
}

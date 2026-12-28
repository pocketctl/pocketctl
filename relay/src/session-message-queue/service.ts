import type pg from 'pg'
import { inputGuard, queueCursorLag } from '../metrics.js'
import { getSessionRuntimePolicy, isSessionDeleted, type SessionRuntimePolicy } from '../db.js'
import { isCollaborationManagedSession, personalControlDenied } from '../session-message-admissions.js'
import { QUEUE_EVENTS, QUEUE_EVENT_FILTER, QUEUE_EVENT_PAGE } from './events.js'
import { lookupQueueItem, claimQueue, claimSteer, DISPATCH_TIMEOUT_MS, releaseEmptyHold, emptyQueue, mutateQueue, reduceQueueEvent, type QueueState, type QueueItem } from './state.js'

type LockedOperation = (client: pg.PoolClient, state: QueueState, policy: SessionRuntimePolicy) => Promise<void>

const PAGE_SIZE = 100
const POLL_MS = 1_000
const WAKE_DELAY_MS = 25
const SAVED_TERMINALS = 16

// The first proof for an outstanding dispatch can arrive several pages
// after its terminal. Only consult the ledger if a previous page overflowed.
// Both ends of the interval are ledger IDs, never host wall clocks.
async function recoverTerminal(client: pg.PoolClient, state: QueueState, sessionId: string,
  userId: number, daemonId: string, proof: {id: string; payload: any}) {
  const p = proof.payload
  if (!p?.turn_id || !p.request_id || p.resync || p.agent_id || p.is_subagent || p.actor_scope === 'subagent') return
  const item = state.items.find(i => !i.steer && i.request_id === p.request_id)
  if (!item || item.turn_id || item.evidence_conflict || (p.msg_id && p.msg_id !== p.request_id) ||
      ((item.receipt_version === 2 || p.receipt_version === 2) &&
        (p.receipt_version !== 2 || p.msg_id !== p.request_id))) return
  if (state.dispatch_cursor == null) return // An older writer did not save the lower bound.
  const {rows} = await client.query(`WITH history AS MATERIALIZED (
      SELECT payload, user_id FROM events
      WHERE session_id=$1 AND id>$2 AND id<$3 AND event_type='turn_status'
      ORDER BY id DESC LIMIT 4097
    )
    SELECT count(*)::int AS scanned, array_agg(DISTINCT payload->>'turn_status') FILTER (
      WHERE payload->>'turn_id'=$4 AND (user_id IS NULL OR user_id=$5)
        AND COALESCE(payload->>'daemon_id',$6)=$6
        AND COALESCE(payload->>'agent_id','')='' AND payload->>'actor_scope' IS DISTINCT FROM 'subagent'
        AND payload->>'is_subagent' IS DISTINCT FROM 'true' AND payload->>'resync' IS DISTINCT FROM 'true'
        AND payload->>'turn_status' IN ('completed','failed','interrupted','abandoned')
    ) AS statuses FROM history`, [sessionId,state.dispatch_cursor,proof.id,p.turn_id,userId,daemonId])
  const {scanned, statuses} = rows[0]
  // Never infer a successful outcome from an incomplete or contradictory window.
  state.early_terminals = scanned > 4096 || !statuses ? [] :
    [{turn:p.turn_id, status:statuses[0], conflict:statuses.length !== 1}]
}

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
    private dispatch: (userId: number, sessionId: string, item: QueueItem, daemonId: string) => Promise<string | undefined>,
    private changed: (userId: number, sessionId: string, state: QueueState) => void,
    private supportsInputV2?: (daemonId: string) => boolean,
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
    if (!policy?.daemonId || personalControlDenied(policy)
      || await isCollaborationManagedSession(db, userId, sessionId)) throw Error('queue_unavailable')
    if (!requireCapability) return policy
    if (policy.source === 'observer' || policy.controlMode === 'legacy_read_only'
      || (['codex','opencode'].includes(policy.agentType) && policy.controlMode !== 'managed')
      || !['claude-code', 'codex', 'opencode', 'dsh'].includes(policy.agentType)
      || !policy.capabilities.includes('message_queue_v1')
      || await isSessionDeleted(db, sessionId)) {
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

  async command(userId: number, sessionId: string, command: any): Promise<QueueState & {lookup?:ReturnType<typeof lookupQueueItem>}> {
    const id = command.lookup_item_id
    if (id !== undefined && (command.action !== 'read' || typeof id !== 'string' || !id || id.length > 128))
      throw Error('invalid_request')
    if (command.expected_turn_id !== undefined && (command.action !== 'steer' || typeof command.expected_turn_id !== 'string'
        || !command.expected_turn_id.trim() || command.expected_turn_id.length>128)) throw Error('invalid_request')
    let claimed: QueueItem | undefined
    const result = await this.lock(userId, sessionId, async (_client, state, policy) => {
      if (command.daemon_id !== undefined && command.daemon_id !== policy.daemonId) throw Error('queue_unavailable')
      if (command.action !== 'read') {
        if (state.items.length && state.owner_daemon_id !== policy.daemonId
          && command.action !== 'cancel') throw Error('queue_unavailable')
        if (!state.items.length) state.owner_daemon_id = policy.daemonId!
        if (!this.online(policy.daemonId!, userId)) throw Error('daemon_offline')
        if (command.action === 'steer') {
          const enhanced = policy.capabilities.includes('input_receipt_v2')
          if (command.expected_turn_id && !enhanced) throw Error('queue_unavailable')
          if (enhanced && this.supportsInputV2 && !this.supportsInputV2(policy.daemonId!)) throw Error('queue_unavailable')
          try {
            if (enhanced && !command.expected_turn_id) throw Error('queue_changed')
            claimed = claimSteer(state, command, this.canSteer(policy))
          } catch (error) {
            if (error instanceof Error && error.message === 'queue_changed'
              && command.expected_turn_id !== state.busy_turn_id) inputGuard.inc({reason: 'steer_target_changed'})
            throw error
          }
          if (enhanced && claimed) {
            claimed.receipt_version = 2
            state.items.find(i=>i.id===claimed!.id)!.receipt_version=2
          }
        } else mutateQueue(state, command)
      }
    })
    if (!claimed && (command.action === 'enqueue' || command.action === 'resume')) this.wake()
    if (id !== undefined) return {...result,lookup:lookupQueueItem(result,id)}
    return claimed ? this.routeClaim(userId, sessionId, claimed) : result
  }

  // Serialize with enqueue, cancellation and routing, including the first
  // enqueue when there isn't a row yet. Never replay history on the stop path.
  async hold(userId: number, sessionId: string, expectedDaemon?: string) {
    const started = Date.now()
    const diagnostics = { queue_hold:'empty' as 'empty'|'held'|'already_held', queue_version:0, queue_length: 0, queue_cursor: null as string | null, events_scanned: 0, pool_wait_ms: 0 }
    const held = await this.withQueueLock(sessionId, async client => {
      const { rows } = await client.query<{ state: QueueState }>(
        'SELECT state FROM session_message_queues WHERE session_id=$1 AND user_id=$2 FOR UPDATE',
        [sessionId, userId])
      const state = rows[0]?.state
      diagnostics.queue_length = state?.items.length ?? 0
      diagnostics.queue_cursor = state?.cursor ?? null
      diagnostics.queue_version = state?.version ?? 0
      if (!state || !state.items.length) return
      const policy = await this.authorize(client, userId, sessionId, false)
      if (expectedDaemon !== undefined && policy.daemonId !== expectedDaemon) throw Error('queue_unavailable')
      if (state.manual_hold || state.blocked==='stopped') {
        diagnostics.queue_hold='already_held'
        return
      }
      state.manual_hold = true
      if (state.blocked !== 'execution_unresolved') state.blocked = 'stopped'
      state.version++
      diagnostics.queue_hold='held'
      diagnostics.queue_version=state.version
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
        // A first read can start after the most recent running event. Take a
        // bounded snapshot; if not provable refuse to steer, never retarget.
        if (result.busy && this.canSteer(policy)) {
          const latest = await client.query(`SELECT payload FROM events WHERE session_id=$1
            AND id <= $2 AND ${QUEUE_EVENT_FILTER} ORDER BY events.id DESC LIMIT 32`,[sessionId,result.cursor])
          const root = latest.rows.find(({payload:p})=>p.turn_status && p.turn_id && !p.agent_id && !p.resync &&
            !p.is_subagent && p.actor_scope!=='subagent')?.payload
          if (root?.turn_status === 'running') result.busy_turn_id=root.turn_id
        }
      }
      // Drain the entire bounded history window before permitting dispatch. A
      // page boundary must not mistake an intermediate terminal for current idle.
      // Only an empty queue may take the current host on a new command.
      // Older nonempty snapshots may predate a rebind. Neither the new
      // host's events nor a read/hold can establish their original owner.
      const wrongHost = result.items.length > 0 && result.owner_daemon_id !== policy.daemonId
      let scanned = 0
      let more = !wrongHost
      if (result.dispatch_cursor == null && result.early_terminals?.length === SAVED_TERMINALS) {
        result.terminal_overflow = true
      }
      while (more) {
        const events = await client.query(QUEUE_EVENT_PAGE, [sessionId, result.cursor])
        for (const event of events.rows) {
          if ((!event.payload?.daemon_id || event.payload.daemon_id === policy.daemonId) &&
              (event.user_id == null || event.user_id === userId)) {
            if (result.terminal_overflow && event.event_type === 'queue_dispatch_started') {
              await recoverTerminal(client, result, sessionId, userId, policy.daemonId!, event)
            }
            reduceQueueEvent(result, event)
          }
          result.cursor = event.id
          result.version++
        }
        if ((result.early_terminals?.length ?? 0) > SAVED_TERMINALS) {
          result.early_terminals = result.early_terminals!.slice(-SAVED_TERMINALS)
          result.terminal_overflow = true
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
      if (!wrongHost && idle && result.busy && (!result.busy_turn_id || result.idle_after_turn === result.busy_turn_id)) {
        result.busy = false
        delete result.busy_turn_id
        delete result.idle_after_turn
        result.version++
      }
      if (wrongHost && !result.blocked) {
        result.blocked = 'daemon_changed'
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
      const online = state.owner_daemon_id === policy.daemonId && this.online(policy.daemonId!, userId)
        && (!item.receipt_version || !this.supportsInputV2 || this.supportsInputV2(policy.daemonId!))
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
        const intent=state.intents?.['id:'+item.id]
        if (intent) delete intent.request_id
        delete item.request_id
        delete item.started_at
        delete item.turn_id
        delete item.terminal
        state.version++
        return
      }
      // Keep the queue lock through routing to order stop/cancel against dispatch.
      const error = await this.dispatch(userId, sessionId, claimed, policy.daemonId!)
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
            const canDispatch = !policy.capabilities.includes('input_receipt_v2')
              || !this.supportsInputV2 || this.supportsInputV2(policy.daemonId!)
            claimed = claimQueue(state, canDispatch && this.online(policy.daemonId!, row.user_id))
            if (claimed && policy.capabilities.includes('input_receipt_v2')) {
              claimed.receipt_version=2
              state.items[0].receipt_version=2
            }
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

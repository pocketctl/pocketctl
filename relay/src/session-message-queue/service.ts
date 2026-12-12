import type pg from 'pg'
import { getSessionRuntimePolicy, isSessionDeleted, type SessionRuntimePolicy } from '../db.js'
import { isCollaborationManagedSession } from '../session-message-admissions.js'
import { claimQueue, claimSteer, releaseEmptyHold, emptyQueue, mutateQueue, reduceQueueEvent, type QueueState, type QueueItem } from './state.js'

type LockedOperation = (client: pg.PoolClient, state: QueueState, policy: SessionRuntimePolicy) => Promise<void>

export class MessageQueueService {
  private timer?: NodeJS.Timeout
  private ticking = false

  constructor(
    private pool: pg.Pool,
    private online: (daemonId: string, userId: number) => boolean,
    private dispatch: (userId: number, sessionId: string, item: QueueItem) => Promise<string | undefined>,
    private changed: (userId: number, sessionId: string, state: QueueState) => void,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 1000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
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
    return claimed ? this.routeClaim(userId, sessionId, claimed) : result
  }

  async hold(userId: number, sessionId: string): Promise<void> {
    const found = await this.pool.query('SELECT 1 FROM session_message_queues WHERE session_id=$1 AND user_id=$2', [sessionId, userId])
    if (!found.rows.length) return
    await this.lock(userId, sessionId, async (_client, state) => {
      if (!state.items.length) return
      state.blocked = 'stopped'
      state.version++
    }, false)
  }

  private async lock(userId: number, sessionId: string, fn: LockedOperation, requireCapability = true): Promise<QueueState> {
    const client = await this.pool.connect()
    let result: QueueState
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 742))', [sessionId])
      const policy = await this.authorize(client, userId, sessionId, requireCapability)
      const rows = await client.query('SELECT state FROM session_message_queues WHERE session_id=$1 AND user_id=$2 FOR UPDATE', [sessionId, userId])
      if (rows.rows.length) {
        result = rows.rows[0].state
        releaseEmptyHold(result)
      } else {
        const max = await client.query('SELECT COALESCE(MAX(id),0)::text AS id FROM events WHERE session_id=$1', [sessionId])
        result = emptyQueue(!['idle', 'completed', 'exited', 'error', 'killed'].includes(policy.status ?? ''), max.rows[0].id)
        if (['error', 'killed'].includes(policy.status ?? '')) result.blocked = policy.status!
      }
      // Drain the entire bounded history window before permitting dispatch. A
      // page boundary must not mistake an intermediate terminal for current idle.
      let more = true
      while (more) {
        const events = await client.query(`SELECT id::text AS id,event_type,payload FROM events
          WHERE session_id=$1 AND id>$2 AND event_type IN ('turn_status','session_status','session_discovered','queue_dispatch_started','user_message_receipt','error')
          ORDER BY events.id LIMIT 500`, [sessionId, result.cursor])
        for (const event of events.rows) {
          reduceQueueEvent(result, event)
          result.cursor = event.id
          result.version++
        }
        more = events.rows.length === 500
      }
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
      await client.query(`INSERT INTO session_message_queues(session_id,user_id,state) VALUES($1,$2,$3)
        ON CONFLICT(session_id) DO UPDATE SET state=EXCLUDED.state,updated_at=NOW()`, [sessionId, userId, JSON.stringify(result)])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    this.changed(userId, sessionId, result!)
    return result!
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
    try {
      const rows = await this.pool.query(`SELECT session_id,user_id FROM session_message_queues
        WHERE jsonb_array_length(state->'items')>0 ORDER BY updated_at LIMIT 100`)
      for (const row of rows.rows) {
        try {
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
      console.error('[message-queue] tick failed', error instanceof Error ? error.message : 'unknown')
    } finally {
      this.ticking = false
    }
  }
}

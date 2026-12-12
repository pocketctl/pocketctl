import type pg from 'pg'
import { teamEventView } from './event-repository.js'
import { TeamPoller } from './poller.js'
import type { TeamEvent } from './types.js'

// Each Relay owns a durable cursor. Consumers never compete for a global
// delivered bit. Sending before committing the cursor intentionally permits
// duplicate frames after a crash; event_id is the client deduplication key.
export class TeamEventFanout {
  private readonly poller = new TeamPoller('fanout', () => this.pollOnce(), 250, 2_000)

  constructor(private readonly pool: pg.Pool, readonly nodeId: string,
    private readonly deliver: (events: TeamEvent[], db: pg.PoolClient) => Promise<void>) {}

  start() { this.poller.start() }
  wake() { this.poller.wake() }
  stop() { return this.poller.stop() }

  async pollOnce(limit = 100): Promise<number> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO team_event_cursors(node_id) VALUES($1) ON CONFLICT DO NOTHING`, [this.nodeId])
      const cursor = (await client.query(`SELECT journal_seq FROM team_event_cursors WHERE node_id=$1 FOR UPDATE`, [this.nodeId])).rows[0]
      const rows = (await client.query(`SELECT j.journal_seq,e.* FROM team_event_journal j
        JOIN collaboration_events e ON e.event_id=j.event_id WHERE j.journal_seq>$1 ORDER BY j.journal_seq LIMIT $2`,
      [cursor.journal_seq, Math.max(1, Math.min(500, limit))])).rows
      if (rows.length) {
        await this.deliver(rows.map(teamEventView), client)
        await client.query(`UPDATE team_event_cursors SET journal_seq=$2,updated_at=NOW() WHERE node_id=$1`,
          [this.nodeId, rows[rows.length - 1].journal_seq])
      }
      await client.query('COMMIT')
      return rows.length
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }
}

import type pg from 'pg'
import type { MaterializationInput } from '../materialization/types.js'
import { dispatchProjectionKind } from './dispatch-repository.js'

const receiptTypes = new Set([
  'session_created', 'collaboration_dispatch_receipt',
  'collaboration_context_receipt', 'collaboration_config_receipt',
])

export interface TeamDaemonEventProjector {
  handleDaemonEvent(daemonId: string, ownerUserId: number, message: Record<string, unknown>, daemonGeneration?: number, materializedEventId?: number | null): Promise<void>
}

/** Ingress identity is trusted; collaboration payload identity is not. */
export function createTeamEventProjector(service: TeamDaemonEventProjector) {
  return async (input: MaterializationInput, materializedEventId?: number | null): Promise<void> => {
    if (input.userId === null || input.userId <= 0 || input.eventType !== input.payload.type) return
    if (!dispatchProjectionKind(input.payload)
      && !(receiptTypes.has(input.eventType) && input.payload.collaboration)) return
    await service.handleDaemonEvent(input.daemonId, input.userId, input.payload, input.daemonGeneration, materializedEventId)
  }
}

/** A new or reassigned offer must take a foreign-key KEY SHARE lock on its
 * destination Team daemon identity. Keep just this identity locked through batch commit.
 * READ COMMITTED requires a fresh statement after taking the lock to see an
 * offer whose creator committed immediately before lock acquisition. */
export async function fenceDaemonWithoutTeamOffers(client: pg.PoolClient, daemonId: string): Promise<boolean> {
  const daemon = await client.query(`SELECT 1 FROM team_daemon_identities
    WHERE daemon_id=$1 AND current_setting('transaction_isolation')='read committed'
    FOR UPDATE NOWAIT`, [daemonId])
  if (daemon.rowCount !== 1) return false
  // This statement also holds ACCESS SHARE on the offer table until commit.
  // Its verified FK cannot be dropped between the negative probe and commit.
  const proof = await client.query(`SELECT NOT EXISTS(SELECT 1 FROM team_agent_offers WHERE daemon_id=$1)
    AND EXISTS(SELECT 1 FROM pg_constraint WHERE conname='team_agent_offers_daemon_id_history_fk'
      AND conrelid='team_agent_offers'::regclass AND confrelid='team_daemon_identities'::regclass
      AND contype='f' AND convalidated
      AND conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=conrelid AND attname='daemon_id')]
      AND confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=confrelid AND attname='daemon_id')]) AS safe`, [daemonId])
  return proof.rows[0]?.safe === true
}

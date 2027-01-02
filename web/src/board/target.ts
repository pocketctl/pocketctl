import type { LocationQuery } from 'vue-router'
import { organizationRequest } from '../services/sessionOrganization'
import { lookupInteraction } from '../services/attentionInboxClient'
import { active, matches, type Item } from './model'

export type OriginItem = Item & {
  source_event_id?: string
  source_event_key?: string
  request_turn_id?: string
  request_current?: boolean
  request_verified?: boolean
  verified_for_turn?: string
}
function decimal(v: unknown): v is string {
  return typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n
}

export function inboxQuery(i: OriginItem, actor: number, row: string) {
  if (
    !decimal(row) ||
    !decimal(i.source_event_id) ||
    !i.source_event_key ||
    !i.request_turn_id ||
    !i.request_id ||
    !i.item_id ||
    !i.session.id ||
    !i.daemon.id ||
    !Number.isSafeInteger(i.revision) ||
    i.revision < 1 ||
    !Number.isSafeInteger(actor) ||
    actor < 1 ||
    !active(i)
  )
    return
  return {
    daemon_id: i.daemon.id,
    session_id: i.session.id,
    row,
    event_id: i.source_event_id,
    native_event_id: i.source_event_key,
    turn_id: i.request_turn_id,
    request_id: i.request_id,
    item_id: i.item_id,
    revision: String(i.revision),
    kind: i.kind,
    owner: String(actor),
  }
}
export function sameTarget(q: LocationQuery, i: OriginItem | undefined, actor?: number) {
  if (!i || !actor || !decimal(q.row)) return false
  const expected = inboxQuery(i, actor, q.row)
  return !!expected && Object.entries(expected).every(([k, v]) => q[k] === v)
}

interface Origin {
  row: string
  session_id: string
  daemon_id: string
  interaction?: {
    id: string
    key: string
    turn_id: string
    request_id: string
    kind: string
    item_id: string
    revision: string
    state: string
  }
}
// Relay event row, native key and session row are three independent identifiers.
export async function locate(i: OriginItem, actor: number, row?: string) {
  if (!decimal(i.source_event_id) || !i.source_event_key || !i.request_turn_id || !active(i)) return
  const query = new URLSearchParams({
    daemon_id: i.daemon.id,
    event_id: i.source_event_id,
    native_event_id: i.source_event_key,
    turn_id: i.request_turn_id,
    kind: i.kind,
    request_id: i.request_id,
    ...(row ? { row } : {}),
  })
  const result = await organizationRequest<Origin>(
    '/api/sessions/' + encodeURIComponent(i.session.id) + '/around?' + query,
  )
  const a = result.interaction
  if (
    !a ||
    result.session_id !== i.session.id ||
    result.daemon_id !== i.daemon.id ||
    (row && row !== result.row) ||
    a.id !== i.source_event_id ||
    a.key !== i.source_event_key ||
    a.turn_id !== i.request_turn_id ||
    a.kind !== i.kind ||
    a.request_id !== i.request_id ||
    a.item_id !== i.item_id ||
    a.revision !== String(i.revision) ||
    a.state !== i.state
  )
    return
  const target = {
    sessionId: i.session.id,
    kind: i.kind,
    requestId: i.request_id,
    host: i.daemon.id,
    turn: i.request_turn_id,
    eventKey: i.source_event_key,
  }
  const latest = await lookupInteraction(target)
  if (latest.route !== 'actions' || !matches(i, latest.item)) return
  const queryTarget = inboxQuery(i, actor, result.row)
  const fresh: OriginItem = latest.item
  if (
    !queryTarget ||
    !sameTarget(queryTarget, fresh, actor) ||
    !(fresh.request_current === true && !fresh.verified_for_turn ||
      fresh.request_verified === true && fresh.verified_for_turn === i.request_turn_id)
  )
    return
  return queryTarget
}

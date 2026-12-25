export type Delivery = 'pending' | 'registered' | 'forwarded' | 'unknown' | 'accepted' | 'failed' | 'conflict'
export interface InputReceipt { status?: string; reason?: string; receipt_version?: number; evidence?: string; type?: string }

export function mergeReceipt(previous: Delivery | undefined, event: InputReceipt): Delivery {
  if (previous === 'conflict' || event.reason === 'evidence_conflict') return 'conflict'
  if (event.evidence === 'write_unconfirmed') return previous === 'accepted' || previous === 'failed' ? previous : 'unknown'
  const modern = event.receipt_version === 2
  const weakLegacy = /dispatch_failed|disconnected|timeout|execution_failed|request_in_progress|native_reply_lost|timed out|broken pipe|unexpected EOF/i.test(event.reason || '')
  const accepted = event.status === 'accepted' && (!modern || ['native_ack', 'native_echo'].includes(event.evidence || ''))
  const rejected = event.status === 'rejected' && (modern
    ? ['not_written', 'native_rejected'].includes(event.evidence || '')
    : !weakLegacy || ['not_written','native_rejected'].includes(event.evidence || ''))
  const next = accepted ? 'accepted' : rejected ? 'failed' : undefined
  if (previous === 'accepted' || previous === 'failed') return next && next !== previous ? 'conflict' : previous
  if (next) return next
  if (event.type === 'user_message_ack' && previous !== 'unknown')
    return event.reason === 'request_in_progress' ? 'registered' : 'forwarded'
  return 'unknown'
}

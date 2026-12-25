// Keep DDL, cursor reads and scheduler probes on exactly the same predicate.
// A generic PostgreSQL plan cannot prove that ANY($3) implies a partial index.
export const QUEUE_EVENTS = ['turn_status', 'session_status', 'session_discovered', 'queue_dispatch_started', 'user_message_receipt', 'error']
export const QUEUE_EVENT_FILTER = `event_type IN ('${QUEUE_EVENTS.join("','")}')`

// Never move past an unrelated event's id. An earlier receipt may still be
// committing. The partial index skips text tails even on repeated empty reads.
export const QUEUE_EVENT_PAGE = `SELECT id::text AS id,event_type,payload,user_id FROM events
  WHERE session_id=$1 AND id>$2 AND ${QUEUE_EVENT_FILTER}
  ORDER BY events.id LIMIT 500`

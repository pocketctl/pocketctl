-- Run separately from schema startup. Allow uninterrupted materialization.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_request_history
 ON events(session_id, (left(payload->>'request_id', 512)), id)
 WHERE event_type IN ('approval_request','question_request','mcp_elicitation_request','interactive_prompt');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_terminal_history
 ON events(session_id, (left(payload->>'turn_id', 512)), id)
 WHERE event_type='turn_status' AND payload->>'turn_status' IN ('completed','failed','interrupted','abandoned');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_interrupted_request
 ON events(session_id, (left(payload->>'turn_id',512)))
 WHERE event_type='turn_status' AND payload->>'turn_status' IN ('interrupted','abandoned','interrupt_requested');
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_native_anchor
 ON events(session_id,(left(COALESCE(payload,body_header)->>'event_id',512)),id)
 WHERE COALESCE(payload,body_header)?'event_id';


-- Scoped reverse evidence pages. Both the owner's and historical NULL slices
-- use one value of the second column before applying the event cursor.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_session_history_visible_owner
 ON events(session_id,user_id,id) WHERE NOT owner_retired;

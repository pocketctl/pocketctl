// Only local root sessions that predate the initial sync policy and have
// never been admitted. The caller must also establish an authoritative
// census or an explicitly reviewed offline migration.
export const LEGACY_LOCAL_SESSION = `
  sessions.source IN ('terminal','observer')
  AND sessions.created_at < (SELECT published_at FROM quota_policy_versions WHERE version=1)
  AND sessions.session_id NOT LIKE 'pending-%'
  AND NOT COALESCE(sessions.is_subagent,false) AND sessions.parent_session_id IS NULL
  AND sessions.sync_stopped_at IS NULL AND sessions.exit_reason IS NULL
  AND sessions.team_pause_request IS NULL AND sessions.team_sync_paused_at IS NULL
  AND sessions.content_state IN ('hot','cold')
  AND NOT EXISTS (SELECT FROM session_sync_admissions a WHERE a.session_id=sessions.session_id)
  AND NOT EXISTS (SELECT FROM collaboration_session_agent_bindings b WHERE b.native_session_id=sessions.session_id)
  AND NOT EXISTS (SELECT FROM collaboration_calls c WHERE c.native_session_id=sessions.session_id)
  AND NOT EXISTS (SELECT FROM attention_items a WHERE a.session_id=sessions.session_id
    AND a.state IN ('open','snoozed','submitting','result_unknown'))
  AND NOT EXISTS (SELECT FROM event_inbox i WHERE i.session_id=sessions.session_id AND i.status IN (0,1))
  AND NOT EXISTS (SELECT FROM session_message_queues q WHERE q.session_id=sessions.session_id)
  AND NOT EXISTS (SELECT FROM session_message_admissions m WHERE m.user_id=sessions.user_id
    AND COALESCE(m.canonical_session_id,m.session_id)=sessions.session_id AND m.state IN ('issued','uncertain'))
  AND NOT EXISTS (SELECT FROM quota_reservations r WHERE r.user_id=sessions.user_id
    AND r.session_id=sessions.session_id AND r.state IN ('pending','uncertain'))`

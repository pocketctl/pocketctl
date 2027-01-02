-- Restricted synthetic gate, not a production runtime grant template.
BEGIN;
REVOKE ALL ON SCHEMA memory,shared FROM PUBLIC;
SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC',p.oid::regprocedure) FROM pg_proc p WHERE p.pronamespace='shared'::regnamespace AND p.proowner=current_user::regrole \gexec
GRANT USAGE ON SCHEMA public,shared TO :"runner";
GRANT SELECT ON shared.memory_source_contract,shared.memory_source_modes TO :"runner";
GRANT EXECUTE ON FUNCTION shared.assert_session_transport_consumer_policy(),
 shared.session_transport_consumer_policy(bigint),shared.record_session_transport_body_gap(bigint),
 shared.lock_memory_feed_source_mode(uuid),shared.memory_source_processing_blocks_purge(integer,text[]),
 public.native_retirement_ready() TO :"runner";
GRANT SELECT ON relay_schema_contract,native_input_start_contract,session_watch_installations,
 session_watch_state,session_lifecycle_purge_progress,session_organization_settings,
 session_usage_revocations,session_usage_retention_daily,session_lifecycle_usage_days,
 session_usage_retention_totals,session_lifecycle_purge_control,daemon_update_jobs,
 daemon_update_requests,session_usage_pending_facts,users,daemons,sessions,events,
 quota_reservations,session_message_admissions,usage_analytics_state TO :"runner";
GRANT INSERT,UPDATE ON session_usage_revocations,session_lifecycle_usage_days,daemon_update_jobs TO :"runner";
GRANT INSERT,DELETE ON session_usage_pending_facts TO :"runner";
GRANT INSERT ON daemon_update_requests TO :"runner";
GRANT UPDATE ON session_lifecycle_purge_control TO :"runner";
GRANT INSERT,UPDATE,DELETE ON session_lifecycle_purge_progress TO :"runner";
GRANT UPDATE(id) ON sessions TO :"runner";
GRANT SELECT,UPDATE ON session_watch_terminals TO :"runner";
COMMIT;

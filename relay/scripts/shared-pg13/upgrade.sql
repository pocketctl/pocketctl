BEGIN;
GRANT SELECT,INSERT,UPDATE ON session_handoffs,pilot_review_notes TO :"runner";
GRANT USAGE ON SEQUENCE session_handoffs_seq_seq TO :"runner";
GRANT SELECT,INSERT,UPDATE,DELETE ON session_read_positions,session_view_checkpoints TO :"runner";
GRANT SELECT,INSERT ON session_watch_team_fences TO :"runner";
COMMIT;

-- One pending team watch, one personal watch outside the revocation set.
BEGIN;
INSERT INTO users(email,password_hash) VALUES ('fixture@example.invalid','unused');
INSERT INTO daemons(daemon_id,user_id) VALUES ('a',1),('b',1);
INSERT INTO sessions(session_id,daemon_id,user_id) VALUES ('primary','a',1),('review','b',1),('managed','a',1);
INSERT INTO collaboration_teams(team_id,name,creator_user_id) VALUES('team','fixture',1);
INSERT INTO team_agent_offers(offer_id,team_id,owner_user_id,daemon_id,provider) VALUES('offer','team',1,'a','codex');
INSERT INTO collaboration_sessions(team_session_id,team_id,creator_user_id,title) VALUES('group','team',1,'fixture');
INSERT INTO collaboration_session_agent_bindings(binding_id,team_session_id,offer_id,owner_user_id,native_session_id) VALUES('binding','group','offer',1,'managed');
INSERT INTO session_watch_state(session_row,user_id,watch_id) SELECT id,1,gen_random_uuid() FROM sessions WHERE id IN (1,3);
INSERT INTO session_watch_terminals(session_row,turn_hash,watch_id,device_ids) SELECT session_row,'x',watch_id,ARRAY[1] FROM session_watch_state;
INSERT INTO events(session_id,user_id,event_type,payload) VALUES('primary',1,'agent_text','{"text":"fixture"}'),('review',1,'agent_text','{"text":"review"}');
COMMIT;

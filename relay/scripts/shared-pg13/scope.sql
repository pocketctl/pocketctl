-- Run as the restricted Relay runtime. Zero rows required after upgrade.
BEGIN READ ONLY;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='1s';
WITH expected(tbl,col,typ,nullable) AS (VALUES
  ('pilot_im_bindings','recipient','text','NO'),
  ('pilot_im_bindings','tenant','text','NO'),
  ('pilot_im_bindings','user_id','int4','NO'),
  ('pilot_im_delivery','created_at','timestamptz','NO'),
  ('pilot_im_delivery','dedup','text','NO'),
  ('pilot_im_delivery','link_hash','text','YES'),
  ('pilot_im_delivery','reconciled_at','timestamptz','YES'),
  ('pilot_im_delivery','state','text','NO'),
  ('pilot_im_delivery','subscription','uuid','NO'),
  ('pilot_im_delivery','target','jsonb','YES'),
  ('pilot_im_delivery','tenant','text','NO'),
  ('pilot_im_delivery','user_id','int4','NO'),
  ('pilot_im_delivery','valid_until','timestamptz','NO'),
  ('pilot_im_scopes','daemon_id','text','NO'),
  ('pilot_im_scopes','generation','text','NO'),
  ('pilot_im_scopes','session_id','text','NO'),
  ('pilot_im_scopes','session_row','text','NO'),
  ('pilot_im_scopes','subscription','uuid','NO'),
  ('pilot_im_scopes','tenant','text','NO'),
  ('pilot_im_scopes','user_id','int4','NO'),
  ('pilot_im_states','tenant','text','NO'),
  ('pilot_im_states','token_hash','text','NO'),
  ('pilot_im_states','user_id','int4','NO'),
  ('pilot_im_states','valid_until','timestamptz','NO'),
  ('pilot_review_notes','confirmed_at','timestamptz','YES'),
  ('pilot_review_notes','event_id','text','YES'),
  ('pilot_review_notes','note_hash','text','YES'),
  ('pilot_review_notes','recorded_at','timestamptz','NO'),
  ('pilot_review_notes','request_id','text','NO'),
  ('pilot_review_notes','scope_hash','text','NO'),
  ('pilot_review_notes','source_row','text','NO'),
  ('pilot_review_notes','state','text','NO'),
  ('pilot_review_notes','user_id','int4','NO'),
  ('session_handoffs','created_at','timestamptz','NO'),
  ('session_handoffs','file_pin','jsonb','YES'),
  ('session_handoffs','record','jsonb','NO'),
  ('session_handoffs','request_id','text','NO'),
  ('session_handoffs','runtime_binding','jsonb','YES'),
  ('session_handoffs','seq','int8','NO'),
  ('session_handoffs','source_row','text','NO'),
  ('session_handoffs','user_id','int4','NO'),
  ('session_handoffs','workspace_pin','jsonb','YES'),
  ('session_read_positions','daemon_id','varchar','YES'),
  ('session_read_positions','read_id','int8','NO'),
  ('session_read_positions','session_row','int4','NO'),
  ('session_read_positions','updated_at','timestamptz','NO'),
  ('session_read_positions','user_id','int4','NO'),
  ('session_view_checkpoints','basis','text','NO'),
  ('session_view_checkpoints','daemon_id','varchar','YES'),
  ('session_view_checkpoints','displayed','int8','YES'),
  ('session_view_checkpoints','frozen','int8','NO'),
  ('session_view_checkpoints','interaction_id','int8','YES'),
  ('session_view_checkpoints','last_interaction','timestamptz','YES'),
  ('session_view_checkpoints','last_offer_at','timestamptz','YES'),
  ('session_view_checkpoints','left_at','timestamptz','YES'),
  ('session_view_checkpoints','offered','int8','NO'),
  ('session_view_checkpoints','read_scan','jsonb','YES'),
  ('session_view_checkpoints','read_seen','jsonb','YES'),
  ('session_view_checkpoints','ref','uuid','NO'),
  ('session_view_checkpoints','returned_at','timestamptz','NO'),
  ('session_view_checkpoints','session_row','int4','NO'),
  ('session_view_checkpoints','start_id','int8','YES'),
  ('session_view_checkpoints','state','text','NO'),
  ('session_view_checkpoints','synced','int8','YES'),
  ('session_view_checkpoints','touched','timestamptz','NO'),
  ('session_view_checkpoints','user_id','int4','NO'),
  ('session_view_checkpoints','version','int8','NO'),
  ('session_view_checkpoints','visit','text','NO'),
  ('session_watch_team_fences','session_row','int4','NO'),
  ('session_watch_team_fences','user_id','int4','NO'),
  ('session_watch_terminals','delivery_revoked','bool','NO'),
  ('session_watch_terminals','recipient','int4','YES'),
  ('session_watch_terminals','result_event','int8','YES'),
  ('session_watch_terminals','return_ref','uuid','YES')
), indexes(idx,definition) AS (VALUES
  ('pilot_im_bindings_pkey','CREATE UNIQUE INDEX pilot_im_bindings_pkey ON public.pilot_im_bindings USING btree (tenant, user_id)'),
  ('pilot_im_bindings_tenant_recipient_key','CREATE UNIQUE INDEX pilot_im_bindings_tenant_recipient_key ON public.pilot_im_bindings USING btree (tenant, recipient)'),
  ('pilot_im_delivery_expiry','CREATE INDEX pilot_im_delivery_expiry ON public.pilot_im_delivery USING btree (valid_until) WHERE (target IS NOT NULL)'),
  ('pilot_im_delivery_link_hash_key','CREATE UNIQUE INDEX pilot_im_delivery_link_hash_key ON public.pilot_im_delivery USING btree (link_hash)'),
  ('pilot_im_delivery_pkey','CREATE UNIQUE INDEX pilot_im_delivery_pkey ON public.pilot_im_delivery USING btree (dedup)'),
  ('pilot_im_scopes_pkey','CREATE UNIQUE INDEX pilot_im_scopes_pkey ON public.pilot_im_scopes USING btree (tenant, user_id, daemon_id, session_id, session_row)'),
  ('pilot_im_scopes_subscription_key','CREATE UNIQUE INDEX pilot_im_scopes_subscription_key ON public.pilot_im_scopes USING btree (subscription)'),
  ('pilot_im_states_pkey','CREATE UNIQUE INDEX pilot_im_states_pkey ON public.pilot_im_states USING btree (token_hash)'),
  ('pilot_review_notes_pkey','CREATE UNIQUE INDEX pilot_review_notes_pkey ON public.pilot_review_notes USING btree (user_id, request_id)'),
  ('session_handoffs_history','CREATE INDEX session_handoffs_history ON public.session_handoffs USING btree (user_id, source_row, seq DESC)'),
  ('session_handoffs_pending','CREATE UNIQUE INDEX session_handoffs_pending ON public.session_handoffs USING btree (user_id, source_row) WHERE ((record ->> ''phase''::text) = ANY (ARRAY[''waiting''::text, ''result_unknown''::text]))'),
  ('session_handoffs_pkey','CREATE UNIQUE INDEX session_handoffs_pkey ON public.session_handoffs USING btree (seq)'),
  ('session_handoffs_user_id_request_id_key','CREATE UNIQUE INDEX session_handoffs_user_id_request_id_key ON public.session_handoffs USING btree (user_id, request_id)'),
  ('session_read_positions_pkey','CREATE UNIQUE INDEX session_read_positions_pkey ON public.session_read_positions USING btree (user_id, session_row)'),
  ('session_result_ref','CREATE UNIQUE INDEX session_result_ref ON public.session_watch_terminals USING btree (return_ref) WHERE (return_ref IS NOT NULL)'),
  ('session_results_page','CREATE INDEX session_results_page ON public.session_watch_terminals USING btree (recipient, created_at DESC, return_ref DESC) WHERE (recipient IS NOT NULL)'),
  ('session_view_checkpoints_pkey','CREATE UNIQUE INDEX session_view_checkpoints_pkey ON public.session_view_checkpoints USING btree (ref)'),
  ('session_view_checkpoints_user_id_session_row_visit_key','CREATE UNIQUE INDEX session_view_checkpoints_user_id_session_row_visit_key ON public.session_view_checkpoints USING btree (user_id, session_row, visit)'),
  ('session_views_latest','CREATE INDEX session_views_latest ON public.session_view_checkpoints USING btree (user_id, session_row, touched DESC)'),
  ('session_watch_team_fences_pkey','CREATE UNIQUE INDEX session_watch_team_fences_pkey ON public.session_watch_team_fences USING btree (session_row, user_id)')
), permissions(tbl,rights) AS (VALUES
 ('session_handoffs','SELECT INSERT UPDATE'), ('pilot_review_notes','SELECT INSERT UPDATE'),
 ('session_read_positions','SELECT INSERT UPDATE DELETE'), ('session_view_checkpoints','SELECT INSERT UPDATE DELETE'),
 ('session_watch_team_fences','SELECT INSERT'), ('session_watch_terminals','SELECT UPDATE')
), triggers(tbl,name) AS (VALUES
 ('sessions','clear_session_continuity_trigger'),('collaboration_calls','session_watch_call_revoke'),
 ('collaboration_session_agent_bindings','session_watch_call_binding_revoke'),
 ('collaboration_sessions','session_watch_call_conversation_revoke')
)
SELECT 'column',tbl,col FROM expected e WHERE to_regclass(tbl) IS DISTINCT FROM to_regclass('public.'||tbl)
 OR NOT EXISTS (SELECT FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
 WHERE a.attrelid=to_regclass('public.'||tbl) AND a.attname=e.col AND a.attnum>0 AND NOT a.attisdropped
 AND t.typname=e.typ AND a.attnotnull=(e.nullable='NO'))
UNION ALL SELECT 'index',idx,'' FROM indexes WHERE NOT EXISTS (
 SELECT FROM pg_index i WHERE i.indexrelid=to_regclass('public.'||idx) AND i.indisvalid AND i.indisready
 AND i.indislive AND pg_get_indexdef(i.indexrelid)=definition)
UNION ALL SELECT 'trigger',tbl,name FROM triggers WHERE NOT EXISTS (
 SELECT FROM pg_trigger WHERE tgrelid=to_regclass('public.'||tbl) AND tgname=name AND tgenabled IN ('O','A') AND NOT tgisinternal)
UNION ALL SELECT 'grant',tbl,p FROM permissions CROSS JOIN LATERAL unnest(string_to_array(rights,' ')) AS priv(p)
 WHERE has_table_privilege(to_regclass('public.'||tbl),p) IS NOT TRUE
UNION ALL SELECT 'sequence','session_handoffs','seq'
 WHERE has_sequence_privilege(to_regclass('public.session_handoffs_seq_seq'),'USAGE') IS NOT TRUE
 OR NOT EXISTS (SELECT FROM pg_depend d JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
     WHERE d.objid=to_regclass('public.session_handoffs_seq_seq') AND d.classid='pg_class'::regclass
       AND a.attrelid=to_regclass('public.session_handoffs') AND a.attname='seq' AND d.deptype='a')
UNION ALL SELECT 'unexpected IM',tbl,'' FROM (SELECT DISTINCT tbl FROM expected WHERE tbl LIKE 'pilot_im_%') s
 WHERE has_table_privilege(to_regclass('public.'||tbl),'SELECT,INSERT,UPDATE,DELETE')
ORDER BY 1,2,3;
ROLLBACK;

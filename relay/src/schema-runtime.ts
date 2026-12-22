import { chatIndexesReady } from './team/chat-schema.js'
import {approvalIndexesReady} from './team/approval-history-indexes.js'
import {teamPrivateInteractionsFlag} from './team/config.js'
import {assertDailySchema} from './usage-analytics/daily-schema.js'
import {dailyDigest} from './usage-analytics/daily-query.js'
import {assertHistorySchema} from './usage-analytics/history-schema.js'
import {assertUsageAnalyticsSchema} from './usage-analytics/schema.js'
import {assertNativeInputStartSchema} from './shared-source/input-start.js'
import {assertNativeSessionAliasSchema} from './session-alias/schema.js'
import {assertRelaySessionCaptureContract} from './shared-source/session-capture.js'
import type pg from 'pg'
import {sharedSourceHeadersEnabled,sessionTransportConsumerPolicyEnabled} from './shared-source/headers.js'
import {assertSessionTransportConsumerPolicy} from './shared-source/consumer-policy.js'
import {assertRelayTeamSourceCapture} from './shared-source/team-capture.js'
import {assertRelayControlCapture} from './shared-source/control-capture.js'
export const RELAY_SCHEMA_CONTRACT_VERSION=1
export async function relaySharedTarget(db:Pick<pg.Pool,'query'>):Promise<boolean>{
 return (await db.query(`SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE (n.nspname='shared' AND c.relname='memory_source_contract') OR (n.nspname='memory' AND c.relname='memory_schema_migrations')) AS present`)).rows[0].present
}
export async function assertRelaySharedContract(db:Pick<pg.Pool,'query'>):Promise<void>{
 if(!await relaySharedTarget(db))return
 if(!(await db.query("SELECT to_regclass('shared.memory_source_contract') IS NOT NULL AS present")).rows[0].present)throw new Error('relay_shared_contract_required')
 const versions=(await db.query('SELECT version FROM shared.memory_source_contract')).rows
 if(versions.length!==1||versions[0].version!==1)throw new Error('relay_shared_contract_unsupported')
}
export async function installRelaySchemaContract(db:Pick<pg.Pool,'query'>):Promise<void>{
 await db.query(`CREATE TABLE IF NOT EXISTS public.relay_schema_contract(singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton),
  version INT NOT NULL,installed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`)
 const versions=(await db.query('SELECT version FROM public.relay_schema_contract')).rows
 if(versions.some(r=>r.version!==RELAY_SCHEMA_CONTRACT_VERSION))throw new Error('relay_schema_contract_unsupported')
 await db.query('INSERT INTO public.relay_schema_contract(singleton,version) VALUES(TRUE,1) ON CONFLICT DO NOTHING')
}
export async function assertRelaySchemaContract(pool:pg.Pool):Promise<void>{
 const c=await pool.connect()
 try{
  await c.query('BEGIN READ ONLY');await c.query("SET LOCAL statement_timeout='5s'")
  await assertRelaySharedContract(c as unknown as pg.Pool)
  await c.query(`SELECT i.registration_digest,i.installation_digest,i.next_send_at,w.watch_id,t.device_ids,t.failure
    FROM public.session_watch_installations i,public.session_watch_state w,public.session_watch_terminals t LIMIT 0`)
  if(sessionTransportConsumerPolicyEnabled())await assertSessionTransportConsumerPolicy(c)
  if(await relaySharedTarget(c as unknown as pg.Pool)){
   const start=(await c.query("SELECT to_jsonb(contract)->>'input_start_version' AS input_start_version,to_jsonb(contract)->>'offline_projection_version' AS offline_projection_version FROM shared.memory_source_contract contract")).rows
   if(start.length!==1||start[0].input_start_version!=='1')throw Error('relay_shared_input_start_contract_required')
  }
  if(sharedSourceHeadersEnabled()){
   const versions=(await c.query("SELECT to_jsonb(contract)->>'header_version' AS header_version FROM shared.memory_source_contract contract")).rows
   if(versions.length!==1||versions[0].header_version!=='1')throw Error('relay_shared_header_contract_required')
   const columns=(await c.query("SELECT attname FROM pg_attribute WHERE attrelid=to_regclass('public.events') AND attnum>0 AND NOT attisdropped")).rows.map(r=>r.attname)
   if(['source_sequence','source_header_version','source_classification','canonical_payload_hash'].some(name=>!columns.includes(name)))throw Error('relay_shared_header_contract_required')
   const capture=(await c.query("SELECT to_jsonb(contract)->>'capture_version' AS capture_version FROM shared.memory_source_contract contract")).rows
   if(capture.length!==1||capture[0].capture_version!=='2'||!columns.includes('source_body_change_revision'))throw Error('relay_shared_capture_contract_required')
   const triggers=(await c.query(`SELECT tgname,tgtype FROM pg_trigger WHERE tgrelid='public.events'::regclass AND tgenabled IN('O','A')
     AND ((tgname IN('memory_source_capture_insert','memory_source_capture_update','memory_source_capture_delete')
       AND tgfoid=to_regprocedure('shared.capture_memory_relay_events()'))
      OR (tgname='memory_source_capture_body_marker' AND tgfoid=to_regprocedure('shared.mark_memory_event_body_write()')))`)).rows
   if(Object.entries({memory_source_capture_insert:4,memory_source_capture_update:16,memory_source_capture_delete:8,memory_source_capture_body_marker:19})
     .some(([name,type])=>!triggers.some(trigger=>trigger.tgname===name&&trigger.tgtype===type)))throw Error('relay_shared_capture_contract_required')
   await assertRelayTeamSourceCapture(c as unknown as pg.Pool)
   await assertRelaySessionCaptureContract(c as unknown as pg.Pool)
   await assertRelayControlCapture(c as unknown as pg.Pool)
   const feedFence=(await c.query(`SELECT COALESCE(has_function_privilege(current_user,
     to_regprocedure('shared.lock_memory_feed_source_mode(uuid)'),'EXECUTE'),FALSE)
     AND EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('shared.memory_source_modes')
      AND t.tgname='memory_source_mode_input_fence' AND t.tgtype=31 AND t.tgenabled IN('O','A')
      AND t.tgfoid=to_regprocedure('shared.fence_memory_source_mode_input()')) AS ready`)).rows[0].ready
   if(!feedFence)throw Error('relay_feed_input_fence_required')
   const modeContract=(await c.query("SELECT to_jsonb(contract)->>'mode_version' AS version FROM shared.memory_source_contract contract")).rows
   if(modeContract.length!==1||modeContract[0].version!=='1')throw Error('relay_source_mode_contract_required')
   const pinContract=(await c.query("SELECT to_jsonb(contract)->>'processing_pin_version' AS version FROM shared.memory_source_contract contract")).rows
   const pinFunction=(await c.query("SELECT COALESCE(has_function_privilege(current_user,to_regprocedure('shared.memory_source_processing_blocks_purge(integer,text[])'),'EXECUTE'),FALSE) AS ready")).rows[0].ready
   if(pinContract.length!==1||pinContract[0].version!=='1'||!pinFunction)throw Error('relay_processing_pin_contract_required')

  }
  if(!(await c.query("SELECT to_regclass('public.relay_schema_contract') IS NOT NULL AS present")).rows[0].present)throw new Error('relay_schema_migrator_required')
  const versions=(await c.query('SELECT version FROM public.relay_schema_contract')).rows
  if(versions.length!==1 || versions[0].version!==RELAY_SCHEMA_CONTRACT_VERSION)throw new Error('relay_schema_contract_unsupported')
  for(const [table,columns] of Object.entries({events:['id','session_id','event_type','payload','effect_status','user_id'],sessions:['session_id','user_id'],daemons:['daemon_id'],event_inbox:['inbox_id'],realtime_outbox:['outbox_id']})){
   const actual=(await c.query('SELECT attname FROM pg_attribute WHERE attrelid=to_regclass($1) AND attnum>0 AND NOT attisdropped',['public.'+table])).rows.map(r=>r.attname)
   if(columns.some(column=>!actual.includes(column)))throw new Error('relay_schema_contract_missing')
  }
  if (process.env.TEAM_COLLABORATION?.trim() === 'on') {
   const chat = await c.query(`SELECT ${chatIndexesReady}
     AND COALESCE(has_table_privilege(to_regclass('public.team_activity_receipts'),'SELECT'),false)
     AND COALESCE(has_table_privilege(to_regclass('public.team_activity_receipts'),'INSERT'),false) AS ready`)
   if (!chat.rows[0]?.ready) throw Error('team_chat_migrator_required')
  }
  if (teamPrivateInteractionsFlag(process.env) === 'on') {
   const access = await c.query(`SELECT bool_and(COALESCE(has_table_privilege(to_regclass(name), privilege),false)) AS ready
     FROM unnest(ARRAY['public.team_call_approval_policies','public.team_call_approval_attempts']) AS tables(name)
     CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) AS required(privilege)`)
   if (!access.rows[0]?.ready) throw Error('team_call_approval_migrator_required')
   const history = await c.query(`SELECT
     COALESCE(has_table_privilege(to_regclass('public.team_interaction_changes'),'SELECT'),false)
     AND ${approvalIndexesReady}
     AND NOT EXISTS (
       SELECT 1 FROM (VALUES
         ('attention_items','team_history_item'),('team_private_interaction_links','team_history_link'),
         ('team_call_approval_attempts','team_history_attempt'),('collaboration_events','team_history_new_notice'),
         ('collaboration_events','team_history_changed_notice'),('collaboration_events','team_history_delete_notice'),('events','team_history_new_source'),
         ('events','team_history_changed_source'),('events','team_history_removed_source'),
         ('collaboration_calls','team_history_call'),('collaboration_calls','team_history_insert_call'),
         ('collaboration_calls','team_history_delete_call'),('sessions','team_history_native'),('daemons','team_history_daemon'),
         ('team_agent_offers','team_history_offer'),('collaboration_session_agent_bindings','team_history_binding')
       ) required(relation,name)
       WHERE NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.'||required.relation)
         AND tgname=required.name AND tgenabled IN ('O','A')))
     AS ready`)
   if (!history.rows[0]?.ready) throw Error('team_approval_history_migrator_required')
  }
  const revocation=(await c.query(`SELECT
    COALESCE(has_table_privilege(to_regclass('public.session_usage_revocations'),'SELECT'),false)
    AND COALESCE(has_table_privilege(to_regclass('public.session_usage_revocations'),'INSERT'),false)
    AND COALESCE(has_table_privilege(to_regclass('public.session_usage_revocations'),'UPDATE'),false)
    AND COALESCE(has_table_privilege(to_regclass('public.session_usage_pending_facts'),'SELECT'),false)
    AND COALESCE(has_table_privilege(to_regclass('public.session_usage_pending_facts'),'INSERT'),false)
    AND COALESCE(has_table_privilege(to_regclass('public.session_usage_pending_facts'),'DELETE'),false)
    AND COALESCE(has_function_privilege(to_regprocedure('public.session_usage_revoked(integer,text)'),'EXECUTE'),false)
    AND (EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.token_usage_facts')
      AND tgname='usage_record_write' AND tgtype=93 AND tgenabled IN ('O','A'))
     OR (EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.token_usage_facts')
      AND tgname='usage_token_fact_capture' AND tgtype=5 AND tgenabled IN ('O','A'))
    AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.token_usage_facts')
      AND tgname='usage_token_attribution_capture' AND tgtype=16 AND tgenabled IN ('O','A'))))
    AS ready`)).rows[0]?.ready
  if(!revocation)throw Error('session_usage_revocation_migrator_required')
  // Verify checkpoint compatibility before accepting requests on a mixed-version deployment.
  await c.query(`SELECT p.operation_id,p.daemon_id,p.historical_ids,p.delete_options,p.stage,p.page_size,p.consecutive_failures,
    p.legacy_usage,p.inbox_cursor,p.inbox_single_until,p.inbox_deferred,p.inbox_retry_round,p.inbox_error,
    cfg.deletion_revision FROM public.session_lifecycle_purge_progress p, public.session_organization_settings cfg LIMIT 0`)
  await c.query(`SELECT r.page_size,r.retry_after_key,r.last_failure_key,d.staged,w.needs_past_rollup,t.detached_days FROM public.session_usage_revocations r,
    public.session_usage_retention_daily d, public.session_lifecycle_usage_days w, public.session_usage_retention_totals t LIMIT 0`)
  const gate=await c.query(`SELECT paused,next_page_at,foreground_busy_until,ticket,admission_scope,
    has_table_privilege('public.session_lifecycle_purge_control','UPDATE')
    AND has_table_privilege('public.session_lifecycle_purge_progress','INSERT')
    AND has_table_privilege('public.session_lifecycle_purge_progress','UPDATE')
    AND has_table_privilege('public.session_lifecycle_purge_progress','DELETE')
    AND has_table_privilege('public.session_lifecycle_usage_days','SELECT')
    AND has_table_privilege('public.session_lifecycle_usage_days','INSERT')
    AND has_table_privilege('public.session_lifecycle_usage_days','UPDATE') AS writable
    FROM public.session_lifecycle_purge_control WHERE singleton`)
  if(!gate.rows[0]?.writable)throw Error('session_purge_control_migrator_required')
  if(process.env.PERSONAL_USAGE_ENABLED==='true'||process.env.PERSONAL_USAGE_WRITE==='true')await assertUsageAnalyticsSchema(c as unknown as pg.Pool)
  if(process.env.PERSONAL_USAGE_DAILY_READ_OWNERS?.trim()){
    dailyDigest('key-version')
    await assertDailySchema(c,false)
  }
  if(process.env.PERSONAL_USAGE_HISTORY_READ==='true')await assertHistorySchema(c)
  await assertNativeSessionAliasSchema(c as unknown as pg.Pool)
  const updateAccess = await c.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='daemon_update_jobs' AND column_name='recovery' AND data_type='jsonb')
    AND has_table_privilege('public.daemon_update_jobs','SELECT')
    AND has_table_privilege('public.daemon_update_jobs','UPDATE') AND has_table_privilege('public.daemon_update_jobs','INSERT')
    AND has_table_privilege('public.daemon_update_requests','SELECT') AND has_table_privilege('public.daemon_update_requests','INSERT') AS ready`)
  if (!updateAccess.rows[0]?.ready) throw Error('daemon_update_migrator_required')
  await assertNativeInputStartSchema(c as unknown as pg.Pool)
  await c.query('COMMIT')
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
export type RelaySchemaStrategy='auto'|'verify'|'legacy-migrate'
/** Shared deployments must not start a runtime with migrator/peer authority. */
export async function assertSharedRelayRuntime(pool:pg.Pool):Promise<void>{
 const unsafe=(await pool.query(`SELECT 1 FROM pg_roles r JOIN pg_database d ON d.datname=current_database()
   WHERE pg_has_role(current_user,r.oid,'MEMBER') AND
    (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.oid=d.datdba
     OR r.rolname IN ('pg_read_server_files','pg_write_server_files','pg_execute_server_program','pg_read_all_data','pg_write_all_data','pg_maintain')
     OR has_database_privilege(r.oid,d.oid,'CREATE,TEMPORARY')
     OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname IN ('public','memory','shared') AND (pg_has_role(r.oid,n.nspowner,'MEMBER') OR has_schema_privilege(r.oid,n.oid,'CREATE')))
     OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('memory','shared') AND CASE WHEN c.relkind='S' THEN has_sequence_privilege(r.oid,c.oid,'USAGE,SELECT,UPDATE') ELSE FALSE END)
     OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','v','m','f') AND
       (n.nspname='memory' AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR n.nspname='shared' AND has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')))) LIMIT 1`)).rowCount
 if(unsafe)throw new Error('unsafe_shared_relay_runtime')
 const path=(await pool.query('SHOW search_path')).rows[0].search_path.replaceAll(' ','')
 if(path!=='pg_catalog,public,shared')throw new Error('unsafe_shared_relay_runtime')
}
/** auto retains independent legacy installations, but detects a shared target
 * and permanently requires the separate migrator there. No DDL fallback. */
export async function prepareRelaySchema(pool:pg.Pool,migrate:()=>Promise<void>,strategy:RelaySchemaStrategy='auto'):Promise<'verify'|'legacy-migrate'>{
 if(!['auto','verify','legacy-migrate'].includes(strategy))throw new Error('invalid_relay_schema_strategy')
 const headers=sharedSourceHeadersEnabled()
 sessionTransportConsumerPolicyEnabled()
 const shared=await relaySharedTarget(pool)
 if(headers&&!shared)throw Error('relay_shared_header_contract_required')
 if(shared && strategy==='legacy-migrate')throw new Error('shared_source_requires_schema_migrator')
 const mode=strategy==='verify'||shared?'verify':'legacy-migrate'
 if(shared)await assertSharedRelayRuntime(pool)
 if(mode==='verify')await assertRelaySchemaContract(pool);else await migrate()
 return mode
}

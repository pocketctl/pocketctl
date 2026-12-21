import type pg from 'pg'
export const consolidateCallConflict = `DO UPDATE SET tool_kind=CASE WHEN EXCLUDED.start_revision>usage_call_facts.start_revision THEN EXCLUDED.tool_kind ELSE usage_call_facts.tool_kind END,tool_name=CASE WHEN EXCLUDED.start_revision>usage_call_facts.start_revision THEN EXCLUDED.tool_name ELSE usage_call_facts.tool_name END,mcp_server=CASE WHEN EXCLUDED.start_revision>usage_call_facts.start_revision THEN EXCLUDED.mcp_server ELSE usage_call_facts.mcp_server END,outcome=CASE WHEN EXCLUDED.outcome_revision>usage_call_facts.outcome_revision THEN EXCLUDED.outcome ELSE usage_call_facts.outcome END,occurred_at=CASE WHEN NOT usage_call_facts.has_start AND EXCLUDED.has_start THEN EXCLUDED.occurred_at ELSE usage_call_facts.occurred_at END,has_start=usage_call_facts.has_start OR EXCLUDED.has_start,start_revision=GREATEST(usage_call_facts.start_revision,EXCLUDED.start_revision),outcome_revision=GREATEST(usage_call_facts.outcome_revision,EXCLUDED.outcome_revision),attribution_revoked=usage_call_facts.attribution_revoked OR EXCLUDED.attribution_revoked`

/** Runs inside the existing machine fence/transaction. Source facts keep their
 * existing product lifecycle; only this feature's derived relations move here. */
export async function consolidatePersonalUsage(db:Pick<pg.Pool,'query'>,owner:number,target:string,old:string[]){
 const relation=(await db.query("SELECT relkind FROM pg_class WHERE oid=to_regclass('public.usage_token_projection')")).rows[0]
 if(!relation)return
 const records=relation.relkind==='v'
 const params=[owner,target,old]
 await db.query(`DELETE FROM usage_token_projection current USING usage_token_projection previous WHERE current.owner_user_id=$1 AND current.daemon_id=$2 AND previous.owner_user_id=$1 AND previous.daemon_id=ANY($3) AND current.source_session=previous.source_session AND current.logical_usage_id=previous.logical_usage_id AND current.accounting_version=previous.accounting_version AND previous.revision>current.revision`,params)
 // Highest trustworthy revision wins the same native identity, independently of
 // daemon registration. Distinct source sessions/logical identities all survive.
 await db.query(`INSERT INTO usage_token_projection SELECT (jsonb_populate_record(NULL::usage_token_projection,to_jsonb(p)||jsonb_build_object('daemon_id',$2::text))).* FROM usage_token_projection p WHERE owner_user_id=$1 AND daemon_id=ANY($3) ORDER BY revision DESC,received_at DESC ON CONFLICT DO NOTHING`,params)
 for(const source of old)await db.query(`INSERT INTO usage_call_facts SELECT (jsonb_populate_record(NULL::usage_call_facts,to_jsonb(p)||jsonb_build_object('daemon_id',$2::text))).* FROM usage_call_facts p WHERE owner_user_id=$1 AND daemon_id=ANY($3) ORDER BY revision DESC ${records?'':`ON CONFLICT(owner_user_id,daemon_id,runtime,source_session,invocation_id) ${consolidateCallConflict}`}`,[owner,target,[source]])
 for(const table of ['usage_skill_facts','usage_collection_coverage','usage_call_event_metadata'])await db.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table},to_jsonb(p)||jsonb_build_object('daemon_id',$2::text))).* FROM ${table} p WHERE owner_user_id=$1 AND daemon_id=ANY($3) ON CONFLICT DO NOTHING`,params)
 await db.query('UPDATE usage_source_metadata SET daemon_id=$2 WHERE owner_user_id=$1 AND daemon_id=ANY($3)',params)
 for(const table of ['usage_token_projection','usage_call_facts','usage_skill_facts','usage_collection_coverage',...(records?[]:['usage_dirty_days']),'usage_call_event_metadata'])await db.query(`DELETE FROM ${table} WHERE owner_user_id=$1 AND daemon_id=ANY($2)`,[owner,old])
}

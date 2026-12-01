import type pg from 'pg'
import type {MemoryNamespace} from '../migrations/shared-db/schema-context.js'

// Limit the index footprint to lifecycle data. Legacy extraction candidates
// have a NULL bundle and intake bundles have a NULL parent.
const indexes = [
 {name:'memory_children_by_parent_revision',table:'memory_task_bundles',
  columns:['installation_id','parent_bundle_id','parent_revision'],nonNull:'parent_bundle_id'},
 {name:'memory_candidates_by_bundle_revision',table:'memory_candidates',
  columns:['installation_id','bundle_id','bundle_revision'],nonNull:'bundle_id'},
 {name:'memory_decisions_by_candidate_run',table:'memory_curation_decisions',
  columns:['installation_id','candidate_id','run_id'],nonNull:'candidate_id'},
] as const

/** Called once per pending migration under the schema advisory lock, outside
 * its version-record transaction. A killed concurrent build can leave an
 * invalid index; restart only our exact managed definition. */
async function buildIndexes(client:pg.PoolClient,namespace:MemoryNamespace) {
 for(const {name,table,columns,nonNull} of indexes){
  const relation=namespace+'.'+table,managed=namespace+'.'+name,predicate=nonNull+' IS NOT NULL'
  const inspect=async()=>(await client.query<{
    name:string; usable:boolean; supports_lookup:boolean; exact:boolean
   }>(`SELECT obj.relname AS name,i.indisvalid AND i.indisready AND i.indislive AS usable,
    shape.supports_lookup,
    shape.supports_lookup AND NOT i.indisunique AND i.indnatts=cardinality($3::text[])
     AND pg_get_expr(i.indpred,i.indrelid)=$4 AS exact
    FROM pg_class obj LEFT JOIN pg_index i ON i.indexrelid=obj.oid
    LEFT JOIN pg_am am ON am.oid=obj.relam
    CROSS JOIN LATERAL(SELECT i.indrelid=to_regclass($1) AND am.amname='btree'
      AND i.indnkeyatts>=cardinality($3::text[]) AND (i.indpred IS NULL OR pg_get_expr(i.indpred,i.indrelid)=$4)
      AND ARRAY(SELECT pg_get_indexdef(i.indexrelid,n,false) FROM generate_series(1,cardinality($3::text[])) n)=$3
       AS supports_lookup) shape
    WHERE i.indrelid=to_regclass($1) OR obj.oid=to_regclass($2)`,[relation,managed,columns,'('+predicate+')'])).rows
  const existing=await inspect(),own=existing.find(index=>index.name===name)
  if(own&&!own.exact)throw Error('memory_candidate_settlement_index_name_conflict:'+name)
  if(own&&!own.usable)await client.query(`DROP INDEX CONCURRENTLY ${managed}`)
  if(existing.some(index=>index.usable&&index.supports_lookup))continue
  await client.query(`CREATE INDEX CONCURRENTLY ${name} ON ${relation} (${columns.join(',')}) WHERE ${predicate}`)
  if(!(await inspect()).some(index=>index.name===name&&index.exact&&index.usable))
   throw Error('memory_candidate_settlement_index_invalid:'+name)
 }
}
export const CANDIDATE_SETTLEMENT_INDEX_MIGRATION={version:116,statements:[],prepare:buildIndexes} as const

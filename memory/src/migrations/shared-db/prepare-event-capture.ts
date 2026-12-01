import type pg from 'pg'
import {APPEND_DIRTY_FUNCTION} from './work-contract.js'

/** Prepare the private append overload without changing either active producer. */
export async function prepareEventCapture(pool:pg.Pool):Promise<void>{
 const db=await pool.connect()
 try{
  await db.query("BEGIN; SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='5s'")
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('shared-source-contract-v1',0))")
  const {rows}=await db.query(`SELECT quote_ident(pg_get_userbyid(p.proowner)) AS owner
   FROM pg_proc p WHERE p.oid=to_regprocedure('shared.mark_memory_source_dirty(text,text)')
    AND p.provolatile='v' AND p.prorettype='bigint'::regtype AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
    AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog, shared']
    AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='b354855dc48b876038a4d6f8e90dcc289c87be0c0fc95446fa5abee8a4c715eb'`)
  if(!rows[0])throw Error('unrecognized_source_dirty_contract')
  await db.query('SET LOCAL ROLE '+rows[0].owner)
  const readHelper=async()=>(await db.query(`SELECT prosrc=$1 AND proowner=current_user::regrole AND prosecdef
   AND provolatile='v' AND prorettype='bigint'::regtype AND prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
   AND proconfig=ARRAY['search_path=pg_catalog, shared']
   AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) WHERE grantee<>proowner) AS ready
   FROM pg_proc WHERE oid=to_regprocedure('shared.mark_memory_source_dirty(text,text,boolean)')`,[APPEND_DIRTY_FUNCTION.split('$$')[1]])).rows[0]
  const installed=await readHelper()
  if(installed&&!installed.ready)throw Error('unrecognized_append_dirty_contract')
  if(!installed){
   await db.query(APPEND_DIRTY_FUNCTION)
   await db.query('REVOKE ALL ON FUNCTION shared.mark_memory_source_dirty(TEXT,TEXT,BOOLEAN) FROM PUBLIC')
   if(!(await readHelper())?.ready)throw Error('unsafe_append_dirty_default_acl')
  }
  await db.query('COMMIT')
 }catch(e){await db.query('ROLLBACK');throw e}finally{db.release()}
}

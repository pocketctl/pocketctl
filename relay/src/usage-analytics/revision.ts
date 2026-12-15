import type pg from 'pg'
import {claimHealthyMaintenance} from '../ops/storage-maintenance.js'
import type {AuthorizedUsageScope, Window} from './contracts.js'

type DB = Pick<pg.Pool,'query'>

// Legacy rows are normally immutable. During upgrades an older writer may
// still commit one. Invalidate in its transaction, including changes racing
// a build. Each transaction owns its marker. Never serialize unrelated source commits.
export const revisionSchemaSQL = `
 CREATE TABLE IF NOT EXISTS public.usage_revision_bases (
   owner_user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
   buckets jsonb NOT NULL
 );
 CREATE TABLE IF NOT EXISTS public.usage_revision_dirty (
   owner_user_id integer REFERENCES public.users(id) ON DELETE CASCADE,
   xid bigint NOT NULL, retry_at timestamptz NOT NULL DEFAULT '-infinity',
   PRIMARY KEY(owner_user_id,xid)
 );
 CREATE OR REPLACE FUNCTION usage_history_private.invalidate_base() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $base$
 BEGIN
   IF TG_RELID <> 'public.usage_scope_changes'::regclass THEN RAISE EXCEPTION 'unexpected usage table'; END IF;
   -- Account deletion may cascade through hundreds of thousands of old
   -- markers. Do one distinct-owner pass and skip owners already removed.
   IF TG_OP='DELETE' THEN
     INSERT INTO public.usage_revision_dirty(owner_user_id,xid)
       SELECT u.id,txid_current() FROM public.users u
       JOIN (SELECT DISTINCT owner_user_id FROM removed_usage_marks WHERE NOT hourly_marker) d
         ON d.owner_user_id=u.id ON CONFLICT DO NOTHING;
     RETURN NULL;
   END IF;
   IF TG_OP <> 'INSERT' AND NOT OLD.hourly_marker THEN
     INSERT INTO public.usage_revision_dirty(owner_user_id,xid)
       SELECT id,txid_current() FROM public.users WHERE id=OLD.owner_user_id ON CONFLICT DO NOTHING;
   END IF;
   IF TG_OP <> 'DELETE' AND NOT NEW.hourly_marker THEN
     INSERT INTO public.usage_revision_dirty(owner_user_id,xid)
       SELECT id,txid_current() FROM public.users WHERE id=NEW.owner_user_id ON CONFLICT DO NOTHING;
   END IF;
   RETURN NULL;
 END $base$;
 REVOKE ALL ON FUNCTION usage_history_private.invalidate_base() FROM PUBLIC;
 DROP TRIGGER IF EXISTS usage_base_insert ON public.usage_scope_changes;
 CREATE TRIGGER usage_base_insert AFTER INSERT ON public.usage_scope_changes
   FOR EACH ROW WHEN (NOT NEW.hourly_marker) EXECUTE FUNCTION usage_history_private.invalidate_base();
 DROP TRIGGER IF EXISTS usage_base_delete ON public.usage_scope_changes;
 CREATE TRIGGER usage_base_delete AFTER DELETE ON public.usage_scope_changes
   REFERENCING OLD TABLE AS removed_usage_marks FOR EACH STATEMENT EXECUTE FUNCTION usage_history_private.invalidate_base();
 DROP TRIGGER IF EXISTS usage_base_update ON public.usage_scope_changes;
 CREATE TRIGGER usage_base_update AFTER UPDATE ON public.usage_scope_changes
   FOR EACH ROW WHEN (NOT OLD.hourly_marker OR NOT NEW.hourly_marker) EXECUTE FUNCTION usage_history_private.invalidate_base();
 INSERT INTO public.usage_revision_dirty(owner_user_id,xid)
   SELECT id,0 FROM public.users u WHERE NOT EXISTS (
     SELECT 1 FROM public.usage_revision_bases b WHERE b.owner_user_id=u.id
   ) ON CONFLICT DO NOTHING;
`

export async function buildRevisionBase(pool: pg.Pool, owner?: number, bounded=false) {
 const client=await pool.connect()
 let discard=false
 let id: number|undefined
 try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  await client.query(bounded?"SET LOCAL statement_timeout='1s'; SET LOCAL lock_timeout='100ms'":"SET LOCAL statement_timeout='30s'; SET LOCAL lock_timeout='500ms'")
  if(bounded&&!await claimHealthyMaintenance(client)){
   await client.query('ROLLBACK')
   return
  }
  id=(await client.query(`
    SELECT owner_user_id FROM usage_revision_dirty WHERE retry_at<=now()
      AND ($1::int IS NULL OR owner_user_id=$1)
    ORDER BY retry_at,owner_user_id,xid LIMIT 1 FOR UPDATE SKIP LOCKED
  `,[owner])).rows[0]?.owner_user_id
  if(id!==undefined) {
   // Both ends of every supported request are UTC hour boundaries. Round
   // outwards, retaining both edges so a spanning interval is counted once.
   await client.query(`
     INSERT INTO usage_revision_bases(owner_user_id,buckets)
     VALUES ($1,(
       SELECT coalesce(jsonb_agg(to_jsonb(b)),'[]'::jsonb) FROM (
         SELECT daemon_id,legacy_day,
          date_trunc('hour',from_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS from_at,
          (date_trunc('hour',(to_exclusive-interval '1 microsecond') AT TIME ZONE 'UTC')
            +interval '1 hour') AT TIME ZONE 'UTC' AS to_exclusive,
          SUM(revision)::text AS revision
         FROM usage_scope_changes WHERE owner_user_id=$1 AND NOT hourly_marker
         GROUP BY 1,2,3,4
       ) b
     )) ON CONFLICT(owner_user_id) DO UPDATE SET buckets=EXCLUDED.buckets
   `,[id])
   // REPEATABLE READ leaves later commits in the queue, even if their
   // transaction IDs are lower than the IDs visible to this worker.
   await client.query('DELETE FROM usage_revision_dirty WHERE owner_user_id=$1',[id])
  }
  await client.query('COMMIT')
  return id!==undefined
 } catch(error) {
  try { await client.query('ROLLBACK') } catch { discard=true; throw error }
  if(id!==undefined && (error as {code?:string}).code!=='40001')await client.query(`UPDATE usage_revision_dirty SET retry_at=now()+interval '10 minutes'
    WHERE owner_user_id=$1`,[id])
  throw error
 } finally { client.release(discard) }
}

// Resolve all selected host marks together. The rollup and the new hourly
// markers are disjoint. A missing or invalidated base uses the original query.
export async function usageRevisions(db:DB,scope:AuthorizedUsageScope,w:Window,watermark:boolean,compact:boolean){
 const params=[scope.actorUserId,scope.windows.map(v=>v.daemonId),w.from,w.toExclusive]
 const filter=`c.daemon_id=ANY($2::text[]) AND c.from_at<$4::timestamptz AND c.to_exclusive>$3::timestamptz
   ${watermark?'AND (NOT c.legacy_day OR (c.from_at>=$3::timestamptz AND c.to_exclusive<=$4::timestamptz))':''}`
 let marks: {daemon_id:string;revision:string}[]|undefined
 if(compact && watermark && Date.parse(w.from)%3600000===0 && Date.parse(w.toExclusive)%3600000===0){
  const ready=await db.query(`
    SELECT (SELECT COALESCE(jsonb_agg(to_jsonb(m)),'[]') FROM (
      SELECT daemon_id,SUM(revision)::text AS revision FROM (
        SELECT daemon_id,revision::numeric FROM usage_scope_changes c
          WHERE c.owner_user_id=$1 AND c.hourly_marker AND ${filter}
        UNION ALL
        SELECT daemon_id,revision FROM jsonb_to_recordset(b.buckets)
          AS c(daemon_id text,from_at timestamptz,to_exclusive timestamptz,legacy_day boolean,revision numeric)
          WHERE ${filter}
      ) combined GROUP BY daemon_id
    ) m) AS marks FROM usage_revision_bases b WHERE owner_user_id=$1 AND buckets IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM usage_revision_dirty WHERE owner_user_id=$1)
  `,params)
  marks=ready.rows[0]?.marks
 }
 if(!marks){
  const raw=await db.query<{daemon_id:string;revision:string}>(`
    SELECT c.daemon_id,${watermark?'SUM':'MAX'}(c.revision)::text AS revision
    FROM usage_scope_changes c WHERE c.owner_user_id=$1 AND ${filter} GROUP BY c.daemon_id`,params)
  marks=raw.rows
 }
 const byHost=new Map(marks.map(row=>[row.daemon_id,row.revision]))
 const total=marks.reduce((acc,row)=>{
  const value=BigInt(row.revision)
  return watermark?acc+value:acc>value?acc:value
 },0n)
 return {byHost,revision:String(total)}
}

export async function usageRevision(...args: Parameters<typeof usageRevisions>){
 return (await usageRevisions(...args)).revision
}

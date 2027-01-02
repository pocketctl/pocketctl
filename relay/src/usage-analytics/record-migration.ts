import {isDeepStrictEqual} from 'node:util'
import type pg from 'pg'
import {createRelation,createStore,describe,indexes,layouts,mirror,type Shape} from './record-layout.js'
import {recordFunctions,recordWriter} from './record-writer.js'
import {assertUsageCallWriterSchema,projectTokenSQL} from './schema.js'
import {claimHealthyMaintenance} from '../ops/storage-maintenance.js'
import {rangeWindow} from './range.js'
import {resolvePersonalUsageScope} from './scope.js'
import {readTokenRows} from './token-repository.js'
import {readCallRows} from './call-service.js'
import {dashboardPayload} from './reports.js'
import {usageRevisions} from './revision.js'
import {activateDailyRead,dailyDigest} from './daily-query.js'
import {partialDayMark} from './history-query.js'

const tables=layouts.map(t=>'public.'+t.legacy).join(',')
const retired=[...layouts.map(t=>t.legacy),'usage_dirty_days']
const historyPayload=`built_revision IS NOT NULL OR token_composition_revision IS NOT NULL
  OR hourly_payload IS NOT NULL OR hourly_through IS NOT NULL OR hourly_mark IS NOT NULL
  OR tokens<>'[]' OR residual<>'[]' OR calls<>'[]' OR skills<>'[]'`

// Every action owns a single transaction, including the durable cursor. No
// schema install, archive removal, or full scan runs on application startup.
export async function prepareRecords(db:pg.PoolClient) {
  if ((await db.query("SELECT to_regclass('usage_records.progress') AS installed")).rows[0].installed)
    throw Error('usage_records_already_installed')
  await assertUsageCallWriterSchema(db)
  await db.query(`LOCK TABLE ${tables} IN SHARE ROW EXCLUSIVE MODE`)
  await checkConsumers(db)
  await db.query(createStore)
  await db.query(`
    CREATE FUNCTION usage_records.forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'usage_record_copy_active'; END $f$;
  `)
  for (const layout of layouts) {
    const t=await describe(db,layout)
    await db.query(createRelation(t))
    await db.query(mirror(t))
  }
  await db.query(indexes)
}

async function assertMirrors(db:pg.PoolClient) {
  const {rows}=await db.query(`
    SELECT count(*)::int AS n FROM unnest($1::text[],$2::text[]) t(origin,store)
    JOIN pg_trigger g ON g.tgrelid=to_regclass('public.'||origin) AND g.tgenabled IN ('O','A')
    WHERE (g.tgname='usage_mirror' AND g.tgtype=29 AND
      g.tgfoid=to_regprocedure('usage_records.mirror_'||store||'()'))
      OR (g.tgname='usage_mirror_truncate' AND g.tgtype=34 AND
      g.tgfoid=to_regprocedure('usage_records.forbid_truncate()'))
  `,[layouts.map(t=>t.legacy),layouts.map(t=>t.store)])
  if (rows[0].n!==layouts.length*2) throw Error('usage_record_mirror_missing')
}

export async function copyRecords(db:pg.PoolClient,limit:number) {
  if (!Number.isInteger(limit)||limit<1||limit>128) throw Error('invalid_record_page')
  await assertMirrors(db)
  const {rows:[job]}=await db.query(`
    SELECT relation,phase,cursor FROM usage_records.progress WHERE phase IN ('copy','verify')
      ORDER BY phase,relation LIMIT 1 FOR UPDATE`)
  if (!job) return {phase:'ready',count:0}
  const layout=layouts.find(l=>l.legacy===job.relation)
  if (!layout) throw Error('unknown_usage_relation')
  const t=await describe(db,layout)
  const copying=job.phase==='copy'
  // Verify in the reverse direction so an extra record is as fatal as a
  // missing one. The private store starts empty and has no other writers.
  const keyColumns=copying?t.logicalKey:t.storageKey.split(',')
  const alias=copying?'p':'r'
  const keys=keyColumns.map(key=>alias+'.'+key)
  const after=keyColumns.map((key,i)=>{
    const type=key==='stream_id'?'bigint':t.columns.find(c=>c.name===key)!.type
    return `($1::text[])[${i+1}]::${type}`
  })
  const relation=copying?'public.'+t.legacy:'usage_records.'+t.store
  const page=`SELECT ${alias}.* FROM ${relation} ${alias}
    WHERE $1::text[] IS NULL OR ROW(${keys})>ROW(${after})
    ORDER BY ${keys} LIMIT $2 ${copying?'FOR SHARE':''}`
  const args=[job.cursor,limit]
  if (copying) {
    await db.query(`INSERT INTO usage_records.${t.store}(stream_id,${t.fields})
      SELECT usage_records.stream_id(${t.stream('p')}),${t.payload('p')} FROM (${page}) p
      ON CONFLICT DO NOTHING`,args)
  }
  // Compare bigint and microsecond timestamps inside PostgreSQL. The cursor
  // contains only the ordered key columns, never any actual report payload.
  const last=keys.map(k=>k+' DESC').join(',')
  const comparison=copying?`
    FROM page p LEFT JOIN usage_records.streams s ON ${t.match('p')}
    LEFT JOIN usage_records.${t.store} r ON r.stream_id=s.stream_id AND ${t.newKey('p')}`:`
    FROM page r JOIN usage_records.streams s USING(stream_id)
    LEFT JOIN public.${t.legacy} p ON ${t.match('p')} AND ${t.newKey('p')}`
  const {rows:[check]}=await db.query(`
    WITH page AS MATERIALIZED (${page})
    SELECT count(*)::integer AS n,
      (SELECT ARRAY[${keys.map(k=>k+'::text')}] FROM page ${alias} ORDER BY ${last} LIMIT 1) AS cursor,
      count(*) FILTER(WHERE r.stream_id IS NULL OR p.${t.owner} IS NULL OR ROW(${t.payload('p')})
        IS DISTINCT FROM ROW(${t.payload('r')}))::integer AS bad
    ${comparison}
  `,args)
  if (check.bad) throw Error('usage_record_mismatch')
  const finished=check.n<limit
  const column=job.phase==='copy'?'copied':'verified'
  const phase=finished?(job.phase==='copy'?'verify':'ready'):job.phase
  await db.query(`UPDATE usage_records.progress SET ${column}=${column}+$1,cursor=$2,phase=$3
    WHERE relation=$4`,[check.n,finished?null:check.cursor,phase,t.legacy])
  return {relation:t.legacy,phase,count:check.n}
}

// Additional consumers tied to a physical OID would follow the archive
// across SET SCHEMA. Fail before moving data or invalidating their grants.
async function checkConsumers(db:pg.PoolClient) {
  const {rows:[check]}=await db.query(`
    WITH originals AS (
      SELECT c.oid,c.relname,c.relrowsecurity FROM unnest($1::text[]) n
      JOIN pg_class c ON c.oid=to_regclass('public.'||n)
    )
    SELECT EXISTS(SELECT FROM originals WHERE relrowsecurity)
    OR EXISTS(SELECT FROM originals o JOIN pg_constraint f ON f.confrelid=o.oid
      WHERE NOT (f.conrelid='public.team_external_usage_facts'::regclass
        AND f.conname='team_external_usage_facts_fact_key_fkey'))
    OR EXISTS(SELECT FROM originals o JOIN pg_depend d ON d.refobjid=o.oid
      AND d.refclassid='pg_class'::regclass AND d.classid='pg_rewrite'::regclass)
    OR EXISTS(SELECT FROM originals o JOIN pg_trigger t ON t.tgrelid=o.oid
      WHERE NOT t.tgisinternal AND t.tgname NOT IN (
        'history_'||o.relname||'_insert','history_'||o.relname||'_update','history_'||o.relname||'_delete',
        'usage_token_attribution_capture','usage_token_fact_capture','usage_source_daemon_provenance',
        'usage_scope_change','usage_token_revision','usage_call_revision','usage_skill_revision',
        'usage_guard_call_witness','usage_forget_deleted_call_witnesses','usage_mirror','usage_mirror_truncate'))
    AS unknown`,[retired])
  if (check.unknown) throw Error('usage_record_unmigrated_dependency')
}

// GRANT only the DML previously held on this relation. In particular the
// report maintenance role remains read-only on the underlying evidence.
async function swapRelation(db:pg.PoolClient,t:Shape) {
  await db.query(`
    DROP TRIGGER usage_mirror ON public.${t.legacy};
    DROP TRIGGER usage_mirror_truncate ON public.${t.legacy};
    DROP FUNCTION usage_records.mirror_${t.store}();
    ALTER TABLE public.${t.legacy} SET SCHEMA usage_retired;
    ALTER VIEW usage_records.${t.legacy} SET SCHEMA public;
    DO $swap$ DECLARE r record;
    BEGIN
      FOR r IN SELECT tgname FROM pg_trigger WHERE tgrelid='usage_retired.${t.legacy}'::regclass
        AND NOT tgisinternal
      LOOP
        EXECUTE format('DROP TRIGGER %I ON usage_retired.${t.legacy}',r.tgname);
      END LOOP;
      FOR r IN SELECT a.privilege_type,role.rolname FROM pg_class c
        CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles role ON role.oid=a.grantee
        WHERE c.oid='usage_retired.${t.legacy}'::regclass AND a.grantee<>c.relowner
          AND a.privilege_type IN ('SELECT','INSERT','DELETE','UPDATE')
      LOOP
        EXECUTE format('GRANT %s ON public.${t.legacy} TO %I',r.privilege_type,r.rolname);
      END LOOP;
    END $swap$;
  `)
}

async function requirePublished(db:pg.PoolClient) {
  const midnight="h.day::timestamp AT TIME ZONE 'UTC'"
  const end="(h.day+1)::timestamp AT TIME ZONE 'UTC'"
  const partial=partialDayMark('h.owner_user_id','h.daemon_id',midnight,'cut.at')
  const {rows:[check]}=await db.query(`
    WITH cutoff AS (SELECT date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS at)
    SELECT EXISTS(SELECT FROM public.usage_analytics_state WHERE singleton AND write_enabled) AS writing,
      NOT EXISTS(
        SELECT FROM public.usage_history_owners o CROSS JOIN cutoff cut
        WHERE NOT EXISTS(SELECT FROM public.usage_daily_enrollments e WHERE e.owner_user_id=o.owner_user_id)
        OR NOT EXISTS(SELECT FROM public.usage_hourly_reports r WHERE r.owner_user_id=o.owner_user_id
          AND r.daemon_id='all' AND r.as_of=cut.at)
      ) AS reports,
      NOT EXISTS(
        SELECT FROM public.usage_history_days h CROSS JOIN cutoff cut
        WHERE h.day >= (cut.at AT TIME ZONE 'UTC')::date-364 AND ${midnight}<cut.at
        AND NOT EXISTS (SELECT FROM public.usage_daily_versions v
          WHERE (v.owner_user_id,v.daemon_id,v.day)=(h.owner_user_id,h.daemon_id,h.day)
           AND v.key_version=$1 AND v.mark=CASE WHEN ${end}<=cut.at THEN h.revision ELSE ${partial} END
           AND v.through=least(cut.at,${end}))
      ) AS days
  `,[dailyDigest('key-version')])
  if (!check.writing || !check.reports || !check.days) throw Error('usage_daily_verification_required')
}

export async function switchRecords(db:pg.PoolClient) {
  const {rows:[state]}=await db.query("SELECT count(*)::int AS n FROM usage_records.progress WHERE phase='ready'")
  if (state.n!==layouts.length) throw Error('usage_records_incomplete')
  await requirePublished(db)
  // Drain all earlier DML before changing any relation. This operation uses
  // READ COMMITTED so the post-lock catalog sees the latest committed state.
  await db.query(`LOCK TABLE ${tables},public.usage_dirty_days,public.team_external_usage_facts IN ACCESS EXCLUSIVE MODE`)
  await assertMirrors(db)
  await checkConsumers(db)
  const sources=await db.query(`SELECT 1 FROM usage_records.streams s
    WHERE NOT EXISTS(SELECT FROM public.usage_daily_enrollments e WHERE e.owner_user_id=s.owner_user_id)
    LIMIT 1`)
  if (sources.rowCount) throw Error('usage_daily_enrollment_required')
  const shapes=[]
  for(const layout of layouts) shapes.push(await describe(db,layout))
  await db.query(`
    CREATE TABLE usage_records.accepted(
      owner_user_id int PRIMARY KEY REFERENCES public.usage_history_owners ON DELETE CASCADE,
      cutoff timestamptz NOT NULL, key_version text NOT NULL
    );
    CREATE SCHEMA usage_retired;
    REVOKE ALL ON SCHEMA usage_retired FROM PUBLIC;
    DROP FUNCTION public.usage_project_token_fact(public.token_usage_facts);
    DROP FUNCTION IF EXISTS public.usage_codex_delta_turn_v1(public.token_usage_facts,jsonb,text);
    DROP FUNCTION public.usage_codex_fact_shape_v1(public.token_usage_facts,jsonb);
    ALTER TABLE public.usage_dirty_days SET SCHEMA usage_retired;
    INSERT INTO usage_records.progress(relation,phase) VALUES('usage_dirty_days','ready');
    ALTER TABLE public.team_external_usage_facts
      DROP CONSTRAINT team_external_usage_facts_fact_key_fkey,
      ADD CONSTRAINT team_external_usage_facts_fact_key_fkey FOREIGN KEY(fact_key)
        REFERENCES usage_records.receipts(fact_key) ON DELETE CASCADE NOT VALID;
  `)
  for (const t of shapes) await swapRelation(db,t)
  await db.query('SET LOCAL search_path=public,pg_catalog,pg_temp')
  await db.query(projectTokenSQL(true))
  await db.query(recordFunctions)
  for (const t of shapes) await db.query(recordWriter(t))
  await db.query(`
    ALTER TABLE public.team_external_usage_facts VALIDATE CONSTRAINT team_external_usage_facts_fact_key_fkey;
    -- Preserve history day keys and revisions. A worker left over from an
    -- earlier generation cannot refill the retired JSON cache.
    CREATE FUNCTION usage_records.stop_history_payload() RETURNS trigger LANGUAGE plpgsql AS $stop$
    BEGIN
      IF NEW.built_revision IS NOT NULL OR NEW.hourly_payload IS NOT NULL OR NEW.tokens<>'[]'
        OR NEW.calls<>'[]' OR NEW.skills<>'[]' OR NEW.residual<>'[]' THEN
        RAISE EXCEPTION 'usage_history_writer_retired';
      END IF;
      RETURN NEW;
    END $stop$;
    CREATE TRIGGER usage_history_payload_fence BEFORE INSERT OR UPDATE OF
      built_revision,hourly_payload,tokens,calls,skills,residual ON public.usage_history_days
      FOR EACH ROW EXECUTE FUNCTION usage_records.stop_history_payload();
    DROP INDEX IF EXISTS public.usage_history_dirty_days;
    DROP INDEX IF EXISTS public.usage_history_pending_composition;
    UPDATE usage_records.progress SET phase='retired';
    INSERT INTO usage_records.progress(relation,phase) VALUES('history_payload','retired');
  `)
}

// One enrolled account per snapshot. Compare the new ledger, the frozen
// daily cells and the report the API actually serves before discarding any
// legacy data. Keep only the checked boundary, never raw request identities.
async function acceptNextOwner(db:pg.PoolClient) {
  const key=dailyDigest('key-version')
  const {rows:[next]}=await db.query(`
    SELECT o.owner_user_id,date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS cutoff
    FROM public.usage_history_owners o WHERE NOT EXISTS(
      SELECT FROM usage_records.accepted a WHERE a.owner_user_id=o.owner_user_id AND a.key_version=$1
    ) ORDER BY o.owner_user_id LIMIT 1`,[key])
  if (!next) return false
  const owner=next.owner_user_id
  const window=rangeWindow('all',next.cutoff)
  const live=await resolvePersonalUsageScope(db,owner,'all',window,true)
  const daily={...live}
  await activateDailyRead(db,daily,window)
  const {revision}=await usageRevisions(db,daily,window,true,true)
  const {rows:[report]}=await db.query(`SELECT payload FROM public.usage_hourly_reports
    WHERE owner_user_id=$1 AND daemon_id='all' AND as_of=$2 AND revision=$3 AND authority=$4`,
    [owner,next.cutoff,revision,daily.reportAuthority])
  if (!report) throw Error('usage_report_not_current')
  for (const scope of [daily,live]) {
    const rows=await readTokenRows(db,scope,window,{aggregate:true,history:!!scope.daily})
    const expected=dashboardPayload(rows,next.cutoff)
    if (!isDeepStrictEqual(expected,report.payload)) throw Error('usage_dashboard_mismatch')
  }
  for (const kind of ['calls','skills'] as const) {
    const actual=await readCallRows(db,daily,window,kind,true)
    const expected=await readCallRows(db,live,window,kind,false)
    if (!isDeepStrictEqual(actual,expected)) throw Error('usage_invocations_mismatch')
  }
  await db.query(`INSERT INTO usage_records.accepted VALUES($1,$2,$3)
    ON CONFLICT(owner_user_id) DO UPDATE SET cutoff=excluded.cutoff,key_version=excluded.key_version`,
    [owner,next.cutoff,key])
  return true
}

export async function cleanRecords(db:pg.PoolClient,limit:number) {
  if (!Number.isInteger(limit)||limit<1||limit>128) throw Error('invalid_record_page')
  const state=await db.query(`SELECT count(*)::int AS n,bool_and(phase='done') AS finished
    FROM usage_records.progress WHERE phase IN ('retired','done')`)
  if (state.rows[0].n!==retired.length+1) throw Error('usage_switch_required')
  if (state.rows[0].finished) return {phase:'done',count:0}
  if (await acceptNextOwner(db)) return {relation:'reports',phase:'accepting',count:0}
  const {rows:[job]}=await db.query(`
    SELECT relation,removed FROM usage_records.progress WHERE phase='retired' ORDER BY relation LIMIT 1 FOR UPDATE`)
  if (job && job.removed==='0') {
    await assertUsageCallWriterSchema(db)
    await requirePublished(db)
  }
  if (!job) return {phase:'done',count:0}
  if (job.relation==='history_payload') {
    const cleared=await db.query(`UPDATE public.usage_history_days SET
        built_revision=NULL,token_composition_revision=NULL,hourly_mark=NULL,hourly_through=NULL,
        hourly_payload=NULL,tokens='[]',calls='[]',skills='[]',residual='[]'
      WHERE ctid IN (SELECT ctid FROM public.usage_history_days WHERE ${historyPayload}
        LIMIT $1 FOR UPDATE)`,[limit])
    const phase=cleared.rowCount===0?'done':'retired'
    await db.query('UPDATE usage_records.progress SET removed=removed+$1,phase=$2 WHERE relation=$3',
      [cleared.rowCount,phase,job.relation])
    return {relation:job.relation,phase,count:cleared.rowCount}
  }
  if (!retired.includes(job.relation)) throw Error('unknown_usage_relation')
  const result=await db.query(`DELETE FROM usage_retired.${job.relation}
    WHERE ctid IN (SELECT ctid FROM usage_retired.${job.relation} LIMIT $1 FOR UPDATE)`,[limit])
  const phase=result.rowCount===0?'done':'retired'
  if (phase==='done') await db.query(`DROP TABLE usage_retired.${job.relation}`)
  await db.query('UPDATE usage_records.progress SET removed=removed+$1,phase=$2 WHERE relation=$3',
    [result.rowCount,phase,job.relation])
  return {relation:job.relation,phase,count:result.rowCount}
}

export async function guardedRecordStep(db:pg.PoolClient,action:string,limit:number) {
  if (action==='clean') await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
  await db.query("SELECT pg_advisory_xact_lock(hashtext('pocketctl-schema-init-v1'))")
  if (!await claimHealthyMaintenance(db)) return {phase:'paused'}
  if (action==='prepare') return prepareRecords(db)
  if (action==='copy') return copyRecords(db,limit)
  if (action==='switch') return switchRecords(db)
  if (action==='clean') return cleanRecords(db,limit)
  throw Error('invalid_record_action')
}

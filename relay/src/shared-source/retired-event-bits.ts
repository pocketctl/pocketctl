import type pg from 'pg'
import {retirementBatchSQL} from './retirement-batch.js'

type DB = Pick<pg.Pool, 'query'>
const definer = 'pocketctl_retirement_definer'
const worker = 'pocketctl_retirement_worker'
const tables = [
  'native_relay_retired_bits', 'native_relay_retired_directory', 'native_retirement_shards',
  'native_retirement_dirty', 'native_retirement_state',
]
const functions = [
  'native_retirement_id(text)', 'native_retirement_segment(bigint)', 'native_relay_bit_retired(text)',
  'guard_native_retirement_storage()', 'guard_native_retirement_write()', 'guard_native_retirement_delete()',
  'native_retirement_batch(integer,boolean)', 'native_retirement_ready()', 'native_retirement_enable(uuid,boolean)',
  'capture_native_event_publication()', 'retire_native_user_input()', 'guard_native_input_fact()',
]
const signatures = functions.map(name => 'public.' + name)
const protectedTriggers = [
  ['events','native_input_event_bits','capture_native_event_publication',29],
  ['native_source_publications','native_input_immutable','guard_native_input_fact',27],
  ['native_source_publications','native_input_no_truncate','guard_native_input_fact',34],
  ['native_source_publications','native_retirement_before','guard_native_retirement_write',7],
  ['native_source_publications','native_retirement_after','guard_native_retirement_write',21],
  ['native_source_publications','native_retirement_delete','guard_native_retirement_delete',11],
  ...tables.slice(0, 3).flatMap(table => [
    [table,'native_retirement_monotone','guard_native_retirement_storage',31],
    [table,'native_retirement_no_truncate','guard_native_retirement_storage',34],
  ]),
].map(([table, trigger, fn, type]) =>
  `('public.${table}','${trigger}','public.${fn}()',${type})`).join(',')

// Fingerprint the actual installed functions, including the original trigger
// bodies. OIDs and ACLs are checked separately so a dump/restore can be audited.
const fingerprint = `(SELECT jsonb_object_agg(e.signature,encode(sha256(convert_to(
  jsonb_build_array(p.prosrc,p.proconfig,p.prosecdef,p.provolatile,p.prorettype::regtype::text,l.lanname)::text,'UTF8')),'hex'))
 FROM unnest(ARRAY[${signatures.map(s => `'${s}'`).join(',')}]) e(signature)
 JOIN pg_proc p ON p.oid=to_regprocedure(e.signature) JOIN pg_language l ON l.oid=p.prolang)`

const safeRoles = `EXISTS(SELECT 1 FROM pg_roles d,pg_roles w
 WHERE d.rolname='${definer}' AND w.rolname='${worker}'
 AND NOT (d.rolcanlogin OR d.rolsuper OR d.rolbypassrls OR d.rolcreatedb OR d.rolcreaterole OR d.rolreplication
       OR w.rolsuper OR w.rolbypassrls OR w.rolcreatedb OR w.rolcreaterole OR w.rolreplication)
 AND NOT pg_has_role(w.oid,d.oid,'MEMBER')
 AND NOT pg_has_role(w.oid,(SELECT relowner FROM pg_class WHERE oid='public.native_input_start_contract'::regclass),'MEMBER')
 AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=d.oid))`

export async function assertRetiredEventBits(db: DB, format: string): Promise<void> {
  if (format === '0') {
    const partial = await db.query(`SELECT to_regprocedure('public.native_retirement_ready()') IS NOT NULL
      OR EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY($1::text[])) AS present`, [tables])
    if (partial.rows[0]?.present) throw Error('native_retirement_history_missing')
    return
  }
  if (format !== '1') throw Error('unsupported_native_retirement_format')
  if (!(await db.query('SELECT public.native_retirement_ready() AS ready')).rows[0]?.ready)
    throw Error('native_retirement_history_missing')
}

const storageSQL = `
 CREATE TABLE public.native_retirement_state(
   singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
   generation uuid NOT NULL DEFAULT gen_random_uuid(), phase text NOT NULL DEFAULT 'dual_read' CHECK(phase IN('dual_read','enabled','paused')),
   installed_at timestamptz NOT NULL DEFAULT clock_timestamp(), fingerprints jsonb NOT NULL DEFAULT '{}',
   memory_fingerprints jsonb, fence_at timestamptz, fence_memory jsonb,
   last_dirty bigint NOT NULL DEFAULT -1, history_cursor text NOT NULL DEFAULT '', history_done boolean NOT NULL DEFAULT false,
   audit_segment bigint NOT NULL DEFAULT -1, deleting_xid bigint, deleting_segment bigint,
   CHECK((deleting_xid IS NULL)=(deleting_segment IS NULL)));
 INSERT INTO public.native_retirement_state(singleton) VALUES(true);
 CREATE TABLE public.native_relay_retired_bits(
   segment_id bigint PRIMARY KEY CHECK(segment_id BETWEEN 0 AND 1125899906842623),
   bits bytea NOT NULL CHECK(octet_length(bits)=1024),
   revision bigint NOT NULL CHECK(revision>0),
   set_count integer NOT NULL CHECK(set_count BETWEEN 1 AND 8192),
   updated_at timestamptz NOT NULL DEFAULT transaction_timestamp());
 CREATE TABLE public.native_relay_retired_directory(
   segment_id bigint PRIMARY KEY CHECK(segment_id BETWEEN 0 AND 1125899906842623),
   revision bigint NOT NULL CHECK(revision>0), digest bytea NOT NULL CHECK(octet_length(digest)=32));
 CREATE TABLE public.native_retirement_shards(
   shard integer PRIMARY KEY CHECK(shard BETWEEN 0 AND 255), revision bigint NOT NULL DEFAULT 1 CHECK(revision>0));
 INSERT INTO public.native_retirement_shards(shard) SELECT generate_series(0,255);
 CREATE TABLE public.native_retirement_dirty(
   segment_id bigint PRIMARY KEY CHECK(segment_id BETWEEN 0 AND 1125899906842623),
   revision bigint NOT NULL CHECK(revision>0), sweep_revision bigint NOT NULL DEFAULT 1, scan_offset integer NOT NULL DEFAULT 0 CHECK(scan_offset BETWEEN 0 AND 8191));
 REVOKE ALL ON ${tables.map(t=>'public.'+t).join(',')} FROM PUBLIC,${worker},${definer};
 GRANT SELECT ON ${tables.map(t=>'public.'+t).join(',')},public.native_source_publications TO ${definer};
 GRANT UPDATE(source_key),DELETE ON public.native_source_publications TO ${definer};
 GRANT UPDATE(revision) ON public.native_retirement_shards TO ${definer};
 GRANT INSERT,UPDATE ON public.native_relay_retired_bits,public.native_relay_retired_directory TO ${definer};
 GRANT UPDATE(scan_offset,sweep_revision),DELETE ON public.native_retirement_dirty TO ${definer};
 GRANT UPDATE(last_dirty,history_cursor,history_done,audit_segment,deleting_xid,deleting_segment) ON public.native_retirement_state TO ${definer};

 CREATE FUNCTION public.native_retirement_id(k text) RETURNS bigint
 LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
  SELECT CASE WHEN k COLLATE "C" ~ '^[1-9][0-9]{0,18}$' AND
     (length(k)<19 OR k COLLATE "C"<='9223372036854775807') THEN k::bigint END
 $$;
 CREATE FUNCTION public.native_retirement_segment(s bigint) RETURNS bytea
 LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog SET row_security=off AS $$
 DECLARE b record;
 BEGIN
   SELECT r.bits,r.revision,r.set_count,d.revision AS promised,d.digest INTO b
     FROM (SELECT s AS segment_id) t LEFT JOIN public.native_relay_retired_bits r USING(segment_id)
     LEFT JOIN public.native_relay_retired_directory d USING(segment_id);
   IF b.revision IS NULL AND b.promised IS NULL THEN RETURN NULL; END IF;
   IF b.revision IS DISTINCT FROM b.promised OR octet_length(b.bits) IS DISTINCT FROM 1024
     OR b.digest IS DISTINCT FROM sha256(int8send(s)||int8send(b.revision)||int4send(b.set_count)||b.bits) THEN
     RAISE EXCEPTION 'native_retirement_segment_corrupt';
   END IF;
   RETURN b.bits;
 END $$;
 CREATE FUNCTION public.native_relay_bit_retired(k text) RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE i bigint:=public.native_retirement_id(k);
 BEGIN
   IF i IS NULL THEN RETURN false; END IF;
   RETURN COALESCE(get_bit(public.native_retirement_segment(i/8192),(i%8192)::integer)=1,false);
 END $$;

 CREATE FUNCTION public.guard_native_retirement_storage() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
   IF TG_OP IN ('DELETE','TRUNCATE') OR current_user<>'${definer}' THEN RAISE EXCEPTION 'native_retirement_storage_immutable'; END IF;
   IF TG_OP='UPDATE' THEN
     IF NEW.revision<>OLD.revision+1 THEN RAISE EXCEPTION 'native_retirement_revision_invalid'; END IF;
     IF TG_TABLE_NAME='native_retirement_shards' THEN
       IF NEW.shard<>OLD.shard THEN RAISE EXCEPTION 'native_retirement_shard_invalid'; END IF;
     ELSIF NEW.segment_id<>OLD.segment_id THEN RAISE EXCEPTION 'native_retirement_segment_invalid';
     ELSIF TG_TABLE_NAME='native_relay_retired_bits' THEN
       IF NEW.set_count<=OLD.set_count OR EXISTS(SELECT FROM generate_series(0,1023) n
         WHERE get_byte(OLD.bits,n) & get_byte(NEW.bits,n) <> get_byte(OLD.bits,n)) THEN
         RAISE EXCEPTION 'native_retirement_bits_not_monotone';
       END IF;
     END IF;
   ELSIF NEW.revision<>1 THEN RAISE EXCEPTION 'native_retirement_revision_invalid';
   END IF;
   RETURN NEW;
 END $$;
 ${tables.slice(0,3).map(t => `
 CREATE TRIGGER native_retirement_monotone BEFORE INSERT OR UPDATE OR DELETE ON public.${t}
  FOR EACH ROW EXECUTE FUNCTION public.guard_native_retirement_storage();
 CREATE TRIGGER native_retirement_no_truncate BEFORE TRUNCATE ON public.${t}
  FOR EACH STATEMENT EXECUTE FUNCTION public.guard_native_retirement_storage();`).join('')}

 CREATE FUNCTION public.guard_native_retirement_write() RETURNS trigger
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE i bigint;
 BEGIN
   IF NEW.source_kind<>'relay_event' THEN RETURN NEW; END IF;
   i:=public.native_retirement_id(NEW.source_key);
   IF i IS NULL THEN
     IF NEW.retired THEN RAISE WARNING 'native_retirement_noncanonical_key'; END IF;
     RETURN NEW;
   END IF;
   IF TG_WHEN='BEFORE' THEN
     IF public.native_relay_bit_retired(NEW.source_key) THEN RETURN NULL; END IF;
     RETURN NEW;
   END IF;
   IF TG_OP='INSERT' THEN
     -- The UNIQUE index may have waited for DELETE after the BEFORE snapshot.
     -- A distinct volatile SPI command is essential at READ COMMITTED. A row
     -- lock additionally fences old transaction snapshots without a hot UPDATE.
     IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
       PERFORM 1 FROM public.native_retirement_shards WHERE shard=(i/8192)%256 FOR SHARE;
       IF NOT FOUND THEN RAISE EXCEPTION 'native_retirement_shard_missing' USING ERRCODE='40001'; END IF;
     END IF;
     IF public.native_relay_bit_retired(NEW.source_key) THEN
       RAISE EXCEPTION 'native_retirement_retry' USING ERRCODE='40001';
     END IF;
   END IF;
   IF NEW.retired THEN
     INSERT INTO public.native_retirement_dirty(segment_id,revision) VALUES(i/8192,1)
       ON CONFLICT(segment_id) DO UPDATE SET revision=native_retirement_dirty.revision+1;
   END IF;
   RETURN NEW;
 END $$;
 CREATE FUNCTION public.guard_native_retirement_delete() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
   IF current_user<>'${definer}' THEN RAISE EXCEPTION 'native_input_fact_immutable'; END IF;
   RETURN OLD;
 END $$;
 CREATE TRIGGER native_retirement_before BEFORE INSERT ON public.native_source_publications
   FOR EACH ROW EXECUTE FUNCTION public.guard_native_retirement_write();
 CREATE TRIGGER native_retirement_after AFTER INSERT OR UPDATE ON public.native_source_publications
   FOR EACH ROW EXECUTE FUNCTION public.guard_native_retirement_write();
 CREATE TRIGGER native_retirement_delete BEFORE DELETE ON public.native_source_publications
   FOR EACH ROW EXECUTE FUNCTION public.guard_native_retirement_delete();
 ALTER TRIGGER native_input_event ON public.events RENAME TO native_input_event_bits;
 ALTER TABLE public.native_input_start_contract ADD COLUMN retirement_format integer NOT NULL DEFAULT 0;
 UPDATE public.native_input_start_contract SET retirement_format=1 WHERE singleton;
`

const memoryFingerprint = `(SELECT CASE WHEN count(*)=3 THEN jsonb_object_agg(p.proname,
  encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')) END
 FROM pg_proc p WHERE p.oid IN (
   to_regprocedure('shared.memory_input_start_admission(uuid,text,text,text,text)'),
   to_regprocedure('shared.memory_relay_input_admitted(jsonb,bigint,boolean)'),
   to_regprocedure('shared.memory_input_start_ready()'))
  AND p.prosecdef AND p.provolatile='s' AND p.proconfig=ARRAY['search_path=pg_catalog, shared']
  AND p.proowner=(SELECT relowner FROM pg_class WHERE oid=to_regclass('shared.memory_source_contract'))
  AND has_function_privilege(p.proowner,'public.native_relay_bit_retired(text)','EXECUTE')
  AND (p.proname<>'memory_input_start_admission' OR position('public.native_relay_bit_retired(p_key)' IN p.prosrc)>0)
  AND (p.proname<>'memory_input_start_ready' OR position('public.native_retirement_ready()' IN p.prosrc)>0))`

const controlSQL = `
 CREATE FUNCTION public.native_retirement_ready() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE promised jsonb; current_phase text;
 BEGIN
   SELECT memory_fingerprints,phase INTO promised,current_phase FROM public.native_retirement_state WHERE singleton;
   IF NOT FOUND OR (current_phase<>'dual_read' AND (promised IS NULL OR promised IS DISTINCT FROM ${memoryFingerprint})) THEN RETURN false; END IF;
   RETURN ${safeRoles}
    AND EXISTS(SELECT FROM public.native_input_start_contract WHERE singleton AND retirement_format=1)
    AND EXISTS(SELECT FROM public.native_retirement_state WHERE fingerprints=${fingerprint} AND singleton)
    AND (SELECT count(*)=256 FROM public.native_retirement_shards)
    AND NOT EXISTS(SELECT FROM (VALUES ${protectedTriggers}) e(rel,tg,fn,typ) WHERE NOT EXISTS(
      SELECT FROM pg_trigger t WHERE t.tgrelid=to_regclass(e.rel) AND t.tgname=e.tg
       AND t.tgfoid=to_regprocedure(e.fn) AND t.tgtype=e.typ AND t.tgenabled IN ('O','A') AND t.tgqual IS NULL))
    AND NOT EXISTS(SELECT FROM unnest(ARRAY[${signatures.map(s=>`'${s}'`).join(',')}]) name WHERE NOT EXISTS(
      SELECT FROM pg_proc p WHERE p.oid=to_regprocedure(name)
       AND p.proowner=CASE WHEN p.proname='native_retirement_batch' THEN '${definer}'::regrole::oid
                     ELSE (SELECT relowner FROM pg_class WHERE oid='public.native_input_start_contract'::regclass) END
       AND NOT EXISTS(SELECT FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
         WHERE a.grantee=0
           OR (p.proname IN ('native_retirement_enable','guard_native_retirement_storage',
                 'guard_native_retirement_write','guard_native_retirement_delete') AND a.grantee<>p.proowner)
           OR (p.proname IN ('native_retirement_id','native_retirement_segment')
               AND a.grantee NOT IN (p.proowner,'${definer}'::regrole::oid))
           OR (p.proname='native_relay_bit_retired' AND a.grantee NOT IN(p.proowner,'${definer}'::regrole::oid)
               AND a.grantee IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid=to_regclass('shared.memory_source_contract')))
           OR (p.proname='native_retirement_batch' AND a.grantee NOT IN(p.proowner,'${worker}'::regrole::oid)))))
    AND NOT EXISTS(SELECT FROM unnest(ARRAY[${tables.map(t=>`'public.${t}'`).join(',')}]) name WHERE NOT EXISTS(
      SELECT FROM pg_class c JOIN pg_index x ON x.indrelid=c.oid AND x.indisprimary AND x.indisvalid AND x.indisready
       WHERE c.oid=to_regclass(name) AND c.relkind='r' AND c.relpersistence='p' AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
        AND c.relowner=(SELECT relowner FROM pg_class WHERE oid='public.native_input_start_contract'::regclass)
        AND NOT EXISTS(SELECT FROM aclexplode(c.relacl) a WHERE a.grantee NOT IN(c.relowner,'${definer}'::regrole::oid))
        AND NOT EXISTS(SELECT FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a
          WHERE att.attrelid=c.oid AND a.grantee NOT IN(c.relowner,'${definer}'::regrole::oid))));
 END $$;

 -- Revoking the environment flag never reverts the format. Activation is a
 -- separate operator attestation of a drained fleet and a verified generation.
 CREATE FUNCTION public.native_retirement_enable(expected uuid, enable boolean) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE st public.native_retirement_state; mem jsonb;
 BEGIN
   SELECT * INTO STRICT st FROM public.native_retirement_state WHERE singleton FOR UPDATE;
   IF current_user<>(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.native_input_start_contract'::regclass)
     OR NOT pg_has_role(session_user,current_user,'MEMBER') THEN RAISE EXCEPTION 'native_retirement_operator_required'; END IF;
   IF expected IS DISTINCT FROM st.generation THEN RAISE EXCEPTION 'native_retirement_generation_mismatch'; END IF;
   IF enable THEN
     IF public.native_retirement_ready() IS NOT TRUE OR to_regclass('shared.memory_source_contract') IS NULL THEN
       RAISE EXCEPTION 'native_retirement_contract_required';
     END IF;
     mem:=${memoryFingerprint};
     IF mem IS NULL OR NOT EXISTS(SELECT FROM shared.memory_source_contract c
       WHERE singleton AND input_start_version=1 AND to_jsonb(c)->>'retirement_format'='1')
       OR shared.memory_input_start_ready() IS NOT TRUE THEN RAISE EXCEPTION 'native_retirement_memory_required'; END IF;
     IF st.fence_at IS NULL OR st.fence_memory IS DISTINCT FROM mem
       OR transaction_timestamp()<=st.fence_at THEN RAISE EXCEPTION 'native_retirement_fence_required'; END IF;
     IF NOT pg_has_role(current_user,'pg_read_all_stats','USAGE') THEN
       RAISE EXCEPTION 'native_retirement_visibility_required';
     END IF;
     PERFORM pg_stat_clear_snapshot();
     IF EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND xact_start<=st.fence_at)
        OR EXISTS(SELECT FROM pg_prepared_xacts WHERE database=current_database())
       THEN RAISE EXCEPTION 'native_retirement_drain_required'; END IF;
     UPDATE public.native_retirement_state SET memory_fingerprints=mem,phase='enabled' WHERE singleton;
   ELSE
     -- Pause is always available. Only a matching post-upgrade fingerprint
     -- can establish the fence required for a subsequent enabling transaction.
     UPDATE public.native_retirement_state SET phase=CASE WHEN phase='enabled' THEN 'paused' ELSE phase END,
       fence_at=clock_timestamp(),fence_memory=${memoryFingerprint} WHERE singleton;
   END IF;
 END $$;
`

/** Explicit migration only. No index build or historical data scan. */
export async function installRetiredEventBits(pool: pg.Pool): Promise<void> {
  const c = await pool.connect()
  try {
    await c.query("BEGIN; SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='10s'; SET LOCAL search_path=pg_catalog,public")
    await c.query("SELECT pg_advisory_xact_lock(hashtext('pocketctl-schema-init-v1')),pg_advisory_xact_lock(hashtextextended('shared-source-contract-v1',0))")
    const r = (await c.query(`SELECT COALESCE(to_jsonb(n)->>'retirement_format','0') AS format,
      current_user::regrole=(SELECT relowner FROM pg_class WHERE oid='public.native_input_start_contract'::regclass)
      AND NOT (SELECT rolsuper OR rolcreaterole OR rolbypassrls FROM pg_roles WHERE rolname=current_user)
      AND ${safeRoles} AS authorized FROM public.native_input_start_contract n WHERE singleton AND version=1`)).rows[0]
    if (!r?.authorized) throw Error('native_retirement_migration_role_required')
    await assertRetiredEventBits(c,r.format)
    if (r.format === '0') {
      if (!(await c.query(`SELECT position('native_relay_bit_retired' IN prosrc)>0 AS upgraded FROM pg_proc
        WHERE oid='public.guard_native_input_fact()'::regprocedure`)).rows[0]?.upgraded)
        throw Error('native_retirement_input_start_upgrade_required')
      await c.query(storageSQL)
      await c.query(controlSQL)
      await c.query(retirementBatchSQL)
      await c.query(`
        REVOKE ALL ON FUNCTION ${signatures.join(',')} FROM PUBLIC;
        GRANT USAGE,CREATE ON SCHEMA public TO ${definer};
        GRANT USAGE ON SCHEMA public TO ${worker};
        GRANT EXECUTE ON FUNCTION public.native_retirement_id(text),public.native_retirement_segment(bigint),
          public.native_relay_bit_retired(text),public.native_retirement_ready() TO ${definer};
        ALTER FUNCTION public.native_retirement_batch(integer,boolean) OWNER TO ${definer};
        REVOKE CREATE ON SCHEMA public FROM ${definer};
        GRANT EXECUTE ON FUNCTION public.native_retirement_batch(integer,boolean) TO ${worker};
        UPDATE public.native_retirement_state SET fingerprints=${fingerprint} WHERE singleton`)
      await assertRetiredEventBits(c,'1')
    }
    await c.query('COMMIT')
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally {
    c.release()
  }
}

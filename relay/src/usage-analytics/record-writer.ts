import type {Shape} from './record-layout.js'
import {prepareCallWitness, tokenConflict} from './schema.js'
import {callConflict} from './call-projector.js'
import {consolidateCallConflict} from './machine-consolidation.js'

// Reuse the deferred history queues. Only one revision per affected day and
// hour escapes the transaction, even for a multi-row correction or merge.
export const recordFunctions=`
 CREATE FUNCTION usage_records.touch(account int, host text, stamp timestamptz, legacy_date boolean)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $touch$
 DECLARE d date := (stamp AT TIME ZONE 'UTC')::date;
   today date := (statement_timestamp() AT TIME ZONE 'UTC')::date;
   h timestamptz := date_trunc('hour',stamp AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 BEGIN
   IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=account) THEN RETURN; END IF;
   IF NOT legacy_date THEN
     INSERT INTO usage_history_private.pending_hours(xid,owner_user_id,daemon_id,from_at,to_exclusive)
       VALUES(txid_current(),account,host,h,h+interval '1 hour') ON CONFLICT DO NOTHING;
     INSERT INTO public.usage_owner_revisions VALUES(account,1)
       ON CONFLICT(owner_user_id) DO UPDATE SET revision=usage_owner_revisions.revision+1;
   END IF;
   IF d BETWEEN today-365 AND today+1 AND EXISTS(
     SELECT 1 FROM public.usage_history_owners WHERE owner_user_id=account
   ) THEN
     INSERT INTO usage_history_private.invalidations AS q(transaction_id,owner_user_id,daemon_id,day,legacy)
       VALUES(txid_current(),account,host,d,legacy_date)
       ON CONFLICT(transaction_id,owner_user_id,daemon_id,day) DO UPDATE
       SET legacy=true WHERE EXCLUDED.legacy AND NOT q.legacy;
   END IF;
 END $touch$;

 CREATE FUNCTION usage_records.touch_coverage(account int,host text,session_key text,logical_key text)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $coverage$
 DECLARE d date;
 BEGIN
   FOR d IN SELECT DISTINCT f.usage_date FROM public.usage_source_metadata m
     JOIN public.token_usage_facts f USING(fact_key)
     WHERE m.source_session=session_key AND m.logical_usage_id=logical_key
       AND f.user_id=account AND f.daemon_id=host
   LOOP
     PERFORM usage_records.touch(account,host,d::timestamp AT TIME ZONE 'UTC',true);
   END LOOP;
 END $coverage$;

 CREATE FUNCTION usage_records.prepare_edge(NEW public.usage_call_event_metadata,
     OLD public.usage_call_event_metadata, TG_OP text)
 RETURNS public.usage_call_event_metadata LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $edge$
 BEGIN
 ${prepareCallWitness}
 END $edge$;
`

function invalidate(t:Shape, row:'OLD'|'NEW') {
  if (t.store==='edges') return ''
  if (t.store==='receipts') return `
    PERFORM usage_records.touch(${row}.user_id,${row}.daemon_id,${row}.usage_date::timestamp AT TIME ZONE 'UTC',true);`
  if (t.store==='evidence') return `
    PERFORM usage_records.touch(user_id,daemon_id,usage_date::timestamp AT TIME ZONE 'UTC',true)
      FROM public.token_usage_facts WHERE fact_key=${row}.fact_key;`
  const coverage=t.store==='tokens'?`
    PERFORM usage_records.touch_coverage(${row}.owner_user_id,${row}.daemon_id,${row}.source_session,${row}.logical_usage_id);`:''
  return `PERFORM usage_records.touch(${row}.owner_user_id,${row}.daemon_id,${row}.occurred_at,false);${coverage}`
}

function prepare(t:Shape) {
  if (t.store==='receipts') return ''
  const edge=t.store==='edges'?`
    IF TG_OP='INSERT' OR (NEW.owner_user_id,NEW.daemon_id,NEW.runtime,NEW.source_session,NEW.invocation_id,
      NEW.event_identity,NEW.previous_identity) IS DISTINCT FROM
      (OLD.owner_user_id,OLD.daemon_id,OLD.runtime,OLD.source_session,OLD.invocation_id,OLD.event_identity,OLD.previous_identity) THEN
      NEW:=usage_records.prepare_edge(NEW,OLD,TG_OP);
    END IF;`:''
  const provenance=t.store==='tokens'?`
      IF NOT moving THEN
        SELECT original_daemon_id,original_daemon_basis INTO NEW.original_daemon_id,NEW.original_daemon_basis
        FROM public.usage_source_metadata WHERE fact_key=NEW.source_fact_key;
      END IF;`:''
  return `${edge}
    IF TG_OP='INSERT' THEN
      ${provenance}
      NEW.original_daemon_id:=COALESCE(NEW.original_daemon_id,NEW.daemon_id);
      NEW.original_daemon_basis:=COALESCE(NEW.original_daemon_basis,'capture');
    ELSIF (NEW.original_daemon_id,NEW.original_daemon_basis) IS DISTINCT FROM
      (OLD.original_daemon_id,OLD.original_daemon_basis) THEN
      RAISE EXCEPTION 'immutable usage source daemon';
    END IF;`
}

function afterWrite(t:Shape) {
  if (t.store!=='receipts') return ''
  return `
    IF TG_OP='INSERT' THEN
      PERFORM public.usage_project_token_fact(NEW::public.token_usage_facts);
    ELSIF NEW.session_attribution_revoked AND NOT OLD.session_attribution_revoked
      AND NOT public.session_usage_revoked(NEW.user_id,NEW.session_id) THEN
      UPDATE public.usage_token_projection SET attribution_revoked=true
        WHERE owner_user_id=NEW.user_id AND NOT attribution_revoked AND source_session IN
          (NEW.session_id, (SELECT a->>'originSessionId' FROM
            (SELECT public.native_session_authority(NEW.session_id,NEW.user_id,NEW.daemon_id) a) origin
            WHERE a->>'state'='current'));
    END IF;`
}

const forgetEdge=`
    INSERT INTO public.usage_call_graph_epochs(owner_user_id,daemon_id,runtime,source_session,invocation_id)
      VALUES(OLD.owner_user_id,OLD.daemon_id,OLD.runtime,OLD.source_session,OLD.invocation_id)
      ON CONFLICT(owner_user_id,daemon_id,runtime,source_session,invocation_id) DO UPDATE SET epoch=excluded.epoch;
    DELETE FROM public.usage_call_graph_epochs g
      WHERE (g.owner_user_id,g.daemon_id,g.runtime,g.source_session,g.invocation_id)=
        (OLD.owner_user_id,OLD.daemon_id,OLD.runtime,OLD.source_session,OLD.invocation_id)
      AND NOT EXISTS(SELECT FROM public.usage_call_event_metadata m WHERE
        (m.owner_user_id,m.daemon_id,m.runtime,m.source_session,m.invocation_id)=
        (g.owner_user_id,g.daemon_id,g.runtime,g.source_session,g.invocation_id));`

// The normal call projector submits a new delta. A daemon consolidation
// supplies complete state, including immutable provenance. Keep their
// conflict rules identical to the corresponding pre-cutover statements.
function insertRecord(t:Shape) {
  const {legacy,store,fields,storageKey}=t
  const insert=`INSERT INTO usage_records.${store} AS ${legacy}(stream_id,${fields})
    VALUES(destination,${t.payload('NEW')})`
  if (store!=='tokens' && store!=='calls') return insert+' ON CONFLICT DO NOTHING;'
  const prefix=`${insert} ON CONFLICT(${storageKey})`
  const delta=store==='tokens'?tokenConflict:callConflict
  const merge=store==='tokens'?'DO NOTHING':consolidateCallConflict
  // An upsert can move an existing contribution across UTC days. Lock its
  // previous version first, including the first-write race on a missing key.
  return `
    PERFORM pg_advisory_xact_lock(hashtextextended(
      jsonb_build_array('usage-record',destination,${storageKey.split(',').slice(1).map(key=>'NEW.'+key)})::text,0));
    SELECT r.occurred_at INTO prior_time FROM usage_records.${store} r
      WHERE r.stream_id=destination AND ${t.newKey('NEW')} FOR UPDATE;
    IF moving THEN
      ${prefix} ${merge} RETURNING occurred_at INTO NEW.occurred_at;
    ELSE
      ${prefix} ${delta} RETURNING occurred_at INTO NEW.occurred_at;
    END IF;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF prior_time IS NOT NULL AND prior_time<>NEW.occurred_at THEN
      PERFORM usage_records.touch(NEW.owner_user_id,NEW.daemon_id,prior_time,false);
    END IF;`
}

export function recordWriter(t:Shape) {
  const {legacy,store,fields}=t
  const where=`r.stream_id=s.stream_id AND ${t.match('OLD')} AND ${t.newKey('OLD')}
    AND ROW(${t.payload('r')}) IS NOT DISTINCT FROM ROW(${t.payload('OLD')})`
  return `
    CREATE FUNCTION usage_records.write_${store}() RETURNS trigger LANGUAGE plpgsql
    SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $write$
    DECLARE destination bigint; prior_time timestamptz; moving boolean:=false;
    BEGIN
      IF TG_RELID<>'public.${legacy}'::regclass THEN RAISE EXCEPTION 'wrong_record_target'; END IF;
      IF TG_OP='DELETE' THEN
        DELETE FROM usage_records.${store} r USING usage_records.streams s WHERE ${where};
        IF NOT FOUND THEN RAISE serialization_failure; END IF;
        ${invalidate(t,'OLD')}
        ${store==='edges'?forgetEdge:''}
        RETURN OLD;
      END IF;
      ${store==='calls'||store==='tokens'?'moving:=NEW.original_daemon_id IS NOT NULL;':''}
      ${prepare(t)}
      destination:=usage_records.stream_id(${t.stream('NEW')});
      IF TG_OP='INSERT' THEN
        ${insertRecord(t)}
        IF NOT FOUND THEN RETURN NULL; END IF;
      ELSE
        IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
        UPDATE usage_records.${store} r SET (stream_id,${fields})=(destination,${t.payload('NEW')})
          FROM usage_records.streams s WHERE ${where};
        IF NOT FOUND THEN RAISE serialization_failure; END IF;
        ${invalidate(t,'OLD')}
      END IF;
      ${invalidate(t,'NEW')}
      ${afterWrite(t)}
      RETURN NEW;
    END $write$;
    REVOKE ALL ON FUNCTION usage_records.write_${store}() FROM PUBLIC;
    CREATE TRIGGER usage_record_write INSTEAD OF INSERT OR UPDATE OR DELETE ON public.${legacy}
      FOR EACH ROW EXECUTE FUNCTION usage_records.write_${store}();
  `
}

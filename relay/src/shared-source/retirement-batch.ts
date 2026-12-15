// Only the NOLOGIN definer can modify the bitmap. A page is examined before
// parsing any source keys. Prefer a complete PK point probe over a cast on a
// multi-million-row text index, including when the dirty segment is sparse.
export const retirementBatchSQL = `
 CREATE FUNCTION public.native_retirement_batch(n integer, writing boolean) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
 DECLARE
   st public.native_retirement_state;
   dirty public.native_retirement_dirty;
   item record;
   s bigint; i bigint; off integer; audit bigint; stop_at integer;
   page_end text; candidate text; pending boolean:=false;
   keys text[]:='{}'; actual text[]; locked text[];
   data bytea; old_rev bigint; old_count integer; added integer:=0;
   scanned integer:=0; invalid integer:=0; removed integer:=0; done boolean:=false;
 BEGIN
   IF n IS NULL OR n NOT BETWEEN 1 AND 128 OR writing IS NULL THEN RAISE EXCEPTION 'native_retirement_invalid_batch'; END IF;
   IF writing THEN
     IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
       RAISE EXCEPTION 'native_retirement_requires_read_committed';
     END IF;
     SELECT * INTO STRICT st FROM public.native_retirement_state WHERE singleton FOR UPDATE;
     IF st.phase<>'enabled' THEN RAISE EXCEPTION 'native_retirement_not_enabled'; END IF;
   ELSE
     IF current_setting('transaction_read_only')<>'on' THEN RAISE EXCEPTION 'native_retirement_read_only_required'; END IF;
     SELECT * INTO STRICT st FROM public.native_retirement_state WHERE singleton;
   END IF;
   IF public.native_retirement_ready() IS NOT TRUE THEN RAISE EXCEPTION 'native_retirement_contract_required'; END IF;
   -- Incremental directory audit, including a missing directory or missing
   -- payload. Neither readiness nor status iterates historical segments.
   SELECT min(segment_id) INTO audit FROM (
     (SELECT segment_id FROM public.native_relay_retired_directory WHERE segment_id>st.audit_segment ORDER BY segment_id LIMIT 1)
     UNION ALL
     (SELECT segment_id FROM public.native_relay_retired_bits WHERE segment_id>st.audit_segment ORDER BY segment_id LIMIT 1)
   ) q;
   IF audit IS NOT NULL THEN PERFORM public.native_retirement_segment(audit); END IF;

   IF NOT st.history_done THEN
     FOR item IN SELECT source_key,retired,owner_key,source_session_id,publication_xid,publication_order
       FROM public.native_source_publications WHERE source_kind='relay_event' AND source_key>st.history_cursor
       ORDER BY source_key LIMIT n LOOP
       scanned:=scanned+1; page_end:=item.source_key;
       IF NOT item.retired THEN CONTINUE; END IF;
       i:=public.native_retirement_id(item.source_key);
       IF i IS NULL THEN invalid:=invalid+1; CONTINUE; END IF;
       IF item.owner_key IS NOT NULL OR item.source_session_id IS NOT NULL OR item.publication_xid IS NOT NULL
          OR item.publication_order IS NOT NULL THEN RAISE EXCEPTION 'native_retirement_residual_identity'; END IF;
       IF s IS NULL THEN s:=i/8192; END IF;
       IF s=i/8192 THEN keys:=array_append(keys,item.source_key); ELSE pending:=true; END IF;
     END LOOP;
     IF invalid>0 THEN RAISE WARNING 'native_retirement_noncanonical_count %',invalid; END IF;
   ELSE
     SELECT * INTO dirty FROM public.native_retirement_dirty WHERE segment_id>st.last_dirty ORDER BY segment_id LIMIT 1;
     IF NOT FOUND THEN
       SELECT * INTO dirty FROM public.native_retirement_dirty ORDER BY segment_id LIMIT 1;
     END IF;
     IF NOT FOUND THEN done:=true;
     ELSE
       s:=dirty.segment_id;
       stop_at:=least(dirty.scan_offset+n,8192);
       scanned:=stop_at-dirty.scan_offset;
       SELECT COALESCE(array_agg(q.source_key ORDER BY q.source_key),'{}') INTO keys
       FROM generate_series(CASE WHEN s=0 THEN greatest(1,dirty.scan_offset) ELSE dirty.scan_offset END,stop_at-1) a
       CROSS JOIN LATERAL (
         SELECT source_key,retired FROM public.native_source_publications
         WHERE source_kind='relay_event' AND source_key=(s*8192+a)::text LIMIT 1
       ) q WHERE q.retired;
     END IF;
   END IF;
   IF s IS NOT NULL THEN
     IF writing AND cardinality(keys)>0 THEN
       SELECT array_agg(q.source_key ORDER BY q.source_key) INTO locked FROM (
         SELECT source_key,retired,owner_key,source_session_id,publication_xid,publication_order
         FROM public.native_source_publications WHERE source_kind='relay_event' AND source_key=ANY(keys)
         ORDER BY source_key FOR UPDATE
       ) q WHERE q.retired AND q.owner_key IS NULL AND q.source_session_id IS NULL
               AND q.publication_xid IS NULL AND q.publication_order IS NULL;
       IF locked IS DISTINCT FROM keys THEN RAISE EXCEPTION 'native_retirement_candidate_changed'; END IF;
       UPDATE public.native_retirement_shards SET revision=revision+1 WHERE shard=s%256;
       IF NOT FOUND THEN RAISE EXCEPTION 'native_retirement_shard_missing'; END IF;
       PERFORM 1 FROM public.native_relay_retired_bits WHERE segment_id=s FOR UPDATE;
     END IF;
     data:=public.native_retirement_segment(s);
     SELECT revision,set_count INTO old_rev,old_count FROM public.native_relay_retired_bits WHERE segment_id=s;
     data:=COALESCE(data,decode(repeat('00',1024),'hex'));
     old_count:=COALESCE(old_count,0); old_rev:=COALESCE(old_rev,0);
     FOREACH candidate IN ARRAY keys LOOP
       i:=public.native_retirement_id(candidate);
       IF i IS NULL OR i/8192<>s THEN RAISE EXCEPTION 'native_retirement_wrong_segment'; END IF;
       off:=(i%8192)::integer;
       IF get_bit(data,off)=0 THEN data:=set_bit(data,off,1); added:=added+1; END IF;
     END LOOP;
     IF writing AND cardinality(keys)>0 THEN
       IF added>0 THEN
         IF old_rev=0 THEN
           INSERT INTO public.native_relay_retired_bits(segment_id,bits,revision,set_count)
             VALUES(s,data,1,added);
           INSERT INTO public.native_relay_retired_directory(segment_id,revision,digest)
             VALUES(s,1,sha256(int8send(s)||int8send(1::bigint)||int4send(added)||data));
         ELSE
           UPDATE public.native_relay_retired_bits SET bits=data,revision=old_rev+1,
             set_count=old_count+added,updated_at=transaction_timestamp() WHERE segment_id=s AND revision=old_rev;
           UPDATE public.native_relay_retired_directory SET revision=old_rev+1,
             digest=sha256(int8send(s)||int8send(old_rev+1)||int4send(old_count+added)||data)
             WHERE segment_id=s AND revision=old_rev;
         END IF;
       END IF;
       IF public.native_retirement_segment(s) IS DISTINCT FROM data OR EXISTS(SELECT FROM unnest(keys) k
         WHERE get_bit(data,(k::bigint%8192)::integer)<>1) THEN RAISE EXCEPTION 'native_retirement_readback_failed'; END IF;
       UPDATE public.native_retirement_state SET deleting_xid=txid_current(),deleting_segment=s WHERE singleton;
       WITH deleted AS (
         DELETE FROM public.native_source_publications WHERE source_kind='relay_event' AND source_key=ANY(keys)
           RETURNING source_key)
       SELECT array_agg(source_key ORDER BY source_key) INTO actual FROM deleted;
       IF actual IS DISTINCT FROM keys THEN RAISE EXCEPTION 'native_retirement_removal_mismatch'; END IF;
       removed:=cardinality(actual);
     END IF;
   END IF;
   IF writing THEN
     UPDATE public.native_retirement_state SET deleting_xid=NULL,deleting_segment=NULL,audit_segment=COALESCE(audit,-1),
       last_dirty=COALESCE(dirty.segment_id,last_dirty),
       history_cursor=CASE WHEN NOT st.history_done AND NOT pending AND page_end IS NOT NULL THEN page_end ELSE history_cursor END,
       history_done=st.history_done OR (NOT pending AND scanned<n)
       WHERE singleton;
     IF dirty.segment_id IS NOT NULL THEN
       IF stop_at=8192 THEN
         DELETE FROM public.native_retirement_dirty WHERE segment_id=s AND revision=dirty.sweep_revision;
         IF NOT FOUND THEN
           UPDATE public.native_retirement_dirty SET scan_offset=0,sweep_revision=revision WHERE segment_id=s;
         END IF;
       ELSE
         -- A concurrent writer increments revision but cannot reset progress.
         -- The final compare forces a new sweep for any key behind the cursor.
         UPDATE public.native_retirement_dirty SET scan_offset=stop_at WHERE segment_id=s;
       END IF;
     END IF;
   END IF;
   RETURN jsonb_build_object('phase',st.phase,'scanned',scanned,'eligible',cardinality(keys),
     'invalid',invalid,'removed',removed,'done',done OR (scanned=0 AND NOT EXISTS(SELECT FROM public.native_retirement_dirty)));
 END $$;
`

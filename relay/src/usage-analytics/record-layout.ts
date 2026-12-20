import type pg from 'pg'

// The existing receipt key is global (also referenced by Team). Logical
// revisions are local to the authenticated source, including its original
// session. A source is never inferred from the current sessions table.
export const layouts = [
  { legacy: 'token_usage_facts', store: 'receipts', key: 'fact_key' },
  { legacy: 'usage_source_metadata', store: 'evidence', key: 'fact_key' },
  { legacy: 'usage_token_projection', store: 'tokens', key: 'logical_usage_id,accounting_version' },
  { legacy: 'usage_call_facts', store: 'calls', key: 'runtime,invocation_id' },
  { legacy: 'usage_skill_facts', store: 'skills', key: 'runtime,skill_invocation_id' },
  { legacy: 'usage_call_event_metadata', store: 'edges', key: 'runtime,invocation_id,event_identity' },
] as const

export type Layout = typeof layouts[number]
type Column = {name:string; type:string; default_sql:string|null}

export async function describe(db:pg.PoolClient, layout:Layout) {
  const {legacy,store,key}=layout
  const receipt=store==='receipts'
  const owner=receipt?'user_id':'owner_user_id'
  const session=receipt?'session_id':'source_session'
  const scope=[owner,'daemon_id',session]
  const global=key==='fact_key'
  // Preserve index order for keyset pagination on the original tables.
  const logicalKey=global?[key]:store==='tokens'?[...scope,...key.split(',')]:
    [owner,'daemon_id','runtime',session,...key.split(',').slice(1)]
  const storageKey=global?key:'stream_id,'+key
  const {rows:columns}=await db.query<Column>(`
    SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,
      pg_get_expr(d.adbin,d.adrelid) AS default_sql
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON (d.adrelid,d.adnum)=(a.attrelid,a.attnum)
    WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum
  `,['public.'+legacy])
  if (!columns.length || columns.some(c=>!/^[a-z_][a-z_0-9]*$/.test(c.name))) throw Error('unsupported_usage_columns')
  const fields=columns.map(c=>c.name).filter(name=>!scope.includes(name))
  const payload=(alias:string)=>fields.map(name=>alias+'.'+name).join(',')
  const stream=(alias:string)=>scope.map(name=>alias+'.'+name).join(',')
  const match=(alias:string)=>`(s.owner_user_id,s.daemon_id,s.source_session)=(${stream(alias)})`
  const newKey=(alias:string)=>key.split(',').map(name=>'r.'+name+'='+alias+'.'+name).join(' AND ')
  const viewFields=columns.map(({name,type})=>{
    const i=scope.indexOf(name)
    return i<0?'r.'+name:`s.${['owner_user_id','daemon_id','source_session'][i]}::${type} AS ${name}`
  }).join(',')
  return {legacy,store,owner,columns,fields,logicalKey,storageKey,stream,payload,match,newKey,viewFields}
}
export type Shape=Awaited<ReturnType<typeof describe>>

export const createStore=`
  CREATE SCHEMA usage_records;
  REVOKE ALL ON SCHEMA usage_records FROM PUBLIC;
  CREATE TABLE usage_records.streams(
    stream_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_user_id int NOT NULL REFERENCES public.users ON DELETE CASCADE,
    daemon_id text NOT NULL, source_session text NOT NULL,
    UNIQUE(owner_user_id,daemon_id,source_session)
  );
  CREATE INDEX streams_session ON usage_records.streams(source_session,owner_user_id);
  CREATE TABLE usage_records.progress(
    relation text PRIMARY KEY, cursor text[], copied bigint NOT NULL DEFAULT 0,
    verified bigint NOT NULL DEFAULT 0, removed bigint NOT NULL DEFAULT 0,
    phase text NOT NULL DEFAULT 'copy' CHECK(phase IN ('copy','verify','ready','retired','done'))
  );
  CREATE FUNCTION usage_records.stream_id(account int,host text,session_key text) RETURNS bigint
  LANGUAGE plpgsql SET search_path=pg_catalog AS $find$
  DECLARE result bigint;
  BEGIN
    SELECT stream_id INTO result FROM usage_records.streams
      WHERE (owner_user_id,daemon_id,source_session)=(account,host,session_key);
    IF NOT FOUND THEN
      INSERT INTO usage_records.streams AS existing(owner_user_id,daemon_id,source_session)
        VALUES(account,host,session_key)
        ON CONFLICT(owner_user_id,daemon_id,source_session) DO UPDATE SET daemon_id=existing.daemon_id
        RETURNING stream_id INTO result;
    END IF;
    RETURN result;
  END $find$;
  REVOKE ALL ON FUNCTION usage_records.stream_id(integer,text,text) FROM PUBLIC;
`

export function createRelation(t:Shape) {
  const {legacy,store,fields,storageKey}=t
  // Keep exact SQL types and historical column order, including upgraded PG
  // installations where the original fact_key was appended by ALTER TABLE.
  const omit=t.columns.filter(c=>!fields.includes(c.name)).map(c=>`DROP COLUMN ${c.name}`).join(',')
  const defaults=t.columns.filter(c=>c.default_sql).map(c=>
    `ALTER VIEW usage_records.${legacy} ALTER COLUMN ${c.name} SET DEFAULT ${c.default_sql};`).join('\n')
  return `
    CREATE TABLE usage_records.${store}(
      stream_id bigint NOT NULL REFERENCES usage_records.streams ON DELETE CASCADE,
      LIKE public.${legacy} INCLUDING DEFAULTS INCLUDING CONSTRAINTS
    );
    ALTER TABLE usage_records.${store} ${omit}, ADD PRIMARY KEY(${storageKey});
    CREATE VIEW usage_records.${legacy} AS
      SELECT ${t.viewFields} FROM usage_records.${store} r JOIN usage_records.streams s USING(stream_id);
    ${defaults}
    INSERT INTO usage_records.progress(relation) VALUES ('${legacy}');
  `
}

export const indexes=`
 CREATE UNIQUE INDEX receipt_event ON usage_records.receipts(source_event_id);
 CREATE INDEX receipt_date ON usage_records.receipts(usage_date,stream_id);
 CREATE INDEX receipt_stream_date ON usage_records.receipts(stream_id,usage_date);
 CREATE INDEX receipt_pending ON usage_records.receipts(stream_id) WHERE NOT session_attribution_revoked;
 CREATE INDEX evidence_identity ON usage_records.evidence(stream_id,logical_usage_id) INCLUDE(fact_key);
 CREATE INDEX edges_child ON usage_records.edges USING hash(previous_identity) WHERE previous_identity IS NOT NULL;
 CREATE INDEX token_time ON usage_records.tokens(stream_id,occurred_at);
 CREATE INDEX tool_time ON usage_records.calls(stream_id,occurred_at);
 CREATE INDEX skill_time ON usage_records.skills(stream_id,occurred_at);
`

// This trigger is installed before the first page. A row behind the cursor
// can change keys, disappear, or first commit after that page. Mirror in
// the same transaction, including cascade deletes and consolidation.
export function mirror(t:Shape) {
  const {legacy,store}=t
  return `
    CREATE FUNCTION usage_records.mirror_${store}() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $mirror$
    BEGIN
      IF TG_RELID<>'public.${legacy}'::regclass THEN RAISE EXCEPTION 'wrong_record_origin'; END IF;
      IF TG_OP<>'INSERT' THEN
        DELETE FROM usage_records.${store} r USING usage_records.streams s
          WHERE r.stream_id=s.stream_id AND ${t.match('OLD')} AND ${t.newKey('OLD')};
      END IF;
      IF TG_OP<>'DELETE' THEN
        INSERT INTO usage_records.${store}(stream_id,${t.fields})
          VALUES(usage_records.stream_id(${t.stream('NEW')}),${t.payload('NEW')});
      END IF;
      RETURN NULL;
    END $mirror$;
    REVOKE ALL ON FUNCTION usage_records.mirror_${store}() FROM PUBLIC;
    CREATE TRIGGER usage_mirror AFTER INSERT OR UPDATE OR DELETE ON public.${legacy}
      FOR EACH ROW EXECUTE FUNCTION usage_records.mirror_${store}();
    CREATE TRIGGER usage_mirror_truncate BEFORE TRUNCATE ON public.${legacy}
      FOR EACH STATEMENT EXECUTE FUNCTION usage_records.forbid_truncate();
  `
}

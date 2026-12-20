import type pg from 'pg'
import {acquirePurgePage,purgeTransaction} from './purge-transaction.js'

/** Minimal legacy counters, independent of content and attribution. They
 * disappear with the account. V2 retains its existing immutable fact truth. */
export async function initSessionUsageRetentionSchema(db: Pick<pg.Pool,'query'>, records=false): Promise<void> {
  if (!records) await db.query(`
    CREATE INDEX IF NOT EXISTS token_usage_pending_revocation ON token_usage_facts(session_id,user_id) WHERE NOT session_attribution_revoked;
    CREATE TABLE IF NOT EXISTS session_usage_pending_facts (
      LIKE token_usage_facts INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
      PRIMARY KEY(fact_key), FOREIGN KEY(user_id) REFERENCES users ON DELETE CASCADE
    );
  `)
  await db.query(`
    CREATE INDEX IF NOT EXISTS session_usage_pending_source ON session_usage_pending_facts(session_id,fact_key);
    CREATE INDEX IF NOT EXISTS session_usage_pending_date ON session_usage_pending_facts(usage_date);
    CREATE TABLE IF NOT EXISTS session_usage_revocations (
      source_session text NOT NULL, scope_owner int NOT NULL,
      requested_by int REFERENCES users ON DELETE SET NULL,
      include_facts boolean NOT NULL, stage int NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0,
      next_attempt_at timestamptz DEFAULT clock_timestamp(), last_error text, PRIMARY KEY(source_session,scope_owner)
    );
    ALTER TABLE session_usage_revocations ADD COLUMN IF NOT EXISTS
      alias_owner int GENERATED ALWAYS AS (NULLIF(scope_owner,0)) STORED REFERENCES users ON DELETE CASCADE;
    ALTER TABLE session_usage_revocations
      ADD COLUMN IF NOT EXISTS page_size integer NOT NULL DEFAULT 100 CHECK(page_size BETWEEN 1 AND 100),
      ADD COLUMN IF NOT EXISTS retry_after_key text[],
      ADD COLUMN IF NOT EXISTS last_failure_key text[];
    DO $upgrade$ BEGIN
      IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='session_usage_revocations'::regclass
        AND conname='session_usage_revocations_requested_by_fkey' AND confdeltype='c') THEN
        ALTER TABLE session_usage_revocations DROP CONSTRAINT session_usage_revocations_requested_by_fkey,
          ADD FOREIGN KEY(requested_by) REFERENCES users ON DELETE SET NULL;
      END IF;
    END $upgrade$;
    CREATE INDEX IF NOT EXISTS session_usage_revocation_alias_owner ON session_usage_revocations(alias_owner) WHERE alias_owner IS NOT NULL;
    CREATE INDEX IF NOT EXISTS session_usage_revocation_owner ON session_usage_revocations(requested_by,source_session);
    CREATE INDEX IF NOT EXISTS session_usage_revocation_due ON session_usage_revocations(next_attempt_at,source_session) WHERE next_attempt_at IS NOT NULL;
    CREATE OR REPLACE FUNCTION session_usage_revoked(owner_id int, source_id text) RETURNS boolean LANGUAGE sql STABLE AS $revoked$
      SELECT EXISTS(SELECT 1 FROM session_usage_revocations r WHERE r.source_session=source_id AND r.scope_owner IN(0,owner_id))
    $revoked$;
    DO $roles$ DECLARE runtime name; BEGIN
      FOR runtime IN SELECT DISTINCT r.rolname FROM pg_class c
        CROSS JOIN LATERAL aclexplode(c.relacl) acl JOIN pg_roles r ON r.oid=acl.grantee
        WHERE c.oid='token_usage_facts'::regclass AND acl.privilege_type='UPDATE' AND r.rolname<>current_user
          AND has_table_privilege(r.oid,'session_lifecycle_jobs','UPDATE')
          AND has_table_privilege(r.oid,c.oid,'INSERT')
      LOOP
        EXECUTE format('GRANT SELECT,INSERT,UPDATE ON session_usage_revocations TO %I',runtime);
        EXECUTE format('GRANT SELECT,INSERT,DELETE ON session_usage_pending_facts TO %I',runtime);
        EXECUTE format('GRANT EXECUTE ON FUNCTION session_usage_revoked(integer,text) TO %I',runtime);
      END LOOP;
    END $roles$;
    CREATE TABLE IF NOT EXISTS session_usage_retention_daily (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id VARCHAR(64) NOT NULL,
      daemon_id VARCHAR(64) NOT NULL,
      agent_type VARCHAR(64) NOT NULL,
      model VARCHAR(128) NOT NULL,
      date DATE NOT NULL,
      input BIGINT NOT NULL, output BIGINT NOT NULL, cache_read BIGINT NOT NULL, cache_create BIGINT NOT NULL,
      requests BIGINT NOT NULL, deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(user_id,session_id,date,model,daemon_id)
    );
    ALTER TABLE session_usage_retention_daily ADD COLUMN IF NOT EXISTS staged boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS idx_retained_usage_user_date ON session_usage_retention_daily(user_id,date,daemon_id);
    CREATE TABLE IF NOT EXISTS session_usage_retention_totals (
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id VARCHAR(64) NOT NULL,
      daemon_id VARCHAR(64),
      agent_type VARCHAR(64) NOT NULL,
      total_tokens BIGINT NOT NULL, tok_input BIGINT NOT NULL, tok_output BIGINT NOT NULL,
      tok_cache_read BIGINT NOT NULL, tok_cache_create BIGINT NOT NULL,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(user_id,session_id)
    );
    ALTER TABLE session_usage_retention_totals
      ALTER COLUMN daemon_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS detached_days JSONB,
      ADD COLUMN IF NOT EXISTS daily_from_facts boolean NOT NULL DEFAULT false;
  `)
}

export async function retainSessionUsageInTransaction(db: Pick<pg.PoolClient,'query'>,sessionId:string,retainLegacyDaily=true,factsAuthoritative=false,acceptedDaemonId?:string|null): Promise<void> {
  // The daemon may detach or rebind after sealing. Only this session uses its
  // frozen daemon; unrelated sessions in a legacy rollup keep their live host.
  const daemon='(CASE WHEN $2::boolean AND s.session_id=$1 THEN $3::varchar ELSE s.daemon_id END)'
  const params=[sessionId,acceptedDaemonId!==undefined,acceptedDaemonId??null]
  const captureDaily=()=>db.query(`INSERT INTO session_usage_retention_daily(user_id,session_id,daemon_id,agent_type,model,date,input,output,cache_read,cache_create,requests)
    SELECT s.user_id,s.session_id,${daemon},COALESCE(s.agent_type,'unknown'),COALESCE(s.model,'unknown'),(e.created_at AT TIME ZONE 'UTC')::date,
      SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0)),
      SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0)),
      SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0)),
      SUM(COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint,0)),COUNT(*)
    FROM sessions s JOIN events e ON e.session_id=s.session_id
    WHERE s.session_id=$1 AND s.user_id IS NOT NULL AND ${daemon} IS NOT NULL
      AND e.event_type='agent_text' AND COALESCE(e.payload,e.body_header) ? 'usage'
    GROUP BY s.user_id,s.session_id,${daemon},s.agent_type,s.model,(e.created_at AT TIME ZONE 'UTC')::date
    ON CONFLICT(user_id,session_id,date,model,daemon_id) DO NOTHING`,params)
  let dailyFromFacts=false
  if(factsAuthoritative)dailyFromFacts=!await optionalUsageSQL(db,captureDaily)
  else await captureDaily()
  await db.query(`INSERT INTO session_usage_retention_totals(user_id,session_id,daemon_id,agent_type,total_tokens,tok_input,tok_output,tok_cache_read,tok_cache_create,daily_from_facts)
    SELECT user_id,session_id,${daemon},COALESCE(agent_type,'unknown'),COALESCE(total_tokens,0),COALESCE(tok_input,0),COALESCE(tok_output,0),COALESCE(tok_cache_read,0),COALESCE(tok_cache_create,0),$4
    FROM sessions s WHERE session_id=$1 AND user_id IS NOT NULL AND ${daemon} IS NOT NULL ON CONFLICT(user_id,session_id) DO NOTHING`,[...params,dailyFromFacts])
  if(!retainLegacyDaily)return
  // Fill missing historical rollups while canonical rows are still present.
  // Existing authoritative rollups survive unchanged, including counters whose
  // old source events were already removed by the retired event-age cleanup.
  await db.query(`INSERT INTO token_daily_stats(user_id,daemon_id,date,model,input,output,cache_read,cache_create,requests)
    WITH affected AS(SELECT user_id,daemon_id,date,model FROM session_usage_retention_daily WHERE session_id=$1 AND date<(NOW() AT TIME ZONE 'UTC')::date),
    counters AS(
      SELECT s.user_id,${daemon} AS daemon_id,(e.created_at AT TIME ZONE 'UTC')::date AS date,COALESCE(s.model,'unknown') AS model,
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'input_tokens')::bigint,0) AS input,
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'output_tokens')::bigint,0) AS output,
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_read_tokens')::bigint,0) AS cache_read,
        COALESCE((COALESCE(e.payload,e.body_header)->'usage'->>'cache_create_tokens')::bigint,0) AS cache_create,1::bigint AS requests
      FROM events e JOIN sessions s ON s.session_id=e.session_id JOIN affected a ON a.user_id=s.user_id AND a.daemon_id=${daemon}
        AND a.date=(e.created_at AT TIME ZONE 'UTC')::date AND a.model=COALESCE(s.model,'unknown')
      WHERE e.event_type='agent_text' AND COALESCE(e.payload,e.body_header)?'usage'
      UNION ALL SELECT r.user_id,r.daemon_id,r.date,r.model,r.input,r.output,r.cache_read,r.cache_create,r.requests
      FROM session_usage_retention_daily r JOIN affected a USING(user_id,daemon_id,date,model)
      WHERE NOT EXISTS(SELECT 1 FROM sessions s WHERE s.session_id=r.session_id AND s.user_id=r.user_id))
    SELECT user_id,daemon_id,date,model,sum(input),sum(output),sum(cache_read),sum(cache_create),sum(requests)
    FROM counters GROUP BY user_id,daemon_id,date,model ON CONFLICT(user_id,daemon_id,date,model) DO NOTHING`,params)
}

const targets = [
  {table:'token_usage_facts', key:'fact_key', source:'session_id', owner:'user_id', flag:'session_attribution_revoked'},
  {table:'usage_token_projection', key:'owner_user_id::text,daemon_id,logical_usage_id,accounting_version', source:'source_session', owner:'owner_user_id', flag:'attribution_revoked'},
  {table:'usage_call_facts', key:'owner_user_id::text,daemon_id,runtime,invocation_id', source:'source_session', owner:'owner_user_id', flag:'attribution_revoked'},
  {table:'usage_skill_facts', key:'owner_user_id::text,daemon_id,runtime,skill_invocation_id', source:'source_session', owner:'owner_user_id', flag:'attribution_revoked'},
] as const

function recoverableTimeout(error: unknown) {
  const e=error as {code?:string;message?:string}
  return e.code==='55P03' || (e.code==='57014' && /statement timeout/i.test(e.message??''))
}

type Db = Pick<pg.PoolClient,'query'>

const accountingColumns='fact_key,source_event_id,user_id,daemon_id,session_id,agent_type,model,usage_date,recorded_at,input,output,cache_read,cache_create,reasoning,reported_total,requests'

/** The original inbox is still fenced. If projection times out, retain only its
 * accounting inputs under the same dedupe key before allowing body deletion. */
export async function captureUsageBeforePurge(db:Db, sourceSQL:string,params:unknown[]) {
  const inserted=await optionalUsageSQL(db,()=>db.query(`INSERT INTO token_usage_facts (${accountingColumns},session_attribution_revoked) SELECT captured.*,true FROM (${sourceSQL}) AS captured ON CONFLICT DO NOTHING`,params))
  if(!inserted)await db.query(`INSERT INTO session_usage_pending_facts (${accountingColumns}) ${sourceSQL} ON CONFLICT DO NOTHING`,params)
  return !inserted
}

async function optionalUsageSQL(db:Db,work:()=>Promise<unknown>):Promise<boolean>{
  const timeout=(await db.query("SELECT current_setting('statement_timeout') AS previous,setting::int AS ms FROM pg_settings WHERE name='statement_timeout'")).rows[0]
  await db.query('SAVEPOINT capture_delete_usage')
  let complete=false
  try{
    await db.query("SELECT set_config('statement_timeout',$1,true)",[String(Math.min(200,Number(timeout?.ms)||200))])
    await work()
    await db.query("SELECT set_config('statement_timeout',$1,true)",[timeout?.previous??'0'])
    complete=true
  }catch(error){
    if(!recoverableTimeout(error))throw error
    await db.query('ROLLBACK TO SAVEPOINT capture_delete_usage')
  }
  await db.query('RELEASE SAVEPOINT capture_delete_usage')
  return complete
}

/** One stable deletion scope is both the immediate read barrier and the repair key.
 * Scope 0 retains the existing canonical-session semantics across former owners.
 * Authenticated aliases only revoke the requesting owner's rows. */
export async function recordSessionUsageRevocation(db:Db, session:string,aliases:string[],owner:number|null,includeFacts:boolean) {
  await db.query(`INSERT INTO session_usage_revocations(source_session,scope_owner,requested_by,include_facts)
    SELECT $1,0,$3::int,$4::boolean UNION ALL SELECT DISTINCT sid,$3,$3,$4 FROM unnest($2::text[]) sid
    WHERE $3 IS NOT NULL AND sid<>$1
    ON CONFLICT(source_session,scope_owner) DO UPDATE SET stage=0,retry_after_key=NULL,last_failure_key=NULL,next_attempt_at=clock_timestamp(),
      include_facts=session_usage_revocations.include_facts OR EXCLUDED.include_facts`,[session,aliases,owner,includeFacts])
}

export async function revokeOrDeferSessionUsage(db:Db, session:string,aliases:string[],owner:number|null,includeFacts:boolean) {
  await recordSessionUsageRevocation(db,session,aliases,owner,includeFacts)
  // Preserve a short fast path for small sessions. A large or contended session
  // immediately becomes inaccessible by the marker above, even if all flags
  // remain physically unchanged until background repair.
  const started=performance.now()
  let fallbackReason:string|undefined
  await db.query('SAVEPOINT session_usage_flags')
  try {
    const timeout=(await db.query("SELECT current_setting('statement_timeout') AS previous,setting::int AS ms FROM pg_settings WHERE name='statement_timeout'")).rows[0]
    const budget=Math.min(200,Number(timeout?.ms)||200)
    async function limit() {
      const left=Math.floor(budget-(performance.now()-started))
      if(left<=0)return false
      await db.query("SELECT set_config('statement_timeout',$1,true)",[String(left)])
      return true
    }
    // A failed immediate projection is already durable. Leave the scope due.
    const pending=await db.query('SELECT 1 FROM session_usage_pending_facts WHERE session_id=$1 LIMIT 1',[session])
    if(pending.rowCount)fallbackReason='inbox_capture_pending'
    const projection=(await db.query("SELECT to_regclass('usage_token_projection') IS NOT NULL AS ready")).rows[0]?.ready
    for(const target of targets){
      if(fallbackReason)break
      if((target.table==='token_usage_facts' && !includeFacts) || (target.table!=='token_usage_facts' && !projection))continue
      if(!await limit()){fallbackReason='probe_deadline';break}
      const {table,source,owner:ownerCol,flag}=target
      const scope=`(${source}=$1 OR (${source}=ANY($2::text[]) AND ${ownerCol}=$3)) AND NOT ${flag}`
      // The bounded existence probe never counts the entire session.
      const large=await db.query(`SELECT 1 FROM ${table} WHERE ${scope} OFFSET 100 LIMIT 1`,[session,aliases,owner])
      if(large.rowCount){fallbackReason='page_limit';break}
      if(!await limit()){fallbackReason='probe_deadline';break}
      await db.query(`UPDATE ${table} SET ${flag}=true WHERE ${scope}`,[session,aliases,owner])
    }
    if(fallbackReason)await db.query('ROLLBACK TO SAVEPOINT session_usage_flags')
    else{
      await db.query("SELECT set_config('statement_timeout',$1,true)",[timeout?.previous??'0'])
      await db.query(`UPDATE session_usage_revocations SET next_attempt_at=NULL,stage=$4,last_error=NULL,last_failure_key=NULL,retry_after_key=NULL
        WHERE (source_session=$1 AND scope_owner=0) OR (source_session=ANY($2::text[]) AND scope_owner=$3)`,[session,aliases,owner,targets.length])
    }
  }catch(error){
    if(!recoverableTimeout(error))throw error
    fallbackReason=(error as {code:string}).code
    await db.query('ROLLBACK TO SAVEPOINT session_usage_flags')
  }
  await db.query('RELEASE SAVEPOINT session_usage_flags')
  if(fallbackReason)await db.query(`UPDATE session_usage_revocations SET last_error=$4
    WHERE (source_session=$1 AND scope_owner=0) OR (source_session=ANY($2::text[]) AND scope_owner=$3)`,[session,aliases,owner,fallbackReason])
}

/** Claim and commit at most one 100-row page. A failed page is rolled back to
 * its savepoint; its lease, backoff and scope stay in the outer transaction. */
export async function runSessionUsageRevocationRepair(pool:pg.Pool):Promise<boolean>{
  return purgeTransaction(pool,async db=>{
    if(!await acquirePurgePage(db))return false
    await db.query("SET LOCAL statement_timeout='500ms'; SET LOCAL lock_timeout='100ms'")
    const row=(await db.query(`SELECT source_session,scope_owner,include_facts,stage,page_size,retry_after_key
      FROM session_usage_revocations WHERE next_attempt_at<=clock_timestamp()
      ORDER BY next_attempt_at,source_session LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]
    if(!row)return false
    const bind=[row.source_session,row.scope_owner]
    const target=targets[row.stage]
    let failedKey:string[]|undefined
    // Only a one-row page needs a durable identity. Skip a failing row for
    // this pass, then revisit it after the other rows have had a turn.
    async function singleKey(table:string,key:string,predicate:string,params:unknown[]){
      if(row.page_size!==1)return
      const keySQL=`ARRAY['${table}',${key}]::text[]`
      const cursor=row.retry_after_key?.[0]===table?row.retry_after_key:null
      // The mutation below locks and rechecks this identity. Keep the probe
      // nonlocking so a lock timeout can still identify the contended row.
      const selected=await db.query(`SELECT ${keySQL} AS key FROM ${table} WHERE ${predicate}
        AND ($${params.length+1}::text[] IS NULL OR ${keySQL}>$${params.length+1})
        ORDER BY ${keySQL} LIMIT 1`,[...params,cursor])
      failedKey=selected.rows[0]?.key
      if(!failedKey && cursor){
        await db.query(`UPDATE session_usage_revocations SET retry_after_key=NULL,
          next_attempt_at=clock_timestamp()+interval '30 minutes' WHERE source_session=$1 AND scope_owner=$2`,bind)
        return false
      }
      return true
    }
    await db.query('SAVEPOINT session_usage_page')
    try {
      // Settle preserved accounting sources before revoking this scope's flags.
      if(row.scope_owner===0 && row.stage===0 && row.include_facts &&
        (await db.query('SELECT 1 FROM session_usage_pending_facts WHERE session_id=$1 LIMIT 1',[row.source_session])).rowCount){
        await db.query("SELECT pg_advisory_xact_lock(hashtext('token-usage-accounting-global'))")
        if(await singleKey('session_usage_pending_facts','fact_key','session_id=$1',[row.source_session])===false)return true
        const {rowCount} = await db.query(`WITH page AS MATERIALIZED (SELECT * FROM session_usage_pending_facts
          WHERE session_id=$1 AND ($3::text IS NULL OR fact_key=$3) ORDER BY fact_key LIMIT $2 FOR UPDATE), saved AS (
          INSERT INTO token_usage_facts (${accountingColumns},session_attribution_revoked)
          SELECT ${accountingColumns},true FROM page ON CONFLICT DO NOTHING)
          DELETE FROM session_usage_pending_facts f USING page p WHERE f.fact_key=p.fact_key`,[row.source_session,row.page_size,failedKey?.[1]??null])
        if(rowCount || failedKey){
          await db.query("UPDATE session_usage_revocations SET next_attempt_at=clock_timestamp(),last_error=CASE WHEN last_failure_key IS NOT NULL THEN last_error END,attempts=0 WHERE source_session=$1 AND scope_owner=$2",bind)
          return true
        }
      }
      let updated=0
      if((row.stage!==0||row.include_facts) && (await db.query('SELECT to_regclass($1) IS NOT NULL AS ready',[target.table])).rows[0].ready){
        const {table,source,owner,flag,key}=target
        // Use the complete key for both tables and the normalized record views.
        const predicate=`${source}=$1 AND ($2::int=0 OR ${owner}=$2) AND NOT ${flag}`
        if(await singleKey(table,key,predicate,bind)===false)return true
        const columns=[source,...key.replace('::text','').split(',')]
        const match=columns.map(col=>`t.${col}=page.${col}`).join(' AND ')
        updated=(await db.query(`WITH page AS MATERIALIZED (SELECT ${columns} FROM ${table}
          WHERE ${predicate} ${failedKey?`AND ARRAY['${table}',${key}]::text[]=$4`:''} LIMIT $3 FOR UPDATE)
          UPDATE ${table} t SET ${flag}=true FROM page WHERE ${match}`,failedKey?[...bind,row.page_size,failedKey]:[...bind,row.page_size])).rowCount??0
      }
      // A concurrent writer can remove the probed single row before UPDATE.
      // Probe the scope again before declaring the stage exhausted.
      const stage=updated<row.page_size && !failedKey ? row.stage+1 : row.stage
      await db.query(`UPDATE session_usage_revocations SET stage=$3,attempts=0,
        last_error=CASE WHEN stage=$3 AND last_failure_key IS NOT NULL THEN last_error END,
        last_failure_key=CASE WHEN stage=$3 THEN last_failure_key END,
        page_size=CASE WHEN stage=$3 THEN page_size ELSE 100 END,
        retry_after_key=CASE WHEN stage=$3 THEN retry_after_key END,
        next_attempt_at=CASE WHEN $3::int<$4::int THEN clock_timestamp() END WHERE source_session=$1 AND scope_owner=$2`,
        [...bind,stage,targets.length])
    }catch(error){
      const code=(error as {code?:string}).code
      if(!recoverableTimeout(error) && !(code && /^(22|23|P0)/.test(code)))throw error
      await db.query('ROLLBACK TO SAVEPOINT session_usage_page')
      await db.query(`UPDATE session_usage_revocations SET attempts=attempts+1,last_error=$3,
        last_failure_key=COALESCE($4::text[],last_failure_key),page_size=GREATEST(1,page_size/2),
        retry_after_key=COALESCE($4::text[],retry_after_key),next_attempt_at=clock_timestamp()
        +(CASE WHEN $3<>'55P03' AND (page_size>1 OR $4::text[] IS NOT NULL) THEN 0 WHEN attempts=0 THEN 1 WHEN attempts=1 THEN 5 ELSE 30 END)*(1+random()*0.2)*interval '1 minute'
        WHERE source_session=$1 AND scope_owner=$2`,[...bind,(error as {code:string}).code,failedKey??null])
    }
    return true
  })
}

// Expose the relation to the planner for whole-day reconciliation. A scalar
// SQL function here would perform a separate marker lookup for every fact.
export const attributedUsageFactSQL=`session_attribution_revoked = false AND NOT EXISTS(
  SELECT 1 FROM session_usage_revocations r WHERE r.source_session=token_usage_facts.session_id
    AND r.scope_owner IN(0,token_usage_facts.user_id))`

/** Legacy summary reads can fall back to immutable facts for a deleted session
 * whose optional daily snapshot exceeded its budget. The original event bytes
 * are no longer needed to provide historical totals. */
export const retainedUsageDaysSQL=`(
  SELECT user_id,session_id,daemon_id,agent_type,date,input,output,cache_read,cache_create
  FROM session_usage_retention_daily r
  WHERE NOT r.staged OR EXISTS(SELECT 1 FROM session_usage_retention_totals t
    WHERE t.user_id=r.user_id AND t.session_id=r.session_id)
  UNION ALL
  SELECT t.user_id,t.session_id,t.daemon_id,t.agent_type,d.key::date,
    (d.value->>0)::bigint,(d.value->>1)::bigint,(d.value->>2)::bigint,(d.value->>3)::bigint
  FROM session_usage_retention_totals t CROSS JOIN LATERAL jsonb_each(t.detached_days) d
  WHERE t.daemon_id IS NULL
  UNION ALL
  SELECT f.user_id,f.session_id,f.daemon_id,t.agent_type,f.usage_date,f.input,f.output,f.cache_read,f.cache_create
  FROM session_usage_retention_totals t JOIN token_usage_facts f
    ON (f.user_id,f.session_id)=(t.user_id,t.session_id) WHERE t.daily_from_facts
  UNION ALL
  SELECT f.user_id,f.session_id,f.daemon_id,t.agent_type,f.usage_date,f.input,f.output,f.cache_read,f.cache_create
  FROM session_usage_retention_totals t JOIN session_usage_pending_facts f
    ON (f.user_id,f.session_id)=(t.user_id,t.session_id) WHERE t.daily_from_facts
    AND NOT EXISTS(SELECT 1 FROM token_usage_facts posted WHERE posted.fact_key=f.fact_key OR posted.source_event_id=f.source_event_id)
) retained_usage_days`

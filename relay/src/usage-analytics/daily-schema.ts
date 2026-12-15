import type pg from 'pg'

// Optional, additive migration. An empty version is a confirmed empty slice,
// distinct from work never enqueued or not yet published.
export async function installDailySchema(db:Pick<pg.Pool,'query'>){
 await db.query(`
 CREATE TABLE IF NOT EXISTS public.usage_daily_enrollments(
   owner_user_id int PRIMARY KEY REFERENCES public.usage_history_owners ON DELETE CASCADE,
   verified_at timestamptz NOT NULL DEFAULT now()
 );
 -- A signed snapshot issued just before midnight may still include the
 -- oldest day. Losing any live history key invalidates the coverage proof.
 CREATE OR REPLACE FUNCTION public.usage_daily_invalidate_seed() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
 BEGIN
   DELETE FROM public.usage_daily_enrollments e USING lost d
    WHERE d.day >= ((statement_timestamp()-interval '5 minutes') AT TIME ZONE 'UTC')::date-364
     AND e.owner_user_id=d.owner_user_id;
   RETURN NULL;
 END $$;
 REVOKE ALL ON FUNCTION public.usage_daily_invalidate_seed() FROM PUBLIC;
 DROP TRIGGER IF EXISTS daily_invalidate_seed ON public.usage_history_days;
 CREATE TRIGGER daily_invalidate_seed AFTER DELETE ON public.usage_history_days
   REFERENCING OLD TABLE AS lost FOR EACH STATEMENT EXECUTE FUNCTION public.usage_daily_invalidate_seed();
 CREATE TABLE IF NOT EXISTS public.usage_daily_versions(
   version_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   owner_user_id int NOT NULL, daemon_id text NOT NULL, day date NOT NULL,
   through timestamptz NOT NULL, mark numeric NOT NULL, key_version text NOT NULL,
   residual numeric NOT NULL DEFAULT 0 CHECK(residual>=0),
   UNIQUE(owner_user_id,daemon_id,day,through),
   FOREIGN KEY(owner_user_id,daemon_id,day) REFERENCES public.usage_history_days ON DELETE CASCADE,
   CHECK(through>day::timestamp AT TIME ZONE 'UTC' AND through<=(day+1)::timestamp AT TIME ZONE 'UTC')
 );
 CREATE INDEX IF NOT EXISTS usage_daily_partial_expiry ON public.usage_daily_versions(through)
   WHERE through < (day+1)::timestamp AT TIME ZONE 'UTC';
 CREATE TABLE IF NOT EXISTS public.usage_token_daily(
   version_id bigint NOT NULL REFERENCES public.usage_daily_versions ON DELETE CASCADE,
   cell_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   source_session text,parent_session_id text,child_agent_id text,
   agent_type text NOT NULL,model text NOT NULL,attribution_revoked boolean NOT NULL,
   input numeric,output numeric,cache_read numeric,cache_create numeric,total numeric NOT NULL,
   verified boolean NOT NULL,missing_request boolean NOT NULL,
   CHECK(NOT attribution_revoked OR (source_session IS NULL AND parent_session_id IS NULL AND child_agent_id IS NULL))
 );
 CREATE INDEX IF NOT EXISTS daily_tokens_version ON public.usage_token_daily(version_id);
 CREATE INDEX IF NOT EXISTS daily_tokens_session ON public.usage_token_daily(source_session,version_id);
 CREATE INDEX IF NOT EXISTS daily_tokens_parent ON public.usage_token_daily(parent_session_id,version_id)
   WHERE parent_session_id IS NOT NULL;
 CREATE TABLE IF NOT EXISTS public.usage_request_membership(
   cell_id bigint NOT NULL REFERENCES public.usage_token_daily ON DELETE CASCADE,
   digest bytea NOT NULL CHECK(octet_length(digest)=32),PRIMARY KEY(cell_id,digest)
 );
 CREATE TABLE IF NOT EXISTS public.usage_tool_daily(
   version_id bigint NOT NULL REFERENCES public.usage_daily_versions ON DELETE CASCADE,
   source_session text,attribution_revoked boolean NOT NULL,runtime text NOT NULL,
   tool_kind text NOT NULL, tool_name text NOT NULL,mcp_server text,
   success bigint NOT NULL,failure bigint NOT NULL,unknown_count bigint NOT NULL,
   CHECK(NOT attribution_revoked OR source_session IS NULL),
   CHECK(success>=0 AND failure>=0 AND unknown_count>=0)
 );
 CREATE INDEX IF NOT EXISTS daily_tools_version ON public.usage_tool_daily(version_id);
 CREATE INDEX IF NOT EXISTS daily_tools_session ON public.usage_tool_daily(source_session,version_id);
 CREATE TABLE IF NOT EXISTS public.usage_skill_daily(
   version_id bigint NOT NULL REFERENCES public.usage_daily_versions ON DELETE CASCADE,
   source_session text,attribution_revoked boolean NOT NULL,runtime text NOT NULL,
   skill_key text NOT NULL,skill_name text NOT NULL,n bigint NOT NULL CHECK(n>0),
   CHECK(NOT attribution_revoked OR source_session IS NULL)
 );
 CREATE INDEX IF NOT EXISTS daily_skills_version ON public.usage_skill_daily(version_id);
 CREATE INDEX IF NOT EXISTS daily_skills_session ON public.usage_skill_daily(source_session,version_id);
 CREATE TABLE IF NOT EXISTS public.usage_daily_observations(
   version_id bigint NOT NULL REFERENCES public.usage_daily_versions ON DELETE CASCADE,
   agent_type text NOT NULL, capability text NOT NULL, reason text NOT NULL,
   first_seen timestamptz NOT NULL,last_synced timestamptz NOT NULL,
   PRIMARY KEY(version_id,agent_type,capability,reason)
 );
 `)
}
export async function assertDailySchema(db:Pick<pg.Pool,'query'>,write:boolean){
 const tables=['usage_daily_enrollments','usage_daily_versions','usage_token_daily','usage_tool_daily','usage_skill_daily','usage_request_membership','usage_daily_observations']
 const {rows}=await db.query(`SELECT count(*)::int AS n,
   EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.usage_request_membership')
     AND attname='digest' AND atttypid='bytea'::regtype AND NOT attisdropped) AND
   EXISTS(SELECT FROM pg_trigger WHERE tgrelid=to_regclass('public.usage_history_days')
     AND tgname='daily_invalidate_seed' AND tgenabled IN ('O','A')) AS guarded,
   (NOT $2 OR (has_table_privilege(current_user,to_regclass('public.usage_history_owners'),'UPDATE')
      AND has_sequence_privilege(current_user,to_regclass('public.usage_token_daily_cell_id_seq'),'USAGE')
      AND has_sequence_privilege(current_user,to_regclass('public.usage_daily_versions_version_id_seq'),'USAGE'))) AS can_write
   FROM unnest($1::text[]) t
   WHERE has_table_privilege(current_user,to_regclass('public.'||t),'SELECT')
     AND (NOT $2 OR (has_table_privilege(current_user,to_regclass('public.'||t),'INSERT')
     AND has_table_privilege(current_user,to_regclass('public.'||t),'DELETE')))`,[tables,write])
 if(rows[0]?.n!==tables.length||!rows[0]?.guarded||!rows[0]?.can_write)throw Error('usage_daily_schema_not_ready')
}

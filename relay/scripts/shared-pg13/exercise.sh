# Sourced only after fixture.sh validates the isolated container.
# Match Node's resolved import.meta.url even when TMPDIR uses a symlink.
old=$(cd "$2" && pwd -P)
candidate=$(cd "$3" && pwd -P)
memory=$(cd "$4" && pwd -P)
spare=21870
if [[ $port = 59331 ]]; then spare=21841; fi
if lsof -nP -iTCP:"$spare" -sTCP:LISTEN || [[ -n $(docker ps -q --filter publish="$spare") ]];then exit 2;fi
probe(){ clean DATABASE_URL="$runner" node "$here/probe.mjs" "$1" "$2"; }
verify(){ clean DATABASE_URL="$runner" RELAY_SHARED_SOURCE_HEADERS=enabled RELAY_SHARED_SESSION_TRANSPORT=consumer-policy-v1 node "$here/check.mjs" "$1"; }
ddl(){ docker exec -i "$cid" psql -XqAt -v ON_ERROR_STOP=1 -U "$migrator" -v runner="$runtime" -d "$db"; }
audit(){
  local problems
  problems=$(docker exec -i "$cid" psql -XqAt -v ON_ERROR_STOP=1 -U "$runtime" -d "$db" <"$here/scope.sql")
  if [[ -n $problems ]];then echo "$problems";exit 1;fi
}
snapshot(){
  docker exec "$cid" pg_dump -U postgres -Fc -d "$db" -f "/tmp/$1.dump"
  docker exec -u postgres "$cid" pg_basebackup -D "/tmp/$1" -X stream -c fast
  docker exec -u postgres "$cid" pg_verifybackup "/tmp/$1"
}
up(){
  verify "$old"
  probe "$old" old
  relay "$candidate"
  if [[ $1 = before ]];then
    probe "$candidate" denied
    ddl <"$here/upgrade.sql"
    probe "$candidate" claim
  fi
  audit
  relay "$candidate"
  verify "$old"
  probe "$old" old
  verify "$candidate"
  probe "$candidate" read
  audit
}
logical() (
  echo "logical $1"
  db="r56_restore_$1"
  admin postgres <<SQL
CREATE DATABASE $db;
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO $runtime,$migrator;
GRANT CREATE,TEMP ON DATABASE $db TO r56_owner;
SQL
  docker exec "$cid" pg_restore -U postgres -e -d "$db" "/tmp/$1.dump"
  admin "$db" <<'SQL'
ALTER SCHEMA public OWNER TO r56_owner;
SQL
  url="${url%/*}/$db"
  runner="${runner%/*}/$db"
  probe "$old" old
  # The candidate must migrate the restored definitions without a rebuild.
  local before
  approval_ids() {
    ddl <<'SQL'
SELECT indexrelid,pg_relation_filenode(indexrelid)
FROM pg_index WHERE indexrelid IN ('public.idx_team_interaction_live_calls'::regclass,
  'public.idx_team_interaction_request_hash'::regclass) ORDER BY 1;
SQL
  }
  before=$(approval_ids)
  relay "$candidate"
  ddl <"$here/../../../deploy/postgres/team-approval-online-indexes.sql"
  [[ -n $before && $(approval_ids) = "$before" ]]
  # The immutable edd0723a2 rollback binary still needs its original spellings.
  ddl <<'SQL'
-- Only accept the exact two pg_dump 13.23 renderings in this disposable copy.
BEGIN;
DO $guard$
BEGIN
 IF (SELECT count(*) FROM pg_index WHERE indisready AND indisvalid AND indislive
     AND pg_get_indexdef(indexrelid) IN (
     $idx$CREATE INDEX idx_team_interaction_live_calls ON public.collaboration_calls USING btree (team_session_id, offer_id) WHERE (((state)::text = ANY (ARRAY[('accepted'::character varying)::text, ('dispatched'::character varying)::text])) AND (finished_at IS NULL))$idx$,
     $idx$CREATE INDEX idx_team_interaction_request_hash ON public.events USING btree (session_id, event_type, md5((payload ->> 'request_id'::text)), id) WHERE ((event_type)::text = ANY (ARRAY[('approval_request'::character varying)::text, ('approval_resolved'::character varying)::text]))$idx$
     ))<>2 THEN RAISE EXCEPTION 'unexpected approval index definitions'; END IF;
END $guard$;
ALTER INDEX public.idx_team_interaction_live_calls RENAME TO preserved_fixture_live;
ALTER INDEX public.idx_team_interaction_request_hash RENAME TO preserved_fixture_hash;
COMMIT;
SQL
  ddl <"$here/../../../deploy/postgres/team-approval-online-indexes.sql"
  up "$1"
)
physical() (
  echo "physical $1"
  local original=$cid
  cid=$(docker run --pull=never --rm -d --tmpfs /var/lib/postgresql/data -p "127.0.0.1:$spare:5432" --entrypoint sh "$image" -ec '
    while [ ! -e /tmp/ready ]; do sleep 1; done
    exec docker-entrypoint.sh postgres')
  trap 'docker stop "$cid" >/dev/null' EXIT
  docker exec "$original" tar -C "/tmp/$1" -cf - . | docker exec -i "$cid" tar -C /var/lib/postgresql/data -xf -
  docker exec "$cid" touch /tmp/ready
  for i in {1..60};do docker exec "$cid" pg_isready -h 127.0.0.1 -U postgres >/dev/null && break;sleep 1;done
  url="${url/:$port\//:$spare/}"
  runner="${runner/:$port\//:$spare/}"
  [[ $url = *":$spare/$db" && $runner = *":$spare/$db" ]]
  up "$1"
)
bash "$here/fixture.sh" old "$old" "$memory"
bash "$here/fixture.sh" acl
ddl <"$here/seed.sql"
clean DATABASE_URL="$url" node "$here/probe.mjs" "$old" publish
# Test a missing shared append contract before the first candidate migration.
# The fixture owner is synthetic, and this check runs before either snapshot.
ddl <<'SQL'
ALTER FUNCTION shared.mark_memory_source_dirty(text,text,boolean) RENAME TO fixture_missing_append;
SQL
rc=0
detail=$(relay "$candidate" 2>&1) || rc=$?
[[ $rc = 2 && $detail = prepare_memory_event_capture_required ]]
[[ $(ddl <<<"SELECT to_regclass('public.session_handoffs') IS NULL") = t ]]
ddl <<'SQL'
ALTER FUNCTION shared.fixture_missing_append(text,text,boolean) RENAME TO mark_memory_source_dirty;
SQL
echo 'missing shared append refused before Relay DDL'
snapshot before
clean DATABASE_URL="$url" node "$here/locks.mjs" "$candidate"
up before
snapshot after
for state in before after;do
  physical "$state"
  logical "$state"
done

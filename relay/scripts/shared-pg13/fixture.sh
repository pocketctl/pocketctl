#!/usr/bin/env bash
# Synthetic local PostgreSQL only. Run in a new private directory.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
image=sha256:62823df8e8db27cab0b4c1333cc33876eeb84cded5229261e0727ee30726e347
action=${1:?start|old|apply|verify|stop}
if [[ "$action" = start ]]; then
  port=${2:-59333}
  db=${3:-r56_$(openssl rand -hex 5)}
  runtime=${4:-r56_relay}
  migrator=${5:-r56_migrate}
  [[ $port =~ ^5933[13]$ && ! -e fixture.state && ! -e fixture.keys ]]
  for name in "$db" "$runtime" "$migrator"; do [[ "$name" =~ ^r56_[a-z0-9_]{1,32}$ ]]; done
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN || [[ -n $(docker ps -q --filter publish="$port") ]]; then exit 2;fi
  export POSTGRES_PASSWORD=$(openssl rand -hex 32)
  cid=$(docker run --pull=never -d --rm --label r56.fixture="$db" --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD -p "127.0.0.1:$port:5432" "$image")
  unset POSTGRES_PASSWORD
  echo "$cid $port $db $runtime $migrator" >fixture.state
  echo "$(openssl rand -hex 24) $(openssl rand -hex 24)" >fixture.keys
fi
read -r cid port db runtime migrator <fixture.state
[[ $cid =~ ^[a-f0-9]{64}$ && $port =~ ^5933[13]$ ]]
for name in "$db" "$runtime" "$migrator"; do [[ "$name" =~ ^r56_[a-z0-9_]{1,32}$ ]]; done
[[ $(docker port "$cid" 5432/tcp) = "127.0.0.1:$port" ]]
[[ $(docker inspect --format '{{index .Config.Labels "r56.fixture"}} {{.Image}}' "$cid") = "$db $image" ]]
admin(){ docker exec -i "$cid" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$1"; }
if [[ $action = stop ]]; then
  admin postgres <<SQL
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL',rolname) FROM pg_roles WHERE rolname IN ('$runtime','$migrator') \gexec
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename IN ('$runtime','$migrator');
SELECT count(*) FROM pg_roles WHERE rolname IN ('$runtime','$migrator') AND rolcanlogin;
SQL
  docker stop "$cid" >/dev/null
  rm fixture.keys
  exit
fi
read -r readkey ddlkey <fixture.keys
if [[ $action = start ]]; then
  for i in {1..60};do docker exec "$cid" pg_isready -h 127.0.0.1 -U postgres >/dev/null && break;sleep 1;done
  docker exec "$cid" pg_dump -V
  docker exec "$cid" pg_restore -V
  admin postgres <<SQL
SHOW server_version_num;
SELECT 1/(current_setting('server_version_num')='130023')::int;
CREATE ROLE r56_owner NOLOGIN;
CREATE ROLE pocketctl_retirement_definer NOLOGIN;
CREATE ROLE pocketctl_retirement_worker NOLOGIN;
GRANT pocketctl_retirement_definer TO r56_owner;
CREATE ROLE $runtime LOGIN PASSWORD '$readkey';
CREATE ROLE $migrator LOGIN PASSWORD '$ddlkey' IN ROLE r56_owner;
SELECT format('ALTER ROLE %I VALID UNTIL %L',rolname,now()+interval '2 hours') FROM pg_roles WHERE rolname IN ('$runtime','$migrator') \gexec
ALTER ROLE $runtime SET search_path=pg_catalog,public,shared;
ALTER ROLE $migrator SET role=r56_owner;
CREATE DATABASE $db;
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO $runtime,$migrator;
GRANT CREATE,TEMP ON DATABASE $db TO r56_owner;
SQL
  admin "$db" <<SQL
ALTER SCHEMA public OWNER TO r56_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
  exit
fi
url="postgresql://$migrator:$ddlkey@127.0.0.1:$port/$db"
runner="postgresql://$runtime:$readkey@127.0.0.1:$port/$db"
clean(){ env -i PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" NODE_ENV=production "$@"; }
relay(){ clean RELAY_MIGRATION_DATABASE_URL="$url" node "$1/dist/migrate-main.js" apply "$db"; }
case "$action" in
exercise) source "$here/exercise.sh";;
acl|upgrade)
  file=runtime
  if [[ $action = upgrade ]];then file=upgrade;fi
  docker exec -i "$cid" psql -XqAt -v ON_ERROR_STOP=1 -U "$migrator" -v runner="$runtime" -d "$db" <"$here/$file.sql"
  ;;
old)
  relay "$2"
  clean MEMORY_MIGRATION_DATABASE_URL="$url" node "$3/dist/migrate-main.js" apply memory "$db"
  clean NATIVE_RETIREMENT_ENABLED=1 RELAY_MIGRATION_DATABASE_URL="$url" node "$2/dist/migrate-main.js" apply "$db"
  ;;
apply) relay "$2";;
verify) clean DATABASE_URL="$runner" RELAY_SHARED_SOURCE_HEADERS=enabled RELAY_SHARED_SESSION_TRANSPORT=consumer-policy-v1 node "$here/check.mjs" "$2";;
*) exit 2;;
esac

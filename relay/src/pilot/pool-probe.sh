#!/usr/bin/env bash
# From relay/ with locked dependencies and a cached postgres:16-alpine image.
# bash src/pilot/pool-probe.sh plain|pilot|reserve [fault|recovery|burst|heartbeat 65|16|1180]
set -eu
cd "$(dirname "$0")/../.."
port=59333
if lsof -nP -iTCP:$port -sTCP:LISTEN || [ -n "$(docker ps -q --filter publish=$port)" ]; then
  echo 'Dedicated port busy' >&2
  exit 2
fi
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_DB="pool_probe_$(openssl rand -hex 6)"
container=$(docker run --pull=never --rm -d --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD -e POSTGRES_DB -p 127.0.0.1:$port:5432 postgres:16-alpine)
trap 'docker stop "$container" >/dev/null' EXIT
for i in {1..60};do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break;fi
  sleep 1
done
docker exec "$container" pg_isready -h 127.0.0.1 -U postgres
probe=src/pilot/pool-probe.mjs
mode=(PATH="$PATH")
if [ "${1:-}" = reserve ] && [ "${2:-}" = heartbeat ]; then
  mode+=(NODE_ENV=production)
  probe=src/pilot/pool-heartbeat.mjs
fi
if [ "$#" = 2 ] && [ "$1" = reserve ] && [ "$2" = burst ]; then
  probe=src/pilot/pool-burst.mjs
fi
env -i "${mode[@]}" TMPDIR="${TMPDIR:-/tmp}" PROBE_DB="$POSTGRES_DB" PROBE_PASSWORD="$POSTGRES_PASSWORD" node --import tsx "$probe" "$@"

#!/usr/bin/env bash
# Exercise the production map against an actual proxy and upstream, with
# loopback only. The health log intentionally contains no URL or user data.
set -euo pipefail
config="$(cd "$(dirname "$0")/.." && pwd)/nginx/pocketctl.conf"
{
cat <<'CONF'
events {}
http {
access_log off;
CONF
sed -n '/^map .*pocketctl_usage_migration_latency {$/,/^log_format pocketctl_usage_migration_timing /p' "$config"
cat <<'CONF'
server {
    listen 127.0.0.1:8080;
    location / {
        proxy_pass http://127.0.0.1:8081;
        access_log /tmp/timing pocketctl_usage_migration_timing if=$pocketctl_usage_migration_latency;
    }
}
server {
    listen 127.0.0.1:8081;
    location / {
        add_header X-Pocketctl-Usage-State $arg_state always;
        if ($arg_ok) { return 200; }
        return 503;
    }
}
}
CONF
} | docker run --rm -i --network none --entrypoint sh nginx:alpine -ec '
cat >/tmp/nginx.conf
nginx -t -c /tmp/nginx.conf && nginx -c /tmp/nginx.conf
probe() {
    wget --header="X-Pocketctl-Usage-State: preparing" -q -O /dev/null "http://127.0.0.1:8080/api/$1" 2>/dev/null || true
}
probe "tokens/dashboard?state=preparing"
probe "tokens/sessions?state=preparing"
probe "tokens/session/fixture/trend?state=preparing"
probe "usage/coverage?state=preparing"
probe "usage/calls?state=preparing"
probe "usage/calls/fixture?state=preparing"
probe "auth/login"
probe "v1/other"
probe "tokens/dashboard?state=timeout"
probe "tokens/dashboard"
probe "other?state=preparing"
probe "usage/coverage?ok=1"
test "$(wc -l </tmp/timing)" -eq 4
test "$(grep -c " 503$" /tmp/timing)" -eq 3
test "$(grep -c " 200$" /tmp/timing)" -eq 1
test "$(grep -cE "^[0-9.]+ [0-9.]+ (200|503)$" /tmp/timing)" -eq 4
echo "Usage maintenance timing filter passed"
'

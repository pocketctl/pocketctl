#!/bin/sh
# Run only on isolated local test storage. No clone, fetch, config inheritance,
# shared worktrees, hooks, credentials or network commands.
set -eu
: "${PCTL_SAMPLE_BUILD:?Set PCTL_SAMPLE_BUILD to a private test directory}"
root=$(mktemp -d "$PCTL_SAMPLE_BUILD/r4-c.XXXXXXXX")
mkdir "$root/home" "$root/empty" "$root/demand"
git_sample() {
  env -i HOME="$root/home" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c core.hooksPath="$root/empty" "$@"
}
for name in api web; do
  repo="$root/demand/$name"
  git_sample init --template="$root/empty" -q -b main "$repo"
  git_sample -C "$repo" remote add origin "https://gitlab.invalid/r4-c/$name.git"
  case $name in
    api)
      printf '%s\n' '{"sku":"R4-local","available":3}' > "$repo/inventory.json"
      branch=feature/inventory-api
      ;;
    web)
      cat > "$repo/render.mjs" <<'JS'
import {readFileSync} from 'node:fs'
const item=JSON.parse(readFileSync(0,'utf8'))
if (!Number.isInteger(item.available) || item.available < 0) throw Error('invalid available stock')
console.log(item.sku + ' · ' + item.available + ' available')
JS
      branch=feature/inventory-ui
      ;;
  esac
  git_sample -C "$repo" add -- .
  tree=$(git_sample -C "$repo" write-tree)
  identity='Local Fixture <fixture@example.invalid> 1700000000 +0000'
  sha=$(printf 'tree %s\nauthor %s\ncommitter %s\n\nR4-local %s\n' "$tree" "$identity" "$identity" "$name" | git_sample -C "$repo" hash-object -t commit -w --stdin)
  git_sample -C "$repo" update-ref HEAD "$sha"
  git_sample -C "$repo" switch -qc "$branch"
  test -z "$(git_sample -C "$repo" status --porcelain)"
  printf '%s %s %s\n' "$name" "$branch" "$sha"
done
result=$(env -i PATH="$PATH" HOME="$root/home" node "$root/demand/web/render.mjs" < "$root/demand/api/inventory.json")
test "$result" = 'R4-local · 3 available'
printf '%s\n%s\n' "$result" "$root/demand"

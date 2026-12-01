#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: $0 <binary> <arm64|amd64> <checkout-sha>" >&2
  exit 2
fi
binary=$1
target_arch=$2
revision=$3
case "$target_arch" in
  arm64) mach_arch=arm64 ;;
  amd64) mach_arch=x86_64 ;;
  *) echo "unsupported Darwin architecture: $target_arch" >&2; exit 2 ;;
esac
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo "expected a full checkout SHA" >&2; exit 2; }

actual_arch=$(lipo -archs "$binary")
if [[ "$actual_arch" != "$mach_arch" ]]; then
  echo "unexpected Mach-O architecture: $actual_arch (expected $mach_arch)" >&2
  exit 1
fi
build_info=$(go version -m "$binary")
settings=$(awk '$1 == "build" { print $2 }' <<< "$build_info")
for setting in GOOS=darwin "GOARCH=$target_arch" CGO_ENABLED=1 "vcs.revision=$revision" vcs.modified=false; do
  if ! grep -Fxq "$setting" <<< "$settings"; then
    echo "Darwin binary is missing build setting $setting" >&2
    exit 1
  fi
done
libraries=$(otool -L "$binary")
if ! grep -Eq '^[[:space:]]+/System/Library/Frameworks/IOKit\.framework/([^[:space:]]*/)?IOKit[[:space:]]' <<< "$libraries"; then
  echo "Darwin binary does not link IOKit" >&2
  exit 1
fi
printf 'Verified Darwin %s binary at %s\n' "$target_arch" "$revision"

#!/usr/bin/env bash
# Read-only verification. No Apple account, private key or signing identity required.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
source "$scripts/lib/release-contract.sh"
dir=${1:?signed directory}
sha=${2:?public SHA}
digest=${3:?signed digest}
require_full_git_sha "$sha"
actual=$(darwin_digest "$dir")
[[ "$actual" == "$digest" ]] || { echo "Signed Darwin digest mismatch" >&2; exit 1; }
requirement='anchor apple generic and certificate leaf[subject.OU] = "4M8BRH2MYC" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
for arch in arm64 amd64; do
  bin="$dir/pocketctl_darwin_$arch"
  chmod +x "$bin"
  bash "$scripts/verify-darwin-release.sh" "$bin" "$arch" "$sha"
  codesign --verify --strict --check-notarization -R="$requirement" "$bin"
  details=$(codesign -dvvv "$bin" 2>&1)
  grep -q 'flags=.*runtime' <<< "$details"
  grep -q '^Timestamp=' <<< "$details"
  [[ $(unzip -Z1 "$bin.zip") == pocketctl ]]
  unzip -p "$bin.zip" pocketctl | cmp - "$bin"
  codesign --verify --strict -R="$requirement" "$bin.dmg"
  xcrun stapler validate "$bin.dmg"
  spctl --assess --type open --context context:primary-signature "$bin.dmg"
done

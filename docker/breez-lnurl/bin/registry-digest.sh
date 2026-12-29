#!/usr/bin/env bash
# Prints the digest a tag has in the registry, or nothing when the registry says that the tag does not exist. Every
# other answer (network, rate limit, refused access, missing repository) is a failure and never "does not exist".
#   registry-digest.sh <image>:<tag>
set -euo pipefail

if out=$(crane digest "$1" 2>&1); then
  digest=$(printf '%s\n' "$out" | tail -n 1)
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "::error::The registry gave no digest for $1: $out" >&2
    exit 1
  }
  printf '%s\n' "$digest"
else
  # Absent is only a 404 for exactly this tag whose one error code is MANIFEST_UNKNOWN.
  url="https?://[^ ]+/manifests/${1##*:}: "
  head="HEAD ${url//./[.]}unexpected status code 404 "
  get="^Error: GET ${url//./[.]}MANIFEST_UNKNOWN: "
  [[ "$out" =~ $head && "$(tail -n 1 <<<"$out")" =~ $get ]] || {
    echo "::error::The registry did not answer for $1: $out" >&2
    exit 1
  }
fi

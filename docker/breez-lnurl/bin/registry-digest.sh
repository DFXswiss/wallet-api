#!/usr/bin/env bash
# Prints the digest a tag has in the registry, or nothing when the registry says that the tag does not exist. Every
# other answer (network, rate limit, refused access, missing repository) is a failure and never "does not exist".
#   registry-digest.sh <Docker Hub repository>:<tag>
set -euo pipefail

log=$(mktemp)
trap 'rm -f "$log"' EXIT
# Only the log of -v names the status of each response.
if digest=$(crane digest -v "$1" 2> "$log"); then
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "::error::The registry gave no digest for $1: $digest" >&2
    exit 1
  }
  printf '%s\n' "$digest"
else
  # Absent is only a 404 to every request for exactly this manifest, with MANIFEST_UNKNOWN as the one error.
  url="https://index.docker.io/v2/${1%:*}/manifests/${1##*:}"
  status=$(awk -v url="$url" '$3 == "<--" && $5 == url { print $4 }' "$log" | sort -u)
  error=$(tail -n 1 "$log")
  [[ "$status" == 404 && "$error" == "Error: GET $url: MANIFEST_UNKNOWN: "* ]] || {
    echo "::error::The registry did not answer for $1 (status: ${status//$'\n'/, }): $error" >&2
    exit 1
  }
fi

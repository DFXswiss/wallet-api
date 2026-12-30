#!/usr/bin/env bash
# Prints the digest a tag has in the registry, or nothing when the registry says that the tag does not exist. Every
# other answer (network, rate limit, refused access, missing repository) is a failure and never "does not exist".
#   registry-digest.sh <Docker Hub repository>:<tag>
set -euo pipefail

log=$(mktemp)
trap 'rm -f "$log"' EXIT
# Only the log of -v names each request ("--> <method> <url>") and the status of its response ("<-- <status> <url>").
if digest=$(crane digest -v "$1" 2> "$log"); then
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "::error::The registry gave no digest for $1: $digest" >&2
    exit 1
  }
  printf '%s\n' "$digest"
else
  # Absent is only one HEAD and one GET for exactly this manifest, each answered with 404, with MANIFEST_UNKNOWN as the
  # one error.
  url="https://index.docker.io/v2/${1%:*}/manifests/${1##*:}"
  answers=$(awk -v url="$url" '$5 == url && ($3 == "-->" || $3 == "<--") { printf "%s ", $4 }' "$log")
  error=$(tail -n 1 "$log")
  [[ "$answers" == "HEAD 404 GET 404 " && "$error" == "Error: GET $url: MANIFEST_UNKNOWN: "* ]] || {
    echo "::error::The registry did not answer for $1 (requests: $answers): $error" >&2
    exit 1
  }
fi

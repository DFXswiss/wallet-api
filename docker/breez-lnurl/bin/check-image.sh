#!/usr/bin/env bash
# Checks the built image in an OCI layout folder and prints the digest it has in every registry: one manifest for
# linux/arm64 without attestations, user 10001:10001, and the three source labels.
#   check-image.sh <layout folder> <repo> <tag> <commit>
set -euo pipefail

LAYOUT=$1 REPO=$2 TAG=$3 COMMIT=$4

die() {
  echo "::error::Built image: $*" >&2
  exit 1
}
blob() {
  local file="$LAYOUT/blobs/sha256/${1#sha256:}"
  [ "sha256:$(sha256sum "$file" | cut -d' ' -f1)" = "$1" ] || die "the content of $1 does not have that digest"
  cat "$file"
}

[ "$(jq '.manifests | length' "$LAYOUT/index.json")" = 1 ] || die "more than one manifest"
digest=$(jq -r '.manifests[0].digest' "$LAYOUT/index.json")
manifest=$(blob "$digest")
[ "$(jq -r '.mediaType' <<<"$manifest")" = application/vnd.oci.image.manifest.v1+json ] || die "no single image manifest"
config=$(blob "$(jq -r '.config.digest' <<<"$manifest")")

expect() {
  local actual
  actual=$(jq -r "$2" <<<"$config")
  [ "$actual" = "$3" ] || die "$1 is '$actual', not '$3'"
}
expect platform '"\(.os)/\(.architecture)"' linux/arm64
expect user .config.User 10001:10001
expect 'label source' '.config.Labels["org.opencontainers.image.source"]' "$REPO"
expect 'label version' '.config.Labels["org.opencontainers.image.version"]' "$TAG"
expect 'label revision' '.config.Labels["org.opencontainers.image.revision"]' "$COMMIT"

printf '%s\n' "$digest"

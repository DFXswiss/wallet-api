#!/usr/bin/env bash
# Checks build.conf and the Dockerfile without network or Docker, and prints the values of build.conf as key=value
# lines for GITHUB_OUTPUT. Any deviation ends with exit 1.
#   check-recipe.sh [<recipe folder>]
set -euo pipefail

RECIPE="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
CONF="$RECIPE/build.conf"
DOCKERFILE="$RECIPE/Dockerfile"
ALLOWED_REPO=https://github.com/breez/spark-sdk.git
ALLOWED_IMAGE=dfxswiss/breez-lnurl

die() {
  echo "ERR: breez-lnurl recipe: $*" >&2
  exit 1
}

for f in "$CONF" "$DOCKERFILE"; do
  [ -f "$f" ] || die "missing $f"
done

bad=$(grep -n -v -E -e '^#' -e '^$' -e '^(REPO|TAG|COMMIT|REVISION|IMAGE)=' "$CONF" || true)
[ -z "$bad" ] || die "build.conf: neither a comment nor a known KEY=value: $bad"
conf() {
  local n v
  n=$(grep -c "^$1=" "$CONF" || true)
  [ "$n" = 1 ] || die "build.conf: $1 is not there exactly once"
  v=$(sed -n "s/^$1=//p" "$CONF")
  [[ "$v" =~ $2 ]] || die "build.conf: $1 has the wrong form: $v"
  printf '%s\n' "$v"
}
REPO=$(conf REPO '^[^[:space:]]+$')
TAG=$(conf TAG '^[0-9]+\.[0-9]+\.[0-9]+$')
COMMIT=$(conf COMMIT '^[0-9a-f]{40}$')
REVISION=$(conf REVISION '^[1-9][0-9]*$')
IMAGE=$(conf IMAGE '^[^[:space:]]+$')
[ "$REPO" = "$ALLOWED_REPO" ] || die "build.conf: REPO $REPO is not $ALLOWED_REPO"
[ "$IMAGE" = "$ALLOWED_IMAGE" ] || die "build.conf: IMAGE $IMAGE is not $ALLOWED_IMAGE"

# The instructions of the Dockerfile, one per line, without comments.
instructions=$(awk '
  /^[[:space:]]*#/ { next }
  { line = line $0 }
  /\\[[:space:]]*$/ { sub(/\\[[:space:]]*$/, "", line); next }
  { if (line ~ /[^[:space:]]/) print line; line = "" }
  END { if (line ~ /[^[:space:]]/) print line }
' "$DOCKERFILE")
froms=$(printf '%s\n' "$instructions" | grep -i -E '^[[:space:]]*FROM[[:space:]]' || true)
[ -n "$froms" ] || die "Dockerfile: no FROM"
while IFS= read -r l; do
  ref=$(printf '%s\n' "$l" | awk '{ for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; exit } }')
  [[ "$ref" =~ @sha256:[0-9a-f]{64}$ ]] || die "Dockerfile: FROM without a digest: $l"
done <<<"$froms"
# One shell command per line. Whatever names cargo must be a plain `cargo build` with --locked; any other form is refused.
cargo=$(printf '%s\n' "$instructions" | tr '&;|' '[\n*]' | grep cargo || true)
[ -n "$cargo" ] || die "Dockerfile: no cargo build"
while IFS= read -r l; do
  [[ "$l" =~ ^[[:space:]]*(RUN[[:space:]]+)?cargo[[:space:]]+build([[:space:]]+[A-Za-z0-9=._-]+)*[[:space:]]*$ &&
    "$l" =~ [[:space:]]--locked([[:space:]]|$) ]] || die "Dockerfile: not a plain cargo build with --locked: $l"
done <<<"$cargo"
user=$(printf '%s\n' "$instructions" | grep -i -E '^[[:space:]]*USER[[:space:]]' | tail -n 1 | awk '{ print $2 }' || true)
[ "$user" = 10001:10001 ] || die "Dockerfile: the last USER is '$user', not 10001:10001"

cat <<OUT
repo=$REPO
tag=$TAG
commit=$COMMIT
image=$IMAGE
revision_tag=$TAG-${COMMIT:0:8}-r$REVISION
OUT

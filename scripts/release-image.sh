#!/usr/bin/env bash
# Release of the wallet-api image by hand: does what .github/workflows/wallet-api-prd.yml does, for when the
# workflow cannot run. See docs/release-image.md.
#
#   bash scripts/release-image.sh build [<commit>]   # default: head of origin/main; builds and checks, publishes nothing
#   bash scripts/release-image.sh publish <commit>   # Docker Hub login in the browser, typed confirmation, then
#                                                     # push <commit sha> and promote it to latest
#
# build:   checks the commit out into a temporary clean worktree, builds it as the workflow does (same Dockerfile, no
#          build arguments, linux/arm64, buildx with the docker-container driver, provenance mode=max with the
#          repository and the commit) into the local image store as dfxswiss/wallet-api:<sha>, and checks it
#          before anything is published: platform,
#          `/version`, wallet-api against an empty Postgres with the roles wallet_api and wallet_sync (all
#          migrations, the API as a login of wallet_api, health 200), and the start command `sync` (health 200
#          as a login of wallet_sync). Prints the image ID, which is the digest the push of <sha> will have.
# publish: only the commit that is the head of origin/main (as the workflow: latest only from main), only an
#          image that `build` checked; `docker login` without a password (device code, confirmed in the browser),
#          then a typed confirmation, `docker push` of <sha> (its digest must be the checked image ID and its
#          provenance must name <sha>), `docker buildx imagetools create` of latest from
#          <sha> (the promote step of the workflow), the digests, and `docker logout`.
set -euo pipefail

IMAGE=${IMAGE:-dfxswiss/wallet-api}
TAG=latest
PLATFORM=linux/arm64
BUILDER=wallet-api-release
OUT=${OUT:-$HOME/wallet-api-release-out}
NET=wallet-api-release-check
PG=wallet-api-release-pg
API=wallet-api-release-api
SYNC=wallet-api-release-sync
POSTGRES_IMAGE=postgres:16
CURL_IMAGE=curlimages/curl:8.11.1

log() { echo "$(date -u +%H:%M:%S) $*"; }
die() { echo "error: $*" >&2; exit 1; }

cd "$(git rev-parse --show-toplevel)"

# the containerd image store keeps the index of the build (image and provenance) as one image: its ID is the
# digest that `docker push` publishes, so the image that was checked is the image that is published
require_containerd_store() {
  docker info --format '{{json .DriverStatus}}' | grep -q 'io.containerd.snapshotter' ||
    die "use the containerd image store (Docker Desktop: Settings > General > Use containerd for pulling and storing images; Docker Engine: \"features\": {\"containerd-snapshotter\": true} in daemon.json)"
}

resolve_commit() {
  git fetch --quiet origin main
  git rev-parse --verify "${1}^{commit}"
}

cleanup_check() {
  docker rm -f "$SYNC" "$API" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

http() { # http <url> -> "<status> <body>"
  docker run --rm --network "$NET" "$CURL_IMAGE" -s -m 5 -o /dev/stdout -w ' %{http_code}' "$1" 2>/dev/null || echo ' 000'
}

wait_http() { # wait_http <url> <seconds> -> last answer; status 200 or the last one
  local url=$1 end=$((SECONDS + $2)) answer
  while :; do
    answer=$(http "$url")
    [ "${answer##* }" = 200 ] && break
    [ $SECONDS -ge $end ] && break
    sleep 2
  done
  echo "$answer"
}

check_image() { # check_image <image> <sha>
  local image=$1 sha=$2 pw_owner pw_api pw_sync answer platform migrations expected label
  platform=$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')
  [ "$platform" = "$PLATFORM" ] || die "platform of $image is $platform, not $PLATFORM"
  log "platform: $platform"
  label=$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')
  [ "$label" = "$sha" ] || die "the label org.opencontainers.image.revision of $image is '$label', not $sha"
  log "revision label: $label"

  cleanup_check
  trap cleanup_check EXIT
  # throwaway passwords, only for the containers of this check
  pw_owner=$(openssl rand -hex 16); pw_api=$(openssl rand -hex 16); pw_sync=$(openssl rand -hex 16)
  docker network create "$NET" >/dev/null
  docker run -d --name "$PG" --network "$NET" -e POSTGRES_DB=wallet -e POSTGRES_USER=wallet_owner \
    -e POSTGRES_PASSWORD="$pw_owner" "$POSTGRES_IMAGE" >/dev/null
  # over TCP: the temporary server of the image's first start listens only on the socket
  for _ in $(seq 60); do docker exec "$PG" pg_isready -q -h 127.0.0.1 -U wallet_owner -d wallet && break; sleep 1; done
  docker exec "$PG" pg_isready -q -h 127.0.0.1 -U wallet_owner -d wallet || die "the check database did not start"
  # the roles as the infrastructure creates them before the first deploy (docs/sync-service.md, "Database roles")
  docker exec -i "$PG" psql -q -v ON_ERROR_STOP=1 -U wallet_owner -d wallet <<SQL
CREATE ROLE wallet_api NOLOGIN;
CREATE ROLE wallet_sync NOLOGIN;
CREATE ROLE wallet_api_login LOGIN PASSWORD '$pw_api' IN ROLE wallet_api;
CREATE ROLE wallet_sync_login LOGIN PASSWORD '$pw_sync' IN ROLE wallet_sync;
SQL

  docker run -d --name "$API" --network "$NET" -e ENVIRONMENT=prd -e WALLET_SESSION_SECRET="$(openssl rand -hex 32)" \
    -e DATABASE_URL="postgres://wallet_api_login:$pw_api@$PG:5432/wallet" \
    -e MIGRATION_DATABASE_URL="postgres://wallet_owner:$pw_owner@$PG:5432/wallet" "$image" >/dev/null
  answer=$(wait_http "http://$API:3000/v1/wallet/health" 90)
  if [ "${answer##* }" != 200 ]; then
    docker logs "$API" 2>&1 | tail -30 >&2
    die "wallet-api did not answer /v1/wallet/health with 200 (got ${answer##* })"
  fi
  log "wallet-api: /v1/wallet/health 200 ${answer% *}"
  migrations=$(docker exec "$PG" psql -At -U wallet_owner -d wallet -c 'SELECT count(*) FROM migrations')
  expected=$(git show "$sha:src/database/migrations.ts" | grep -cE '^  [A-Za-z]+[0-9]{13},$' || true)
  [ "${expected:-0}" -gt 0 ] || die "no migration found in src/database/migrations.ts of $sha"
  [ "$migrations" = "$expected" ] || die "$migrations migrations recorded, $expected in src/database/migrations.ts"
  log "wallet-api: $migrations of $expected migrations on the empty database"
  docker exec "$PG" psql -At -U wallet_owner -d wallet -c 'SELECT name FROM migrations ORDER BY id' | sed 's/^/  /'

  answer=$(http "http://$API:3000/version")
  case "${answer##* }" in
    200) echo "$answer" | grep -q "$sha" || die "/version does not name $sha: ${answer% *}"
         log "wallet-api: /version names $sha" ;;
    404) log "wallet-api: /version 404 - this commit has no /version endpoint; the image is identified by its tag <sha> and its digest" ;;
    *) die "/version answered ${answer##* }" ;;
  esac

  # `sync` with ENVIRONMENT=loc: no chain and no price source is needed, the database job connects as wallet_sync
  docker run -d --name "$SYNC" --network "$NET" -e ENVIRONMENT=loc \
    -e SYNC_DATABASE_URL="postgres://wallet_sync_login:$pw_sync@$PG:5432/wallet" "$image" sync >/dev/null
  answer=$(wait_http "http://$SYNC:3001/health" 60)
  if [ "${answer##* }" != 200 ]; then
    docker logs "$SYNC" 2>&1 | tail -30 >&2
    die "the start command sync did not answer /health with 200 (got ${answer##* })"
  fi
  # the database job must have reached the database as wallet_sync at least once
  for _ in $(seq 30); do
    echo "$answer" | grep -q '"job":"database","lastSuccessAt":"' && break
    sleep 1
    answer=$(http "http://$SYNC:3001/health")
  done
  echo "$answer" | grep -q '"job":"database","lastSuccessAt":"' || die "sync: the database job did not succeed: ${answer% *}"
  log "sync: /health ${answer##* } ${answer% *}"
  cleanup_check
  trap - EXIT
}

cmd=${1:-}
case "$cmd" in
  build)
    require_containerd_store
    sha=$(resolve_commit "${2:-origin/main}")
    main=$(git rev-parse origin/main)
    [ "$sha" = "$main" ] || log "note: $sha is not the head of origin/main ($main); publish will refuse it"
    tmp=$(mktemp -d)
    ctx=$tmp/src
    trap 'git worktree remove --force "$ctx" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
    # a clean checkout of exactly the commit, as actions/checkout gives it to the workflow; being a git checkout,
    # buildx records the repository and the commit (vcs:source, vcs:revision) in the provenance of the image
    git worktree add --detach "$ctx" "$sha" >/dev/null
    test -z "$(git -C "$ctx" status --porcelain)" || die "the checkout of $sha is not clean"
    docker buildx inspect "$BUILDER" >/dev/null 2>&1 || docker buildx create --name "$BUILDER" --driver docker-container >/dev/null
    log "building $IMAGE:$sha for $PLATFORM"
    # mode=max: docker/build-push-action records the full provenance for a public repository such as this one;
    # the label org.opencontainers.image.revision is the one the workflows set (the deploy gate compares it)
    docker buildx build --builder "$BUILDER" --platform "$PLATFORM" --provenance=mode=max \
      --label "org.opencontainers.image.revision=$sha" --tag "$IMAGE:$sha" --load "$ctx"
    git worktree remove --force "$ctx"
    rm -rf "$tmp"
    trap - EXIT
    check_image "$IMAGE:$sha" "$sha"
    id=$(docker image inspect "$IMAGE:$sha" --format '{{.Id}}')
    mkdir -p "$OUT"
    echo "$sha" > "$OUT/source-commit"
    echo "$id" > "$OUT/image-id"
    log "size: $(docker image ls "$IMAGE:$sha" --format '{{.Size}}') unpacked"
    log "checked: $IMAGE:$sha"
    log "image ID (the digest of the push of $sha): $id"
    echo "Next: bash scripts/release-image.sh publish $sha"
    ;;
  publish)
    require_containerd_store
    sha=$(resolve_commit "${2:?the commit that build checked}")
    main=$(git rev-parse origin/main)
    [ "$sha" = "$main" ] || die "latest publishes only the head of origin/main ($main), not $sha"
    if [ ! -f "$OUT/source-commit" ] || [ "$(cat "$OUT/source-commit")" != "$sha" ]; then die "run build for $sha first"; fi
    id=$(docker image inspect "$IMAGE:$sha" --format '{{.Id}}' 2>/dev/null) || die "no local image $IMAGE:$sha: run build first"
    [ "$id" = "$(cat "$OUT/image-id")" ] || die "the local image $IMAGE:$sha is not the one build checked"

    trap 'docker logout >/dev/null 2>&1 || true' EXIT
    if [ "${IMAGE%%/*}" = dfxswiss ]; then
      # no password and no token: Docker shows a one-time code; a person with write access to dfxswiss/wallet-api
      # opens https://login.docker.com/activate, checks the code and confirms
      docker login
    fi
    echo
    echo "About to publish:"
    echo "  $IMAGE:$sha   (image ID $id)"
    echo "  $IMAGE:$TAG   <- $IMAGE:$sha"
    read -r -p "Type the first 12 characters of the commit to publish: " answer
    [ "$answer" = "${sha:0:12}" ] || die "not confirmed; nothing published"

    log "pushing $IMAGE:$sha"
    docker push "$IMAGE:$sha"
    pushed=$(docker buildx imagetools inspect "$IMAGE:$sha" --format '{{json .Manifest}}' | jq -er '.digest')
    [ "$pushed" = "$id" ] || die "pushed digest $pushed differs from the checked image $id; latest not promoted"
    revision=$(docker buildx imagetools inspect "$IMAGE:$sha" --format '{{json .Provenance}}' |
      jq -r '[.. | objects | .["vcs:revision"]? // empty] | first // empty')
    [ "$revision" = "$sha" ] || die "the provenance of $IMAGE:$sha names commit '${revision}', not $sha; latest not promoted"
    log "provenance of $IMAGE:$sha names commit $revision"
    log "promoting $IMAGE:$TAG to $IMAGE:$sha"
    docker buildx imagetools create --tag "$IMAGE:$TAG" "$IMAGE:$sha"
    digest=$(docker buildx imagetools inspect "$IMAGE:$TAG" --format '{{json .Manifest}}' | jq -er '.digest')
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "digest of $IMAGE:$TAG is missing or malformed"
    [ "$digest" = "$pushed" ] || die "$IMAGE:$TAG has digest $digest, $IMAGE:$sha has $pushed: check the registry before deploying"
    log "published $IMAGE:$sha ($pushed)"
    log "published $IMAGE:$TAG ($digest)"
    echo "For the PRD stack: $IMAGE:$TAG@$digest"
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 1
    ;;
esac

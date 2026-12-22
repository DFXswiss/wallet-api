#!/bin/sh
set -eu

# Only in the test image of the Docker stage `e2e` (`docker build --target e2e`), never in a released image.
# `sync-hermetic` starts the hermetic sync service: the sync service with the Spark simulator, for isolated offline
# automated tests (test/support/sync-hermetic.ts). It refuses ENVIRONMENT=prd and a set SPARK_BREEZ_API_KEY.
# Every other command goes to the entrypoint of the released image unchanged.
if [ "${1:-}" = "sync-hermetic" ]; then
  exec node dist-e2e/test/support/sync-hermetic-main.js
fi

exec /entrypoint.sh "$@"

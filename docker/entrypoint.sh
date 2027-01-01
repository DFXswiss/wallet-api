#!/bin/sh
set -eu

# `sync` starts the sync service (docs/sync-migration-plan.md, step 1) from the same image: its own process and
# container, no migrations (wallet-api owns the schema), no HTTP API.
if [ "${1:-}" = "sync" ]; then
  exec node dist/sync/main.js
fi

node -e "require('./dist/config/environment').readWalletRuntimeConfig()"

# Migrations run with the owner of the schema. MIGRATION_DATABASE_URL lets the API itself run as the `wallet_api` role.
# The data source lets one container of a database run them at a time (src/database/migration-source.ts): a second one
# that starts together with it waits here and then finds nothing pending.
DATABASE_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}" node ./node_modules/typeorm/cli.js migration:run -d dist/data-source.js
exec node dist/main.js

# Sync service

The sync service (`wallet-sync`) is the only process of this repository that reaches providers and other programs
([architecture-rule.md](architecture-rule.md)). It fills the database; the endpoints of wallet-api only read it. This
document describes how it is built and run; the migration in steps is [sync-migration-plan.md](sync-migration-plan.md).

## Process

- Source in `src/sync/`, entry `src/sync/main.ts`. The same image as wallet-api, started with the command `sync`
  (`docker/entrypoint.sh`); its own container. It runs no migrations: wallet-api owns the schema.
- Endpoint code never imports `src/sync/`, and `src/sync/` holds every network client (`npm run check:architecture`).
- Jobs run in their own loops (`src/sync/job-runner.ts`): a run, then a pause of the job's interval; a run never
  overlaps itself, a failing job does not stop the others. Every run is written to `sync_job_state`.
- One instance per environment. Several instances would each keep their own Electrum subscriptions; they write the
  same rows idempotently, but the second one only costs load.

## Database roles

Two group roles without login (`src/database/database-roles.ts`). **They must exist before the migration
`SyncJobState` runs.** The migration creates them when the migrating user may create roles (superuser or
CREATEROLE). Otherwise it fails with `database role wallet_api is missing and <user> may not create it`, records
nothing, and wallet-api does not start: the infrastructure creates both roles first, then deploys. So the migration
never counts as done without its grants. The infrastructure also creates the login users as members, with their own
passwords:

```sql
CREATE ROLE wallet_api NOLOGIN;
CREATE ROLE wallet_sync NOLOGIN;
-- logins, passwords from the secret store:
CREATE ROLE <api login> LOGIN PASSWORD '...' IN ROLE wallet_api;
CREATE ROLE <sync login> LOGIN PASSWORD '...' IN ROLE wallet_sync;
```

| Role          | Reads               | Writes                                                                                   |
| ------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| `wallet_api`  | everything          | its own tables (`wallet_account`, `passkey_*`, `bitcoin_prepared_payment`), request rows |
| `wallet_sync` | the tables it syncs | `sync_job_state` and the synced rows (`price_quote`, `price_point`); nothing else        |

The grants make a write of the wrong side fail (`test/sync/schema.db-spec.ts`); a migrating user without CREATEROLE is
tested in `test/sync/roles.db-spec.ts`. The wallet-api container runs the migrations with `MIGRATION_DATABASE_URL` (the
schema owner) when it is set, so the API itself can run as `wallet_api`.

The database pool logs a broken idle connection (`database connection lost`) instead of ending the process; the next
query opens a new connection, and the `database` job reports the outage on `/health` meanwhile.

## Configuration

Environment variables only; nothing has a default that points at a server. Error messages name the variable, never its
value.

| Variable                   | Required | Meaning                                                                   |
| -------------------------- | -------- | ------------------------------------------------------------------------- |
| `ENVIRONMENT`              | yes      | `prd`, `stg`, `dev`, or `loc`                                             |
| `SYNC_DATABASE_URL`        | yes      | `postgres://` URL of a login in the role `wallet_sync`                    |
| `SYNC_HEALTH_HOST`         | no       | listen address of health and metrics, default `0.0.0.0`                   |
| `SYNC_HEALTH_PORT`         | no       | port of health and metrics, default `3001`                                |
| `SYNC_STALE_AFTER_SECONDS` | no       | a job without success this long (at least 3 intervals) is unhealthy, 120  |
| `WALLET_PRICE_URL`         | on `prd` | current BTC price, CoinGecko `simple/price` for `bitcoin` (chf, eur, usd) |
| `WALLET_PRICE_HISTORY_URL` | on `prd` | BTC series, CoinGecko `market_chart` template with `{currency}`, `{days}` |
| `WALLET_PRICE_HOSTS`       | with URL | comma-separated hosts both price URLs may name                            |

## Prices (step 4)

The sync service is the only process that asks the price source (`src/sync/prices/`). Both price URLs are set
together, HTTPS without credentials on a host of `WALLET_PRICE_HOSTS`; on `prd` the service does not start without
them, elsewhere it then keeps no prices and warns. Requests carry only the asset, the currency, and the period, never
customer data; they follow no redirect and have a time and size limit.

| Job                   | Interval | Writes                                                                  |
| --------------------- | -------- | ----------------------------------------------------------------------- |
| `price-quotes`        | 30 s     | `price_quote`: the price per currency, the source time, `synced_at`     |
| `price-history-1d`    | 2 min    | `price_point` of resolution `1d` for chf, eur, usd, replaced atomically |
| `price-history-1w`    | 5 min    | the same for `1w`                                                       |
| `price-history-1m/1y` | 20 min   | the same for `1m` and `1y`                                              |
| `price-history-all`   | 20 min   | the same for `all`                                                      |

Each table is read at least twice within its freshness limit (60 s for the price, 5 min, 15 min, and 1 h for the
series). A malformed answer stores nothing; a failing currency does not keep the others stale. wallet-api answers the
stored rows with their age (`syncedAt`, `ageSeconds`, `stale`, or `Last-Modified`), see README.md.

## Health and metrics

- `GET /health`: 200 `{"status":"ok","jobs":[...]}` while every job succeeded within its limit, else 503 with the
  same body. The container platform uses it; wallet-api does not call it, it may read `sync_job_state` instead.
- `GET /metrics`: Prometheus text. `wallet_sync_job_runs_total{job,result}`, `wallet_sync_job_duration_seconds`,
  `wallet_sync_job_last_success_timestamp_seconds`, `wallet_sync_job_lag_seconds`.

## Local run

```sh
docker compose up -d postgres
DATABASE_URL=postgres://wallet:wallet@127.0.0.1:5432/wallet npm run typeorm -- migration:run
docker compose --profile sync up -d --build wallet-sync
curl -s 127.0.0.1:3001/health
```

## Tests

Checks run as npm scripts on agent.dfx.swiss, not in GitHub Actions. `npm run test:sync` is required before every
merge (CONTRIBUTING.md).

- `npm test` runs the unit tests of `test/sync/` with the others, without a database.
- `npm run test:sync` runs them together with the database tests (`*.db-spec.ts`, the proof of the grants) and
  requires 100 % coverage of `src/sync/`, `src/database/`, and the sync migrations. It needs a Postgres server of its
  own: the tests wipe the database of `SYNC_TEST_DATABASE_URL` and drop and recreate the roles `wallet_api` and
  `wallet_sync` (roles belong to the server). Its user must be a superuser:

```sh
docker run -d --name wallet-sync-test -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet \
  -e POSTGRES_DB=wallet_sync_test -p 127.0.0.1:55432:5432 postgres:16
SYNC_TEST_DATABASE_URL=postgres://wallet:wallet@127.0.0.1:55432/wallet_sync_test npm run test:sync
```

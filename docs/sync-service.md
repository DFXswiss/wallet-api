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
- One instance per environment. The Bitcoin jobs keep one Electrum connection with its subscriptions per process; a
  second instance would write the same rows again (the writes are idempotent) and only double the load. There is no
  leader election between instances.

## Database roles

Two group roles without login, created by the migrations when the migrating user may create roles
(`src/database/database-roles.ts`); otherwise the infrastructure creates them first. The infrastructure creates the
login users as members, with their own passwords.

| Role          | Reads               | Writes                                                                                   |
| ------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| `wallet_api`  | everything          | its own tables (`wallet_account`, `passkey_*`, `bitcoin_prepared_payment`), request rows |
| `wallet_sync` | the tables it syncs | `sync_job_state` and the synced rows; nothing of the endpoints' own tables               |

The grants make a write of the wrong side fail (`test/sync/schema.db-spec.ts`). The wallet-api container runs the
migrations with `MIGRATION_DATABASE_URL` (the schema owner) when it is set, so the API itself can run as `wallet_api`.

## Configuration

Environment variables only; nothing has a default that points at a server. Error messages name the variable, never its
value.

| Variable                   | Required | Meaning                                                                  |
| -------------------------- | -------- | ------------------------------------------------------------------------ |
| `ENVIRONMENT`              | yes      | `prd`, `stg`, `dev`, or `loc`                                            |
| `SYNC_DATABASE_URL`        | yes      | `postgres://` URL of a login in the role `wallet_sync`                   |
| `SYNC_HEALTH_HOST`         | no       | listen address of health and metrics, default `0.0.0.0`                  |
| `SYNC_HEALTH_PORT`         | no       | port of health and metrics, default `3001`                               |
| `SYNC_STALE_AFTER_SECONDS` | no       | a job without success this long (at least 3 intervals) is unhealthy, 120 |

Bitcoin (step 2). `SYNC_BITCOIN_BLOCKCHAINS` lists the blockchains to sync; per blockchain the variables are named
`SYNC_<BLOCKCHAIN>_...` in upper case, for example `SYNC_BITCOINREGTEST_ELECTRUM_URL`.

| Variable                                | Required          | Meaning                                                                        |
| --------------------------------------- | ----------------- | ------------------------------------------------------------------------------ |
| `SYNC_BITCOIN_BLOCKCHAINS`              | no                | comma-separated: `Bitcoin`, `BitcoinTestnet4`, `BitcoinRegtest` (not on `prd`) |
| `SYNC_<BLOCKCHAIN>_ELECTRUM_URL`        | per blockchain    | `tcp://host:port` of the Electrum server (romanz/electrs)                      |
| `SYNC_<BLOCKCHAIN>_RPC_URL`             | per blockchain    | `http(s)://host:port` of Bitcoin Core, without credentials                     |
| `SYNC_<BLOCKCHAIN>_RPC_USER`            | or the cookie     | the sync service's own RPC user                                                |
| `SYNC_<BLOCKCHAIN>_RPC_PASSWORD`        | with the user     | its password                                                                   |
| `SYNC_<BLOCKCHAIN>_RPC_COOKIE_FILE`     | or user, password | the node's cookie file (local regtest)                                         |
| `SYNC_BITCOIN_GAP_LIMIT`                | no                | unused addresses after the last used one, per chain, default 20                |
| `SYNC_BITCOIN_REORG_DEPTH`              | no                | newest blocks compared for a reorg on every tip run, default 100               |
| `SYNC_BITCOIN_TIP_INTERVAL_SECONDS`     | no                | tip and reorg check, default 5                                                 |
| `SYNC_BITCOIN_FEE_INTERVAL_SECONDS`     | no                | fee estimates, default 60                                                      |
| `SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS` | no                | address work besides notifications, default 5                                  |

On `prd` the sync service refuses to start when an Electrum or RPC host is, or resolves to, a public internet address
(`src/sync/bitcoin/endpoint-guard.ts`): it talks only to DFX's own servers and has no list of public ones.

## Bitcoin

Per blockchain one Electrum connection and one Bitcoin Core RPC client (`src/sync/bitcoin/`), and three jobs:
`bitcoin.<blockchain>.tip`, `.fees`, and `.addresses`.

- **Bitcoin Core RPC**, only `getblockchaininfo` (tip) and `estimatesmartfee` (fees); `sendrawtransaction` follows with
  the broadcaster in step 6. The node's `rpcwhitelist` for the sync service's user is exactly these three methods. The
  sync refuses a node that runs another chain than the configured one.
- **Electrum**, one TCP connection: `server.version`, then `server.ping` as keep-alive and
  `blockchain.headers.subscribe`. A lost connection is opened again with exponential backoff; every known scripthash is
  subscribed again, and each status hash is compared with the stored one (`btc_watched_address.electrum_status`).
  Only addresses whose status changed are read again.
- **Addresses.** A new or changed address is read with `blockchain.scripthash.get_history` and `.listunspent`; missing
  transactions with `blockchain.transaction.get` (they are also the previous transactions of the PSBT's
  `nonWitnessUtxo`). One database transaction writes `btc_transaction` (without witness), `btc_address_transaction`
  (received and sent per address), `btc_utxo` (an output spent by an unconfirmed transaction stays, with
  `spent_by_txid`), and the status and balances of the address. A mempool transaction that no address shows any more is
  marked `dropped`. An address that failed is tried again on the next run.
- **Blocks and reorgs.** `btc_block` keeps hash and time per height: the newest `SYNC_BITCOIN_REORG_DEPTH` blocks
  (from `blockchain.block.headers`) and the heights of the transactions (from `blockchain.block.header`). On every tip
  run the stored hashes are compared with the server's headers from the top down; on a mismatch everything above the
  fork point is rolled back in one transaction (blocks deleted; transactions, address rows, and outputs back to
  unconfirmed) and the affected addresses are read again.
- **Gap limit.** `btc_wallet_descriptor` holds the public BIP-84 account descriptors
  (`wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)`, checksum checked when present, a private key refused). The
  sync derives receive (`/0/*`) and change (`/1/*`) addresses until `gap_limit` (or `SYNC_BITCOIN_GAP_LIMIT`) unused
  ones follow the last used one, and sets `scanned_at` once all of them are synced. An address wallet-api added before
  is linked to its descriptor.
- Tip and address work of a blockchain never run at the same time, so a rollback never interleaves with an address
  write.

## Health and metrics

- `GET /health`: 200 `{"status":"ok","jobs":[...]}` while every job succeeded within its limit, else 503 with the
  same body. The container platform uses it; wallet-api does not call it, it may read `sync_job_state` instead.
- `GET /metrics`: Prometheus text. `wallet_sync_job_runs_total{job,result}`, `wallet_sync_job_duration_seconds`,
  `wallet_sync_job_last_success_timestamp_seconds`, `wallet_sync_job_lag_seconds`; for Bitcoin
  `wallet_sync_bitcoin_tip_height{blockchain,source}` (`node`, `electrum`), `wallet_sync_bitcoin_electrum_lag_blocks`,
  `wallet_sync_bitcoin_reorgs_total`, `wallet_sync_bitcoin_watched_addresses`, `wallet_sync_bitcoin_address_syncs_total`,
  `wallet_sync_bitcoin_derived_addresses_total`, `wallet_sync_electrum_connected`, `wallet_sync_electrum_connects_total`,
  `wallet_sync_electrum_disconnects_total`, `wallet_sync_electrum_subscriptions`.

## Local run

The regtest chain of `docker-compose.yml` is Bitcoin Core and romanz/electrs, the same programs and protocols as on STG
and PRD. electrs 0.12 reads blocks over Bitcoin Core's REST interface (`rest/blockpart`), which needs Bitcoin Core 31 or
newer.

```sh
docker compose up -d postgres
DATABASE_URL=postgres://wallet:wallet@127.0.0.1:5432/wallet npm run typeorm -- migration:run
npm run regtest:up
docker compose --profile sync --profile regtest up -d --build wallet-sync
curl -s 127.0.0.1:3001/health
```

## Tests

Checks run as npm scripts on agent.dfx.swiss, not in GitHub Actions.

- `npm test` runs the unit tests of `test/sync/` with the others, without a database.
- `npm run test:sync` runs them together with the database tests (`*.db-spec.ts`) and requires 100 % coverage of
  `src/sync/`, `src/database/`, and the sync migrations. It needs a Postgres database that it wipes:

```sh
docker run -d --name wallet-sync-test -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet \
  -e POSTGRES_DB=wallet_sync_test -p 127.0.0.1:55432:5432 postgres:16
SYNC_TEST_DATABASE_URL=postgres://wallet:wallet@127.0.0.1:55432/wallet_sync_test npm run test:sync
```

The Bitcoin tests of `test:sync` run against an Electrum mock (`test/sync/support/electrum-mock.ts`, a TCP server) and
the real database, as the role `wallet_sync`: subscriptions, history, unspent outputs, spends, dropped transactions,
the gap limit, reorgs, and reconnects.

- `npm run test:sync:regtest` is the integration test against the regtest chain (`npm run regtest:up` first, the same
  `SYNC_TEST_DATABASE_URL`): payments in the mempool and in blocks, a spend, the gap limit, a reorg with
  `invalidateblock`, and an electrs restart. `npm run regtest:down` removes the chain.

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

Two group roles without login (`src/database/database-roles.ts`). **They must exist before the migration
`SyncJobState` runs.** The migration creates them when the migrating user may create roles (superuser or
CREATEROLE). Otherwise it fails with `database role wallet_api is missing and <user> may not create it`, records
nothing, and wallet-api does not start: the infrastructure creates both roles first, then deploys. So the migrations
never count as done without their grants. The infrastructure also creates the login users as members, with their own
passwords:

```sql
CREATE ROLE wallet_api NOLOGIN;
CREATE ROLE wallet_sync NOLOGIN;
-- logins, passwords from the secret store:
CREATE ROLE <api login> LOGIN PASSWORD '...' IN ROLE wallet_api;
CREATE ROLE <sync login> LOGIN PASSWORD '...' IN ROLE wallet_sync;
```

| Role          | Reads               | Writes                                                                                              |
| ------------- | ------------------- | --------------------------------------------------------------------------------------------------- |
| `wallet_api`  | everything          | its own tables (`wallet_account`, `passkey_*`, `bitcoin_prepared_payment`), request rows            |
| `wallet_sync` | the tables it syncs | `sync_job_state` and the synced rows (Bitcoin, `price_quote`, `price_point`); nothing of the others |

The grants make a write of the wrong side fail (`test/sync/schema.db-spec.ts`, `test/sync/prices.db-spec.ts`); a
migrating user without CREATEROLE is tested in `test/sync/roles.db-spec.ts`. The wallet-api container runs the
migrations with `MIGRATION_DATABASE_URL` (the schema owner) when it is set, so the API itself can run as `wallet_api`.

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

Bitcoin (step 2). `SYNC_BITCOIN_BLOCKCHAINS` lists the blockchains to sync; per blockchain the variables are named
`SYNC_<BLOCKCHAIN>_...` in upper case, for example `SYNC_BITCOINREGTEST_ELECTRUM_URL`.

| Variable                                  | Required       | Meaning                                                                          |
| ----------------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `SYNC_BITCOIN_BLOCKCHAINS`                | no             | comma-separated: `Bitcoin`, `BitcoinTestnet4`, `BitcoinRegtest` (not on `prd`)   |
| `SYNC_<BLOCKCHAIN>_ELECTRUM_URL`          | per blockchain | `tcp://host:port` of the Electrum server (romanz/electrs), the only chain source |
| `SYNC_BITCOIN_GAP_LIMIT`                  | no             | unused addresses after the last used one, per chain, default 20                  |
| `SYNC_BITCOIN_REORG_DEPTH`                | no             | newest blocks compared for a reorg on every tip run, default 100                 |
| `SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS`       | no             | `/health` is `degraded` while the index is more blocks behind its node, 2        |
| `SYNC_BITCOIN_TIP_INTERVAL_SECONDS`       | no             | tip and reorg check, default 5                                                   |
| `SYNC_BITCOIN_FEE_INTERVAL_SECONDS`       | no             | fee estimates, default 60                                                        |
| `SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS`   | no             | address work besides notifications, default 5                                    |
| `SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS` | no             | broadcaster run besides the `NOTIFY` of wallet-api, default 5                    |

On `prd` the sync service refuses to start when the Electrum host is, or resolves to, a public internet address
(`src/sync/bitcoin/endpoint-guard.ts`): it talks only to DFX's own index (a private address or a local tunnel
endpoint) and has no list of public servers.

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

## Bitcoin

Per blockchain one Electrum connection (`src/sync/bitcoin/`) and four jobs: `bitcoin.<blockchain>.tip`, `.fees`,
`.addresses`, and `.broadcast`. **Electrum is the only chain source** (owner decision of 2026-12-01): the sync service has no RPC access
to Bitcoin Core, no `rpcauth` user, and no port of the node. electrs answers everything; fees, verbose transactions,
and broadcasts it passes on to its node with its own cookie. The methods used are listed in `ELECTRUM_METHODS`
(`src/sync/bitcoin/bitcoin-chain-sync.ts`).

- **Electrum**, one TCP connection: `server.version`, then the genesis header (`blockchain.block.header` at height 0)
  must be the configured network's, on every connect; a server of another chain is never used, so no job writes
  anything from it. Then `blockchain.headers.subscribe` and `server.ping` as keep-alive. A lost connection is opened
  again with exponential backoff; every wanted scripthash is subscribed again, and each status hash is compared with
  the stored one (`btc_watched_address.electrum_status`). Only addresses whose status changed are read again. A
  scripthash counts as subscribed only once the server confirmed it on the current connection; a failed subscription
  fails the address run (it is tried again on the next), and a failed resubscription after a connect counts as a lost
  connection (closed and opened again, with growing backoff).
- **Tip and node height.** `btc_chain_tip` holds the tip of the index (`height`, `hash`) and the height of its node
  (`node_height`). Electrum has no method for the node's height, so it is measured through electrs: the coinbase of
  the index tip (`blockchain.transaction.id_from_pos`) is read verbose (`blockchain.transaction.get`, which electrs
  answers with the node's `getrawtransaction`); its `confirmations` minus 1 is the lag of the index behind the node.
  When this cannot be measured, `node_height` is null.
- **Fees.** `blockchain.estimatefee` per target (1, 2, 3, 6, 12, 24, 144, 504, 1008 blocks), stored in sat/vB in
  `btc_fee_estimate`; targets the node cannot estimate yet (answer -1) are left out.
- **Broadcast** (step 6, `src/sync/bitcoin/bitcoin-broadcaster.ts`). `submit` of wallet-api writes the signed
  transaction to `btc_outgoing_transaction` (status `queued`) and sends `NOTIFY btc_outgoing, '<blockchain>'`. One
  `LISTEN` connection of the sync service (`src/sync/database-listener.ts`, reconnects with backoff) wakes the job
  `.broadcast`; the job also runs every `SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS`, and once after every connect of the
  listener, so a lost notification only delays. Each run:
  1. lets the status follow the chain sync (`btc_transaction`): in a block is `confirmed` (with the block's height and
     time, whatever the status was), in the mempool is `broadcast`; a confirmed transaction that a reorg took out of
     every block goes back to `broadcast` and is sent again, and so is a broadcast one the chain sync saw dropped;
  2. takes the due rows one by one (`FOR UPDATE SKIP LOCKED`, the attempt and its result in one database transaction,
     so a crash leaves the row due) and sends each with `blockchain.transaction.broadcast`: the txid back, or "already
     in the mempool / in the chain", is `broadcast`; a reason of the node for a transaction it will not take (spent
     inputs, conflict, fee too low, non-standard) is `rejected` with the reason in `last_error`; anything else (no
     connection, timeout, a passing state of the node) stays `queued` with `attempts` and `next_attempt_at` (backoff 5 s
     doubling up to 5 min); a row never accepted within 24 h is `failed`. A broadcast row that the chain sync does not
     see is sent again every 10 min.
     The sync service writes only the status columns of the outbox; wallet-api only inserts (`test/send/` checks the
     grants).
- **Addresses.** A new or changed address is read with `blockchain.scripthash.get_history` and `.listunspent`; missing
  transactions with `blockchain.transaction.get` (they are also the previous transactions of the PSBT's
  `nonWitnessUtxo`). One database transaction writes `btc_transaction` (without witness), `btc_address_transaction`
  (received and sent per address), `btc_utxo` (an output spent by an unconfirmed transaction stays, with
  `spent_by_txid`), and the status and balances of the address. A mempool transaction that no address shows any more is
  marked `dropped`. An address that failed is tried again on the next run. A row that is no address of the
  blockchain's network is marked `error` (`not an address of <blockchain>`, no scripthash), left out, and not tried
  again; it never stops the other addresses.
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

- `GET /health`, body `{"status":...,"jobs":[...],"checks":[...]}`:
  - `unhealthy` (503) while a job has not succeeded within its limit, for example while Electrum is unreachable;
  - `degraded` (200) while a check is not ok: per blockchain `bitcoin.<blockchain>.index` with `indexHeight`,
    `nodeHeight`, and `lagBlocks`, degraded while the index is more than `SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS` (2) behind
    its node, while the lag cannot be measured, while the Electrum connection is down (at once), and before the first
    tip run after a connect; this is the state while electrs catches up after its first index;
  - `ok` (200) otherwise.

  The container platform uses it; wallet-api does not call it. The endpoints see the same state in the database:
  `btc_chain_tip.height` against `node_height`, and `synced_at` of the rows; from step 3 they answer with `syncedAt`
  and `complete: false` while the index is behind.

- `GET /metrics`: Prometheus text. `wallet_sync_job_runs_total{job,result}`, `wallet_sync_job_duration_seconds`,
  `wallet_sync_job_last_success_timestamp_seconds`, `wallet_sync_job_lag_seconds`; for Bitcoin
  `wallet_sync_bitcoin_tip_height{blockchain,source}` (`node`, `electrum`), `wallet_sync_bitcoin_index_lag_blocks`,
  `wallet_sync_bitcoin_reorgs_total`, `wallet_sync_bitcoin_watched_addresses`, `wallet_sync_bitcoin_address_syncs_total`,
  `wallet_sync_bitcoin_derived_addresses_total`, `wallet_sync_electrum_connected`, `wallet_sync_electrum_connects_total`,
  `wallet_sync_electrum_disconnects_total`, `wallet_sync_electrum_subscriptions`; for the broadcaster
  `wallet_sync_bitcoin_broadcasts_total{blockchain,result}` (`broadcast`, `known`, `rejected`, `retry`, `failed`),
  `wallet_sync_bitcoin_outgoing{blockchain,status}` (`queued`, `broadcast`),
  `wallet_sync_bitcoin_outgoing_changes_total{blockchain,change}`, and `wallet_sync_database_listening`. The lag of
  the job `.broadcast` is the age of the oldest queued transaction.

## Local run

The regtest chain of `docker-compose.yml` is Bitcoin Core and romanz/electrs v0.12.1, the same programs and versions as
on dfxnode, and the sync container reaches only electrs, as on PRD. electrs 0.12 reads blocks over Bitcoin Core's REST
interface (`rest/blockpart`), which needs Bitcoin Core 31 or newer.

```sh
docker compose up -d postgres
DATABASE_URL=postgres://wallet:wallet@127.0.0.1:5432/wallet npm run typeorm -- migration:run
npm run regtest:up
docker compose --profile sync --profile regtest up -d --build wallet-sync
curl -s 127.0.0.1:3001/health
```

## Tests

Checks run as npm scripts on agent.dfx.swiss, not in GitHub Actions. `npm run test:sync` is required before every
merge (CONTRIBUTING.md).

- `npm test` runs the unit tests of `test/sync/` with the others, without a database.
- `npm run test:sync` runs them together with the database tests (`*.db-spec.ts`, the proof of the grants) and
  requires 100 % coverage of `src/sync/`, `src/database/`, the sync migrations, the endpoint side of sending
  (`src/bitcoin/bitcoin-send.*`, tests in `test/send/`, as the role `wallet_api`), the database read routes
  (`src/bitcoin/chain/`, tests in `test/chain/`), and the price routes (`src/prices/`). It needs a Postgres server of its own: the tests wipe the database of `SYNC_TEST_DATABASE_URL` and
  drop and recreate the roles `wallet_api` and `wallet_sync` (roles belong to the server). Its user must be a
  superuser:

```sh
docker run -d --name wallet-sync-test -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet \
  -e POSTGRES_DB=wallet_sync_test -p 127.0.0.1:55432:5432 postgres:16
SYNC_TEST_DATABASE_URL=postgres://wallet:wallet@127.0.0.1:55432/wallet_sync_test npm run test:sync
```

The Bitcoin tests of `test:sync` run against an Electrum mock (`test/sync/support/electrum-mock.ts`, a TCP server) and
the real database, as the role `wallet_sync`: tip, node height and lag (`degraded`), the network check, fees,
subscriptions, history, unspent outputs, spends, dropped transactions, the gap limit, reorgs, and reconnects.

- `npm run test:sync:regtest` is the integration test against the regtest chain (`npm run regtest:up` first, the same
  `SYNC_TEST_DATABASE_URL`): the tip and the node height through electrs, `/health` ok, fees, payments in the mempool
  and in blocks, a spend sent with `blockchain.transaction.broadcast`, the gap limit, a reorg with `invalidateblock`,
  and an electrs restart. `bitcoin-send.regtest-spec.ts` sends through the database end to end (step 6): prepare as
  the role `wallet_api` from the synced outputs, the device's signature, submit, the broadcaster over electrs (200
  within 5 s), the confirmation, a reorg that takes it out of its block and back, a double spend (422
  `BroadcastRejected`), a payment queued while electrs is down, and one queued while the sync service is stopped.
  `npm run regtest:down` removes the chain.

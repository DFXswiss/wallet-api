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
- One instance per environment. The Bitcoin jobs keep their Electrum connections with their subscriptions per process; a
  second instance would write the same rows again (the writes are idempotent) and only double the load. There is no
  leader election between instances.

**Hard rule on events.** An event the user sees has to come in as an event and be passed on at once; the interval of a
job may only be the safety net beside it
([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). Today
the sync service has these event paths: the subscriptions of the Bitcoin sync (addresses and new blocks), the
subscriptions to the new blocks of the EVM networks, the event stream of the Spark operators ("Events of the operators"),
the `NOTIFY` of wallet-api for Waystone work and the block watch of its node (section "Events of the Waystone jobs"),
and the `NOTIFY` of wallet-api for a queued Bitcoin payment (it wakes the broadcaster and the OpenCryptoPay hand-over),
an LNURL lookup, an OpenCryptoPay payment, a Spark session, a Spark receive request, a Spark send (new or renewed, and
its signature, confirmation or refusal), a Spark refresh, the device's answer to a Spark sign request, an EVM address
that is new or requested, a prepared EVM payment (`evm_prepare`), a submitted one (`evm_outgoing`), the reload of an
asset's price, and a reload of the balances; and the `NOTIFY`s of the database that wake the address job (a newly
requested address), `.keys`, `.gaps` and `.releases`. The sections below describe the intervals as they are today. These
paths are defects against the rule, to be repaired and never copied:

- jobs whose interval is the only or the usual way an event comes in: `dfx.links`, `history.match` (except after a run of
  `dfx.links` that ended a link or saved its history, or a change of the balance or a payment of a Spark wallet; both
  request it at once; and except for a swap through DFX, whose payment, receipt and transaction of DFX wake it with a
  `NOTIFY` in the transaction of their write, section "DFX history"), `dfx.fiat-balances`, `dfx.fiat-rates`, the prices,
  the portfolio (except after such a change of a Spark wallet, which requests it at once, and after a change of a
  Waystone balance, which wakes it with a `NOTIFY` in the transaction of its write, section "Portfolio"), the Bitcoin
  fees and `spark.address`;
- the final refusal of a Waystone transaction by the block producer, whose queue announces nothing (section "Events of the
  Waystone jobs");
- the end of a claim that another wallet with the same seed makes: no source announces it, so only the next comparison or
  the job `spark.incoming` finds it. The rule for this case is an event; none was found, so it is open under point 7
  of the rule ("End of a claim by another wallet with the same seed" lists the places looked at);
- every change of a Spark wallet while `SPARK_STORAGE` is a directory: the operators offer the events, but the service
  cannot read the session their stream needs, so only `spark.sync` finds a change ("Without a stream");
- the status of an outgoing Bitcoin payment, which follows a change of the chain only with the next run of the
  broadcaster;
- the history row of an internal EVM transfer (coins a contract moves inside a call), whose source sends no
  event to this service: the provider's index is asked for it again with later blocks, after a pause of 2 s to 2 min,
  while the balance follows its block. Whether that stands is an open decision in DFXswiss/wallet-api#457
  ([evm-foundation.md](evm-foundation.md), section 7);
- every safety net that picks up a lost event without logging that the event path failed (`.addresses`, `.broadcast`,
  `.keys`, `.gaps` and `.releases` log it: `src/sync/woken-job.ts`).

The pull request that repairs a path removes it from this list. Of the Waystone job only its blocks and its payments
still wait for the interval: a `NOTIFY` of wallet-api wakes it for a new welcome grant (section "Welcome grant", "Event
path").

The modules that take a `NOTIFY` do it over a `LISTEN` connection (`src/sync/database-listener.ts`). A lost one is logged
(`database listener lost`) and opened again with backoff, 1 s to 30 s, and every handler runs once after each connect.
A connection that answers no `SELECT 1` within 10 s, sent every 30 s, counts as lost, so a half-open one is noticed too
(`test/sync/database-listener.spec.ts`).

One source provably sends no event, the exception that point 7 of the rule describes. It is no defect of this service,
and the owner decides on it with the pull request that brings it:

- **Source:** the public asset list of the DFX API, `GET /v1/asset?blockchains=…`, which the job `dfx.swap-assets` reads
  (section "Swap assets").
- **Evidence:** DFXswiss/backend at commit `0eafa09d6c33459ef68564cf024ca89fb60e8111`. The asset controller has two
  routes, the read `GET /asset` and the change by an administrator `PUT /asset/:id`, and no stream
  (`src/shared/models/asset/asset.controller.ts:28-62`). A change only saves the row and clears the cache of the
  process (`src/shared/models/asset/asset.service.ts:21-30`). No route of the whole API is a server-sent event stream
  (no `@Sse` under `src/`), its only WebSocket is the one of the payment link devices
  (`src/subdomains/core/payment-link/controllers/payment-link.gateway.ts:47`, path `/v1/paymentLink`), and its webhooks
  are `Payment`, `KycChanged`, `KycFailed` and `AccountChanged` only
  (`src/subdomains/generic/user/services/webhook/dto/webhook.dto.ts:3-8`).
- **Fastest way that remains:** the read every five minutes (`SWAP_ASSETS_INTERVAL_MS`). Each change it finds is logged
  (`swap asset list changed, found by the periodic read: the DFX API sends no event for it`) and goes on as an event at
  once: the database notifies wallet-api in the transaction of the write, and the live stream sends the kind
  `swapAssets` (README.md, "Live events").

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

| Role          | Reads                                                                                                        | Writes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wallet_api`  | all except the sync service's own `btc_probe_turn`, `evm_block`, `price_request_day`, `price_source_request` | its own tables (`wallet_account`, `passkey_*`, `bitcoin_prepared_payment`, `evm_account_address`, `evm_prepared_payment`), request rows, the DFX link (`dfx_link`)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `wallet_sync` | the tables it syncs, and `account_wallet_address` (the fixed wallet addresses it keeps)                      | `sync_job_state`, the synced rows (Bitcoin, `price_*` but `price_source` (`price_tick`: insert only), `fiat_*`), the pre-computed portfolio (`portfolio_*`), the DFX history (`dfx_transaction`, `wallet_history_entry`, `wallet_history_swap_entry`, `wallet_history_state`, the sync columns of `dfx_link`), the EVM networks (`evm_chain_head`, `evm_fee`, `evm_address`, `evm_balance`, `evm_transaction`, `evm_transfer`, the estimates and the state of the payments), the key, sync state and balances of `account_wallet_address` and its own `btc_probe_turn` and `evm_block`; the exceptions below. |

The central asset registry (`wallet_network`, `wallet_asset`, `wallet_asset_identity`, `wallet_registry_state`,
README.md "Assets") is written by migrations only: `wallet_api` may only read it, and so may `wallet_sync` for the token
contracts of the EVM networks, without `wallet_asset_identity` (migration `1799531400000-EvmChain`).
The list of the priced assets (`price_source`, [asset-prices.md](asset-prices.md)) is written by migrations only as
well, and both roles may read it. `price_request_day` and `price_source_request`, the count and the record of its
requests to the price source, are the sync service's alone; from the record it never deletes.

The chain head and the fees of the EVM networks (`evm_chain_head`, `evm_fee`) are written only by the sync service and
read by wallet-api; its checkpoints (`evm_block`) are the sync service's alone (`test/sync/evm/evm-store.db-spec.ts`).
So are the writes of the account data (`evm_address`, `evm_balance`, `evm_transaction`, `evm_transfer`), which wallet-api
reads. The address of an account and the time of its last request (`evm_account_address`) are written by wallet-api and
read by the sync service (migration `1799541600000-EvmAccounts`, `test/sync/evm/evm-accounts.db-spec.ts`).
The payments (`evm_prepared_payment`, `evm_outgoing_transaction`, migration `1799580060000-EvmPayments`) are inserted by
wallet-api, which may change only the times of their end and submit; the sync service may write only the estimate and what
became of a sent one (`test/sync/evm/evm-payments.db-spec.ts`).
So is the contract state of the feature `dEUROFrankencoin` (`frankencoin_state`, `deuro_savings_state`, migration
`1799553700000-DeuroFrankencoinState`), which wallet-api only reads (`test/sync/evm/deuro-frankencoin-store.db-spec.ts`).
So is its state per address (`deuro_frankencoin_account`, `deuro_savings_account`, migration
`1799561200000-DeuroFrankencoinAccount`, `test/sync/evm/deuro-frankencoin-accounts-store.db-spec.ts`).
A reload of that state is a request row of wallet-api (`deuro_frankencoin_reload`, migration
`1799555000000-DeuroFrankencoinReload`). wallet-api may write only its `requested_at`, the sync service only its `done_at`,
the end of the reload; a trigger clears `done_at` with every accepted request, so wallet-api cannot report a reload as
done. The same trigger counts the requests of the last 60 seconds in `accepted_at`, which neither role may write, and
skips the write of an account that has used its budget. Any other request gets a time of its own from it, without waiting
for another account (migration `1799562000000-DeuroFrankencoinReloadTime`), and an ID that no other request ever gets
(`request_id`, which neither role may write, migration `1799577000000-DeuroFrankencoinReloadId`). A reload of the
balances is a request row of the same form, without that ID, in a table of its own (`balance_reload`, migration
`1799561600000-BalanceReload`, `test/balance-reload.db-spec.ts`), with the same rights of both roles.
The reload of an asset's price follows the same split (`asset_reload`, migration `1799561500000-AssetReload`,
`test/sync/asset-reload.db-spec.ts`): wallet-api writes what it asks for, the sync service `done_at`, `result` and
`reason`, and the trigger the rest, also the `request_id` that names a request to the job.

The DFX history (below) follows the same split: wallet-api writes `dfx_link` (link, relink, unlink), the sync service
its sync columns and the credential's deletion, and only the sync service writes `dfx_transaction`,
`wallet_history_entry`, and `wallet_history_state` (`test/sync/dfx/dfx-history.db-spec.ts` checks the grants). The
fiat balances (`fiat_sync_state`, `fiat_balance`, `fiat_balance_movement`) are written only by the sync service and
read by wallet-api (`test/sync/dfx/dfx-fiat.db-spec.ts`). So are the assets of the swap through DFX (`dfx_swap_asset`,
`dfx_swap_asset_state`, section "Swap assets") and the history with the swaps of the wallet
(`wallet_history_swap_entry`; `test/sync/dfx-swap-migration.db-spec.ts`).

The sync service also deletes expired requested addresses (`btc_watched_address` without descriptor) and their expired
requests (`btc_address_request`), except those of a wallet's fixed addresses (`account_wallet_address`, which it may
read, and whose keys and sync state it writes). To extend the gap of an `xpub` wallet (below, "Gaps of wallets") it does
what a request of wallet-api does: it reads the registrations of `account_wallet`, inserts wallet addresses and
requests, renews request times, and ends prepared payments of other accounts (`expires_at` alone) from an address that
belongs to a bound key, as after a proof (below, "Payments from a bound key"). It alone updates the mark `extend_at` of
a wallet. Both services insert the work of that job (`account_gap_work`) and of the address job
(`address_request_work`), wallet-api alone the work of a proof and of the removal of a bound wallet (`key_release_work`),
and the sync service alone deletes all of it. Else wallet-api inserts requests and renews their times only, and detaches the watch row of a fixed wallet
address from the descriptors of an imported seed it deletes (an expired request starts again with a new
`first_requested_at`, except the kept request of a fixed address of the account's own wallet). wallet-api records the
owner of an address once, the account whose submit of a signed spend of it passed the signature check first
(`btc_address_owner`); the sync service only reads it, and nobody changes or deletes it. The proof of a device account
(README.md, "Hardware wallets") writes no owner: the binding of its key (`account_wallet_binding`) goes ahead of the
owner of an address while it stands. Which key derives an address (`account_key_address`) both services insert when they
derive one, and nobody changes or deletes it: it survives the expiry of the address, the descriptor, and the wallet. The
one-time migration `ProvenAddressOwner1798480000000` deleted the owner rows of the earlier rule (the first account that
asked) unless a transaction of their account that spends from the address has the status `broadcast` or `confirmed`
(`btc_outgoing_transaction`). These statuses follow the txid, not the stored witness: the broadcaster counts the node's
"already known" answers as broadcast, and the chain sync sets them when a transaction with that txid is seen. A kept row
therefore shows only that a transaction with that txid, validly signed by the address key, reached the network: a row
queued before submit verified signatures, with a junk witness and the txid of a transaction the key holder sent
elsewhere, is kept as well (the same limit as the copy case, README, `POST prepare`, "What remains"). The owner decides
over a descriptor of another account that derives the address: prepare, `account`, and `balance-history` treat such an
address as no address of that descriptor, also while its row stays linked (an owner whose signed submit came after the
gap extension linked the address; wallet-api may update `last_requested_at`, `descriptor_id`, `chain`, and
`derivation_index` of `btc_watched_address`. The database allows any value in the last three columns: only the code of
wallet-api limits them to null, which it sets only for the fixed wallet addresses of an imported seed it deletes, so it
does not unlink such a row and never links one). The last turn of each account on probation (`btc_probe_turn`, below) is
the sync service's alone; wallet-api has no access to it.

**Deploy condition of `ProvenAddressOwner1798480000000`.** The migration runs once, when the first container of the new
image starts (`docker/entrypoint.sh`, before the API listens). Every API container of an earlier image must be stopped
before it runs, and none may serve requests afterwards: replace the API container, with no overlap of an old and a new
instance. An old container still writes an owner row for every address that `account`, `balance-history`, or
`prepare` names first, and the new code treats such a row as an owner like any other, for good: a squat written in that
window locks the key holder out of prepare until the row is removed by hand, and an address an account only asked for
in that window is that account's. If old and new containers did overlap, run the first statement of the migration (the
`DELETE` of the owner rows that no `broadcast` or `confirmed` transaction of their account backs) once more after the
last old container stopped. It deletes every owner row that no `broadcast` or `confirmed` transaction of its account
backs, also a signature-verified claim of the new code whose payment is still queued or was refused (`rejected`,
`failed`); such an address is claimed again by its holder's next submit, and meanwhile a descriptor of another account
can take it.

**Rollout of `DeviceAccounts1799470000000` and `DeviceAccountIndexes1799578200000`.** The first migration changes the
catalog alone: it takes its table locks together, for at most 200 ms per table and attempt, and gives all of them back
when it does not get one, so the services running beside it never wait behind it for long (`lockTables`,
`src/database/migration-steps.ts`). When a table stays locked for the 600 attempts, the migration fails without a
change, and the next start runs it again. The second one leaves the transaction of the run: it builds the indexes with
`CREATE INDEX CONCURRENTLY`, validates the checks, and reads the rows from before in batches, so every read and write
goes on, and a repeated run finishes an interrupted one. It fills `account_key_address` from the addresses `xpub`
wallets and registered `wpkh` descriptors hold. An address that was derived before and is held by neither any more (its
wallet or its imported seed was deleted before the migrations) has no row until a wallet or a descriptor of the key
derives it again, and until then no proof covers it. From the first migration on, triggers store the row in the
statement that writes the address, so an API or sync container of an earlier image may run beside the new one: what it
writes is covered. What the triggers cannot cover is an address an earlier image only answers and does not write: the
next receive address the wallet list computes when a transaction arrives during the request. That ends with the last
container of the earlier image, and the row comes with the next top-up. Coins an earlier sync service writes carry no
key; the job `.keys` marks them.

The writes of both sides that change what a wallet shows send `NOTIFY wallet_account_changed` from triggers in the
same transaction (migrations `1799210000000-LiveAccountEvents` and `1799573400000-SparkLiveEvents`, README.md "Live
events"): the address sync through the update of its `btc_watched_address` row, the broadcaster through the status of
`btc_outgoing_transaction`, the history, fiat, and portfolio jobs through their rows, and the Spark sync through
`spark_wallet_state`, `spark_payment`, `spark_send_request`, `spark_receive_request` and `spark_refresh`, each filtered
to what the wallet shows. The price jobs do so through `price_quote`, `price_point` and `price_contract_quote`, for
every open stream (migration `1799535000000-AssetPrice`, [asset-prices.md](asset-prices.md), "Live event"). An accepted
reload of an asset and its end do so for the account that asked (migration `1799561500000-AssetReload`). The jobs of the
EVM networks do it through the triggers on `evm_address`, `evm_balance`, `evm_transfer` and `evm_transaction` (migration
`1799541600000-EvmAccounts`), and on `evm_prepared_payment` and `evm_outgoing_transaction` (migration
`1799580060000-EvmPayments`), the latter for every account with the address. The contract state of `dEUROFrankencoin`
does the same for every account at once (migration `1799553700000-DeuroFrankencoinState`), and every accepted reload and
its end for the account that asked (migration `1799555000000-DeuroFrankencoinReload`). Its state per address tells every
account that has the address (migration `1799561200000-DeuroFrankencoinAccount`). The history with the swaps
(`wallet_history_swap_entry`) sends the same `history` notification as `wallet_history_entry`, and the swap assets
(`dfx_swap_asset`, `dfx_swap_asset_state`) send `*:swapAssets` to every account when the list changes (migration
`1799512000000-DfxSwap`). The triggers of `1799470000000-DeviceAccounts` do it for the wallets, their addresses and
bindings, and the prepared payments. The Waystone jobs do it through the rows of their tables
(migration `1799561961000-WaystoneRulesVersion`). The trigger functions run with the rights of the writing role
and need no grant of their own; nobody may call them directly. The exceptions are `waystone_outputs_changed` and
`waystone_node_changed`, which run with the rights of the schema owner and a fixed `search_path`: an output names only a
script and the node nobody, and the roles that write them may not read which account holds an address. (For the portfolio
the sync role reads of each account the balance of its Waystone address and its changes with their times, never the
script: section "Portfolio". It reads the outputs by script as well, so equal amounts can still suggest a link.) That keeps the
table closed, not the link: a role that also listens on `wallet_account_changed` hears the account IDs of every event,
so after its own write of an output it learns which accounts hold that script, and after a new height or status of the
node every account with an address. When the node becomes usable or stops being it, the event is `*:chain` and names no
account; it also reaches a wallet that has no address of this generation yet. Every such change is sent. Postgres has no right on `LISTEN`. It is an ID and
nothing else of the account, and a worker reads the same ID in `waystone_grant`. The sync service sends an account no
notification after a commit: it would be lost when the process stops after the commit it announces. The one it sends
itself, that of a rollback, is part of the transaction that rolls back. `spark_payment` and
`spark_send_request` also have the triggers of the swap wake (migration `1799512000000-DfxSwap`), which mark the history
of the account due and wake the matching in the sync service (section "DFX history", "The wake of a swap"); the app
learns of such a payment through the `history` event of the match as well. Each change of a send the Spark sync
writes also sends `NOTIFY spark_send_wait`, which ends the waiting `GET /v1/wallet/spark/send/:id` of wallet-api
(migration `1799573280000-SparkSendWait`, README.md "Spark sends").

The grants make a write of the wrong side fail (`test/sync/schema.db-spec.ts`, `test/sync/prices.db-spec.ts`); a
migrating user without CREATEROLE is tested in `test/sync/roles.db-spec.ts`. The wallet-api container runs the
migrations with `MIGRATION_DATABASE_URL` (the schema owner) when it is set, so the API itself can run as `wallet_api`.

The database pool logs a broken idle connection (`database connection lost`) instead of ending the process; the next
query opens a new connection, and the `database` job reports the outage on `/health` meanwhile.

## Configuration

Environment variables, apart from the feature switches: those come from the environment file in
`src/config/environments/` that `ENVIRONMENT` selects (CONTRIBUTING.md, "Feature configuration"). Nothing has a default
that points at a server. Error messages name the variable, never its value.

| Variable                    | Required | Meaning                                                                   |
| --------------------------- | -------- | ------------------------------------------------------------------------- |
| `ENVIRONMENT`               | yes      | `prd`, `stg`, `dev`, or `loc`                                             |
| `WALLET_LOC_PROFILE`        | no       | `loc` only: `dev` or `stg`, the switch file of the jobs (README.md)       |
| `SYNC_DATABASE_URL`         | yes      | `postgres://` URL of a login in the role `wallet_sync`                    |
| `SYNC_HEALTH_HOST`          | no       | listen address of health and metrics, default `0.0.0.0`                   |
| `SYNC_HEALTH_PORT`          | no       | port of health and metrics, default `3001`                                |
| `SYNC_STALE_AFTER_SECONDS`  | no       | a job without success this long (at least 3 intervals) is unhealthy, 120  |
| `WALLET_PRICE_URL`          | no       | current prices, CoinGecko `simple/price` for `bitcoin` (chf, eur, usd)    |
| `WALLET_PRICE_HISTORY_URL`  | with URL | series, CoinGecko `market_chart` template with `{currency}`, `{days}`     |
| `WALLET_PRICE_HOSTS`        | with URL | comma-separated HTTPS hosts both price URLs may name; optional with proxy |
| `WALLET_PRICE_PROXY_ORIGIN` | no       | `http://host:port` of the price proxy (DFXswiss/pricing-proxy)            |

Bitcoin (step 2). `SYNC_BITCOIN_BLOCKCHAINS` lists the blockchains to sync; per blockchain the variables are named
`SYNC_<BLOCKCHAIN>_...` in upper case, for example `SYNC_BITCOINREGTEST_ELECTRUM_URL`.

| Variable                                  | Required       | Meaning                                                                                           |
| ----------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------- |
| `SYNC_BITCOIN_BLOCKCHAINS`                | no             | comma-separated: `Bitcoin`, `BitcoinMutinynet`; `BitcoinTestnet4`, `BitcoinRegtest` only on `loc` |
| `SYNC_<BLOCKCHAIN>_ELECTRUM_URL`          | per blockchain | `tcp://host:port` of the Electrum server (romanz/electrs), the only chain source                  |
| `SYNC_BITCOIN_GAP_LIMIT`                  | no             | unused addresses after the last used one, per chain, default 20                                   |
| `SYNC_BITCOIN_REORG_DEPTH`                | no             | newest blocks compared for a reorg on every tip run, default 100                                  |
| `SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS`       | no             | `/health` is `degraded` while the index is more blocks behind its node, 2                         |
| `SYNC_BITCOIN_TIP_INTERVAL_SECONDS`       | no             | tip and reorg check, default 5                                                                    |
| `SYNC_BITCOIN_FEE_INTERVAL_SECONDS`       | no             | fee estimates, default 60                                                                         |
| `SYNC_BITCOIN_ADDRESS_INTERVAL_SECONDS`   | no             | address work besides notifications, default 5                                                     |
| `SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS` | no             | broadcaster run besides the `NOTIFY` of wallet-api, default 5                                     |

The blockchains an environment may name are those the routes of wallet-api answer there (`bitcoinBlockchainsOf` of
`src/bitcoin/chain/chain-networks.ts`, README.md "Bitcoin networks"): `Bitcoin` and `BitcoinMutinynet` on `dev`,
`stg`, and `prd` alike, and also `BitcoinTestnet4` and `BitcoinRegtest` on `loc` (local development and the isolated
tests). Any other name stops the start (`SYNC_BITCOIN_BLOCKCHAINS: <blockchain> is not synced when ENVIRONMENT is
<env>`).

On `prd` the sync service refuses to start when the Electrum host is, or resolves to, a public internet address
(`src/sync/bitcoin/endpoint-guard.ts`): it talks only to DFX's own index (a private address or a local tunnel
endpoint) and has no list of public servers. That holds for Mutinynet as well: its electrs on `prd` is DFX's own.

### Mutinynet

`BitcoinMutinynet` is Mutinynet (<https://mutinynet.com>), a custom signet of 30-second blocks and the test network of
the wallet's testnet mode on every hosted environment. Its Electrum server is a romanz/electrs in front of a Bitcoin
Core node started as a signet with exactly the parameters of Mutinynet
(<https://blog.mutinywallet.com/mutinynet/>):

```text
signet=1
signetchallenge=512102f7561d208dd9ae99bf497273e16f389bdbd6c4742ddb8e6b216e64fa2928ad8f51ae
signetblocktime=30
```

`signetblocktime` is read by the Mutinynet build of Bitcoin Core, not by upstream Bitcoin Core; the node runs that
build. Today it is the release `mutinynet-inq-nonstd-policy` of <https://github.com/benthecarman/bitcoin> (commit
`0f51d5a8`, version 29.2), the binary the Dockerfile of <https://github.com/MutinyWallet/mutiny-net> installs.
electrs runs with `--network signet` against that node, and how it reaches the node depends on its release:

- electrs 0.12 (romanz/electrs `bindex`) reads the node over RPC and REST only (`-rest=1` on the node) and needs no
  network magic, but it requires Bitcoin Core 31 or newer. The Mutinynet build is 29.2, so electrs 0.12 cannot index
  Mutinynet.
- Up to electrs 0.11 the index talks P2P to the node, and a custom signet has its own message start (network magic),
  derived from its challenge: for Mutinynet `a5df2dcb`, the value the node logs at start as "Signet derived magic
  (message start)". electrs 0.11.1 takes it as `--magic a5df2dcb`, releases 0.9.10 to 0.11.0 as
  `--signet-magic a5df2dcb` (0.9.10 to 0.9.12 parse the hex as a number and swap its bytes, `src/config.rs`, so the
  form as the node logs it is right there too). With `--network signet` alone electrs uses the magic of the default
  signet and never indexes Mutinynet.

The supported Electrum server for `BitcoinMutinynet` is therefore romanz/electrs v0.11.1 over P2P with
`--network signet --magic a5df2dcb`. `Bitcoin` keeps electrs 0.12.1, as on dfxnode.

Every signet shares one genesis block (BIP-325), so the genesis check alone cannot tell Mutinynet from the default signet:
the sync service also checks a checkpoint, the hash of block 2000000
(`0000033ea7f4cb1016a27257ceb32a7900f92436dbd3080873a6344508c7a9b9`, as
<https://mutinynet.com/api/block-height/2000000> answers it; `CHECKPOINTS` of `src/sync/bitcoin/bitcoin-config.ts`).
A server whose block 2000000 has another hash, or that has no such block yet (the default signet, a node still
syncing), is refused like a server of another chain. Testnet3, testnet4, regtest and mainnet are refused at their
genesis block already. The sync service needs no faucet, no key and no secret for it; test coins come from the
Mutinynet faucet, which nothing in this repository calls.

## Prices (step 4)

The sync service is the only process that asks the price source (`src/sync/prices/`). Both price URLs are set
together, without credentials, each either HTTPS on a host of `WALLET_PRICE_HOSTS` or on `WALLET_PRICE_PROXY_ORIGIN`.

The price proxy ([DFXswiss/pricing-proxy](https://github.com/DFXswiss/pricing-proxy)) is a cache in front of CoinGecko
Pro and the only holder of the CoinGecko key; the sync service never sees the key. `WALLET_PRICE_PROXY_ORIGIN` names
exactly one origin, `http:` without a path, on a private IPv4 address (10/8, 172.16/12, 192.168/16) or a host name
without a dot (a Docker service name); only that origin may be asked over plain HTTP. No price URL may carry a CoinGecko
key parameter (`x_cg_pro_api_key`, `x_cg_demo_api_key`, any `x_cg_…`); the start stops on one. Example behind the proxy:

```sh
WALLET_PRICE_PROXY_ORIGIN=http://10.206.0.30:8080
WALLET_PRICE_URL='http://10.206.0.30:8080/coingecko/api/v3/simple/price?ids=bitcoin&vs_currencies=chf,eur,usd&include_last_updated_at=true'
WALLET_PRICE_HISTORY_URL='http://10.206.0.30:8080/coingecko/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}'
```

Without both URLs the service runs its price jobs on the price simulator on `dev` and `stg` (below). On `prd` and `loc`
it then has no price job but `price-reload`, which ends each reload as failed, and warns; the price routes of wallet-api answer 503 `PricesNotSynced` while no price is
stored, and prices stored before go stale. One URL without the other stops the start in every environment. Requests carry only the asset, the currency, and the period,
never customer data; they follow no redirect and have a time and size limit.

The jobs keep the prices of every asset with a market source in `price_source` ([asset-prices.md](asset-prices.md)):
`price-quotes` asks for all of them in one request. Apart from that, Bitcoin and the other assets have jobs of their own,
and no job of Bitcoin waits for one of the others, whose history has a budget of 10 requests a minute and 360 a UTC
day. The URLs name `bitcoin`; the jobs put the other coins in its place. What this section says of a series holds for the
series of every asset; where another asset differs from Bitcoin, asset-prices.md says so. `/health` has the jobs of
Bitcoin only; a failure of another asset is logged (asset-prices.md, "Sync jobs"). The 503 answers below are those of the
Bitcoin routes; the routes of the assets answer an unknown price as `null`. The source is asked at an interval, which is a
defect against the hard rule; it also has a push, which this service does not use (asset-prices.md, "The source and the
hard rule").

| Job                     | Interval             | Writes                                                                                                                            |
| ----------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `price-quotes`          | 30 s                 | Bitcoin: `price_quote` per currency, `price_tick`, and the newest point of every series of `price_point`                          |
| `price-history-<p>`     | 10 min               | Bitcoin, per period `1d`, `1w`, `1m`, `1y`, `all`: drops points older than the period, fills holes                                |
| `price-quotes-assets`   | after `price-quotes` | the other assets: what `price-quotes` writes for Bitcoin, from the same answer                                                    |
| `price-history-assets`  | 10 min               | the other assets, all periods: what `price-history-<p>` writes for Bitcoin; counts its requests                                   |
| `price-contracts`       | after its inputs     | FPS and WFPS: the stored contract price in ZCHF times the market price of ZCHF, or that it has none (asset-prices.md, "Contract") |
| `price-reload`          | after a request      | what a user's reload finds new, and its end in `asset_reload` (asset-prices.md, "Reload"); safety net 60 s                        |
| `price-simulated-marks` | 10 min               | on the simulator only: the mark of points of Bitcoin that an earlier build wrote without one (asset-prices.md)                    |

Every current price of Bitcoin is also kept for good in `price_tick`, one row per currency and source time (of another
asset the first price of each hour): CoinGecko's
`last_updated_at`, which the job always asks for (`include_last_updated_at=true`, also when `WALLET_PRICE_URL` lacks it);
a price without it is malformed, and so is one with a time before 2009 or more than an hour ahead. Any other source time
ahead of the time its answer was read at is taken as that time, whenever the price is written, so no price is stored for
a time it was not yet known at (asset-prices.md, "Sync jobs"). An answer out of the cache of the proxy that this service
did not read itself has no read time, and none is made up for it: it is stored for the source time alone, once that time
has come, so one answer of the source leaves one row however often and by whomever it is read; only its `synced_at`
follows the reads, as a time the cache was certainly filled after (asset-prices.md, "Cache status of an answer"). With
the proxy's 60 s cache that is about one row a minute
per currency. A source time already stored stays as it is, and the sync service may only add rows there,
never change or delete one. Receipts read a price there first (docs/receipts.md); the series below keep one point per
step and drop what is older than their period.

`price_quote` and `price_tick` take the source time, the series the same time to the whole second; `price_quote` takes
only a newer source time; on the same or an older one it keeps its price and source time and only refreshes `synced_at`,
which is the time the answer was read at and never moves back. That time is read once, from the clock of the database,
when the source answers, and goes with every price of the answer; no write compares it with a clock again, so the clock
of the sync service plays no part in it.

Every request to the price source is noted in `price_source_request`, per URL, before it is sent and when it ends, by
every job and every instance. A reload reads there whether an answer of a URL would come from the 60 s cache of the
pricing proxy, and then sends no request (asset-prices.md, "Request budget", "Reload"). Every answer carries what the
proxy says of its cache (`X-Cache-Status`): a stale copy is the failure of the request and stores nothing, an answer out
of the cache counts as read when the answer it copies was read, or, where this service did not read that one, has no
read time and counts as synced 60 s before its request was begun (or at the newest time the source names, where that is
later), and ends no reload as compared, and only an answer of the source itself is read at the time it came
(asset-prices.md, "Cache status of an answer").

A price is a positive finite number: the writer refuses a write or a fill with anything else before its first statement,
and the tables refuse zero, negative numbers, `Infinity` and `NaN`. Every transaction that adds points to a series holds
a transaction-scoped advisory lock of the series of its asset, so two writers never leave two points in one step
(asset-prices.md, "Sync jobs").

The service can start before the migrations of the asset prices have run. The jobs of Bitcoin then write as before
them, and every other job of this table waits without a read or a write and ends its runs as `partial`, until the
catalog shows the migrations (asset-prices.md, "Sync jobs", "Before the migrations").
A series point at a source time it already holds keeps its price, so a current price fetched again for a source time
already stored changes none of them.

A past price does not change, so a series is kept, not fetched again. Its history job starts it from the source; until
then the price routes answer 503 `PricesNotSynced` for it. From then on the current price extends every series: one
point per step (5 minutes for `1d`, an hour for `1w` and `1m`, a day for `1y` and `all`, the resolutions CoinGecko
`market_chart` answers for these periods). Within the step of the newest point the current price takes that point's
place; in a later step it adds one, and the past step stays as it is. A price older than the newest point does not enter
the series, and neither does one for a series whose newest point is more than three steps back (after a stop): that
series stays stale, and is answered as stale, until its history job has filled the gap.

The source's series (`market_chart`, `days` 1, 7, 30, 365, or `max`) is asked only for a series with a hole
(`src/sync/prices/price-series.ts`): it is empty, it starts more than three steps after the start of its period, two
points are more than two steps apart (so every time stays within a step of a point, as receipts need), or its newest
point is more than three steps old. Only steps without a point are filled, never the current step; a stored point
stays. An empty series and a stale end are asked for every 10 minutes; another hole the source cannot fill either is asked
for again only after a restart of the sync service or once the holes change. Each history job also drops the points
before the start of its period, except the newest of them when it is at most three steps older (a start lost in a stop
is a hole), before the check and after a fill; the newest point of a series always stays, and `all` keeps everything.

The quotes and the series points of Bitcoin of one run are written in one database transaction, those of the other
assets by their own job in one of their own. A series counts as fresh by the
write of its newest point (a point filled from the source counts at its own time). Behind the pricing proxy only the
read after the end of its 60 s cache gets an answer of the source and renews the sync time, so the limit of the current
price is derived from that: the 60 s of the cache, the 30 s between two reads and 30 s for the run and its write, 120 s
(`QUOTE_FRESH_MS` in `src/prices/price-periods.ts`). The price and every series (5 min, 15 min, and 1 h) stay within
their limits while the source answers. A malformed answer stores
nothing; a failing currency does not keep the others' holes open. wallet-api answers the stored rows with their age
(`syncedAt`, `ageSeconds`, `stale`, or `Last-Modified`), see README.md.

### Price simulator

On `dev` and `stg` without both price URLs the same jobs ask `PriceSimulator` (`src/sync/prices/price-simulator.ts`)
instead of a source, and the service logs `prices are simulated`. It answers in the format of CoinGecko, for every asset
with a price source, from its base price (`price_source.simulated_usd`) and a formula of
the time alone: the current price of the minute in chf, eur, and usd, and a series at the steps of each period (five
years for `max`), so the chart and the current price agree. It opens no connection, keeps no state, and needs no variable
or key. The prices are invented and follow no market. The jobs write them to the same tables, so a new wallet has its
total within about a minute.

A simulated price is for display only: the portfolio, the charts, the balances and the receipts value with it. `Bitcoin`
and Spark are mainnet on `dev` and `stg` too, so an invented price must never decide how many sats of them move.
`price_quote.simulated` (migration `1799460000000-PriceQuoteSimulated`) is written together with each current price and
changes only with it, and every path from a fiat amount to real sats treats such a price as missing:

- `POST /v1/wallet/spark/send` and `POST /v1/wallet/spark/receive` with `amountFiat`: 503 `PricesNotSynced`.
- `GET /v1/wallet/prices/btc/value`, with which the DFX Web Wallet turns a typed fiat amount into the sats of an on-chain
  payment: 503 `PricesNotSynced`, except for a `blockchain` that is a test network.
- `GET /v1/wallet/prices`, the rates themselves: 503 `PricesNotSynced`; the DFX Web Wallet then offers no fiat amount
  for Spark.
- `fiat` of a prepared payment on `Bitcoin` is left out.
- `GET /v1/wallet/assets/:asset/price` of a real asset: every price is `null`, with the reason `simulated`.

An amount in sats needs no price and is not affected.

Both price URLs set on `dev` or `stg` turn the simulator off. A simulated current price keeps its mark until a newer price
of the source replaces it. Points and prices of Bitcoin it has already stored stay: `price_tick`
takes no change, a series keeps its past steps until they leave its period, and the series `all` keeps them for good.
`price_point.simulated` marks these points. The simulated series of the other assets are dropped and filled from the
source ([asset-prices.md](asset-prices.md), "Simulator").

`prd` never runs the simulator (CONTRIBUTING.md: Production must never reach a mock or a simulator).

## Bitcoin

Per blockchain three Electrum connections to its one server (`src/sync/bitcoin/`) and seven jobs:
`bitcoin.<blockchain>.tip`, `.fees`, `.addresses`, `.broadcast`, and `.keys`, `.gaps` and `.releases`, which need only
the database. A notification wakes each of the last five with the commit that leaves it work: `btc_address_requested`,
`btc_outgoing`, `btc_wallet_keys`, `btc_wallet_gaps`, and `btc_key_releases`. The payload names the blockchain and the
row of work ("Lost events of the woken jobs", below); `.gaps` also runs at a time it knows beforehand ("Gaps of
wallets", below). The connection `chain` carries the tip, the fees, the broadcasts, and the control
request of the address work; the connection `addresses` carries the subscriptions and reads of the confirmed addresses;
the connection `probe` reads the addresses on probation, without subscriptions. electrs answers the requests of a
connection in order, and a request that times out closes its connection, so a timed-out address read never closes the
connection of the tip, the fees, and the broadcasts, or that of the confirmed addresses. The connections do not isolate
the server's work: electrs (0.12, and 0.11.1 for Mutinynet) serves all its connections one request after the other, so a
slow lookup of an address delays the requests of every other connection and can make them time out. Each address read
therefore costs the server one lookup before the history bound decides (see "Requested addresses are bounded"); a
timed-out request on probation puts its address into quarantine at once (a requested address whose own history lookup
timed out is refused instead, see there), and one of a confirmed address waits for a decision once the server is idle
again (see "Quarantine"). The subscriptions of the confirmed addresses go out in groups of 50 (`SUBSCRIPTIONS_AT_ONCE`
in `src/sync/bitcoin/electrum-connection.ts`), each group as one JSON-RPC batch and the next one only when the last is
answered; the unsubscriptions of an expiry go out one at a time. electrs (0.12 and 0.11.1) takes every request that has
reached it so far, from all connections, and answers all of them before it returns to its main loop, where it indexes
new blocks, syncs its mempool, checks every subscribed address again, and handles a stop signal. A group costs one such
round, whatever its size, and electrs works on its addresses in parallel. The bound is the history: a subscription reads
the whole history of its address, and electrs serves nobody else until the group is done. At 0.34 s per address, the
share of the round included, a group takes 17 s even if electrs works on one address after the other, within the request
timeout of 30 s. One stage is at most 10 groups (`GROUPS_PER_STAGE`): a connect subscribes one stage of the wanted
scripthashes again, and every round of an address run subscribes one more stage of the confirmed addresses that are not
subscribed, the ones an account asked for and the notified ones first, and then reads the changed addresses and those on
probation. While some are left, the run triggers the next one. So an address requested during a start waits for one
stage, not for all subscriptions. While the address connection resubscribes, a run sends no stage and no expiry, so no
second series runs beside it; a single subscription or unsubscription of one address (confirming, a decision, a history
over the bound) still may. Full isolation needs a separate Electrum server for the addresses on probation; that is
infrastructure outside this repository and not in place. **Electrum is the only chain source** (owner decision of
2026-12-01): the sync service has no RPC access to Bitcoin Core, no `rpcauth` user, and no port of the node. electrs
answers everything; fees, verbose transactions, and broadcasts it passes on to its node with its own credentials
(docs/sync-migration-plan.md, 2.2). The methods used are listed in `ELECTRUM_METHODS`
(`src/sync/bitcoin/bitcoin-chain-sync.ts`).

- **Electrum**, per connection one TCP connection: `server.version`, then the genesis header (`blockchain.block.header`
  at height 0) must be the configured network's, and for a chain that shares its genesis block (Mutinynet) also the
  header at its checkpoint (section "Mutinynet"), on every connect; a server of another chain, or one that cannot show
  the checkpoint, is never used, so no job writes anything from it. Then `blockchain.headers.subscribe` and `server.ping` as keep-alive. A lost connection is
  opened again with exponential backoff; every wanted scripthash is subscribed again, the first stage by the connect and
  the rest by the address runs after it, which load every confirmed address once per connection, and each status hash is compared
  with the stored one (`btc_watched_address.electrum_status`). Only addresses whose status changed are read again. A
  scripthash counts as subscribed only once the server confirmed it on the current connection. A subscription that the
  server refuses, or does not answer within the request timeout when it was sent alone, fails its scripthash, at a
  connect as in an address run: it is not subscribed again. A refusal keeps the connection, also in a group, whose
  answer has a result or an error per address. A timeout closes the connection: the subscriptions still open or not
  sent yet are lost (in an address run that fails the run), and they stay wanted. The timeout of a group names no
  address, so none is blamed: all of the group count as lost, and each is sent alone from then on, before all others at
  the next connect. The one that then times out alone fails; the others are subscribed. electrs answers a connection in order, so the timer of a request starts at its turn, once every
  request before it is answered: a request is never blamed for the time of a batch. A subscription that failed among
  others is not booked on its address. One the server refused goes back to probation without counting a failure once
  the control request passes (in the same address run when it failed in that run's batch, in the next address run when
  it failed at a connect), and the probe reads it alone and decides; when the control request fails, it is the server's
  failure, nothing is booked, the addresses are subscribed again, and the run goes on. One that timed out makes its
  address a suspect, without a control request (see "Quarantine"), and ends the requests of that address run; a
  refusal of the same batch (or of the same connect) is then not decided either, because no control request is sent
  after a timeout: the address is subscribed again by a later run, which decides on it. The backoff starts again from
  its minimum after every connect whose resubscription kept the connection.
- **Tip and node height.** `btc_chain_tip` holds the tip of the index (`height`, `hash`) and the height of its node
  (`node_height`). Electrum has no method for the node's height, so it is measured through electrs: the coinbase of
  the index tip (`blockchain.transaction.id_from_pos`) is read verbose (`blockchain.transaction.get`, which electrs
  answers with the node's `getrawtransaction`); its `confirmations` minus 1 is the lag of the index behind the node.
  When this cannot be measured, `node_height` is null.
- **Fees.** `blockchain.estimatefee` per target (1, 2, 3, 6, 12, 24, 144, 504, 1008 blocks), stored in sat/vB in
  `btc_fee_estimate`; targets the node cannot estimate yet (answer -1) are left out. With them the mempool fee
  histogram of `mempool.get_fee_histogram` (`[feeRate, vsize]` pairs, highest rate first): its top 4,000,000 vB (four
  blocks) is stored in `btc_fee_estimate.mempool_histogram`, the source of the next-block rate (feature `nextBlockFee`).
  It is stored whatever that switch says, and null when the server refuses the method or answers something malformed,
  so the estimates are never held up. A server that does not know the method logs nothing; any other failure of the
  request logs the warning `mempool fee histogram not read` with the method and the error's name.
- **Broadcast** (step 6, `src/sync/bitcoin/bitcoin-broadcaster.ts`). `submit` of wallet-api writes the signed
  transaction to `btc_outgoing_transaction` (status `queued`). The row notifies `btc_outgoing` with the payload
  `<blockchain>:<id>` (trigger `payment_queued`, whichever image of wallet-api writes it), and wallet-api with
  `<blockchain>` alone, the only one a sync service of an earlier image knows. One `LISTEN` connection of the sync service (`src/sync/database-listener.ts`, reconnects with backoff) wakes the job
  `.broadcast` with either; the job also runs every `SYNC_BITCOIN_BROADCAST_INTERVAL_SECONDS`, and once after every
  connect of the listener, so a lost notification only delays, and is logged ("Lost events of the woken jobs"). Each
  run:
  1. lets the status follow the chain sync (`btc_transaction`): in a block is `confirmed` (with the block's height and
     time, whatever the status was), in the mempool is `broadcast`; a confirmed transaction that a reorg took out of
     every block goes back to `broadcast` and is sent again, and so is a broadcast one the chain sync saw dropped; a
     queued or broadcast payment whose cancelling replacement (`replaces_txid`, feature `bitcoinCancel`) is in a block
     becomes `replaced` (with `bitcoinSpeedUp`: every version of a payment of which a newer version, a speed-up or a
     cancellation queued later, is in a block; docs/payment-lifecycle.md), and a `replaced` one whose replacement left every block again goes back to `broadcast` and is
     sent again once that replacement is no longer `broadcast` (step 2; a stale mempool view of the payment does not take `replaced` away);
     a queued or broadcast replacement queued after a version of its payment that is in a block (the payment itself,
     or an older speed-up) conflicts with it and ends `rejected` at once (`last_error` `superseded: an older version of
the payment is in a block`, change `superseded`), instead of when the node refuses it after the rebroadcast pause;
  2. takes the due rows one by one (`FOR UPDATE SKIP LOCKED`, the attempt and its result in one database transaction,
     so a crash leaves the row due) and sends each with `blockchain.transaction.broadcast`: the txid back, or "already
     in the mempool / in the chain", is `broadcast`; a reason of the node for a transaction it will not take (spent
     inputs, conflict, fee too low, non-standard) is `rejected` with the reason in `last_error`; anything else (no
     connection, timeout, a passing state of the node) stays `queued` with `attempts` and `next_attempt_at` (backoff 5 s
     doubling up to 5 min); a row never accepted within 24 h is `failed` (`last_error`
     `not accepted by the node within 24 hours`). A broadcast row that the chain sync does not
     see is sent again every 10 min, except while a cancelling replacement of it is `broadcast` or `confirmed`: then it
     is not sent again at all. A row with `handover_until` is never sent here (section "OpenCryptoPay").
     The sync service writes only the status columns of the outbox; wallet-api only inserts (`test/send/` checks the
     grants).
- **Addresses.** A new or changed address is read with `blockchain.scripthash.get_history`, then, once the history
  bound passed, with `.listunspent`; missing
  transactions with `blockchain.transaction.get` (they are also the previous transactions of the PSBT's
  `nonWitnessUtxo`). One database transaction writes `btc_transaction` (without witness), `btc_address_transaction`
  (received and sent per address), `btc_utxo` (an output spent by an unconfirmed transaction stays, with
  `spent_by_txid`), and the status and balances of the address. A mempool transaction that no address shows any more is
  marked `dropped`. Each table is written with one statement per address. The reads of an address, the headers of its
  blocks that are not cached among them, run without the chain lock; under the lock the cached blocks are read again
  (a stored block wins over one read before), the missing ones stored, and the address written, so the tip runs
  between two addresses (a reorg after the reads changes the address's status hash, and the notification has it read
  again).
- **Confirmed and on probation.** An address that synced and has not failed since is confirmed: it is subscribed on
  `addresses`, and read again there when its status changes or a rollback asks for it, the longest unsynced first, before
  anything else of a run. Every other address (never synced, or failed and out of quarantine) is on probation: per round
  of a run at most `PROBE_BATCH` (20) of them are read one after the other on `probe`, derived addresses of descriptors
  first (not bounded across accounts, descriptors per account each with its gap limit), then the requested ones by
  failure count (never failed first), and within each failure count in turns of the accounts that asked for them
  (every account's oldest request first, then every account's second, and so on, by first request). Within a turn the
  accounts come in the order their turn came due: the time of the request, or the account's last read on probation
  if that was later. Every address the probe reads (synced, failed, timed out, or refused) takes the turn of the
  account it was read for at once (`btc_probe_turn`), so that account goes behind every account that waits from
  before in the lists of the next rounds. An address several accounts asked for takes the earliest turn among their
  requests, with the account and the time of that same request, so an account that asks later cannot lend an address
  an older time; an address without a request is a turn of its own, due when it was added. So asking again moves
  nothing ahead, and an account's never-failed first address (its oldest never-failed address on probation) waits,
  counted from the first round that starts after it is due, after the derived addresses and the addresses without a
  request that were due before, for at most one read of every other account whose first turn was not due later,
  however many addresses they asked for and over any number of rounds; failed addresses come after, in turns per
  failure count. A round reads the list it took at its start, so a round already underway when the address comes due
  first finishes that list: up to `PROBE_BATCH` reads, possibly several of one account (when fewer accounts wait than
  the list holds), and at most one timeout. The first timeout closes `probe` and ends the round, so a run costs at most
  one timeout per round, whatever the number of slow addresses, and a slow read on probation never closes `addresses`.
  The turn is taken when the read was sent and ended, before the address's confirming subscription: a read that timed
  out takes it whether or not its timeout is booked (see "Quarantine"); an address the round did not reach (after a
  timeout of the run, or the connection is gone), a read held while a connection resubscribes, and a read that a lost
  connection or a failing database ended take none. An address that syncs on probation is subscribed alone on `addresses`, right after
  its read and before the next address is read: the server taking it confirms the address (its failures are over);
  refusing it or not answering in time is a further failure of the address, so its pause doubles, and a timeout ends
  the round as well. That one subscription is the only request of probation on `addresses`: when the server does not
  answer it in time, `addresses` closes like after any timeout and subscribes the confirmed addresses again when it
  reconnects. A run that fails, or ends on a timeout, after an address synced on probation but before its subscription
  leaves it confirmed in the database; the next run loads every confirmed address and subscribes the ones that are not
  (also one whose subscription timed out behind an earlier timeout and was not booked). Every connection reports each
  request that timed out to the sync before its caller learns of it, also one whose answer nobody awaits. After any
  timeout during a run, on any of the three connections (a read, a subscription of the batch, a confirming
  subscription, a decision on a suspect, a subscription of a reconnect, which resubscribes its stage while a run
  may already go on, an unsubscribe of expired addresses or of an address over the history bound, a ping, the
  handshake of a connect, the control request, the tip, the fees, a broadcast), after a subscription that timed out
  before the run, and while a suspect is still undecided (see "Quarantine"), the run sends no further request to the
  server: no expiry of requested addresses, no control request (so a refusal of the same batch is not booked in that
  run; each of its four requests is sent only while no timeout is known, so a timeout reported during one of them stops
  the rest), no decision, no subscription, no unsubscribe, no read, no probe and no further gap round. The stage
  of the confirmed addresses stops before its next group and the unsubscribe of expired addresses before its next
  request; what is already sent cannot be withdrawn. The addresses of a stopped subscription stay unsubscribed until the
  next run subscribes them; those of a stopped unsubscribe are no longer watched all the same. The resubscription of a
  reconnect belongs to its connection, not to the run, and is not stopped. electrs finishes the
  lookup that timed out, and any request behind it would time out as well. Only the first timeout of a run can be
  booked on its address, and only when it was one of that address's own requests; a request that was already on its
  way may time out behind it and books nothing. A descriptor address found used before the timeout triggers the next
  run, which extends its gap. A run that ends on a timeout loses no work: the status hashes it took go back to the next
  run, as after a failed run (a timeout of another connection leaves `addresses` open, so no resubscription would bring
  them again), and a suspect whose decision was cut short stays a suspect.
- **Quarantine.** electrs serves its connections one request after the other, so a control request sent after a
  timeout waits behind the same slow lookup and times out as well; a timeout is therefore never followed by a control
  request at once. Where a timeout is booked depends on the address:

  - On probation, a timed-out read or confirming subscription is the address's failure at once when it is the first
    timeout of the run. The address is not confirmed, the read is its own, and nothing of the same run waits ahead of
    it. While a connection resubscribes after a reconnect (group by group, each timer starting only at its turn on its
    own connection, so none of them times out behind another), no read on probation and no read of a decision is sent, also not
    the later requests of a read already begun: the pass ends, nothing is booked, and the address waits for a later
    run. The confirming subscription goes on `addresses`, the only connection with subscriptions, so its timer starts
    only after that connection's own resubscriptions. What is not this run's can still be ahead of a read and then
    costs it one pause: a lookup an earlier run abandoned, or resubscriptions that reached the server before a request
    already on its way. A requested address (no descriptor) is not read before the control request of its pass passed,
    so no abandoned lookup is ahead of it (see "Requested addresses are bounded"). After another timeout of the same run (also of a reconnect, an unsubscribe or a ping) nothing
    is booked on it.
  - A confirmed address whose read or subscription times out on `addresses` is not booked: it may have waited behind
    another address's slow lookup (for example a requested address on probation). It becomes a suspect (kept in
    memory, so a restart forgets it and the address is simply read again), the round ends (addresses an account asked
    for after their last sync are looked at again on the next run), and the run sends no further request (see
    "Confirmed and on probation"). Before the next run without a timeout of its own reads any confirmed address, it
    sends the control request: when that fails or times out, the server is
    still busy or fails, the run fails and nothing is booked. When it passes, every lookup ahead of it is done, and
    each suspect is subscribed (when it is not) and read alone; a timeout now is its own failure. A suspect whose read
    timed out keeps its subscription; it is not read again until the decision. It stays a suspect until it is read,
    booked, or no confirmed address any more: a decision that a timeout behind another one, a lost connection or a
    failing server cut short is taken again by a later run.

  When the read fails otherwise (an error answer of the server; a lost connection and a failing database end the run
  instead, see below), or its subscription alone (after a read on probation, or in a decision on a suspect) is
  refused, the control request on `chain` decides whose failure it is: the server's tip, the coinbase of its tip block
  from the node (`blockchain.transaction.get`), and the subscription of a script nobody pays to. When it fails too, the
  server fails: the run fails and nothing is booked on the address, so everything is tried again on the next run.
  Otherwise, and after every timeout booked as above (except an own timeout of a requested address's history
  lookup, which refuses it, see "Requested addresses are bounded"), the address is marked `error` with
  `last_error`, counts
  `failed_attempts`, and waits until `next_retry_at`: 1 h after a timeout and 1 min after any other failure, doubling with
  every further failure up to 24 h. Meanwhile it is neither subscribed nor read (also not on a notification); a
  successful read ends the pause, and the failures count until the server takes its subscription. A failing address is
  no failure of the job `.addresses`: the run fails, and books nothing on the address it was at, only when `addresses`
  is not connected at its start, a connection is lost during a read or a subscription (the batch of the confirmed
  addresses, or the subscription that confirms an address after its read on probation), the server fails the control
  request after the read or the confirming subscription of an address failed other than by a timeout (not when it
  fails while refused batch subscriptions are handled: then nothing is booked and the run goes on), the server fails
  the control request before the suspects are decided or before the first requested address of a probe pass is
  read, or the database fails (also while an address is read or
  written: that is no failure of the address). A timeout closes its connection. After a timed-out read or decision the
  other addresses of that connection wait for the next run, and the run does not fail; a subscription that timed
  out alone fails its scripthash, and the other subscriptions still open on that connection are lost, which fails the
  run, as does the timeout of a group. So one
  address never keeps `/health` unhealthy for longer than a run, except while the server stays too busy to answer the
  control request in time. A rollback keeps an address in quarantine or back on probation in that state.
  `wallet_sync_bitcoin_failing_addresses` counts the addresses whose last sync or subscription failed: in quarantine,
  or back on probation until a probe reads them (`error` with a scripthash). A row that is no address of the
  blockchain's network is marked `error` (`not an address of <blockchain>`, no scripthash), left out, and not tried
  again; it never stops the other addresses.

- **Requested addresses are bounded.** Anyone can ask wallet-api to watch any address, so an address without
  descriptor whose history has more than 5000 entries (`MAX_REQUESTED_ADDRESS_HISTORY`) is marked `error`
  (`history too long`) before its unspent outputs or any of its transactions are read (one lookup at the server), its rows of `btc_address_transaction` and `btc_utxo`
  from before are deleted (no stale balance; it counts as an address without activity for every expiry), it is
  unsubscribed (`blockchain.scripthash.unsubscribe`), and
  left out (also after a restart); it does not fail the run. electrs builds a whole history in memory before it
  answers, so a history far over the bound never arrives: its lookup times out, and electrs goes on with it after the
  client gave up until it runs out of memory and restarts. So the first own timeout of such a lookup marks the address
  the same way (`history too long`, rows deleted, left out), without an unsubscribe, which is never sent after a
  timeout of the run: it is no longer watched, so no reconnect subscribes it again. Own means: the first timeout of
  the run, read after the server proved idle. On probation the first requested address of a pass is read only after
  the control request passed (when it fails, no requested address is read, nothing is booked, and the run fails), so no
  lookup an earlier run abandoned is ahead of it, and each further read follows the answer to the one before; a
  decision on a suspect follows the control request as well. A timeout behind an earlier timeout of the run books
  nothing. One such request can still cost one restart of electrs: the Electrum protocol gives no way to learn the
  size of a history before it is built. This bound removes the repetition, not the first one. The addresses of
  registered descriptors are always followed: a timeout of theirs only quarantines them. A descriptor that derives it
  syncs it again. At most once
  an hour the address job deletes the addresses without descriptor that no account asked for within 30 days
  (`REQUESTED_ADDRESSES_WINDOW_DAYS`) when they never had any activity (no transaction, no output, an empty history),
  or within 180 days (`REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS`) when they had; their `btc_address_transaction` and
  `btc_utxo` rows go with them. It unsubscribes them. It also deletes every expired request of `btc_address_request`
  (wallet-api counts each account's own requests there): a request expires by its own last request, after 30 days, or
  180 for an address with activity, also when the address stays watched for someone else; wallet-api starts an
  expired request again as a first request. A wallet that comes back after the window sees such an address as syncing
  for one pass. A fixed address of an address, private-key, or `xpub` wallet (`account_wallet_address`, README
  "Wallets") is never deleted while a wallet holds it, and neither is the request of the wallet's own account; of that
  table the sync service writes only the keys and the sync state. When an imported seed is deleted, wallet-api first sets `descriptor_id`, `chain`, and
  `derivation_index` of the watch rows of such addresses that its descriptors derived to null, so the cascade of the
  descriptor does not take them: they stay watched, with their rows of `btc_address_transaction` and `btc_utxo` and
  their sync time, as requested addresses; a fixed address of the deleting account's own wallet, which had no request
  while the account's own descriptor derived it, gets one as of its last sync, so it stays visible. It holds the advisory lock of each of those descriptors' watch rows
  (`DESCRIPTOR_LINK_ADVISORY_LOCK`) meanwhile; the sync service takes it shared while it adds or links derived
  addresses, so a link in progress is waited for and a later one fails on the deleted descriptor. The addresses are deleted in a transaction of their own, locked in address order, and the requests of
  each account under its advisory lock, so the expiry never deadlocks with a request of wallet-api. The expiry never
  touches `btc_address_owner` or `account_key_address`: the account whose signed spend of an address was submitted first,
  or whose device account the key of the address is, stays its owner, also when another account asks for the address after
  its watch row was deleted. A request waits for its first sync while it
  was made within 24 hours and its address was not synced after it, whatever state the address's row is in, so the
  refusal below never depends on another account's watch. wallet-api refuses new addresses (409 `TooManyAddresses`,
  nothing written) when they would take the waiting requests of all accounts over `MAX_WAITING_REQUESTS` (1000) and
  one of them is the account's. An account with no waiting request is not refused by it: at the cap it can add one more
  request (up to 50 addresses). Requests admitted before stay waiting, up to the cap of 1000 per account, and accounts
  can be registered freely, so the total is not bounded. What an account's new address waits for is the order on
  probation (above). wallet-api counts the waiting requests of all accounts only when one of them is the account's, and
  only up to the cap: it reads every request of the last 24 hours until it has found 1000 waiting ones, so with fewer
  waiting it reads them all. It looks up each request's address through a hash index (migration
  `1799480000000-WatchedAddressLookup`). The waiting count reads requests and sync times only, never an owner
  (`btc_address_owner`), so this refusal tells nothing about who owns an address.
- **Requests after the last sync.** wallet-api answers an address as not synced to an account until the address was
  synced after that account's first request (`synced_at` against `btc_address_request.first_requested_at`), so, for an
  address that no descriptor of that account derives, the answers of `account` and `balance-history` do not tell
  whether someone else watches it, and prepare answers an address another account owns like one that is not synced
  yet, so its first answer does not tell either; after one sync pass it does. For an address of the account's own
  descriptor all three tell at once whether another account owns it (README, `POST prepare`, "What remains"). Every
  address run also reads
  again the addresses with such a
  newer request, even when Electrum reports no change; a watched and an unwatched address thereby both take one pass.
  A request carries the time its transaction began, so a comparison with the time of an earlier run misses one that ended
  late. Therefore the transaction of a request leaves a row for the job (`address_request_work`, triggers
  `address_requested` and `address_requested_again`) with that time, and wakes it. The run reads the rows first, looks at
  the requests from the earliest of these times on, and deletes at its end the rows it read. A row whose
  notification did not arrive is a lost event the safety net logs (next point).
- **Lost events of the woken jobs.** `.addresses`, `.broadcast`, `.keys`, `.gaps` and `.releases` are woken by the
  transaction that leaves them work; their interval only finds what no event announced, and logs it as `work found without an event: a
defect of the event path` with the job and the number of rows (`src/sync/woken-job.ts`). Every row of work is judged
  by its own id, whatever started the run. The notification names it, one per row, with the payload `<blockchain>:<id>`:
  the `id` of `address_request_work`, `account_gap_work` and `key_release_work`, the mark `wallets_left` or `gaps_left`
  (a new one with every change), the id of an added wallet (`extend_at`), the id of a queued payment, and
  `<wallet id>:<address>` of a missing key.
  A row is expected only when its notification arrived, when it was there as the job started or the listener connected
  (nobody listened before), or when an earlier run read it and could not follow it: it was judged then. Every other row
  is logged, each one of a run, also when the run was woken, started at a planned time or follows a failed one, and a
  run that fails logs what it found as well. So neither a notification of other work, nor one the job's own work sends
  (a new window of a bound wallet, the note of `.keys`), nor a server that does not answer hides a lost event. A wallet
  whose planned time came (`extend_at` later than its `created_at`) has no event and is never one. Of a payment only the
  first attempt has one. The run judges every payment whose wait for it ended in the run: those it sent, and those whose
  status followed the chain before (`confirmed`, `broadcast`, `replaced` or `rejected`), which the statements that change
  them name. It judges them after it sent, so no payment waits for a notification on its way, and then the payments that
  still wait for their first attempt. A later attempt comes at its time (`next_attempt_at`) or follows the chain. The
  notification of `btc_outgoing` that names only the blockchain wakes the job and announces no row. What a run followed
  needs a new event when it is found again. A change can be visible a moment before its notification arrives, so a read
  that finds such a row first waits until the listening connection has received everything committed until then
  (`DatabaseListener.caughtUp`: a notification to itself, which Postgres delivers in the order of the commits; a connect
  under way is waited for), and only then judges. A missing key has no id of its own, so two losses of the same key
  before a run count as one, and a loss while its earlier notification is not followed yet is not logged.
- **Failed runs of the woken jobs.** Work an event announced never waits for the interval, also when its run fails. A
  run of `.addresses`, `.keys`, `.gaps`, `.releases` or `.broadcast` that fails is repeated from the failure on, after
  0.5 s and then twice as long each time up to 30 s (`RETRY_MIN_MS`, `RETRY_MAX_MS` in `src/sync/next-run.ts`), until
  one succeeds: after a last attempt the work would wait for the interval. Work that fails for the first time starts
  with the short pause again, whatever has been failing for long beside it, for example an address its descriptor does
  not derive. A run of `.addresses` that ends without a failure but leaves work (a timeout or a reconnect cut it short,
  a suspect waits for its decision) is repeated the same way, and so is one of `.keys` that left out a row another
  transaction held. What waits for a time of its own starts its job then: an address in quarantine (`next_retry_at`) and
  a transaction the node did not take yet (`next_attempt_at`), as a wallet with a planned time does. The time is read
  after the run, and one that came between the selection of the run and this read starts the next run at once
  (`WokenJob.wakeDue`). Work that is due and that the next runs do not finish is asked for with the growing pause above,
  not at once again and again. `test/wallets/wallet-events.db-spec.ts` shows each of them with the intervals switched
  off.
- **Blocks and reorgs.** `btc_block` keeps hash and time per height: the newest `SYNC_BITCOIN_REORG_DEPTH` blocks
  (from `blockchain.block.headers`) and the heights of the transactions (from `blockchain.block.header`). On every tip
  run the stored hashes are compared with the server's headers from the top down; on a mismatch the affected addresses are
  marked to be read again, 20 per transaction and in address order because requests write the same rows, and then everything above the
  fork point is rolled back in one transaction (blocks deleted; transactions, address rows, and outputs back to
  unconfirmed), which notifies every account that sees one of the addresses: the events of the marks come before it.
- **Gap limit.** `btc_wallet_descriptor` holds public account descriptors, checksum checked when present, a private
  key refused: the BIP-84 descriptor of the DFX Web Wallet's own wallet (`wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)`) and,
  for an imported seed (`encrypted_secret_id` set), one descriptor per script type: also
  `tr([fingerprint/86h/coin h/account h]xpub/<0;1>/*)`, `sh(wpkh([fingerprint/49h/coin h/account h]xpub/<0;1>/*))`
  and `pkh([fingerprint/44h/coin h/account h]xpub/<0;1>/*)`; for a DFX Ultra account the 2-of-3 multisig
  `wsh(sortedmulti(2,[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*,...))` with three keys, whose P2WSH addresses
  are derived with the child keys sorted ([ultra-multisig.md](ultra-multisig.md)). Every type is scanned the same way. The
  sync derives receive (`/0/*`) and change (`/1/*`) addresses until `gap_limit` (or `SYNC_BITCOIN_GAP_LIMIT`) unused
  ones follow the last used one, and sets `scanned_at` once all of them are synced. An address wallet-api added before
  is linked to its descriptor, unless another wallet account owns it (`btc_address_owner`, the account that submitted
  a signed spend of it first): such an address is neither added nor linked, since a descriptor proves no control of
  its keys. A device account another wallet account bound (`account_wallet_binding`) does not count here: this account
  goes on seeing the address and only cannot prepare from it, also when the bound wallet does not hold the address yet:
  for a `wpkh` descriptor the sync first stores that its key derives the addresses (`account_key_address`), also those
  it leaves to their owner. It then locks and writes the addresses with one statement in address order, the order of the
  requests, so the two never wait for each other in a circle.
- **Keys of wallet addresses.** wallet-api stores the public key with every address it derives for an `xpub` wallet
  (`account_wallet_address.public_key`) and the id of the account key with the address itself
  (`btc_watched_address.key_id`; it only marks the coins, and nobody reads from it who owns the address). A sync of such
  an address writes the id with its coins and transactions (`btc_utxo.key_id`, `btc_address_transaction.key_id`, where a
  payment of a device account and the account view of an `xpub` wallet read them), and notes on the row of the address
  which sync wrote them, with which key, and how many transactions there are (`rows_synced_at`, `rows_key_id`,
  `rows_tx_count`). When it writes that row, as its last statement, the trigger `wallet_address_synced` stores what the
  wallet's account sees of the address (`account_wallet_address`: `sync_state`, `used`, the balances and `tx_count`), in
  the same transaction. Requests write the row of the address as well and wait for this statement, so nothing in it
  depends on the number of coins or of wallets: the trigger writes at most 20 wallets and the one bound with the key,
  and marks the row (`wallets_left`) when more wallets hold the address; the job `.keys`, woken by the same transaction,
  then writes the others, 20 per transaction, and each of these transactions notifies the accounts it wrote: the event
  of the sync reached them before their copy did. While the mark stands, the account view and the balance history read
  the address itself instead of the copy. Where the note does not fit the key and the last sync, because a sync service
  of an earlier image wrote the rows or the address got its key during the sync, the trigger takes the stored public key
  away: the coins may lack the key, and a payment must not miss one. The job `.keys`
  (`src/sync/bitcoin/address-keys.ts`; every 60 seconds as its safety net) handles every address without a public key:
  those, the ones older than the column or derived by an instance of an earlier image, and those with coins from before
  a wallet derived them. It derives the keys from the descriptor stored with the address, reads 100 rows per statement,
  marks at most 500 coins or transactions per transaction, leaves out the ones another transaction is writing, and then
  writes the note, only when no sync wrote the address meanwhile and none of its rows lacks the key, and after it the
  public key, in two short transactions: each writes the row of the wallet once, so neither waits in a circle with the
  removal of the wallet. An address with a row left out gets neither: the work stays open and the run is repeated
  ("Failed runs of the woken jobs"), also when the transaction that held the row rolls back and no event follows. It ends no prepared
  payment: that is the work of `.releases`, which goes by `account_key_address` and needs no `key_id`. Until then
  wallet-api answers a payment of such a bound wallet 409 `AccountSyncPending` (README, "Hardware wallets"), reads such
  an address on its own for the account view, and derives nothing in the request. An address its descriptor does not
  derive keeps no key, and the run fails after it filled the others.
- **Gaps of wallets.** The job `.gaps` (`src/sync/bitcoin/wallet-gaps.ts`) scans the key of an `xpub` wallet to its end:
  the transaction that brings an address its first transaction the account sees, or takes its last one away (a shorter
  gap may fit under the cap that stopped the wallet), marks it (`btc_watched_address.gaps_left`) and wakes the job,
  which adds the missing addresses up to 20 unused ones with the top-up wallet-api runs in a request, one transaction
  per wallet. The new addresses wake the address job, whose next first transaction wakes this one again, so no read of
  the wallet drives the scan. It extends the wallets that hold the address and the `xpub` wallets of every account that
  sees it: it asked for the address, also for an address wallet or a private key or for none, or its own descriptor
  derives it. That is what a top-up counts as used. The trigger `wallet_view_gap_moved` marks every such address,
  whether or not it has a `key_id` (a top-up the cap refuses counts addresses it gives none) and whether or not an
  account that sees it has an `xpub` wallet: it cannot see one that is being added, so only the job, after the commit,
  reads who that is. A refusal for a long history sets `rows_tx_count` to 0 with the rows it deletes, so the next sync
  that finds transactions brings a first one again. The account's cap of requested addresses holds, the limit of waiting
  requests of all accounts does not: a scan that began ends. What gives a wallet an address or room under the cap in
  another way leaves work for the account and the blockchain (a row of `account_gap_work`, function
  `wallet_view_extend`) and wakes the job, always in the transaction that does it. It does not ask which wallets there
  are: one that is being registered beside it is not visible to it. The job reads the wallets after the commit, extends
  them, and deletes only the rows it read, so one written meanwhile, or whose wallet failed, is followed by the next
  run. The count of the cap has one definition (`requestWatchedAddresses`): the account's requests that are recent or of
  an address of its wallets, without the addresses of its own descriptors (unless another account owns the address) and
  without those of its bound wallets. The triggers are on the tables this definition reads, not at the callers, so a new
  code path cannot miss them. Such changes are the removal of any wallet (its addresses come to the key that derives
  them, and its older requests count no more), a proof (the addresses of a bound wallet do not count), an address a
  bound wallet adds, whether in a request or in this job (`wallet_view_address_added`), an address a registered
  descriptor derives or takes over (`wallet_view_derived`, `wallet_view_taken_over`), an owner of such an address that
  goes or changes (`wallet_view_disowned`; no role may do it), a deleted request, the expiry of the request or the watch
  row of a used address no wallet holds, 180 days after it was last asked for (the account sees it no more, so the gap
  may be shorter and fit; trigger `wallet_view_forgotten`), or of an address that still carries `gaps_left` (it lost its
  transactions and expired before the job ran: the mark passes to the account), an expired request of a wallet account
  that starts again (trigger `address_requested_again`: the account sees the address again only after the next sync, so
  until then the gap may be shorter and fit, also while that sync fails), and a top-up that finds an address used
  which was not when it measured the gap, because a sync committed in between. A new `xpub` wallet is marked by its own
  insert, whichever image writes it (`account_wallet.extend_at`, trigger `wallet_view_xpub_added`): what is committed
  while the wallet is being added reaches it with the job's first look after the commit. The migration
  `1799578200000-DeviceAccountIndexes` leaves work for every account with an `xpub` wallet. One change that makes room
  has no transaction: a request leaves the count 30 days after it was last made, whether or not its row is deleted then
  (that of a used address stays for 180 days). The time is known when the cap stops a wallet, so `extend_at` keeps it
  (`capRoomAt`; `infinity` where only another change makes room), and the job plans its next run for exactly the
  earliest of these times (`WokenJob.wakeIn`). It is no interval: nothing is asked in between, the time is stored, and a
  restarted service plans it again with its first run. The expiry deletes only requests that left the count before, so
  it makes no room itself. A renewed request never goes back in time (`requestWatchedAddresses`), also when its
  transaction began before the one that renewed it last, so no request leaves the count earlier than planned. A mark
  goes last and only when it is still the same; a wallet that fails keeps it, and the run is repeated ("Failed runs of
  the woken jobs"). Its interval of 60 seconds is only the safety net ("Lost events of the woken jobs").
- **Payments from a bound key.** The job `.releases` (`src/sync/bitcoin/key-releases.ts`) ends for good what other
  accounts had prepared from the addresses of a key a proof bound or moved, or whose bound wallet was removed (README,
  "Hardware wallets"). The transaction of the proof leaves one row of `key_release_work` (trigger `key_bound`), the one of
  the removal a row with the account that held the key and the time (`key_unbound`, also when the whole account is
  deleted), and wakes the job. From that commit on the binding blocks these payments, and after a removal the row does
  (`blockedByRemoval` in `src/bitcoin/chain/device-account.ts`): every payment of another account whose transaction began
  before the removal. So a late job lets none of them through; it frees their coins and tells their accounts, each by the
  trigger on the payment. It reads the addresses of the key (`account_key_address`), under the lock of the key, and looks
  for the payments of 250 addresses per transaction, so no lock of a payment stands for the whole key. Each of these
  statements reads the holder and the removals of the key anew: a key that moves meanwhile leaves work of its own, and the
  payments of the new holder stay. The last transaction holds the lock of the key, looks at the addresses derived since,
  and deletes the rows the run read, so a payment a removal blocked is ended before its row goes. A key that fails keeps
  its rows, the run goes on with the other keys and is
  repeated ("Failed runs of the woken jobs"). Its interval of 60 seconds is only the safety net.
- The tip and an address write of a blockchain never run at the same time, so a rollback never interleaves with an
  address write.

## Reload of the balances

An account asks for a fresh comparison of its stored balances with their source (README.md, "Reload of the balances").
No part of the service reads for it alone: each part that reads a source of balances registers it while it is built
(`SyncContext.balanceReloads`, `src/sync/balances/balance-reloads.ts`), and the job `balance-reloads` stands between
them and wallet-api.

1. `NOTIFY balance_reload` starts the job. It takes up every row of `balance_reload` without an end and wakes the sources.
2. Each source has its own job read the account again and says so once the answer is stored. Only a read that began after
   the source took the reload up counts; whatever started that read is the same. A source where the account has nothing
   answers at once.
3. The last answer starts the job again, which writes `done_at`.

| Source                 | What reads                       | Answered                                                                        |
| ---------------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| `bitcoin.<blockchain>` | `bitcoin.<blockchain>.addresses` | every watched address of the account is read and stored                         |
| `evm.<network>`        | `evm.<network>.addresses`        | the address of the account is stored with the native coin and every token       |
| `spark`                | `spark.sessions`, the wallet     | the wallet is synced and its balance stored, or the account has no live session |

- **Bitcoin** reads the addresses of a reload last in a run, at most 100 per pass and in turns over the accounts
  (`AddressReloads`); while some are left the next run follows at once. Before each of them the run reads what the server
  has told of meanwhile, in the mempool or in a block, and what a reorg left to be read again (`readReloads`), so a
  payment waits for one address of a reload at most. A run asks the database for the addresses of at most 25 open reloads
  (20 that can be read, 5 that wait for the probe) and at most 101 of each, however many are open. An address in
  quarantine is read by the probe once its time has come, and keeps the reload open until then. One refused for its long
  history does not count.
- **EVM** makes the address due, so it is read at the newest block, or at the next one when it was read at that already. A
  token that does not answer keeps the reload open. An address whose reload is open for 5 min is made due once more. The
  reload itself asks for no look at the transfer index. Its read is a read of the address like any other, so it can open
  the look an open difference of the native coin is due for, which `evm.<network>.index` then asks.
- **Spark** can ask the operators only through the wallet a device opened. A sync that began before the reload does not
  answer it: when that sync has stored what it read, the next one follows at once, without a run of a job in between. A
  session whose wallet is not open yet, or whose sync fails, keeps the reload open until a sync succeeds or the session
  ends. Without a session nothing can be compared, and waiting for a device would leave the reload of every closed wallet
  open for good, so the source answers.

A source that cannot be read, as a server that is down or an EVM provider that is not configured while the family is on,
never answers: the reload stays open and the other sources are stored all the same. What is answered is kept in the
process only, so after a restart every source of an open reload is asked again. A family or network that is off registers
no source.

The interval of the job, 60 s, is only the safety net. `balance reload event missed`, with the number of reloads: a run
ended reloads whose notification never arrived although the listener was connected. The name in the notification is the
account and the time of the request in microseconds (`src/balances/balance-reload-key.ts`). Requests of two accounts do
not wait for each other.

## Portfolio

The portfolio job (`src/sync/portfolio/`) computes, per wallet account, the total value of its wallets and the history
of it for the chart, so that `GET /v1/wallet/portfolio` and `GET /v1/wallet/portfolio/history` answer stored rows only
(README.md, "Portfolio"). It runs only while the feature `portfolioHistory` of the environment is on
(`src/config/environments/<env>.ts`, which alone says where it is on); while it is off the module has no
job, the tables stay as they are, and the routes answer 403. It reads only the database: the Bitcoin rows the chain
sync keeps and the prices of the price jobs. `SYNC_PORTFOLIO_INTERVAL_SECONDS` (optional, 5 to 30, default 30) is
the pause between two runs of the job `portfolio`; at most 30, because the routes answer an account `stale` after 2
minutes without a look of the job, which allows four missed runs. A change of the stored balance of a Spark wallet (the
first one, until which the total of a new wallet is unknown, included) or of a stored payment also requests a run, by an
event ("Events of the operators" below) or a sync ("Order of work" below), and so does a change of a Waystone balance
(source `waystone` below).

Tables (migration `1798800000000-PortfolioHistory`; only the sync service writes them, wallet-api reads them):

- `portfolio_account`, one row per wallet account: the total value per currency, the md5 of the wallets it was
  computed from (`wallets_key`), the key of all its inputs (`inputs_key`), `computed_at` (the time of the current
  points), `checked_at` (the job's last look at the account), and `synced_at` (up to when the computed values are known
  current: the time of the computation, or the last confirmation of a chain tip that was behind then, or the last sync
  of fiat balances that were stale then, or the time a Waystone balance that was stale then was last known current
  (source `waystone` below), whichever is earliest; the routes answer it as `syncedAt` while a holding is `stale`).
- `portfolio_holding`, per account, `asset_id`, and `source`: `state`, the current `balance` (smallest unit,
  `numeric`; null exactly while `syncing`), `test_value`, the value per currency, and the `decimals` and `price_asset`
  that value it.
- `portfolio_point`, per holding, `resolution` (the period), and `time`: the balance and its value per currency at
  each time of the grid of the period; none while the holding syncs.
- `portfolio_total_point`, per account, `resolution`, and `time`: the total value per currency at the same times; null
  where a holding's value is not known.

`asset_id` is the text key of the asset registry (`<network id>:<symbol>`, for example `Bitcoin:BTC`), or `fiat:EUR`
and `fiat:CHF` of the source `fiat` (migration `1799120000000-PortfolioFiatHolding`), without a foreign key;
`source` is a short name (`chain`, `fiat`, `spark`, `waystone`). A further asset or source adds rows, no columns, and each holding is one
asset of one source, so nothing is counted twice. Each value is a column per currency (`value_chf`, `value_eur`,
`value_usd`). A value that is not known is null, never 0. The rows stay per network: `GET /v1/wallet/portfolio` sums
them by asset (`holdings`) with the asset the registry states for each `asset_id` (README.md, "The same asset on several
networks"), so a new entry of the registry needs its asset there and nothing here.

**Sources.** `chain` (`bitcoin-portfolio-source.ts`): per Bitcoin blockchain on which the account registered a
descriptor or asked for an address, one holding of BTC (`<blockchain>:BTC`) over the addresses of its descriptors
(the `wsh(` descriptors of its DFX Ultra accounts included; without the addresses another account owns by a signed
spend, `btc_address_owner`) and the addresses it asked for whose request has not lapsed (`requestLapsed`: not expired, or a
fixed address a wallet of the account holds, `account_wallet_address`), each address once. Its current balance is the
confirmed plus unconfirmed balance of the addresses;
its history is the net change per confirmed transaction of these addresses together (a transaction between two of
them counts once, with its fee) at its block time. Test networks are valued with the BTC price and flagged
(`test_value`), as in `balance-history`. Only the blockchains of `SYNC_BITCOIN_BLOCKCHAINS` (section "Bitcoin") are
read: a wallet on another blockchain is never synced by this sync service, so it has no holding.

`fiat` (`src/sync/dfx/fiat-portfolio-source.ts`, section "Fiat balances"), only while the features `fiatBalances` and
`dfxHistory` are on as well (`fiat` of the job's configuration): the holdings `fiat:EUR` and `fiat:CHF` of the
account's `active` DFX link, valued at the rates of `dfx.fiat-rates`, which the module then schedules next to the
portfolio job. The link is then a wallet of the account (`walletPartsSql`, with its `linked_at`), and the key of the
account's inputs also holds each fiat balance (its amounts and since when it is known: the earlier of its source time
and the link, `FIAT_KNOWN_SINCE_SQL`), each movement, and whether the last fiat sync is within five minutes of the run;
neither the time of each fiat sync nor the source time of each answer: a fiat sync that changes nothing makes no
account due, one that turns the balances stale or current again does. A fiat holding is `syncing` before the first
fiat sync, `stale` (and the account's `synced_at` no later than the last fiat sync) once that sync is older than five
minutes.

`waystone` (`src/sync/waystone/waystone-portfolio-source.ts`), only while the network `Waystone` is effective in this service
(`waystone` of the job's configuration): one holding `Waystone:BTC`, a test value, for the live address of the account. The
job reads it through the functions `waystone_portfolio_*` of the migration `1799581500000-WaystonePortfolio`, because the
sync role may not read which account an address belongs to; they answer no script.

- Balance: the stored outputs of the address. `syncing` until a scan read this registration of the address, also when a scan
  for another account with the same address stored outputs of it, without holding back the other
  holdings of the account; an address the scans leave out from the start, or left out when the migration came, stays so until one reads it. `stale` while the node or the last scan is not current, by the rule of `balanceStale` of `GET
live/account`, also when a later scan had to leave the address out: `waystone_address_read` keeps that it was read, so a
  last balance of 0 stays known. A stale balance was last known current at the end of the last scan that got through; once
  a later scan left the address out, at the later of the first scan since the address was last left out (or registered) and
  the last change of its balance (`known_at` of `waystone_portfolio_state`). The key and the holding of an account are read
  for one time of the database, taken first in the transaction that computes it (`waystoneTime`), so both say the same when
  the 60 s end between the two. The keys of all accounts are read the same way, in a transaction of their own.
- History: `waystone_balance_change`, one row per script and transaction of the sync service that changed its outputs. A
  trigger on `waystone_utxo` writes it, because the outputs hold no time and a spent one is deleted. Its time is the start
  of that transaction, which one change per transaction needs, so it may lie before the outputs were stored by as long as
  the scan took. The migration starts
  it with the balances stored then. The changes of a script go once no account has it as its live address and no output
  of it is stored: with its last output, or with the next scan of all addresses (`waystone_scan_forget`). Those of a live
  address stay, because they are its history: at most one row per transaction of a scan that changed its outputs, without
  a fixed bound while it is in use.
- Event: triggers send `NOTIFY waystone_portfolio` in the transaction of a write that changes an output,
  the live address, the proof of its scan, or whether the node or the last scan counts. The payload is the number of
  the transaction, which also stays in `waystone_portfolio_mark` with the channel: the mark of this notification. The module listens
  (`DatabaseListener`) and requests the job `portfolio`. The event comes from the database, so it also arrives when an
  isolated worker runs the Waystone job (section "Welcome grant", "Isolated worker").
- End of a current balance (`src/sync/waystone/waystone-portfolio-deadline.ts`): a balance becomes old 60 s after the last
  check of the node or the last scan, whichever is earlier, and nobody writes anything then. That time is known beforehand,
  so the module has one timer for exactly that time, which requests the job `portfolio`; it is no poll. A check or a scan
  that ends as the one before sends `NOTIFY waystone_portfolio_check`, with a mark of its own, also beside the one of a change in the same transaction; the module
  then reads from the database when the state ends now (`changes_at` of `waystone_portfolio_current`) and sets the timer
  again, and so does every run of the job. So `stale` reaches the open wallet when `GET live/account` begins to answer
  `balanceStale`, also when the worker that runs the Waystone job has stopped. A check written while the one before still
  counted, but committed after that had ended, is no change for the triggers; the same read finds that the balance is
  current again and requests the job. It also requests the job when the end before has passed and its timer has not fired
  yet, even if the read before found the balance current as well. That timer is not cancelled.
- A run beside such a change: a run first reads the state, then the keys of all accounts and each account it computes, each
  in a snapshot of its own with the time of the database taken after it. When one of them finds another state than the first
  read, the run requests the job once more, and the next run reads everything after that. This covers a check committed
  between the snapshot and its time and read before the end: for its notification nothing changed, but the run read the
  account past the end. So what a run leaves stored agrees with its first read, or the next run is already requested.
- Safety net (`src/sync/waystone/waystone-portfolio-net.ts`): the interval of the job only finds lost events. Each run
  takes the marks (`waystone_portfolio_marks()`) before it reads the accounts; a mark whose own notification does not
  arrive within 2 s after it was taken is logged as a defect of the event path, with the number of such notifications and no
  account, address or amount: `change of Waystone found by the portfolio without its notification`. Another notification
  stands for none, whenever it arrives, also not the other one of the same transaction. Not judged: the first run and the run after a connect of the
  listener (the catch-up), and the changes without a notification after more than 10,000 notifications between two runs: the
  net keeps the newest 10,000 (`WAYSTONE_MARKS_KEPT`) and logs the number of these changes as
  `changes of Waystone found by the portfolio, their notifications not judged`. Not logged: a mark no run took within an
  hour, which the next scan of all addresses removes, and one whose 2 s the end of the process cuts off. A write the
  triggers take neither for a change nor for a check has no mark. A lost `waystone_portfolio_check` is logged the same way, by
  its own mark. It matters when the check was committed only after the one before had ended: the balance is current
  again, and without the notification only the interval finds that. Any other lost check leaves the timer of the check before,
  which starts a run that sets the next one; it is logged too, because the net does not tell the two apart. The end of a
  current balance is no write and has no mark: when a run or a check finds that it has passed and its timer does not fire
  within 2 s, that is logged as `end of the current state of Waystone found by the portfolio without its timer`, whatever
  other runs and checks find within these 2 s.

What each kind of transaction announces; "change" is `waystone_portfolio`, "check" is `waystone_portfolio_check`. Each
write of a transaction announces for itself, and the transaction sends each channel it used once. A check of the node
announces a change when it is the first one (also of another rules generation), or when the node becomes unusable or usable
again, also after more than 60 s without a check; else a check. The end of a scan announces a change when it is the first
one, is left out the first time, gets through again, or comes after more than 60 s without one; else a check, and nothing
when it is left out again. "The node changes" and "the scan changes" mean these changes:

| Transaction                                                                                                               | Change                                 | Check                                                  |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------ |
| registration of an address, another one or another rules generation                                                       | yes                                    | no                                                     |
| the same address registered again                                                                                         | no                                     | no                                                     |
| scan that finds nothing new, with its check of the node                                                                   | only when the node or the scan changes | yes, unless the node and the scan both change          |
| scan that changes outputs (payment, grant, reorg), reads a new address, leaves one out or removes the proof of a gone one | yes                                    | yes, unless the node and the scan both change          |
| short run for a new address                                                                                               | yes                                    | yes, by the check of the node, unless the node changes |
| short run for an address already read, without new outputs                                                                | only when the node changes             | yes, by the check of the node, unless the node changes |
| scan left out, the first time; or the first that gets through again, or after more than 60 s without one                  | yes                                    | yes, by the check of the node, unless the node changes |
| scan left out again                                                                                                       | only when the node changes             | yes, by the check of the node, unless the node changes |
| check of the node that makes it unusable or usable again                                                                  | yes                                    | no                                                     |
| check of the node that ends as the one before, also unusable                                                              | no                                     | yes                                                    |
| removal of an account: its stored portfolio goes with it                                                                  | no                                     | no                                                     |
| a transaction that rolls back; `up` and `down` of the migration, after which the first run of the service catches up      | no                                     | no                                                     |

A payment or a grant changes no balance before a scan stores its outputs, so its own rows announce nothing here. What
happens to a notification:

| Case                                                                         | Result                                                                                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the change is lost, alone or while the check of the same transaction arrives | logged; the run that takes its mark repairs the portfolio                                                                                               |
| the check is lost while the change of the same transaction arrives           | logged; changes nothing a wallet sees, because the run of the change reads the end itself                                                               |
| the check is lost, no change beside it                                       | logged; it changes an answer only when it was committed after the one before had ended                                                                  |
| both are lost                                                                | logged, as two                                                                                                                                          |
| late, within 2 s after a run took the mark                                   | not logged                                                                                                                                              |
| later than that                                                              | logged once; it still starts the run or the read                                                                                                        |
| twice, or in another order                                                   | nothing: each settles only its own mark                                                                                                                 |
| sent while the listener was away                                             | logged when a run took the mark before the reconnect; else the run after the reconnect reads everything and is not judged                               |
| arrived, but the read of the end fails, or the run it starts                 | logged as that failure; the timer stays, and the next run of the job reads again                                                                        |
| lost among more than 10,000 notifications between two runs                   | logged as not judged                                                                                                                                    |
| mark taken by no run within an hour                                          | not logged by itself: the service was away, and its first run reads everything, or every run failed before it took the marks, which is logged each time |

**A run.**

1. Reads the prices its holdings use (`price_quote`, `price_point` of `btc`, `eur` and `chf`) and the chain tips once. A tip is current while it was confirmed
   within the last minute and the index is at most 2 blocks behind its node (`syncState` of the routes).
2. Reads, in one query, the key of every account with a wallet: the md5 of its wallets (descriptors, and requests with
   the time of their first request) and the md5 of every row its portfolio depends on (how far each descriptor is
   scanned, the status, sync time, and balances of each address, whether another account owns one, whether a request
   expired). A new transaction, a reorg, or a late block time makes the chain sync read the address again, which changes
   its sync time and so the key.
3. Deletes the portfolio of every account without a wallet.
4. An account whose stored `inputs_key` equals the hash of its key with the series prices, the tips, and the current
   15-minute step is current: only its `checked_at` moves. The series prices are the first price of each series and the
   prices it gives at the times of the grid before now (`seriesVersions`), not the time a series or a current price was
   written. The series are kept: the current price only replaces or adds the newest point of each series, which
   normally lies after the grid times and so makes no account due (while the source time lags behind a step boundary,
   each new price written before that boundary makes the accounts due once more); `price-history-<p>`, which drops old
   points and fills holes every 10 minutes, makes the accounts due when it changes the first price of a series (as the
   start of a fixed period moves on, mostly at every run of `1d`) or a price at a grid time. Every other account is
   computed again, those never computed first, then those checked longest ago, at most 100 per run; with more due, the
   job runs again right after.
5. Computes each due account in a database transaction of its own (repeatable read, so it sees one snapshot of the
   chain rows): its holdings, the points of every period, the totals; then writes the account and holdings rows and,
   of the points, only those that are new, changed, or gone. So a late transaction or a reorg rewrites the points from
   its block time on, a new series price only the points at its times, and the passing time only the points that enter
   or leave a period. A holding computed before whose wallets sync again is kept instead (below).
6. When a current price differs from the one of the last revaluation (or after a start), revalues in one transaction
   and in SQL, for all accounts at once, what depends on the current price alone: each holding's value, the totals, and
   the current points (those at `computed_at`) of the holdings and totals. It writes only the rows whose values change;
   no series is computed and no other point is written. The arithmetic is that of the computation (double precision,
   half a cent rounded up), so the next computation of the account gives the same values.

**The grid.** Every period has fixed times aligned to Unix time 0: every 15 minutes for `1d` (96 points), 2 hours for
`1w` (84), 8 hours for `1m` (90), 4 days for `1y` (91 or 92), each followed by the current point at the time of the
computation; `all` starts at the step before the account's oldest transaction, with a step of 1 day doubled until at
most 119 steps fit. All holdings of an account share these times, so a total point is the sum of the holdings' points
at the same time. A step point has the confirmed balance at its time (a dip below 0 from block times out of order is
0); the current point has the confirmed plus unconfirmed balance. A step point is valued with the last price at or
before its time of the series of its currency and period (the first price when it is older); the current balance and
the current point with the current price, so the current point of the total is the total.

**States and the initial synchronization.** A holding is `syncing` while one of its wallets has not finished its
initial synchronization: a descriptor not scanned to its gap limit (`scanned_at` null), an address not `synced`, or a
requested address not synced since the account first asked for it. Its balance and values are null, it has no points,
and the account's total and total points are null: missing data is never stored as a confirmed 0. A holding is `stale`
while its blockchain's tip is not current or a confirmed transaction has no block time yet; it is computed all the same.
The states of the other sources are named above ("Sources").
The routes add two cases from the database: an account whose wallets differ from `wallets_key` (a wallet the job has
not computed yet, or one removed) is `syncing` with every holding answered `syncing` and its balance and values null,
and one whose `checked_at` is older than 2 minutes is `stale`. The initial
synchronization never blocks a route: registering a wallet writes request rows only, as before, and the routes answer
`syncing` until the job has computed it.

**Synchronized again is not the initial synchronization.** An address of a holding the job computed before can leave
`synced` again: a reorg sets it back to `pending` (or keeps it in `error`), the probe pauses it after errors, and a
descriptor whose gap grew is scanned again (`scanned_at` null). When the account still has the wallets it was computed
with (`wallets_key`) and a holding stored as `synced` or `stale` has such a wallet, the job keeps the stored portfolio
of the account as it is (balance, values, points, totals; nothing is deleted, nothing becomes 0 or null), marks every
`synced` holding of the account `stale` (none is computed again meanwhile, also one on another blockchain; a holding
still in its initial synchronization stays `syncing`), and moves only `inputs_key` and `checked_at`; a new current price still revalues its current values.
Once the wallets are synced again, their key changes and the account is computed again. A new wallet (other
`wallets_key`) is an initial synchronization: `syncing` as above. A requested address refused for its long history
(`error`, `history too long`) is not synced again while its request lives, so it is no such re-sync: the account is
computed with that holding `syncing` (its balance null, its points dropped), and its other holdings stay current.

**Reorgs and late transactions.** The chain sync rolls back above the fork point and reads the affected addresses
again (section "Bitcoin"). While they are not synced again, the computed holdings of the account keep their stored
points, `stale` (above). Once they are synced, their key changes, the account is computed again in the next run, and only the points
from the first changed block time on are written; the points before the fork stay the same rows. A transaction
learned of late is the same: it is counted from its block time, the earlier points stay.

Scale: a run reads the keys of all accounts with one query over the descriptors, requests, and watched addresses, and
computes only the due accounts. A rewritten price that changes nothing makes no account due. A new current price
revalues the current values of all accounts in four set-based statements, without computing a series. The first price
of a series that moves as a fixed period moves on (at almost every run of `price-history-1d`, every 10 minutes), a
series price that moves at a grid time, and the next 15-minute step make every account due, so each account is computed
about every 5 to 10 minutes; its writes stay small because only changed points are written. An instance with many
accounts works through them in batches of 100 per run, the job running again at once while accounts are due.

## Spark

The Spark part (`src/sync/spark/`, [spark-spike.md](spark-spike.md), step S2) runs only while the spark family of the
environment is on (`walletFamilies.spark` in `src/config/environments/<env>.ts`). Then:

- **SDK.** Breez SDK Spark `0.28.3` (Node build) in server mode (`defaultServerConfig`, no background work), on mainnet
  on every deployed server, Develop, Staging and Production alike (a deviation by the owner's decision from the rule of
  CONTRIBUTING.md, "External providers: mocks on Develop and Staging"). It is the only Spark backend of a deployed
  server: no simulator, no fallback and no switch for another backend; without `SPARK_BREEZ_API_KEY` the Spark part
  refuses to start and the sync service does not start. The Spark simulator exists for automated tests only (section
  "Spark simulator: a test double only" below). One instance per wallet whose device holds a live session (`spark_session`, seen within the 60 s
  that the endpoints use as well, `src/spark/spark-session.ts`); it is closed when the session ends, once its current
  work is done. At most `SPARK_MAX_PARALLEL_OPENS` wallets build their instance at the same time; the steps of an open
  that wait for the device (the operator login when private mode is turned on, at every open) run on the wallet's own
  queue, so a device that does not answer delays only its own wallet. At most `SPARK_MAX_OPEN_WALLETS` instances exist
  at once; the accounts that have waited longest for an instance are opened first. A wallet that failed to open is tried
  again after a minute, twice as long after each further failure in a row, at most after 30 minutes; a failure is
  forgotten after an hour without one. A failure only delays when an account is due again, never its place among the
  waiting.
- **Leases.** An instance is a lease, not held for the life of a session. While accounts wait for one, open wallets
  whose lease is over are closed (as many as the waiting need, those open longest first) and their accounts wait again,
  behind those that waited before them. The idle time is 2 minutes, or two sync intervals
  (`SPARK_SYNC_INTERVAL_SECONDS`) if that is longer; the lease is 5 minutes, or the idle time if that is longer. A
  wallet's lease is over when it has had no receive or send work for the idle time (a sync does not extend the hold,
  but one that is queued or running postpones the idle close), and in any case once it has been open for the lease,
  then also with work going on: the close waits for the work that runs, and queued requests stay in their tables for
  the next open (within the request timeout below). A prepare that runs, and a package the wallet prepared while it
  may still be signed or published (prepared or signed, not expired; one the device refused, or that failed or was
  published, no longer holds it), keep the lease from ending, also past the lease, so a send the device signs in time
  is published. A publish attempt that ends with an error before its claim (a database error, for example) leaves the
  package held, and the next run of `spark.requests` tries again. When too few wallets can close for the accounts that wait, wallets past their lease that a prepare or
  package holds are picked as well, those open longest first; a picked wallet starts no further prepare, also none
  queued before (the send stays requested for the next open), and closes once nothing holds it any more. Wallets that
  no waiting account needs go on preparing, also past their lease. A prepare whose wallet closed meanwhile (its session
  ended) stores no package. An account that starts to wait gets an instance once the accounts that waited before it
  have theirs: while no more accounts wait than `SPARK_MAX_OPEN_WALLETS`, within about one lease plus two runs of
  `spark.sessions`, or longer by the one prepare running on the picked wallet at the end of its lease (which has no
  time limit of its own: each device signature is limited by `SPARK_SIGN_TIMEOUT_SECONDS`, the SDK call as a whole is
  not) and that package's lifetime (`SPARK_PACKAGE_LIFETIME_SECONDS`), however long the other sessions stay live; with
  more accounts waiting, the wait grows by about one lease per `SPARK_MAX_OPEN_WALLETS` accounts ahead. Without
  accounts waiting, nothing is closed early. A request that waits
  for an instance still counts against `SPARK_REQUEST_TIMEOUT_SECONDS`: a receive or send request that is not taken up
  within it fails with `no-session`, also while its session is live and its wallet waits; with more accounts waiting
  than `SPARK_MAX_OPEN_WALLETS`, or with a pending package at the end of a lease, the wait can exceed the default
  600 s.
- **One instance per identity.** A session on an identity whose wallet another account holds (opening, open or
  closing), or that an earlier session of the same run took, is not opened (wallet state `failed`, `identity-in-use`);
  wallet-api already allows only one open session per identity and binds it with a proof of the identity key. Such a
  refusal is no failed open: it starts no backoff, takes no instance of `SPARK_MAX_OPEN_WALLETS` and is checked again
  on every run until the other wallet is gone.
- **Requests.** Each run of `spark.requests` reads at most 100 open receive requests and 100 open sends, at most 10 per
  account (the open cap of the endpoints) and in turns: every account's oldest request first, then every account's
  second, and so on. The endpoints check that cap under a lock per account, so requests that arrive at the same time
  cannot pass it together.
- **What the SDK reaches.** The Spark operators, the SSP and Breez (with the API key), and, while `lightningAddress` is
  on and the network `Lightning` is switched on (README.md, "Wallet networks"), the environment's LNURL server for the
  register of the job `spark.address` (below); nothing else. While it is off, the SDK is built without an LNURL server
  (`lnurlDomain` unset): the SDK's mainnet preset names Breez's hosted
  one, and with a domain every `syncWallet` would read the wallet's Lightning address there with a request the
  identity key signs, on a client of the SDK's own that `withLnurlClient` does not replace
  ([spark-spike.md](spark-spike.md), section 7; `test/sync/spark/spark-sdk-lnurl.db-spec.ts` runs such a sync with the
  pinned SDK). Its chain service
  is the sync service's own (`src/sync/spark/spark-chain-service.ts`): tip and fee rates from `btc_chain_tip` and
  `btc_fee_estimate` of `Bitcoin`, every other chain lookup refused, so Spark's on-chain deposits and withdrawals stay
  off. The fiat service and the LNURL client refuse every call, and the SDK's external input parsers are off: wallet-api
  accepts only Spark addresses and BOLT11 invoices as send destinations. The SDK's LNURL domain is never its default
  (`lnurlDomain`, `breez.tips` by default on mainnet): while `lightningAddress` or the network `Lightning` is off it is
  cleared, so the SDK builds
  no LNURL server client and a sync neither reads payment metadata from an LNURL server nor asks the device to sign for
  it ([lightning-address.md](lightning-address.md), section 3; `test/sync/spark/spark-sdk-lnurl.spec.ts`); while it is on, it is
  the environment's own LNURL server (below). A send amount in fiat never reaches the SDK:
  the endpoint converts it to sats with `price_quote` and stores the sats (README.md, "Spark sends"). No call of the
  sync service reaches the fiat service: in server mode SDK `0.28.3` uses it only for `listFiatRates`, `listFiatCurrencies` and its cross-chain
  flows, and the sync service calls none of them (`test/sync/spark/spark-chain-service.spec.ts`; measured,
  [spark-spike.md](spark-spike.md), section 7). Fiat values of Spark amounts come from the endpoints out of
  `price_quote` (`GET /v1/wallet/prices`). Owner's decision of 2026-12-11: because wallet-api serves the rates from
  its own database, the fiat rates for Spark are done and do not block switching Spark on. The transfer measurement
  of [spark-spike.md](spark-spike.md), sections 7 and 8, is still open and still blocks it.
- **Storage.** `SPARK_STORAGE` holds the SDK's state, among it the preimages of Lightning payments and its session
  tokens. It must be a database of its own: the sync service refuses to start when it names the database of
  `SYNC_DATABASE_URL` or `DATABASE_URL`. Neither `wallet_api` nor `wallet_sync` needs access to it. All wallets share
  it: with Postgres the SDK keeps each wallet under its own tenant, the identity of its signer, from SDK `0.28.3` on
  (before, every wallet with a remote signer shared one tenant and saw the others' payments;
  `test/sync/spark/spark-sdk-tenant.db-spec.ts` checks it with the pinned SDK). A directory keeps each identity in a
  directory of its own.
- **Lightning address.** While the wallet feature `lightningAddress` is on and the network `Lightning` is switched on as
  well (README.md, "Wallet networks")
  ([lightning-address.md](lightning-address.md), sections 3 to 7), the job `spark.address` registers each open
  wallet's own Lightning address with the environment's LNURL server, once: the SDK's `lnurlDomain` is
  `http://<SPARK_LIGHTNING_ADDRESS_DOMAIN>`, and that domain resolves to the LNURL server's private address only in the
  sync service's container (a host entry). Before each register the job checks that the domain resolves to exactly
  `SPARK_LNURL_SERVER_ADDRESS` and registers nothing otherwise. The name is derived from the domain and the identity
  (`src/sync/spark/lightning-address-name.ts`, section 5). The row of `spark_lightning_address` is inserted
  `requested` at the first session, moved to the session's account when the identity is bound to another, and becomes
  `registered` when the server answers exactly `<name>@<domain>`; otherwise `failed` with `sign-refused`,
  `sign-timeout`, `unreachable`, `server-error`, `rate-limited` (the server's 429) or `name-taken` (its 409 for a name
  taken or reserved), tried again after a minute, twice as long after each further attempt, at most after 30 minutes;
  `rate-limited` after 24 hours, `name-taken` never (it logs an error). While the feature is off the job does not
  exist and the SDK's `lnurlDomain` stays cleared.
- **Signers.** The SDK gets proxy signers. Every call becomes a row of `spark_sign_request` with the job that caused it
  (`session`, `claim`, `receive`, `send`, `address`); the device answers through wallet-api. Each wallet runs one piece
  of work at a time, and the label is the job that runs; the operator login is always `session`, and it is forwarded
  only for a login challenge of an operator or the SSP issued to the wallet's identity now (`login-challenge.ts`). In the
  job `address` a `signMessage` is forwarded only when its bytes are exactly the register message of the job's row (its
  domain and name, the hash of `Pay to <name>@<domain>`, a timestamp within 600 seconds); any other `signMessage` of
  that job is refused as `lnurl-register`. In every other job a `signMessage` is forwarded only as the signing payload
  of a claim package the device just prepared, once per claim and in the job that prepared it (SDK `0.28.3` ends every
  claim with it; `claim-payload.ts`); a message of an LNURL server is refused there, and on every other call that could
  sign it in every job (`lnurl-message`), any other `signMessage` as `sign-message`, all without a row
  ([spark-spike.md](spark-spike.md), section 6.2). The calls the device never signs, in any job (the static deposit
  and watchtower calls, `prepareTokenTransaction`, `signSparkInvoice` and `signLeafRefundSpend`; `NEVER_SIGNED_METHODS`),
  are refused here with the code `never-signed`, without a row. The identity public key comes
  from the session, leaf public keys are cached (in memory per wallet instance, and in `spark_leaf_key` by account,
  identity key and leaf id, so after a restart or a reopen the table answers a leaf while its row is stored;
  `spark.purge` deletes rows older than 30 days, after which a leaf still held is asked for once more; see
  [spark-spike.md](spark-spike.md), section 4); nothing else is signed here. A claim (SDK `0.28.3`,
  `sign_claim_refunds`) asks for the key of each of its leaves one after the other, each waiting for the device; its
  `prepareClaim` names those leaves already. So once the row of a `prepareClaim` of the jobs `claim` or `send` is
  written, the proxy looks up the keys of its leaves that are neither in memory nor on their way, as a key call does
  (`spark_leaf_key` first, then the device), labelled with the job of that `prepareClaim`, in rounds of at most
  `MAX_EARLY_KEY_REQUESTS` (19): the claim and its first round fit into one poll of the device
  (`SPARK_LIMITS.signRequestBatch`, 20, oldest first, so the claim comes first) when the device sees them together,
  though a poll may also hand out the claim alone, as soon as its row is visible. The next round starts once the claim
  and every lookup of the round before are answered. A key call for a leaf whose key is on its way waits for that
  lookup, so no leaf is asked for twice at once. An early request that fails is not remembered and fails nothing, and
  the claim starts no further round: after a refusal or a timeout the SDK's own call asks the device as without it,
  after a stop of the bridge it fails at once with `SignStoppedError`, as without early requests; a `prepareClaim` the proxy
  refuses itself makes none, and one the device refuses or does not answer starts no round after its first.
  `supportsAdaptorV2` answers `false`, so
  no FROST job carries the flag `adaptorV2`, which the device signer (SDK `0.28.3`) refuses. The operator login waits at most
  `SPARK_LOGIN_SIGN_TIMEOUT_SECONDS` (operators refuse after one minute), every other call `SPARK_SIGN_TIMEOUT_SECONDS`.
  A waiting call learns of the answer from the notification `spark_sign_answer` (and polls once a second as a
  fallback).
- **Leaf cap.** The answer of a device to `prepareClaim` and to `prepareTransfer` grows with the leaves the request
  covers (about 5.3 KB per leaf: 74,664 bytes for a swap of 14 leaves), and wallet-api stores an answer or a signature
  of at most 512 KiB (`SPARK_LIMITS.maxAnswerBytes`, README.md, "Spark"). The proxy signer therefore asks a device to
  sign for at most 48 leaves at once (`MAX_SIGN_LEAVES`: what fits into half of that limit at 5,400 bytes per leaf; the
  other half is margin). A `prepareClaim` or `prepareTransfer` over more leaves is refused before any sign request is
  written (`leaf-limit`), and a send whose package covers more leaves is not stored for the device. The ends are
  defined: such a send is `failed` with the error code `leaf-limit`; a sync that could not claim such a transfer
  leaves the wallet `ready` with the error code `claim-leaf-limit` in `GET /v1/wallet/spark/state`, the transfer stays
  pending at the operators and every later sync tries it again, without a sign request. A device whose answer
  wallet-api refused as too large (413 `SparkAnswerTooLarge`) refuses the sign request with the code
  `answer-too-large` instead of sending it again; that ends a send as `failed` with `answer-too-large` and a claim
  with the wallet error code `claim-answer-too-large`. The proxy signer then remembers that transfer (the newest 64
  per open wallet, `MAX_TOO_LARGE_CLAIMS`) and refuses its later claims itself, with the same code and without a sign
  request: the same leaves give the same answer, so the device does not sign the same claim again at every sync. The
  transfer stays pending at the operators; it is put to the device once more only after the wallet was opened anew.
  The next sync that claims clears the wallet's error code. The
  SDK has no setting for the leaves of one swap or claim: the leaves of a claim are the sender's, and a swap takes the
  leaves the SDK selects. What it offers is to keep the wallet's leaves few: `optimizeLeaves` and
  `leafOptimizationConfig` (`multiplicity`) of its configuration, which this service does not call or set today.
- **Jobs.** The jobs queue work per wallet and return, so a slow device holds up only its own wallet.
  `spark.sessions` opens and closes instances. A wallet is synced once right after it opened (as soon as its state
  `ready` is stored), then after an event of the operators and every connect of their stream ("Events of the operators",
  next item), for a refresh the user started, as soon as a check finds a transfer that waits (`spark.incoming`), and at
  the runs of `spark.sync` that find it needs one. At most one sync of a wallet is queued or running; an event, a
  connect or a refresh that comes while one runs is followed by exactly one more, since the running one may have read
  before it. After a failed sync, the first one included, the wallet stays open and the next run of `spark.sync` tries again. A
  sync claims incoming transfers and stores balance and payments without preimages: the newest page by page until a
  payment it already stored as final and every payment stored as pending have been read again, then the older history
  where the last sync of the open wallet stopped (from the newest page again after each open; at most 20 pages of 50
  per sync). A pending payment that only an event named may never be listed by the SDK: it is looked for only until the
  pages are more than five minutes older than it, and then the coordinator is asked for it by its id
  (`query_all_transfers`, at most 20 ids per sync). It ends as the coordinator names it, or as failed when the
  coordinator does not know it five minutes after it left; one still on its way is asked for again by the next sync. `spark.requests` expires overdue sign requests, packages and requests without a session, creates invoices and addresses, prepares send
  packages (`buildUnsignedTransferPackage`) and publishes the ones the device signed (`publishSignedTransferPackage`);
  `spark.purge` removes closed sign requests after a day; `spark.address` (only while `lightningAddress` is on and the
  network `Lightning` is switched on, at the interval of `spark.sessions`) registers the Lightning addresses. Errors are
  stored as short codes, never as SDK text. The database listener runs `spark.sessions` on `spark_session` and
  `spark.requests` on `spark_receive`, `spark_send` and `spark_refresh`.
- **Events of the operators** (`operator-events.ts`): the way a change reaches the user within a second. Each open wallet
  holds one server stream to the coordinator (`subscribe_to_events`, gRPC-web over `fetch`, with the operator session
  the SDK keeps in `SPARK_STORAGE`, like the checks below). It names every transfer of the wallet, also one that another
  wallet with the same seed made. A full sync takes seconds, so it never stands between an event and the user: what the
  event says is stored at once, beside the wallet's queue, and the sync that follows confirms it.

  | Event                                               | Stored at once                                                                                | Then                                                                                               |
  | --------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
  | a Spark transfer or Lightning payment arrived       | `incoming` of the wallet state, once the operators answer that it still waits (see below)     | a sync claims it (the device signs); balance and payment are stored, `incoming` falls in one write |
  | a payment left or a Lightning payment is on its way | the payment (`completed` or `pending`) and the balance the operators answer (`query_balance`) | a completed one: a sync stores fee, invoice and description                                        |
  | an outgoing payment completed, failed or expired    | its new status and the balance                                                                | a sync                                                                                             |
  | a leaf swap                                         | nothing: it changes no balance                                                                | nothing                                                                                            |
  | an on-chain deposit                                 | nothing                                                                                       | a sync                                                                                             |
  - **Balance after an event.** It is stored only when it can be explained: not after a newer sync began, and not when it
    is lower than the last synced balance less the payments that left since (leaves of a running swap are away for a
    moment). Otherwise, or without an answer within 2 seconds, a sync tells the balance. A sync that began before a
    payment left does not store its older balance over the newer one. The events, the questions and the syncs of a
    wallet store its balance one after the other, and an answer that comes after that to a later question is dropped, so
    an older one is never written last. The questions of a wallet are numbered for this. A transfer stops waiting only
    by the answer to a question put after an event or another answer named it.
  - **A balance is never a sum.** What is stored is always a balance the operators answered, never a stored one plus a
    transfer: the answer may hold that transfer, or the next one, already. An answer does not say which transfers are in
    it, so what still waits is asked for after it: what waits then was not in it. When a transfer stopped waiting in
    between, both are asked again (at most `MAX_BALANCE_ROUNDS`, 4). The balance and what waits no longer are stored in
    one statement, so the wallet shows no sats twice and none are missing. No sum tells which transfers a balance holds:
    a claim and a payment of the same sats that nobody named yet cancel each other, and leaves may be away in a swap.
    The one proof that a transfer is not in a balance is an answer of the operators, read after that balance was, that
    nobody has begun to claim it (`SENDER_KEY_TWEAKED`). The SDK's balance may hold a transfer before its list names the
    payment. So a sync that ends while transfers still count as waiting asks what waits after it read its balance and
    before it stores it: those the answer names as not yet claimed stay shown beside the new balance, and the statement
    that stores the balance takes every other one out of `incoming`. When that takes one away that was shown, the
    operators are asked again at once; one that was not shown before waits for the next check or sync. One shows again
    only with such an answer to a later question, and one that was claimed goes with the balance that holds it. When
    the operators do not answer, the next check asks again. The SDK may also list a payment before its balance holds
    the sats: a sync whose balance is below what the listed payments make of the last one stores none, leaves the
    transfer waiting beside the stored balance, and is followed by another sync, once for each transfer; the first
    sync of an open measures by the stored balance. A transfer that is not shown counts nothing in that sum, so when a
    sync lists its payment it goes with that balance and another sync follows, once as well. A transfer that only an
    answer names, and no event, shows at once only when no balance was stored since its question was put and the
    answer says that nobody has begun to claim it; else it shows with such an answer to a later question, or becomes a
    payment. Every balance the operators
    answered is stored the same way as that of a sync, after a payment left, at the end of a claim and in a quick
    comparison: a transfer that the answer about what waited after that balance does not name as not yet claimed, such
    as one an older answer named in between, leaves `incoming` in the statement that stores the balance, and is asked
    for again. An event may also come late, after its transfer was claimed and a balance that holds it was stored by a
    sync, by a quick comparison or by an answer after a payment left, and nothing stored tells whether a balance holds
    a transfer nobody named yet. So no arrival shows on the word of its event alone: with every event of a new arrival the
    operators are asked what waits (one question, answered in a fraction of a second), and the transfer shows when the
    answer says that nobody has begun to claim it. When the answer does not name it, the balance is asked for and the
    transfer goes with the balance that holds it, without having been shown. Without an answer within 2 seconds it
    stays out of `incoming` until the question is put again when the SDK prepares its claim ("Operator session"), or a
    check or the sync the event started tells. A sync whose balance is older than the stored one, because a payment
    left or a claim ended after it began, stores none; it answers no reload of the balances and ends no refresh,
    unless it failed or its claim was refused, which ends the refresh with that code. The sync that follows does both
    with its own balance.
  - **Connect.** The stream repeats nothing that happened while it was away. So every connect, the first one after the
    open or a restart and each one after a break, starts the quick comparison and a full sync. A wallet that opens
    starts both at once, without waiting for its stream, and its first connect starts them again: what arrived or left
    between the two shows at once.
  - **Portfolio and history.** Each payment or balance stored this way, and each publish that changes a payment, runs the
    jobs `portfolio` and `history.match` at once, so the total and the history follow without waiting for their
    intervals. A sync runs them once, when it has stored its payments and the balance ("Order of work" below).
  - **Quick comparison.** Three questions to the coordinator at once, answered in a fraction of a second and stored
    before the sync ends: which transfers wait (`query_pending_transfers`), the balance (`query_balance`), and the newest
    transfers without leaf swaps (`query_all_transfers`, at most 20, created since five minutes before the last stored
    sync). A payment that left while the stream was away is stored from the last answer. A lower balance is stored only
    when those payments explain it to the sat: the stored balance less what left, plus what another wallet with the same
    seed received and claimed. A payment stored before without the balance after it counts among them: its event came as
    the question about the balance failed, or the SDK named it in a sync that held the older balance. Otherwise leaves
    may be away in a swap for a moment, and the sync tells. A higher balance is stored, also while a transfer waits: it
    is asked for so that it does not hold it ("A balance is never a sum"). A transfer that higher balance may hold
    leaves `incoming` in the statement that raises the balance, and in no other: when the balance is not higher, the
    stored one stays, and the transfer goes on waiting beside it. Before the first sync of an open has ended, the
    raised balance is kept, whatever else is answered meanwhile: that sync, when it reads less (it read before the
    claim, or a payment left since), stores no balance, and another one follows. A sync that began before the question
    of a comparison may read its balance after that question was put; when it has stored it, nobody can tell which of
    the two was read later, so the answer of the comparison is not stored, and the balance is asked for again; the
    same holds for the answer about the balance after a payment left or a claim ended. The other way round too: when a
    balance the operators answered is stored after a sync read its own and before it stores it, that sync stores none,
    and another one follows. An answer that names a transfer as not yet claimed shows it only when no balance was
    stored since its question was put; else the question of an arrival is put again. When a statement that stores what
    waits fails, the balance kept in the service and the stored one may differ: the next write of a balance or of what
    waits stores both in one statement, whether or not they changed, and runs the jobs of the portfolio and the
    history, also at the end of a sync that stores no balance of its own; so no transfer stays stored beside a balance
    that holds it and none is missing beside an older one. The same holds from the open on: what is stored as waiting
    then is what an earlier open left, which may have ended between a claim and the balance after it, or after a
    statement whose answer was lost. Until a balance is known in this open, nothing that waits is stored alone: the
    first balance is stored with what waits in one statement, and a quick comparison whose balance is not above the
    stored one stores what waits beside that one, without the transfers the answered balance may hold. Without an
    answer about the balance the sync that runs stores both. The balance questions of a wallet are put to the
    operators one after another, each when the one before it is answered or has failed: of two questions open at once
    nobody could tell which was read later. So the balance after a payment waits for an open question, at most for
    its time limit of 2 seconds; what waits is stored as soon as it is answered, without waiting for the balance. A
    raise whose statement fails counts as stored for the first sync of the open, which stores no lower balance. A sync whose reads failed (`lastSyncError`) answers the balance the SDK had before:
    it is not stored over one that is known in the service, and the next sync without that error stores its own. A
    transfer that waits no longer was claimed or went back to its sender. It stays in `incoming` until a balance that holds it is stored in
    the same statement, or the operators name it as returned or expired: in an event, in the newest transfers, else
    asked for by its id. That it is missing from an answer, or that nobody answers, takes nothing away. When a payment
    left meanwhile, its event tells the balance, and before the first sync of an account that sync does. When only the
    newest transfers are not answered (`spark recent transfers not known`, with a code), what waits and a higher
    balance are stored all the same. When only the balance is not answered, the answer about what waits still counts:
    a claim it shows is noted, and the sync that follows brings the balance.
  - **One payment, one row.** The event names a payment by the id of its transfer, and the SDK lists it under the same
    id, so both write the same row. Only that id makes two of them one: two payments of the same sats a moment apart
    stay two rows, and one an event stored stays until the SDK lists its id.
  - **Break.** The coordinator sends a heartbeat every 5 seconds; a stream silent for 8 seconds counts as broken, and
    one whose first event does not come within 3, the read of the operator session included. A stream that had lasted 30 seconds is opened again at once
    when its wallet is the only open one. A break may hit all wallets, and each connect starts a quick comparison and a
    sync, so with more of them each waits a random part of 10 ms for every other open wallet: about 100 connects a second
    for any number of wallets. The price is the time to catch up: with 200 open wallets (the default of
    `SPARK_MAX_OPEN_WALLETS`) the last one is back up to 2 seconds later, on average 1 second. The next attempts wait
    250 ms, then twice as long each time, at most 2 seconds; at random up to half of that is taken off, or, where the
    spread is longer than that half, up to the spread is added to the other half. After an answer that calls are limited it
    is 30 to 45 seconds. The stream outlives the token it was opened with. `spark events lost` (with a code) and
    `spark events connected again` say when; without a valid operator session a sync is queued, with which the SDK logs
    in.
  - **Outcomes from the SDK.** The SDK's own events `paymentSucceeded` and `paymentFailed` store that payment at once,
    before the sync that found it ends. When it names a transfer that still counts as waiting, the balance is asked for
    (next point). A Lightning payment that fails is known this way right after it was sent; the operators name it only
    when its sats come back, about five minutes after it left, and that event raises the balance.
  - **End of a claim.** The operators send no event when a transfer was claimed. A claim of this service ends with a call
    of its own (`claim_transfer`), whose answer the service sees in its own process (`claim-calls.ts`: Node publishes
    every request of its `fetch` on `diagnostics_channel`; read are only its address and its operator session). At that
    moment it asks what still waits and then, for what waits no longer, for the balance after it (the balance first and
    what waits after it, never both at once: two answers of different instants and a sum prove nothing), and stores
    both in one statement; the sync adds the payment.
    When that call fails or is not answered, the SDK's event `paymentSucceeded` tells the end, and else the end of the
    sync that made the call.
  - **End of a claim by another wallet with the same seed: an open case of the event rule.** No source announces it.
    Looked at in real runs: the operators' stream names the arrival and sends nothing at the end; the SDK names the
    payment only in a sync; this service makes no `claim_transfer` call and its device signs nothing; the SDK's webhooks
    have no type for a claim. So today the end shows with the next thing that has the wallet compared: a connect of the
    stream, a refresh the user starts, or the sync after another event. When none comes, the check `spark.incoming` finds
    it and logs the gap `claim`: within about `SPARK_CHECK_INTERVAL_SECONDS` (3) and the time of the answers with up to
    40 open wallets, within about 15 seconds with 200, and later while a sync of the wallet runs or the checks fail or
    pause. That is slower than the rule allows. The rule for this case is that an event has to report it; asking the
    coordinator again every 500 ms while a transfer waits is a timer and is not built. No such event was found, so the
    case stays open and the check finds it as before, until the operators send one or the owner decides otherwise
    (point 7). Looked at on 2027-01-02, on the hosted regtest network with an observer that claims nothing and a second wallet with the
    same seed that claims:
    - **The stream of every operator, in both modes.** `subscribe_to_events` on the coordinator and on the two other
      signing operators, each once for the own identity only and once with `include_all_participants`: all six name the
      arrival (`SENDER_KEY_TWEAKED`) within 0.3 s and send nothing when the claim ends, neither
      `RECEIVER_KEY_TWEAKED`, `RECEIVER_REFUND_SIGNED` nor `COMPLETED`, in five claims of 1 to 517 sats. The sender's
      streams get no `COMPLETED` either.
    - **Other subscriptions of the operators.** The published protocol (`@buildonspark/spark-sdk` 0.17.1,
      `spark.proto`) has one server stream, `subscribe_to_events`, whose request takes the identity and that one flag:
      none per transfer or per leaf. The service provider's GraphQL API in that SDK has no subscription.
    - **What follows a claim.** A wallet that tidies its leaves after a claim sends them into a leaf swap, which the
      stream names 0.6 to 2.1 s after the end of the claim. It followed two of five claims (300 and 517 sats, not 1, 3
      and 64), the balance is lower while it runs, and the claim that ends the swap is as silent as the first one. So it
      tells neither every claim nor a balance that can be stored.
    - **The SDK.** Versions 0.28.3 and 0.32.0 of `@breeztech/breez-sdk-spark` have the same events and webhook types,
      none for a claim made elsewhere. Its real-time sync between instances of one seed is off in the server
      configuration this service uses, and an instance that has it on sends it nothing when it claims a transfer.
    - **A call or a signature of our own.** Every device of a DFX account signs for the one SDK instance this service
      runs for its identity (one open session per identity, and a second account on it is refused), so a claim of such
      a device is a claim of this service and is told by its own call ("End of a claim" above). The other wallet is one
      outside this service: the same seed in another wallet program.
    - **An explorer.** The public feed of Sparkscan named other wallets' payments on regtest and neither the transfer
      nor the claim of the test wallet, whose address it lists no payment for.
  - **Gaps.** Checks, comparisons and periodic syncs are only the safety net. What one of them finds although the stream
    was open since before the last sync or comparison, and no event has named by the end of the next sync, is logged as
    `spark event gap` with the account, `found` and `count`, without ids and amounts: a defect to look into. `found` is
    `payment` (a new payment or its outcome), `transfer` (one that waits, also one whose claim is refused, or one that
    was claimed elsewhere), `claim` (the end of a claim whose signature this service did not ask the device for: that of
    another wallet with the same seed; logged once, whether a check, a refresh, another answer or a sync finds it first)
    or `balance` (it moved with no payment and no event; logged at once). What is still open when a wallet closes is
    logged then.
  - **Operator session.** The questions need the operator session the SDK keeps, valid for at least 35 seconds more
    (with an expired one the operators answer that nothing waits). In the last seconds of each session, about 15
    minutes long, a payment that leaves still shows at once, and its balance with the sync. An arrival named in those
    seconds gets no answer whether it still waits, so it is not shown yet. The event starts a sync, and the question is
    put again the moment the SDK prepares the claim of that transfer, before the device is asked to sign: when the
    session had expired, the SDK has logged in again by then, and the arrival shows with that answer. While the SDK
    still works with a session of less than 35 seconds, which it does not renew, that second question is not answered
    either, and the arrival shows with the end of the sync. Not measured against the real SDK: the unit test stands for
    the first case.
  - **Without a stream.** With a directory as `SPARK_STORAGE` there is no stream, and every change is found by
    `spark.sync`: a defect against the event rule, since the operators offer the events. The stream needs the operator
    session of the wallet, and with a directory SDK 0.28.3 writes it nowhere: its directory storage has no session store,
    so the session lives in the memory of the SDK alone. To read it, this service would have to hand the SDK a session
    store of its own (`SdkBuilder.withSessionStore`) and answer the stream, the questions, the checks and the claim calls
    from it. That puts the service in charge of the credentials of a wallet (keeping, renewing and forgetting them), and
    it would bring events to a wallet that can neither claim nor send: both need the leaves, which the SDK keeps in a file
    this service does not read either ([spark-spike.md](spark-spike.md), section 6). So the event path of a directory
    comes with its sign context or not at all; until then only a `postgres://` URL meets the rule.

- **Refresh.** `POST /v1/wallet/spark/refresh` inserts a row `running` into `spark_refresh` and notifies
  `spark_refresh`; `spark.requests` gives it to the wallet. The quick comparison shows the balance and what waits at
  once. A sync that starts afterwards carries the refresh out (one that is queued already is enough, one that runs is
  followed by another), and only once its balance, payments and sends are stored it ends the row `done`, or `failed`
  with the code of the wallet or of the sync. A wallet that opens takes up a row that is running already, asked for
  while it was opening or before a restart, as soon as it is open: its first sync carries it out.
  `spark.requests` ends rows without a live session (`no-session`) and those older than 90 seconds (`timeout`); it runs
  at the moment those 90 seconds are over, so the end is a live event right then. What was answered as final never
  changes: the time is measured by the database's clock alone, the row gets the end of its 90 seconds as `finished_at`,
  the value the state answers from that moment on, and in the last of the 90 seconds nothing but the timeout ends a
  row. Whoever ends a row locks it first and reads the clock under that lock, so a write that waited does not go by the
  time it began; and the state reads a row whose time is over under a lock too, so it waits for an end that was written
  in time and is not committed yet. While the sync service is down no event says so; the state answers the timeout all the same.
  `spark.purge` removes ended rows after a day, except the last one of an account, so an account has at most about
  15,000 (10 a minute for a day and the hour until the next purge).
- **Checks for incoming transfers** (`incoming-checks.ts`), the safety net of the events. A full sync takes seconds also
  when nothing waits, so the job `spark.incoming` asks first: every `SPARK_CHECK_INTERVAL_SECONDS` (3), for each open wallet, one request to the
  coordinator which transfers wait for it (`query_pending_transfers`, [spark-spike.md](spark-spike.md), section 6.3).
  - **What a check does not do.** It signs nothing, asks no device and runs beside the wallet's queue, so it holds up no
    send. A wallet is not checked while a sync or another check of it is queued or running. When the wallet closes or
    the service stops, its check ends without an effect.
  - **What it stores.** `incoming` of the wallet state follows the answer: a transfer no event named counts from then on,
    and logs a gap; one that no longer waits and is no stored payment was claimed elsewhere or went back, so the quick
    comparison and a sync follow.
  - **Yes.** A waiting transfer that no sync has tried yet queues a sync, which waits for the sends of its wallet like
    every sync. A transfer that still waits after a sync began for it (its claim failed) queues none; `spark.sync` tries
    it again at every run. The last 1000 such transfers are remembered of a wallet.
  - **No.** `spark.sync` leaves the wallet alone while the last answer is no and younger than
    `SPARK_SYNC_INTERVAL_SECONDS`, up to `SPARK_FULL_SYNC_INTERVAL_SECONDS` (60) after the wallet's last sync plus one
    run. It syncs the wallet at every run all the same while something needs a sync: a refused claim, older history left
    to read, a publish or swap that ended after the last claim, a payment stored as pending, or a send whose outcome
    is not known.
  - **What a check sees.** Lightning payments and Spark transfers to the wallet, and leaves that come back from a swap
    and that the SDK claims in a sync (older than 300 seconds). It does not see tokens, whose balance only a full sync
    reads, nor payments made with the same seed elsewhere (the events name those). On-chain deposits are off.
  - **Failure.** A failed check is repeated after 6 seconds, then twice as long each time, at most 5 minutes, and logged
    once per code (`spark incoming check failed`). Without an operator session that is valid for another 35
    seconds (the time limit of a check and 30 seconds for clocks that differ) nobody is asked. When the operators limit the calls (gRPC status 8 or HTTP 429), no wallet is checked for 30 seconds, twice as long each time in a
    row, at most 10 minutes (`spark incoming checks paused`); the row ends once all checks of a run after the pause
    have ended, at least one with an answer and none with a limit. Without a recent answer `spark.sync` syncs the wallet
    at every run, and a run that left it alone just before the failure is made up for at once.
  - **Many wallets.** All wallets together send at most 800 of these requests in any 60 seconds, five at a time, the
    one asked longest ago first: up to 40 open wallets every 3 seconds, 200 every 15 seconds. This limit and the pause
    are applied right before a request is sent. Both are kept in the running process, so a restart begins without them.
  - **Database.** The checks read the operator sessions over two connections of their own to `SPARK_STORAGE`, so a
    stalled read holds up no send or claim. The event streams and the claim calls read them there too. Every such read
    has a limit: a check ends after five seconds with its read, the connect of a stream after three, and the read whose
    session a claim call carries after two. A read that is ended closes its connection and leaves its place to the next.
  - **Without checks.** With a directory as `SPARK_STORAGE` there is no operator session to read: the job does not exist
    and every run of `spark.sync` syncs every open wallet.
- **Order of work.** Each wallet has one queue and runs one piece of work at a time; a running piece, a claim
  included, is never interrupted (`nextWork` in `spark-wallets.ts`). Receives and the prepare, swap and publish of sends
  run in the order they were queued, before a sync that waits, whatever queued it (the open of the wallet, an event,
  a refresh, `spark.sync` or `spark.incoming`). What an event stores at once is written beside this queue and waits for
  nothing in it. The register of the Lightning address runs last, only when nothing else waits, so after the sync
  that the open of the wallet queued, however that sync ended. It waits for a signature for up to
  `SPARK_SIGN_TIMEOUT_SECONDS` when the device has left; without that order the first balance, until which the total of a
  new wallet is `syncing`, waited behind it. A sync that becomes due while the register runs waits until it ends. Once
  a sync has stored its payments and then its balance, and the balance (the first one of an account included) or a
  payment changed, it requests the jobs `portfolio` and `history.match` at the same point; each that is on runs at once,
  or right after its current run, and ends on its own; one that is switched off does not run. Their intervals stay the fallback. An
  extra run writes what a run by the interval writes: two updates of its row in `sync_job_state`, and mainly these.
  `portfolio` computes up to 100 due accounts again (an account is due when the input key the job reads differs from the
  stored one; the Spark balance and each payment with its status and fee are part of that key, the details are not), stores their account row, holdings and changed points, and sets `checked_at` of every account found current. `history.match`
  stores the state of up to 50 due accounts and replaces the entries of those whose result changed. Requests during a
  run become one more run, so the length of a run bounds their number. A payment or a balance that an event, a quick
  comparison or a publish stored requests both right then, and not only with the next sync. A payment counts as changed when it is new or its status, amount, fee, time or details
  changed, also with the same balance: a pending send that becomes completed changes its entry of the history and the
  ledger of the graph. The first sync that stores all of this after a wallet opened requests both jobs also when it finds
  nothing changed, since the balance stored before is not known then, and so does the first such sync after a publish or
  after a sync that failed while it stored, since either may have stored a payment that no job was requested for. Any
  other sync that changed nothing requests neither. A sync that fails before its balance is stored requests neither; one
  that fails only after that has already requested them by the same rules. A sync also waits while a
  package of the wallet waits for its signature, or a prepared swap for its confirmation, at most 30 seconds after its prepare, or after the swap that stored the package of a confirmed swap
  (`SPARK_SYNC_WAIT_MS`); it starts right after the publish of
  that package, or in the first run of `spark.requests` after that wait. A sync waits at most 30 seconds from when
  it was queued: then it runs next, after the work that runs, whatever else waits, so sends in a row or a send left
  open hold back the claims of incoming payments by at most that long, plus the piece that runs and up to one
  interval of `spark.requests` (`SPARK_REQUEST_INTERVAL_SECONDS`, 2 by default): a wait that ended is found by the
  next job run. A sync that the outcome of a send waits for
  waits for no signature: the first sync after an open (which marks interrupted publishes and swaps) and the first
  after a publish that ended `unknown` or a swap that ended `swap-interrupted`. A sync has two pieces: the claim
  (`syncWallet`), then what it stores (balance, payments, `settleSends`, read from the SDK at that time), which a send
  queued during the claim goes before; work queued after the claim ended waits behind it, and no further sync starts
  before it. The log has a line `spark sync` (the
  wait in the queue, the claim and the store) for a sync that changed the balance or waited or took a second or
  more, and a line `spark send step` for each step of a send that ran (`prepare`, `swap`, `publish`); neither carries
  an amount, a destination or a key. The send step line says where the time of the step went, in milliseconds:
  `readyMs` from when the send became due (its request or renewal, the user's confirmation of its swap, the stored
  signature; read as an age at the database's `now()` inside the read of open sends, and placed on this service's
  clock when that read came back) to the start of the step, which covers the wake-up of the job, its reads before the
  read of open sends and the wait in the wallet's queue (`waitMs`), but not the rest of that read after its `now()`;
  `firstSignMs` from the start to the first signer call that went to the device; `signs` such calls and `logins` among
  them (operator or service provider logins, labelled `session`); `signWaitMs` the time at least one of
  them was open; `afterSignMs` from the end of the last one to the end of the step; `ms` the whole step. A field is
  null when it does not apply (no signer call, or one still open at the end). The rest of `ms` is work between calls
  that waited for no device.
- **Sign context.** The device signs a FROST share only for a refund transaction it built itself, from the data of
  the leaves it signs for, and checks that data again ([spark-spike.md](spark-spike.md), section 6.3). This service
  hands it over (`sign-context.ts`): with the package of a send (`sign_context` of the send, purpose `send`), and with
  the sign request of a `prepareTransfer` (purpose `swap`) and of a `prepareClaim` (purpose `claim`), as
  `request.context` next to `request.args`. For the wallet's own leaves it reads the SDK's own leaf store, the table
  `brz_tree_leaves` of the SDK's Postgres storage (`SPARK_STORAGE` as a `postgres://` URL), over a connection of its
  own that only reads; with a directory as storage there is nothing to read, and every send ends `sign-context`. The
  leaves of a claim belong to a pending transfer, which the wallet does not hold yet: for them this service asks the
  coordinator of the wallet's operators itself (`claim-leaves.ts`): `query_all_transfers` for the transfer id of
  the `prepareClaim`, over gRPC-web, with the operator session the wallet's SDK instance keeps in the same storage
  (`brz_sessions`), and with no credential or login of its own (spark-spike.md, 6.3, "Claims"). When the leaves
  cannot be read, the claim is refused before a sign request is written, the wallet state carries
  `claim-sign-context`, and the next sync tries again. A call without a context to hand over is never written as a
  sign request (`sign-context`); a package whose leaves are not worth exactly amount plus fee is not stored
  (`package-value`). A renewal of the wallet's own leaves (a `signFrost` without a `prepareTransfer` or `prepareClaim`
  of its leaves in the job) travels with its renewal context (purpose `renew`: the stored leaf, the kind the SDK picks
  for it, and for two kinds the node transaction of its stored parent from `brz_tree_ancestors`), only in a sync or a
  send; without one it is refused before a sign request (`renew-context`, `renew-job`), and the SDK tries again with a
  later sync ([spark-spike.md](spark-spike.md), section 6.6).
- **Leaf swaps.** A wallet holds its sats in leaves of fixed values. When they do not add up to amount plus fee of a
  send, SDK `0.28.3` answers `buildUnsignedTransferPackage` with a `swap` package first: a transfer of leaves to the
  SSP, which sends leaves of the same value in the needed denominations back. The device signs such a swap only
  inside a send the user confirmed, so nothing is swapped while a send is prepared ([spark-spike.md](spark-spike.md),
  section 6.4). `spark.requests` stores the send `prepared` without a package, with amount, fee and the value to swap
  (`swap_sats`); the device stores the user's confirmation through `POST /v1/wallet/spark/send/:id/confirm`
  (`confirmed_at`); only then this service takes the confirmation (`swap_started_at`, once), asks the device for the
  swap as a sign request of that send (`prepareTransfer` with its `swap` context), publishes it, lets the SDK claim the
  leaves that come back (sign requests of the same send), builds the package again, and stores it with its `send`
  context. Before it asks, it takes the leaves the total does not need out of the SDK's swap package (the device
  refuses a swap that gives away more than the payment needs) and asks for no swap of more than 1,000,000 sats. One
  swap per confirmation: a send that needs another swap afterwards fails (`swap-incomplete`), one that is no longer
  what the user confirmed when the swap is to run is offered anew without a signature (below), and one whose swap has an
  unknown outcome fails as `swap-interrupted`: the publish of the signed swap failed (the SDK's error does not tell
  whether the leaves reached the SSP), or this service did not finish the swap before it stopped (set when the wallet
  opens again). The leaves come back with the next claim; nothing is swapped a second time for the confirmation. Only a `transfer` package is stored for the device; anything else fails as
  `unsupported-package`.
- **Publishing once.** A signed send is claimed (`publishing`) before its package goes to the operators and is never
  published again. Any error of the publish, and a publish that a stop interrupted, leaves it `unknown`: the SDK's
  error text does not tell reliably whether the package reached the operators. A sync then looks for its payment (the
  package's transfer id, or for Lightning the same invoice paid after the package was prepared, so a payment of an
  earlier send to that invoice never counts): pending or completed marks it `published`, failed marks it `failed`,
  none leaves it `unknown`. A signed send that is not claimed within the package lifetime expires.
- **Renewed sends.** The device can send a prepared send it has not signed back to be prepared again
  (`POST /v1/wallet/spark/send/:id/renew`, README.md "Spark sends"): one whose package is valid or has run out, or one
  this service set `expired`. The send is then `requested` again, without a package, a transfer id, or a signature, and
  `spark.requests` takes it up like a new one: the wallet stops holding its old package (the send is no longer among
  the pending ones), a new package is prepared, and only a signature of that new package makes the send `signed`. The
  database allows the way back to `requested` only for a send that is `prepared` or `expired` and has no signature (a
  trigger of migration `1799380000000-SparkSendRenew`, which holds for `wallet_sync` and the owner of the tables as
  well, and clears the old package in the same step). So a send that was signed, claimed, published, or left
  `unknown` is never prepared a second time, and "Publishing once" holds across a renewal: what is published is the one
  package the device signed, claimed once. The request timeout (`SPARK_REQUEST_TIMEOUT_SECONDS`) of a send counts from
  when it last became `requested` (`requested_at`: its insert, or its renewal), so a renewed send has the whole
  timeout again. The migration gives `wallet_sync` no new right; it reads the new columns and writes none of them.
- **Sign policy of the proxy signer.** The device decides every signature and checks everything again
  (`@dfx.swiss/wallet`, README); the proxy signer only does not ask it for what it refuses, and hands it the data it
  builds from. Per signer call (`src/sync/spark/sign-bridge.ts`), each refusal without a sign request:

  | Call                                                                                                          | Forwarded                                                                                                                                                                                               | Refused here                                                                                                          |
  | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
  | every call                                                                                                    | as one plain-data copy of its arguments, the copy that was checked                                                                                                                                      | `not-plain`: a Proxy, a getter, an object of another class, a cycle, an own `__proto__` key                           |
  | `signAuthenticationChallenge`                                                                                 | a login challenge of an operator or the SSP, issued to this identity now, labelled `session`                                                                                                            | `not-bytes`, `identity-proof`, `lnurl-message`, `login-challenge`, `login-identity`, `login-stale`                    |
  | `signMessage`                                                                                                 | only the claim message the proxy built from the `prepareClaim` of a transfer and its answer, once, in the job that prepared it; in the job `address` only exactly the register message of the job's row | `not-bytes`, `identity-proof`, `lnurl-message`, `sign-message`; in the job `address` `lnurl-register`                 |
  | `prepareTransfer` (a leaf swap)                                                                               | with the `swap` context of exactly its leaves, at most 48 leaves                                                                                                                                        | `leaf-limit`, `sign-context`                                                                                          |
  | `prepareClaim`                                                                                                | with the `claim` context of exactly its leaves (from the coordinator), at most 48 leaves                                                                                                                | `leaf-limit`, `sign-context`; `answer-too-large` for a transfer whose claim answer wallet-api refused with 413 before |
  | `signFrost`                                                                                                   | the refunds of a `prepareTransfer` or `prepareClaim` of the job without a context; a renewal with its `renew` context, in a sync or a send                                                              | `renew-context`, `renew-job`                                                                                          |
  | the static deposit and watchtower calls, `prepareTokenTransaction`, `signSparkInvoice`, `signLeafRefundSpend` | never                                                                                                                                                                                                   | `never-signed` (after `not-bytes`, `identity-proof` and `lnurl-message`, which keep their codes)                      |
  | `signEcdsa`, `signEcdsaRecoverable`, `signHashSchnorr` (Breez)                                                | only on a strict child derivation path                                                                                                                                                                  | `identity-key` for the root, `not-path` otherwise                                                                     |
  | every other call                                                                                              | as it comes, labelled with the current job                                                                                                                                                              |                                                                                                                       |

  A send never gets a signature of the device for its package from the proxy: the device signs the package itself,
  with its `send` context (`signContext` of the send), only a package whose leaves are worth exactly amount plus fee.
  The rules are pinned by the unit tests of `test/sync/spark/`.

- **The swap cap and what follows from it.** The device gives away at most 1,000,000 sats in one leaf swap per
  confirmed send (`SPARK_SWAP_MAX_SATS`), and only leaves the payment needs (the minimal set): what a dishonest sync
  service and service provider could keep together is bounded by it (spark-spike.md, 6.5). This service applies the
  same two rules before anything is shown or signed: it takes the leaves the total does not need out of the SDK's
  swap (`minimalSwapLeaves`) and asks for no swap above the cap. The consequence: a payment that needs a larger swap
  cannot be made while the cap holds, for example one from a wallet whose only leaf that covers it is worth more than
  1,000,000 sats. Such a send ends `failed` with `swap-cap` before the user is asked, and the device shows that the
  payment cannot be made now and that a smaller amount may work (`SPARK_SWAP_TOO_LARGE_MESSAGE`). Nothing was signed
  and nothing moved.
- **The states of a send with a leaf swap**, from the prepare to the package (spark-spike.md, 6.4): `prepared` without
  a package and `swap: { sats, confirmedAt: null }` waits for the user; `POST send/:id/confirm` stores the yes once; this
  service takes it once and swaps only when amount, fee and value to swap are still the confirmed ones; then it stores
  the package with `swap.confirmedAt`. The swap carried out is the one shown: the SDK's swap package of the prepare is
  kept with the send (`swap_package`, migration `1799430000000-SparkSwapPackage`) and carried out as it is while its
  leaves are still held (available, not reserved, not missing: `PostgresLeafStore.held`), worth exactly the confirmed
  value and a swap the device takes. SDK 0.28.3 selects the leaves of a swap in the order its tree store returns them
  (`SLIM_LEAF_CANDIDATES_SQL` has no ORDER BY, and a refresh of the leaves rewrites the rows), so a swap built anew at
  the confirmation could name other leaves of another value with nothing changed (`swap-changed` in 3 of 26 swaps of
  the Full-Stack test). Without a kept swap (a send prepared before the swap was kept) or with one that no longer holds,
  the swap is built anew (with the leaves the total does not need taken out) and carried out only when, with the
  confirmed amount and fee, it gives away exactly the confirmed value; its leaves may be others of that value
  (`spark swap carried out` logs `plan` `kept` or `built`). When neither holds (also when the swap built now cannot be
  asked for: `swap-cap`, `leaf-limit`, `sign-context`, logged as the reason; the prepare that follows ends such a send
  before the user is asked), or amount or fee changed, or the leaves add up by now to another payment, nothing is
  signed: the send is renewed (`requested` again; the renewal trigger
  clears package, swap, kept swap and confirmation), prepared with the swap of then, and the device asks the user
  again. Every end and every offer anew is logged with the send id and its code or reason (`spark send ended` with
  the step `prepare` or `swap`, `spark swap offered again`). The ends, each `failed` with its code and none swapped a
  second time: `swap-cap` (over the cap, before the user is asked), `swap-changed` (after the swap, the package has
  another amount or fee: it is not stored, so a fee higher than confirmed is never signed), `swap-incomplete` (a second
  swap would be needed), `swap-interrupted` (the outcome of the swap is unknown:
  its publish failed, or this service stopped during it; what it moved comes back with a later sync), and
  `leaf-limit`, `answer-too-large`, `sign-context`, `signer-refused`, `signer-timeout` for the swap's sign requests. A
  413 on a swap's sign request ends the send at once (`answer-too-large`): the confirmation is taken, so nothing is
  tried again.
- **Contract test of the sign contexts.** `npm run test:spark-contract` (`test/contract/spark-device.contract-spec.ts`)
  runs the real device rule of `@dfx.swiss/wallet` and `@dfx.swiss/core` (the strict decoders, the builders of the
  refunds and renewals and the sighash rule `SparkDeviceSession` calls) against the contexts this service builds, for
  a send, a leaf swap, a claim and a renewal: built from the leaves as SDK `0.28.3` stores them (the SDK's refund and
  renewal vectors) or receives them (the coordinator's answers of a real claim, `claim-leaves-live.json`), the device
  builds exactly the hashes the SDK asks it to sign and signs; a context changed in one field, one byte or its form
  is refused. It also checks that the proxy and the device agree on the swap cap and the minimal set, and that a
  context reaches the device unchanged through the bridge. It needs a checkout of the packages repository with its
  dependencies installed, named by `SPARK_DEVICE_PACKAGES` (no package is published for it), so it is no part of
  `npm test` and no required check; run it by hand for every change of the sign contexts or of the device rule:

  ```sh
  git clone https://github.com/DFXswiss/packages.git ../packages && (cd ../packages && npm ci)
  SPARK_DEVICE_PACKAGES=../packages npm run test:spark-contract
  ```

- **Wire format** of SDK values in the tables: a `Uint8Array` is `{"$bytes":"<hex>"}`, a `bigint` is
  `{"$bigint":"<decimal>"}` (`src/sync/spark/spark-codec.ts`; the device uses the same).

| Variable                           | Required                                 | Meaning                                                                                                                                                            |
| ---------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SPARK_BREEZ_API_KEY`              | when spark is on                         | Breez API key; only the sync service reads it                                                                                                                      |
| `SPARK_STORAGE`                    | when spark is on                         | `postgres://` URL of the SDK's own database, or a directory                                                                                                        |
| `SPARK_MAX_PARALLEL_OPENS`         | no                                       | wallets that may build their instance at the same time, 4 (1 to 32)                                                                                                |
| `SPARK_MAX_OPEN_WALLETS`           | no                                       | SDK instances that may exist at the same time, 200 (1 to 10000)                                                                                                    |
| `SPARK_SESSION_INTERVAL_SECONDS`   | no                                       | interval of `spark.sessions`, 5                                                                                                                                    |
| `SPARK_SYNC_INTERVAL_SECONDS`      | no                                       | interval of `spark.sync`, 30; a wallet is also synced right after it opened, after an event, for a refresh and when a transfer waits                               |
| `SPARK_CHECK_INTERVAL_SECONDS`     | no                                       | interval of `spark.incoming`, 3 (3 to 10)                                                                                                                          |
| `SPARK_FULL_SYNC_INTERVAL_SECONDS` | no                                       | how long after its last sync a wallet for which nothing waits is synced again, 60 (30 to 3600)                                                                     |
| `SPARK_REQUEST_INTERVAL_SECONDS`   | no                                       | interval of `spark.requests`, 2                                                                                                                                    |
| `SPARK_SIGN_TIMEOUT_SECONDS`       | no                                       | wait for the device's answer to a sign request, 60                                                                                                                 |
| `SPARK_LOGIN_SIGN_TIMEOUT_SECONDS` | no                                       | the same for the operator login, 30 (at most 50)                                                                                                                   |
| `SPARK_PACKAGE_LIFETIME_SECONDS`   | no                                       | how long a prepared send package may be signed and published, 300                                                                                                  |
| `SPARK_REQUEST_TIMEOUT_SECONDS`    | no                                       | a receive or send request not taken up by an open wallet fails after this (`no-session`), also while its session is live and its wallet waits for an instance, 600 |
| `SPARK_LIGHTNING_ADDRESS_DOMAIN`   | when spark and `lightningAddress` are on | the address domain of the environment's Lightning addresses, a lower-case host name                                                                                |
| `SPARK_LNURL_SERVER_ADDRESS`       | when spark and `lightningAddress` are on | the LNURL server's private IP address, which the address domain must resolve to in the sync service's container                                                    |

## Spark simulator: a test double only

The Spark simulator stands in for the Breez SDK in isolated offline automated tests only. No deployed server runs it:
the default build (`npm run build`, `tsconfig.build.json`) compiles `src/` only, and nothing in `src/` imports it, so
the released image holds none of it (test/sync/spark/spark-production-build.spec.ts checks the build files, `src/`, the
last Dockerfile stage and the release workflows).

- **Code.** `test/support/spark-simulator/` (entry `spark-simulator.ts`, `createSparkSimulator`): an `SdkModule` behind
  the port of `src/sync/spark/sdk-port.ts`. It imports nothing of the SDK and opens no connection but the one to its own
  storage. Its tests are in `test/sync/spark/simulator/`; `npm run test:sync` counts its coverage.
- **Injection.** A test hands its module to the wallets through the loader dependency of `sparkModule`
  (`new SparkSdkLoader(async () => simulator.module)`), as it hands any fake module; the SDK's import
  (`importSparkSdk`) is then never called.
- **Hermetic sync service.** `test/support/sync-hermetic.ts` builds the sync service of `src/sync/` with the simulator
  injected that way (`hermeticSpark`, `hermeticDependencies`, `runHermetic`); `test/support/sync-hermetic-main.ts` is
  its process. It runs exactly the module list of the deployed sync service (`defaultDependencies().modules` of
  `src/sync/sync-app.ts`, in its order: core, prices, Bitcoin, Spark, portfolio, DFX history, DFX fiat balances,
  Waystone, and any module added to that list), each read from its own variables and environment switches as deployed;
  only the Spark module is replaced (`hermeticModules`): the spark family is on, its loader is the simulator's, and its
  wallets read leaves from the simulator (`leafStore` and `claimLeaves`, see "Leaves" below). What
  the other modules reach is what their variables name; a harness points them at its own mocks or leaves them unset,
  and then they stay off as on a deployed server, except the prices, which run on the price simulator on `dev` and
  `stg` (section "Price simulator"). It refuses `ENVIRONMENT=prd` and a set
  `SPARK_BREEZ_API_KEY` before any connection and then exits with code 1; its Spark module refuses the same once more.
  `readSparkSyncConfig` keeps requiring the key: the harness itself supplies `HERMETIC_BREEZ_KEY_PLACEHOLDER`, which
  names no key and which the simulator ignores.
- **Docker.** Only the stage `e2e` ships it (`docker build --target e2e`): `tsconfig.e2e.json` compiles the entrypoint
  and what it imports into `dist-e2e/`, next to the `dist/` of the released image, and `docker/e2e-entrypoint.sh` starts
  `node dist-e2e/test/support/sync-hermetic-main.js` for the command `sync-hermetic` and hands every other command to
  `/entrypoint.sh`. The release workflows build the last stage, the released image, which is unchanged.

| Variable                            | Required | Meaning                                                                                                                                                             |
| ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENVIRONMENT`                       | yes      | `loc`, `dev` or `stg`; `prd` is refused                                                                                                                             |
| `SYNC_DATABASE_URL`                 | yes      | as for the sync service                                                                                                                                             |
| `SPARK_STORAGE`                     | yes      | the simulator's ledger: a `postgres://` URL of a database of its own, or a directory                                                                                |
| `SPARK_BREEZ_API_KEY`               | no       | must be unset or empty: a set key is refused                                                                                                                        |
| `SPARK_SIMULATOR_FAUCET_MAX_SATS`   | no       | the most sats of one faucet invoice, 100000 (0 to 1000000; 0 switches the faucet off)                                                                               |
| `SPARK_SIMULATOR_FAUCET_DAILY_SATS` | no       | the most faucet sats per identity and UTC day, 1000000 (0 to 100000000)                                                                                             |
| every other variable                | no       | as for the sync service: `SYNC_BITCOIN_*`, `WALLET_PRICE_*`, `SYNC_DFX_*`, `WAYSTONE_*` and the other `SPARK_*`; the Lightning address follows the environment file |

What it does:

- **The device flow stays real.** Wherever the SDK would ask the signer, the simulator asks the proxy signer, with the
  SDK's argument shapes, so the device checks and signs as against mainnet: the operator login
  (`signAuthenticationChallenge`, once per instance, verified with the identity key), the Lightning receive
  (`prepareLightningReceive`; the invoice carries the payment hash the device answers), the claim of each incoming
  transfer (`prepareClaim`, in a sync), and the signed package of a send (published once).
- **Mainnet shapes.** Plain mainnet Spark addresses (`spark1…`), BOLT11 invoices on Bitcoin mainnet (`lnbc…`, signed by
  a simulated Lightning node), and transfer packages to the receiver's identity (Spark) or to the pinned mainnet SSP
  identity (Lightning), with three simulated operators (threshold 2, under the public keys of the mainnet operators,
  which the device pins; the simulator holds none of their private keys). Nothing of them reaches a network; a pasted
  address or invoice of the real network is paid only inside the simulator's ledger.
- **Leaves.** Claims and packages carry leaves (`simulator-leaves.ts`), so the device checks and signs them as against
  mainnet. A claim brings one leaf worth the transfer, with its key encrypted to the receiving wallet's identity key
  (ECIES, the form the SDK's signer opens) and a sender signature of the simulator; a repeated claim carries the same
  bytes, as the device's held leaf rule asks. A package spends one leaf of the sender worth exactly amount plus fee,
  made from the wallet's balance when the package is built (as the SDK would after a leaf swap with the service
  provider, without asking the device), its key derived from that leaf. Each leaf has a node transaction with one input
  that pays its value to the taproot key of the leaf's verifying key (a key of the simulator by leaf id), and a refund
  with the first timelock (sequence 2000). The simulator keeps no SDK storage and has no coordinator, so the hermetic
  sync service reads the leaves of a send and of a claim from the simulator (`leafStore` and `claimLeaves` of
  `sparkModule`, which no deployed server sets) and hands the device the sign context it checks; the balance stays
  that of the ledger's payments. The simulator calls no `signFrost` and no leaf renewal.
- **Ledger.** One document in `SPARK_STORAGE`: the table `spark_simulator_ledger` of its Postgres database (created on
  first use, one row locked per transaction), or the file `spark-simulator-ledger.json` of its directory. It must be a
  database of its own, never the one of wallet-api or of the sync service. A ledger stored before the simulator kept
  leaves reads with none; its pending receives get theirs when they are claimed.
- **Payments.** Spark address to Spark address between simulated wallets; a BOLT11 invoice of a simulated wallet (paid
  once, before it expires after 24 h, never by its own wallet); any other BOLT11 invoice is paid at once to a simulated
  external sink. A send completes when it is published; the receiver's payment is pending until its wallet's next sync
  claims it on its device. Fees: none for Spark, 0.1 % (at least 1 sat) for Lightning.
- **Faucet (play money).** A BOLT11 invoice described `faucet` with an amount of at most
  `SPARK_SIMULATOR_FAUCET_MAX_SATS` is paid by a simulated external payer at the wallet's next sync, while the identity's
  faucet sats of the UTC day stay within `SPARK_SIMULATOR_FAUCET_DAILY_SATS`; an invoice over the cap stays unpaid.
- **LNURL server.** `SparkSimulator.lnurl` (`simulator-lnurl.ts`) keeps Lightning addresses `<name>@<domain>` in the
  ledger, without DNS or HTTP. Its `register` (behind `registerLightningAddress` of a simulated instance) has the signer
  sign the register message (`breez-lnurl:v2`) and fails with the texts the SDK reports for the real server: `name-taken`
  (409), `rate-limited` (429, more than 5 registers per identity and day) and the signer's refusal (`sign-refused`).
  `payRequest` and `requestInvoice` answer LNURL-pay (LUD-06/16) for a registered address. A simulated instance gets an
  LNURL domain only while the Lightning address is on (`lnurlDomainOf`), and the proxy signer forwards a `signMessage`
  only in the job `spark.address`, as the register message of the job's row (`lnurlSignRefusal`).
- **Fail closed.** A simulator whose storage is unreachable fails with `simulator-unavailable`, one whose stored state
  is no ledger with `simulator-state-damaged`; a login whose signature does not verify with `simulator-login-refused`;
  a package it did not build (or built for another wallet, changed, or published before) with
  `simulator-package-unknown`; a device answer without the shape of a signed transfer with
  `simulator-signature-malformed`; a call after `disconnect` with `simulator-closed`. These codes stay on the error
  (`SparkSimulatorError.code`) for the tests; the sync service stores none of them. It stores `sparkErrorCode` of the
  error (`src/sync/spark/spark-wallets.ts`), which knows no simulator and reads only the message, so each of these
  failures is stored as `unknown` (test/sync/spark/simulator/spark-simulator.spec.ts pins it per failure).

What it does not cover: real Spark leaves, FROST signing rounds and leaf swaps; the cryptographic check of the device's
transfer signature (only its shape); on-chain deposits and withdrawals; token payments and Spark invoices; LNURL
description hashes; pending or failed sends. The directory ledger is safe for one process only, the Postgres ledger for
more.

## OpenCryptoPay

The part `src/sync/open-crypto-pay/` (README.md, "OpenCryptoPay") runs only while the feature `openCryptoPay` is on and at
least one of the networks `Lightning` and `Bitcoin` (on `loc` `BitcoinRegtest`) is, with its family; otherwise it has no
job, no listener and no request. It asks only hosts of the environment's list (`src/config/lnurl-hosts.ts`), without a login and without payer
data. The job `openCryptoPay.payments` is woken by `NOTIFY open_crypto_pay`, `openCryptoPay.handovers` by
`NOTIFY btc_outgoing`; both also run every 2 seconds.

- `openCryptoPay.payments` reads the pending links (merchant, amount, quote, ways of paying) and activates a chosen
  Bitcoin payment (`GET` of the link's callback with `quote`, `method` and `asset`). It writes a result only while the row
  still waits for it. After 60 seconds without one the link or the chosen way ends `unreachable`; a 429 of the provider
  stores nothing and is tried again.
- `openCryptoPay.handovers` hands a signed transaction to the provider (`GET /v1/lnurlp/tx/<id>` with `quote`, `method` and
  `hex`), which checks and broadcasts it. The Bitcoin broadcaster never sends such a row (`handover_until`) and does not
  count it as its lag. The hand-over is recorded (`handover_sent_at`) before the request, so a crash never hides one:

  | Outcome                                                                                                                                   | The row                                                                          |
  | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
  | the provider answers with this txid                                                                                                       | `broadcast`                                                                      |
  | the first hand-over is refused with one of the 400s below                                                                                 | `rejected`, its inputs free                                                      |
  | the connection was never made, or the host is not listed                                                                                  | `queued`, as before the hand-over; tried again                                   |
  | anything else: no answer, any reset, a redirect, any other 4xx (a 429 too), any 5xx, another txid, any refusal after an earlier hand-over | `queued`, unknown; tried again after 5 s doubling to 60 s until `handover_until` |

  A 429 proves nothing: it may answer the repeat of a request whose first delivery was broadcast. Only a 400 with
  `Invalid transaction hex`, `Method … is not offered`, `Method … is not offered by quote …` or `Failed to handle hex
payment …: Fee … lower than min fee …` proves that nothing was broadcast: the provider answers the first three before it
  claims the quote, and the last one after the claim, which only one request ever gets, but before it broadcasts. Every
  other `Failed to handle hex payment …` proves nothing, also with a reason of the node's mempool check: the broadcast
  itself can fail with the same texts. A 404 (`No actual quote …`, `Pending
payment not found …`) does not: a repeated delivery of one request gets it after the first one was broadcast. Every
  outcome but an acceptance is written only while its hand-over is the last one of the row (`attempts`), so a late answer
  never frees the inputs of a later hand-over.

  `handover_until` is 15 seconds, the longest a request may take, before the end of the quote; from then on nothing is
  handed over. The Bitcoin job then ends a row the provider never had (`rejected`),
  also while the feature is off; one it may have waits for the chain or the user's recovery. The log names the txid and
  the kind of outcome, never the transaction or the link.

- `openCryptoPay.purge` removes payments without a transaction after 24 hours, once an hour.

**Deploy condition.** A sync container of an image without this part broadcasts a hand-over row itself. The feature is
switched on in an environment only once its sync container runs an image with it. Once a payment was handed over, the sync
container never goes back to an image without this part, and the migration refuses its rollback: a reorganization of the
chain makes even a confirmed payment due again, and only `handover_until` keeps the broadcaster from sending it.

## Fiat balances

The fiat balance part (`src/sync/dfx/`) runs only while the features `fiatBalances` and `dfxHistory` of the
environment are both on (`src/config/environments/<env>.ts`: `dev` only): the links it reads are created, unlinked,
and ended only by the DFX history, so without it a link could be neither unlinked nor ended while its balances are
still read. While either is off it has no jobs, reads none of its variables, and logs nothing. It reads the DFX API
with the credentials of the DFX links of the DFX history (below), so it needs the same two variables,
`SYNC_DFX_API_URL` and `SYNC_DFX_CREDENTIAL_KEY`, with the same rules; while it is on without them it has no jobs and
warns once, and the route then answers `notSynced` for every linked account.

- **Source.** The DFX API, with the read-only credential of the account's DFX link (`dfx_link` of the DFX history: the
  credential the app granted once with the DFX login, sealed by wallet-api to the sync service's key; only the sync
  service opens it). The job reads only `active` links, sends the credential in the header `DFX-HISTORY-TOKEN` as
  `dfx.links` does, and reads `GET /v1/fiat-balance`
  (`{ balances: [{ currency, available, reserved, pending }], updated }`) and
  `GET /v1/fiat-balance/history?currency&from&limit` (an array of
  `{ id, type, currency, amount, availableDelta, reservedDelta, orderId?, transactionUid?, created }`, `type` one of
  `DepositCredited`, `BuyReserved`, `BuyReservationReleased`, `BuySettled`, `SaleProceedsCredited`, `PayoutReserved`,
  `PayoutSent`, `PayoutReturned`; oldest first, starting at `from`, which is inclusive: the paging below relies on that
  order). GET only, no redirect, 15 s and 1 MiB per answer. Amounts are decimals with at most two places; another
  answer stores nothing. Requests carry the credential of one account and nothing of another; errors are stored as
  short codes, never with the credential or an answer.
- **`dfx.fiat-balances`** (`SYNC_DFX_FIAT_INTERVAL_SECONDS`, 60 s, at most 150 s, half the five minutes after which
  the route answers `stale`): per run at most `SYNC_DFX_FIAT_BATCH` (50)
  `active` links that were not tried within the interval, never tried first. Per account the balances, then per
  currency the movements created at or after one hour before the newest stored one (`HISTORY_OVERLAP_MS`, so a movement
  the DFX API shows only after a newer one is still read; one read again is stored once; pages of 100, the next page
  from the newest time of the page before, at most 20 pages per currency and run), stored in one transaction with
  `fiat_sync_state.synced_at`. When a movement is new or changed in what the merged history shows of it (type,
  currency, amount, order id, transaction uid, time), the same transaction marks the account's history due
  (`wallet_history_state.due`, created for an account never matched), after the lock of the link, the lock order of
  `history.match` (section "DFX history" below); movements read again unchanged mark nothing.
  Like `dfx.links`, the store first locks the link while it is still `active` with the sealed credential that was read
  (`FOR UPDATE`), so nothing is stored for a link that was unlinked, refused, or linked again meanwhile. A failure for
  one account (`unauthorized`, `http-<status>`, `no-json`, `too-large`, `malformed`, `unreachable`, `history-stuck`, or
  `credential-unreadable` for a credential that does not open with the configured key, which is then not sent) is
  recorded on it (`fiat_sync_state.error`, last synced rows kept) and does not stop the others; the run fails only when
  the database fails or every account it tried failed for another reason than `unauthorized` or
  `credential-unreadable`. A refused or unreadable credential is ended by `dfx.links`, not here. With more accounts due
  than the batch, the job runs again at once.
- **End of a link.** When `dfx.links` ends a link (`revoked` after an unlink, `refused`), it deletes the account's
  `fiat_*` rows with the credential in the same transaction, so a later link, possibly of another DFX account, starts
  empty. Deleting the wallet account deletes them as well (`ON DELETE CASCADE` over `dfx_link`).
- **`dfx.fiat-rates`** (`fiatRateJob`, every 60 s): the value of one EUR and one CHF in `chf`, `eur`, and `usd`,
  derived from the stored BTC prices (BTC in the currency divided by BTC in EUR or CHF), written as `price_quote` and
  `price_point` rows of the assets `eur` and `chf`. No further source is asked. A derived quote carries the older
  `source_time` and `synced_at` of its two BTC quotes, and every point of a derived series the oldest `synced_at` of its
  two BTC series, so a rate never looks fresher than the BTC prices it comes from; a series is written again when its
  points or that time change. A derived quote is marked `simulated` while one of its two BTC quotes is (section "Price
  simulator"). They value the fiat holdings of the pre-computed portfolio, and on the business receipts
  and in the CoinTracking export an amount in EUR or CHF in the other currency (README.md, "Business receipts"). The
  portfolio job keys on every stored price series, so these rows would make it compute every account again without any
  holding using them;
  the portfolio module (`src/sync/portfolio/portfolio.module.ts`) therefore schedules this job, and only while the fiat
  balances are part of the portfolio (`portfolioHistory`, `fiatBalances`, and `dfxHistory` on; section "Portfolio").
- **Portfolio source.** `fiatHoldings` (`src/sync/dfx/fiat-portfolio-source.ts`) gives the holdings `fiat:EUR` and
  `fiat:CHF` (source `fiat`, cents) with their ledger: value `available + reserved`, `pending` never counted, each
  movement with what it moved of `available + reserved`, and an opening entry for what the stored movements do not
  explain (at the oldest movement, or without movements at the earlier of the source time and the link); none without
  an `active` link, unknown (`syncing`) before the first sync, not complete (`stale`, known
  current up to the last sync) once the last sync is older than five minutes. The portfolio job takes it in while the
  fiat balances are part of the portfolio (section "Portfolio").

| Variable                         | Required     | Meaning                                                                       |
| -------------------------------- | ------------ | ----------------------------------------------------------------------------- |
| `SYNC_DFX_API_URL`               | with the key | as for the DFX history (below)                                                |
| `SYNC_DFX_CREDENTIAL_KEY`        | with the URL | as for the DFX history (below): the key that opens the sealed link credential |
| `SYNC_DFX_FIAT_INTERVAL_SECONDS` | no           | interval of `dfx.fiat-balances`, 60 (10 to 150)                               |
| `SYNC_DFX_FIAT_BATCH`            | no           | linked accounts one run of `dfx.fiat-balances` syncs, 50 (1 to 1000)          |

## DFX history

The DFX history part (`src/sync/dfx/`, README.md "DFX history") runs only while the feature `dfxHistory` of the
environment is on (`src/config/environments/<env>.ts`, which alone says where it is on). Then the job
`history.match` always runs, and the job `dfx.links` when both variables below are set; without them the service warns
and links stay unsynced, one without the other stops the start. The fiat balance job (section "Fiat balances" above)
uses the same two variables with the same rules and runs while `fiatBalances` and `dfxHistory` are both on.

| Variable                  | Required     | Meaning                                                                                                                |
| ------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `SYNC_DFX_API_URL`        | with the key | origin of the DFX API, `https://`; outside `prd` also `http://` on a private IPv4 address or a host name without a dot |
| `SYNC_DFX_CREDENTIAL_KEY` | with the URL | private X25519 key (32 bytes, base64url) of the sealed history credentials; wallet-api has its public key              |

A key pair is made once per environment, for example with Node.js:
`node -e "const k=require('crypto').generateKeyPairSync('x25519');console.log(k.privateKey.export({format:'jwk'}).d, k.publicKey.export({format:'jwk'}).x)"`;
the first value is `SYNC_DFX_CREDENTIAL_KEY` of the sync service, the second `WALLET_DFX_CREDENTIAL_PUBLIC_KEY` of
wallet-api. A new key pair makes every stored credential unreadable: those links become `refused`, and the users link
again.

| Job             | Interval | What it does                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dfx.links`     | 10 s     | First the unlinked accounts (`revoking`): revokes the credential at the DFX API (`DELETE /v1/historyGrant/current`), then deletes it and the account's DFX rows. Then up to 20 due links (`active`): reads `GET /v1/historyGrant/transactions` with the credential (header `DFX-HISTORY-TOKEN`) and replaces the account's `dfx_transaction` rows in one transaction. |
| `history.match` | 10 s     | Up to 50 due accounts: reads the account's chain transactions, DFX rows and addresses on one snapshot, keeps only the DFX rows of the wallet (README.md "Which DFX transactions are the wallet's"), and replaces its `wallet_history_entry` rows when the result changed.                                                                                             |

- **At once.** A run of `dfx.links` that ended a link or saved its history requests a run of `history.match`, and so
  does a change of the stored balance or a stored payment of a Spark wallet ("Order of work" above). It runs at once, or right
  after its current run.
- **Schedule.** A link is read again after 30 s while one of its business transactions created within the last day is
  open, else after 5 minutes (an unassigned deposit, or a transaction that waits longer, for KYC for example).
  A failure (no answer, a status other than 200, 401, or 403, a malformed answer) waits 1 minute, doubling up to 1 hour,
  and is stored as a short code in `dfx_link.last_error` (`unreachable`, `http-<status>`, `malformed`), never as text of
  the answer. A failing link does not stop the others; the run fails, so `/health` shows it, only when the DFX API
  failed every link it tried.
- **Request budget.** The DFX API allows 60 requests per minute on each of the two history routes for one client
  network, and every link of this service shares that one, because all its requests come from one address. The job
  therefore sends at most 50 requests per route within any minute (`LINK_REQUEST_LIMIT`, a sliding window in memory,
  `src/sync/dfx/request-budget.ts`), and nothing in the first minute after a start, while the DFX API may still count the
  requests of the process before. When a route's budget is used up, the run stops asking that route; the links left
  stay due and are taken first by a later run, so with more links than the budget covers (about 250 on the 5-minute
  schedule) each link is read less often, never refused. A 429 of the DFX API delays the link like any failure and
  holds the route back for a whole minute.
- **Refusal.** 401 or 403 of the DFX API, or a credential that does not open with the configured key (another key id,
  another account, changed bytes), ends the link as `refused` (`credential-refused`, `credential-unreadable`): the
  credential and the account's DFX rows are deleted, its `fiat_*` rows included. Only `dfx.links` ends a link;
  `dfx.fiat-balances` records a refused or unreadable credential in `fiat_sync_state` and leaves the link to it.
- **Revocation.** The DFX API answering 200, 204, 401, or 403 counts as revoked; every other answer, a 404 included (a
  missing or switched-off route), is a failure. A revocation that keeps failing is retried with the same backoff and given up after a day (`revoke-failed`); the credential and the rows are deleted all
  the same, and the user can revoke the credential at the DFX API. A credential that does not open with the configured
  key is deleted without asking the DFX API and ends the link with `credential-unreadable`, as it may still be valid
  there.
- **Matching failures.** An account whose match fails for another reason than a serialization failure is logged with
  the database's error code only; the other accounts of the run are matched, and the run fails after them, so
  `/health` shows it.
- **Relinks.** Every write of the job names the sealed credential it read (`FOR UPDATE` of the link), so a relink of the
  user meanwhile is never overwritten, ended, or filled with the rows of the old credential. The fiat balance store does
  the same for its sync and its failure record.
- **Every wallet.** The chain transactions of an account are those of its addresses as the portfolio values them
  (`accountAddressesSql`, `src/bitcoin/chain/account-addresses.ts`): the addresses of its own descriptors that no other
  account owns, and the addresses it asked for whose request has not expired, each once it was synced after the
  account's first request of it (`requestVisibleSql`, the rule of `account` and of the portfolio). So a wallet without
  a descriptor (its requested and watched addresses, a fixed address) has the same history and the same matching as
  one with a descriptor. The same addresses decide which DFX rows are the wallet's: a row whose crypto source or
  payout address (`input_address`, `output_address`) is one of them, or that names one of the account's chain
  transactions; the business transactions of other addresses of the DFX account are left out (README.md "Which DFX
  transactions are the wallet's").
- **Due accounts.** An account with descriptors, a current request of an address, a link, or stored entries (so the
  entries of an account that lost every other source are rebuilt) is matched when it never was, when its DFX rows
  changed (the link job marks its `wallet_history_state` as `due`), when a chain transaction of its addresses was
  stored (the sync of an address writes them again, also when it becomes visible) or its link was written after the
  last match, and at least every 10 minutes (a reorg, an expired request, or a transaction dropped from the mempool,
  whose address rows the sync deletes, for example). A match records the start of its transaction. A write's time
  stamp is the start of its own transaction, so a write that started shortly before a match and committed after the
  match's snapshot is older than the match: such a chain transaction or link makes the account due once more a minute
  after it was written (`COMMIT_MARGIN_SECONDS`). A change of the DFX rows during a match fails the match's write of
  the state row with a serialization failure, also for an account that had no link at the snapshot, and the account
  stays due. New or changed movements of the fiat balances mark the account due as well (`dfx.fiat-balances`, section
  "Fiat balances").
- **Fiat balances.** While the features `fiatBalances` and `dfxHistory` are both on, a match also reads the movements
  of the account's fiat balances of its `active` link (`fiat_balance_movement`) in its snapshot, after the lock of the
  link: a movement that names the uid of one of the wallet's DFX rows (as order id or transaction uid) is listed in
  the detail of that DFX entry (`fiatMovements`), and the other movements of its order with it; a DFX row on no
  blockchain that a movement names (a bank deposit to the balance) is one of the wallet's rows. A movement that names
  a DFX row of another wallet (another address of the DFX account, README.md "Which DFX transactions are the wallet's")
  makes no entry, with the other movements of its order. Every other order or movement becomes an entry of the fiat
  balance (`deposit`, `buy`, `sell`, `payout`, id `f-<hash>`; README.md "DFX history"). Every writer takes the link row first and the state row after it: the match `FOR SHARE`, the DFX link
  job and the fiat balance store `FOR UPDATE`, so they never wait for each other in the opposite order. A fiat store
  that comes during a match waits for it and then marks the account due. While either feature is off, the match does
  not read the movements and the history is the same as without them.
- **Swaps.** While the feature `dfxSwap` is on, a match also reads the swap an outgoing Bitcoin payment or a Spark send
  names (`btc_outgoing_transaction.swap`, `spark_send_request.swap`), the other versions of such a Bitcoin payment (its
  speed-ups in the outbox), the payment hash of the Lightning payments, and
  the identity key of the account's Spark wallet (`spark_session`), and makes one entry of each swap and the payments DFX
  names for it (README.md, "A swap in the history"); a Lightning or Spark payment is joined only once it is completed, and
  the order a payment names joins nothing. `wallet_history_entry`
  always holds the history without the feature. Where the history with the swaps differs, the match stores it whole in
  `wallet_history_swap_entry`, in the same transaction, and wallet-api reads the one its own switch says. An account is then also due when a Spark send with a swap was written after the last match, so the
  entry does not wait for the next change of the payment.
- **The wake of a swap.** What happens to a swap does not wait for the interval of `history.match`. Triggers of migration
  `1799512000000-DfxSwap` mark the account's `wallet_history_state` as `due`, with the time of the write
  (`swap_written_at`) and its transaction, which they add to the transactions of the writes since the last match
  (`swap_written_xids`), and send
  `NOTIFY history_match, '<account id>:<transaction id>'` in the transaction of the write:

  - **Its payment:** when a chain transaction that an outbox row with a swap names is stored or written again
    (`btc_transaction`, by an address sync, a confirmation or a reorg), when a payment of the Spark wallet that a send
    with a swap names is stored or its status, fee or details change (`spark_payment`), and when a send with a swap
    names its payment (`spark_send_request`).
  - **What comes in for it,** a payout or a refund: when a receipt of an address is stored, its amounts or its block
    change, or it is deleted because its transaction left the mempool (`btc_address_transaction`; the sync of an
    address writes every row again, and a row that stays as it is wakes nothing), and when a receipt of the Spark wallet over Spark or Lightning is stored or its status, fee or
    details change (`spark_payment`). Only for an account that can have a swap to join the receipt with: it has a
    payment with a swap (an outbox row or a Spark send) or DFX's history has a swap of it, in any state, because a
    payout or a refund can arrive after DFX calls the swap done. The accounts of an address are those of its descriptor
    and of its requests; which of them the address is shown to is the match's to say. While nobody has swapped, the
    trigger of `btc_address_transaction` reads three indexes that hold the swaps only
    (`IDX_btc_outgoing_transaction_swap`, `IDX_spark_send_request_swap`, `IDX_dfx_transaction_swap`) and ends. The
    rows that changed are the difference of the old and the new rows of the statement as sets, not their join: a
    trigger function keeps the plan of its first call on a connection, and a join planned for the one row of a short
    address would compare rows times rows for a long one, while the sync holds the lock of the chain. A deleted
    receipt also goes with its address when the account of the address is deleted, so the delete stores no state: it
    writes the one that exists, and does nothing for a role that may not write it.
  - **DFX's transaction of it:** when `dfx.links` stores a row of the kind `swap` or changes one of its columns other
    than the time of the sync (`dfx_transaction`: its state, its amounts, the payment, payout or refund DFX names), so
    the entry follows in the middle of a batch of the link job and not when the batch has ended. Every other
    transaction of DFX, a purchase for one, does the same for an account that has a swap (a payment with a swap or a
    swap in DFX's history): it can share a receipt on a chain with a swap and then changes what the swap is credited.
    For an account without a swap the trigger reads the three indexes of the swaps only and ends. A row that is
    deleted, a swap or a row of an account that has one, marks the state that exists, stores none, and sends the
    notification; the account whose rows go with it is not marked by a role that may not write the state.

  While `dfxSwap` is on, one
  `LISTEN` connection of the DFX history part (`src/sync/database-listener.ts`) starts `history.match` on each
  notification, and once after every connect, because a notification sent while nothing listened is lost. The mark
  makes the wake safe against a match that is running: a match whose snapshot is older than the write fails its own
  write of the state row with a serialization failure and stores nothing, and the run the notification asked for
  matches the account again; so such a write never waits for `COMMIT_MARGIN_SECONDS`. The match's write of the history
  then sends the live event `history` (section "Database roles"). The interval is the safety net of these writes
  (`swapSafetyNet` of `src/sync/dfx/dfx-module.ts`), and it judges the marks the matches take, by what the listener
  really received. A mark is the account and the transaction of the write, and the notification names it. A later
  write of the account adds its mark and replaces none: `swap_written_xids` holds the transactions of all writes
  since the last match, each once. The match of an account reads the marks on the snapshot it matches on (a state
  that is due with a `swap_written_at` after its last match) and clears them in the write that stores its result,
  which fails when the state changed meanwhile; once it has committed it hands every mark to the net. So no mark is
  cleared without being judged, also not the mark of a write that commits after the run began or of one that another
  write of the account followed before the match, and no run reads the marks in a statement of its own. The net keeps
  the marks whose notification arrived: a mark that is taken and was notified was brought by the event path, and
  the notification of another write of the same account stands for none but its own. A mark that is taken without
  its notification waits 2 seconds (`SWAP_WAKE_WAIT_MS`), because a run can take it between the commit of the write
  and the arrival of the notification: if the notification arrives, nothing is logged; if it does not, the write is
  logged as a defect of the event path (`write of a swap found by the matching without its notification`, with the
  number of writes). A mark is taken once, so it is logged once. So a lost notification is logged and one that
  arrives a moment late never, with one exception, the bound of the marks of one account: its state keeps the newest
  100 (`SWAP_MARKS_KEPT`; 800 bytes, so the row of an account that is written faster than it is matched cannot grow
  without an end), drops the oldest for a write beyond them and counts that write (`swap_written_more`). A write
  beyond the bound has no mark its notification could be compared with, so the net cannot tell whether that
  notification was lost: it logs the number of such writes at once, as not judged, with the line
  `writes of a swap taken by the matching without a mark, their notifications not judged`. It takes more than 100
  writing transactions of one account between two of its matches, so that line also says the matching did not keep up
  with the account. The run
  that follows a connect of the listener, the first after a start included, is not judged, neither its marks nor the
  writes beyond them: it is the catch-up for what was sent while nothing listened, and the listener logs the lost
  connection itself; a run of the interval while the connection is down is judged. A state that is due for another
  reason, or whose marks a match has taken, has no mark. The net forgets a notified mark when it is taken and keeps
  at most 10,000 marks (`SWAP_WAKE_KEPT`), the oldest notification going first; a mark that can no longer wait is
  logged at once. The triggers work whatever the switch says; while it is off nothing listens, and the marked
  accounts are matched with the interval like every due account. A match that takes no marks, the one of the previous
  version of the sync service and the one of this version while `dfxSwap` is off, names none of the three columns: it
  ends `due`, without which a list is none, and the next write begins a new list. A write that such a match has not
  taken when the feature is switched on is taken by the first run after the start, which is the catch-up and judges
  nothing.

- **Swaps while the feature is off.** While it is off, none of this is read and the history is the
  same as without it; `dfx.links` stores the order of a DFX transaction (`dfx_transaction.order_uid`) whatever the
  switch says, once the migration has run. The sync service runs no migrations (wallet-api does), so a new sync
  service can start before migration `1799512000000-DfxSwap` has run. While `dfxSwap` is off it then works as the
  sync service before the feature: the match names no column of that migration (not the marks, not `swap`), and
  before it names `wallet_history_swap_entry` (to list the accounts with entries there and to remove the entries a
  match with the feature on left) it asks the catalog whether the table exists; `dfx.links` asks the catalog for
  `order_uid` before it stores a history and stores it without the order while the column is missing. These are reads
  of the catalog only, one per run of `history.match`, one per match that changes the entries and one per stored
  history. While `dfxSwap` is on nothing is asked: the feature needs its migration, so in an environment where it is on
  wallet-api has to migrate before the sync service starts, or every match and every link sync fails until it has.
  The checks of the new columns of migration `1799512000000-DfxSwap` are `NOT VALID`: they hold for every
  new row. A later migration can validate them (`VALIDATE CONSTRAINT`) when it is deployed alone; together with others it
  would read the live tables under their locks, because all pending migrations run in one transaction.
- **The indexes of the swap.** Migration `1799512000000-DfxSwap` creates no index on a table that holds rows before
  it, because a plain `CREATE INDEX` stops every write of its table until the transaction of the migration run
  commits. Migration `1799512100000-DfxSwapIndexes` follows it and builds the four indexes of the feature with
  `CREATE INDEX CONCURRENTLY`, under which the sync service and the endpoints go on writing:
  `IDX_spark_send_request_payment` (the send of a payment of the Spark wallet, read by the match) and the three of
  the swaps only (`IDX_btc_outgoing_transaction_swap`, `IDX_spark_send_request_swap`, `IDX_dfx_transaction_swap`,
  read by the triggers of the wake). A concurrent build is refused inside a transaction, and the runner runs all
  pending migrations in one, so that migration commits the open transaction first (the migrations before it are
  complete and recorded by then), builds, and opens a transaction again, in which the
  runner records it and runs the later migrations. The columns, functions and triggers stay one transaction in the
  first migration; that is why the indexes are a migration of their own. A build that is interrupted leaves an index
  that exists and is `INVALID`, and the migration unrecorded: the next start of wallet-api runs it again, and it drops
  every index of its four that is not valid and builds it again, keeps a valid one and builds a missing one. `down`
  drops the four, concurrently as well; the `down` of `1799512000000-DfxSwap` drops them too, so taking that migration
  back alone, after a build or a later migration failed, leaves none behind. Nothing needs these indexes to be right,
  only to be fast: between the two
  migrations and during a build the triggers and the match read the tables instead and find the same rows, also under
  the previous version of the sync service, which writes these tables while a rollout lasts. The three indexes the
  triggers read are built first, so that time is short; the start of wallet-api waits for the four builds like for
  every migration, while the containers of the previous version go on serving.
- **One migration run at a time.** Two containers of wallet-api that start together both run the migrations. The data
  source of the start, of the migration CLI and of the tests (`WalletMigrationSource`,
  `src/database/migration-source.ts`) lets one runner of a database work at a time: a session of its own takes the
  advisory lock `481201050` before TypeORM reads which migrations are pending and gives it back after their records
  are committed, so no migration is applied or recorded twice, and the runner that comes second finds nothing pending.
  It asks with `pg_try_advisory_lock` and pauses 250 ms between two attempts outside the database. A runner that waits
  therefore has no open statement, no transaction and no snapshot. That matters for the concurrent build above, which
  waits for every older snapshot: a statement that waits for a lock (`pg_advisory_lock`) keeps its snapshot, and
  Postgres ends such a pair as a deadlock, which stops the start of one container. No migration may take a lock by
  waiting for it outside a transaction for that reason.
- **Backlog.** A run matches at most 50 accounts (`MATCH_BATCH`). Accounts due for a change come before the periodic
  rematches, so a backlog of those never delays a change; with more accounts due than a run matches, the job runs
  again right after a run that matched at least one account instead of waiting for its interval. A run in which every
  account failed waits its interval like any failed run, so a persistent failure never loops without a pause.
- **What the DFX API receives.** The credential of one account and nothing else of the account; the requests follow no
  redirect and have a time limit (30 s) and a size limit (16 MiB). The fiat balance requests send the same credential
  and, for the history, the currency, the start time, and the page size (15 s, 1 MiB; section "Fiat balances").

## Swap assets

The swap part (`src/sync/dfx/dfx-swap.module.ts`, README.md "Swap") has one job, `dfx.swap-assets` (every 5 minutes). It
exists only while the feature `dfxSwap` of the environment is on; while it is off the part reads no variable and logs
nothing. It needs `SYNC_DFX_API_URL` alone (section "DFX history"), so it reads the DFX API of the same environment;
without the variable the service warns once and has no such job. Outside `prd` the production DFX API (`api.dfx.swiss`) is
refused for this job in the same way, because its asset ids are not those of the environment the app orders at; the other
jobs that share the variable keep running.

- **Source.** `GET /v1/asset?blockchains=…` of the DFX API, its public asset list, for the networks a swap can use
  (`src/swap/swap-networks.ts`). The request carries no credential and nothing of an account, follows no redirect, and
  has a time limit (15 s) and a size limit (4 MiB).
- **Store.** One transaction replaces `dfx_swap_asset` and sets `dfx_swap_asset_state.read_at`; only an asset that is
  new or differs is written. An answer with a
  malformed asset of these networks, another status than 200, or no answer fails the run and stores nothing: the last
  list stays with its time, and `GET /v1/wallet/swap/assets` answers empty lists once it is older than 60 minutes.
- **Event to the app.** Triggers of migration `1799512000000-DfxSwap` send
  `NOTIFY wallet_account_changed, '*:swapAssets'` in that transaction when an asset is added or removed or one of its
  columns changes, when the list is read for the first time, and when a read follows one that was older than 60
  minutes; wallet-api passes it to every open live stream as the kind `swapAssets` (README.md, "Live events"). A read
  that changes nothing sends nothing.
- **No event from the source.** The DFX API has no event, stream or webhook for its asset list (section "Process", with
  the evidence), so the read every five minutes is the only way a change comes in. The job logs each change it finds:
  `swap asset list changed, found by the periodic read: the DFX API sends no event for it`, with the number of assets
  removed and written.

## Waystone regtest node

The live regtest path of the Waystone experiment (README.md, "Live regtest path") has one job, `waystone.regtest`
(every 10 s, `src/sync/waystone/`). It exists only while the feature `waystoneRegtest` of the environment is on, the
environment is `dev` or `loc` (`ISOLATED_REGTEST_ENVIRONMENTS`; never `stg` or `prd`, where the module warns and has no
job), the mode is `isolated` (`WAYSTONE_REGTEST_MODE=isolated`, or unset on `loc`), and `WAYSTONE_REGTEST_NODE_RPC_PORT` and `WAYSTONE_REGTEST_NODE_COOKIE_PATH` are set; with the feature on and
either missing, the module warns and has no job.

- **The node.** A patched, isolated regtest node on `127.0.0.1` (no host or URL variable), reached only through
  `src/sync/waystone/waystone-node-client.ts`: JSON-RPC over HTTP with the node's cookie file, read again for every
  call, 30 s for the whole call. Every call ends: with the complete answer, or with an error when the connection fails or
  closes before the last byte, when its time is over, or when the service stops (`waystone-http.ts`, shared with the
  client of the submission queue). A result without the form its method promises (a height that is no whole number, a
  block hash that is none, a transaction without outputs, a missing output field, a coinbase flag that is no boolean) or
  about something else than was asked for (another block, height or script) is an error answer of the node, before
  anything of it is used or stored. Nothing in a list may come twice (a transaction of a block, an output of a scan, a
  mined block), and an output of a block stands at the index it names. An amount is read by the digits the node wrote,
  never as a float, and must be a whole number of sats from 0 to 21 million BTC, alone and all outputs of a transaction
  or a scan together. The node refused a call only with a complete error (a code and a message) that names the id of that
  call, and it refused to mine only with the code -5 (an address) or one of -22, -25 and -26 (a payment); anything else,
  also of `generatetoaddress` and `generateblock`, says nothing, because the block may be mined, and keeps the work
  queued. In the same way only code -5 of `getblock` means that the node does not have a block, and only a 400 or 413 of
  the submission queue that names one of its codes refuses a transaction. Only `getblockchaininfo`, `getblockcount`,
  `getblockhash`, `getblock` (verbosity 2), `generatetoaddress`, `generateblock`, `scantxoutset` (only `start` with
  `raw(<stored script>)`), `getrawtransaction`, `getrpcinfo` and `waitfornewblock` can be called; a node that limits the
  methods of this login must allow them.
- **An answer is complete or it is none.** Every count and every total the node names is held against what it delivered.
  A block has as many transactions as its header counts (`nTx`), the first one and no other spends the null outpoint (so
  it is the coinbase), and no output is spent twice in it. The outputs of a scan add up to the node's own `total_amount`,
  and are no more than the outputs it looked at (`txouts`). `generatetoaddress` names exactly as many blocks as were asked
  for. Anything short, long or inconsistent is an error answer: the scan goes no block further, and no output and no
  balance is removed.
- **A height belongs to a block.** No height, number of confirmations or coinbase flag is believed without the hash of
  its block (`BlockFacts` in `src/sync/waystone/waystone-chain.ts`). A tip of `getblockchaininfo` or `scantxoutset` is
  the one whose header (`getblock`) has that height, and it must fit the scanned blocks that are stored, the blocks read
  before and the parent it names. An output of a scan names its block (`blockhash`): that block must be on the chain and
  hold the output with this height, script and amount, in its coinbase exactly when the scan says so. Every new hash and
  every new output is read once and then known; of the reserve only the outputs a grant spends are looked up. A
  contradiction is an error answer of the node: the whole answer is refused, no block is rolled back, no grant is signed
  and nothing is stored, and the next run asks for all of it again. Before `waystone.regtest` records an attempt, claims
  a payout, closes a row or queues a payment again, the node must also have that block, or the tip, at its height on the
  best chain (`getblockhash`). The height of `waitfornewblock` is only logged, and
  the height the submission queue names decides only about a warning.
- **What is known belongs to a chain.** The height and the parent of a block belong to its hash and hold on every chain.
  That an output is on the chain holds only for the tip it was proven at, and for a later tip only when the previous-block
  hashes lead from there back to it. After a fork they do not: every such fact is dropped, and an output comes back only
  by a new proof on the new chain. That something is not there is never kept. After a run that was rolled back a job
  forgets all it knew of the blocks, and all that run learned of the stored rows: which of them the queue answered for,
  that a block came, that the reserve is too small. At the start of a run `waystone.shared` also compares the highest
  stored block with the one it knows; when another process stored blocks, it asks the queue for everything again. Kept
  are only the wait the queue named in its `Retry-After`, the pace of the full runs and, in `waystone.regtest`, which rows
  were tried: none of them says anything about what is stored.
- **The rules generation.** Before anything else, `getblockchaininfo` must name the chain and the rules version of the
  standard (<https://waystone.info/standard/>), and `getblockhash 0` its genesis block (docs/waystone-rules.md,
  "Generations"). Otherwise, also for the node of an earlier generation, the job records the node as unavailable with the
  reason and does nothing else: no payment, grant, faucet request, block or output changes. The state it writes carries
  the generation (`rules_version`) and the time of a check of this generation (`rules_checked_at`), and wallet-api takes
  only such a state for a usable node. Every read and write of the job names generation 3, so the rows of an earlier
  chain, kept as history (README.md, "Rules generations"), are never queued, submitted, confirmed or rolled back, also
  when the new chain starts below their heights with other blocks.
- **Each run.** After that check it pays the queued faucet requests
  (`generatetoaddress(1, address)`, then blocks to the burn address until the coinbase output is mature; `paid`, or
  `failed` with the node's reason when it refused the address, or with `subsidy exhausted, reset the regtest chain` when
  the coinbase pays nothing), mines each queued payment alone with `generateblock(<burn address>, [<signed
transaction>])` (`confirmed`, or `rejected` with the node's reason), brings `waystone_utxo` to what `scantxoutset`
  answers for the stored live scripts (only what changed is written), and records the node as `ok` with the height of
  that scan.
- **One run, one transaction.** Everything a run writes (outputs, the height of their scan, attempts, claims, results) is
  committed together at its end, or nothing of it, under the same advisory lock `7249000002` as in the shared mode. So no
  reader sees outputs of another height than the stored one, and an immature output never looks spendable. After a run
  that was rolled back a transaction of its own writes one of two things: the node as `unavailable`, when it could not be
  reached or answered with an error; else the missed scan to the row `waystone.utxos` of `sync_job_state`, which makes the
  balances stale, and after a run over its time also the node as `ok`. Neither touches outputs or a height, and a stop
  of the service writes nothing. A run takes at most 45 s (`WAYSTONE_RUN_LIMIT_MS`), each of its statements at most 4 s, and after half of
  that time it begins no further request or payment. One that uses up all of it fails, which the state of the job shows;
  the node passed the check of that run, so it is recorded as `ok`, as in the shared mode. A run that was rolled back is followed by one that works off a single
  request or payment, each in its turn, so one that ends every run never takes the results of the others with it. When the
  node is busy with the scan of another caller, the scan and its proof take longer than nine tenths of the 45 s, or its
  answer is larger than one call takes, only the scan is left out
  (`waystone regtest scan left out: the node is busy or slow, or its answer is too large`): the results are committed, the
  outputs and the height stay, the run fails after its commit, and the next one follows after a short pause. How the
  blocks hang together is read for the log of the event path only, after the commit ("The links of the blocks" below).
- **Retries.** A faucet request and a payment record the tip of the node before their first attempt, its height and its
  hash (`attempt_height`, `attempt_hash`). Mining cannot be rolled back, so the run that records the attempt mines
  nothing for that row: it starts the next one, which mines once the attempt is committed. Before it mines, every run asks
  the node whether it still works on another mining call (`getrpcinfo`), whose answer was lost: then it waits. Then it
  looks at what the best chain has beyond that block (`src/sync/waystone/waystone-chain.ts`), and again after a refusal:
  back to the last block both chains share, then up to the tip, each block on the one before it. So a block is found
  wherever it lies, also when the chain became shorter or was
  replaced after the attempt; the recorded block is found by its hash, and its header has the height that counts. Without
  a recorded hash, or when the node no longer has that block, the lookup starts at
  the genesis block. One lookup reads at most 200 blocks (`WALK_BLOCKS`) and none after half of the 45 s, but always one.
  When it stops before the tip, nothing is mined: the attempt moves to the block it reached, and the next run starts at
  once and goes on there. A payment whose txid is in one of these blocks is `confirmed`. The payout of a faucet request is the
  block it recorded, while that is on the best chain, else the lowest payout to its address that no other request
  recorded. That there is none counts only when the tip is the same after the lookup as before it; then, and only then,
  the job mines, so a request is never paid twice. A block is a payout when its coinbase, the transaction that spends the
  null outpoint, pays the request's script the whole reward: exactly the subsidy the standard gives that height and the
  fees the node names for the other transactions in the block. A coinbase that names the script and pays it anything
  else, or a block with a transaction whose fee the node does not name, is an error answer: nothing is recorded and
  nothing more is mined. An error answer of the node after a request or payment may have been mined, also during
  that lookup, or a named block that does not hold the payment or the payout, leaves it `queued` for the next run;
  nothing is recorded as `failed` or `rejected` then.
- **A refusal the chain can lift.** A payment is `rejected` only for a reason that lies in the transaction itself, which
  no chain can lift: it cannot be decoded, a signature or script fails, or it has a form or an amount no transaction may
  have (`INVALID_EVERYWHERE` in `waystone-job.ts`). Any other refusal leaves it `queued`, above all a missing input
  (`inputs-missingorspent`): the input may be missing only because a fork is under way, and the refusal cannot tell that
  from an input that is spent for good. So no payment that is valid on the chain that comes back is ever rejected, and
  one whose input really was spent elsewhere stays `queued`, with its coins held, until the chain is reset. This is logged
  once per payment (`waystone payment waits for the chain`), and its attempt moves up to the tip the lookup proved.
- **Turns.** A run takes at most 10 requests and 10 payments: first the ones not tried yet, oldest first, then the least
  recently tried. So every waiting one has its turn, and none holds a later one back. Every run says at its end what
  becomes of the ones it leaves queued, also those beyond its batch: one whose last try ended with an error answer comes
  again after the short pause, a payment the chain refused at the tip the run ends with waits for the next block, and any
  other starts the next run at once. So the runs after a block or a retry follow each other until every queued one has been
  tried at the tip; the turns are the order alone. A refusal at another tip does not count, and a run that was rolled back
  leaves the turns as they were, but for the one it ended at, which goes to the back.
- **What closes a row.** A block, and one block proves one thing. The coinbase of a payout pays one faucet request: the
  request claims the block once that coinbase has proved it, no other request can have it (the unique index
  `UQ_waystone_faucet_request_block`), and it must have come after the request's own attempt and pay its address, so two
  requests for one address never share a payout. A payment is proved by its txid. Right before the row is closed, for a
  payout after its coinbase is mature, the node must still have that block at its height on the best chain; else the row
  stays `queued`, and a request whose block has left the chain gets another payout. A `paid` request is final, because
  its payout was mature. A payment is `confirmed` by one block, so every run first asks for the blocks that confirmed one
  (up to 1000 below the tip; only for those since the last check while the tip of that check is still on the chain) and
  queues the payments of a block that left again (`waystone reorg: payments queued again`); the lookup above then finds
  each on the new chain, or it is mined again. A `rejected` payment and a `failed` request are final: the node refused
  them, and no block after the attempt held them. Only a block an operator brings back with `reconsiderblock` could hold
  such a payment after all; the balance shows it then, the row does not.
- **An unreachable node.** No cookie, no connection, a timeout or an answer that is no JSON-RPC answer: the run records
  the node as unavailable (keeping the last height), and requests and payments stay queued for the next run. The
  routes answer 503 `WaystoneNodeUnavailable` once the last `ok` is older than a minute.
- **Rows.** The sync role reads the scripts of `waystone_live_address`, the queued faucet requests and payments with
  their attempts, the blocks faucet requests have claimed and the blocks of the confirmed payments. It writes the
  attempts, blocks and results of these requests and payments, `waystone_utxo` and `waystone_node_state`, there also the
  block up to which the links are read (`linked_hash`, `linked_height`) (migrations `1799240000000-WaystoneRegtest` and
  `1799561961000-WaystoneRulesVersion`).

### Events of the Waystone jobs

Both jobs, `waystone.regtest` and `waystone.shared`, run at once on an event. Their interval of 10 s and the timer of the
next full run are a safety net only: no work has one of them as its first cause, but for what has no event at all (the
last point of this list). The event of a row, a block, a new connection or the start of the process begins the run that
does the work, and a run that leaves some starts the next one itself.

- **Stored work.** wallet-api sends `NOTIFY waystone_work` in the transaction that stores a new address, a grant, a faucet
  request or a payment, one for each new row, whose payload names it: `address:<scriptPubKey>`, `grant:<id>`,
  `faucet request:<id>` or `payment:<id>` (`workPayload` in `src/waystone/live/live-config.ts`). The module listens on it
  with a connection of its own (`src/sync/database-listener.ts`). After a lost connection the first `LISTEN` starts a run,
  which works off whatever came meanwhile; the listener tells it itself (`onListening`), so no payload stands for it.
- **A new tip.** The module holds one call `waitfornewblock` open (`waystone-block-watch.ts`, 20 s per call, below the
  time limit of a call) that names the last tip it knows (`current_tip`); the node answers as soon as its tip is another
  block, and the watch announces that block by its hash. Bitcoin Core 31.3 does so for a new block, a reorg to a lower or
  the same height, and `invalidateblock` without a new block, each within a few milliseconds, and at once for a change
  between two calls. A lost node is logged once (`waystone block watch lost`), starts one run, which records the node as
  unavailable, and is asked again after 0.5 to 5 s; its return announces its tip, which starts a run as well. A
  tip that leaves and comes back between two calls is no other tip, so nothing announces it. Only a run that was under
  way in that moment could have read the other block (next point).
- **A tip that changes under a run.** A run compares the block its outputs were read at (`bestblock` of `scantxoutset`)
  with the block it knows: the highest one it scanned (`waystone.shared`), or the tip it ends with (`waystone.regtest`).
  When they differ, it starts the next run itself, whatever the tip is by then, so outputs and a height of another block
  stay for one run only. The event of a block a run sees only at its end may still be on the way, so the next run that
  looks at the chain judges it (below). For a run of `waystone.regtest` that includes the tip it ends with, unless it
  mined that tip and every block since its start itself. When the whole run read the other block, nothing in it differs;
  the next run, at the latest that of the interval, finds that the block is not the node's, follows the chain and logs it.
- **Pace and short runs of `waystone.shared`.** An event after a quiet time starts its run at once. Otherwise a run begins
  at least 500 ms after the end of the last one (`WAKE_DISTANCE_MS`), and any number of events cause one run. A run is
  full (all steps of the shared mode) when 9 s have passed since the end of the last full one (`FULL_PAUSE_MS`), so every
  run of the interval is full, and steady events never keep the full run away. A run before that is short: the check of
  the node, the first submission of new payments and grants, the submitted ones the queue still owes an answer (up to 10
  a run: it was away, asked to wait or gave no clear answer when a run meant to ask for them), the signing of grants once the scanned blocks reach the
  node's tip, and the outputs of exactly the addresses whose events came before it. Those outputs are stored beside the
  others, which stay as they are, because both were read at the same block. A short run reads no block, makes no
  `scantxoutset` of the other addresses, and plans the next full run for the end of the 9 s. It becomes a full one at once
  when the node has a block that no full run has met (so a block costs at most one full run more), when a new connection
  of the listener hides which addresses are new, and when a new address finds no outputs of the scanned block beside
  which its own could be stored. After a run that left blocks unread or saw the tip move the next one is full at once,
  also when its scan was left out, and after one that failed or left its outputs out, once the pause before the next try
  has passed. The
  reserve is scanned only when the limits of "Signing" (section "Welcome grant") allow a grant, and after
  `waystone grant reserve low` not again before the next block, a grant the queue refuses or the next full run. A reserve
  with more outputs than one answer takes is scanned by full runs only, once each, as soon as the job knows that: the run
  that first meets it, or the first one after a restart, asks once, also when it is a short one.
- **Work a run leaves.** A run that signed a grant, that ends below the tip it started with, whatever the reason and
  whatever becomes of its scans, that filled its slots with new payments, or whose lookup or links stopped at their bound
  starts the next run itself; that is no event, so the next run is judged like any other. When
  payments or grants wait for the `Retry-After` of the queue, or grants for the hourly bound or for the end of the hour
  in which an open grant counts, it plans one run for the end of that wait. What a run frees is used in that run: grants
  are signed after the queue has answered, so one it refused gives its place and its reserve outputs to the next.
- **A run that did not get through.** After a run that ended early (the node away or with an error answer, the lock held,
  a database error), that found no submission queue, that left a scan or the links of the blocks out, or that left a
  payment or faucet request queued after an error answer
  of the node, the next one starts after 0.5 s, then after twice the pause up to 5 s, until a run gets through.
- **The links of the blocks.** `waystone.shared` learns from the blocks it scans how they hang together.
  `waystone.regtest` reads them for the event path alone, and no payment and no state of the node waits for that: after
  its commit a run reads at most 200 blocks (`WALK_BLOCKS`), and none after three quarters of its time, but always one. It
  stores the block it reached in a small transaction of its own (`linked_hash`, `linked_height` of
  `waystone_node_state`, which sends no event to the app), and the next run, also one after a restart, goes on there. When
  it stopped at the bound, that run starts at once; when the node was lost
  (`waystone block links not read: the next run goes on`), after the pause above. Blocks are judged only once the links
  reach the tip.
- **The safety net.** A run that finds a new address, payment, grant, faucet request, block or refusal that no event
  announced works it off and logs `waystone event path failed: the interval found what no event announced` with what it
  found (`waystone-wake.ts`), also when it does not get through. A retry and the run at the end of a wait are no events, so
  they are judged like a run of the interval, by kind and id: news an event announced, or a run logged, is not logged
  again, and any other is.
  - An event covers only what it names, also when it arrives during the run: a notification one row, a tip the block of
    its hash and the blocks below it, because the node announces only its newest tip. Which blocks are below it only the
    previous-block hashes of the headers the runs read tell, never a height or the order of arrival: the block that
    replaced another one does not cover it, so the missed event of the replaced one is logged. A run of `waystone.shared`
    that stops at its bound leaves its blocks to the run that reads up to the tip, because the headers in between are not
    read before. A block never covers a payment, the one it holds included, and a payment never covers another one or a
    grant.
  - A missed event loses no work: every run reads the chain, the outputs and the stored rows again, whatever started it.
  - Two events name nothing: the start of the process covers what its first run finds, and a new `LISTEN` connection covers
    stored work, but no block, for the run that begins after it, because nobody listened before. Both are signals inside
    the process.
  - An event from outside that names nothing the service knows starts a run, covers nothing, and is logged as
    `waystone event path failed: an event names nothing the service knows` with its length: an empty payload, an unknown
    kind, an id that has not the form of its kind (`workOf`: the script of an address, the uuid of a row), and a block
    hash that is no 64 lower-case hex digits.
  - What a run did not come to, because it ended early, stays announced by its event. Losing the node announces nothing.
  - A refusal nothing names. The producer mines a block when it refuses a transaction, so a refusal counts as announced by
    a block after which the queue has not answered for that payment yet; without one the next run judges it: no new block
    by then means that nothing announced it.
- **The stop.** When the service begins to stop, the open calls to the node and the queue end at once, also those of a
  running job. That run is rolled back where it has a transaction, logs `waystone run ended by the stop of the service`
  and records nothing about the node: the next start goes on where it stopped.
- **To the app.** What a job writes reaches the open app through the triggers of the tables (section "Database roles").
- **What has no event.** The producer's queue only answers questions. A payment or grant it refuses is seen when the
  transaction is handed over or with the next block: the producer mines a block when it refuses a transaction, and the
  run of a block asks the queue for every payment and grant it has. Without a block the interval finds it and logs it;
  the interface of the queue would have to announce it (the list at the top). When the sync service itself is down, its
  last check of the node grows old without a write, so no event says so; its first check after that reaches every app.

### Shared mode

Outside `loc`, `WAYSTONE_REGTEST_MODE` must name the mode (`isolated` or `shared`); unset, the module warns and has no
job. With `WAYSTONE_REGTEST_MODE=shared` (README.md, "Live regtest path", "Shared mode"; on every environment) the module
registers the job `waystone.shared` (every 10 s, and at once on an event,
`src/sync/waystone/waystone-shared-job.ts`) instead, and only while
`WAYSTONE_SHARED_NODE_RPC_PORT`, `WAYSTONE_SHARED_NODE_COOKIE_PATH`, `WAYSTONE_SHARED_SUBMIT_PORT` and
`WAYSTONE_SHARED_SUBMIT_TOKEN_PATH` are set; otherwise it warns and has no job. The login of the node, the token of the
queue and the key of the reserve belong to one environment: `stg` and `prd` never use those of `dev` or of each other.

- **The node, read only.** The node of the shared Waystone test network, on `127.0.0.1` (the loopback end of the private
  tunnel), with the sync service's own login from its file, read for every call. The client refuses every method but
  `getblockchaininfo`, `getblockcount`, `getblockhash`, `getblock` (verbosity 2), `scantxoutset` (only `start` with
  `raw(<stored script>)`) and `waitfornewblock` before it calls the node: no `generatetoaddress`, no `generateblock`,
  no `sendrawtransaction`. The node's `rpcwhitelist` of that login should name the same methods; without
  `waitfornewblock` the block watch is lost, and new blocks and reorgs are found only by the interval.
- **The submission queue.** The block producer's private queue on `127.0.0.1`, with the bearer token of its file
  (`src/sync/waystone/waystone-submit-client.ts`, 30 s for the whole call; the interface of the producer's queue in
  waystoneinfo/waystone.info, `harness/site`, "Private submission queue"): `POST /v1/submit` with `{ hex }`
  (202 `{ txid, wtxid, status }`, 200 with its record for a txid it knows; 400 or 413 with the code `invalid-hex`,
  `not-a-transaction` or `too-large` refuse the transaction itself)
  and `GET /v1/submit/<txid>` (200 `{ status: queued | mined | rejected, blockhash, height, reason }`, 404 for an
  unknown txid). A 429 (`queue-full`, `rate-limited`) stops the run's submissions, and no call goes to the queue
  before its `Retry-After` has passed (whole seconds, 1 to 600; 30 without a usable value). An answer for another txid
  or with another status, 401, 503 and every other HTTP status are treated as an unreachable queue. A 400 or 413 without
  one of these codes, and a `rejected` without a reason, say nothing about the transaction
  (`waystone submission queue gave no clear answer: stays queued`): it stays `queued`, the run goes on with the others, and
  the next run follows after a short pause.
- **Each run.** The node must be one of generation 3, checked as in the isolated mode, else it is unavailable and nothing
  else happens. The rest runs in one database transaction under the advisory lock
  `7249000002` (`pg_try_advisory_xact_lock`); a second process that finds it held skips the run. It fails queued faucet
  requests (`the shared network has no faucet`), then:
  1. **Best chain.** The scanned blocks are stored in `waystone_chain_block` (height, hash). When the highest one is no
     longer the node's block of its height (or above the node's tip), the run walks down the stored blocks to the
     highest one the node still has, removes the blocks above it and sets every payment confirmed in them back to
     `queued` (block hash and height cleared). Before that the node must prove the fork: it is the tip, or the block right
     above it names it as its parent; otherwise the answers contradict each other and nothing is removed. When none is left, everything scanned is removed and the scan starts
     again 1000 blocks below the lowest removed one.
  2. **Bounded catch-up.** It reads at most 50 new blocks (`getblockhash`, `getblock`), each checked against the hash
     of its parent (a block on another parent ends the run's scan; the next run follows the chain), stores each and
     confirms every queued payment whose txid is in it, and every one refused before (`rejected`, a grant `failed`):
     the chain may go back to a block it had left when the queue refused the transaction
     (`waystone shared chain holds refused payments after all: confirmed`). Blocks more than 1000 below the scanned tip are forgotten. The
     first scan starts at the node's tip, or right after the lowest block the best chain shares with the chain of a
     queued payment's or grant's recorded attempt; the first block it reads must name that block as its parent, else the
     chain changed meanwhile and the run ends as with an error answer.
  3. **Submissions.** Before any grant of the run is signed (section "Welcome grant"). For up to 10 queued
     payments never submitted and up to 10 submitted ones (and as many grants after them). The two take turns and have
     slots of their own, so neither the next try after an unclear answer nor a payment the queue has lost waits behind the
     others. In each, those the queue never answered for come first, then the least recently
     answered (`queue_checked_at`), oldest first among equals; every answer of the queue moves the payment to the back,
     so payments stuck in one answer take turns with newer ones and never hold them back. After a new block the run asks
     for every submitted one, not only for 10, each once: after a 429 the next runs go on with those the queue did not
     answer for since that block. A payment never submitted is
     posted; a submitted one is looked up, and posted again, always the identical stored hex, when the queue does not
     know it (404: a queue that lost its state, or a finished record it dropped after its 1000 newest). `queued` and
     `mined` answers change nothing: only a block of the node confirms. A `rejected`
     answer makes the payment `rejected` with the queue's reason, and a refused submission (400 or 413) with `submission refused: <code> (<reason>)`, but only when step 2 reached the node's
     tip, so a payment in a block not read yet is never rejected. The queue's `rejected` is final (its node refused
     the transaction alone with a consensus reason). A `mined` at a height the scan has read, of a payment still
     queued, is logged as a warning: its block left the best chain, and the queue does not mine a finished txid again
     (a submission of it answers its `mined` record), so such a payment stays `queued` until the operator acts; it is
     looked up again in its turn, and a reorg is no reason to post it again. Each submission records
     `submitted_at`, `submit_count` and, the first time, the highest scanned block (`attempt_height`,
     `attempt_hash`). An unreachable queue leaves the payments queued and is logged; the node stays `ok`.
  4. **UTXOs.** What `scantxoutset` answers for the stored live scripts decides what `waystone_utxo` holds, so the UTXO
     view always follows the node's best chain, also after a reorg. One call asks for at most 10000 scripts, and only
     answers of one tip are taken together: when the tip moves between two calls, the scan begins again, at most 5 times.
     Every output is looked up in its block before it is stored; what one run proved lasts, so a proof that is too long
     for one run goes on in the next full one. Only what changed is written, in batches of 1000: outputs that are gone or
     moved to another block are removed, new ones inserted; a scan without news writes nothing and sends no event.
     Then the node is recorded as `ok` with the height `scantxoutset` answered with these outputs, in the same
     transaction: the chain may have changed since the run started, also to a shorter one, and a coinbase output is
     mature only by the height of its own chain. Without a live address there is nothing to scan, and the height is the
     tip `getblockchaininfo` answers then. When the node scanned at another block than the highest one of step 2, the next
     run starts at once (section "Events of the Waystone jobs"); a scan of the grant reserve at another block signs nothing.
     An answer above 16 MiB is asked again for each half of its scripts, down to one script. A single script whose
     outputs do not fit is left out with a warning and asked alone from then on: its stored outputs stay, its proof
     below is removed (`waystone_scan_uncovered`), so wallet-api marks its balance alone as stale, and the scan of the
     others counts. A run keeps at most 400000 outputs over all calls of one scan (`SCAN_OUTPUTS`), because it holds
     them until it stores them (about 210 MiB at that number, measured without the answer being parsed): after each
     answer that takes it above that, the addresses with the most outputs so far are left out in the same way, until the
     rest fits. So besides them it holds one answer at most. How the scan ended is written in the same transaction to the row
     `waystone.utxos` of `sync_job_state` (no job of its own): `last_success_at` when the scan got through, also when it
     left out addresses for either reason, their own outputs or the 400000 of all (they are told by their missing proof, not by this row),
     and `last_error` when it was missed. A full run that is rolled back although the node answered has read nothing: it
     writes its error there as well, in a transaction of its own after the rollback. wallet-api answers `balanceStale` from it (README.md, "Live regtest path"), so a payment
     confirmed in a run that missed its scan never stands beside an old balance that looks current. The isolated job
     writes the same row. With the outputs of a scan, the run records that the addresses of its scripts were read
     (`waystone_scan_covered`, migration `1799561400000-WaystoneAddressScan`): one proof per registration, written
     once, also by the scan of the addresses registered since the last run. An address registered after a scan chose
     its scripts is in no answer and gets no proof, so wallet-api answers its balance as stale until a later scan has
     read it. The proofs of registrations that are gone are removed with a scan of all live addresses. A write of the
     row that changes whether the last scan is current, and the first proof of an address, tell the open wallets in
     the transaction of the run (`NOTIFY wallet_account_changed, '<account>:chain'`), so they arrive at its commit; so
     does a write of `waystone_node_state` that changes whether the node is usable, which the trigger
     `waystone_node_changed` of the migration `1799561961000-WaystoneRulesVersion` tells every open wallet.
- **Errors.** An unreachable node or an error answer anywhere in the run rolls the transaction back and records the
  node as unavailable; the next run does the same work again (a submission again is the identical hex). Any other error
  fails the run, and the scan of a full run is recorded as missed (step 4); a short run records none, because it had no
  scan of all addresses to do. The next run starts after a short pause, not only with the interval. Two cases say nothing about the node and never record it as unavailable: a scan that is left out and a
  run that is over its time (below).
- **Scans.** The node runs one `scantxoutset` at a time, for all environments together, and answers
  `Scan already in progress` meanwhile. The run then asks again after 1 s, at most 5 times. When the node stays busy, or
  a scan or the proof of its outputs takes longer than its time, only the step that needs it is left out, with a warning: the pending grants stay
  `pending` and are tried again after a short pause, `waystone_utxo` and the height of the node stay as they are, and everything else of the run is kept. A run without its
  UTXOs fails after its commit, so UTXOs that stay old show in the state of the job and in `/health` (`degraded`), and
  the next full run follows after a short pause. Only a full run is a success of the job: the runs an event starts in between
  (`result="partial"` in `wallet_sync_job_runs_total`) change neither its last success nor its last error, so they never
  hide full runs that fail. A run that did nothing because another process holds the advisory lock counts the same
  way: it read no block and no address, so it is no success and clears no earlier failure.
- **Limits.** The calls to the node and the queue run inside the run's locked transaction. One call takes at most 30 s,
  from the read of its login or token file to the last byte of the answer, and all calls of a run together at most 45 s (`WAYSTONE_RUN_LIMIT_MS`),
  however slowly the node or the queue answers. Of the reads of these two files at most two per file and three in all
  are open at once, also when they hang (`boundedReads`), so one that hangs on a file does not stop its calls. With one
  that hangs on each file, both share the one place left: a call that comes while the other file is read there waits for
  the read that hangs and ends at its own time, and a later call reads again. Once 16 calls
  wait for a read that does not end, further calls fail at once, as for a node or queue that cannot be reached. After half of the 45 s the run reads no further block: the blocks it
  read are kept, and the next run starts at once and goes on after them. After three quarters it makes no further call
  to the queue: the payments and grants stay `queued`, and the next run starts after a short pause. After nine tenths a
  scan and its proof end. After all of it the call under way ends and no other
  is made: the run rolls back, gives its connection and its lock back and fails, which the state of the job shows. The
  node answered `getblockchaininfo` at the start of that run, so it is recorded as `ok` with the height it had: a run
  that is too long never closes the routes for everyone. A node that does not answer a call within the 30 s is
  unavailable. An answer of the node is read up to 32 MiB (a full block with its transactions is about 20 MB at worst),
  one of the queue up to 64 KiB; a larger one ends the call as an unreachable node or queue. An answer to a scan is read
  up to 16 MiB: at about 420 bytes for an output, 10000 scripts with one output each are about 4 MB, and the limit takes
  about 40000 outputs. A larger one is asked for again in halves, down to one script; a script whose own outputs are too
  many, or that the limit of all outputs leaves out (step 4), keeps its rows and loses the proof that a scan read it, so its balance alone is answered as stale, while the
  scan of the other scripts counts. For the reserve of the grants see section "Welcome grant", "A reserve with too many
  outputs". An answer takes about five times
  its size while it is read and parsed, so at most about 160 MiB for a block and 80 MiB for a scan, one at a time
  (calculated, not measured). A scan whose call ends at its time goes on in the node, which answers the next ones of all
  environments as busy meanwhile. Bitcoin Core 29.0 on one core took 0.11 s, 0.19 s and 0.63 s for 10000 scripts on a
  chain with 10000, 100000 and 500000 unspent outputs, and 0.09 s for one script on the largest (measured on loopback,
  without the link of Staging and Production), far below the 30 s of a call. `test/sync/waystone/waystone-volume.db-spec.ts` prints how long a run takes with many
  live addresses. The run's own database statements are bounded too
  (`src/sync/waystone/waystone-statements.ts`): each takes at most 4 s and never more than what is left of the 45 s
  (`statement_timeout`, set for the transaction only). One that takes longer rolls the run back and fails it, which the
  state of the job shows. A run that got through writes the state of the node in its own transaction (step 4). After one
  that did not, a transaction of its own writes an unavailable node, or the missed scan and, after a run over its time,
  the node as `ok`; its statements take at most 4 s together (`afterRun`).
  With the 45 s of the run and the interval of 10 s that is 59 s, without the commit of that transaction, and below the 60 s after which wallet-api takes the state of the node for old, so a slow
  node that still answers stays available. The run after a new block is the longer the more payments the queue has.
  The wait of a `Retry-After` is kept in the memory of the sync process: a restarted process, or a second one,
  asks again after its own first 429.
- **Apart from the other jobs.** The start of the service opens no connection to the node or the queue and waits for
  neither. The job has its own loop and a pool of its own with one connection (`wallet-sync-waystone` in
  `pg_stat_activity`), which a run holds while it waits for the node and the queue and which stays open between the runs
  (an idle one is closed after 60 s); the five connections of the service's pool stay with the other jobs. It uses an
  advisory lock and tables that no other job uses. A node that is away ends the run as a success with the node recorded as unavailable. `waystoneModule()` is an
  `independentModule` (`src/sync/sync-app.ts`): a failure while it is built or started is logged and leaves the rest of
  the service running, and a job of it that has no success within its limit makes `/health` `degraded` (200), never
  `unhealthy`.
- **Rows.** Besides the rows of the isolated mode, the sync role reads and writes `waystone_chain_block` and the
  columns `submitted_at`, `submit_count` and `queue_checked_at` of `waystone_payment`, and reads its `block_hash` and
  `height` (migrations `1799250000000-WaystoneSharedMode` and `1799260000000-WaystoneQueueCheck`), and the rows of the
  welcome grant below.
- **Incoming outputs.** Step 2 also records every output to a live address in a block it reads (`waystone_incoming`:
  txid, vout, script, sats, block, height); a reorg removes the ones above the fork with their blocks.

### Welcome grant

The once-only grant of 10000 sats to the stable live address of every account (README.md, "Welcome grant"; feature
`waystoneWelcomeGrant`), paid by the shared job from the operator's test reserve.

- **The reserve.** `WAYSTONE_GRANT_RESERVE_KEY`: a dedicated secp256k1 scalar, 64 lower-case hex digits, delivered to
  the sync process by the device's secret process (as `SYNC_DFX_CREDENTIAL_KEY`). The module reads it only while
  `waystoneWelcomeGrant` is on and the mode is `shared`, and wallet-api never reads it. Its compressed public key gives
  the native P2WPKH address of the regtest chain
  (`bcrt1q...`, script `0014 <hash160>`), with no seed and no derivation (`src/sync/waystone/waystone-grant-reserve.ts`,
  `@noble/curves` and `@scure/btc-signer` only). At start the module logs `waystone welcome grant reserve` with that
  address; the key is kept in a private field and is never logged, answered or stored. Unset or malformed: a warning
  that names only the variable, no signing, grants stay `pending`; the rest of the job runs unchanged.
- **Funding.** The operator funds the reserve address through the producer's private operator path. Only mature outputs
  are spent: a coinbase output once it is mature by the [Waystone standard](https://waystone.info/standard/), any
  other output once it is in a block (`scantxoutset raw(0014...)` answers only those).
- **Signing.** In the run's locked transaction, once the scan has caught up with the node, after the submissions of this
  run (step 3 of the shared mode), so what a refused grant frees is used at once: pending grants of a deleted account fail; then at most 5
  pending grants per run, none while 600 were signed within the hour, and none while 10 signed within the hour wait for their block, are
  signed oldest first, each from reserve outputs no `queued` or `confirmed` grant holds (`waystone_grant_input`), largest
  first, at most 8: exactly 10000 sats to the stable address as output 0, the change to the reserve unless it is below
  546 sats (then it goes to the fee), a fee of 1000 sats. While the reserve has fewer than 10 mature outputs, the change
  is split into the missing ones, each of at least 11000 sats, so that it can pay a grant. A grant without a block for
  an hour stays `queued` but no longer counts among the 10, so a stuck one never stops the others for good; a run that
  leaves a grant pending because of the 10 plans the next one for that moment. So the 10
  bound the newer grants, not all that wait: older ones are still handed out and may be mined beside them. The grant
  becomes `queued` with its txid, its bytes, its inputs and the highest scanned block (`attempt_height`,
  `attempt_hash`). Right before every grant it signs, the run asks the node for its tip again, because a block may have
  come while the outputs were looked up in their blocks or the grant before was written. When the tip is another one, or
  the node does not say it in time, the grants signed by then stay and the rest waits for the next run. The run holds
  what it confirmed meanwhile, so all these looks of a run together take at most 0.25 s (`TIP_CHECK_MS`): once that is
  used up it signs nothing more, and the next run, which follows at once, goes on with the rest. Too little:
  `waystone grant reserve low: grants stay pending`, with the reserve address and the spendable sats; the hourly bound: `waystone grant hourly budget used: grants stay pending`.
- **A reserve with too many outputs.** Anyone can pay to the reserve address. Above 16 MiB, about 40000 outputs, its scan
  does not fit one answer, and one address cannot be asked for in parts. The job then signs from what its own rows tell:
  the change of its 200 newest confirmed grants (`WaystoneGrantStore.ownChange`) that no `queued` or `confirmed` grant
  spends and no `failed` one named, as far as the blocks prove it unspent: the job reads every block from the one that
  created the output up to the scanned tip, and an output any transaction in them spends is never used, whoever made that
  transaction. It logs `waystone grant reserve not read: its outputs are more than one answer takes` with the reserve
  address, the number of outputs it knows to be unspent and the number of grants it is about to sign. Each full run that
  has a grant to sign asks for the reserve once more. A short run does so only while the job does not know yet that the
  outputs do not fit (the first run that meets it, or the first after a restart). As soon as they fit, the scan counts
  again.
  - The proof has bounds. While the reserve does not fit, the job keeps in memory what the blocks it scans spend; once it
    fits again, this is dropped. Blocks it does not know, as after a restart, are read behind a run: once it
    is committed and over, outside its transaction and without the advisory lock. So no confirmation of a payment or a
    grant waits for them, and no event does either: an event that comes meanwhile starts the next run as always, 0.5 s
    after the last one or at once when that has passed, and this run first ends the call to the node that is under way,
    at once whatever that call waits for, the read of its login file included.
    What was read until then is kept, and the next reading goes on below it. One reading takes at most 200 blocks
    (`WALK_BLOCKS`) and then starts the next run, which signs, under all checks of "Signing", or has the next blocks read.
    The stop of the service ends a reading at once as well.
  - The blocks are read from the scanned tip down to the oldest known change, at the latest 1000 blocks deep
    (`KEEP_BLOCKS`), or until they have 200000 spends and blocks together (`MAX_FACTS`): what is kept up to there is not
    pushed out, so no block is read again for it. Change below that end is unknown and not used. At 6 ms a block 200
    blocks take about 1.2 s and 1000 blocks about 6 s after a restart; while events start runs all the time, each pause of
    0.5 s between them still gives about 80 (calculated, not measured). A node that needs longer than that pause for one
    block makes no progress under such steady events, only once they pause. Until the proven change is enough, the grants
    stay `pending`. One block may take 5 s (`READ_BLOCK_MS`). When the node does not answer for it, the run before stays as
    it is, the job logs `waystone grant blocks not read: grants stay pending`, and the next run comes after 0.5 s, then
    after twice the pause up to 5 s. Full runs fail after their commit while that lasts, with
    `the blocks that prove the change of the grants were not read: grants stay pending` and the reason. They fail in the
    same way, with `each next run came before the node gave a block`, once three readings in a row (`STALLED_TRIES`) were
    ended by the next run before one block came. The failure stays until a reading gets through or no grant waits for
    blocks any more, which also sets the pause back to 0.5 s; a run that could not look at the grants (the node away, another process with the lock, the limits of
    "Signing" used up) does not clear it. An answer that contradicts another one drops the blocks the job keeps; a refusal,
    for example of a busy node, does not, so the next reading goes on below them.
  - Before it signs from change, the run asks the node for its tip again. When that is another block than the one the
    proof ends at, it signs nothing, as after a scan at another block, and the next run follows at once with that block.
    The hash alone decides, so no block is read for it. This is the look of "Signing", in the same 0.25 s of the run.
    When the first look has no answer by then, or any look a refusal, the run signs nothing more either, logs
    `waystone grant tip not checked: grants stay pending` with the reason, commits the rest, and the next run comes after
    the pause of a retry. After three such looks in a row full runs fail after their commit with
    `the tip of the node was not checked before the grants were signed: grants stay pending` and the reason, until a look
    is answered or no grant waits any more. An answer that contradicts the run (the same block at another height) ends it like any other
    contradiction: it is rolled back and the node is unavailable.
  - What shows that grants wait for the node: these two failures are the `last_error` of `waystone.shared`, and `/health`
    becomes `degraded`. They undo nothing: the node stays available, and payments, blocks and balances go on.
  - Memory: 200000 kept spends are about 30 MB, on top of the block being read ("Limits" above; calculated, not
    measured). The memory limit of the sync container is set outside this repository and must leave room for it.
  - The limits: outputs the job did not make itself (the funding of the operator, payments of others) are not known while
    the scan does not fit, and neither is the change of older grants. Without enough change that is known and proven
    unspent, for example when it happens before the first grant is confirmed or when the change was spent, the grants
    stay `pending`, and each full run fails after its commit with
    `the grant reserve has more outputs than one answer takes, ...`: that is the `last_error` of `waystone.shared`, and
    `/health` becomes `degraded`. It starts no earlier next run. The node stays available, and payments, blocks and
    balances go on as always.
  - What the operator does then: either set a new key with a funded address, and the grants that wait are signed from it,
    or spend the outputs of the address together into a few that pay back to it. When they still do not fit one answer,
    the step is repeated.
  - Spending outputs of the reserve while the job has its key can cost grants. The job learns of that transaction only
    from its block. A grant it signs before that, or has signed already, from an output that transaction spends is refused
    by the producer. It becomes `failed` like after any other final refusal: it is never signed again, and that account
    gets no grant. That no grant is `queued` when the transaction is made does not prevent this, because the job may sign
    the next one before the block comes.
  - The way without that loss uses the key as it is configured today. First restart the sync process without
    `WAYSTONE_GRANT_RESERVE_KEY` and make sure that the process before it has ended: it logs
    `waystone welcome grant not signed: WAYSTONE_GRANT_RESERVE_KEY is unset, grants stay pending`, signs none, and still
    hands out and confirms the `queued` ones; payments go on. Then wait until no row of `waystone_grant` is `queued`. Only
    then spend the outputs together, wait until the block of that transaction is on the chain of the node, and restart
    with the key: the job signs only after it has scanned up to the tip of the node. Grants registered meanwhile are
    `pending` and are signed then. The same order holds for an address whose key was replaced: its outputs are free once
    no grant signed with the old key is `queued`. A reorg that removes the block of a grant or of the transaction
    afterwards can still lead to a refusal.
  - The switch `waystoneWelcomeGrant` is not the way for this: while it is off, `queued` grants are not handed out either
    and stay `queued`.
- **Event path.** The registration that creates a grant names it in a notification of its transaction, a run that signed
  grants starts the next one, which hands them out, and the block that confirms them starts the one that signs the next
  (section "Events of the Waystone jobs"). That chain ends as soon as a run signs nothing, so the limits of "Signing" bound
  it. The registration never waits for the sync service. No grant is left to the interval: when the scan is behind the
  node, the next run is a full one at once, and when the node is busy, slow or away, the lock is held, or the run fails,
  the next try comes after 0.5 to 5 s.
- **Capacity.** A reserve output pays one grant, and its change pays the next one once the block of the first is read.
  Signed, a grant is handed out by the run after it (500 ms), mined by the next block, and that block starts the run
  that reads it. With the block interval of the network (a parameter of the [Waystone standard](https://waystone.info/standard/))
  that takes at most about 60 s, with the time of the runs themselves. Ten outputs therefore pay 10 grants in 60 s,
  which is the bound of 600 an hour, so the hourly bound and not the number of outputs is the limit. One output is
  enough to start: the first grant splits its change. At most 10 grants of one environment signed within the hour wait
  in the producer's queue or go into one block (older ones that are stuck come on top, see "Signing"), so its payments
  and the other environments keep their place. The 600 an
  hour count per environment: `dev`, `stg` and `prd` together sign at most 1800 an hour. If many accounts
  register at once, the last grant is signed after about (the figures are calculated, for an idle reserve):

  | Accounts | Time until the last grant | Reserve used |
  | -------: | ------------------------- | -----------: |
  |     1000 | 1 h 40 min                |   0.11 coins |
  |    10000 | 16 h 40 min               |    1.1 coins |
  |   100000 | 7 days                    |     11 coins |

  A grant costs the reserve 11000 sats (10000 and the fee) as its base cost; a change below 546 sats goes into the fee
  as well, so a single grant may cost up to 545 sats more. At the bound the base cost is 14400 grants and 1.584 coins a day, so
  50 coins last about 31 days. A waiting grant stays `pending`, and is signed from the change in a
  later block or in a later hour, oldest first, never lost and never paid twice.

- **Handing out.** A grant goes to the producer only in a run after the one that signed it: the job chooses its
  submissions before it signs, and the store hands out only grants signed in an earlier transaction (`signed_at`
  before the start of the run's transaction). So only bytes stored for good ever reach the producer; a run that rolls
  back after a submission leaves the grant `queued` with the identical bytes and its inputs held, the next run submits
  exactly those again, and a grant is never signed twice with other inputs. Then submissions, confirmation by a block,
  reorgs and the queue's answers work as for a payment (step 3), with slots of their own besides the payments; a
  final refusal of the producer makes the grant `failed` (logged, never signed again). Its inputs are free again for a
  grant signed from a scan, which shows whether they are unspent. Without a scan ("A reserve with too many outputs")
  change a failed grant named is left out: the refusal may mean that it is spent.
- **After a rollback or a restart.** A grant mined while the run that submitted it rolled back is still `queued`, so
  the next scan confirms it by its block; the block recorded at its signing starts the scan low enough also when
  no scanned block is left, on whatever chain the node has then.
- **Rows.** The sync role reads `waystone_grant` and updates its status, transaction, block, submissions and times,
  reads and inserts `waystone_grant_input`, and reads, inserts and deletes `waystone_incoming`; it cannot insert a
  grant or change its address or amount, and the database allows no amount but 10000 (migration
  `1799270000000-WaystoneWelcomeGrant`). wallet-api inserts a grant and reads it; it cannot change it. Grants go only to
  stable addresses, which never change within a rules generation, and only those of generation 3 are signed, submitted or
  confirmed; the grants signed within the hour count together for every generation.
- **Isolated worker.** The shared mode may run in a worker process of its own that runs only `waystoneModule()` with
  `startSync`, connected as a database role of its own that is no member of `wallet_sync` or of any other role. That
  role needs only the rights the job's statements use, column by column where Postgres allows it (the infrastructure
  grants them, no migration does): `USAGE` on the schema `public`, and the columns of the job state, the node state,
  the scripts of the live addresses, the faucet requests it fails, the payments and grants it submits and confirms, the
  scanned blocks, the UTXOs (every column, which the scan is compared with; insert and delete, no update), the incoming
  outputs and the reserve inputs of the grants, each
  with its `rules_version` (and `rules_checked_at` of the node state, and to read and write `attempt_hash` of the
  payments and grants): a worker without the rights on these columns fails
  its run and changes nothing. `LISTEN` and the events of its writes need no right of their own;
  nothing of the accounts, of Bitcoin, Spark, the portfolio or the DFX history. The one exception is the job state (with
  the row `waystone.utxos`): its statements need no `UPDATE` of `job`, but the worker's existing role holds `SELECT`,
  `INSERT` and `UPDATE` of its six columns, and the test grants exactly that. The proof that a scan read an address
  and the notifications of the open wallets need no right on a table (migration `1799561400000-WaystoneAddressScan`):
  the job calls the functions `waystone_scan_covered`, `waystone_scan_uncovered` and `waystone_scan_forget`, which run
  with the rights of their owner, and the rest are triggers; the role reads no proof, no registration and no account of
  an address. Only roles named for it may call these functions (migration `1799578260000-WaystoneScanRights`):
  `wallet_sync`, and each worker role that holds `DELETE` on `waystone_chain_block` when the migration runs, so a worker
  set up before it needs no change. A worker role set up or created again after it gets, as the owner of the schema:

  ```sql
  GRANT EXECUTE ON FUNCTION waystone_scan_covered(text[]), waystone_scan_uncovered(text[]), waystone_scan_forget()
    TO <worker role>;
  ```

  Without that right each of its full runs fails and is rolled back (`permission denied for function` in the job state).
  A worker role needs no change for `1799581500000-WaystonePortfolio`: its triggers record the changes of the balances and
  wake the portfolio, and the role may neither read `waystone_balance_change` or `waystone_portfolio_mark` nor call the
  functions `waystone_portfolio_*`.
  `test/sync/waystone/waystone-grant.db-spec.ts`
  runs the job under a role with exactly these rights (`test/sync/support/waystone-worker-grants.ts`) and checks that
  everything else is refused. Only one process of an environment runs the shared mode; its advisory lock keeps two
  from working at the same time in any case.

## EVM networks

[evm-foundation.md](evm-foundation.md) describes the family `evm` as a whole; this section is how to run its sync. It
exists only while the switch `walletFamilies.evm` is on. While it is off there is no EVM job, no client and no request,
no EVM variable is read, nothing is logged, and `/health` and `/metrics` say nothing about it, whatever the variables
hold (`test/evm/evm-off.spec.ts`).

Per switched-on network the service holds one WebSocket to the provider, over which it is told every new block. Each block
starts the job `evm.<network>.head` at once, at most twice a second: it compares the checkpoints with the chain of that
block by the parent hashes, stores the block (`evm_chain_head`, `evm_block`) and the fees (`evm_fee`). After a reorg the
newest checkpoint that is still on the chain is the end of it, and those above it go, whatever a node that is behind says
of their heights. While the nodes do not lead from the block down to the last checkpoint, it is not stored. A node that
answers an older block than the stored one changes nothing; the run fails once the stored head is more than 60 s old.

A connection that breaks opens again by itself after 0.25 s to 2 s, and the job runs at once. The job also runs every
15 s, as the safety net alone. What to watch:

- `wallet_sync_evm_head_subscribed` per network: 1 while the subscription is open. The log says
  `evm head subscription open` and, once per loss, `evm head subscription lost` with the reason, never with the key.
- `wallet_sync_evm_head_event_gaps_total` and the warning `evm head event gap`: the safety net found a block without its
  event, also one that replaced another at the same height. `wallet_sync_evm_address_event_gaps_total` and `evm address event gap`: the same for a new address.
  `wallet_sync_evm_sender_event_gaps_total` and `evm sender event gap`: the nonce of an address showed a transaction
  whose block was read and did not name it as the sender. `wallet_sync_evm_reload_event_gaps_total` and
  `evm reload event gap`: the head job found a waiting request of a user that no notification had told it of, and none
  came within 5 s. All four are defects of the event path.
- `evm block senders not read`: the node did not have a block with its transactions; those below `below` are caught up by
  the nonces of the addresses, and asked for again while they are among the newest 40. Now and then is normal.
- `evm fees not stored`: for almost a second no node answered fees of the new head; the stored ones and their time stay
  until the next head. Now and then is normal.
- `evm block not at the node yet` and `evm told head not stored`: the asked node of the provider was behind the one that
  told of the block, or the nodes did not agree on a reorg yet. Now and then is normal; often means that news come late.
- `evm checkpoints not compared`: a node did not answer a header while older checkpoints were compared by the parents; the
  next run goes on. Now and then is normal. After a gap of any length every older checkpoint is compared like this, in
  many runs, and a restart goes on where they stood (`evm_chain_head.unlinked_height`, null once it is done). While this
  comes with every run, a block a reorg took during the gap can still count as valid, and a payment in it stays open.
- `evm transfer index not read`: balances are right, but rows of the history are missing; the next look at the index, 2 s
  to 2 min later, or the history job asks it until it answers.
- `evm transfer index lacks a payment`: the index answered without a transaction the nonce of an address counts. The
  history of the address is not complete until it is found; while the wallet is open the index is asked again after a
  growing pause of at most 5 min. Shortly after a payment that is normal; for hours it is a gap of the index.
- `evm nonce not searched`: the provider did not answer the nonce at an older block, or lacks that block, so the
  transaction the index lacks could not be searched. If it comes every time, the provider keeps no state of old blocks.

Four more jobs per network keep the account data ([evm-foundation.md](evm-foundation.md), sections 7 and 8):

- `evm.<network>.changes`, after each head and at the latest every 60 s, finds the addresses whose balances moved: those
  of an open wallet each time, all of them every 5 min. Before that it reads each new block once with its transactions
  and makes every stored address that sent one or signed an authorization in it (EIP-7702) due at once, also when its
  balance is the same again. The nonce of an open
  wallet, compared every 5 min, is only the safety net beside it.
- `evm.<network>.addresses`, after each head, for each address `changes` found, and at the latest every 60 s, registers
  new addresses and stores balances, nonce, transfers, receipts and fees of the due ones as one snapshot of one block. It
  never waits for the provider's index.
- `evm.<network>.index` asks that index for what a stored comparison of `addresses` left open, and stores what it finds by
  itself, so a slow index holds up no balance: at the end of an old history, at once when the user opens or reloads the
  wallet, while the index lacks a payment, and while the blocks do not explain the native balance: with the first head
  after 2 s, once the difference is a minute old with the first head after 2 min. On Arbitrum and Optimism, where the
  index names no internal transfer, that is only when the difference is 10 min old. Its requests have a smaller share of
  the budget than the balances.
- `evm.<network>.history`, for each address whose history begins and then every 30 s, reads the old history of each
  address from the provider's index, and once the blocks in between when `addresses` could not read them all, as after a
  stop.

Three jobs per network carry the payments ([evm-foundation.md](evm-foundation.md), sections 7 and 9). They take their
requests before everything else, each from a share of its own:

- `evm.<network>.estimates`, on `NOTIFY evm_prepare` of wallet-api and at the latest every 15 s, estimates the prepared
  payments, which the app waits for: at most 10 at once, each on its own. One that got no answer is tried again after
  1 s, behind those that were not tried yet.
- `evm.<network>.broadcast`, on `NOTIFY evm_outgoing`, after each head, when `follow` finds a payment no node has anymore,
  and when a payment is due, at the latest every 60 s, hands the signed payments to a node. It is never at rest
  while the provider does not answer: a payment stays `queued` and is sent again after 5 s, 10 s and so on, at most
  5 min, without an end, because a signed transaction does not expire. Only a definite refusal of its first start rejects
  one (evm-foundation.md, "What a refusal needs"). A speed-up or a cancellation waits while the version before it is on
  its way to a node: until the answer, at most 20 s.
- `evm.<network>.follow`, after each head, after `addresses` or `index` stored something, after each batch `history`
  stored, after each send (table below), and when a payment is due, at the latest every 60 s, finds out what became of
  the payments. After an attempt without an answer the chain is asked for the payment, so it is `broadcast` when a node
  shows that it waits there. A receipt counts only when it names the asked transaction, its sender, its target and a
  success or a failure, logs that are its own, and a block that is proven to be on the stored chain: the hashes the chain
  itself keeps lead from the stored head down to it. Far below the head, as after a stop, that proof has a share and a cap
  of its own and goes on from minute to minute (evm-foundation.md, "Proof of a block"). A payment ends as replaced only by the transaction that used its nonce, or by the
  block in which the nonce passed without any version of it, proven in the same way and read whole; until then it is being
  checked and stays reserved. That check starts as soon as a head gives the used nonce the confirmed depth, not with the
  timer, also when the nonce passed without a transaction and nothing else of the address moved: with each head the job
  reads the nonce of every address with a payment that is in no block.

**Sending never holds the following.** The two are jobs of their own, with their own wake-ups, requests and budgets, and a
run of either waits for no node before it starts the next payment: it starts what is due, each payment on its own, and
ends. So a node that does not answer one payment holds neither another one nor a new notification. What bounds it:

| What                         | Bound                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| one request                  | 10 s, and at most 5 s before it for the budget of the second; then there is no answer                                     |
| at once per network          | 20 sends and 50 looks, apart from each other                                                                              |
| a payment that is worked on  | left out of every run until its work ends, and taken again when it is due                                                 |
| a payment that finds no room | stays due in its row, and the next end of a send or of a look starts the run that takes it, the longest due first         |
| the budget                   | sends at most 300 requests and so a third of the minute; the following leaves 3 % of it to the sends                      |
| proofs of old blocks         | 240 requests in any minute, below the share of the balances; what is left goes on a minute later                          |
| nonces of the payments       | 10 at once beside the looks; 120 requests at once and 4 more each second, at most 360 in any minute                       |
| a notification, a head       | starts a run at once, which waits only for the statements of the run before, never for a request                          |
| a stop of the service        | starts nothing new, waits for the open requests, at most their bounds above, and closes the database after the last write |

So a block at the confirmed depth is decided by its own receipt, and a new payment goes out, while up to 19 other sends
or 49 other looks get no answer at all. Only when all places are taken does the next one wait, for the first that ends.
`test/sync/evm/evm-broadcast.spec.ts` holds one send open while a block gets its depth and while a new payment is queued.

**Who wakes the follower.** Every write of the sync that can change what it follows, or what the answers of a payment
read, wakes it right after its commit: for each batch, and also when the writer stands still or fails after that. The
timer is only the safety net.

| Write                                                                  | Who is woken                                                                      | Why                                                                       |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `head` stores a head                                                   | `follow` and `broadcast`; also `changes`, `addresses`, `index` and the dEURO jobs | a block or a used nonce can have the confirmed depth now                  |
| `head` takes blocks back, for a new head or in a later comparison      | the same                                                                          | the payments it opened again are due at once, and one can have to be sent |
| `addresses` stores the snapshot of an address                          | `follow`                                                                          | it has the nonce, and the transactions of the blocks with their receipts  |
| `index` stores what a look found                                       | `follow`                                                                          | the same, for what the blocks did not show                                |
| `history` stores a batch of a page                                     | `follow`                                                                          | after a stop a payment can stand in any batch of the gap                  |
| `broadcast` stores the answer to a send, or that there was none        | `follow`                                                                          | a node can have the payment now                                           |
| `follow` stores the nonce of an address, read at the head              | itself                                                                            | the chain can have used the nonce of a payment                            |
| `follow` finds that no node has a sent payment                         | `broadcast`                                                                       | it has to be sent again                                                   |
| `history` ends a scan                                                  | `addresses`, whose snapshot wakes `follow`                                        | the end itself stores no transaction and no nonce                         |
| `changes` marks addresses due or notes their heights                   | `addresses`, whose snapshot wakes `follow`                                        | neither changes a nonce or a transaction                                  |
| registration, failure and history marks of an address, a taken request | nobody                                                                            | nothing a payment reads                                                   |
| `head` stores the fees                                                 | the open apps (`evmHead`)                                                         | the routes read them at the request; a signed version keeps its own       |
| `estimates` completes a prepared payment                               | the app (`chain`)                                                                 | nothing is to be sent before the submit                                   |
| wallet-api queues a submitted version                                  | `broadcast` (`NOTIFY evm_outgoing`)                                               | it has to be sent                                                         |
| `broadcast` or `follow` writes a payment                               | itself, when the next one is due; the apps (`chain`) for a state                  | it knows the time of its next work                                        |

`test/evm/evm-start-check.spec.ts` holds the writer right after the commit of each of the first five and sees the wake-up.

The run that is woken takes the payment up, whatever look was planned for it. No write above asks when that is:

| Write                                               | What makes the payment due                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| a snapshot, a look at the index, a batch of history | its transaction stands at a block it was not made due for yet (`named_height`)                     |
| a snapshot with a used nonce, or the head after it  | the note of the block that used it, at once and when that has the confirmed depth (`nonce_height`) |
| a snapshot with a nonce no transaction explains     | the same: it stores what the chain counts (`chain_nonce`) beside the explained nonce               |
| a nonce read at a head                              | the same, also when nothing else of the address moved                                              |
| a head                                              | its block has the confirmed depth, or the head has the block a node named before (`ahead_height`)  |
| a roll-back                                         | the roll-back itself, for each payment a lost block said something of; it forgets all of that      |
| a send without an answer                            | the note of that; one that was accepted is looked for a minute later, and nothing is known before  |

`test/sync/evm/evm-payments.db-spec.ts` has each of them with the next look a few seconds and nearly a minute away, and
with a look that is on its way.

What to watch of them:

- `wallet_sync_evm_outgoing{status}`: how many payments wait for a node (`queued`) and for their confirmed block
  (`broadcast`). The lag of the job is the age of the oldest queued one.
- `wallet_sync_evm_estimates_total{result}` and `wallet_sync_evm_payments_total{result}`: what came out.
- `evm payment not estimated` and `evm payment not sent`: the provider did not answer. `evm payment refused`: the network
  refused a payment, with the reason. `evm payment sent again`: no node knew a sent one anymore.
  `evm payment not looked for` and `evm receipt of a payment not read`: asked again. A single one is normal; many say that
  the provider is in trouble. `evm nonce of a payment not read`: read again with the next head. `not every transaction of
the block`: a node left some of a block out, and the payment waits for a whole one; if it stays, the provider counts
  the transactions of a block in another way than it lists them. `the proof of an old block goes on with the next attempt`: normal for some minutes after a
  stop. `who used the nonce of a payment is not known`: its whole block names nobody, and a reorg came between that and the
  block below; the next attempt searches anew. What can keep a payment uncertain is listed in evm-foundation.md, section 9.
  The same payment for much longer than some minutes with `the proof of an old block goes on with the next attempt`: the
  budget has no room for the proof, which is possible on Arbitrum.
- `evm token payment without its transfer`: a mined token payment moved nothing and is `reverted`. Look at the contract.
- `evm prepare event gap`, `evm outgoing event gap` and `evm payment event gap`, each with its counter
  (`wallet_sync_evm_prepare_event_gaps_total`, `wallet_sync_evm_outgoing_event_gaps_total`,
  `wallet_sync_evm_payment_event_gaps_total`): the safety net found a prepared or a signed payment without its
  notification, or a look only the timer brought stored the block, the end or the replacement of a payment. All three are
  defects of the event path. A single one of the last can be a look that came between a block and the read of its nonce;
  many say that the nonces or the addresses are not read (`evm nonce of a payment not read`).

No log line names the address or the hash of a payment, only its row (`payment`).

Balances and nonces are read at the hash of the stored head, never at its height. When a reorg replaces that block during
a run, the run ends without a failure, no address is marked as failed, and the next head reads what is still due.

What they change of an address goes to the open apps of its accounts as the live event `chain`, sent by triggers of the
migration `1799541600000-EvmAccounts` in the transaction of the write. Those of `1799557300000-EvmLiveHeads` send it when
a comparison a user asked for has ended, and the kind `evmHead` to every open app for every other head and for other
fees. [evm-foundation.md](evm-foundation.md), section 7,
says what still follows an interval, and why. wallet-api wakes the first two with `NOTIFY evm_address_requested`, for a
new address, for each reload, for the portfolio at most once a minute, and for a stream that opens after 15 min or more.
That of a request wakes `evm.<network>.head` too, which asks the provider for its newest block: only a head read after the
request answers it. Each request is compared at once; only the look at the index is made at most once in ten seconds for
an address, and one that had to wait wakes `evm.<network>.addresses` at the moment it is due. That of a new address
carries the address. When the notification is lost, the next head or the 15 s of `evm.<network>.head` still take up the
request of a user, which is logged as `evm reload event gap`, but a new address waits for the look for new addresses,
once every 60 s; that is logged as `evm address event gap`.

While the feature `dEUROFrankencoin` and the network `Ethereum` are on as well, the job
`evm.Ethereum.deuro-frankencoin` reads the state of the contracts that belongs to no account as soon as
`evm.Ethereum.head` has stored a head, and when an account asks for a reload (README.md, "Reload of the contract state"):
the `LISTEN` connection of the EVM jobs (`src/sync/database-listener.ts`), the same that takes `evm_address_requested`,
takes `NOTIFY deuro_frankencoin_reload_named`, which a trigger of the table sends, and starts a run at once.
A request that the current run cannot have known, because it came after that run looked for the pending ones, starts the
next run with the end of the current one.

The runs share one throttle, so reloads cannot use up the request budget: from the start of one read of the chain to the
start of the next lies at least one second, unless a stored head asks for the read. It is applied right before the read
(`READ_GAP_MS` in `src/sync/evm/deuro-frankencoin.job.ts`, `test/sync/evm/deuro-frankencoin.spec.ts`), and only while the last
read began less than one second ago. A request therefore waits for a run that is in flight, whatever that takes, and
beyond it at most for the rest of the second that began with the last read: never more than one second after that start,
and nothing when the run took longer. The run that waits takes every request of that time along, and a stored head ends
the wait. This is no timer as the path (CONTRIBUTING.md, hard rule, point 3): the notification or the end of the run
starts every read, no clock looks for requests, and the wait only spaces reads that are started already. The app shows the
reload as running meanwhile.

The interval of the job, 60 s, is only the safety net of both events, and a lost one is logged as a warning:

- `evm head event missed`: a run found a newer block and no newer head was stored since the last run that judged this.
  Only a head above the block of that run counts: the same or an older one, stored again, tells of no new block. A run
  that a reload or such a repeated head started may find a block before the head job does, so it leaves the judgement to
  the next run neither asked for. At the latest a timer judges, 60 s after the run that first found a newer block: further
  reloads and repeated heads do not move it, a newer head stored before it ends the wait, and one stored after it does not
  take the warning back.
- `evm reload event missed`, with the number of reloads: a run ended reloads whose notification never arrived, whatever
  started it. `NOTIFY deuro_frankencoin_reload_named` carries the ID of the request and its time in microseconds, and the
  job names, compares and ends the requests by both (`src/deuro-frankencoin/reload-key.ts`). The time alone would not
  do: once an account asks again, its former time is free, and the request of another account may get it. The trigger
  therefore gives each accepted request a random UUID (migration `1799577000000-DeuroFrankencoinReloadId`). wallet-api
  also sends `NOTIFY deuro_frankencoin_reload` with the time alone, for a rollout (below). A notification that arrives while
  the run is in flight is in time. A request that a later one of the same account replaced, also during the run, is
  served with that one, and only the later one is judged. After every connect the listener asks the database for its
  time, on the `LISTEN` connection itself and after its last `LISTEN`: a request made until then is not judged, because
  nobody may have been told of it, and every later one is, also by a run that was in flight during the connect. Until
  the first connect none is judged. A lost connection is logged by the listener itself (`database listener lost`), which
  runs the job once after every connect; a request a run ends before that connect counts as missed.
  The job keeps at most 100,000 names of requests. It reaches that in two cases: the database does not answer, so no run
  can forget the names that are over, or the provider is down and the reloads of that many accounts stay pending. Beyond
  that it forgets the least recently named one, and judges no request that is as old as a forgotten one or older.

Every good run ends the reloads it found at its start (`deuro_frankencoin_reload.done_at`); one that was asked for again
meanwhile waits for the next run, because its last request counts. A failed run, and one whose node answers an older block
than the stored one, leaves them pending for the next run. The next stored head, a further request, a new connection of
the listener or the interval starts it, whichever comes first. A run that cannot read the pending reloads stores the
state all the same and fails only then.

The sync service runs no migrations, so during a rollout it can start before wallet-api has run
`1799577000000-DeuroFrankencoinReloadId`. Until then the time alone names a request, and the job also listens to
`deuro_frankencoin_reload`, the only channel that schema sends on; the statements read the ID from the row as a whole
(`RELOAD_KEY`), so they work with and without the column. No restart is needed: the first notification that carries an ID
ends the use of the other channel. A run that is in flight while the migration commits ends none of the requests it found
by their times, and the run of the next stored head ends them. The job keeps each time it heard there until the request
with exactly that time ends, also when the migration has given it an ID meanwhile. So the change of its name is no
`evm reload event missed`, and an earlier request whose own notification was lost is still reported. The time alone names a request less well, as said above:
before the migration, a run can end the request of an account that asked after it began, at a time another account has
just freed.

The job reads `equity()` of ZCHF, `totalSupply()` and `price()` of FPS (`frankencoin_state`), and for each of the two dEURO savings contracts its
current and next rate, `nextChange()`, `currentTicks()` and `equity()` of dEURO (`deuro_savings_state`). One call of
Multicall3 reads them all at the newest block, whose height and time every row holds, so they belong together; it also
simulates `applyChange()` of both contracts, which tells whether a due change of the rate is refused. The rows are
written in one transaction. A value that is missing or out of its range, and a `price()` that does not follow from the
reserve, fail the run and store nothing; an older block than the stored one changes nothing. A run also fails while the
state that is stored afterwards is more than 60 s old, the age from which wallet-api refuses a quote. A changed reserve,
supply, price, rate or pending change, and a state that is fresh again after that age, reach the open apps as the live
kind `deuroFrankencoin` in the transaction of the write (README.md, "Live events"). After each stored state the job
`price-contracts` derives the price of FPS and WFPS from it ([asset-prices.md](asset-prices.md), "Contract"), and logs a state it
finds without having been started for exactly that one as `contract price event missed`. The start names the state by
the time of its block and by its price, equity and supply, so a block that took the place of another with the same
timestamp counts as another state. While the feature is off
there is no job, no request and no log line of it (`test/evm/evm-start-check.spec.ts`), and the stored rows stay as they
are.

Under the same condition three jobs, `evm.Ethereum.deuro-frankencoin-accounts` for the open wallets, `…-accounts-closed`
for the others and `…-accounts-reload` for the reloads, keep what these contracts hold of each EVM
address (`deuro_frankencoin_account`, `deuro_savings_account`): how much ZCHF the FPS contract, FPS the WFPS contract and
dEURO the current savings contract may take, whether FPS can be redeemed and for how long it is held, and for each savings
contract the saved amount, its ticks, the accrued interest and, only for the current one, the claimable interest and
whether the interest is not compounded. The balances of ZCHF, FPS, WFPS and dEURO are not read again: `evm_balance` has
them.

- The first two run after each stored head, and at once when `NOTIFY evm_address_requested` tells of a new address or of a
  wallet that was opened or reloaded. Each job has a run of its own, so none waits for the reads of another one.
- The open wallets (15 min, as `changes`): each run reads all that are not known at this head. The job keeps in memory
  whose turn it is: the wallets that opened since the last run first, then those whose turn was the longest ago. A run that
  ends early therefore leaves out those that had theirs last, and the next one goes on behind it. An address that could not
  be read had its turn like any other: it holds up none, and comes round again with them, also while the cap ends every
  run. No statement goes through all open wallets: one reads what was requested since the last run, 1,000 accounts at a
  time, from the index `IDX_evm_account_address_requested`, and one asks of the next 160 addresses which ones are still
  open and not known at the head. After a start all open wallets have their turn once.
- The others: those never read, those whose balances `addresses` has stored anew since, and those whose state a reorg took
  back. A statement looks at 1,000 addresses, a run at no more than 10,000 and up to its first full batch of 40, which
  starts the next run; a cursor in memory says where to go on. A closed wallet of which only an allowance or its savings
  changed is read when it opens.
- One call of Multicall3 reads up to 40 addresses, 26 compute units, and a job has up to four of them in flight. All of
  them are read at the stored head, by its hash, so no newest block is asked for. A node that does not have the block is
  asked again after a moment.
- **Cap** (`src/sync/evm/account-reads-cap.ts`): at most 400 requests to the provider in any minute, 10,400 compute units.
  20,200 of the 30,600 that the jobs of the accounts may use in a minute (`docs/evm-foundation.md`, section 7) always stay
  for the balances, however many wallets are open. Every request of the three jobs counts, also the question whether the
  block is still on the chain, and it counts at the moment it is sent, after any wait for the shared budget. 40 of them,
  1,600 addresses a minute, are for the closed wallets alone, so these are read in the end whatever the others ask for.
  The open wallets may take 320, 12,800 addresses a minute, and the reloads 360 together with them; beyond their own 40 the
  closed ones read only while fewer than 200 are taken. Beyond the cap a run ends as one without budget, and the next one
  goes on where it ended. With 4,000 open wallets and five heads a minute no state is older than two heads.
- A write holds the checkpoint of its block, as every write of account data does, so nothing is stored at a block that a
  reorg took back. A trigger of the table takes the same lock and refuses any other write (migration
  `1799573500000-DeuroFrankencoinBounds`), so this also holds for a wallet-sync of before that still runs during a rollout.
  The reorg sets the `height` of the rows above the last valid block to 0, in the transaction that stores
  the new head: each of them is read again, also that of a closed wallet and when the new chain is shorter. It finds them in
  the index `IDX_deuro_frankencoin_account_height`, 10,000 in a statement, and writes 2,000 in one. Their values
  stay until then. An older block than that of a row changes nothing of it.
- `deuro_savings_account` has a row only while there is a position. An address without any has its row in
  `deuro_frankencoin_account` alone, which tells it from one that was not read yet.
- A provider that does not answer fails the run and changes nothing. An address one of whose answers failed or is
  malformed keeps its stored state, the others are stored, and `evm account state not readable` says how many there were.
  The `block_time` of a row tells how old it is.
- The interval, 60 s, is only the safety net. `evm account state event missed`: a run found open wallets to read, but no
  head was stored and no address was told of since the last complete run. That is a defect of the event path.
- A reload (above) also reads the address of the account that asked. The job of the contract state hands the reloads it
  could end over to `…-accounts-reload` and does not wait for it, so its own state and the next head are held up by none
  of these reads. A reload ends once this job has stored the address. The statement that writes `done_at` checks by the
  clock of the database that the stored block is still on the chain and not older than 60 s at that time, and it does so
  only once it holds the rows: neither a slow write nor a reorg since the read ends a reload wrongly. An address whose row holds a later block is not stored, and its reload stays pending like one whose read failed: each
  run of the contract state hands over again what is still pending. An account without an address waits for nothing.

A changed allowance or position, another start of the holding time, and a state that is fresh again after 60 s reach the
open apps of every account with the address as the live kind `deuroFrankencoin`. No route answers this state yet.

| Variable                    | Required                 | Meaning                                                                                                         |
| --------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `SYNC_EVM_ALCHEMY_KEY`      | on `prd`, with `evm` on  | key of the provider, sent in the `Authorization` header; refused in every other environment                     |
| `SYNC_EVM_SIMULATOR_ORIGIN` | elsewhere, with `evm` on | `http://` origin of the EVM simulator, on a private IPv4 address or a host name without a dot; refused on `prd` |

With `evm` on, the service refuses to start on `prd` without the key or with a simulator, and elsewhere with a key. A
missing simulator stops nothing: no EVM job runs, one warning is logged and `/health` is `unhealthy` with the check
`evm` that names the variable. Then each network must answer its chain id: the real one on `prd`, the simulated one
elsewhere. Another one stops the start or, when the provider answers only later, ends the process with exit code 1;
until it answers, no other request of that network goes out and the check `evm.<network>` is `unhealthy`
(`test/evm/evm-start-check.spec.ts`).

All requests share one budget of compute units, 36,000 a minute per network and 3,000 a second for all of them; a use
that has taken its share fails until the window moves on, and an answer 429 stops the network's requests for a minute
([evm-foundation.md](evm-foundation.md), section 7). A run of the account jobs that meets this end is no failure: it
stops, the rest is done in the next one, and `wallet_sync_evm_budget_stops_total` counts it. The events of the
subscriptions cost compute units as well, by their size, and are most of what the service uses at rest; they are in
`wallet_sync_evm_compute_units_total`, but no budget can refuse them. An address that fails alone
keeps its reason in `evm_address.last_error`. The next head reads it again; while it keeps failing, a growing pause of at most
5 min lets heads pass, to protect the budget. A request of its user ends the pause. A token whose contract does not answer
fails nothing: the rest is stored, `evm_address.incomplete_reads` counts the reads that lacked it (or a
payment the index does not have yet), and the address is read again in the same way until it answers, while its wallet is open; a closed one waits for its user. `evm_transaction.fee_known` is false for an old payment on Optimism or Base
whose operator fee the node cannot say anymore.

### EVM simulator

`simulators/evm/` stands in for the provider on `dev`, `stg`, `loc` and in the tests: six chains with chain ids no real
network has, in one process, with no connection to anywhere. It is part of no Production build
([evm-foundation.md](evm-foundation.md), section 5, also for the recipients that choose a flow) and has an image of its
own, published by the workflows of `develop` and `staging` as `dfxswiss/wallet-api:evm-simulator-beta` and
`:evm-simulator-stg`.

| Variable                | Required | Meaning                                                                                 |
| ----------------------- | -------- | --------------------------------------------------------------------------------------- |
| `ENVIRONMENT`           | no       | `prd` stops the start                                                                   |
| `EVM_SIMULATOR_STORAGE` | yes      | file that keeps the chains; the image sets `/data/chains.json`: put a volume at `/data` |
| `EVM_SIMULATOR_PORT`    | no       | port of JSON-RPC (`POST` and WebSocket, `/<network>`) and `GET /health`, default 8545   |

```sh
docker build --target evm-simulator -t evm-simulator .
docker run --rm -p 127.0.0.1:8545:8545 -v evm-simulator:/data evm-simulator
```

The file is written before a new block is told, also for a block the clock made, so after a restart the chains are those
the sync service has heard of. The simulator keeps no list of the requests it got; only the tests switch that on.

## Health and metrics

- `GET /health`, body `{"status":...,"jobs":[...],"checks":[...]}`:

  - `unhealthy` (503) while a job has not succeeded within its limit, for example while Electrum is unreachable, and
    while a check is `unhealthy` (section "EVM networks"). `jobs` has every job but those with `inHealth: false`
    (`src/sync/job-runner.ts`): the price jobs of the assets other than Bitcoin and `price-simulated-marks` (section
    "Prices");
  - `degraded` (200) while a job with `independent: true` in the answer, on which no other part of the service depends
    (section "Waystone regtest node"), has not succeeded within its limit, and while a check is not ok: per blockchain `bitcoin.<blockchain>.index` with `indexHeight`,
    `nodeHeight`, and `lagBlocks`, degraded while the index is more than `SYNC_BITCOIN_MAX_INDEX_LAG_BLOCKS` (2) behind
    its node, while the lag cannot be measured, while its `chain` Electrum connection is down (at once), and before the first
    tip run after a connect; this is the state while electrs catches up after its first index; and
    `bitcoin.<blockchain>.subscriptions` with `subscribed` (addresses subscribed on the current connection), `total`
    (addresses to subscribe, null until they are read from the database), and `advancedAt` (time of the last advance,
    null while no subscriptions are open), degraded while some of these addresses are not subscribed. The subscriptions
    are open from a start until every confirmed address is subscribed, and again from the first group of a reconnect
    that has more than one;
  - `ok` (200) otherwise.

  While the subscriptions are open, the job `.addresses` is judged by `advancedAt` instead of its last success, against
  the same limit (`SYNC_STALE_AFTER_SECONDS`, at least 3 intervals): a start that advances never answers 503, however
  long it takes, and one that does not advance for the limit does, also when its runs succeed. An advance is a further
  subscription or an address read. Subscriptions repeated after a lost connection count only when that connection came
  further than all before it, or when an address was refused or put into quarantine since; so a start that loses its
  connection at the same point again and again becomes unhealthy (`src/sync/bitcoin/subscription-progress.ts`). A
  deployment waits for `ok` to know that every address is subscribed. The answer comes from memory: no query and no
  request to the server.

  The container platform uses it; wallet-api does not call it. The endpoints see the same state in the database:
  `btc_chain_tip.height` against `node_height`, and `synced_at` of the rows; from step 3 they answer with `syncedAt`
  and `complete: false` while the index is behind.

- `GET /metrics`: Prometheus text. `wallet_sync_job_runs_total{job,result}` (`ok`, `error`, or `partial` for a run that
  did only a part of its job's work and is no success of it), `wallet_sync_job_duration_seconds`,
  `wallet_sync_job_last_success_timestamp_seconds`, `wallet_sync_job_lag_seconds`, and for `price-history-assets`
  `wallet_sync_job_left_out_series`, the due series its request budget left out; for Bitcoin
  `wallet_sync_bitcoin_tip_height{blockchain,source}` (`node`, `electrum`), `wallet_sync_bitcoin_index_lag_blocks`,
  `wallet_sync_bitcoin_reorgs_total`, `wallet_sync_bitcoin_watched_addresses`, `wallet_sync_bitcoin_failing_addresses`,
  `wallet_sync_bitcoin_address_syncs_total`, `wallet_sync_bitcoin_derived_addresses_total`; per connection
  (`{blockchain,connection}`, `chain`, `addresses`, or `probe`) `wallet_sync_electrum_connected`,
  `wallet_sync_electrum_connects_total`, `wallet_sync_electrum_disconnects_total`, `wallet_sync_electrum_subscriptions`;
  for the broadcaster
  `wallet_sync_bitcoin_broadcasts_total{blockchain,result}` (`broadcast`, `known`, `rejected`, `retry`, `failed`),
  `wallet_sync_bitcoin_outgoing{blockchain,status}` (`queued`, `broadcast`),
  `wallet_sync_bitcoin_outgoing_changes_total{blockchain,change}`, and `wallet_sync_database_listening`; while `evm` is
  on, each with `{network}`, `wallet_sync_evm_head_height`, `wallet_sync_evm_reorgs_total`,
  `wallet_sync_evm_head_subscribed`, `wallet_sync_evm_head_event_gaps_total`,
  `wallet_sync_evm_address_event_gaps_total`, `wallet_sync_evm_sender_event_gaps_total`,
  `wallet_sync_evm_budget_stops_total`, `wallet_sync_evm_compute_units_total`, `wallet_sync_evm_outgoing`,
  `wallet_sync_evm_estimates_total`, `wallet_sync_evm_payments_total` and the three counters of event gaps of the payments
  (section "EVM networks"). The lag of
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

`npm test` is the light check "Test" of `.github/workflows/wallet-api-ci.yml`. `npm run test:sync` and
`npm run test:spark` need a database: they are heavy and never run in the CI, neither by themselves nor by hand
(CONTRIBUTING.md, "Heavy test runs"). `node scripts/heavy-runs/run.js` and the nightly measuring run start their tests
in parts, without coverage; the 100 % below is judged by the heavy runs `sync coverage` and `spark coverage`, which start
the whole suites.

- `npm test` runs the unit tests of `test/sync/` with the others, without a database.
- `npm run test:sync` runs them together with the database tests (`*.db-spec.ts`, the proof of the grants) and
  requires 100 % coverage of `src/sync/`, `src/database/`, the sync migrations, the endpoint side of sending
  (`src/bitcoin/bitcoin-send.*`, tests in `test/send/`, as the role `wallet_api`), the database read routes
  (`src/bitcoin/chain/`, tests in `test/chain/`), the price routes (`src/prices/`), the central asset registry with
  the feature switches (`src/assets/`, `src/config/wallet-features.ts`, `src/config/wallet-feature.guard.ts`, the
  migration `1798741200000-AssetRegistry`, tests in `test/assets/` and `test/wallet-features.spec.ts`), the receipts
  of chain transactions (`src/receipts/`, `src/bitcoin/receipt/`, tests in `test/receipts/`), the pre-computed
  portfolio (its sync job in `src/sync/portfolio/`, its routes in `src/portfolio/`, the migration
  `1798800000000-PortfolioHistory`, tests in `test/portfolio/`), the DFX history routes (`src/dfx-history/`, the
  migration `1798950000000-DfxHistory`, tests in `test/dfx-history/`; its sync side is under `src/sync/dfx/`, tests in
  `test/sync/dfx/`), the fiat balances (`src/fiat/`, the migration `1799100000000-FiatBalance`, tests in
  `test/fiat/` and `test/sync/dfx/`), the swap through DFX (`src/swap/`, the migrations `1799512000000-DfxSwap` and
  `1799512100000-DfxSwapIndexes`, tests in `test/swap/` and `test/sync/dfx/`), and the EVM networks (`src/evm/`, the
  migrations `1799531400000-EvmChain`, `1799541600000-EvmAccounts`, `1799548800000-EvmReceive`,
  `1799557300000-EvmLiveHeads`, `1799580060000-EvmPayments` and `1799580120000-EvmSend`, tests in `test/evm/` and `test/sync/evm/`; the EVM simulator itself is not counted), and the exchange of ZCHF, FPS and WFPS and the dEURO savings
  (`src/deuro-frankencoin/`, the migrations `1799553700000-DeuroFrankencoinState`,
  `1799555000000-DeuroFrankencoinReload`, `1799561200000-DeuroFrankencoinAccount`,
  `1799562000000-DeuroFrankencoinReloadTime`, `1799573500000-DeuroFrankencoinBounds` and
  `1799577000000-DeuroFrankencoinReloadId`, tests in `test/deuro-frankencoin/` and `test/sync/evm/`). It also runs
  the passkey database tests (`test/passkey/`), which are not counted
  in its coverage. It needs a Postgres server of its own: the tests wipe the database of `SYNC_TEST_DATABASE_URL` and
  drop and recreate the roles `wallet_api` and `wallet_sync` (roles belong to the server). Its user must be a
  superuser:

```sh
docker run -d --name wallet-sync-test -e POSTGRES_USER=wallet -e POSTGRES_PASSWORD=wallet \
  -e POSTGRES_DB=wallet_sync_test -p 127.0.0.1:55432:5432 postgres:16
SYNC_TEST_DATABASE_URL=postgres://wallet:wallet@127.0.0.1:55432/wallet_sync_test npm run test:sync
```

The register test of the Lightning address (`test/sync/spark/lightning-address-register.db-spec.ts`,
[lightning-address.md](lightning-address.md), sections 3 and 7) also needs Breez's LNURL server at the sync service's pin with a
Postgres of its own, on regtest (`npm run lnurl:up`: docker-compose.yml, profile `lnurl`, built from the tag by
`docker/lnurl/Dockerfile`), and reaches it as the sync service does, as `http://dfx.swiss` through a host entry: the
server listens on port 80 of 127.0.0.1, the variable `SPARK_LNURL_TEST_ADDRESS=127.0.0.1` names that address, and
`127.0.0.1 dfx.swiss` must be an entry of the hosts file of the machine or container that runs the tests
(`scripts/heavy-runs/run.js` adds it). The test checks both first. With scripted device answers it registers the derived name
of a wallet, and shows `sign-refused`, `sign-timeout`, `name-taken` for a second identity with a forced colliding name
(the server's 409), and `rate-limited` (its 429, `--max-registrations-per-day 1`). `npm run lnurl:down` removes the
server.

The Bitcoin tests of `test:sync` run against an Electrum mock (`test/sync/support/electrum-mock.ts`, a TCP server) and
the real database, as the role `wallet_sync`: tip, node height and lag (`degraded`), the network check, fees,
subscriptions, history, unspent outputs, spends, dropped transactions, the gap limit, reorgs, and reconnects. The mock
answers each connection in order; with `serial` it serves all connections in one queue, as electrs 0.12 does.

`test/sync/bitcoin/subscription-start.spec.ts` (in `npm test`, no database) runs a whole start against the mock: groups,
stages, a group that times out, an address requested meanwhile, and `/health` while it advances and while it is stuck.

- `npm run test:sync:regtest` is the integration test against the regtest chain (`npm run regtest:up` first, the same
  `SYNC_TEST_DATABASE_URL`): the tip and the node height through electrs, `/health` ok, fees, payments in the mempool
  and in blocks, a spend sent with `blockchain.transaction.broadcast`, the gap limit, a reorg with `invalidateblock`,
  and an electrs restart. `bitcoin-send.regtest-spec.ts` sends through the database end to end (step 6): prepare as
  the role `wallet_api` from the synced outputs, the device's signature, submit, the broadcaster over electrs,
  the confirmation, a reorg that takes it out of its block and back, a double spend (422 `BroadcastRejected`),
  a payment queued while electrs is down, and one queued while the sync service is stopped.
  `npm run regtest:down` removes the chain.
- `waystone-shared.regtest-spec.ts` (same command; skipped unless `WAYSTONE_BITCOIND` and `WAYSTONE_WALLET_BUNDLE`
  are set, its header says how to make them) runs the shared Waystone mode against a real patched node it starts
  itself, with a sync login limited by `rpcwhitelist`, and plays the operator and the block producer outside
  wallet-api: one coinbase funds a `WaystoneTripleWallet` of `@dfx.swiss/wallet`, whose spend the node's mempool refuses
  (`bad-txns-nonstandard-inputs`, recorded), goes to a stand-in of the submission queue, is mined with
  `generateblock` by the producer and confirmed by its block; then a reorg with `invalidateblock` (queued again,
  identical hex submitted again, confirmed in the new block), a bounded catch-up over 120 blocks, and the refusal of a
  node without `-waystoneexperimental`. With `WAYSTONE_SITE` (the `bin/site.mjs` of the producer of
  `harness/site` in waystoneinfo/waystone.info, with `@noble/hashes` and `@noble/curves` next to it) it also
  runs the real producer with its own limited login and its private queue at one block per second: funding with
  `site.mjs fund`, the wallet's spend submitted, mined and confirmed by its block, a spend with a forged signature
  refused by wallet-api and, stored past that check, rejected for good with the node's reason, and the warning after a
  reorg that takes a mined payment's block away.
  The welcome grant (README.md, "Welcome grant") runs in both parts with two `WaystoneTripleWallet`s
  (README.md, "The key") over wallet-api's HTTP routes and the real passkey confirmation: the operator reserve funded once (with the real producer a fresh key of the run, funded by
  `site.mjs fund`), 10000 sats exactly once per wallet, also when it registers twice, 3000 from A to B and 2000 back
  with the fee of one input each (1670 sats), balances 5330 + 2000 and 3000 + 6330, each transaction read from
  its block,
  and replays of a registration, of a submit with its confirmation (409) and of a transaction to the producer's queue
  that change nothing. It prints only public test values: heights, txids, fees and balances.
- The heavy run `waystone acceptance` (`node scripts/heavy-runs/run.js 'waystone acceptance'`) runs the shared Waystone
  file with `WAYSTONE_REGTEST_REQUIRED=1`: a missing input fails the
  suite instead of skipping it, and `scripts/waystone-acceptance-check.mjs` fails the run unless nothing was pending,
  skipped or failed and both scenario tests passed. The patched node (built without optimisation) and the producer site
  come from the commit of waystoneinfo/waystone.info that `test/waystone/standard/pin.json` pins, the wallet bundle from
  the commit of DFXswiss/packages pinned in `scripts/heavy-runs/waystone-inputs.sh`; no secret, no token beyond read access, no live network.

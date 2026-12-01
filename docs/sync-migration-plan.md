# Sync migration: inventory and plan

This document belongs to [architecture-rule.md](architecture-rule.md). Part 1 lists every place that breaks the rule
today, with file and line. Part 2 is the migration in steps, one pull request each.

Line numbers refer to these revisions:

- DFXswiss/wallet-api `staging` at `dae21c04` (includes #27 and #28; `develop` does not have them yet);
- DFXswiss/packages `develop` at `3365b052` (#278 open; #275, Spark, was merged later the same day, see C7);
- DFXswiss/app `staging` at `aea8dbe2` (the wallet is not on `develop` yet; #1723 brings it there).

The checks of the rule report the same list on every run, see "How the rule is enforced" in architecture-rule.md.

## Part 1: inventory

### 1.1 How wallet-api goes out today

Every outbound request of wallet-api leaves through two services of `src/outbound/`. Everything in 1.2 reaches one of
them.

| Place                                                                                   | Lines          | What                                                                                         |
| --------------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `src/outbound/fetch-http-transport.ts`                                                  | 2, 3, 16, 72   | `HttpTransport`: global `fetch` and `node:https` `request`                                   |
| `src/outbound/system-host-resolver.ts`                                                  | 2, 8           | DNS lookup (`node:dns/promises`) for the SSRF checks                                         |
| `src/outbound/safe-fetch.service.ts`                                                    | 46-82, 53      | `SafeFetchService.fetch`: HTTPS GET with redirect and address checks, used for prices, LNURL |
| `src/outbound/outbound.module.ts`                                                       | 8-19           | Global module that provides both to every module                                             |
| `src/proxy/proxy.service.ts`                                                            | 5, 47, 183-200 | `ProxyService.forward` and `evmRpc`: Esplora and EVM JSON-RPC over `HttpTransport`           |
| `src/bitcoin/bitcoin-request.ts`                                                        | 32-57          | `esploraText`, `esploraJson`, `esploraTipHash`: Esplora reads of the wallet routes           |
| `src/app.module.ts`                                                                     | 19, 50         | `OutboundModule` imported into the API process                                               |
| `src/proxy/proxy.module.ts`, `src/prices/prices.module.ts`, `src/lnurl/lnurl.module.ts` | 3/8, 2/9, 3/8  | `OutboundModule` imported by feature modules                                                 |

### 1.2 Endpoints that break rule 2

| #   | Endpoint                                               | Controller                                             | Outbound call (service, lines)                                                                                              | Goes to                  |
| --- | ------------------------------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| E1  | `GET /v1/wallet/esplora/:blockchain/*`                 | `src/proxy/proxy.controller.ts:12`                     | `proxy.service.ts:101-116` → `esploraGet` 72-92 → `forward` 85, 183-200                                                     | Esplora (forwarding)     |
| E2  | same, `:blockchain` = `BitcoinRegtest`                 | `src/proxy/proxy.controller.ts:12`                     | `proxy.service.ts:57-66` (`resolveEsploraRegtestUpstream`, `src/proxy/esplora-regtest.ts`) → `forward`                      | regtest Esplora          |
| E3  | `POST /v1/wallet/esplora/:blockchain/tx`               | `src/proxy/proxy.controller.ts:21`                     | `proxy.service.ts:118-135`, `forward` 128                                                                                   | Esplora (broadcast)      |
| E4  | `POST /v1/wallet/evm/:chainId/rpc`                     | `src/proxy/proxy.controller.ts:37`                     | `proxy.service.ts:137-173`, `transport.request` 157                                                                         | EVM JSON-RPC             |
| E5  | `POST /v1/wallet/bitcoin/:blockchain/account`          | `src/bitcoin/bitcoin.controller.ts:34`                 | `bitcoin.service.ts:116-134`: tip 123, address stats 125, UTXOs 129, transactions 130                                       | Esplora                  |
| E6  | `GET /v1/wallet/bitcoin/:blockchain/fees`              | `src/bitcoin/bitcoin.controller.ts:42`                 | `bitcoin.service.ts:136-140` → `feeRates` 469-479, `fee-estimates` 470                                                      | Esplora                  |
| E7  | `POST /v1/wallet/bitcoin/:blockchain/prepare`          | `src/bitcoin/bitcoin.controller.ts:49`                 | `bitcoin.service.ts:142-262`: fees 160 (497), UTXOs 165-173, previous transactions 393 (`readPreviousTransactions` 378-419) | Esplora                  |
| E8  | `POST /v1/wallet/bitcoin/:blockchain/submit` (sending) | `src/bitcoin/bitcoin.controller.ts:63`                 | `bitcoin.service.ts:264-310` → `broadcast` 307, 438-454 → `proxy.esploraPostTransaction` 439                                | Esplora (broadcast)      |
| E9  | `POST /v1/wallet/bitcoin/:blockchain/balance-history`  | `src/bitcoin/bitcoin-balance-history.controller.ts:23` | `bitcoin-balance-history.service.ts:37-63`: price series 51, tip 81 and 87, address stats 97, chain history pages 136       | Esplora, price source    |
| E10 | `GET /v1/wallet/prices`                                | `src/prices/prices.controller.ts:10`                   | `prices.service.ts:17-31`, `safeFetch.fetchJson` 25                                                                         | price source (CoinGecko) |
| E11 | `GET /v1/wallet/prices/btc/history`                    | `src/prices/price-history.controller.ts:22`            | `price-history.service.ts:65-86` → `load` 103-117, `safeFetch.fetchJson` 106                                                | price source (CoinGecko) |
| E12 | `GET /v1/wallet/lnurl`                                 | `src/lnurl/lnurl.controller.ts:10`                     | `lnurl.service.ts:17-23`, `safeFetch.fetchJson` 22 (any HTTPS URL of the caller)                                            | any LNURL server         |
| E13 | `GET /v1/wallet/lightning-address/:address`            | `src/lnurl/lnurl.controller.ts:15`                     | `lnurl.service.ts:25-39`, `safeFetch.fetchJson` 36 (`https://<domain>/.well-known/lnurlp/<name>`)                           | any Lightning domain     |
| E14 | `GET /v1/wallet/ens/address`                           | `src/ens/ens.controller.ts:10`                         | `ens.service.ts:43-56` → `rpc` 102-109 → `proxy.ethereumEthCall` (`proxy.service.ts:179-181`) → `evmRpc`                    | Ethereum JSON-RPC        |
| E15 | `GET /v1/wallet/ens/name`                              | `src/ens/ens.controller.ts:15`                         | `ens.service.ts:58-82` (reverse, then forward check 77) → `rpc` 102-109 → `evmRpc`                                          | Ethereum JSON-RPC        |

The endpoint test reproduces each row: E1 to E15 are the 15 entries of `KNOWN_ENDPOINT_VIOLATIONS` in
`test/architecture/known-violations.ts`, each with the step that removes it.

Endpoints that already follow rule 2 (green in the same test): `GET health`, `GET config`, `GET chains`,
`GET lists/:id`, the passkey ceremonies (`register/*`, `authenticate/*`, `revoke/*`, `GET credentials`),
`PUT/GET addresses` (Spark addresses are only checked and stored, `src/addresses/spark-address.ts`), and
`POST diagnostics`. `GET chains` and `GET lists/:id` read JSON files that ship in the image
(`src/wallet/data/`); they reach no other program. Moving them into the database is optional and not part of this
plan.

### 1.3 Client places that break rule 1

| #   | Place                                                  | Lines            | What                                                                                                                                                                                       |
| --- | ------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | packages `packages/wallet/src/providers/esplora.ts`    | 67-153 (83, 150) | `EsploraClient`: calls any Esplora base URL with the global `fetch`; exported (`src/index.ts:119`)                                                                                         |
| C2  | packages `packages/wallet/src/providers/dfx-data.ts`   | 1, 22-53         | `DfxData`: wallet data through `WalletDataApi` and `ChainApi` of the DFX API, not wallet-api                                                                                               |
| C3  | packages `packages/wallet/src/providers/price.ts`      | 1, 19-36         | `PricePolicy`: prices through `WalletDataApi` of the DFX API                                                                                                                               |
| C4  | packages `packages/wallet/src/providers/blocklist.ts`  | 1, 37            | `Blocklists.refresh`: lists through `WalletDataApi` of the DFX API                                                                                                                         |
| C5  | packages `packages/wallet/src/session/passkey-auth.ts` | 1, 53            | `PasskeyAuth`: the former backend passkey routes of the DFX API through `DfxApiClient` (deprecated there)                                                                                  |
| C6  | packages `packages/core/src/client/WalletDataApi.ts`   | whole file       | `WalletDataApi` and `EsploraApi` (DFX API `walletData/*`, incl. an Esplora forward); deprecated, used by C2 to C4                                                                          |
| C7  | Spark through the Breez SDK on the device              | packages#275     | The SDK talks to the Spark operators and Breez directly. Breaks rule 1, no exception (D1); Spark is off by configuration, known violation C7 until the Spark task makes it rule-conforming |

C1 to C5 and C7 are listed in the known-violations list of `packages/wallet/src/__tests__/wallet-api-only.test.ts` in
DFXswiss/packages; step 10 removes C1 to C5, the Spark task (D1) removes C7. C2 to C4 stay violations under the DFX
login exception of the rule: wallet data never comes through the DFX API.

The app's wallet (`src/components/home/wallet/passkey-*`, `wallet-client.ts`, `connect-passkey.tsx`) makes no direct
call to another service today: it uses `WalletApi` (`wallet-client.ts:49-52`) and `useWalletApi`
(`passkey-desk.tsx:188`, `passkey-tx-detail.tsx:34`, `src/hooks/tx-helper.hook.ts:56`), both below `<api>/v1/wallet/`.
It reaches the violations of 1.2 through these calls: account (`passkey-desk.tsx:342`, `passkey-tx-detail.tsx:62`),
fees (`passkey-desk.tsx:688`, `tx-helper.hook.ts:170`), balance and price history (`passkey-chart.ts:84`, 88), and
prepare and submit through `BitcoinSend` (`wallet-client.ts:84`, `passkey-payment.ts`). Not violations: the explorer
links the user opens (`passkey-bitcoin.ts:141-145`, mempool.space), and the DFX login for buy and sell
(`passkey-dfx-account.ts`), the one named exception of the rule (owner decision of 2026-12-01).

### 1.4 Per violation: data, table, freshness, and the way out

The tables are introduced in Part 2. "Fresh" is the age at which an endpoint still answers with the data as current;
older data is answered with its `syncedAt` and marked stale, or refused where money depends on it (prepare).

| #        | Data the sync service brings into the database                                                    | Table                                                                           | Fresh                                                                                                                                                  | Endpoint after the migration                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1, E2   | Chain tip (height, hash) and fee estimates per blockchain, `BitcoinRegtest` included              | `btc_chain_tip`, `btc_fee_estimate`                                             | tip ≤ 30 s behind the source; fees ≤ 2 min                                                                                                             | The three allowed paths (`blocks/tip/height`, `blocks/tip/hash`, `fee-estimates`) are answered from these rows in Esplora's format; every other path stays refused                                                                                                    |
| E3       | nothing (raw broadcast relay without a session)                                                   | -                                                                               | -                                                                                                                                                      | Removed. Neither the app nor `@dfx.swiss/wallet` uses it; sending goes through E8                                                                                                                                                                                     |
| E4       | nothing generic; EVM is switched off in every environment                                         | -                                                                               | -                                                                                                                                                      | Removed. When EVM is switched on, it gets named endpoints over tables like Bitcoin's (decision D2)                                                                                                                                                                    |
| E5       | For every watched address: stats, UTXOs, transactions with block height and time, raw transaction | `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo` | addresses in use (requested in the last 15 min): every new block and every 15 s for the mempool; others: every new block; a new address within seconds | Reads the rows; unknown addresses are added to `btc_watched_address` (a database write) and answered as `syncing`; the answer carries `syncedAt` and `complete`                                                                                                       |
| E6       | Fee estimates                                                                                     | `btc_fee_estimate`                                                              | ≤ 2 min; older is answered with `syncedAt`; the non-production fallback rates stay                                                                     | Reads the row                                                                                                                                                                                                                                                         |
| E7       | UTXOs, raw previous transactions (for `nonWitnessUtxo`), fee estimates                            | `btc_utxo`, `btc_transaction`, `btc_fee_estimate`                               | the spending addresses synced at the current tip and ≤ 60 s ago; fees ≤ 2 min; else 409 `AccountSyncPending` or 503 `FeeEstimatesStale`                | Selects from `btc_utxo` minus the outputs reserved by live prepares and by queued or broadcast transactions; builds and stores the PSBT as today                                                                                                                      |
| E8       | outgoing: the signed transaction; incoming: its status                                            | `btc_outgoing_transaction`                                                      | first broadcast attempt ≤ 1 s after the row is written (`NOTIFY`), retries with backoff                                                                | Checks the signed transaction as today, writes it to `btc_outgoing_transaction` and marks the prepare submitted in one database transaction; waits up to 5 s on the database for the sync service's result: 200 `broadcast`, 422 `BroadcastRejected`, or 202 `queued` |
| E9       | Address history (E5) and BTC price series                                                         | `btc_address_transaction`, `btc_transaction`, `price_point`                     | as E5 and E11                                                                                                                                          | Computes the series in one read-only database transaction (one consistent snapshot, no tip re-reads); `complete` is false while an address is still syncing                                                                                                           |
| E10      | Current BTC price in CHF, EUR, USD                                                                | `price_quote`                                                                   | ≤ 60 s (today's cache lifetime)                                                                                                                        | Reads the rows                                                                                                                                                                                                                                                        |
| E11      | BTC price series per currency, at the resolutions of the five periods                             | `price_point`                                                                   | `1d` ≤ 5 min, `1w` ≤ 15 min, `1m`/`1y`/`all` ≤ 1 h (today's cache lifetimes)                                                                           | Reads and downsamples the rows; `Cache-Control` from the age of the rows                                                                                                                                                                                              |
| E12, E13 | The LNURL-pay answer of a URL or Lightning address                                                | `external_lookup` (kind `lnurl`, `lightning-address`)                           | resolved ≤ 2 s after the first request; reused for 60 s                                                                                                | Reads the row; on a miss writes a lookup request and waits up to 3 s on the database (`LISTEN`); then 200 with the answer, or 202 `pending`. The SSRF checks move to the sync service                                                                                 |
| E14, E15 | ENS forward and reverse resolution (with the forward check of the reverse name)                   | `external_lookup` (kind `ens-address`, `ens-name`)                              | resolved ≤ 2 s after the first request; reused for 10 min                                                                                              | As E12                                                                                                                                                                                                                                                                |
| C1 to C6 | -                                                                                                 | -                                                                               | -                                                                                                                                                      | Removed from the client; every caller uses `WalletApi` (prices `wallet/prices`, lists `wallet/lists/:id`, chains `wallet/chains`, chain data `wallet/bitcoin/*`)                                                                                                      |
| C7       | depends on decision D1                                                                            | -                                                                               | -                                                                                                                                                      | Spark stays switched off until D1 is decided                                                                                                                                                                                                                          |

### 1.5 How sending works through the database

1. **Prepare** (E7). The device sends its addresses, the destination, the amount, and the fee choice. wallet-api
   reads the UTXOs of these addresses from `btc_utxo`, leaves out every output that a live prepare or a queued or
   broadcast transaction already spends, reads the previous transactions from `btc_transaction`, and the fee rate
   from `btc_fee_estimate`. It builds the PSBT (with `nonWitnessUtxo`, as #28 introduced) and stores the prepared
   payment (`bitcoin_prepared_payment`, as today). If an address has not been synced at the current tip within the
   last 60 s, it answers 409 `AccountSyncPending` with `Retry-After` and adds the address to the sync queue.
2. **Sign.** The device checks and signs the PSBT, unchanged.
3. **Submit** (E8). wallet-api checks the signed transaction against the prepared payment, unchanged. In one database
   transaction it inserts the raw transaction into `btc_outgoing_transaction` (status `queued`, unique `txid`), marks
   the prepared payment submitted, and sends `NOTIFY btc_outgoing`. A repeated submit finds the row and answers its
   status (idempotent, as today).
4. **Broadcast** (sync service). The broadcaster takes `queued` rows (`FOR UPDATE SKIP LOCKED`), sends them to the
   provider, and writes the result: `broadcast` (the provider answered the txid, or "already known"), `rejected` with
   the provider's reason (4xx), or keeps `queued` with `attempts` and `next_attempt_at` (timeouts, 5xx; backoff from 5
   s to 5 min; `failed` after 24 h).
5. **Answer.** The submit request waits up to 5 s on the database for that result and answers 200 `broadcast`, 422
   `BroadcastRejected`, or 202 `queued`. The client then follows the status through the account route.
6. **Confirmation.** The chain sync sees the transaction in the mempool and in a block, updates `btc_utxo` and
   `btc_address_transaction`, and sets `confirmed_at` in `btc_outgoing_transaction`. Until the chain sync has seen it,
   the account route shows a queued or broadcast transaction from `btc_outgoing_transaction` as pending, so the
   balance never shows money as available that is already being spent.

## Part 2: migration plan

### 2.1 The sync service

- **Process.** `wallet-sync`, a process of its own, built from this repository: source in `src/sync/`, entry
  `src/sync/main.ts` (a Nest application context without an HTTP server), the same image as wallet-api with another
  start command, its own container. It runs several jobs: chain tip and fees, address sync, broadcaster, prices,
  lookups. Jobs take their work from the database (`FOR UPDATE SKIP LOCKED`), so more than one instance can run.
- **Network.** Only the sync container may reach the outside. The wallet-api container gets a network with no route
  out except to its database (infrastructure, DFXServer/server).
- **Database.** The same Postgres database. Two roles: `wallet_api` and `wallet_sync`. `wallet_sync` writes the synced
  rows and the status columns; `wallet_api` writes requests (watched addresses, lookups, outgoing transactions) and
  reads everything. The grants make a write of the wrong side fail.
- **Wake-up.** Endpoints send `NOTIFY` on new requests; jobs also poll, so a lost notification only delays.
- **Chain source.** A `ChainSource` interface with an implementation for the JSON-RPC of Bitcoin Core (blocks,
  mempool, fees, previous transactions, broadcast); the sync service matches the watched addresses itself (2.2).
  Nothing in wallet-api or in the clients depends on which node answers it.
- **Price source.** `PriceSource` behind `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` (CoinGecko today). Price
  requests name only the asset, the fiat currency, and the period; they carry no customer data. On `prd` the price
  source is reached by the sync service only, never by wallet-api.
- **Configuration.** The chain source of the sync service is the RPC of a Bitcoin Core node per blockchain (URL and
  `rpcauth` credentials of the sync service's own RPC user, set in the infrastructure repository); on `prd` only DFX's
  own node (2.2). `ESPLORA_BASE_URLS` and `ESPLORA_REGTEST_URL` are dropped with the forwarding routes; `EVM_RPC_URLS`,
  `WALLET_PRICE_URL`, `WALLET_PRICE_HOSTS`, and `WALLET_PRICE_HISTORY_URL` move to the sync service. wallet-api gets the
  list of its blockchains per environment in `src/config/environments/<env>.ts`, like the wallet families, and stops
  reading these variables.
- **Health.** `sync_job_state` holds per job the last run, the last success, the last error, and the lag. wallet-api
  answers `syncedAt` from the data rows; the health route may report a stalled job from `sync_job_state` (a database
  read).

### 2.2 Chain source: DFX's own Bitcoin node

Owner decision of 2026-12-01 (recorded in the infrastructure pull request of the passkey wallet stacks): on `prd`, the
sync service takes all Bitcoin chain data from **DFX's own Bitcoin infrastructure**, not from an external provider such
as mempool.space; otherwise every customer address would go to a third party.

**Which node is valid (checked 2026-12-01, read only).** DFX's valid mainnet node is a Bitcoin Core 32.1 full node on a
dedicated node host, in a VM of its own: `txindex=1`, not pruned, RPC only on loopback, reached from the host that may
hold customer data through a restricted SSH port forward; the DFX API uses it the same way. The VM runs only
`bitcoind`: no electrs, no Esplora, no mempool. Other DFX services use the same node. The host has about 770 GiB of
free disk. An older node with an electrs indexer on another host, described in older migration documents, is not valid
any more and is being taken down; its index is not used, not even as a seed. Host names and addresses are in the
infrastructure repository only.

**Rule for customer data.** The addresses the sync service watches are wallet addresses of DFX customers, so they are
customer data. DFX's infrastructure rule allows customer data only on the customer-data host; the node host is not
that host, and the exception mechanism of the isolation policy does not apply to customer data. Whatever the node host
receives or stores therefore decides between the two ways below.

**(a) electrs or Esplora next to the node, with its own index.**

- Gives the full Esplora HTTP API (address history, UTXOs, mempool per address) for any address at any time; the sync
  service would query it per address, as in today's code.
- Does not fit the node host: a mainnet electrs index with address search needs, by DFX's own operating notes, a
  disk of several TB (at least 2.5 TB free was required for the previous one) against about 770 GiB free, and more
  than 10 GiB of memory (the previous instance ran into a 10 GiB limit repeatedly) on a host whose memory is largely
  taken by its node VMs. The index would have to be built from scratch (about four days; the old index is not
  trusted).
- New software from outside DFX next to a node that other DFX services rely on.
- Every address query reaches the node host: customer addresses on a host that may not receive them.

**(b) The JSON-RPC of Bitcoin Core directly.**

- No new software, no extra index, no extra disk or memory on the node host. `txindex=1` already serves every previous
  transaction (`nonWitnessUtxo` of the PSBT) by `getrawtransaction`.
- Variant b1, a watch-only descriptor wallet in the node with the customer addresses (`importdescriptors` with
  `addr(...)` descriptors, then `listunspent`, `listtransactions`, `gettransaction`): Bitcoin Core does the matching,
  but the node host then **stores** the customer addresses permanently. That needs a decision of the owner under the
  customer-data rule. It also gives the sync service wallet RPC rights on a node that other DFX services use, and
  `rpcwhitelist` cannot limit wallet methods to one wallet.
- Variant b2, block scanning in the sync service: the sync service reads only chain data from the node and matches
  the watched addresses itself, on the customer-data host. The node never sees which addresses are watched.

**Recommendation: (b), variant b2.** It is the only way that keeps customer addresses off the node host, it needs
nothing new on that host but one RPC user, and it fits the existing disk and memory. It costs indexing logic in the
sync service, which is small for this wallet: a passkey wallet cannot have history before its passkey existed, so a
new address is scanned from the creation block of its wallet account onwards (at most the blocks since the wallet's
launch), never from genesis.

How b2 works:

- **RPC user.** A dedicated `rpcauth` user for the sync service with an `rpcwhitelist` of read and broadcast methods
  only: `getblockchaininfo`, `getbestblockhash`, `getblockhash`, `getblockheader`, `getblock`, `getrawmempool`,
  `getmempoolentry`, `getmempoolinfo`, `getrawtransaction`, `estimatesmartfee`, `testmempoolaccept`,
  `sendrawtransaction`. No wallet method, so it cannot touch any wallet on the node. Reached over its own restricted
  port forward from the customer-data host (infrastructure repository).
- **Blocks.** Poll `getbestblockhash` every 5 s. For each new block, `getblock <hash> 3` (transactions with their
  prevouts) is matched against `btc_watched_address`: outputs to a watched address become `btc_utxo` and
  `btc_address_transaction` rows, inputs spending a watched UTXO mark it spent; the raw transaction goes to
  `btc_transaction`. Block hash per height is kept; a reorg rolls the rows above the fork point back and rescans.
- **Newly watched addresses.** Scanned from the creation height of their wallet account (with a safety margin) to the
  tip, in batches of addresses per block range, so one pass serves all addresses that arrived together. Until the scan
  reaches the tip the address is `syncing` and the account answer says so.
- **Mempool.** `getrawmempool` every 5 to 15 s; new transactions are read once (`getrawtransaction` verbose) and matched
  like block transactions, with status `mempool`; transactions that leave the mempool without a block are `dropped`.
- **Fees.** `estimatesmartfee` for the targets of today's fee choices, converted from BTC/kvB to sat/vB, into
  `btc_fee_estimate`.
- **Broadcast.** `testmempoolaccept`, then `sendrawtransaction` from `btc_outgoing_transaction`; "already in chain" or
  "already in mempool" counts as broadcast, other rejections as `rejected` with the node's reason.
- **Regtest (STG, DEV, LOC).** The same RPC path against a regtest Bitcoin Core, so all environments use one
  implementation; the STG regtest node stays the named exception of the infrastructure policy (play money, no
  customer data).
- **Guard.** On `prd` the sync service accepts only a Bitcoin Core RPC source (no Esplora origin, no public provider)
  and has no fallback.

| Environment  | Blockchain       | Chain source                                                                      |
| ------------ | ---------------- | --------------------------------------------------------------------------------- |
| `prd`        | `Bitcoin`        | DFX's own Bitcoin Core node over JSON-RPC (b2); no external provider, no fallback |
| `stg`, `dev` | `BitcoinRegtest` | the regtest Bitcoin Core of STG over JSON-RPC (play money, no customer data)      |
| `loc`        | `BitcoinRegtest` | a local regtest Bitcoin Core                                                      |

Until the sync service is in sync, the PRD wallet stays off; wallet-api answers from the database with `syncedAt`, so
an outage of the node makes the data stale and never sends a request elsewhere.

### 2.3 Tables

| Table                      | Key                                       | Columns (main)                                                                                                                                                                                                | Written by                           |
| -------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `sync_job_state`           | `job`                                     | `last_run_at`, `last_success_at`, `last_error`, `lag_seconds`                                                                                                                                                 | sync                                 |
| `btc_chain_tip`            | `blockchain`                              | `height`, `hash`, `synced_at`                                                                                                                                                                                 | sync                                 |
| `btc_fee_estimate`         | `blockchain`                              | `estimates` (jsonb, target blocks → sat/vB), `synced_at`                                                                                                                                                      | sync                                 |
| `btc_watched_address`      | `blockchain`, `address`                   | `first_requested_at`, `last_requested_at` (api); `synced_at`, `synced_tip_height`, `chain_tx_count`, `mempool_tx_count`, confirmed and unconfirmed balance, `history_complete`, `status`, `last_error` (sync) | api inserts and touches; sync syncs  |
| `btc_transaction`          | `blockchain`, `txid`                      | `raw_hex` (without witness), `block_height`, `block_hash`, `block_time`, `fee`, `vsize`, `status` (`mempool`, `confirmed`, `dropped`), `synced_at`                                                            | sync                                 |
| `btc_address_transaction`  | `blockchain`, `address`, `txid`           | `received`, `sent` (sats, for this address), `block_height`, `block_time`                                                                                                                                     | sync                                 |
| `btc_utxo`                 | `blockchain`, `txid`, `vout`              | `address`, `value`, `script`, `block_height` (null in the mempool), `spent_by_txid`, `synced_at`                                                                                                              | sync                                 |
| `btc_outgoing_transaction` | `id`; unique `blockchain`, `txid`         | `prepare_id`, `wallet_account_id`, `raw_hex`, `status` (`queued`, `broadcast`, `rejected`, `failed`, `confirmed`), `attempts`, `next_attempt_at`, `last_error`, `broadcast_at`, `confirmed_at`, `created_at`  | api inserts; sync updates the status |
| `price_quote`              | `asset`, `currency`                       | `price`, `source_time`, `synced_at`                                                                                                                                                                           | sync                                 |
| `price_point`              | `asset`, `currency`, `resolution`, `time` | `price`                                                                                                                                                                                                       | sync                                 |
| `external_lookup`          | `kind`, `key`                             | `status` (`pending`, `resolved`, `not_found`, `failed`), `result` (jsonb), `error_code`, `requested_at`, `resolved_at`, `expires_at`, `request_count`                                                         | api requests; sync resolves          |

Existing tables stay as they are: `wallet_account`, `passkey_credential`, `passkey_challenge`, `passkey_address`,
`passkey_diagnostic`, `bitcoin_prepared_payment`. Inserts by unauthenticated routes into `btc_watched_address` and
`external_lookup` get limits like today's challenge limits (per client, per network, global cap), so the tables cannot
be filled from outside.

### 2.4 Steps

Each step is one pull request, unless named otherwise. A step leaves every environment working and
`npm run check:architecture` passing: it removes the entries of the violations it fixes from
`test/architecture/known-violations.ts` (the check fails otherwise), and it adds none. Client pull requests of a step
are opened together with it and released after it.

| Step | Repository                   | Pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Removes             |
| ---- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| 0    | wallet-api, packages, app    | This change: the rule, its checks with today's violations as known entries, this document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | -                   |
| 1    | wallet-api                   | Sync service skeleton: `src/sync/` with its own entry and job runner, `sync_job_state`, the two database roles, a second container in `docker-compose.yml`, the start command in the image. No endpoint changes.                                                                                                                                                                                                                                                                                                                                             | -                   |
| 1a   | DFXServer/server             | The sync container in each environment; the provider settings move to it; the PRD compose takes CoinGecko only through the sync service; the wallet-api container loses its route out (applied after step 9).                                                                                                                                                                                                                                                                                                                                                | -                   |
| 1b   | DFXServer/server             | Connect the sync service to DFX's existing Bitcoin Core node (2.2, b2): a dedicated `rpcauth` user with an `rpcwhitelist` of read and broadcast methods only, and a restricted port forward from the customer-data host to its RPC. Nothing else changes on the node host; no electrs, no wallet, no index.                                                                                                                                                                                                                                                  | -                   |
| 2    | wallet-api                   | Bitcoin chain sync over the JSON-RPC of Bitcoin Core (2.2, b2): block and mempool scanning against `btc_watched_address`, reorg handling, scans of newly watched addresses from their wallet's creation height, fees from `estimatesmartfee`; tables `btc_chain_tip`, `btc_fee_estimate`, `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo`, for every configured blockchain including `BitcoinRegtest`; the `prd` guard. Endpoints unchanged; a test against a regtest node compares the rows with the expected wallet state. | -                   |
| 3    | wallet-api (+ packages, app) | Read routes from the database: `account`, `fees`, and the public Esplora paths. `account` and `PUT addresses` add addresses to the watch list. Answers carry `syncedAt` and `complete`. packages: the new fields in `@dfx.swiss/core`; app: a "syncing" state on the wallet card.                                                                                                                                                                                                                                                                            | E1, E2, E5, E6      |
| 4    | wallet-api                   | Price sync (`price_quote`, `price_point`), `prices` and `prices/btc/history` from the database.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | E10, E11            |
| 5    | wallet-api                   | `balance-history` from the database (needs 3 and 4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | E9                  |
| 6    | wallet-api (+ packages, app) | Sending through the database: `prepare` from `btc_utxo` and `btc_transaction` with reservation, `submit` into `btc_outgoing_transaction`, the broadcaster, status in `account`; `POST esplora/:blockchain/tx` removed. packages: `BitcoinSend` handles `queued`; app: shows a queued payment.                                                                                                                                                                                                                                                                | E3, E7, E8          |
| 7    | wallet-api                   | Lookups through `external_lookup`: LNURL, Lightning address, ENS forward and reverse; the SSRF checks of `SafeFetchService` move into the sync service.                                                                                                                                                                                                                                                                                                                                                                                                      | E12 to E15          |
| 8    | wallet-api                   | EVM JSON-RPC passthrough removed (EVM is off everywhere).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | E4                  |
| 9    | wallet-api                   | The API process without a network client: `src/outbound/` moves to `src/sync/`, `OutboundModule` leaves `AppModule`, `ProxyService` keeps no outbound code. The known-violation lists of wallet-api are empty and removed; the architecture checks become part of `npm test`.                                                                                                                                                                                                                                                                                | the static findings |
| 10   | packages                     | `@dfx.swiss/wallet` without other data paths: `EsploraClient`, `DfxData`, `PricePolicy`, `Blocklists.refresh` over `WalletDataApi`, and `PasskeyAuth` removed or rebuilt on `WalletApi`; `WalletDataApi`/`EsploraApi` and `PasskeyApi` of `@dfx.swiss/core` removed after their last user. Breaking change, new version.                                                                                                                                                                                                                                     | C1 to C6            |
| 11   | app                          | Pin the release of step 10; no other change expected, since the app's wallet already uses only `WalletApi`.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | -                   |

Steps 1b, 4, 7, 8, and 10 do not depend on each other or on 2 and 3, and can run in parallel. Step 5 needs 3 and 4;
step 6 needs 2 and 3; step 9 needs 3 to 8. On `prd`, steps 3 and 6 go live only with 1b in place and the sync
service at the tip.

### 2.5 Decisions

- **D3 Chain source (decided 2026-12-01, way chosen on the node check of the same day).** PRD uses DFX's own Bitcoin
  Core node, reached only by the sync service over JSON-RPC; no external provider, mempool.space dropped. The sync
  service matches the customer addresses itself (2.2, b2), so the node host never receives or stores them. A
  watch-only wallet in the node (b1) or an electrs index next to it (a) would need an owner decision under the
  customer-data rule, and (a) does not fit the node host's disk. Prices stay with CoinGecko, reached only by the sync
  service.
- **D1 Spark (decided 2026-12-01).** No exception. Spark is merged (packages#275) and switched off by configuration
  (the `spark` family is `false` in every environment). A task of its own completes it with low priority and makes it
  rule-conforming: its traffic runs through wallet-api and the sync service (requests and answers as rows; interactive
  signing rounds need a transport hook in the SDK) instead of from the device to the Spark operators and Breez. Until
  then the loader is known violation C7 in DFXswiss/packages; that task removes it and only then switches Spark on.
- **D4 DFX login (decided 2026-12-01).** The DFX login for buy and sell is the one named exception of the rule, drawn
  narrowly: only the login and the app's existing buy and sell flows. Wallet data never comes through the DFX API, so
  C2 to C4 stay violations.

Open:

- **D2 EVM.** EVM is off everywhere. When it is switched on, it gets named endpoints (balances, nonce, gas, token
  balances, receipts, sending through an outbox like Bitcoin), not a JSON-RPC passthrough.

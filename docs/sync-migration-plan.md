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
- **Chain source.** A `ChainSource` interface with two parts: an Electrum client (`blockchain.scripthash.*` with
  subscriptions, transactions, block headers) against DFX's own Electrum index, and a Bitcoin Core RPC client for the
  tip, fees, and broadcast (2.2). Nothing in wallet-api or in the clients depends on which servers answer.
- **Price source.** `PriceSource` behind `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` (CoinGecko today). Price
  requests name only the asset, the fiat currency, and the period; they carry no customer data. On `prd` the price
  source is reached by the sync service only, never by wallet-api.
- **Configuration.** Per blockchain the sync service gets an Electrum endpoint and a Bitcoin Core RPC endpoint with
  the credentials of its own RPC user, set in the infrastructure repository; on `prd` only DFX's own servers (2.2).
  `ESPLORA_BASE_URLS` and `ESPLORA_REGTEST_URL` are dropped with the forwarding routes; `EVM_RPC_URLS`,
  `WALLET_PRICE_URL`, `WALLET_PRICE_HOSTS`, and `WALLET_PRICE_HISTORY_URL` move to the sync service. wallet-api gets the
  list of its blockchains per environment in `src/config/environments/<env>.ts`, like the wallet families, and stops
  reading these variables.
- **Health.** `sync_job_state` holds per job the last run, the last success, the last error, and the lag. wallet-api
  answers `syncedAt` from the data rows; the health route may report a stalled job from `sync_job_state` (a database
  read).

### 2.2 Chain source: DFX's own Electrum index and Bitcoin Core RPC

**Decision (owner, 2026-12-01, replaces the light-mode Esplora decision of the same day).** The sync service does not
need the Esplora API. On `prd` it uses:

- a lean **Electrum index, [romanz/electrs](https://github.com/romanz/electrs)**, for everything per address (history,
  UTXOs, subscriptions for new payments) and for raw transactions and block headers. It runs in a VM of its own on the
  customer-data host, next to wallet-api and the sync service (D5). It is built once on the node host from public block
  data only, with no query port, and copied to the customer-data host;
- **Bitcoin Core directly over RPC** for the tip, fees (`estimatesmartfee`), and broadcast (`sendrawtransaction`), with
  an `rpcwhitelist` of exactly these methods: at DFX's pruned wallet node on the customer-data host, which DFX builds
  for the DFX API's wallets in a separate change (see "Dependency" below), not at the full node on the node host. No
  wallet RPC, although that node also holds the wallets of the DFX API.

**Dependency on the wallet node of the DFX API.** A separate infrastructure change (phase 1 and
phase 2) builds a pruned Bitcoin Core node on the customer-data host that gets its blocks only over P2P from the full
node, and then moves the DFX API's wallets there; its owner decision is pending. The index does not depend on it: a
pruned node cannot build the index from the genesis block, so the full node on the node host stays the source for the
build and for following the tip. Tip, fees, and broadcast of the sync service need phase 1 only. A regtest trial
(Bitcoin Core 31.2, a pruned node whose only peer is a full node, the sync service's user with the whitelist above)
showed: `getblockchaininfo` answers; `sendrawtransaction` of a transaction signed elsewhere is accepted and reaches the
full node's mempool; `estimatesmartfee` gives the same values as the full node once the pruned node has seen the
transactions in its mempool before they confirm; wallet methods and `getrawtransaction` are refused. Limits: no fee
estimates during the node's initial sync or for some hours after a stop of more than 60 hours (the sync service keeps
its last values with their time), and the broadcast transaction reaches the network through the full node as P2P
relay, like the DFX API's payouts after phase 2.

Built only as pull requests in the infrastructure repository (step 1b); nothing is changed live by this plan. Host
names, addresses, and ports are in the infrastructure repository only.

**Why not Esplora.** DFX ran Esplora itself (mempool/electrs v3.3.0, 2026-05 to 2026-08/09; parked since). Its own
measurements in the infrastructure repository: a full index of about 2 TB (`history` about 1.2 TB, `txstore` about
0.8 TB), an initial index of about four days with a compaction phase that starts over on every restart, and memory
above 10 GiB with OOM kills. Light mode saves only `txstore`; the 1.2 TB of `history` do not fit the about 826 GB free
on the node host.

**Starting point (measured 2026-12-01, read only).** Node host: SSD 2.0 TB, 1.2 TB used, 826 GB free; Bitcoin Core data
918 GB (blocks 836 GB, txindex 71 GB, chainstate 11 GB) with `txindex=1`, `rest=1`, `dbcache=4000`; 12 cores and 32 GB
RAM, of which the node VMs take 18 GB.

**Sizing, with sources.**

| Item      | Plan                                                     | Basis                                                                                                                                                                                                                                                                            |
| --------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Index     | about 59 GB, about 117 GB peak during the build          | romanz/electrs [usage.md](https://github.com/romanz/electrs/blob/master/doc/usage.md) (July 2026): final index about 7 % of `blocks/*.dat`, up to about 14 % before the full compaction. 836 GB blocks give about 59 GB final, about 117 GB peak. Older doc state (2023): 42 GB. |
| Operation | VM with 4 vCPU, 4 GB RAM, 160 GB data disk               | Room for the final index and its growth, and for a rebuild in place (117 GB peak) if the node host is unavailable; in the normal case the build runs on the node host. Counted against the wallet node and the rest of the customer-data host in the infrastructure repository.  |
| Build     | VM with 4 vCPU, 6 GB RAM on the node host, deleted after | Same source: first index about 2 hours for about 800 GB of blocks on a 6-core CPU with 32 GB RAM and NVMe; about 18 hours on an 8-core ARM board with 2 GB RAM. With 4 vCPU expect a few hours.                                                                                  |
| RAM       | process limit 3 GB                                       | Same source: the index runs on a 2 GB board. The limit is set from the measurement (below), not guessed; the lesson of the Esplora instance is a limit that is measured, not copied.                                                                                             |
| Growth    | about 4 to 6 GB a year                                   | about 7 % of the block growth (about 60 to 90 GB a year).                                                                                                                                                                                                                        |

The CPU, memory, and disk of the customer-data host were checked against these figures in the infrastructure
repository. The first build measures them (index size before and after compaction, duration, peak memory and CPU), and
the VM is resized before production relies on it if they differ.

**Where the index is built: evaluation.** Built on the node host and copied, or built on the customer-data host over
the node tunnel:

| Item        | Build on the node host, then copy                                                 | Build on the customer-data host over the tunnel                                       |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Time        | the indexing itself (a few hours), then about 10 minutes to copy 59 GB in the LAN | the same indexing, plus at least 2 hours to move 836 GB of blocks through one channel |
| Space       | the 117 GB peak on the node host (826 GB free)                                    | the 117 GB peak on the customer-data host, whose disk is the scarcer one              |
| Tunnel load | none; the copy uses a separate, read-only connection                              | hours at full load, next to the DFX API's calls to the node                           |

Recommendation and plan: build on the node host, then copy. After the copy, electrs follows the tip through the tunnel
and fetches only the blocks since the build.

**How electrs reaches Bitcoin Core.** electrs 0.12 reads the blocks over the REST interface of Bitcoin Core (`rest=1`
is already set) and needs no `txindex` and no access to the block files. It authenticates with its own `rpcauth` user,
given in its config file (electrs accepts a password only there, see its
[config.md](https://github.com/romanz/electrs/blob/master/doc/config.md)), restricted by `rpcwhitelist` to the methods
it calls. A regtest trial of the same version recorded them: `getblockchaininfo`, `getmempoolinfo`, `getrawmempool`,
`getmempoolentry`, `getrawtransaction`; over REST it read `block`, `blockpart`, `spenttxouts`, `headers`,
`blockhashbyheight`, and `chaininfo`. The first build on mainnet confirms the list. The REST interface has no
authentication of its own and serves only public chain data. Version: romanz/electrs v0.12.0, pinned by image digest
(romanz publishes no image of its own; the image used builds that release); v0.12.1 of 2026-11-10 follows once an
image of it is pinned the same way.

**Lessons of the Esplora instance, built in.**

- **Fixed bitcoind address.** electrs resolves its daemon address once at start and stays on a stale IP after a
  bitcoind restart with a new address (two episodes, 5 days unnoticed; alarm `electrs-daemon-unreachable`). The VM
  reaches the node through the tunnel endpoint, a fixed address that changes with no restart of VM, tunnel, or node;
  if the tunnel fails, electrs fails at the same address and catches up once the tunnel is back. A metric alarm on the
  index lag covers a stalled index; the log alarm does not reach these hosts.
- **No restart during compaction.** A restart during the compaction of the initial index starts it over. The build
  container does not restart by itself, has a long stop timeout and no automatic deploy, and the build plan forbids
  restarts of container, VM, and node until the compaction is finished.
- **Measured memory limit.** The Esplora index ran into a 10 GiB limit three times (OOM). The process limit is set from
  the measured peak of the first build plus margin, with an OOM alarm.

**Reuse from the infrastructure repository** (paths there): start parameters and limits of the parked mainnet electrs
stack (commit `f12b3469e`: stop timeout 2 minutes, `nofile` 131072, pids limit, healthcheck with a long start period,
non-blocking logs, Prometheus address); the lean electrs service of the STG regtest stack (small memory and CPU limits,
RPC import, healthcheck); the host disk alarms. The log alarm `electrs-daemon-unreachable` is replaced by metric
alarms, since logs of these hosts do not reach the central log store.

**Reachability.** The sync service reaches the Electrum port inside its own VM only; no other container, no public
host name, no route from the wallet-api container, no access from clients. The VM gets no new path: electrs reaches
the full node only through the existing restricted tunnel (no shell, no other target), and the sync service reaches
the wallet node through the same local forward the DFX API uses; its firewall drops every other port. The index copy
runs over the operator session, without a key of its own. A named exception in the isolation policy covers this.

**Bitcoin Core RPC of the sync service.** Its own `rpcauth` user at the wallet node with
`rpcwhitelist=getblockchaininfo,estimatesmartfee,sendrawtransaction`: the tip (height and best block hash), fees,
broadcast. No wallet method, no other method. The sync service has no RPC user at the full node; electrs has its own
there.

**How the sync service uses Electrum** (Electrum protocol 1.4,
[methods](https://electrum-protocol.readthedocs.io/en/latest/protocol-methods.html)).

- **Scripthashes.** Every watched address becomes the Electrum scripthash (SHA-256 of the output script, byte-reversed,
  hex). The sync service keeps one TCP connection (`server.version`, then `server.ping` as keep-alive) and reconnects
  with backoff; after a reconnect it subscribes again and compares the status hashes.
- **New payments.** `blockchain.scripthash.subscribe` for every watched scripthash. A notification (new status hash)
  triggers `blockchain.scripthash.get_history` (confirmed with height, mempool with height 0 or -1) and
  `blockchain.scripthash.listunspent`; the rows of `btc_address_transaction`, `btc_utxo`, and `btc_transaction` are
  updated in one database transaction.
- **Transactions and times.** `blockchain.transaction.get` gives the raw transaction (also the previous transactions for
  the PSBT's `nonWitnessUtxo`); `blockchain.block.header` gives the 80-byte header with the block time, cached per
  height.
- **Tip and reorgs.** Bitcoin Core `getblockchaininfo` every 5 s. On a new tip the sync service compares the stored
  block hashes of the last blocks with the headers; on a mismatch it rolls back the rows above the fork point and reads
  the histories of the affected scripthashes again. The Electrum tip (`blockchain.headers.subscribe`) is compared with
  the node tip for the lag alarm.
- **Gap-limit scan in the sync service.** The device registers the public account descriptors of its wallet once
  (BIP-84 receive `/0/*` and change `/1/*`; no private key), stored on the customer-data host. The sync service derives
  the addresses, subscribes them, and keeps the gap limit (20 unused addresses after the last used one per chain,
  configurable): when an address within the last 20 gets a history, it derives and subscribes the next ones. The
  device no longer sends address lists; its own discovery becomes a check against wallet-api's answer.
- **Fees and broadcast.** `estimatesmartfee` for the targets of today's fee choices, converted to sat/vB;
  `sendrawtransaction` from `btc_outgoing_transaction`, with "already in the mempool" and "already in the chain" counted
  as broadcast. The scripthash notifications then confirm the payment.

**Customer-data rule (D5, decided).** The scripthashes of customer addresses identify those addresses, so the index
that answers them runs on the customer-data host; DFX's infrastructure rule is not extended. Towards the node host go
only requests for public chain data: blocks by hash or height, headers, and the mempool. The index built on the node
host contains only public block data. Tip, fees, and broadcast stay on the customer-data host (the wallet node). The
broadcast transaction then reaches the network through the node host as P2P relay, the same flow as the DFX API's
payouts after the wallet move; the infrastructure rule does not name it today. Its classification belongs to the
owner decision on the wallet move and is not requested separately (D6).

**Space and memory alarms.** Disk of both hosts above 80 % (warning) and 90 % (critical); index size over 120 GB, the
Electrum tip more than 3 blocks behind the node for 15 minutes, a stalled index, and an OOM of electrs, as metrics. If
space runs short on the node host during the build, Bitcoin Core is protected first: the build is stopped and
repeated; Bitcoin Core is never pruned and `txindex` is never dropped (the DFX API relies on the node).

**Measurement before production.** The build records duration, peak memory and CPU, and the index size before and
after compaction; 7 days of operation record lag, answer times of `blockchain.scripthash.get_history`, `listunspent`,
and `blockchain.transaction.get` for an address with a long history, memory, OOM, and restarts. Acceptance: 7 days
without OOM and without restart, tip lag at most 1 block, p95 of each of the three queries under 1 s, the memory limit
set from the measured peak, and the `rpcwhitelist` of electrs equal to the measured method list.

**STG and other environments: recommendation.** STG also gets an Electrum index: a small romanz/electrs for regtest
next to the existing regtest node (the lean limits of the regtest stack), and the existing regtest Esplora stays for
its other consumers. Reasons: the sync service keeps a single chain implementation, so STG tests exactly the code path
of PRD, including subscriptions and reorgs (regtest reorgs are easy to provoke); an Esplora adapter would be a second
code path that runs only on STG and is never tested against PRD's server; and a regtest index is tiny and builds in
seconds. LOC runs the same two containers (regtest node and romanz/electrs) in the wallet-api compose file for
integration tests. The regtest node of STG stays the named exception of the infrastructure policy (play money, no
customer data).

**Guard.** On `prd` the sync service refuses to start when its chain endpoints are not DFX's own (it has no list of
public servers and no fallback).

**Ways not taken.** A full Esplora index (about 2 TB) and light-mode Esplora (about 1.2 TB history) do not fit the node
host's disk. Matching blocks in the sync service (b2) and a watch-only wallet in the node (b1) were evaluated as well;
b1 would need wallet RPC at the production node. The older electrs node of older migration documents is not valid any
more; its index is not used.

### 2.3 Tables

| Table                      | Key                                       | Columns (main)                                                                                                                                                                                                                                                                        | Written by                             |
| -------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `sync_job_state`           | `job`                                     | `last_run_at`, `last_success_at`, `last_error`, `lag_seconds`                                                                                                                                                                                                                         | sync                                   |
| `btc_chain_tip`            | `blockchain`                              | `height`, `hash`, `synced_at`                                                                                                                                                                                                                                                         | sync                                   |
| `btc_fee_estimate`         | `blockchain`                              | `estimates` (jsonb, target blocks → sat/vB), `synced_at`                                                                                                                                                                                                                              | sync                                   |
| `btc_wallet_descriptor`    | `id`; unique `blockchain`, `descriptor`   | `wallet_account_id`, `descriptor` (public BIP-84 account descriptor, receive and change), `gap_limit`, `next_receive_index`, `next_change_index`, `scanned_at`                                                                                                                        | api inserts; sync advances the indexes |
| `btc_watched_address`      | `blockchain`, `address`                   | `wallet_account_id`, `descriptor_id`, `chain` (0 receive, 1 change), `derivation_index`, `scripthash`, `first_requested_at`, `last_requested_at` (api or sync); `electrum_status`, `synced_at`, `synced_tip_height`, confirmed and unconfirmed balance, `status`, `last_error` (sync) | sync derives; sync syncs               |
| `btc_transaction`          | `blockchain`, `txid`                      | `raw_hex` (without witness), `block_height`, `block_hash`, `block_time`, `fee`, `vsize`, `status` (`mempool`, `confirmed`, `dropped`), `synced_at`                                                                                                                                    | sync                                   |
| `btc_address_transaction`  | `blockchain`, `address`, `txid`           | `received`, `sent` (sats, for this address), `block_height`, `block_time`                                                                                                                                                                                                             | sync                                   |
| `btc_utxo`                 | `blockchain`, `txid`, `vout`              | `address`, `value`, `script`, `block_height` (null in the mempool), `spent_by_txid`, `synced_at`                                                                                                                                                                                      | sync                                   |
| `btc_outgoing_transaction` | `id`; unique `blockchain`, `txid`         | `prepare_id`, `wallet_account_id`, `raw_hex`, `status` (`queued`, `broadcast`, `rejected`, `failed`, `confirmed`), `attempts`, `next_attempt_at`, `last_error`, `broadcast_at`, `confirmed_at`, `created_at`                                                                          | api inserts; sync updates the status   |
| `price_quote`              | `asset`, `currency`                       | `price`, `source_time`, `synced_at`                                                                                                                                                                                                                                                   | sync                                   |
| `price_point`              | `asset`, `currency`, `resolution`, `time` | `price`                                                                                                                                                                                                                                                                               | sync                                   |
| `external_lookup`          | `kind`, `key`                             | `status` (`pending`, `resolved`, `not_found`, `failed`), `result` (jsonb), `error_code`, `requested_at`, `resolved_at`, `expires_at`, `request_count`                                                                                                                                 | api requests; sync resolves            |

Existing tables stay as they are: `wallet_account`, `passkey_credential`, `passkey_challenge`, `passkey_address`,
`passkey_diagnostic`, `bitcoin_prepared_payment`. Inserts by unauthenticated routes into `btc_watched_address` and
`external_lookup` get limits like today's challenge limits (per client, per network, global cap), so the tables cannot
be filled from outside.

### 2.4 Steps

Each step is one pull request, unless named otherwise. A step leaves every environment working and
`npm run check:architecture` passing: it removes the entries of the violations it fixes from
`test/architecture/known-violations.ts` (the check fails otherwise), and it adds none. Client pull requests of a step
are opened together with it and released after it.

| Step | Repository                   | Pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Removes             |
| ---- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| 0    | wallet-api, packages, app    | This change: the rule, its checks with today's violations as known entries, this document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | -                   |
| 1    | wallet-api                   | Sync service skeleton: `src/sync/` with its own entry and job runner, `sync_job_state`, the two database roles, a second container in `docker-compose.yml`, the start command in the image. No endpoint changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | -                   |
| 1a   | DFXServer/server             | The sync container in each environment; the provider settings move to it; the PRD compose takes CoinGecko only through the sync service; the wallet-api container loses its route out (applied after step 9).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | -                   |
| 1b   | DFXServer/server             | DFX's own Electrum index for PRD (2.2), as pull requests only, nothing live (DFXServer/server#3734): build VM on the node host (public block data only, no query port), the VM of the index on the customer-data host (4 vCPU, 4 GB, 160 GB data disk) with romanz/electrs pinned by digest, the copy of the index over the operator session, its own `rpcauth` user for electrs at the full node, the existing tunnel and the wallet node's local forward with a firewall in the VM and a named exception in the isolation policy; the `rpcauth` user of the sync service at the wallet node (`rpcwhitelist=getblockchaininfo,estimatesmartfee,sendrawtransaction`) follows once that node's change is merged; disk alarms and planned lag, OOM and size alarms, the measurement protocol with the acceptance criteria. On STG a small romanz/electrs for regtest next to the regtest node. | -                   |
| 2    | wallet-api                   | Bitcoin chain sync over Electrum and Bitcoin Core RPC (2.2): connection manager with reconnect and resubscribe, scripthash subscriptions, history and UTXO ingestion, header cache, reorg rollback, gap-limit derivation from stored descriptors, tip and fees from Core RPC; tables `btc_wallet_descriptor`, `btc_chain_tip`, `btc_fee_estimate`, `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo`; the `prd` guard. Integration tests against a regtest node and romanz/electrs in compose (subscriptions, reorgs, gap limit). Endpoints unchanged.                                                                                                                                                                                                                                                                                                         | -                   |
| 3    | wallet-api (+ packages, app) | Read routes from the database: `account`, `fees`, and the public Esplora paths. New route to register the public account descriptors (once per wallet); `account` answers from the descriptor's addresses. Answers carry `syncedAt` and `complete`. packages: the new fields and the descriptor registration in `@dfx.swiss/core` and `@dfx.swiss/wallet` (export of the public account descriptors from the key ring); app: registers the descriptors once, a "syncing" state on the wallet card.                                                                                                                                                                                                                                                                                                                                                                                           | E1, E2, E5, E6      |
| 4    | wallet-api                   | Price sync (`price_quote`, `price_point`), `prices` and `prices/btc/history` from the database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | E10, E11            |
| 5    | wallet-api                   | `balance-history` from the database (needs 3 and 4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | E9                  |
| 6    | wallet-api (+ packages, app) | Sending through the database: `prepare` from `btc_utxo` and `btc_transaction` with reservation, `submit` into `btc_outgoing_transaction`, the broadcaster over Core RPC `sendrawtransaction`, status in `account`; `POST esplora/:blockchain/tx` removed. packages: `BitcoinSend` handles `queued`; app: shows a queued payment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | E3, E7, E8          |
| 7    | wallet-api                   | Lookups through `external_lookup`: LNURL, Lightning address, ENS forward and reverse; the SSRF checks of `SafeFetchService` move into the sync service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | E12 to E15          |
| 8    | wallet-api                   | EVM JSON-RPC passthrough removed (EVM is off everywhere).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | E4                  |
| 9    | wallet-api                   | The API process without a network client: `src/outbound/` moves to `src/sync/`, `OutboundModule` leaves `AppModule`, `ProxyService` keeps no outbound code. The known-violation lists of wallet-api are empty and removed; the architecture checks become part of `npm test`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the static findings |
| 10   | packages                     | `@dfx.swiss/wallet` without other data paths: `EsploraClient`, `DfxData`, `PricePolicy`, `Blocklists.refresh` over `WalletDataApi`, and `PasskeyAuth` removed or rebuilt on `WalletApi`; `WalletDataApi`/`EsploraApi` and `PasskeyApi` of `@dfx.swiss/core` removed after their last user. Breaking change, new version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | C1 to C6            |
| 11   | app                          | Pin the release of step 10; no other change expected, since the app's wallet already uses only `WalletApi`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | -                   |

Steps 1b, 4, 7, 8, and 10 do not depend on each other or on 2 and 3, and can run in parallel. Step 5 needs 3 and 4;
step 6 needs 2 and 3; step 9 needs 3 to 8. On `prd`, steps 3 and 6 go live only with 1b measured and accepted (2.2)
and the sync service at the tip; fees (step 3) and sending (step 6) also need the wallet node (phase 1 of the wallet
move), and step 6 needs D6.

### 2.5 Decisions

- **D3 Chain source (decided 2026-12-01, final version of the day).** PRD uses DFX's own Electrum index (romanz/electrs)
  built from DFX's full Bitcoin node and Bitcoin Core RPC of DFX's pruned wallet node for tip, fees, and broadcast
  (2.2), reached only by the sync service;
  no external provider, mempool.space dropped, no Esplora. STG gets a small Electrum index for regtest. Prices stay
  with CoinGecko, reached only by the sync service.
- **D1 Spark (decided 2026-12-01).** No exception. Spark is merged (packages#275) and switched off by configuration
  (the `spark` family is `false` in every environment). A task of its own completes it with low priority and makes it
  rule-conforming: its traffic runs through wallet-api and the sync service (requests and answers as rows; interactive
  signing rounds need a transport hook in the SDK) instead of from the device to the Spark operators and Breez. Until
  then the loader is known violation C7 in DFXswiss/packages; that task removes it and only then switches Spark on.
- **D5 Customer-data rule for the Electrum queries (decided 2026-12-01).** No extension of the infrastructure rule.
  The index runs on the customer-data host next to wallet-api and the sync service, so the scripthashes never leave
  it. It may be built on the node host from public block data and copied. Following the tip uses only public blocks
  and the mempool through the existing node tunnel. Owner instruction of the same day: no second path to the node
  host; tip, fees, and broadcast through the pruned wallet node on the customer-data host, which the regtest trial
  showed suitable, instead of RPC to the node host (2.2).
- **D4 DFX login (decided 2026-12-01).** The DFX login for buy and sell is the one named exception of the rule, drawn
  narrowly: only the login and the app's existing buy and sell flows. Wallet data never comes through the DFX API, so
  C2 to C4 stay violations.

Open:

- **D6 Broadcast of signed customer transactions.** The sync service broadcasts at the wallet node on the
  customer-data host; from there the transaction reaches the network through the node host as P2P relay, like the
  DFX API's payouts after the wallet move. The infrastructure repository's customer-data rule does not name this flow
  (DFXServer/server#3734). It is part of the pending owner decision on the wallet move and is not
  requested separately; until it is decided, step 6 does not go live on `prd`.
- **D2 EVM.** EVM is off everywhere. When it is switched on, it gets named endpoints (balances, nonce, gas, token
  balances, receipts, sending through an outbox like Bitcoin), not a JSON-RPC passthrough.

# Sync migration: inventory and plan

This document belongs to [architecture-rule.md](architecture-rule.md). Part 1 lists every place that broke the rule
at the revisions below, with file and line. Part 2 is the migration in steps, one pull request each unless named
otherwise (2.4).

Line numbers refer to these revisions:

- DFXswiss/wallet-api `staging` at `dae21c04` (includes #27 and #28; `develop` does not have them yet);
- DFXswiss/packages `develop` at `3365b052` (#278 open; #275, Spark, was merged later the same day, see C7);
- DFXswiss/app `staging` at `aea8dbe2` (the wallet is not on `develop` yet; #1723 brings it there).

The checks of the rule report the same list on every run, see "How the rule is enforced" in architecture-rule.md.

## Part 1: inventory

### 1.1 How wallet-api went out

At the revisions above, every outbound request of wallet-api left through two services of `src/outbound/`. Everything
in 1.2 reached one of them. Steps 3 to 8 removed `src/proxy/proxy.service.ts` and `src/bitcoin/bitcoin-request.ts`;
only `src/outbound/` itself is left, for step 9.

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

The table is the inventory at the revisions named above. The endpoint test reproduced each row: E1 to E15 were the 15
entries of `KNOWN_ENDPOINT_VIOLATIONS` in `test/architecture/known-violations.ts`, each with the step that removes it.
Steps 2 to 8 removed all of them; the list is empty, and the test now proves for every route that it reaches nothing
outside the database.

Endpoints that already follow rule 2 (green in the same test): `GET health`, `GET config`, `GET chains`,
`GET lists/:id`, the passkey ceremonies (`register/*`, `authenticate/*`, `revoke/*`, `GET credentials`),
`POST logout`,
`PUT/GET addresses` (Spark addresses are only checked and stored, `src/addresses/spark-address.ts`), and
`POST diagnostics`. `GET chains` and `GET lists/:id` read JSON files that ship in the image
(`src/wallet/data/`); they reach no other program. Moving them into the database is optional and not part of this
plan.

### 1.3 Client places that break rule 1

| #   | Place                                                  | Lines            | What                                                                                                                                                                                                           |
| --- | ------------------------------------------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | packages `packages/wallet/src/providers/esplora.ts`    | 67-153 (83, 150) | `EsploraClient`: calls any Esplora base URL with the global `fetch`; exported (`src/index.ts:119`)                                                                                                             |
| C2  | packages `packages/wallet/src/providers/dfx-data.ts`   | 1, 22-53         | `DfxData`: wallet data through `WalletDataApi` and `ChainApi` of the DFX API, not wallet-api                                                                                                                   |
| C3  | packages `packages/wallet/src/providers/price.ts`      | 1, 19-36         | `PricePolicy`: prices through `WalletDataApi` of the DFX API                                                                                                                                                   |
| C4  | packages `packages/wallet/src/providers/blocklist.ts`  | 1, 37            | `Blocklists.refresh`: lists through `WalletDataApi` of the DFX API                                                                                                                                             |
| C5  | packages `packages/wallet/src/session/passkey-auth.ts` | 1, 53            | `PasskeyAuth`: the former backend passkey routes of the DFX API through `DfxApiClient` (deprecated there)                                                                                                      |
| C6  | packages `packages/core/src/client/WalletDataApi.ts`   | whole file       | `WalletDataApi` and `EsploraApi` (DFX API `walletData/*`, incl. an Esplora forward); deprecated, used by C2 to C4                                                                                              |
| C7  | Spark through the Breez SDK on the device              | packages#275     | The SDK talks to the Spark operators and Breez directly. Breaks rule 1, no exception (D1); Spark is behind its switch `walletFamilies.spark`, known violation C7 until the Spark task makes it rule-conforming |

C1 to C5 and C7 are listed in the known-violations list of `packages/wallet/src/__tests__/wallet-api-only.test.ts` in
DFXswiss/packages; step 10 removes C1 to C5, the Spark task (D1) removes C7. C2 to C4 stay violations under the DFX
login exception of the rule: wallet data never comes through the DFX API.

The app's wallet (`src/components/home/wallet/passkey-*`, `wallet-client.ts`, `connect-passkey.tsx`) makes no direct
call to another service today: it uses `WalletApi` (`wallet-client.ts:49-52`) and `useWalletApi`
(`passkey-desk.tsx:188`, `passkey-tx-detail.tsx:34`, `src/hooks/tx-helper.hook.ts:56`), both below `<api>/v1/wallet/`.
It reaches the violations of 1.2 through these calls: account (`passkey-desk.tsx:342`, `passkey-tx-detail.tsx:62`),
fees (`passkey-desk.tsx:688`, `tx-helper.hook.ts:170`), balance and price history (`passkey-chart.ts:84`, 88), and
prepare and submit through `BitcoinSend` (`wallet-client.ts:84`, `passkey-payment.ts`). Not violations: the explorer
links the user opens (`passkey-bitcoin.ts:141-145`, mempool.space), and the DFX login, there for buy and sell
(`passkey-dfx-account.ts`), one of the two named exceptions of the rule (owner decision of 2026-12-01; its full extent
is D4 in 2.5).

### 1.4 Per violation: data, table, freshness, and the way out

The tables are introduced in Part 2. "Fresh" is the age at which an endpoint still answers with the data as current;
older data is answered with its `syncedAt` and marked stale, or refused where money depends on it (prepare).

| #        | Data the sync service brings into the database                                                    | Table                                                                           | Fresh                                                                                                                                                                                                                         | Endpoint after the migration                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1, E2   | Chain tip (height, hash) and fee estimates per blockchain, `BitcoinRegtest` included              | `btc_chain_tip`, `btc_fee_estimate`                                             | tip ≤ 30 s behind the source; fees ≤ 2 min                                                                                                                                                                                    | The three allowed paths (`blocks/tip/height`, `blocks/tip/hash`, `fee-estimates`) are answered from these rows in Esplora's format; every other path stays refused                                                                                                    |
| E3       | nothing (raw broadcast relay without a session)                                                   | -                                                                               | -                                                                                                                                                                                                                             | Removed. Neither the app nor `@dfx.swiss/wallet` uses it; sending goes through E8                                                                                                                                                                                     |
| E4       | nothing generic; EVM is behind the family switch `evm`                                            | -                                                                               | -                                                                                                                                                                                                                             | Removed. When EVM is switched on, it gets named endpoints over tables like Bitcoin's (decision D2)                                                                                                                                                                    |
| E5       | For every watched address: stats, UTXOs, transactions with block height and time, raw transaction | `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo` | addresses in use (requested in the last 15 min): every new block and every 15 s for the mempool; others: every new block; a new address within seconds                                                                        | Reads the rows; unknown addresses are added to `btc_watched_address` (a database write) and answered as `syncing`; the answer carries `syncedAt` and `complete`                                                                                                       |
| E6       | Fee estimates                                                                                     | `btc_fee_estimate`                                                              | ≤ 2 min; older is answered with `syncedAt`; the non-production fallback rates stay                                                                                                                                            | Reads the row                                                                                                                                                                                                                                                         |
| E7       | UTXOs, raw previous transactions (for `nonWitnessUtxo`), fee estimates                            | `btc_utxo`, `btc_transaction`, `btc_fee_estimate`                               | the spending addresses `synced` (subscribed, status hash matched) and the tip ≤ 60 s old, the index ≤ 2 blocks behind its node; fees ≤ 2 min; else 409 `AccountSyncPending`, 503 `ChainSyncStale`, or 503 `FeeEstimatesStale` | Selects from `btc_utxo` minus the outputs reserved by live prepares and by queued or broadcast transactions; builds and stores the PSBT as today                                                                                                                      |
| E8       | outgoing: the signed transaction; incoming: its status                                            | `btc_outgoing_transaction`                                                      | first broadcast attempt ≤ 1 s after the row is written (`NOTIFY`), retries with backoff                                                                                                                                       | Checks the signed transaction as today, writes it to `btc_outgoing_transaction` and marks the prepare submitted in one database transaction; answers 202 `queued` at once; a repeat answers the outcome of the sync service: 200 `broadcast`, 422 `BroadcastRejected` |
| E9       | Address history (E5) and BTC price series                                                         | `btc_address_transaction`, `btc_transaction`, `price_point`                     | as E5 and E11                                                                                                                                                                                                                 | Computes the series in one read-only database transaction (one consistent snapshot, no tip re-reads); `complete` is false while an address is still syncing                                                                                                           |
| E10      | Current BTC price in CHF, EUR, USD                                                                | `price_quote`                                                                   | ≤ 120 s (cache, interval, run)                                                                                                                                                                                                | Reads the rows                                                                                                                                                                                                                                                        |
| E11      | BTC price series per currency, at the resolutions of the five periods                             | `price_point`                                                                   | `1d` ≤ 5 min, `1w` ≤ 15 min, `1m`/`1y`/`all` ≤ 1 h (today's cache lifetimes)                                                                                                                                                  | Reads and downsamples the rows; `Cache-Control` from the age of the rows                                                                                                                                                                                              |
| E12, E13 | The LNURL-pay answer of a URL or Lightning address                                                | `external_lookup` (kind `lnurl`, `lightning-address`)                           | resolved ≤ 2 s after the first request; reused for 60 s                                                                                                                                                                       | Reads the row; on a miss writes a lookup request and waits up to 3 s on the database (`LISTEN`); then 200 with the answer, or 202 `pending`. The SSRF checks move to the sync service                                                                                 |
| E14, E15 | ENS forward and reverse resolution (with the forward check of the reverse name)                   | `external_lookup` (kind `ens-address`, `ens-name`)                              | resolved ≤ 2 s after the first request; reused for 10 min                                                                                                                                                                     | As E12                                                                                                                                                                                                                                                                |
| C1 to C6 | -                                                                                                 | -                                                                               | -                                                                                                                                                                                                                             | Removed from the client; every caller uses `WalletApi` (prices `wallet/prices`, lists `wallet/lists/:id`, chains `wallet/chains`, chain data `wallet/bitcoin/*`)                                                                                                      |
| C7       | no exception (D1, decided)                                                                        | -                                                                               | -                                                                                                                                                                                                                             | Spark may be switched on only once its own task runs it through wallet-api and the sync service (D1)                                                                                                                                                                  |

**Defect against the hard rule** ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the column "Fresh" says how old data may be, not how an event may arrive. Reading the mempool every 15 s (E5), or the
fees and prices at an interval (E1, E2, E6, E10, E11), is no target any more: a change the user sees has to come in as an
event, and point 7 of the rule applies where a source offers none.

### 1.5 How sending works through the database

1. **Prepare** (E7). The device sends its addresses, the destination, the amount, and the fee choice. wallet-api
   reads the UTXOs of these addresses from `btc_utxo`, leaves out every output that a live prepare or a queued or
   broadcast transaction already spends, reads the previous transactions from `btc_transaction`, and the fee rate
   from `btc_fee_estimate`. It builds the PSBT (with `nonWitnessUtxo`, as #28 introduced) and stores the prepared
   payment (`bitcoin_prepared_payment`, as today). Reading the free outputs and storing the prepared payment happen in
   one database transaction under an advisory lock per blockchain (`submit` queues under the same lock), so two
   live prepared payments never select the same output (a new prepare first ends the account's earlier single-key
   prepares of its addresses, README `POST prepare`). If a spending address is not synced, it answers 409
   `AccountSyncPending` with `Retry-After` and adds the address to `btc_watched_address`; without a tip of the last
   60 s, or while the index is more than 2 blocks behind its node, 503 `ChainSyncStale`. An address counts as synced
   once the sync service subscribed it and stored the history of its current status hash: an address without new
   payments is not synced again at every block, so "synced at the current tip" is the fresh tip together with the
   live subscription.
2. **Sign.** The device checks and signs the PSBT, unchanged.
3. **Submit** (E8). wallet-api checks the signed transaction against the prepared payment, unchanged. In one database
   transaction it inserts the raw transaction into `btc_outgoing_transaction` (status `queued`, one row per prepared
   payment), marks the prepared payment submitted, and sends `NOTIFY btc_outgoing`. A repeated submit finds the row of
   its prepared payment and answers its status (idempotent, as today); a row of another payment with the same txid
   does not count.
4. **Broadcast** (sync service). The broadcaster takes `queued` rows (`FOR UPDATE SKIP LOCKED`), sends them with
   Electrum `blockchain.transaction.broadcast` (electrs passes them on to its node), and writes the result: `broadcast`
   (the txid came back, or "already known" / "already in the chain"), `rejected` with the node's reason, or keeps
   `queued` with `attempts` and `next_attempt_at` (timeouts, no connection; backoff from 5 s to 5 min; `failed` after
   24 h).
5. **Answer.** The submit request does not wait for that result: it answers 202 `queued` as soon as the row is stored
   ([response-time-rule.md](response-time-rule.md)). The client follows the status through the account route; a repeated submit
   answers 200 `broadcast`, 422 `BroadcastRejected`, or 202 `queued`.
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
  rows, the status columns and its own `btc_probe_turn`; `wallet_api` writes requests (watched addresses, lookups, outgoing transactions) and
  reads everything except the sync service's own `btc_probe_turn`. The grants make a write of the wrong side fail.
- **Wake-up.** Endpoints have to send `NOTIFY` on new requests. The interval of a job may only be the safety net for a
  lost notification; no request and no event may have to wait for it
  ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). A newly
  requested Bitcoin address sends no `NOTIFY` today, which is a defect ([sync-service.md](sync-service.md), "Process").
- **Chain source.** For Bitcoin one Electrum client against DFX's own Electrum index, for everything: tip and headers,
  `blockchain.scripthash.*` with subscriptions, transactions, fees, and broadcast (2.2). No RPC client for Bitcoin
  Core. For EVM an external RPC provider (D2 in 2.5). Nothing in wallet-api or in the clients depends on which servers
  answer.
- **Price source.** `PriceSource` behind `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` (CoinGecko today). Price
  requests name only the asset, the fiat currency, and the period; they carry no customer data. On `prd` the price
  source is reached by the sync service only, never by wallet-api, through the price proxy
  (`WALLET_PRICE_PROXY_ORIGIN`, DFXswiss/pricing-proxy), which alone holds the CoinGecko key.
- **Configuration.** For Bitcoin the sync service gets one Electrum endpoint per blockchain, set in the infrastructure
  repository; on `prd` only DFX's own index (2.2). It needs no credentials for Bitcoin: it has no RPC user there.
  `ESPLORA_BASE_URLS` and `ESPLORA_REGTEST_URL` are dropped with the forwarding routes; `EVM_RPC_URLS`,
  `WALLET_PRICE_URL`, `WALLET_PRICE_HOSTS`, and `WALLET_PRICE_HISTORY_URL` move to the sync service, and wallet-api
  stops reading these variables. The blockchains allowed per environment are set in code, for the sync service in
  `src/sync/bitcoin/bitcoin-config.ts` and for the routes of wallet-api in `src/bitcoin/chain/chain-networks.ts`, not in
  `src/config/environments/<env>.ts`, which holds the boolean feature switches (CONTRIBUTING.md, "Feature
  configuration") and, as settings and no switches, the lifetimes in seconds of two challenges and of a prepared payment of
  a key set (`walletLifetimes`: `transactionConfirmationSeconds`, `keyProofChallengeSeconds` and `keySetPaymentSeconds`).
- **Health.** `sync_job_state` holds per job the last run, the last success, the last error, and the lag. wallet-api
  answers `syncedAt` from the data rows; the health route may report a stalled job from `sync_job_state` (a database
  read). The sync service's own `/health` is `unhealthy` (503) while a job stalls and `degraded` (200, with the lag)
  while the Electrum index is more than 2 blocks behind its node; `btc_chain_tip` holds both heights, so the endpoints
  answer `complete: false` in that time (step 3).

### 2.2 Bitcoin chain source: DFX's own Electrum index, nothing else

**Decision (owner, 2026-12-01, final version of the day; replaces the light-mode Esplora decision and the Bitcoin Core
RPC access of the sync service).** The sync service does not need the Esplora API and has no RPC access to Bitcoin
Core. On `prd` it uses one source for Bitcoin:

- a lean **Electrum index, [romanz/electrs](https://github.com/romanz/electrs)** v0.12.1, in the VM `electrs` on
  dfxnode next to DFX's Bitcoin node (DFXServer/server#3736), for everything: tip and headers
  (`blockchain.headers.subscribe`, `blockchain.block.header(s)`), everything per address (history, UTXOs,
  subscriptions for new payments), raw transactions, fees (`blockchain.estimatefee`), and broadcast
  (`blockchain.transaction.broadcast`). electrs passes fees, verbose transactions, and broadcasts on to its node with
  its own credentials (below, "How electrs reaches Bitcoin Core"): no `rpcauth` user for the sync service, no second
  tunnel port. The customer-data host reaches the index through the existing tunnel. dfxnode is DFX's internal,
  secured infrastructure; addresses (scripthashes) may go there (D5).
- The lag of the index behind its node is measured over Electrum as well: the coinbase of the index tip
  (`blockchain.transaction.id_from_pos`) read verbose (`blockchain.transaction.get`, electrs answers with the node's
  `getrawtransaction`) has `confirmations` = lag + 1.
- On `prd`, nodes and indexes run on dfxnode only; the customer-data host runs no node and no index, and on the chain
  side only the sync service (D5). STG keeps its regtest node and gets its regtest index next to it (below).

Built only as pull requests in the infrastructure repository (step 1b); nothing is changed live by this plan. Host
names, addresses, and ports are in the infrastructure repository only. The paragraphs on sizing, the build, and the
measurement below describe the VM `electrs` on dfxnode.

**Why not Esplora.** DFX ran Esplora itself (mempool/electrs v3.3.0, 2026-05 to 2026-08/09; parked since). Its own
measurements in the infrastructure repository: a full index of about 2 TB (`history` about 1.2 TB, `txstore` about
0.8 TB), an initial index of about four days with a compaction phase that starts over on every restart, and memory
above 10 GiB with OOM kills. Light mode saves only `txstore`; the 1.2 TB of `history` do not fit the about 826 GB free
on the node host.

**Starting point (measured 2026-12-01, read only).** Node host: SSD 2.0 TB, 1.2 TB used, 826 GB free; Bitcoin Core data
918 GB (blocks 836 GB, txindex 71 GB, chainstate 11 GB) with `txindex=1`, `rest=1`, `dbcache=4000`; 12 cores and 32 GB
RAM, of which the node VMs take 18 GB.

**Sizing, with sources.**

| Item   | Plan                                            | Basis                                                                                                                                                                                                                                                                            |
| ------ | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Index  | about 59 GB, about 117 GB peak during the build | romanz/electrs [usage.md](https://github.com/romanz/electrs/blob/master/doc/usage.md) (July 2026): final index about 7 % of `blocks/*.dat`, up to about 14 % before the full compaction. 836 GB blocks give about 59 GB final, about 117 GB peak. Older doc state (2023): 42 GB. |
| VM     | 4 vCPU, 6 GB RAM on the node host               | One VM for the first build and for operation; the index lives in the node host's data directory next to the node data.                                                                                                                                                           |
| Build  | in the same VM, once                            | Same source: first index about 2 hours for about 800 GB of blocks on a 6-core CPU with 32 GB RAM and NVMe; about 18 hours on an 8-core ARM board with 2 GB RAM. With 4 vCPU expect a few hours.                                                                                  |
| RAM    | process limit 3 GB                              | Same source: the index runs on a 2 GB board. The limit is set from the measurement (below), not guessed; the lesson of the Esplora instance is a limit that is measured, not copied.                                                                                             |
| Growth | about 4 to 6 GB a year                          | about 7 % of the block growth (about 60 to 90 GB a year).                                                                                                                                                                                                                        |

The CPU, memory, and disk of the node host were checked against these figures in the infrastructure repository: the
VMs take 24 of 32 GB RAM with the VM `electrs` (18 GB of the node VMs plus its 6 GB), and that check found 770 GB free,
later than the 826 GB read above. The first build measures them (index size before and after compaction, duration, peak memory
and CPU), and the VM is resized before production relies on it if they differ.

**How electrs reaches Bitcoin Core.** electrs 0.12 reads the blocks over the REST interface of Bitcoin Core (`rest=1`
is already set) and needs no `txindex` and no access to the block files. It authenticates with its own `rpcauth` user,
given in its config file (electrs accepts a password only there, see its
[config.md](https://github.com/romanz/electrs/blob/master/doc/config.md)), restricted by `rpcwhitelist` to the methods
it calls. A regtest trial of the same version recorded them: `getblockchaininfo`, `getmempoolinfo`, `getrawmempool`,
`getmempoolentry`, `getrawtransaction`; over REST it read `block`, `blockpart`, `spenttxouts`, `headers`,
`blockhashbyheight`, and `chaininfo`. Since the sync service has no RPC access of its own, electrs also passes on its
calls: `estimatesmartfee` (for `blockchain.estimatefee`) and `sendrawtransaction` (for
`blockchain.transaction.broadcast`) belong into its `rpcwhitelist` as well; `getrawtransaction` (verbose transactions,
the lag measurement) is already in it. The measurement before production fixes the list (acceptance below). The REST
interface has no
authentication of its own and serves only public chain data. Version: romanz/electrs v0.12.1, as on dfxnode; the
regtest of wallet-api builds the same tag. electrs 0.12 needs Bitcoin Core 31 or newer (`rest/blockpart`).

**Lessons of the Esplora instance, built in.**

- **Fixed bitcoind address.** electrs resolves its daemon address once at start and stays on a stale IP after a
  bitcoind restart with a new address (two episodes, 5 days unnoticed; alarm `electrs-daemon-unreachable`). The VM
  `electrs` reaches the node at a fixed address inside dfxnode, set in the infrastructure repository, that stays the
  same when the VM or the node restarts; if the node is down, electrs fails at the same address and catches up once it
  is back. A metric alarm on the
  index lag covers a stalled index; the log alarm does not reach these hosts.
- **No restart during compaction.** A restart during the compaction of the initial index starts it over. The
  container has a long stop timeout and no automatic deploy, and the rollout plan forbids restarts of container, VM,
  and node until the compaction is finished.
- **Measured memory limit.** The Esplora index ran into a 10 GiB limit three times (OOM). The process limit is set from
  the measured peak of the first build plus margin, with an OOM alarm.

**Reuse from the infrastructure repository** (paths there): start parameters and limits of the parked mainnet electrs
stack (commit `f12b3469e`: stop timeout 2 minutes, `nofile` 131072, pids limit, healthcheck with a long start period,
non-blocking logs, Prometheus address); the lean electrs service of the STG regtest stack (small memory and CPU limits,
RPC import, healthcheck); the host disk alarms. The log alarm `electrs-daemon-unreachable` is replaced by metric
alarms, since logs of these hosts do not reach the central log store.

**Reachability.** The sync service reaches the Electrum port of the index through the existing tunnel (one port, no
second one for the node); no other container, no public host name, no route from the wallet-api container, no access
from clients. electrs listens only on an address inside dfxnode that the tunnel reaches, never on a public interface;
the address is set in the infrastructure repository.

**No Bitcoin Core RPC for the sync service.** The sync service has no `rpcauth` user and no route to the node's RPC
port; tip, fees, and broadcast come over Electrum (owner decision of 2026-12-01).

**How the sync service uses Electrum** (Electrum protocol 1.4,
[methods](https://electrum-protocol.readthedocs.io/en/latest/protocol-methods.html)).

- **Scripthashes.** Every watched address becomes the Electrum scripthash (SHA-256 of the output script, byte-reversed,
  hex). The sync service keeps three TCP connections per blockchain (each `server.version`, then `server.ping` as
  keep-alive), and reconnects each with backoff: `chain` for the tip, the fees, the broadcasts, and the control
  request; `addresses` for the confirmed addresses; `probe` for the reads of addresses on probation. After a reconnect
  `addresses` subscribes its scripthashes again and compares the status hashes.
- **New payments.** `blockchain.scripthash.subscribe` on `addresses` for every confirmed address (synced, and its
  subscription taken since its last failure). An address on probation (never synced, or sent back) or in quarantine is
  not subscribed: it is read on `probe` and subscribed once it is confirmed (sync-service.md, "Confirmed and on
  probation", "Quarantine"). A notification (new status hash)
  triggers `blockchain.scripthash.get_history` (confirmed with height, mempool with height 0 or -1) and
  `blockchain.scripthash.listunspent`; the rows of `btc_address_transaction`, `btc_utxo`, and `btc_transaction` are
  updated in one database transaction.
- **Transactions and times.** `blockchain.transaction.get` gives the raw transaction (also the previous transactions for
  the PSBT's `nonWitnessUtxo`); `blockchain.block.header` gives the 80-byte header with the block time, cached per
  height.
- **Tip and reorgs.** The tip of the index from `blockchain.headers.subscribe` (with notifications), checked every 5 s.
  On a new tip the sync service compares the stored block hashes of the last blocks (`btc_block`) with the headers; on
  a mismatch it rolls back the rows above the fork point and reads the histories of the affected scripthashes again.
  The node height is measured through electrs (2.2, coinbase `confirmations`); more than 2 blocks of lag make the sync
  service's `/health` `degraded` and the endpoints answer `complete: false`.
- **Gap-limit scan in the sync service.** The device registers the public account descriptors of its wallet once
  (BIP-84 receive `/0/*` and change `/1/*`; no private key), stored on the customer-data host. The sync service derives
  the addresses, reads them (first on probation, subscribed once confirmed), and keeps the gap limit (20 unused
  addresses after the last used one per chain, configurable): when an address within the last 20 gets a history, it
  derives the next ones, which are read and subscribed the same way. The
  device no longer sends address lists; its own discovery becomes a check against wallet-api's answer.
- **Fees and broadcast.** `blockchain.estimatefee` for the targets of today's fee choices (BTC/kvB, -1 for none),
  converted to sat/vB; `blockchain.transaction.broadcast` from `btc_outgoing_transaction`, with "already in the
  mempool" and "already in the chain" counted as broadcast. electrs passes both on to its node. The scripthash
  notifications then confirm the payment.

**Customer-data rule for the Bitcoin Electrum path (D5, decided, final version of 2026-12-01).** It covers this path
only; EVM is D2 (2.5). dfxnode is DFX's internal, secured infrastructure; the scripthashes of customer addresses may
go to the index there. The index runs on dfxnode next to the node, and the sync service on the customer-data host
reaches it through the existing tunnel; no customer-data rule beyond this one applies to that path (its network limits
are under "Reachability").
The broadcast carries a signed customer transaction through electrs to the node, the same node on dfxnode that the DFX
API's own payouts reach directly; this is decided with D6.

**Alarms for both sides.** dfxnode: disk of the host above 80 % (warning) and 90 % (critical); index size over 120 GB,
electrs not answering for 5 minutes, the Electrum tip more than 3 blocks behind the node for 15 minutes, a stalled
index, and an OOM of electrs. Customer-data host: disk above 80 % and 90 %; the sync service container not running for
5 minutes, restarting, or killed by OOM; later its lag from `sync_job_state`. All as metrics. If
space runs short on the node host during the build, Bitcoin Core is protected first: the build is stopped and
repeated; Bitcoin Core is never pruned and `txindex` is never dropped (the DFX API relies on the node).

**Measurement before production.** The build records duration, peak memory and CPU, and the index size before and
after compaction; 7 days of operation record lag, answer times of `blockchain.scripthash.get_history`, `listunspent`,
and `blockchain.transaction.get` for an address with a long history, memory, OOM, restarts, and the RPC and REST
methods electrs calls on its node. Acceptance: 7 days
without OOM and without restart, tip lag at most 1 block, p95 of each of the three queries under 1 s, the memory limit
set from the measured peak, and the `rpcwhitelist` of electrs equal to the measured method list plus the methods it
passes on for the sync service (`estimatesmartfee`, `sendrawtransaction`; step 6 does not broadcast on `prd` before
the acceptance, so `sendrawtransaction` is not in the measured list).

**STG and other environments: recommendation.** STG also gets an Electrum index: a small romanz/electrs for regtest
next to the existing regtest node (the lean limits of the regtest stack), and the existing regtest Esplora stays for
its other consumers. Reasons: the sync service keeps a single chain implementation, so STG tests exactly the code path
of PRD, including subscriptions and reorgs (regtest reorgs are easy to provoke); an Esplora adapter would be a second
code path that runs only on STG and is never tested against PRD's server; and a regtest index is tiny and builds in
seconds. LOC runs the same two containers (regtest node and romanz/electrs) in the wallet-api compose file for
integration tests. The regtest node of STG stays the named exception of the infrastructure policy (play money, no
customer data).

**Guard.** On `prd` the sync service refuses to start when its Bitcoin chain endpoints are not DFX's own (it has no list
of public servers and no fallback).

**Ways not taken.** An Electrum index on the customer-data host (no node and no index there), a pruned node on the
customer-data host for fees and broadcast (same reason), and matching BIP 158 block filters in the sync service (not
needed once public addresses may leave the customer-data host). A full Esplora index (about 2 TB) and light-mode
Esplora (about 1.2 TB history) do not fit the node host's disk. Matching blocks in the sync service (b2) and a
watch-only wallet in the node (b1) were evaluated as well; b1 would need wallet RPC at the production node. The older
electrs node of older migration documents is not valid any more; its index is not used.

### 2.3 Tables

| Table                      | Key                                                                         | Columns (main)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Written by                                                                    |
| -------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `sync_job_state`           | `job`                                                                       | `last_run_at`, `last_success_at`, `last_error`, `lag_seconds`                                                                                                                                                                                                                                                                                                                                                                                                                                                | sync                                                                          |
| `btc_chain_tip`            | `blockchain`                                                                | `height`, `hash` (tip of the Electrum index), `node_height` (its node, measured through electrs; null when unknown), `synced_at`                                                                                                                                                                                                                                                                                                                                                                             | sync                                                                          |
| `btc_block`                | `blockchain`, `height`                                                      | `hash`, `time` (header cache per height; reference for reorg detection)                                                                                                                                                                                                                                                                                                                                                                                                                                      | sync                                                                          |
| `btc_fee_estimate`         | `blockchain`                                                                | `estimates` (jsonb, target blocks → sat/vB), `mempool_histogram` (jsonb, the top 4,000,000 vB of Electrum `mempool.get_fee_histogram` as `[feeRate, vsize]` pairs, highest rate first; null when the server refuses the method or answers something malformed; added by migration `FeeHistogram1799200000000`), `synced_at`                                                                                                                                                                                  | sync                                                                          |
| `btc_wallet_descriptor`    | `id`; unique `blockchain`, `descriptor`; unique `blockchain`, `account_key` | `wallet_account_id`, `descriptor` (public account descriptor, receive and change: BIP-84 for the DFX Web Wallet's own wallet; BIP-84/86/49/44, one of each, for an imported seed), `encrypted_secret_id` (the imported seed in `encrypted_secret`; null for the DFX Web Wallet's own wallet), `account_key` (chain code and public key of the account key, hex), `gap_limit`, `next_receive_index`, `next_change_index`, `scanned_at`                                                                        | api inserts; sync advances the indexes                                        |
| `btc_watched_address`      | `blockchain`, `address`                                                     | `wallet_account_id`, `descriptor_id`, `chain` (0 receive, 1 change), `derivation_index`, `scripthash`, `first_requested_at`, `last_requested_at` (api or sync); `electrum_status`, `synced_at`, `synced_tip_height`, confirmed and unconfirmed balance, `status`, `last_error`, `failed_attempts`, `next_retry_at` (sync; the last two are the quarantine)                                                                                                                                                   | sync derives; sync syncs                                                      |
| `btc_address_request`      | `blockchain`, `wallet_account_id`, `address`                                | `first_requested_at`, `last_requested_at` (one row per account and address it asked for; the address is answered to that account only once synced after `first_requested_at`)                                                                                                                                                                                                                                                                                                                                | api inserts and renews; sync deletes expired                                  |
| `btc_address_owner`        | `blockchain`, `address`                                                     | `wallet_account_id` (the account whose submit of a signed spend from the address passed the signature check first; prepare spends the address only for it), `created_at`; kept when the sync service stops watching the address; migration `ProvenAddressOwner1798480000000` deleted the owner rows of the earlier first-request rule unless a transaction of their account that spends from the address has the status `broadcast` or `confirmed` (statuses that follow the txid, see docs/sync-service.md) | api inserts once; nobody changes or deletes it (only with its wallet account) |
| `btc_probe_turn`           | `blockchain`, `wallet_account_id`                                           | `taken_at` (the time the probe last read an address on probation on that account's turn; within a turn the accounts are taken by when their turn came due, the request or this time if later); not readable by wallet-api                                                                                                                                                                                                                                                                                    | sync only (goes with its wallet account)                                      |
| `btc_transaction`          | `blockchain`, `txid`                                                        | `raw_hex` (without witness), `block_height`, `block_hash`, `block_time`, `fee`, `vsize`, `status` (`mempool`, `confirmed`, `dropped`), `synced_at`                                                                                                                                                                                                                                                                                                                                                           | sync                                                                          |
| `btc_address_transaction`  | `blockchain`, `address`, `txid`                                             | `received`, `sent` (sats, for this address), `block_height`, `block_time`                                                                                                                                                                                                                                                                                                                                                                                                                                    | sync                                                                          |
| `btc_utxo`                 | `blockchain`, `txid`, `vout`                                                | `address`, `value`, `script`, `block_height` (null in the mempool), `spent_by_txid`, `synced_at`                                                                                                                                                                                                                                                                                                                                                                                                             | sync                                                                          |
| `btc_outgoing_transaction` | `id`; unique `prepare_id`                                                   | `prepare_id`, `wallet_account_id`, `raw_hex`, `inputs` (the reserved outpoints), `amount`, `fee`, `destination`, `status` (`queued`, `broadcast`, `rejected`, `failed`, `confirmed`), `attempts`, `next_attempt_at`, `last_error`, `broadcast_at`, `confirmed_at`, `block_height`, `created_at`, `updated_at`                                                                                                                                                                                                | api inserts; sync updates the status                                          |
| `price_quote`              | `asset`, `currency`                                                         | `price`, `source_time`, `synced_at`, `simulated`                                                                                                                                                                                                                                                                                                                                                                                                                                                             | sync                                                                          |
| `price_point`              | `asset`, `currency`, `resolution`, `time`                                   | `price`, `synced_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | sync                                                                          |
| `price_tick`               | `asset`, `currency`, `time`                                                 | `price`, `synced_at` (insert only, kept for good; added after step 4)                                                                                                                                                                                                                                                                                                                                                                                                                                        | sync                                                                          |
| `external_lookup`          | `kind`, `key`                                                               | `status` (`pending`, `resolved`, `not_found`, `failed`), `result` (jsonb), `error_code`, `requested_at`, `resolved_at`, `expires_at`, `request_count`                                                                                                                                                                                                                                                                                                                                                        | api requests; sync resolves                                                   |

Existing tables stay as they are: `wallet_account`, `passkey_credential`, `passkey_challenge`, `passkey_address`,
`passkey_diagnostic`, `bitcoin_prepared_payment`. Inserts by unauthenticated routes into `btc_watched_address` and
`external_lookup` get limits like today's challenge limits (per client, per network, per-purpose pool), so the tables
cannot be filled from outside.

### 2.4 Steps

Each step is one pull request, unless named otherwise. A step leaves every environment working and
`npm run check:architecture` passing: it removes the entries of the violations it fixes from
`test/architecture/known-violations.ts` (the check fails otherwise), and it adds none. Client pull requests of a step
are opened together with it and released after it.

| Step | Repository                   | Pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Removes             |
| ---- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| 0    | wallet-api, packages, app    | This change: the rule, its checks with today's violations as known entries, this document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | -                   |
| 1    | wallet-api                   | Sync service skeleton: `src/sync/` with its own entry and job runner, `sync_job_state`, the two database roles, a second container in `docker-compose.yml`, the start command in the image. No endpoint changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | -                   |
| 1a   | DFXServer/server             | The sync container in each environment; the provider settings move to it; the PRD compose takes CoinGecko only through the sync service; the wallet-api container loses its route out (applied after step 9).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | -                   |
| 1b   | DFXServer/server             | DFX's own Electrum index for PRD (2.2): romanz/electrs v0.12.1 in the VM `electrs` on dfxnode (DFXServer/server#3736), Electrum only on an address inside dfxnode, reached from the customer-data host through the existing tunnel; its own `rpcauth` user with an `rpcwhitelist` that includes `estimatesmartfee` and `sendrawtransaction` for the calls it passes on; no RPC user for the sync service; disk alarms and lag, OOM and size alarms, the measurement protocol with the acceptance criteria. On STG a small romanz/electrs for regtest next to the regtest node.                                                                                                                         | -                   |
| 2    | wallet-api                   | Bitcoin chain sync over Electrum only (2.2): connection manager with reconnect and resubscribe, tip and headers, the node height through electrs, fees (`blockchain.estimatefee`), scripthash subscriptions, history and UTXO ingestion, header cache, reorg rollback, gap-limit derivation from stored descriptors; tables `btc_wallet_descriptor`, `btc_chain_tip`, `btc_fee_estimate`, `btc_block`, `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo`; `/health` `degraded` while the index lags; the `prd` guard. Integration tests against a regtest node and romanz/electrs v0.12.1 in compose (subscriptions, reorgs, gap limit, broadcast). Endpoints unchanged. | -                   |
| 3    | wallet-api (+ packages, app) | Read routes from the database: `account`, `fees`, and the public Esplora paths. New route to register the public account descriptors (once per wallet); `account` answers from the descriptor's addresses. Answers carry `syncedAt` and `complete`. packages: the new fields and the descriptor registration in `@dfx.swiss/core` and `@dfx.swiss/wallet` (export of the public account descriptors from the key ring); app: registers the descriptors once, a "syncing" state on the wallet card.                                                                                                                                                                                                     | E1, E2, E5, E6      |
| 4    | wallet-api                   | Price sync (`price_quote`, `price_point`; later `price_tick`), `prices` and `prices/btc/history` from the database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | E10, E11            |
| 5    | wallet-api                   | `balance-history` from the database (needs 3 and 4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | E9                  |
| 6    | wallet-api (+ packages, app) | Sending through the database: `prepare` from `btc_utxo` and `btc_transaction` with reservation, `submit` into `btc_outgoing_transaction`, the broadcaster over Electrum `blockchain.transaction.broadcast`, status in `account`; `POST esplora/:blockchain/tx` removed. packages: `BitcoinSend` handles `queued`; app: shows a queued payment.                                                                                                                                                                                                                                                                                                                                                         | E3, E7, E8          |
| 7a   | wallet-api                   | Lookups switched off until their sync exists: LNURL, Lightning address, ENS forward and reverse answer 403 `LookupDisabled` (`walletLookups` per environment). `SafeFetchService` keeps no user in the API process; step 9 moves it with `src/outbound/` into the sync service.                                                                                                                                                                                                                                                                                                                                                                                                                        | E12 to E15          |
| 7b   | wallet-api                   | Lookups through `external_lookup`: the sync service resolves LNURL, Lightning address, ENS forward and reverse with the SSRF checks of `SafeFetchService`; the routes answer from the table, and `walletLookups` may be switched on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | -                   |
| 8    | wallet-api                   | EVM JSON-RPC passthrough removed (EVM behind `walletFamilies.evm`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | E4                  |
| 9    | wallet-api                   | The API process without a network client: `src/outbound/` moves to `src/sync/`, `OutboundModule` leaves `AppModule`, `ProxyService` keeps no outbound code. The known-violation lists of wallet-api are empty and removed; the architecture checks stay a heavy run outside the CI.                                                                                                                                                                                                                                                                                                                                                                                                                    | the static findings |
| 10   | packages                     | `@dfx.swiss/wallet` without other data paths: `EsploraClient`, `DfxData`, `PricePolicy`, `Blocklists.refresh` over `WalletDataApi`, and `PasskeyAuth` removed or rebuilt on `WalletApi`; `WalletDataApi`/`EsploraApi` and `PasskeyApi` of `@dfx.swiss/core` removed after their last user. Breaking change, new version.                                                                                                                                                                                                                                                                                                                                                                               | C1 to C6            |
| 11   | app                          | Pin the release of step 10; no other change expected, since the app's wallet already uses only `WalletApi`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | -                   |

**Pull requests of the steps.** Steps 1, 2, and 6 are merged (#33, #34, #47), and so are steps 3, 4, 5, 7a, and 8
in one pull request, #48 (below). Steps 7b, 9, 10, and 11 are open. The wallet-api part of the Spark task (D1) is #38.

**Step 6 and step 3, shared tables.** Step 6 was built on step 2 next to step 3. It adds only
`btc_outgoing_transaction` (migration `1797000600000-BitcoinOutgoing`; step 3 adds none, step 4 uses `1798000000000`)
and reads the tables of step 2 as they are. It writes `btc_watched_address` the way step 3 does
(`INSERT ... ON CONFLICT DO UPDATE SET last_requested_at`), within the grants of step 2. Sending has its own files
(`src/bitcoin/bitcoin-send.*`). With both steps `BitcoinService` is gone: `account`, `fees`, and `descriptor` are in
`BitcoinController` over `ChainService`, `prepare` and `submit` in `BitcoinSendController`. `account` answers
`outgoing`, the account's transactions of the outbox (`BitcoinSendService.outgoing`), and its `utxos` leave the inputs
of `queued` and `broadcast` transactions out until the chain sync shows the spend (`btc_utxo.spent_by_txid`); the
balance stays the chain's. Sending resolves the blockchain with `chainNetwork` of step 3 (a known network of the
environment, README.md "Bitcoin networks", else 404 `EsploraNotConfigured`) and decodes the spending addresses with
`decodeWalletAddresses`; a known network the sync service does not sync has no tip row and answers 503
`ChainSyncStale`.

**Steps 3, 4, 5, 7a, and 8 in one pull request** (owner decision of 2026-12-02, so that the remaining steps are
released once and one merge does not put the others in conflict): their pull requests #43, #42, #46, #44, and #45 are
joined in one pull request against `develop`; together they leave no endpoint violation in
`test/architecture/known-violations.ts`.

Steps 1b, 4, 7, 8, and 10 do not depend on each other or on 2 and 3, and can run in parallel. Step 5 needs 3 and 4;
step 6 needs 2 and 3; step 9 needs 3 to 8 (of step 7 only 7a). On `prd`, steps 3 and 6 go live only with 1b measured
and accepted (2.2) and the sync service at the tip.

### 2.5 Decisions

- **D3 Bitcoin chain source (decided 2026-12-01, final version of the day).** For Bitcoin PRD uses DFX's own Electrum
  index (romanz/electrs v0.12.1 on dfxnode next to DFX's Bitcoin node) and nothing else: tip, headers, addresses,
  transactions, fees, and broadcast over the Electrum protocol (2.2), reached only by the sync service; no RPC access of
  the sync service to Bitcoin Core, no external provider for Bitcoin, mempool.space dropped, no Esplora. STG gets a small
  Electrum index for regtest. Prices stay with CoinGecko, reached only by the sync service.
- **D1 Spark (decided 2026-12-01).** No exception. Spark is merged (packages#275) and stays switched off by its switch
  `walletFamilies.spark` (`src/config/environments/<env>.ts`) until it follows the rule. A task of its own completes it with low priority and makes it
  rule-conforming: its traffic runs through wallet-api and the sync service (requests and answers as rows; interactive
  signing rounds need a transport hook in the SDK) instead of from the device to the Spark operators and Breez. Until
  then the loader is known violation C7 in DFXswiss/packages; that task removes it. Only after that is Spark switched
  on, by a configuration pull request of its own on a person's explicit order (CONTRIBUTING.md, "Development and
  release workflow").
- **D5 Customer-data rule for the Bitcoin Electrum queries (decided 2026-12-01, final version of the day).** It covers
  the Bitcoin Electrum path only; EVM is D2. dfxnode is DFX's internal, secured infrastructure; addresses
  (scripthashes) may go there, with no further customer-data rule for that path. On `prd`, nodes and indexes run only on
  dfxnode; the customer-data host runs no node and no index, and on the chain side only the sync service. STG keeps its
  regtest node and gets a regtest Electrum index next to it (2.2). The index runs on dfxnode next to the node; the sync
  service reaches it through the existing tunnel (2.2). This replaces the earlier decisions of the day (index on the
  customer-data host; block filters matched there; a check item for the path).
- **D6 Bitcoin fees and broadcast (decided 2026-12-01).** The sync service gets fee estimates
  (`blockchain.estimatefee`) and broadcasts (`blockchain.transaction.broadcast`) through electrs; electrs passes the
  signed customer transaction on to its node on dfxnode, DFX's internal infrastructure (D5). The sync service has no RPC
  access to Bitcoin Core, no `rpcauth` user of its own, and no second forwarded port.
- **D4 DFX login (decided 2026-12-01, extended 2026-12-08 and 2026-12-30).** The DFX login for buy, sell, and swap is
  one of the two named exceptions of the rule, drawn narrowly: only the login, the app's existing buy and sell flows,
  since the owner's decision of 2026-12-08, so that the wallet offers this function completely, the banking
  orders of the fiat balance and their deposit instructions, placed through that login (deposit instructions, buy from
  the balance, sell into the balance, payout: exactly `GET /v1/fiat-balance/deposit`, `POST /v1/fiat-balance/buy`,
  `PUT /v1/fiat-balance/sell`, and `POST /v1/fiat-balance/payout`), and, since the owner's decision of 2026-12-30, the
  order of a swap through DFX (exactly `PUT /v1/swap/paymentInfos`, without `includeTx`). Wallet data, the fiat
  balances, their history, and the state of an order included, never reaches the wallet through the DFX API (the app
  never reads it there); it comes only from wallet-api, so C2 to C4 stay violations. With the owner's order of
  8 December 2026 the login also creates the read-only DFX history credential, which the app hands to wallet-api; the
  sync service reads the DFX business transactions and the fiat balances with it (README.md, "DFX history" and "Fiat
  balances").
- **D2 EVM (data source decided 2026-12-30).** The data source is an external RPC provider behind the sync service:
  only the sync service talks to it, and customer addresses and signed transactions may go to it for this purpose
  (architecture-rule.md, "EVM: the RPC provider is reached by the sync service only"). Which provider that is, is
  configuration of the sync service. EVM is behind its switch `walletFamilies.evm`
  (`src/config/environments/<env>.ts`). When it is switched on, it gets named endpoints over the database (balances,
  nonce, gas, token balances, receipts, sending through an outbox like Bitcoin), not a JSON-RPC passthrough.

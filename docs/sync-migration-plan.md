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
- **Chain source.** A `ChainSource` interface over DFX's Bitcoin Core node: REST for headers, blocks, BIP 158
  block filters, and mempool transactions; RPC for the tip, the mempool txid list, fee estimates, and broadcast
  (2.2). Matching against customer scripts happens only in the sync service. Nothing in wallet-api or in the clients
  depends on which servers answer.
- **Price source.** `PriceSource` behind `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` (CoinGecko today). Price
  requests name only the asset, the fiat currency, and the period; they carry no customer data. On `prd` the price
  source is reached by the sync service only, never by wallet-api.
- **Configuration.** Per blockchain the sync service gets one Bitcoin Core endpoint (REST and RPC) with
  the credentials of its own RPC user, set in the infrastructure repository; on `prd` only DFX's own servers (2.2).
  `ESPLORA_BASE_URLS` and `ESPLORA_REGTEST_URL` are dropped with the forwarding routes; `EVM_RPC_URLS`,
  `WALLET_PRICE_URL`, `WALLET_PRICE_HOSTS`, and `WALLET_PRICE_HISTORY_URL` move to the sync service. wallet-api gets the
  list of its blockchains per environment in `src/config/environments/<env>.ts`, like the wallet families, and stops
  reading these variables.
- **Health.** `sync_job_state` holds per job the last run, the last success, the last error, and the lag. wallet-api
  answers `syncedAt` from the data rows; the health route may report a stalled job from `sync_job_state` (a database
  read).

### 2.2 Chain source: public data from DFX's node, matched on the customer-data host

**Decisions (owner, 2026-12-01, final version of the day; they replace the Electrum and Esplora decisions of the same
day).** Two rules hold at once, without exception:

- No node and no index on the customer-data host. Everything that belongs to a node (Bitcoin Core, indexes) runs on
  DFX's node host.
- DFX's infrastructure rule on customer data: wallet addresses with customer assignment stay on the customer-data host;
  no other server receives them.

So the sync service on the customer-data host takes only public data from DFX's Bitcoin Core node, the same data for
every customer, and decides locally which of it concerns a customer. No scripthash, no address, and no query for a
single confirmed transaction goes to the node. There is no Electrum and no Esplora index anywhere.

**What the sync service reads from the node.** Over the existing restricted path to the node (one port, REST and RPC):

| Data                             | Interface                                                           | When                                                       |
| -------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| Tip, block headers               | RPC `getblockchaininfo`, REST `headers`                             | every 5 s                                                  |
| Block filters (BIP 158, `basic`) | REST `blockfilter/basic/<hash>`; the node sets `blockfilterindex=1` | every new block; once from the start of the passkey wallet |
| Blocks                           | REST `block/<hash>.bin`                                             | every new block, whole; ranges for a rescan (below)        |
| Mempool                          | RPC `getrawmempool` (txids), REST `tx/<txid>.bin`                   | every 5 s; every new transaction, not a selection          |
| Fee estimates                    | RPC `estimatesmartfee`                                              | every minute                                               |
| Broadcast                        | RPC `sendrawtransaction`                                            | per payment (D6)                                           |

Its own `rpcauth` user with `rpcwhitelist=getblockchaininfo,getrawmempool,estimatesmartfee,sendrawtransaction`; no
wallet method and no `getrawtransaction` (with the node's `txindex`, asking for one confirmed txid would show interest
in exactly that transaction). REST has no authentication and serves only public chain data.

**What the sync service decides locally.**

- **New blocks.** It fetches every new block whole and evaluates it against all customer scripts (outputs to them) and
  all customer UTXOs (inputs spending them). The block filter is only a check here: with many customers almost every
  block matches anyway (measurements below), and fetching every block reveals nothing.
- **Unconfirmed payments.** Every 5 s the txid list of the mempool, compared with the previous one; every new
  transaction fetched and checked locally against a hash set of customer scripts and UTXOs.
- **Rescans.** Only when scripts become known after the fact: the descriptors of existing wallets are registered (step
  3), the gap limit grows past a script that was already used, or the tables are lost. A wallet restored on a new device
  with the same passkey already has its history in the database. The sync service keeps the block filters from the
  start of the passkey wallet locally (public data; about 75 MB today, about 1.1 GB a year) and matches them locally
  from the wallet's birth block (creation of its `wallet_account`). Matching needs no request to the node.
- **Which blocks a rescan fetches.** The owner's instruction says: only the blocks with matches. That sends no address,
  but the set of fetched blocks is a trace: the scripts that occur in all fetched blocks of one wallet can be found on
  the node by intersection. Recommendation: while the range from the start of the passkey wallet is small (about 3,700
  blocks, 6.4 GB today; about 250 MB more a day), a rescan fetches every block from the birth block and uses the
  filters only to limit the evaluation to the matches; only above a limit (proposed: 20,000 blocks, about 35 GB) it
  fetches matches only, batched over all pending rescans and mixed with randomly chosen blocks. Owner decision open
  (D7).

**Measurements (2026-12-01, a throwaway VM with 4 vCPU, public data only).**

- **Size of the filter index.** 9,000 real mainnet filters fetched over BIP 157 (`getcfilters`) from public nodes that
  serve them, 1,000 each up to heights 200,000 to 880,000 in steps of 100,000 and up to the tip at 978,317. The latest
  1,000 average 20.6 kB and 7,828 elements; summed over the chain about 14 GB. Sources agree on the order:
  12.2 GiB for `indexes/blockfilter` on a mainnet node in 2026
  ([Delving Bitcoin](https://delvingbitcoin.org/t/reducing-bitcoin-full-node-storage-without-consensus-changes/2790)),
  9.4 GB in 2023
  ([Start9](https://community.start9.com/t/blockchain-size-is-suppose-be-roughly-523gb-but-its-taking-more-space-on-ssd/760)),
  about 4 GiB in 2019 ([release notes 0.19.0.1](https://bitcoin.org/en/release/v0.19.0.1)). Plan: about 15 GB on the
  node host.
- **Build time.** No current measurement found: about 2 h in 2020
  ([bitcoin#18222](https://github.com/bitcoin/bitcoin/issues/18222)), about 1 h in 2019
  ([Trezor](https://blog.trezor.io/bip158-compact-block-filters-9b813b07a878)); the chain has about doubled since, and
  the index reads every block and its undo data. Expected: a few hours, in the background while the node answers
  ([review club](https://bitcoincore.reviews/15845)). Step 1b measures it.
- **Matching cost** (`MatchAny` of btcd `gcs`, one core, the latest 1,000 real filters): 40 scripts (one wallet)
  0.15 ms per filter; 1,000 scripts 0.22 ms; 10,000 scripts 0.52 ms; 100,000 scripts 1.95 ms; 1,000,000 scripts 8.6 ms;
  2,500,000 scripts 10.9 ms. Filters with a false match: 0, 2, 21, 199, 831, and 981 of 1,000. A new block thus costs
  about 11 ms even with millions of scripts; one wallet's rescan over the filters since the start of the passkey wallet
  takes about 0.6 s, over the whole chain about 2.5 minutes on one core.
- **Blocks.** The 50 blocks up to height 978,300: 1.73 MB and about 4,000 transactions on average (about 6.7 per
  second).
- **Mempool.** Bitcoin Core 31.2 on regtest with `blockfilterindex=1`: `getrawmempool` took 2.0, 8.2, and 12.0 ms and returned 136, 544, and 816 kB at 2,000, 8,000, and 12,000 transactions, so about 1 ms and 68 kB per 1,000 transactions; one mempool transaction over REST 0.3 to 0.5 ms, one filter over REST 0.25 to 0.6 ms, `estimatesmartfee` under 1 ms. The mainnet mempool held 71,864 transactions on 2026-12-01 (public explorer), so one txid list costs about 72 ms and 4.9 MB. A round every 2 s would move 2.4 MB/s (about 210 GB a day) over the restricted path, every 5 s about 1 MB/s (about 85 GB a day), every 10 s about 0.5 MB/s. Planned: every 5 s. Bitcoin Core offers no RPC or REST call for only the new transactions; ZMQ (`sequence`) would, at about 3 kB/s, but needs another port through the restricted path (owner decision, not planned).
- **Latency of an unconfirmed payment.** The transaction's way to the node (Bitcoin Core announces new transactions to
  outbound peers every 2 s and to inbound peers every 5 s on average, per hop;
  [`net_processing.cpp`](https://github.com/bitcoin/bitcoin/blob/master/src/net_processing.cpp)), on average 2.5 s until
  the next mempool round (every 5 s), the round itself, and the database write; then the app's next read. Expected: a
  few seconds after the transaction reaches the node. A push over ZMQ would be faster but needs another port through
  the restricted path and is not planned.
- **Load on the node.** Once: building the filter index (reads all blocks and undo data, a few hours, in the
  background), about 15 GB of disk, and one restart of Bitcoin Core for the new configuration. Ongoing: one block and
  one filter every 10 minutes (about 250 MB a day), every mempool transaction once (about 250 MB a day), the mempool
  txid list every 5 s (about 72 ms and 4.9 MB at 72,000 transactions), fee estimates once a minute. Rescans read blocks from the birth block, today at most about 6.4 GB.

**Broadcast and the customer-data rule (D6).** The sync service sends the signed transaction with `sendrawtransaction`
to the node, without a customer ID, account, or IP address; the transaction is public afterwards. The infrastructure
rule's wording does not clearly cover this: it forbids any other server to receive wallet addresses with customer
assignment and requires proof that what leaves the customer-data host is free of customer data. The transaction
carries addresses but no assignment to a person; yet the node receives it from the sync service's login, so its inputs
are recognisable as a DFX customer's and the inputs of several payments of one wallet can be linked. The same flow
exists today for the DFX API's payouts. Proposal for a named exception, for both services: only `sendrawtransaction` of
fully signed transactions over the restricted path, no customer identifier, no RPC debug logging on the node, no
storage except the mempool. Until the owner decides, step 6 does not go live on `prd`.

**An index on the node host: would it justify an exception?** An Electrum or Esplora index on the node host would answer
per-address queries directly: no block downloads for rescans, push notifications per address, less CPU on the
customer-data host. Every one of these needs the scripthashes or addresses of customers on the node host, which is
exactly what the rule forbids, and the index keeps them as subscriptions and query patterns. The gains are small here:
all passkey wallets are younger than 2026-11-04, so rescans cover a few thousand blocks; a new block costs about 11 ms
of matching; unconfirmed payments show within seconds. No advantage justifies an exception; not planned.

**Lessons of the Esplora instance, kept.** Fixed address of the node: the restricted path ends at a fixed address that
does not change with a restart of VM, tunnel, or node. Measured limits: memory and CPU limits of the sync service from
the measurement of step 1b, with an OOM alarm. Alarms as metrics, since logs of these hosts do not reach the central
log store.

**Space and alarms.** Disk of both hosts above 80 % (warning) and 90 % (critical); the sync service's lag (last
evaluated block more than 2 behind the node's tip for 15 minutes), a stalled mempool round, and the node's filter
index not synced, as metrics without customer data.

**Measurement before production.** Step 1b records the filter index (build time, size, restart outage) and 7 days of
the sync service: lag, latency of test payments from sending to the database row (p50, p95), duration of a mempool
round and of a new block, a rescan of a test wallet, bytes per day over the restricted path, memory and CPU.
Acceptance: index synced; 7 days without OOM and without restart caused by errors; lag at most 1 block; unconfirmed test
payments p95 under 15 s; mempool round p95 under 1 s; no call outside the whitelist and no request for a single
confirmed transaction.

**STG and other environments.** The STG regtest node also sets `blockfilterindex=1`, so the sync service runs the same
code path as on `prd` (filters, whole blocks, mempool rounds; regtest reorgs are easy to provoke). LOC runs a regtest
node with `blockfilterindex=1` in the wallet-api compose file for integration tests. The regtest Esplora of STG stays
for its other consumers.

**Guard.** On `prd` the sync service refuses to start when its node endpoint is not DFX's own (no list of public
servers, no fallback).

**Ways not taken.** Electrum index on the customer-data host (owner: no node and no index there); Electrum or Esplora
index on the node host (customer scripthashes on the node host, above); a pruned node on the customer-data host for
fees and broadcast (no node there); a watch-only wallet in the node (customer addresses on the node host).

### 2.3 Tables

| Table                      | Key                                       | Columns (main)                                                                                                                                                                                                                                                 | Written by                             |
| -------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `sync_job_state`           | `job`                                     | `last_run_at`, `last_success_at`, `last_error`, `lag_seconds`                                                                                                                                                                                                  | sync                                   |
| `btc_chain_tip`            | `blockchain`                              | `height`, `hash`, `synced_at`                                                                                                                                                                                                                                  | sync                                   |
| `btc_fee_estimate`         | `blockchain`                              | `estimates` (jsonb, target blocks → sat/vB), `synced_at`                                                                                                                                                                                                       | sync                                   |
| `btc_wallet_descriptor`    | `id`; unique `blockchain`, `descriptor`   | `wallet_account_id`, `descriptor` (public BIP-84 account descriptor, receive and change), `gap_limit`, `next_receive_index`, `next_change_index`, `scanned_at`                                                                                                 | api inserts; sync advances the indexes |
| `btc_watched_address`      | `blockchain`, `address`                   | `wallet_account_id`, `descriptor_id`, `chain` (0 receive, 1 change), `derivation_index`, `script`, `first_requested_at`, `last_requested_at` (api or sync); `synced_at`, `synced_tip_height`, confirmed and unconfirmed balance, `status`, `last_error` (sync) | sync derives; sync syncs               |
| `btc_block_filter`         | `blockchain`, `height`                    | `block_hash`, `filter` (BIP 158 `basic`, public data), from the start of the passkey wallet                                                                                                                                                                    | sync                                   |
| `btc_transaction`          | `blockchain`, `txid`                      | `raw_hex` (without witness), `block_height`, `block_hash`, `block_time`, `fee`, `vsize`, `status` (`mempool`, `confirmed`, `dropped`), `synced_at`                                                                                                             | sync                                   |
| `btc_address_transaction`  | `blockchain`, `address`, `txid`           | `received`, `sent` (sats, for this address), `block_height`, `block_time`                                                                                                                                                                                      | sync                                   |
| `btc_utxo`                 | `blockchain`, `txid`, `vout`              | `address`, `value`, `script`, `block_height` (null in the mempool), `spent_by_txid`, `synced_at`                                                                                                                                                               | sync                                   |
| `btc_outgoing_transaction` | `id`; unique `blockchain`, `txid`         | `prepare_id`, `wallet_account_id`, `raw_hex`, `status` (`queued`, `broadcast`, `rejected`, `failed`, `confirmed`), `attempts`, `next_attempt_at`, `last_error`, `broadcast_at`, `confirmed_at`, `created_at`                                                   | api inserts; sync updates the status   |
| `price_quote`              | `asset`, `currency`                       | `price`, `source_time`, `synced_at`                                                                                                                                                                                                                            | sync                                   |
| `price_point`              | `asset`, `currency`, `resolution`, `time` | `price`                                                                                                                                                                                                                                                        | sync                                   |
| `external_lookup`          | `kind`, `key`                             | `status` (`pending`, `resolved`, `not_found`, `failed`), `result` (jsonb), `error_code`, `requested_at`, `resolved_at`, `expires_at`, `request_count`                                                                                                          | api requests; sync resolves            |

Existing tables stay as they are: `wallet_account`, `passkey_credential`, `passkey_challenge`, `passkey_address`,
`passkey_diagnostic`, `bitcoin_prepared_payment`. Inserts by unauthenticated routes into `btc_watched_address` and
`external_lookup` get limits like today's challenge limits (per client, per network, global cap), so the tables cannot
be filled from outside.

### 2.4 Steps

Each step is one pull request, unless named otherwise. A step leaves every environment working and
`npm run check:architecture` passing: it removes the entries of the violations it fixes from
`test/architecture/known-violations.ts` (the check fails otherwise), and it adds none. Client pull requests of a step
are opened together with it and released after it.

| Step | Repository                   | Pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Removes             |
| ---- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| 0    | wallet-api, packages, app    | This change: the rule, its checks with today's violations as known entries, this document.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | -                   |
| 1    | wallet-api                   | Sync service skeleton: `src/sync/` with its own entry and job runner, `sync_job_state`, the two database roles, a second container in `docker-compose.yml`, the start command in the image. No endpoint changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | -                   |
| 1a   | DFXServer/server             | The sync container in each environment; the provider settings move to it; the PRD compose takes CoinGecko only through the sync service; the wallet-api container loses its route out (applied after step 9).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | -                   |
| 1b   | DFXServer/server             | Chain source for PRD (2.2), as pull requests only, nothing live (DFXServer/server#3734): on the node host `blockfilterindex=1` and an `rpcauth` user for the sync service with `rpcwhitelist=getblockchaininfo,getrawmempool,estimatesmartfee,sendrawtransaction`; on the customer-data host a VM of its own for the sync service, without node and without index, reaching only the existing restricted path, with a named exception in the isolation policy; disk alarms and planned lag alarms; the measurement protocol with the acceptance criteria. On STG `blockfilterindex=1` on the regtest node.                                                                                    | -                   |
| 2    | wallet-api                   | Bitcoin chain sync from public node data (2.2): headers and tip with reorg rollback, every new block fetched and matched locally, mempool rounds every 5 s matched locally, local BIP 158 filters from the start of the passkey wallet, rescans from the birth block, gap-limit derivation from stored descriptors, fees from `estimatesmartfee`; tables `btc_wallet_descriptor`, `btc_chain_tip`, `btc_fee_estimate`, `btc_block_filter`, `btc_watched_address`, `btc_transaction`, `btc_address_transaction`, `btc_utxo`; the `prd` guard. Integration tests against a regtest node with `blockfilterindex=1` in compose (blocks, mempool, reorgs, gap limit, rescan). Endpoints unchanged. | -                   |
| 3    | wallet-api (+ packages, app) | Read routes from the database: `account`, `fees`, and the public Esplora paths. New route to register the public account descriptors (once per wallet); `account` answers from the descriptor's addresses. Answers carry `syncedAt` and `complete`. packages: the new fields and the descriptor registration in `@dfx.swiss/core` and `@dfx.swiss/wallet` (export of the public account descriptors from the key ring); app: registers the descriptors once, a "syncing" state on the wallet card.                                                                                                                                                                                            | E1, E2, E5, E6      |
| 4    | wallet-api                   | Price sync (`price_quote`, `price_point`), `prices` and `prices/btc/history` from the database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | E10, E11            |
| 5    | wallet-api                   | `balance-history` from the database (needs 3 and 4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | E9                  |
| 6    | wallet-api (+ packages, app) | Sending through the database: `prepare` from `btc_utxo` and `btc_transaction` with reservation, `submit` into `btc_outgoing_transaction`, the broadcaster over Core RPC `sendrawtransaction`, status in `account`; `POST esplora/:blockchain/tx` removed. packages: `BitcoinSend` handles `queued`; app: shows a queued payment.                                                                                                                                                                                                                                                                                                                                                              | E3, E7, E8          |
| 7    | wallet-api                   | Lookups through `external_lookup`: LNURL, Lightning address, ENS forward and reverse; the SSRF checks of `SafeFetchService` move into the sync service.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | E12 to E15          |
| 8    | wallet-api                   | EVM JSON-RPC passthrough removed (EVM is off everywhere).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | E4                  |
| 9    | wallet-api                   | The API process without a network client: `src/outbound/` moves to `src/sync/`, `OutboundModule` leaves `AppModule`, `ProxyService` keeps no outbound code. The known-violation lists of wallet-api are empty and removed; the architecture checks become part of `npm test`.                                                                                                                                                                                                                                                                                                                                                                                                                 | the static findings |
| 10   | packages                     | `@dfx.swiss/wallet` without other data paths: `EsploraClient`, `DfxData`, `PricePolicy`, `Blocklists.refresh` over `WalletDataApi`, and `PasskeyAuth` removed or rebuilt on `WalletApi`; `WalletDataApi`/`EsploraApi` and `PasskeyApi` of `@dfx.swiss/core` removed after their last user. Breaking change, new version.                                                                                                                                                                                                                                                                                                                                                                      | C1 to C6            |
| 11   | app                          | Pin the release of step 10; no other change expected, since the app's wallet already uses only `WalletApi`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | -                   |

Steps 1b, 4, 7, 8, and 10 do not depend on each other or on 2 and 3, and can run in parallel. Step 5 needs 3 and 4;
step 6 needs 2 and 3; step 9 needs 3 to 8. On `prd`, steps 3 and 6 go live only with 1b measured and accepted (2.2)
and the sync service at the tip; step 6 also needs D6.

### 2.5 Decisions

- **D3 Chain source (decided 2026-12-01, final version of the day).** PRD takes only public data from DFX's Bitcoin
  Core node (headers, blocks, BIP 158 filters, mempool, fee estimates) and matches customer scripts on the
  customer-data host (2.2); no index anywhere, no external provider, mempool.space dropped, no Electrum, no Esplora.
  STG sets `blockfilterindex=1` on its regtest node. Prices stay with CoinGecko, reached only by the sync service.
- **D1 Spark (decided 2026-12-01).** No exception. Spark is merged (packages#275) and switched off by configuration
  (the `spark` family is `false` in every environment). A task of its own completes it with low priority and makes it
  rule-conforming: its traffic runs through wallet-api and the sync service (requests and answers as rows; interactive
  signing rounds need a transport hook in the SDK) instead of from the device to the Spark operators and Breez. Until
  then the loader is known violation C7 in DFXswiss/packages; that task removes it and only then switches Spark on.
- **D5 Customer data and nodes (decided 2026-12-01, final version of the day).** No node and no index on the
  customer-data host; everything that belongs to a node runs on the node host. No extension of the infrastructure
  rule: no scripthash, no address, and no query for a single confirmed transaction goes to the node; the sync
  service matches locally (2.2). This replaces the earlier decisions of the day (an Electrum index on the
  customer-data host, and fees and broadcast through a pruned node there).
- **D4 DFX login (decided 2026-12-01).** The DFX login for buy and sell is the one named exception of the rule, drawn
  narrowly: only the login and the app's existing buy and sell flows. Wallet data never comes through the DFX API, so
  C2 to C4 stay violations.

Open:

- **D6 Broadcast of signed customer transactions.** `sendrawtransaction` to the node carries a signed transaction
  without customer identifier; the infrastructure rule's wording does not clearly cover it (2.2), the same as the
  DFX API's payouts today. The owner decides on a named exception for both; until then step 6 does not go live on
  `prd`.
- **D7 Blocks fetched by a rescan.** Every block from the wallet's birth block up to a limit (proposed 20,000
  blocks), above it only matching blocks, batched and mixed with random blocks; or only matching blocks always, as
  instructed, with the intersection trace described in 2.2.
- **D2 EVM.** EVM is off everywhere. When it is switched on, it gets named endpoints (balances, nonce, gas, token
  balances, receipts, sending through an outbox like Bitcoin), not a JSON-RPC passthrough.

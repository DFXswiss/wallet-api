# Wallet API

Wallet logic, data preparation, and calculations belong in this service.
[DFXswiss/app](https://github.com/DFXswiss/app) stays a thin client. Device steps are named below; there is no
exception for Spark.

## Architecture rule (binding)

**Every endpoint of wallet-api reads and writes only the database of wallet-api. No endpoint reaches an external
service or another program while it answers a request. Only a separate sync service talks to providers and other
programs, and the passkey wallet talks to wallet-api only.**

The rule, its reasons, and its checks are in [docs/architecture-rule.md](docs/architecture-rule.md). It takes
precedence over every other section of this README. Some sections below still describe endpoints that call Esplora,
a price source, an EVM node, or LNURL servers themselves; they describe today's code, which breaks the rule, and change
with the migration in [docs/sync-migration-plan.md](docs/sync-migration-plan.md). There is no exception for Spark: its
routes (section "Spark") answer from this database only, the Breez SDK runs in the sync service, and Spark stays
switched off by configuration until it is accepted. LNURL and Lightning-address lookups go through this service, which
answers from its database; only the sync service contacts the LNURL servers.
`npm run check:architecture` checks the rule and is required before every merge.

## Where the logic lives

The app shows what this API returns and sends the user's intent back. It does not talk to a chain node.

For Bitcoin and EVM, this service prepares balances, prices, fees, input selection, destination checks, history, and
the unsigned payment. A screen that needs one of those numbers receives it from this API. An endpoint that does not
exist yet is not a reason to put that work in the app.

The device holds the seed, derives an address from that seed, signs the WebAuthn challenge, and signs the unsigned
payment. It returns the signed payment. For Bitcoin and EVM, submitting that payment belongs in this service.

Spark is merged and switched off by configuration. This service does not read `WALLET_BREEZ_API_KEY`, and the seed
never reaches this process. Spark is completed rule-conforming: the device signs, but its network traffic (preparing,
submitting, balance, history) runs through this service and the sync service, not from the device to the Spark
operators or to Breez. This service may store the Spark address and return destination checks and prices from its
database. LNURL and Lightning-address lookups go through this service, which answers from its database; only the sync
service contacts the LNURL servers. The payment after that lookup follows the Bitcoin rule or the Spark rule above.

Wallet API is the public, non-custodial wallet HTTP API. It stores passkey credentials, one-time WebAuthn challenges,
wallet addresses, diagnostics, and prepared Bitcoin payments (unsigned PSBT, inputs with their wallet addresses,
outputs, amount, fee, txid) in a Postgres database owned by this service. A wallet session issued by this API is a
session for Wallet API only; it is not a customer session or a token for any other service.

The seed and the passkey private key never reach this process. Registration stores the COSE public key, the WebAuthn
credential id, the user handle, backup eligibility, the backup flag, the AAGUID, and the transports.

Buy, sell, KYC, swaps, banking, and related customer account flows are outside this repository. There are no claim,
link, or account-merge endpoints.

## Requirements

- Node.js `>=24.0.0 <25`
- Postgres 16

## Configuration

Required variables:

- `ENVIRONMENT`: one of `prd`, `stg`, `dev`, or `loc`. Missing or unknown values stop boot.
- `DATABASE_URL`: the connection URL for this service's Postgres database.
- `WALLET_SESSION_SECRET`: the HMAC secret for wallet session JWTs, at least 32 characters.

Optional variables:

- `PORT`: listening port, default `3000`.
- `PASSKEY_RP_ID` and `PASSKEY_ORIGIN`: the WebAuthn relying party pair. Passkey routes return 503 until it is valid.
- `ESPLORA_BASE_URLS`: a JSON object mapping a blockchain id to an HTTPS origin. A `BitcoinRegtest` key stops boot in
  every environment; regtest has its own variable below.
- `ESPLORA_REGTEST_URL`: the Esplora upstream for the blockchain id `BitcoinRegtest`, and its only source. The value
  is an `http:` or `https:` origin with no path other than `/`, no credentials, no query, and no fragment, for example
  `http://regtest-esplora.example:3000`. It is accepted on `stg`, `dev`, and `loc`; an invalid value stops boot. On
  `prd`, setting it stops boot, and `BitcoinRegtest` always answers 404 `EsploraNotConfigured`. While it is unset,
  `BitcoinRegtest` answers 404 `EsploraNotConfigured`, and a `BitcoinRegtest` key in `ESPLORA_BASE_URLS` is never
  used. `BitcoinRegtest` belongs to the `bitcoin` family like every Esplora blockchain id: while `bitcoin` is off it
  answers 403 `WalletFamilyDisabled` before any of these checks. Path, query, and transaction checks are the same as
  for `ESPLORA_BASE_URLS`.
- `EVM_RPC_URLS`: a JSON object mapping a chain id string to an HTTPS JSON-RPC URL.
- `WALLET_PRICE_URL`: an HTTPS price source URL. Prices return 503 while it is unset.
- `WALLET_PRICE_HOSTS`: comma-separated hosts permitted for `WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL`.
- `WALLET_PRICE_HISTORY_URL`: the HTTPS BTC price history source, a URL template with the placeholders `{currency}`
  (`chf`, `eur`, `usd`) and `{days}` (`1`, `7`, `30`, `365`, `max`), both required. Its host must be in
  `WALLET_PRICE_HOSTS`, like `WALLET_PRICE_URL`. The answer must have the CoinGecko `market_chart` shape, for example
  `https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}`. Price history and
  balance history return 503 `PriceSourceNotConfigured` while it is unset, lacks a placeholder, or names another host.

The HTTP server listens on `PORT` (default `3000`). Every public route has the path prefix `/v1/wallet`.

### Wallet families

Wallet API decides which chain families the passkey wallet offers. The app shows exactly what
`GET /v1/wallet/config` returns. The route needs no session:

```json
{ "families": { "bitcoin": true, "spark": false, "evm": false } }
```

Every family is always present, as `true` (offered) or `false` (not offered). There is no other field.

The switches are not environment variables. Each environment has its own file in this repository,
`src/config/environments/<env>.ts`, selected by `ENVIRONMENT`. The process reads the file at boot. Every file must
set `bitcoin`, `spark`, and `evm` to `true` or `false`. A missing switch, a value other than `true` or `false`, an
unknown family, or a missing or unknown `ENVIRONMENT` stops boot before the migrations run. Changing a switch needs a
reviewed pull request and a deploy. For the families, the deployment configuration only sets `ENVIRONMENT`.

| Environment (`ENVIRONMENT`) | `bitcoin` | `spark` | `evm`   |
| --------------------------- | --------- | ------- | ------- |
| `prd`                       | `true`    | `false` | `false` |
| `stg`                       | `true`    | `false` | `false` |
| `dev`                       | `true`    | `false` | `false` |
| `loc`                       | `true`    | `false` | `false` |

While a family is off, its routes answer 403 with code `WalletFamilyDisabled`. The refusal comes before validation,
lookups, database access, and outbound requests. `PUT /v1/wallet/addresses` checks the session first: without a valid
session it answers 401. After the session check, the refusal comes before body validation, lookups, database access,
and outbound requests. The `/v1/wallet/bitcoin/:blockchain/*` routes check the family first: while `bitcoin` is off
they answer 403 even without a session or with an invalid one, and no session lookup happens. The
`/v1/wallet/spark/*` routes do the same while `spark` is off. The body parsers run before any of these checks. On every route, a JSON (`application/json`) or form
(`application/x-www-form-urlencoded`) body that cannot be parsed is answered with 400, and one larger than 1 MB with 413
`PayloadTooLarge`. A body of any other content type, or without a content type, is not read by these parsers and gets
neither answer, whatever its size.
The routes per family:

- `bitcoin`: `GET /v1/wallet/esplora/:blockchain/*`,
  `PUT /v1/wallet/addresses` with chain `bitcoin`, and every `/v1/wallet/bitcoin/:blockchain/*` route (`account`,
  `balance-history`, `fees`, `prepare`, `submit`). The Esplora and Bitcoin routes belong to this family for every blockchain id (`Bitcoin`,
  `BitcoinTestnet4`, `BitcoinRegtest`, and any other id); the family check comes before the upstream lookup, so an id
  without an upstream answers 403 rather than 404 while the family is off.
  `GET /v1/wallet/esplora/:blockchain/*` needs no session and forwards only the paths in "Esplora proxy" below.
- `spark`: `PUT /v1/wallet/addresses` with chain `spark`, `GET /v1/wallet/lnurl`,
  `GET /v1/wallet/lightning-address/:address`, and the thirteen `/v1/wallet/spark/*` routes of "Spark" below
  (`PUT` and `DELETE session`, `GET state`, `GET sign-requests`, `POST sign-requests/:id/answer`,
  `POST sign-requests/:id/refusal`, `GET payments`, `POST receive`, `GET receive/:id`, `POST send`, `GET send/:id`,
  `POST send/:id/signature`, `POST send/:id/refusal`). Lightning is paid only through Spark in this wallet.
- `evm`: `POST /v1/wallet/evm/:chainId/rpc`, `GET /v1/wallet/ens/address`, `GET /v1/wallet/ens/name`, and
  `PUT /v1/wallet/addresses` with chain `ethereum`.

`GET /v1/wallet/chains` and `GET /v1/wallet/addresses` leave out the entries of a family that is off. Stored addresses
stay in the database and are listed again when their family is switched on. `GET /v1/wallet/prices`,
`GET /v1/wallet/prices/btc/history`, and `GET /v1/wallet/lists/:id` do not belong to a family.

## Spark

The Breez SDK runs in the sync service; the device only signs ([docs/spark-spike.md](docs/spark-spike.md)). These
routes connect the two through the database of wallet-api only: they read and write the Spark tables of migration
`1797000700000-SparkWallet` and reach nothing else.

A send goes to a mainnet Spark address (with an amount) or a mainnet BOLT11 invoice only; a Lightning address, an
LNURL or anything else is refused before a request is stored, because the SDK would have to ask a third-party server
about it. An invoice has at most one send that is open or whose outcome is not known yet. A send runs `requested` → `prepared` (the sync service built the package) → `signed` (the device signed it)
→ `publishing` → `published`. It ends `refused` when the device declines the package, `expired` when it is not signed
and published within its lifetime, `failed` when the SDK refuses it, and `unknown` when a publish ended without a
certain outcome; the sync service then settles it from the wallet's payments and never publishes it a second time.

**Guard order:** the spark family first (403 `WalletFamilyDisabled` while it is off, before the token check and any
lookup), then the session (401 without a valid session), then body and parameter validation (400), then the route.

| Route                                             | Does                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `PUT /v1/wallet/spark/session`                    | starts or renews the device session; `identityPublicKey` must be that of the account's Spark address   |
| `DELETE /v1/wallet/spark/session`                 | ends the session (204)                                                                                 |
| `GET /v1/wallet/spark/state`                      | session (live or not), wallet status, balance, sync time                                               |
| `GET /v1/wallet/spark/sign-requests`              | the pending sign requests; `waitSeconds` 0–25 waits on the database; every call marks the session seen |
| `POST /v1/wallet/spark/sign-requests/:id/answer`  | stores the device's answer (204)                                                                       |
| `POST /v1/wallet/spark/sign-requests/:id/refusal` | stores the device's refusal, a short code only (204)                                                   |
| `GET /v1/wallet/spark/payments`                   | the payment history, `offset` 0–10000, `limit` 1–100                                                   |
| `POST /v1/wallet/spark/receive`                   | a receive request (`bolt11` or `sparkAddress`)                                                         |
| `GET /v1/wallet/spark/receive/:id`                | its status and, once ready, the invoice or address                                                     |
| `POST /v1/wallet/spark/send`                      | a send request (Spark address with amount, or BOLT11 invoice)                                          |
| `GET /v1/wallet/spark/send/:id`                   | its status and, once prepared, the package the device checks and signs                                 |
| `POST /v1/wallet/spark/send/:id/signature`        | stores the device's signature of a prepared, unexpired package                                         |
| `POST /v1/wallet/spark/send/:id/refusal`          | closes a prepared send the device will not sign, a short code only                                     |

Error codes of these routes, besides `WalletFamilyDisabled`, `SessionRequired`, and validation errors:

| Code                          | Status | When                                                                                    |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------- |
| `SparkAddressMissing`         | 409    | the account has no stored Spark address, so no session can be started                   |
| `SparkIdentityMismatch`       | 409    | the session's identity is not that of the stored Spark address                          |
| `SparkSessionRequired`        | 409    | sign requests are polled without a live device session                                  |
| `SparkRequestNotFound`        | 404    | no sign, receive, or send request of this id for the account                            |
| `SparkRequestClosed`          | 409    | the request was already answered, refused, signed, or is not in the state for this step |
| `SparkRequestExpired`         | 410    | the sign request or the prepared package has expired                                    |
| `SparkAnswerTooLarge`         | 413    | an answer or signature is larger than 64 KB, or not JSON                                |
| `SparkTooManyOpenRequests`    | 429    | the account already has 10 open receive requests, or 10 open sends                      |
| `SparkDestinationUnsupported` | 400    | the destination is neither a mainnet Spark address nor a mainnet BOLT11 invoice         |
| `SparkAmountRequired`         | 400    | a send to a Spark address has no amount                                                 |
| `SparkInvoiceSendOpen`        | 409    | the account has a send to this invoice that is open or not settled yet                  |

## Esplora proxy

`GET /v1/wallet/esplora/:blockchain/*` needs no session. It forwards exactly these paths, compared exactly and
without a query string (trailing `/` characters are dropped first):

- `blocks/tip/height`
- `blocks/tip/hash`
- `fee-estimates`

The app and @dfx.swiss/wallet read every address, UTXO, transaction, and fee through the session routes
`/v1/wallet/bitcoin/:blockchain/*`, which call Esplora themselves and are not limited by this list. The only client
of the public passthrough is `WalletApi.esplora` of @dfx.swiss/core, documented with `blocks/tip/height`; neither the
app nor @dfx.swiss/wallet calls it. The checks run in this order: family (403 `WalletFamilyDisabled`), upstream (404
`EsploraNotConfigured`), path and query shape (400 `EsploraPathInvalid`), allowlist (403 `EsploraPathNotAllowed`); an
allowlisted path with a query answers 400 `EsploraPathInvalid`. There is no raw broadcast route: a signed transaction
goes out only through `POST /v1/wallet/bitcoin/:blockchain/submit` and the sync service (step 6 of
docs/sync-migration-plan.md).

## BTC price history

`GET /v1/wallet/prices/btc/history?currency=chf|eur|usd&period=1d|1w|1m|1y|all` needs no session. Both query
parameters are required and are compared exactly, in lower case. Response 200 is the series oldest first:

```json
[{ "time": 1764288000, "price": 72514.31 }]
```

`time` is Unix seconds, `price` the price of 1 BTC in `currency`. The source series is read from
`WALLET_PRICE_HISTORY_URL` (`{days}` is `1`, `7`, `30`, `365`, or `max` for the five periods) and downsampled on this
server to at most 120 points, evenly spaced by index, always with the first and the last point.

Each (currency, period) series is cached in each running instance: 5 minutes for `1d`, 15 minutes for `1w`, 1 hour
for `1m`, `1y`, and `all`. Concurrent requests for a series that is not cached share one source request; a failed
source request is not cached. A 200 answer carries `Cache-Control: public, max-age=<seconds>`, the remaining lifetime
of the cached series, so the CDN in front of this service may keep it that long. Error answers carry
`Cache-Control: no-store`.

Errors:

- 400 `CurrencyInvalid`: `currency` missing, repeated, or not exactly `chf`, `eur`, or `usd`.
- 400 `PeriodInvalid`: `period` missing, repeated, or not exactly `1d`, `1w`, `1m`, `1y`, or `all`.
- 502 `OutboundRequestFailed`: the source failed, redirected to a host outside `WALLET_PRICE_HOSTS`, or answered
  something that is not a complete series (any malformed entry, a price that is not a positive number, or no points).
  No partial series is returned.
- 503 `PriceSourceNotConfigured`: see `WALLET_PRICE_HISTORY_URL`.

Passkey relying party settings are strict:

RP ids and origin hosts are compared exactly, in lower case and without a trailing dot.

- `prd` requires `app.dfx.swiss` and `https://app.dfx.swiss`.
- `stg` requires `stg-app.dfx.swiss` and `https://stg-app.dfx.swiss`.
- `dev` requires an RP id that is neither `app.dfx.swiss`, nor a host under it, nor a parent domain of it
  (`dfx.swiss`, `swiss`), nor `stg-app.dfx.swiss` or a host under it, nor a host under `dev-app.dfx.swiss`, and an
  HTTPS origin whose hostname is that RP id. It additionally accepts exactly `dev-app.dfx.swiss` with
  `https://dev-app.dfx.swiss`.
- `loc` requires an RP id that is neither `app.dfx.swiss`, nor a host under it, nor a parent domain of it
  (`dfx.swiss`, `swiss`), nor `stg-app.dfx.swiss`, `dev-app.dfx.swiss`, or a host under either, and an origin whose
  hostname is that RP id. HTTPS or HTTP may be used.

The stg and dev hosts are not under `app.dfx.swiss`, so script on them cannot claim the production RP id. The former
hosts `stg.app.dfx.swiss` and `dev.app.dfx.swiss` are under `app.dfx.swiss` and are accepted in no environment.

Session tokens are HMAC-signed JWTs with issuer `wallet-api`, audience `wallet`, and a 12-hour lifetime. Revoking a
credential locks that row before the clock is read. The same timestamp invalidates tokens issued in that second or
earlier. A successful finish deletes the challenge. Storing a challenge deletes expired rows. A challenge lives 10
minutes. Each limit on live challenges refuses the insert with 429 `ChallengeRateLimited` (`{ statusCode, code,
message }` like every wallet error):

| Limit                                   | Routes                                           | Live challenges |
| --------------------------------------- | ------------------------------------------------ | --------------- |
| Per client (see "Client address" below) | `POST register/begin`, `POST authenticate/begin` | 20              |
| Per IPv6 /48 network of the client      | `POST register/begin`, `POST authenticate/begin` | 500             |
| Per wallet account                      | `POST revoke/begin`                              | 5               |
| Global, last guard for the table size   | register and authenticate together               | 10,000          |
| Global, last guard for the table size   | `POST revoke/begin`                              | 1000            |

A register or authenticate begin is checked against its client, then (IPv6 only) its /48 network, then the global
cap of 10,000; a revoke begin against its account, then the global revoke cap of 1000. Without a public client
address (see below) a register or authenticate begin is checked against the global cap only.

One login or registration needs one begin and a retry a second; 20 per client in 10 minutes leaves room for several
people behind one NAT. The trade-off: everyone behind one IPv4 address (a carrier-grade NAT, a company NAT, a VPN or
iCloud Private Relay exit) shares these 20, so one of them can block register and login for the others behind that
address with 20 begins every 10 minutes. A fixed-line subscriber or a site often holds a whole IPv6 /56 or /48 (256
or 65,536 /64 prefixes), so a /48 is held at 500 (25 /64 clients at their limit). The trade-off: a mobile carrier may
hand single /64s of one /48 to many unrelated devices, which then share these 500; one of them needs 500 begins within
10 minutes to block the others of that /48. Filling the global cap of 10,000 needs at least 500 IPv4 addresses or 20
IPv6 /48 networks; before these limits, one client could fill the former cap of 1000 at 1.7 requests per second. An
attacker who controls that many addresses (for example a botnet) can still fill it for 10 minutes; the global cap
stays as the last guard for the table size.

One revocation needs one challenge, so 5 per account allow retries, and one account can no longer fill the global
revocation cap: that needs 200 accounts, each with its own passkey. Anonymous ceremonies cannot fill the revocation
cap.

`POST register/finish` can create a wallet account, and the per-account budgets of `prepare` and `balance-history`
multiply with the accounts one client holds. Each client (as above) may therefore send 10 finishes per hour to each
running instance, and all clients of one IPv6 /48 together 100 (sliding windows in memory); the next one answers 429
`RegistrationRateLimited` before the challenge is checked. Every finish of a client with a public address uses these
budgets, also one that then fails; a finish refused per client uses no /48 budget. A finish without a public client
address is not limited. Each window tracks at most 100,000 clients or networks per instance; beyond that the least
recently used one is dropped and starts again with a full budget.

Diagnostics accept a missing session. Rows older than 24 hours are deleted, and a further row is refused with 429
`DiagnosticRateLimited` once 500 remain. An EVM JSON-RPC batch of more than 16 calls is refused before any upstream
request.

### Client address

Wallet API runs behind Cloudflare Tunnel, then front-api; front-api passes `CF-Connecting-IP` through unchanged. The
client address is found like in the DFX API (`getVerifiedIp`): `CF-Connecting-IP` when it is an IP address, else the
rightmost public address of `X-Forwarded-For`, else the socket address. Differences to the DFX API, because this
address keys a limit:

- When `CF-Connecting-IP` is a Cloudflare Pseudo IPv4 address (240.0.0.0/4, set in the "Overwrite headers" mode of
  Pseudo IPv4) and `CF-Connecting-IPv6` holds an IPv6 address, that IPv6 address is the client address.
- Every source is normalized the same way: `[...]` brackets, a port, and an IPv6 zone (`%eth0`) are dropped, an
  IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or `::ffff:a00:1`, any case) counts as its IPv4 address, and any other
  IPv6 address is written in its RFC 5952 form.
- Whether an address is public is decided on the parsed address, not on its spelling. Not public are the entries of
  the IANA IPv4 and IPv6 special-purpose address registries that are not globally reachable (as of 2026-11),
  multicast, the reserved 240.0.0.0/4, the deprecated IPv4-compatible and IPv4-translated IPv6 forms, and the
  deprecated fec0::/10. These are: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12,
  192.0.0.0/24 (except 192.0.0.9 and 192.0.0.10), 192.0.2.0/24, 192.88.99.2/32, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24,
  224.0.0.0/4, 240.0.0.0/4, `::/96`, `::ffff:0:0:0/96`, 64:ff9b:1::/48, 100::/64, 100:0:0:1::/64, 2001::/23 (except
  its globally reachable allocations 2001:1::1, 2001:1::2, 2001:1::3, 2001:3::/32, 2001:4:112::/48, 2001:20::/28,
  and 2001:30::/28), 2001:db8::/32, 3fff::/20, 5f00::/16, fc00::/7, fe80::/10, fec0::/10, and ff00::/8. They are
  skipped in `X-Forwarded-For`.
- When the address found is not public (for example front-api's own socket address because `CF-Connecting-IP` did
  not arrive), all requests would share one bucket. Such a request then skips the per-client limits: a begin counts
  against the global cap only, and a `register/finish` is not limited. A warning naming the route is logged at most
  once a minute per route.

This relies on Cloudflare Tunnel being the only way to the origin; a client that reaches the origin directly can
choose its address. The per-client limit counts an IPv4 address on its own and an IPv6 address by its /64 prefix,
since one subscriber usually holds a whole /64; an IPv6 client is also counted in its /48 network. The database stores
only an HMAC-SHA256 of each bucket (`passkey_challenge.client_key` and `client_network_key`), under a key derived from
`WALLET_SESSION_SECRET` (the service does not start without one of at least 32 characters), and deletes them with the
expired challenge.

## Browser access (CORS)

Browsers on the app origin call this API through the DFX API host. CORS allows only the environment's app origin (on
`loc`, also `PASSKEY_ORIGIN`) and no other:

- `prd`: `https://app.dfx.swiss`
- `stg`: `https://stg-app.dfx.swiss`
- `dev`: `https://dev-app.dfx.swiss`
- `loc`: `http://localhost:3000` and `PASSKEY_ORIGIN` when it is a bare origin

Allowed methods are `GET`, `POST`, and `PUT`; allowed request headers are `Authorization` and `Content-Type`.
Credentials are not allowed: the wallet session travels in the `Authorization` header. Preflight answers are cached for
600 seconds. A request from another origin receives no `Access-Control-Allow-Origin` header.

CORS stays in this service. The DFX API host (DFXswiss/front-api) forwards `/v1/wallet/*` to Wallet API and passes the
upstream response headers through unchanged; it adds no CORS headers of its own for `/v1/wallet/*`. The CORS headers
the browser sees on `/v1/wallet/*`, including the `/v1/wallet/bitcoin/*` routes and their preflights, are therefore the
ones set here. Moving CORS to the forwarding host would need a change in both repositories at the same time.

## Bitcoin on-chain

This service prepares Bitcoin payments; the device signs them. The device derives its BIP-84 addresses (P2WPKH), sends
them with each request, signs the returned PSBT with the key of each input's address, and returns the signed payment.
Seeds and private keys never reach this service.

Every route is `/v1/wallet/bitcoin/:blockchain/...` and belongs to the `bitcoin` wallet family: while it is off, after the
body parser (a JSON or form body that cannot be parsed answers 400, one over 1 MB answers 413 `PayloadTooLarge`;
a body of another content type is not read by the parser and is not checked for size), every route answers 403 `WalletFamilyDisabled` before the session check, validation, the blockchain lookup, database access,
and any Esplora request. While it is on, every route requires a wallet session (`Authorization: Bearer <token>`).
`:blockchain` is `Bitcoin`, `BitcoinTestnet4`, or `BitcoinRegtest`, and only when its Esplora upstream is configured:
`ESPLORA_BASE_URLS` for the first two, `ESPLORA_REGTEST_URL` for regtest, which is never available on `prd`. Any other
or unconfigured id answers 404 `EsploraNotConfigured`, like the Esplora proxy. `prepare` and `submit` read and write
only the database (step 6 of docs/sync-migration-plan.md): there `:blockchain` is any of the three ids, `BitcoinRegtest`
only on `stg`, `dev`, and `loc`; any other id answers 404 `EsploraNotConfigured` as well, and a known id the sync
service does not sync answers 503 `ChainSyncStale`. Wallet addresses must be P2WPKH on that
network (`bc1q`, `tb1q`, `bcrt1q`); bech32 addresses are accepted in all lower or all upper case and are returned in
lower case. All amounts are integer sats.

Errors have the shape `{ statusCode, code, message }`. For the codes listed below, `message` repeats `code`. The
request body is checked in two steps. First, the JSON types: a missing required field, or a field of the wrong JSON
type (for example a number for `amount`, a string for `historyLimit`, or a non-string entry in `addresses`), answers
400 `BadRequest`, and `message` is then an array of validation messages. An optional field may be left out, but JSON
`null` is a wrong JSON type on every field, optional ones included: `null` never means "not given" or "use the
default" and also answers 400 `BadRequest`. Second, the service checks count, format, and
range and answers the documented codes below, also over HTTP. Unknown fields are dropped. A JSON or form request body larger
than 1 MB is refused before both steps with 413 `PayloadTooLarge`; every size limit documented below fits within 1 MB.
A body of another content type, or without a content type, is not read and gets no 413; the route then sees an empty
body and answers 400 `BadRequest` for the missing required fields.

### `POST account`

Request: `{ "addresses": string[1..50], "historyLimit"?: 1..100 }` (default 50). Duplicate addresses (also the same
bech32 address in upper and lower case) are merged. Response 200:

- `balance`: `{ confirmed, unconfirmed, total }`. `unconfirmed` is negative while a spend is in the mempool.
- `addresses[]`: `{ address, confirmed, unconfirmed, total, txCount, used }`. Gap-limit discovery stays on the device:
  it derives the next batch until it sees 20 consecutive addresses with `used: false`.
- `utxos[]`: `{ txid, vout, value, address, confirmed, height, confirmations }`, unconfirmed first. A zero-value UTXO is
  listed with `value: 0`; it is valid on chain, anyone can send one to a known address, and prepare never spends it.
- `history[]`: `{ txid, confirmed, height, time, confirmations, netAmount, fee, direction }`, unconfirmed first, then
  newest first. `netAmount` is what the given addresses received minus what they spent, so an outgoing payment
  includes its fee. `direction` is `incoming`, `outgoing`, or `self`. `fee` is the whole transaction fee.
- `tipHeight`, `historyLimit`, and `historyComplete`. History is bounded, not paginated: it holds each address's first
  Esplora page (25 confirmed plus the unconfirmed transactions), merged and cut at `historyLimit`. `historyComplete` is
  `false` when older transactions exist.
- `outgoing[]`: the wallet account's submitted transactions of this blockchain (from the database), those not final
  yet and those that became final in the last 7 days, newest first, at most 50: `{ txid, prepareId, status, amount,
fee, destination, createdAt, broadcastAt, confirmedAt, blockHeight, attempts, reason }`. `status` is `queued` (the
  sync service has not sent it yet), `broadcast` (the node took it), `confirmed` (in a block; back to `broadcast` if a
  reorg removes the block), `rejected` (the node refused it, for example because its inputs were spent elsewhere), or
  `failed` (not sent within 24 hours); `reason` is the node's reason for `rejected` and `failed`. Show a `queued` or
  `broadcast` transaction as pending until `history` has it: its inputs are reserved, and prepare does not spend them.

Errors:

- 400 `BadRequest`: `addresses` missing or not an array of strings; `historyLimit` not a number (including `null`).
- 400 `AddressInvalid`: no address, more than 50, or one that is not P2WPKH on the network (including a wrong length).
- 400 `HistoryLimitInvalid`: `historyLimit` not an integer from 1 to 100 (for example `0`, `101`, `1.5`).
- 404 `EsploraNotConfigured`: unknown or unconfigured `:blockchain`.
- 502 `OutboundRequestFailed`: Esplora failed or answered something malformed.

### `POST balance-history`

The total balance of the given addresses over time, valued in fiat, for the wallet chart. Request:
`{ "addresses": string[1..50], "currency": "chf" | "eur" | "usd", "period": "1d" | "1w" | "1m" | "1y" | "all" }`.
`addresses` follows the rules of `account` (P2WPKH on the network, duplicates merged). Response 200:

```json
{
  "blockchain": "Bitcoin",
  "currency": "chf",
  "period": "1m",
  "testValue": false,
  "complete": true,
  "points": [{ "time": 1764288000, "btc": "150000", "fiat": 108.77 }]
}
```

- `points[]`: at most 120 points, oldest first, evenly spaced in time from the first point to now. The first point is
  the period start, or later when the history is incomplete (`complete` is `false`, see below). `time` is Unix
  seconds, `btc` the balance in sats as a decimal string, `fiat` that balance valued at the BTC price at `time` (the
  last price at or before it from the price history of the same currency and period, see "BTC price history", or
  the first price of that series when `time` is older than it), rounded to 2 decimals. The first price can lie
  slightly after the first point for `1d` and `1w` (the source's series starts a little after `now - period`), and
  for `all` it values every point before the source's series starts. For `all`, the points start at the oldest
  transaction only when every transaction of every address was read (`complete` is `true`), and at the first price
  when the addresses have no transaction. When an address has unread transactions (the history is capped or Esplora
  answered a short page), they do not start at the oldest transaction read but at the time from which the balance is
  known exactly: the block time of the last transaction read (the oldest by height) plus 3 hours, see below. Then
  `complete` is `false`.
- The balance is reconstructed backwards from the current one: at a time before now it is the confirmed balance minus
  the net change of every confirmed transaction with a later block time. The last point (now) is the confirmed plus
  unconfirmed balance, like `balance.total` of `account`; unconfirmed transactions appear only there. Block times are
  not strictly ordered by height, so a short negative dip that this can give is shown as 0.
- History is read per address from Esplora `address/:address/txs/chain` (newest block first), 25 confirmed
  transactions per page, until every transaction is read, at most 4 pages (100 transactions) per address. Paging never
  stops at a block time: block times are not ordered by height, so an older page can still hold a transaction inside
  the period. When an address has unread transactions, they lie in blocks not above the last transaction read (the
  oldest block read, by height), whose times are assumed to be at most 3 hours later than the block time of that
  last transaction (a block may be 2 hours ahead of the network time and only needs to be later than the median of
  the 11 blocks before it). The earliest block time read is not used: it can belong to a newer block. The balance is
  then exact from the block time of the last transaction read plus 3 hours on (when several addresses have unread
  transactions, from the latest of these times): when this lies after the period start (always for `all`), the points
  start there and `complete` is `false`; otherwise `complete` is `true`.
- The balances (`address/:address`) and the transactions of all addresses must come from one wallet state, or a
  transaction that touches two wallet addresses (for example a transfer between them) would be counted in no balance
  or in both: a confirmed one would shift every past point, an unconfirmed one (which leaves the chain tip as it is)
  the last point. The chain tip (`blocks/tip/hash`) is read before and after all addresses, and after the
  transactions of all addresses the balances of every address are read again, both the confirmed (`chain_stats`) and
  the unconfirmed part (`mempool_stats`). The read is used only when the tip and every balance are unchanged: every
  first balance read then ends before any second one starts, so the wallet held exactly these balances at one moment.
  Otherwise (a block arrived or replaced the tip, or a transaction entered or left the mempool), every address is read
  once more. When anything changes again, the answer is 502 `OutboundRequestFailed`.
- `testValue` is `true` on `BitcoinTestnet4` and `BitcoinRegtest`: their coins have no market value, and `fiat` uses
  the BTC mainnet price. It is `false` on `Bitcoin`.
- The answer carries `Cache-Control: no-store`.

One request can cost about 600 Esplora requests: two attempts, each reading for 50 addresses the stats, up to 4
pages, and the stats again, plus the chain tip before and after. Each wallet account may therefore send 10 requests
per minute (a sliding window); the next one answers 429 `BalanceHistoryRateLimited` without any Esplora or price
request. The budget is kept in the memory of each running instance, so with several instances an account can get up
to 10 per minute from each, and it starts empty after a restart. Every request that passes the session check and the
JSON type check uses the budget, also one that is then refused with 400 or 404.

The checks run in this order: the per-account budget, blockchain, `addresses`, `currency`, `period`, price history
source; only then are Esplora and the price history source asked. A failure of either answers an error and no points.

Errors:

- 400 `BadRequest`: `addresses` missing or not an array of strings; `currency` or `period` missing or not a string
  (including `null`).
- 400 `AddressInvalid`: as for `account`.
- 400 `CurrencyInvalid`: `currency` is not exactly `chf`, `eur`, or `usd`.
- 400 `PeriodInvalid`: `period` is not exactly `1d`, `1w`, `1m`, `1y`, or `all`.
- 404 `EsploraNotConfigured`: unknown or unconfigured `:blockchain`.
- 429 `BalanceHistoryRateLimited`: the account sent 10 requests in the last minute to this instance.
- 502 `OutboundRequestFailed`: Esplora or the price history source failed or answered something malformed (also a
  confirmed transaction without a block time, or an address whose confirmed state changed during both reads).
- 503 `PriceSourceNotConfigured`: see `WALLET_PRICE_HISTORY_URL`; answered before any Esplora request.

### `GET fees`

Response 200: `{ blockchain, source, unit: "sat/vB", rates: { fast, normal, slow } }`. Rates are integers taken from
Esplora `fee-estimates` for the targets 1, 6, and 144 blocks (the next target above, or the largest present), rounded
up after subtracting 0.05 sat/vB (`ceil(rate - 0.05)`, no further rounding: 1.05 gives 1, 1.0501 gives 2), at least 1,
and with `fast >= normal >= slow`.

When Esplora answers with no estimate (regtest usually answers `{}`), `BitcoinTestnet4` and `BitcoinRegtest` use the
fallback `{ fast: 3, normal: 2, slow: 1 }` with `source: "fallback"`, outside `prd` only. `Bitcoin` has no fallback in any
environment and nothing has one on `prd`: those answer 503 `FeeEstimatesUnavailable`.

Errors: 404 `EsploraNotConfigured` (unknown or unconfigured `:blockchain`); 502 `OutboundRequestFailed`; 503
`FeeEstimatesUnavailable`.

### `POST prepare`

Request:

- `addresses`: the wallet addresses whose UTXOs may be spent, 1 to 50; duplicates are merged.
- `changeAddress`: a P2WPKH address on the network.
- `destination`: a P2PKH, P2SH, P2WPKH, P2WSH, or P2TR address on the network.
- `amount`: integer sats as a decimal string, or `"max"`.
- Exactly one of `feeRate` (`fast`, `normal`, `slow`) and `feeRateSatPerVb` (integer 1 to 1000).
- `rbf` (default `true`): BIP-125 sequence `0xfffffffd`; `false` uses `0xffffffff`.
- `includeUnconfirmed` (default `false`): also spend unconfirmed UTXOs.
- `allowOwnDestination` (default `false`): allow a destination that is one of `addresses` or `changeAddress`.

Selection is deterministic largest-first. UTXOs worth no more than the cost of spending them (68 vB times the fee rate)
are left out and counted in `uneconomicalUtxos`; zero-value UTXOs always are. Change is created only when it is at least 294 sats; a smaller
remainder goes to the fee and is reported in `changeAddedToFee`. The change output's position is random. `"max"` spends
every spendable UTXO into one output without change. A transaction has at most 200 inputs. `vsize` is an upper
estimate for the signed transaction.

Response 201: `{ prepareId, expiresAt, blockchain, psbt, txid, destination, amount, fee, feeRate, change,
changeAddress, changeAddedToFee, vsize, rbf, totalInput, uneconomicalUtxos, oversizedUtxos, inputs[], outputs[] }`.
`psbt` is an unsigned BIP-174 PSBT in base64, version 2, lock time 0; every input carries `witnessUtxo`,
`nonWitnessUtxo` (the previous transaction without witness data, as the sync service stored it), and no BIP-32
derivation. With `nonWitnessUtxo` the device can check each input amount against the txid instead of trusting it;
with DFXswiss/packages#278, @dfx.swiss/wallet refuses an input without it. The witness is left out because neither the
txid nor the outputs depend on it.

Prepare reads only the database, which the sync service fills (docs/sync-migration-plan.md, 1.5): the unspent outputs
of the addresses (`btc_utxo`), their previous transactions (`btc_transaction`), and, for `feeRate`, the fee estimates
(`btc_fee_estimate`). It adds every address and `changeAddress` to the addresses the sync service watches. It answers
409 `AccountSyncPending` while one of `addresses` is not synced yet (new, being synced again after a reorg, or failed
last time), and 503 `ChainSyncStale` while the sync service has no chain tip of the last 60 seconds or its Electrum
index is more than 2 blocks behind its node; both carry `Retry-After: 5`. Outputs that an unconfirmed transaction
spends are not used, and neither are the inputs of an unexpired, unsubmitted prepared payment or of a submitted
transaction that is `queued` or `broadcast`: reading the free outputs and storing the prepared payment happen in one
database transaction under a lock per blockchain, so two prepares never spend the same output.

Each previous transaction must be stored, have the requested txid, and for every input spending it, output `vout` must
pay exactly the output's value to the wallet address's script; else 409 `AccountSyncPending` (the sync service is in
the middle of an update). The PSBT carries a copy of a previous transaction, without witness data, for every input
that spends it. These copies may add up to 600,000 bytes, which keeps a signed PSBT of up to 200 inputs within the
`psbt` limit of `submit` (1,000,000 base64 characters). While the selected inputs exceed this, the input with the
largest previous transaction is left out and the selection runs again, `oversizedUtxos` counting the inputs left out.

So anyone who pays a wallet from large transactions cannot block it: `"max"` spends every UTXO that can be used, and a
fixed amount uses others when they suffice. When the UTXOs that can be used cannot pay the amount, the answer is 422
`PsbtTooLarge`. Nothing is stored in these cases. The stored prepared payment keeps the PSBT without the previous
transactions.

Each wallet account may send 10 prepares per minute (a sliding window, in each running instance, like
`balance-history`); the next one answers 429 `PrepareRateLimited` before any database read. Every request that passes
the session check and the JSON type check uses this budget, also one that then fails. An account that already has 20
unexpired, unsubmitted prepared payments is refused with 429 `PrepareRateLimited` after the request checks, and again
under the lock when the payment is stored.

`inputs[]` are `{ txid, vout, value, address }` in transaction order; the device signs input `i` with the key of
`inputs[i].address`. `outputs[]` are `{ address, value, kind }` in transaction order, `kind` being `destination` or
`change`. The prepared payment can be submitted for 10 minutes.

Errors:

- 400 `BadRequest`: a required field missing or of the wrong JSON type (`addresses` not an array of strings;
  `changeAddress`, `destination`, or `amount` not a string; `feeRate` not a string; `feeRateSatPerVb` not a number;
  `rbf`, `includeUnconfirmed`, or `allowOwnDestination` not a boolean). An optional field sent as `null` is of the
  wrong JSON type too.
- 400 `AddressInvalid`: `addresses` empty, more than 50, or with an entry that is not P2WPKH on the network; a
  `changeAddress` that is not P2WPKH on the network.
- 400 `DestinationInvalid`: `destination` is no address of a supported type (including a wrong length).
- 400 `DestinationWrongNetwork`: `destination` is valid on another Bitcoin network.
- 400 `AmountInvalid`: `amount` is neither `"max"` nor an integer from 1 to 21 million BTC in sats without leading
  zeros (for example `"0"`, `"01"`, `"1.5"`).
- 400 `FeeRateChoiceInvalid`: none or both of `feeRate` and `feeRateSatPerVb`, a `feeRate` other than `fast`,
  `normal`, `slow` (for example `"instant"`), or a `feeRateSatPerVb` that is not an integer from 1 to 1000 (for
  example `0`, `1001`, `1.5`).
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or `BitcoinRegtest` on `prd`.
- 409 `AccountSyncPending` (with `Retry-After`): a spending address is not synced yet, or a stored previous transaction
  does not match its output.
- 422 `DestinationIsOwnAddress`, `InsufficientFunds`, `AmountBelowDust` (below the destination's dust threshold: 546
  P2PKH, 540 P2SH, 294 P2WPKH, 330 P2WSH and P2TR), `FeeExceedsAmount`, `TooManyInputs`, `PsbtTooLarge` (the
  UTXOs that can be used within the bound on previous transactions cannot pay the amount).
- 429 `PrepareRateLimited`: 20 unexpired, unsubmitted prepared payments per wallet, or 10 prepares in the last minute
  from the wallet account to this instance.
- 503 `ChainSyncStale` (with `Retry-After`): no chain tip of the sync service in the last 60 seconds, or its index more
  than 2 blocks behind its node.
- 503 `FeeEstimatesStale` (with `Retry-After`): `feeRate` was chosen and the stored estimates are missing or older than
  2 minutes.
- 503 `FeeEstimatesUnavailable`: `feeRate` was chosen and the stored estimates have none; `BitcoinTestnet4` and
  `BitcoinRegtest` use the fallback rates of `GET fees` outside `prd`.

### `POST submit`

Request: `{ "prepareId": uuid }` and exactly one of `transactionHex` (the signed transaction) and `psbt` (the signed
PSBT in base64, finalized or not; this service finalizes it, which needs no key).

The signed transaction must have the prepared `txid`. P2WPKH signatures sit in the witness, which the txid does not
cover, so the txid is equal exactly when the transaction spends the prepared inputs to the prepared outputs with the
prepared sequence, version, and lock time. Because the txid says nothing about signatures, every input must also be a
complete P2WPKH spend of the prepared input: an empty script signature and a witness of exactly two items, a non-empty
signature of at most 73 bytes and a compressed public key whose P2WPKH script is the script of the prepared input's
`address`. This is checked right after the txid, before the repeat and expiry checks.

The service does not send the transaction itself (docs/architecture-rule.md). In one database transaction it writes the
signed transaction to the outbox `btc_outgoing_transaction` (status `queued`), marks the prepared payment submitted,
and notifies the sync service, which sends it with Electrum `blockchain.transaction.broadcast` through DFX's own
electrs to its node. The request then waits up to 5 seconds on the database for the first result:

- 200 `{ txid, prepareId, status: "broadcast", alreadySubmitted }`: the node took the transaction (or already had it);
  `status` is `confirmed` once it is in a block.
- 202 `{ txid, prepareId, status: "queued", alreadySubmitted }`: not sent yet (the sync service is busy, cannot reach
  electrs, or the node did not answer). The sync service keeps trying, with growing pauses up to 5 minutes, for 24
  hours; follow the status in `outgoing` of `POST account`.
- 422 `BroadcastRejected`: the node refused the transaction (for example, its inputs were spent elsewhere, or the fee
  is too low); the reason is in `outgoing`. Prepare a new payment; its inputs are free again.
- 502 `BroadcastFailed`: the transaction could not be sent within 24 hours.

A repeated submit of the same payment queues nothing again: it answers the status of the queued transaction with
`alreadySubmitted: true`, also after the prepared payment expired. A repeat with the unsigned transaction or an
incomplete witness answers 400 `TransactionNotSigned`, never `alreadySubmitted: true`.

Prepared payments are deleted once they expired more than 24 hours ago. The delete runs in every prepare and once an
hour in each running instance, so a payment is gone at the latest about 25 hours after it expired even without further
requests. After that, its `prepareId` answers 404 `PrepareNotFound`; its transaction stays in `outgoing`.

Errors:

- 400 `BadRequest`: `prepareId` missing or not a string; `transactionHex` or `psbt` present but not a string
  (including `null`).
- 400 `SubmitPayloadInvalid`: none or both of `transactionHex` and `psbt`.
- 400 `TransactionInvalid`: the hex or PSBT cannot be decoded, is too large (`transactionHex` over 800,000
  characters, `psbt` over 1,000,000 characters, or a transaction over 400,000 bytes), or is no valid transaction.
- 400 `TransactionNotSigned`: an input is no complete P2WPKH spend of the prepared input (no witness, a witness not of
  two items, an empty or longer than 73-byte signature, a public key that is not compressed or not the key of the
  prepared input's address), also on a repeat after a successful submit; or the PSBT cannot be finalized.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or `BitcoinRegtest` on `prd`.
- 404 `PrepareNotFound`: `prepareId` is not a UUID, unknown, deleted, or another wallet's or another blockchain's id.
- 410 `PrepareExpired`: the prepared payment expired before it was submitted.
- 413 `PayloadTooLarge`: JSON or form request body larger than 1 MB.
- 422 `TransactionMismatch`: the transaction's txid differs from the prepared one.
- 422 `BroadcastRejected`, 502 `BroadcastFailed`: see above.

## Spark addresses

`PUT /v1/wallet/addresses` with chain `spark` stores only a Spark address that the device can have derived. The rules
are those of `decodeSparkAddress` in DFXswiss/packages. Spark runs on mainnet in every environment, so:

- The address is bech32m with the prefix `spark1`, in lower case only, and exactly 68 characters long.
- The payload is exactly the protobuf field 1 (`identity_public_key`) with a 33-byte compressed secp256k1 key (prefix
  `02` or `03`, an x coordinate of a curve point). No other field is allowed, so Spark invoices and signed payloads are
  refused.

Anything else answers 400 `AddressInvalid` before any database access, including upper or mixed case, a bech32
(BIP-173) checksum, a wrong checksum, the prefixes `sparkt`, `sparkrt`, `sparks`, `sparkl` and the legacy `sp1`, and a
key that is not a compressed curve point. A body without an `address` string of 1 to 512 characters answers 400
`BadRequest`. While the `spark` family is off, the route answers 403 `WalletFamilyDisabled` before this check.

## Database

The schema belongs to this service. Run migrations before starting a deployed instance:

```sh
npm run typeorm -- migration:run
```

Postgres 16 can be started locally with:

```sh
docker compose up -d
```

`docker compose up -d` starts only this service's Postgres instance, with database `wallet` and user `wallet`, and the
two database roles of the sync service (`docker/postgres/`). The sync container is in the profile `sync`, see
[docs/sync-service.md](docs/sync-service.md).

The entrypoint runs the migrations with `MIGRATION_DATABASE_URL` when it is set, else with `DATABASE_URL`; so the API
itself can run as a member of the `wallet_api` role, which may not change the schema.

## Branch model

- `develop` is the integration branch. Pull requests target `develop` once that branch exists.
- `staging` is the pre-production line. The `staging-from-main.yml` workflow moves it, and nothing else does: every
  new `main` head is fast-forwarded onto `staging`, and that run then starts the `stg` build even when `staging`
  already points at that head. Pull requests never target `staging`.
- `main` is the release line. A push to `main` creates `develop` when it is absent.

## Development

```sh
npm ci
npm run format
npm run format:check
npm run lint
npm test
npm run build
npm start
```

Outbound HTTP clients sit behind injectable interfaces, so unit tests can run without opening sockets.

Every outbound request carries the header `User-Agent: DFX-wallet-api/<version> (+https://dfx.swiss)`, unless the
caller sets its own `User-Agent`. Some upstreams, CoinGecko among them, refuse requests without one.

## Image

The container image is `dfxswiss/wallet-api`. `develop` publishes the tag `beta`, the `staging`
branch publishes the tag `stg`, and `main` publishes the tag `latest`. The `staging-from-main.yml` workflow keeps
`staging` at every new `main` head as a fast-forward and starts the `stg` build for it, including when `staging`
already points at the head. Every run pushes the commit SHA tag; each run points the channel tag at the image of the
branch's current head once that image exists;
a manual run publishes only from the channel's own branch. The image is built for linux/arm64 only.
The container runs the application's own configuration check before the migrations, then listens. A
failed check or migration does not listen. Started with the command `sync`, the same image runs the sync service
instead ([docs/sync-service.md](docs/sync-service.md)): no migrations, no API, health and metrics on port 3001.

## Breez SDK key

This service does not read `WALLET_BREEZ_API_KEY`. Wallet API configuration stays the required and optional
lists above.

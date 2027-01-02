# Wallet API

Wallet logic, data preparation, and calculations belong in this service.
[DFXswiss/app](https://github.com/DFXswiss/app) stays a thin client. Device steps are named below; there is no
exception for Spark.

> **Hard rule: every event reaches the user in under one second, event-based.** News for the user must be
> pushed along the whole way, from the source through this service into the open app, and must not wait for the next run
> of a timer. Several paths still work with timers or polling today; each of them is a defect to repair. The binding text
> is in
> [CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

## Architecture rule (binding)

**Every endpoint of wallet-api reads and writes only the database of wallet-api. No endpoint reaches an external
service or another program while it answers a request. Only a separate sync service talks to providers and other
programs, and the DFX Web Wallet talks to wallet-api only (the two exceptions, the DFX login for buy, sell, swap, the
banking orders of the fiat balance, and granting the read-only history credential, and the device's own requests of scan
to pay of the owner decisions D1 and D2 of 2026-12-17, are named in the rule; wallet data, balances and history
included, never comes through them).**

The rule, its reasons, and its checks are in [docs/architecture-rule.md](docs/architecture-rule.md). It takes
precedence over every other section of this README. With steps 1 to 8 of [docs/sync-migration-plan.md](docs/sync-migration-plan.md) no endpoint reaches outside the
database any more (`test/architecture/known-violations.ts` lists no endpoint); where a section below names Esplora, a
price source, an EVM node, or LNURL servers, it describes what the sync service reads or what is switched off. Step 9
removes the network client that the API process still loads but no endpoint uses. Spark has no exception besides
scan to pay: its routes (section "Spark") answer from this database only, the Breez SDK runs in the sync service, and
Spark is behind its switch `walletFamilies.spark` (`src/config/environments/<env>.ts`, which alone says where it is
on); it may be switched on only where it follows the architecture rule (the exception of scan to pay does not change
that). A lookup of a DFX payment link goes through this service, which answers from its database; only the
sync service contacts the DFX API for it, and the device checks the invoice once more itself (D1 of the rule). A
Lightning address or an LNURL-pay of another host is fetched by the device itself (D2 of the rule); this service makes no request to such a host.
`npm run check:architecture` checks the rule; it is a heavy run, which never runs in the CI
(CONTRIBUTING.md, "Heavy test runs").

## Where the logic lives

The app shows what this API returns and sends the user's intent back. It does not talk to a chain node.

For Bitcoin and EVM, this service prepares balances, prices, fees, input selection, destination checks, history, and
the unsigned payment. A screen that needs one of those numbers receives it from this API. An endpoint that does not
exist yet is not a reason to put that work in the app.

The device holds the seed, derives an address from that seed, signs the WebAuthn challenge, and signs the unsigned
payment. It returns the signed payment. For Bitcoin and EVM, submitting that payment belongs in this service.

Spark is merged behind its switch `walletFamilies.spark` (`src/config/environments/<env>.ts`, which alone says where it
is on) and may be switched on only where it follows the architecture rule. This service does not read `WALLET_BREEZ_API_KEY`, and the seed
never reaches this process in plaintext (a seed is stored only as device-made ciphertext, sections "Imported seeds" and
"Password wallet").
Spark is completed rule-conforming: the device signs, but its network traffic (preparing,
submitting, balance, history) runs through this service and the sync service, not from the device to the Spark
operators or to Breez. This service may store the Spark address and return destination checks and prices from its
database. A lookup of a DFX payment link goes through this service, which answers from its database; only the sync
service contacts the DFX API for it (403 while the switch of its target is off: the feature `openCryptoPay` for an
OpenCryptoPay link, the lookup `walletLookups.lnurl` for every other; section "Lookups"), and the device
checks the invoice once more itself (owner decision D1). A Lightning address or an LNURL-pay of another host is fetched
by the device itself (owner decision D2); this service makes no request to such a host. The payment after that lookup
follows the Bitcoin rule or the Spark rule above.

Wallet API is the public, non-custodial wallet HTTP API. It stores passkey credentials, one-time WebAuthn challenges,
wallet addresses, diagnostics, prepared Bitcoin payments (unsigned PSBT, inputs with their wallet addresses,
outputs, amount, fee, txid), imported seeds encrypted on the device (ciphertexts and wrapped keys only, section
"Imported seeds"), the wallet seed of a passkey without PRF, encrypted on the device under the user's password
(section "Password wallet"), and the wallets of section "Wallets" (private keys encrypted on the device with their
public keys and addresses, and watch-only wallets of addresses or extended public keys, with their names), the
settings of a wallet account (section "Wallet settings"), and its contact book (names and addresses of recipients,
section "Contacts"), in a Postgres database owned by this service. The device
keeps no wallet data that this service can hold. With imported seeds and these wallets one wallet account holds the
descriptors and addresses of several wallets, kept apart per wallet. A wallet session issued by this API is a session
for Wallet API only; it is not a customer session or a token for any other service.

The seed and the passkey private key never reach this process in plaintext. Registration stores the COSE public key,
the WebAuthn credential id, the user handle, backup eligibility, the backup flag, the AAGUID, the transports, and the
account's seed protection (`prf` or `password`). The only seeds this service stores are ciphertexts made on the device:
imported seeds, and the wallet's own seed of a `password` account; it never holds the key to them, never receives the
password, and contains no code that could decrypt them or derive a key from a password (sections "Imported seeds" and
"Password wallet").

Buy, sell, KYC, swaps, banking orders, and related customer account flows run in the DFX API, outside this repository.
Of these, only the app's existing buy and sell flows, the swap through DFX, and the banking orders of the fiat balance
may use the DFX API directly (exact routes in the architecture rule), through the DFX login, the rule's first exception.
This service only shows their business transactions in the merged history (section "DFX history") and the EUR and CHF
balances of the DFX account (section "Fiat balances"), which the sync service reads with a read-only credential the
user grants; through it nothing can be bought, sold, changed, refunded, or ordered. Apart from that DFX link there are
no claim, link, or account-merge endpoints.

## Requirements

- Node.js `>=24.24.0 <25`
- Postgres 16

## Configuration

Required variables:

- `ENVIRONMENT`: one of `prd`, `stg`, `dev`, or `loc`. Missing or unknown values stop boot.
- `DATABASE_URL`: the connection URL for this service's Postgres database.
- `WALLET_SESSION_SECRET`: the HMAC secret for wallet session JWTs, at least 32 characters.

Optional variables:

- `WALLET_LOC_PROFILE` (`loc` only): `dev` or `stg`, the test profile of a local or isolated run such as the full-stack
  harness of DFXswiss/app. With it, a `loc` run takes the relying parties (`PASSKEY_RP_ID`, `PASSKEY_ORIGIN`,
  `PASSKEY_LOCAL_ORIGIN` as that environment accepts them), the CORS origins, and the switch file
  (`src/config/environments/<profile>.ts`: families, lookups, features) of that environment, in wallet-api and in the
  sync service alike. Everything else stays `loc`: the Bitcoin networks (section "Bitcoin networks", so `BitcoinRegtest`
  and `BitcoinTestnet4` stay answered and synced), the Waystone environments, and every other rule that names `loc`.
  Unset or empty: no profile. Any other value stops boot (`WALLET_LOC_PROFILE must be dev or stg`), and so does any
  value on `dev`, `stg`, or `prd` (`WALLET_LOC_PROFILE is allowed only when ENVIRONMENT is loc`): a hosted environment
  never runs with a profile.
- `WALLET_CONFIRMATION_LIFETIME_SECONDS` and `WALLET_KEY_PROOF_LIFETIME_SECONDS` (`loc` only): the lifetimes of a
  transaction confirmation and of the challenge of a key proof in whole seconds, 10 to 3600, for a local or isolated
  stack that wants to see one expire. Unset or empty: the value of `walletLifetimes` below. Any other value stops boot,
  and so does any value on `dev`, `stg`, or `prd`.
- `PORT`: listening port, default `3000`.
- `PASSKEY_RP_ID` and `PASSKEY_ORIGIN`: the WebAuthn relying party pair. Passkey routes return 503 until it is valid.
- `PASSKEY_LOCAL_ORIGIN` (`stg` and `dev` only): a second relying party for the app run on a developer's machine
  against this hosted environment, exactly `http://localhost` with an optional port (the app's default is
  `http://localhost:3001`). Its RP ID is `localhost`: a ceremony whose `Origin` header (begin) or client data origin
  (finish) is exactly this value runs against `localhost`, every other ceremony against `PASSKEY_RP_ID`. Passkeys made
  on localhost are separate passkeys with their own wallets; they never reach a passkey of the environment's app host.
  The origin is also allowed by CORS. Any value on `prd` or `loc`, and any other value, turns passkeys off (503).
- `WALLET_DFX_CREDENTIAL_PUBLIC_KEY`: the public X25519 key (32 bytes, base64url) of the sync service that the DFX
  history credentials are sealed to (section "DFX history"); its private key is `SYNC_DFX_CREDENTIAL_KEY` of the sync
  service. Without it `PUT /v1/wallet/dfx-link` answers 503 `DfxLinkNotConfigured`; a malformed value stops boot.
- `WALLET_EMAIL_LOOKUP_SECRET` and `WALLET_EMAIL_VERIFIER_SECRET`: the two keys of the e-mail login (section "E-mail
  login"), each at least 32 characters, set together, different from each other and from `WALLET_SESSION_SECRET`;
  anything else stops boot. Without them the e-mail routes answer 503 `EmailLoginNotConfigured`. The lookup secret
  keys the HMAC of the address (`email_key`) and the stand-in salt of `prelogin`, the verifier secret the HMAC of the
  login proof (`verifier`). Changing either one makes every existing e-mail account unreachable (only its recovery
  words still open its funds): set them once per environment and keep them; there is no rotation.
- `ESPLORA_BASE_URLS` and `ESPLORA_REGTEST_URL` are no longer read: no route forwards to Esplora (steps 3, 5, and 6
  of docs/sync-migration-plan.md). Which blockchains the Bitcoin routes answer is section "Bitcoin networks"; the sync
  service reads the chain over Electrum (docs/sync-service.md).
- `WAYSTONE_REGTEST_NODE_RPC_PORT`, `WAYSTONE_REGTEST_NODE_COOKIE_PATH` and `WAYSTONE_REGTEST_EXPLORER_URL`: the
  patched regtest node of the Waystone experiment (feature `waystoneRegtest`). The live regtest path stays off, its
  routes answering 503 `WaystoneNodeUnavailable` and the sync service having no job for the node, until both node
  variables are set; the node is always on `127.0.0.1`. The explorer URL is answered only in the form
  `http://127.0.0.1:<port>/` and ignored (and logged) otherwise. Section "Live regtest path".
- `WAYSTONE_REGTEST_MODE`, `WAYSTONE_SHARED_NODE_RPC_PORT`, `WAYSTONE_SHARED_NODE_COOKIE_PATH`,
  `WAYSTONE_SHARED_SUBMIT_PORT` and `WAYSTONE_SHARED_SUBMIT_TOKEN_PATH`: the shared mode of the live regtest path
  (section "Live regtest path", "Shared mode"), on every environment with a login and a token of its own. wallet-api
  reads only the mode; the sync service reads all of them.
- `WAYSTONE_GRANT_RESERVE_KEY`: read only by the sync service, only in the shared mode with the
  feature `waystoneWelcomeGrant` on, one key per environment: the dedicated secp256k1 scalar of the operator's test reserve of the welcome grant
  (section "Welcome grant"). wallet-api never reads it.

wallet-api does not read `WALLET_PRICE_URL`, `WALLET_PRICE_HOSTS`, `WALLET_PRICE_PROXY_ORIGIN`, or
`WALLET_PRICE_HISTORY_URL`: since step 4 of the sync migration the sync service reads them and fills `price_quote` and
`price_point`, and since its later addition also `price_tick` ([docs/sync-service.md](docs/sync-service.md)); the price
routes answer from `price_quote` and `price_point`, receipts read `price_tick` first. On `prd` the sync service asks
CoinGecko through the price proxy (DFXswiss/pricing-proxy), which alone holds the CoinGecko key. On `dev` and `stg`
without these variables it fills the tables with simulated prices (docs/sync-service.md, "Price simulator").

The section `walletLifetimes` of `src/config/environments/<env>.ts` holds two settings in whole seconds, no switches:
`transactionConfirmationSeconds`, the lifetime of the challenge of `confirm/begin` for a passkey and an e-mail account
alike (section "Transaction confirmation"; a Spark send takes the same), and `keyProofChallengeSeconds`, the lifetime of
the challenge of a device account (section "Hardware wallets"). Both are 300 in every environment.

The HTTP server listens on `PORT` (default `3000`). Every public route has the path prefix `/v1/wallet`.

### Wallet families

Wallet API decides which chain families the DFX Web Wallet offers. The app shows exactly what
`GET /v1/wallet/config` returns. The route needs no session:

```json
{
  "families": { "bitcoin": true, "spark": false, "evm": false },
  "features": {
    "assetList": true,
    "bitcoinCancel": false,
    "bitcoinSpeedUp": false,
    "businessReceipts": false,
    "chainReceipts": false,
    "contactEvents": true,
    "contacts": true,
    "customFeeRate": false,
    "dEUROFrankencoin": false,
    "destinationCheck": false,
    "dfxHistory": false,
    "dfxSwap": false,
    "emailPasswordLogin": false,
    "fiatBalances": false,
    "fiatValues": false,
    "hardwareWallets": false,
    "lastPasskeyConfirmation": false,
    "lightningAddress": false,
    "liveUpdates": false,
    "nextBlockFee": false,
    "opaqueHistoryIds": false,
    "openCryptoPay": false,
    "passwordWallet": false,
    "portfolioHistory": true,
    "sessionReloadSecret": false,
    "transactionPasskeyConfirmation": false,
    "ultra": false,
    "walletManagement": false,
    "walletNames": false,
    "walletSettings": false,
    "waystoneRegtest": false,
    "waystoneWelcomeGrant": false
  },
  "networks": {
    "Bitcoin": true,
    "BitcoinMutinynet": false,
    "BitcoinTestnet4": false,
    "BitcoinRegtest": false,
    "Spark": false,
    "Lightning": false,
    "Ethereum": false,
    "BinanceSmartChain": false,
    "Polygon": false,
    "Arbitrum": false,
    "Optimism": false,
    "Base": false,
    "Waystone": false
  }
}
```

Every family is always present, as `true` (offered) or `false` (not offered), and so is every feature switch of
`walletFeatures` (section "Features") and every network of section "Wallet networks". `contacts` is no switch but a
constant signal, always `true` (section "Features"). There is no other field.

The switches are not environment variables. Each environment has its own file in this repository,
`src/config/environments/<env>.ts`, selected by `ENVIRONMENT`. The process reads the file at boot. Every file must
set `bitcoin`, `spark`, and `evm` to `true` or `false`. A missing switch, a value other than `true` or `false`, an
unknown family, or a missing or unknown `ENVIRONMENT` stops boot before the migrations run. Changing a switch needs a
reviewed pull request and a deploy. For the families, the deployment configuration only sets `ENVIRONMENT`. Which
family is on in which environment is stated only in those files (CONTRIBUTING.md, "Switch changes"); the values in
the example above are an example.

While a family is off, its routes answer 403 with code `WalletFamilyDisabled`. The refusal comes before validation,
lookups, database access, and outbound requests. `PUT /v1/wallet/addresses` checks the session first: without a valid
session it answers 401. After the session check, the refusal comes before body validation, lookups, database access,
and outbound requests. The `/v1/wallet/bitcoin/:blockchain/*` routes check the family first: while `bitcoin` is off
they answer 403 even without a session or with an invalid one, and no session lookup happens. The
`/v1/wallet/ultra/:blockchain/*` routes do the same while `bitcoin` is off, and answer 403 `WalletFeatureDisabled`
while the feature `ultra` is off ("DFX Ultra" below). The `/v1/wallet/spark/*` routes do the same while `spark` is off. The JSON body parser runs before any of these checks. On every route, a JSON (`application/json`) body
that cannot be parsed is answered with 400, and one larger than 1 MB with 413 `PayloadTooLarge`. JSON is the only body
format: there is no form parser, so a form (`application/x-www-form-urlencoded`) body, a body of any other content type,
or one without a content type is not read and gets neither answer, whatever its size; the route sees an empty body.
Every error answer of every route carries `Cache-Control: no-store`, so no cache keeps a refusal: the 403 of a family
or feature switch, the 401 of the session check, a validation or route error, the 404 of an unknown path, and the 400
and 413 of the body parser.
The routes per family:

- `bitcoin`: `GET /v1/wallet/esplora/:blockchain/*`,
  `PUT /v1/wallet/addresses` with chain `bitcoin`, and every `/v1/wallet/bitcoin/:blockchain/*` route (`account`,
  `balance-history`, `descriptor`, `fees`, `prepare`, `prepare/:prepareId/cancel`, `prepare/:prepareId/confirm/begin`,
  `submit`, `outgoing/:txid/cancel`, `transactions/:txid/receipt`), and every `/v1/wallet/ultra/:blockchain/*` route (`descriptor`, `account`, `prepare`,
  `combine`, `submit`). The Esplora, Bitcoin and Ultra routes belong to this family for every blockchain id
  (`Bitcoin`, `BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`, and any other id); the family check comes before
  the blockchain lookup, so an unknown id answers 403 rather than 404 while the family is off.
  `GET /v1/wallet/esplora/:blockchain/*` needs no session and answers only the paths in "Esplora proxy" below, from the
  database.
- `spark`: `PUT /v1/wallet/addresses` with chain `spark`, `GET /v1/wallet/lnurl`,
  `GET /v1/wallet/lightning-address/:address`, and the `/v1/wallet/spark/*` routes of "Spark" below
  (`POST identity-challenge`, `PUT` and `DELETE session`, `GET state`, `GET sign-requests`,
  `POST sign-requests/:id/answer`, `POST sign-requests/:id/refusal`, `GET payments`, `POST receive`, `GET receive/:id`,
  `POST send`, `GET send/:id`, `POST send/:id/signature`, `POST send/:id/refusal`, `POST send/:id/renew`,
  `POST send/:id/confirm`, `POST send/:id/confirm/begin`, `GET sends`, and `GET lightning-address`, which also needs
  the feature `lightningAddress`). Lightning is paid only through Spark in this wallet.
- `evm`: `GET /v1/wallet/evm/:network/account`, `GET /v1/wallet/evm/:network/transactions`,
  `GET /v1/wallet/evm/:network/fees` and the payments of an EVM network (`POST prepare`, `GET payments/:prepareId`,
  `POST prepare/:prepareId/cancel`, `POST prepare/:prepareId/confirm/begin`, `POST submit`,
  `POST payments/:prepareId/speed-up`, `POST payments/:prepareId/cancel`, all under `/v1/wallet/evm/:network/`;
  section "EVM networks"), `GET /v1/wallet/ens/address`,
  `GET /v1/wallet/ens/name`, `PUT /v1/wallet/addresses` with chain `ethereum`, and the
  `/v1/wallet/deuro-frankencoin/*` routes (`GET exchange/quote`, `GET savings/rates`,
  `POST reload`, `GET reload`), which also need the feature
  `dEUROFrankencoin`; the EVM part of `POST /v1/wallet/destination` (section "Destination") answers only while the
  family is on. These named endpoints read the database; there is no JSON-RPC route, and `EVM_RPC_URLS` is no longer
  read.
  [docs/evm-foundation.md](docs/evm-foundation.md) describes them, their tables and their sync. The family
  also switches the EVM jobs of the sync service (docs/sync-service.md, "EVM networks"), which keep the chain head, the
  fees, and the balances and transfers of the stored addresses on each network, and estimate, send and follow the
  payments. `PUT /v1/wallet/addresses` stores only
  an address: `0x` and 40 hex digits, all in one case or with the right EIP-55 checksum, and not the zero address.
  Anything else answers 400 `AddressInvalid` before any database access. The same address in another case is no
  conflict; the answer is the stored one. While `evm` is on, `GET /v1/wallet/portfolio` and an open
  `GET /v1/wallet/events` note at most once a minute that the account is looking, and each reload with
  `GET /v1/wallet/evm/:network/account` does, so its address is read after every block; their answers do not change. A balance follows its block within a second, and so does the history of what a
  transaction itself moves, and of each transaction the address sent, also when it leaves the balance as it was. After a
  stop of the sync service, or a lost connection, of more than 40 blocks, the balances are there at once and the history
  of the blocks in between is loaded after them. The history row of an internal transfer (coins a contract moves inside
  a call) comes by itself once the provider's index has it, which can take longer (docs/evm-foundation.md, section 7),
  and the next `GET /v1/wallet/portfolio` or `GET /v1/wallet/evm/:network/account` has the index asked for it at once;
  until then the balance is marked as not fully explained by the history. That holds for the first 10 minutes: an index
  that still does not name the transfer then leaves one `adjustment` in its place, the balance counts as explained, and
  no later look follows by itself. The row of the transfer replaces the adjustment only when a later read of the index
  for the address finds it, as for another difference or in a load of its history (docs/evm-foundation.md, section 8,
  "Adjustment").

### Wallet networks

Each network of the wallet has its own activation switch in `walletNetworks` of `src/config/environments/<env>.ts`,
by the exact id of the asset registry and the Bitcoin routes: `Bitcoin`, `BitcoinMutinynet`, `BitcoinTestnet4`,
`BitcoinRegtest`, `Spark`, `Lightning`, the EVM networks `Ethereum`, `BinanceSmartChain`, `Polygon`, `Arbitrum`,
`Optimism` and `Base` (the blockchain names of the DFX API) and `Waystone` (the chain of the Waystone regtest
experiment, which is its own chain and not `BitcoinRegtest`). So one network is switched off without its family: switching off
`Lightning` keeps Spark transfers, switching off `BitcoinMutinynet` keeps mainnet. Every file sets every network to
`true` or `false`; a missing, unknown or non-boolean switch stops boot, like a family switch. A local run with
`WALLET_LOC_PROFILE` takes these switches from `loc.ts`, since its networks stay those of `loc`.

This service alone decides which network a client may use. `networks` of `GET /v1/wallet/config` answers every network
with its effective state: `true` only while its switch is on and the constraints that existed before the switches allow
it as well, which stay in force:

- a Bitcoin network needs the family `bitcoin` and must be one the Bitcoin routes answer in the environment (section
  "Bitcoin networks": `Bitcoin` and `BitcoinMutinynet` on every hosted environment, `BitcoinTestnet4` and
  `BitcoinRegtest` only on `loc`);
- `Spark` and `Lightning` need the family `spark` (Lightning is paid only through Spark);
- `Ethereum`, `BinanceSmartChain`, `Polygon`, `Arbitrum`, `Optimism` and `Base` need the family `evm`;
- `Waystone` needs the feature `waystoneRegtest`.

A client offers a network only while it is `true`; anything else (missing, `false`, an unknown key) grants nothing.
The same effective state decides `GET /v1/wallet/assets`, `GET /v1/wallet/chains`, `GET /v1/wallet/addresses`, the
assets and points of `GET /v1/wallet/portfolio`, the wallet list and, for test networks only, the entries of
`GET /v1/wallet/history`.

While the switch of a network is off, its routes answer 403 `WalletNetworkDisabled`, after the family check (403
`WalletFamilyDisabled`) and before the session check, validation, database access and outbound requests:

- `Bitcoin`, `BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`: every `/v1/wallet/bitcoin/:blockchain/*`,
  `/v1/wallet/ultra/:blockchain/*` and `/v1/wallet/esplora/:blockchain/*` route of that blockchain, and a
  `/v1/wallet/wallets` request that names it as `blockchain` (after its session and plaintext checks). A blockchain
  the environment does not answer keeps 404 `EsploraNotConfigured`.
- `Spark` and `Lightning`: the routes of the one Spark wallet both run on (`/v1/wallet/spark/*` session, state, sign
  requests and payments) answer while either is on; `POST receive` and `POST send` are refused after the session check
  for the network of their payment (`method` `sparkAddress` or a Spark address: `Spark`; `bolt11`, a BOLT11 invoice or
  the `lookupId` of an LNURL lookup: `Lightning`), and so are reading a stored receive or send, signing, renewing
  (`POST send/:id/renew`) and confirming (`POST send/:id/confirm`, `POST send/:id/confirm/begin`) a send of that network
  (the device can still refuse it). A stored send is of `Lightning` when its destination is an invoice (also the invoice
  of a lookup), else of `Spark`; `GET sends` lists only the sends of a network that is switched on. `GET payments`
  answers only the payments whose network is switched on (method `lightning`: `Lightning`; `spark`, `token`, `deposit`,
  `withdraw`: `Spark`; any other method only while both are on); its `offset` and `limit` still count the stored
  payments. `GET /v1/wallet/spark/lightning-address`, `GET /v1/wallet/lnurl`, `GET /v1/wallet/lightning-address/:address`
  and the LNURL lookups of scan to pay (`/v1/wallet/lnurl/lookups`) belong to `Lightning`.
- `POST /v1/wallet/destination` (section "Destination") stays on and answers 400 `DestinationUnsupported` for a
  destination of a network that is off, as for a family that is off: a Spark address while `Spark` is off, an invoice,
  an LNURL-pay or a Lightning address while `Lightning` is off, a Bitcoin address while the network of the request's
  `blockchain` is not effective. A BIP-21 URI whose `lightning` value is not paid for that reason falls back to its
  address with `fallback.reason` `unsupported`, as before.
- `Ethereum`, `BinanceSmartChain`, `Polygon`, `Arbitrum`, `Optimism` and `Base`: every `/v1/wallet/evm/:network/*` route
  of that network; for `Ethereum` also `GET /v1/wallet/ens/address`, `GET /v1/wallet/ens/name` and the
  `/v1/wallet/deuro-frankencoin/*` routes (before the check of their feature). In
  `POST /v1/wallet/destination` a network that is off is missing in `networks` of an EVM address, and an ERC-681
  request for it answers 400 `DestinationOtherNetwork`.
- `Waystone`: every `/v1/wallet/waystone/regtest/*` route, after the feature check, the stable address and the welcome
  grant included. The sync service then has no Waystone job either (it logs why): no node is read, no queued payment
  is handed on and no welcome grant is signed; nothing stored changes, and it goes on once the switch is on again.

What the sync service does under the switches. The Spark part keeps the session, the sync and the claims of each wallet
while `walletFamilies.spark` is on, because Spark transfers and Lightning share that one wallet. While `Lightning` is
switched off it registers no Lightning address and asks the device for no signature for one, and it runs no open receive
or send of an invoice: no invoice is requested, no send to an invoice is prepared, swapped or published. While `Spark`
is switched off the same holds for receives at and sends to a Spark address. Such a request is treated like any request
no wallet takes up: it fails with `no-session` after `SPARK_REQUEST_TIMEOUT_SECONDS`, and a prepared or signed send
expires at its `expires_at`; the device starts a new one once the switch is on again. The Bitcoin sync keeps syncing the
blockchains of `SYNC_BITCOIN_BLOCKCHAINS` whatever their switches say; that list belongs to the deployment. Of a
switched-off Bitcoin network only the history of mainnet reaches a client then (below), because every other route and
list of wallet-api withholds it as described above.

`PUT /v1/wallet/addresses` answers 403 `WalletNetworkDisabled` after the session and family checks unless one of the
networks of the address is effective, and `GET /v1/wallet/addresses` lists an address only then: a `bitcoin` address by
its own encoding (`bc1`, `1`, `3`: `Bitcoin`; `bcrt1`: `BitcoinRegtest`; `tb1`: `BitcoinMutinynet` or
`BitcoinTestnet4`, which share it, so it is served while either is; `m`, `n`, `2`: those two or `BitcoinRegtest`;
anything else names no network and is refused), a `spark` address while `Spark` or `Lightning` is (it is the identity
of the Spark wallet), an `ethereum` address while any EVM network is (it is the same on all of them). Stored addresses stay in the database and are listed
again once their network is effective. Sign-in, registration, recovery and the seed routes belong to no network and
are never refused by these switches.

The history is the account's own record, so no switch of a production network (`Bitcoin`, `Spark`, `Lightning`,
and the EVM networks) takes an entry out of it: `GET /v1/wallet/history`, `GET /v1/wallet/history/:id`, its receipt and
the CoinTracking export answer an entry with all of its amounts, fees and networks also while a network it names is not
effective, for example a swap from `Bitcoin` to `Ethereum` while `Ethereum` is off. The entry offers nothing on that
network: balances, addresses, receiving, sending and trading stay refused as described here, and a client offers no
action or link into the wallet for it.

Two limits remain while a whole family is off, whatever the switches of its networks say:

- `bitcoin`: the receipt of a chain entry (`send`, `receive`, `self`) answers 403 `WalletFamilyDisabled` (section
  "Business receipts"). The entry stays in the list, the detail and the export, and a business transaction of DFX keeps
  its receipt.
- `spark`: the sync service takes no payment of the Spark wallet into the history, and the next match removes those
  already in it. They are back with the first match after the family is on again.

Test networks (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`, `Waystone`) stay apart from this record. An
entry that names one that is not effective is withheld whole: by a chain transaction, or by the asset
(`<network id>:<symbol>`) of a leg, a fee, a rate or a chain transaction of its detail, also when the rest of it is on
other networks. It is left out of `GET /v1/wallet/history` (the cursor still goes on after it) and of the CoinTracking
export, and `GET /v1/wallet/history/:id` and its receipt answer 403 `WalletNetworkDisabled`. An entry that names no
network of the wallet (a movement of the fiat balance, a network this service does not know) is never withheld by this
rule.

`GET /v1/wallet/portfolio` leaves out the assets of a network that is not effective and answers the total of the assets
it shows. The Spark wallet (`Spark:BTC`) holds one balance for Spark
transfers and Lightning, so its holding stays while either of them is effective. The points of `GET /v1/wallet/portfolio/history`
are totals the sync service stores over every held asset, which cannot be split at request time: while the account holds
an asset of a network that is not effective, every point is answered with its time and `value` null.
`GET /v1/wallet/wallets` keeps every wallet and its ciphertext, so a device still opens its key and a password change
still finds its slots, but leaves out the blockchains, descriptors and addresses it has on such a network and the account
descriptor of a watch-only wallet on it (`descriptor` null), and answers its sync state, read-only reason and spendable
script types from what it shows; so does the wallet answered by `POST /v1/wallet/wallets/:id/name`.

### Lookups

The lookups reach no other service. `walletLookups` of `src/config/environments/<env>.ts` switches them: `lnurl` is
`true` or `false`, `ens` must be `false` (it has no sync yet, step 7b of
[docs/sync-migration-plan.md](docs/sync-migration-plan.md)); any other value stops boot.

**LNURL lookups** (scan to pay, [docs/spark-scan-to-pay.md](docs/spark-scan-to-pay.md)). `POST /v1/wallet/lnurl/lookups`
writes what the user scanned to `lnurl_lookup` (migration `1799400000000-LnurlLookup`); the sync service resolves it at
the listed DFX API host (`src/config/lnurl-hosts.ts`, without a login) and writes the result. A third-party server is
no lookup (owner decision D2, reversed flow): the destination check answers it with `resolver` `device`, the device
fetches its invoice itself and sends it as a BOLT11 destination; `GET
/v1/wallet/lnurl/lookups/:id` answers from the row. Guard order: 403 `WalletFamilyDisabled` while `spark` is off, 403
`WalletNetworkDisabled` while the network `Lightning` is switched off (section "Wallet networks"), 403
`LookupDisabled` while both `lnurl` and the feature `openCryptoPay` are off, then the session (401), the body (400), and
for the POST the budget of the account (429 `LnurlLookupRateLimited`, 20 per minute in each instance).

Two switches decide per target, from its URL alone (`openCryptoPayTarget`, `src/lnurl/lnurl-target.ts`). An
**OpenCryptoPay link**, a pay request of a listed DFX API host at `/v1/lnurlp/<id>` with an id `pl_…` or `plp_…`,
`/v1/plp` or `/v1/paymentLink/payment`, belongs to the feature `openCryptoPay` (section "Features"); every other target,
such as a Lightning deposit of the DFX API, to the lookup `lnurl`. Neither needs the other. While the switch of a target
is off, `POST`, renew and `GET` answer 403 for it, `WalletFeatureDisabled` for an OpenCryptoPay link and `LookupDisabled`
for every other target, nothing is written, and the sync service requests nothing for a pending lookup of it.

- `POST` body: `input` (1 to 2048 characters: an LNURL, an `lnurlp://` URI, a DFX payment link, a Lightning address, or
  a BIP-21 URI with one of them in `lightning`, which is looked up as the destination check answers it),
  optional `amountSats` (the amount the user chose for a pay request without a fixed amount, whole sats) and
  `seenAmountSats` (the amount the user saw before, for a renewal). 400 `DestinationUnrecognized` for text in no LNURL
  form or a broken LNURL, 400 `DestinationUnsupported` for LNURL-withdraw, -auth, -channel and, with `reason`
  `hostNotAllowed` and its own `userMessage`, for every target that is no public `lnurlp` route of a listed DFX API
  host (`LnurlHostList.listed`): a host that is not listed (also a third-party server the destination check answers
  with `resolver` `device`), a Lightning address (`/.well-known/lnurlp/…`) and any other path of a listed host (the
  DFX API has no Lightning-address route; only a pay request `/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`
  is looked up), and another scheme, port or user info; nothing is written then. 429 `LnurlLookupTooMany` while the
  account has 5 pending lookups. 201 with the lookup, `status` `pending`.
- `POST …/:id/renew` (no body): a new lookup of the same target and chosen amount with the amount the user saw (the old
  invoice's, else the old `seenAmountSats`), for a send whose quote or invoice ran out; a pending lookup is answered as
  it is. Counted against the same budget; 404 and 429 as above.
- `GET …/:id?waitSeconds=0..20`: the lookup; with `waitSeconds` the route waits on the database while it is pending.
  404 `LnurlLookupNotFound` for an unknown id or another account's. The wait reads the row every 250 ms instead of
  waiting for a database notification: a defect against the hard rule
  ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).
- The lookup: `id`, `kind` (`lnurlPay`: a Lightning address is refused above and never looked up, although the table
  would hold the kind `lightningAddress`), `target`, `address` (null for `lnurlPay`), `amountSats`, `seenAmountSats`,
  `status` (`pending`, `invoice`, `amountRequired`, `failed`), `errorCode` (the codes of `src/lnurl/lnurl-offer.ts`,
  among them `noLightning`, `notPayRequest`, `hostNotAllowed`, `expired`, `amountChanged`, `amountOutOfRange`,
  `nothingToPay`), `offer` (merchant, metadata, description, fiat and sats, quote, link id, callback, the checked
  invoice and the earliest expiry), `requestedAt`, `resolvedAt`. A lookup that is still pending after 60 seconds ends
  `failed` with `unreachable`; lookups are removed after 24 hours.

The first form of the LNURL lookups (`GET /v1/wallet/lnurl`, `GET /v1/wallet/lightning-address/:address`) and the ENS
lookups (`GET /v1/wallet/ens/address`, `GET /v1/wallet/ens/name`) answer 403 `WalletFamilyDisabled` while their family
is off, 403 `WalletNetworkDisabled` while their network (`Lightning`, `Ethereum`) is switched off, and 403
`LookupDisabled` otherwise, before any validation, whatever `lnurl` says.

`GET /v1/wallet/chains` and `GET /v1/wallet/addresses` leave out the entries of a family that is off, and those of no
effective network (section "Wallet networks"). Stored addresses stay in the database and are listed again when their
family and network are on. `GET /v1/wallet/prices`,
`GET /v1/wallet/prices/btc/history`, `GET /v1/wallet/prices/btc/value`, `GET /v1/wallet/assets/:asset/price`,
`GET /v1/wallet/assets/:asset/price/history`, `POST` and `GET /v1/wallet/balances/reload`, and
`GET /v1/wallet/lists/:id` do not belong
to a family. Neither does `POST /v1/wallet/destination` (section "Destination"): it stays on while a family is off and
answers 400 `DestinationUnsupported` for a destination of that family, and 400 `DestinationUnrecognized` for text of the
family `evm`.

### Features

A feature that is deployed before it is released has a switch of its own in each environment file,
`walletFeatures` (src/config/wallet-features.ts). Every file must set every feature to `true` or `false`; a missing
switch, another value, or an unknown feature stops boot. While a feature is off, its routes answer 403
`WalletFeatureDisabled` before any other work (no session check, no validation, no database access), and everything
else behaves as without the feature. `GET /v1/wallet/config` lists every feature under `features` with its switch,
except `emailPasswordLogin` and `dEUROFrankencoin`, which are reported as their effective state: the first is `true` only
while its routes work, the second only while the family `evm` is on as well (both below). Other features that need a
further switch (`walletNames` needs `walletManagement`, `businessReceipts` needs `dfxHistory`) are reported as their own
switch. Wallet features have their switches only in this service; the app reads them from there
(an absent key counts as off).
Which feature is on in which environment is stated only in `src/config/environments/<env>.ts` (CONTRIBUTING.md, "Feature
configuration" and "Switch changes"); the tests of a feature set its switch themselves. A feature that is a request
field or value of a route that stays on refuses it while off as named below, with the same answer or, for a
`passphrase` slot, with 400 `SlotKindNotSupported`.

A feature without a switch is on in every environment that runs its version. When the app needs to know whether the
service it talks to has the routes, `features` also carries a constant signal for it (`WALLET_FEATURE_SIGNALS` in
src/config/wallet-features.ts): always `true`, named by no environment file and changed by no variable. An older version
answers without the key, which counts as off. The signals are `contacts`, the routes of the contact book, and
`contactEvents`, the live event of its changes (section "Contacts").

The switches:

- `assetList`: `GET /v1/wallet/assets` (section "Assets").
- `bitcoinCancel`: `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel` (section "Cancel a payment"); while it
  is off, `cancellable` of every outgoing row is `false` and `POST submit` queues no replacement (403
  `WalletFeatureDisabled`). The sync service follows a replacement queued while it was on
  whatever the switch says (its status `replaced`), and the account keeps showing its `cancellation`.
- `bitcoinSpeedUp`: `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up` and
  `POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up` (section "Speed up a transaction"). While it is off,
  the outgoing and history rows of `POST account` carry none of its fields (`speedUp`, `replacementKind`,
  `currentTxid`, `parentTxid`), `POST submit` queues no speed-up and no child (403 `WalletFeatureDisabled`), and
  cancel, prepare, submit and the history answer as before the feature, with three exceptions that hold whatever the
  switch says: `POST prepare` does not offer an unconfirmed output of an out-of-date version of a payment and
  `POST submit` refuses a payment that spends one (410 `PrepareExpired`); a cancellation prepared again ends the
  one prepared before and not submitted, which no longer counts toward the cap of live prepares (section "Speed up a
  transaction", [docs/payment-lifecycle.md](docs/payment-lifecycle.md)); and a payment with a speed-up queued while it
  was on answers 409 `PaymentSpedUp` with `replacedBy`, on `outgoing/:txid/cancel` for a version that is out of date,
  and on `POST submit` once its speed-up is in a block. The sync service follows a speed-up queued while it was on
  whatever the switch says, and ends a replacement (also a cancellation) queued after a version of its payment that is
  in a block `rejected` at once, instead of when the node refuses it.
- `businessReceipts`: `GET /v1/wallet/history/:id/receipt` and `GET /v1/wallet/history/export/cointracking`, the PDF
  receipt of a history entry and the CoinTracking export (section "Business receipts"). Both also need `dfxHistory`.
- `chainReceipts`: `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`, the PDF receipt of a chain
  transaction (section "`GET transactions/:txid/receipt`"). The route belongs to the family `bitcoin`, which it checks
  first: while the family is off it answers 403 `WalletFamilyDisabled`. The receipt of a chain entry of
  `GET /v1/wallet/history/:id/receipt` needs both as well; it is refused after the entry is read (section "Business
  receipts").
- `customFeeRate`: the bounds of a custom fee rate (sections "`GET fees`" and "`POST prepare`"). It switches no
  route: while it is on, `GET fees` adds `custom: { min, max }`, and `POST prepare` checks `feeRateSatPerVb` against
  those bounds from the stored estimates (503 `FeeEstimatesStale` or `FeeEstimatesUnavailable` as for `feeRate`, 422
  `FeeRateOutOfRange` outside them) and adds `feeRateLimits` to its answer. While it is off, both answer exactly as
  before the feature: no `custom`, no `feeRateLimits`, no `FeeRateOutOfRange`, and `feeRateSatPerVb` reads no
  estimate. DFX Ultra (`feeRate` of its prepare) is not affected in either position.
- `dEUROFrankencoin`: the native exchange of ZCHF, FPS and WFPS and the dEURO savings, both on Ethereum mainnet:
  `GET /v1/wallet/deuro-frankencoin/exchange/quote` (section "Exchange of ZCHF, FPS and WFPS"),
  `GET /v1/wallet/deuro-frankencoin/savings/rates` (section "dEURO savings"),
  `POST` and `GET /v1/wallet/deuro-frankencoin/reload` (section "Reload of the contract state"), the live kind
  `deuroFrankencoin` (section "Live events") and the sync jobs of the contract state they answer from and of the state per address. It takes effect only together with the family `evm`: while the family is off, the switch changes nothing.
  `features.dEUROFrankencoin` of `GET /v1/wallet/config` is its effective state, not the switch alone: `true` only while
  the switch and `families.evm` are both on.
- `destinationCheck`: `POST /v1/wallet/destination`, what the text of a QR code, a paste or a manual entry is and which
  family pays it (section "Destination"). It has no sync job and stores nothing.
- `dfxHistory`: the DFX account link and the merged history (`/v1/wallet/dfx-link`, `/v1/wallet/history`) and their
  sync jobs (section "DFX history").
- `dfxSwap`: the swap of one asset of the wallet into another through DFX (section "Swap"). It belongs to no wallet
  family and does not depend on `evm`. It is the route `GET /v1/wallet/swap/assets` with its sync job
  `dfx.swap-assets`, the request field `swap` of `POST /v1/wallet/bitcoin/:blockchain/prepare` and
  `POST /v1/wallet/spark/send`, the swap in the answers of those payments, and the `swap` entries the merged history
  makes of them. The app offers its swap page while `features.dfxSwap` and `features.assetList` of
  `GET /v1/wallet/config` are both `true` (it takes the names and decimals of the assets from the list), the wallet
  shows Mainnet, and `GET /v1/wallet/swap/assets` answers at least one pair. While `dfxSwap` is off, the route answers 403 `WalletFeatureDisabled` before any other work, the sync service has no such
  job, a `swap` in a request answers 403 `WalletFeatureDisabled` and nothing is stored, and every other answer and the
  history are exactly as without the feature. A payment of a swap made while it was on is sent and followed to its end
  whatever the switch says; while it is off, it shows as an ordinary payment.
- `emailPasswordLogin`: `POST /v1/wallet/email/prelogin`, `POST /v1/wallet/email/register`,
  `POST /v1/wallet/email/login` and `POST /v1/wallet/email/password`, a password wallet account that signs in with an
  e-mail address and a password instead of a passkey (section "E-mail login"). The routes also need `passwordWallet`:
  while either is off they answer 403 `WalletFeatureDisabled` before any other work. An e-mail account created while it
  was on keeps, while `emailPasswordLogin` is off, its session routes, its seed routes and its payment confirmation
  (section "E-mail login", "Transaction confirmation", which reads neither switch), but cannot sign in again or change
  its password until both are on. While `passwordWallet` is off, its seed routes (`GET/POST /v1/wallet/seed`) answer
  403 `WalletFeatureDisabled` like those of every password wallet, so it cannot load its seed and reaches its coins
  only with its recovery words.
  `features.emailPasswordLogin` of `GET /v1/wallet/config` is its effective state, not the switch alone: `true` only
  while the routes work, that is while `emailPasswordLogin` and `passwordWallet` are both on and the two secrets of the
  e-mail login are set (section "Configuration"); in every other combination `false`. A wallet feature has its switch
  only here; the app reads it from `features` (an absent key counts as off) and offers the e-mail login exactly while
  this field is `true`.
- `fiatBalances`: `GET /v1/wallet/fiat` and the fiat balance job `dfx.fiat-balances` (section "Fiat balances"; it runs
  only while `dfxHistory` is on as well), and, with `dfxHistory` and `portfolioHistory`, the fiat balances as assets of
  the portfolio with the fiat rate job `dfx.fiat-rates` (section "Portfolio"). Switching it on in Staging and Production
  needs the regulatory and contractual check of customer fiat balances first.
  It also decides whether the merged history, its receipts, and its CoinTracking export contain the movements of the
  fiat balances (section "DFX history"; only while `dfxHistory` is on as well).
- `fiatValues`: `GET /v1/wallet/prices/btc/value` (section "BTC value") and the field `fiat` of the answer of
  `POST /v1/wallet/bitcoin/:blockchain/prepare` (section "`POST prepare`"), both from the stored prices. While it is
  off, the route answers 403 `WalletFeatureDisabled` before its query is checked, and prepare reads no price and
  answers exactly as before the feature.
- `hardwareWallets`: `bip32Derivation: true` and `importId` of `POST /v1/wallet/bitcoin/:blockchain/prepare`, and the
  two routes that bind a device account, `POST /v1/wallet/wallets/:id/device/challenge` and
  `POST /v1/wallet/wallets/:id/device`, which need `walletManagement` as well (section "Hardware wallets"). While it is
  off, the two routes answer 403 `WalletFeatureDisabled` before the session check, and `bip32Derivation: true` or an
  `importId` answers it after the family check, the session check, the JSON type check, and the prepare budget (429
  `PrepareRateLimited`), before every check of the payment and before any database read of it; a prepare without
  either, or with `bip32Derivation: false`, is the same as before the feature. A binding made while it was on stays: the
  wallet list still answers it, the wallet can be removed, and its coins move again once the feature is on.
- `lastPasskeyConfirmation`: `POST /v1/wallet/revoke/finish` refuses the last active passkey without `confirmLast`
  (the revocation notes of the passkey routes, measure M-05). It has no route of its own; while it is off, the last
  passkey is revoked as any other. The app's full-stack E2E (DFXswiss/app,
  `e2e-stack/specs/passkey-wallet-block.spec.ts`) tests the refusal against a local run of this service, so it needs
  the switch on in `loc.ts`. An environment needs an app that sends `confirmLast` before the switch is on there.
- `lightningAddress`: `GET /v1/wallet/spark/lightning-address`, the wallet's own Lightning address (section "Spark";
  [docs/lightning-address.md](docs/lightning-address.md)). The route belongs to the family `spark`, which it checks
  first: while the family is off it answers 403 `WalletFamilyDisabled`, and while the feature is off 403
  `WalletFeatureDisabled`, both before the session check. It needs `spark` on wherever it is switched on.
- `liveUpdates`: `GET /v1/wallet/events`, the Server-Sent Events stream of the account's changes (section "Live
  events"). While it is off, the route answers 403 `WalletFeatureDisabled` before the session check and the process
  holds no `LISTEN` connection for the channel `wallet_account_changed`; the database triggers send the notifications
  of this channel whatever the switch says, and nobody receives them. The connection for `spark_send_wait` does not
  depend on this switch (section "Waiting for a change").
- `nextBlockFee`: `nextBlock` of `GET fees`, and, with `customFeeRate`, the custom bound up to 1000 sat/vB (section
  "`GET fees`"). It switches no route: while it is off, `GET fees` has no `nextBlock` and `custom` and prepare keep
  the bound of `customFeeRate`, exactly as before the feature. The sync service stores the mempool fee histogram
  whatever the switch says.
- `opaqueHistoryIds`: the opaque ids of the history (section "History ids"). It switches no route: while it is on,
  every entry of `GET /v1/wallet/history` and `GET /v1/wallet/history/:id` carries a random id that does not reveal
  its txid, those routes and the receipt of an entry take only that id, and the history rows and payments of the
  Bitcoin and Ultra `account` routes and the answers of both `submit` routes carry it as `historyId`. While it is off,
  every answer is exactly as before the feature: the old ids, no `historyId`, and nothing is written.
- `openCryptoPay`: paying an OpenCryptoPay link of the DFX API over Lightning or Bitcoin,
  `/v1/wallet/open-crypto-pay/payments` (section "OpenCryptoPay"; section "Lookups" says which links these are). It is a
  feature of its own, independent of the lookup `lnurl` and of the `evm` family; paying over Lightning needs the `spark`
  family and the network `Lightning`, paying on-chain the `bitcoin` family and the network `Bitcoin`. While it is off,
  its routes answer 403 `WalletFeatureDisabled` before the session check, the sync service has none of its jobs, the
  lookup routes answer 403 for such a link
  (`WalletFeatureDisabled`; `LookupDisabled` before the session check while `lnurl` is off as well),
  `POST /v1/wallet/destination` answers it `DestinationUnsupported`, `POST /v1/wallet/spark/send` makes no send of a
  lookup of one (403 `WalletFeatureDisabled`), and the sync service requests nothing for it. A send made while it was on
  goes on: it can still be answered, signed and settled, so switching the feature off strands no payment.
- `passwordWallet`: the wallet seed of a passkey without PRF under a personal password (section "Password wallet"):
  `GET` and `POST /v1/wallet/seed`, `POST /v1/wallet/seed/password/begin` and `POST /v1/wallet/seed/password`, the
  field `seedProtection` of `POST /v1/wallet/register/finish` (while off, a request that carries it answers 403
  `WalletFeatureDisabled`), the `passphrase` key slots and plaintext guard of the imported-seed writes that take a key
  slot, and the `passphrase` key slots of the private-key wallets and imported seeds on `POST /v1/wallet/wallets/private-key`
  and `POST /v1/wallet/wallets/:id/slots` (section "Wallets"). While it is off, a `passphrase` slot of
  `POST /v1/wallet/imported-seeds` or `POST /v1/wallet/imported-seeds/:id/slots` answers 400 `SlotKindNotSupported`
  after the session check, the JSON type check, and the write budget (429 `ImportedSeedRateLimited`), so it counts
  against the budget; on the two wallet routes it answers the same after their checks of section "Wallets" and their
  budget (429 `WalletsRateLimited`). On the imported-seed slot route the JSON type check no longer asks such a slot for
  a `credentialId`; before the feature, one without it answered 400 `BadRequest` there, before the budget.
- `portfolioHistory`: `GET /v1/wallet/portfolio` and `GET /v1/wallet/portfolio/history` (section "Portfolio"), and
  the portfolio job of the sync service, which does not run while the switch is off.
- `sessionReloadSecret`: `POST /v1/wallet/session/reload-secret`, the per-session secret of a page reload of the
  DFX Web Wallet (section "Reload secret"). While it is off, sign-out and a passkey revocation still erase a secret
  stored while it was on. The activity signal `POST /v1/wallet/session/activity` belongs to no switch: the idle limit
  of the password seed counts it whatever this switch says.
- `transactionPasskeyConfirmation`: `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` and the
  field `confirmation` that `POST submit` of the Bitcoin and Ultra routes then require before they queue a signed
  payment (section "Transaction confirmation"), and for a Spark send `POST /v1/wallet/spark/send/:id/confirm/begin`
  and the field `confirmation` that `POST /v1/wallet/spark/send/:id/confirm` then requires before the device signs
  anything (section "Spark sends"), and the same for a payment of an EVM network
  (`POST /v1/wallet/evm/:network/prepare/:prepareId/confirm/begin` and the `confirmation` of its `POST submit`). While it
  is off, the begin routes answer 403 `WalletFeatureDisabled`, submit
  and the Spark confirmation ignore `confirmation` and the Spark send works, exactly as before the feature, and the app makes no extra request. This switch is the feature's only one: the app has no
  switch of its own and follows `features.transactionPasskeyConfirmation` of `GET /v1/wallet/config`, so while it is
  on the app confirms each payment (with the passkey, an e-mail account with its wallet password) and this service
  checks it. An app version that does not know the feature yet sends no confirmation and gets 403
  `TransactionConfirmationRequired` at submit while it is on, so the switch is switched on in an environment only
  where an app that knows the feature (DFXswiss/app) is deployed.
- `ultra`: the five `/v1/wallet/ultra/:blockchain/*` routes (section "DFX Ultra").
- `walletManagement`: every route of `/v1/wallet/wallets` (section "Wallets"): the wallet list of the account,
  watch-only wallets from addresses, extended public keys, or output descriptors, the script-type candidates of an
  extended public key, private-key wallets, their key slots, and their removal.
  Wallets created while it was on stay in force on the server while it is off (section "Wallets", also for what a
  device without a copy of the list cannot do then).
- `walletNames`: the name of a watch-only wallet (`address`, `xpub`), stored by this service instead of on the device
  (section "Wallets"): `POST /v1/wallet/wallets/:id/name`, the field `name` of every `Wallet` of the list and of the
  create answers, and the optional `name` of `POST /v1/wallet/wallets/addresses`, `POST /v1/wallet/wallets/xpub`, and
  `POST /v1/wallet/wallets/descriptor`. Its route also needs `walletManagement`. While it is off, the route answers 403
  `WalletFeatureDisabled` before the session check, a `Wallet` has no field `name`, and a `name` of a create request is
  ignored, as every unknown field was before the feature. Names stored while it was on stay in the database.
- `walletSettings`: `GET` and `POST /v1/wallet/settings`, the settings of the account (its display currency, its
  expert mode and its network mode), stored by this service instead of on the device (section "Wallet settings").
- `waystoneRegtest`: `POST /v1/wallet/waystone/regtest/prepare` and `POST /v1/wallet/waystone/regtest/verify`, a
  regtest-only P2MR experiment with the rules of the waystone.info standard, and the five routes of its live regtest path
  (`/v1/wallet/waystone/regtest/live/*`) with the sync job of the patched regtest node (section "Waystone regtest
  experiment"). While it is off, every route answers 403 `WalletFeatureDisabled` before the session check and the
  sync service has no job for the node. While it is on, the live routes need the mode and
  the node variables of section "Live regtest path" (503 `WaystoneNodeUnavailable` without them); every route answers
  403 `WaystoneRegtestUnavailable` in an environment that is none of `prd`, `stg`, `dev` and `loc`.
- `waystoneWelcomeGrant`: the once-only welcome grant of 10000 sats on the shared Waystone test network to the stable
  live address of every account (section "Welcome grant"). It has no route of its own and acts only with
  `waystoneRegtest`, in the shared mode. While it is off, `stableAddress: true` of
  `POST live/address` creates no grant, `welcomeGrant` is null, and the sync service reads no reserve key, signs no
  grant and hands none to the producer. Exception: a grant whose transaction was handed to the producer while the switch
  was on is still followed to its block (confirmation, and back to `queued` after a reorg), because that transaction may
  still be mined and its reserve outputs must stay held; recommendation: keep it so. The stable address and the
  confirmation of its payments belong to the shared mode (`waystoneRegtest`), not to this switch, so they stay while it
  is off.

## Assets

The wallet supports a fixed list of networks and assets, kept centrally in the database of this service
(`wallet_network`, `wallet_asset`, the assets its entries are forms of in `wallet_asset_identity`, and the time of
their last change in `wallet_registry_state`). The list is binding:
the app shows exactly what `GET /v1/wallet/assets` returns. An asset cannot be added at run time, neither by a user
(no own tokens by contract address) nor by a route or a sync: only a reviewed migration of this repository changes the
list, and the database role `wallet_api` may only read it. Anything that is not in the list does not exist for the
wallet.

`GET /v1/wallet/assets` needs no session and reads only the database. Response 200:

```json
{
  "networks": [{ "id": "Bitcoin", "name": "Bitcoin", "family": "bitcoin", "testnet": false }],
  "assets": [
    {
      "id": "Bitcoin:BTC",
      "network": "Bitcoin",
      "asset": "BTC",
      "family": "bitcoin",
      "symbol": "BTC",
      "name": "Bitcoin",
      "decimals": 8,
      "type": "native",
      "contractAddress": null,
      "send": true,
      "receive": true,
      "sortOrder": 10
    }
  ],
  "updatedAt": "2026-12-07T00:00:00.000Z"
}
```

- `networks[].id` is the blockchain id of the Bitcoin routes (`Bitcoin`, `BitcoinMutinynet`, `BitcoinTestnet4`,
  `BitcoinRegtest`); `family` is the wallet family of "Wallet families"; `testnet` marks a test network.
- `assets[].id` is the stable key `<network id>:<symbol>`, for example `Bitcoin:BTC`. Other tables and clients store
  exactly this text to name an asset.
- `assets[].asset` is the asset the entry is a form of: entries with the same `asset` are the same asset on different
  networks, and the portfolio shows them as one balance (`holdings` of `GET portfolio`), except that test coins and real
  money are never one. It is an opaque key; compare it, never read a meaning from it or from the symbol (see "The same
  asset on several networks"). It does not say which holding an entry is in; only `parts` of the holding does.
- `type` is `native` (the coin of the network, `contractAddress` null; at most one per network) or `token` (with its
  `contractAddress`). `decimals` is the number of decimal places of the smallest unit.
- `send` and `receive` say whether the wallet can send or receive the asset. Offer no address, QR code or payment request
  for an asset whose `receive` is false. A balance of it is answered and shown all the same.
- Both lists are sorted for display (assets by `sortOrder`); show them in this order.
- `updatedAt` is the time the registry last changed: an entry added, changed, or removed (also one that is not
  returned). A family switched on or off by a deploy changes the lists without moving it, so a client that keeps the
  list reads it again at every start instead of relying on `updatedAt` alone.

The answer has exactly the networks of the registry that are `true` in `networks` of `GET /v1/wallet/config` (section
"Wallet networks") with their assets. `Lightning` has no entry in the registry, and `Waystone` one that is not
returned, because the Bitcoin routes do not answer that network (section "Waystone regtest experiment"). Left out are
every network and asset of a family that is off or whose switch is off (they stay stored and are returned once it is on), and every
test network with its assets that the Bitcoin routes do not answer in the environment (section "Bitcoin networks": on
`dev`, `stg`, and `prd` alike at most `Bitcoin` and `BitcoinMutinynet`, only `loc` adds `BitcoinTestnet4` and
`BitcoinRegtest`). There is no route that adds, changes, or removes an entry. While the feature `assetList` is off
(section "Features"), the route answers 403 `WalletFeatureDisabled`.

The list today: BTC on `Bitcoin`, `BitcoinMutinynet` (migration `1799283000000-BitcoinMutinynet`), `BitcoinTestnet4`,
and `BitcoinRegtest`, with send and receive. Of the 93 entries of the family `evm`, 89 can be received (migration
`1799548800000-EvmReceive`) and the same 89 can be sent (migration `1799580120000-EvmSend`). BTC on `Spark` (family `spark`) is stored without send and receive.
Stored and never returned: BTC on `Waystone` (migration `1799555100000-WaystoneAsset`), which only states the asset of
that coin.

**ZCHF is received and sent only on `Ethereum` and `Polygon`**. `receive` and `send` are false for the other four
entries:

- `Arbitrum`, `Optimism` and `Base`: the listed contract is the older token of the network's own bridge, backed 1:1 on
  Ethereum. Frankencoin names another contract as ZCHF there, `0xD4dD9e2F021BB459D5A5f6c24C12fE09c5D45553`, bridged over
  Chainlink CCIP. It is not in the registry, so the wallet would not show what a sender of it delivers. Which of the two
  the asset list of DFX carries is not decided.
- `BinanceSmartChain`: the listed contract has a supply of about 50 ZCHF, its bridge is not identified, and Frankencoin
  does not list the network.

**The assets of the EVM networks** are the coin of each network and every token DFX buys or sells there
(`GET https://api.dfx.swiss/v1/asset`), with FPS, WFPS and ZCHF also where DFX does not trade them (migration
`1799520000000-EvmAssets`):

| Network             | Coin | Tokens |
| ------------------- | ---- | ------ |
| `Ethereum`          | ETH  | 34     |
| `BinanceSmartChain` | BNB  | 18     |
| `Polygon`           | POL  | 13     |
| `Arbitrum`          | ETH  | 12     |
| `Optimism`          | ETH  | 5      |
| `Base`              | ETH  | 5      |

- Symbol, name and contract are those of DFX. The symbol a contract answers itself can differ, for example `USDC` for
  USDC.e and `USDT0` for USDT on `Polygon`. Take the symbol from the registry.
- `contractAddress` is in the checksummed form of EIP-55.
- USDC and USDT have 18 decimals on `BinanceSmartChain` and 6 on every other network. Always take `decimals` from the
  entry.

**The same asset on several networks.** Which entries are the same asset is stated in the registry by migration
(`wallet_asset.asset`, a reference to `wallet_asset_identity`; migration `1799490000000-AssetIdentity`) and never derived
from a symbol: WBTC is not BTC, and USDC.e is not USDC. `wallet_asset_identity` has one row per asset with its key,
symbol, name, and place in the portfolio (`sort_order`). Today:

| `asset`    | Name         | Entries                                                                             |
| ---------- | ------------ | ----------------------------------------------------------------------------------- |
| `BTC`      | Bitcoin      | `Bitcoin:BTC`, `Spark:BTC` (also the balance Lightning is paid from)                |
| `test:BTC` | Test Bitcoin | `BitcoinMutinynet:BTC`, `BitcoinTestnet4:BTC`, `BitcoinRegtest:BTC`, `Waystone:BTC` |
| `ETH`      | Ether        | the coin of `Ethereum`, `Arbitrum`, `Optimism` and `Base`; `BinanceSmartChain:ETH`  |
| `POL`      | Polygon      | `Polygon:POL`, the coin of the network, and `Ethereum:POL`                          |
| `USDC`     | USD Coin     | `<network>:USDC` on all six EVM networks                                            |

The other entries of the EVM networks follow the same pattern: one asset for each symbol DFX lists, with its entries on
every network that has it (USDT, dEURO, ZCHF, WBTC, …). Assets of their own are therefore:

- bridged USDC, USDC.e and USDbC, which are neither USDC nor each other;
- the forms of Bitcoin on EVM networks, WBTC, BTCB, kBTC and BBTC, which are neither BTC nor each other;
- the shares FPS and WFPS, and DEPS and nDEPS.

For every asset:

- Lightning has no entry of its own: it is paid from the one Spark wallet, whose balance is `Spark:BTC`.
- The coins of test networks are an asset of their own, `test:<key of the real asset>`, so they are never summed with
  real money; the database refuses a test asset without this prefix and a real one with it.
- The coin of `Waystone` is `test:BTC` too: the network is a Bitcoin regtest chain of its own, and its coin is a test
  Bitcoin without value, as on the other Bitcoin test networks.
- The decimals belong to the entry, not to the asset: a token may have other decimals on another network.
- `asset` is required and has no default. A migration that adds an entry states its asset: the key of an existing row
  when it is the same asset (ETH on another network is `ETH`), otherwise a new row of `wallet_asset_identity`, inserted
  first. An entry without it is refused.

`GET /v1/wallet/chains` is unchanged: it answers the address chains (`bitcoin`, `ethereum`, `spark`) of
`PUT /v1/wallet/addresses` from `src/wallet/data/chains.json`, a key space of its own; a test keeps every entry of it
backed by a mainnet network of the registry with the same name and family.

## Swap

A swap through DFX exchanges one asset of the wallet for another: the app places the order at the DFX API with the DFX
login (docs/architecture-rule.md), the wallet pays its deposit like any payment, and DFX pays the other asset out to the
address of the wallet that login belongs to. This service says what can be swapped, keeps the swap with the payment,
and shows both sides as one entry of the history. The switch is the feature `dfxSwap` (section "Features"); it needs no
wallet family of its own.

### `GET /v1/wallet/swap/assets`

What the wallet can pay a swap with and what it can receive. The route needs no session, takes no parameter and reads
only the database. Response 200:

```json
{
  "updated": "2026-12-30T10:00:00.000Z",
  "sources": [
    { "assetId": "Bitcoin:BTC", "networkId": "Bitcoin", "dfxAssetId": 1, "payment": "bitcoin" },
    { "assetId": "Spark:BTC", "networkId": "Lightning", "dfxAssetId": 2, "payment": "lightning" }
  ],
  "targets": [{ "assetId": "Bitcoin:BTC", "networkId": "Bitcoin", "dfxAssetId": 1, "login": "bitcoin" }]
}
```

- A swap is every source with every target of another `assetId`.
- `assetId` is the id of the asset in section "Assets", `networkId` the network the coins move on, `dfxAssetId` the id
  of the asset at the DFX API. `Lightning` and `Spark` both move the balance of the Spark wallet, `Spark:BTC`.
- `payment` says how the wallet pays the deposit: `bitcoin`, `lightning`, `spark` or `evm`.
- `login` says which kind of wallet address the DFX login needs to receive the asset: `bitcoin`, `spark` or `evm`.
  `Lightning` is only a source: a payout there needs a DFX login the wallet does not have, and the same balance is
  received over `Spark`.
- `updated` is when the sync service last read the list of the DFX API, null before the first time. While it was never
  read, or read more than 60 minutes ago, both lists are empty.

A source is an asset DFX buys from customers (`sellable` of the DFX API), a target one DFX sells to them (`buyable`),
each only when it is an asset of the registry (a coin by its symbol, a token by its contract address), the registry
allows the wallet to send or receive it, and its network is `true` in `networks` of `GET /v1/wallet/config`. The
registry's `send` and `receive` do not count for `Spark:BTC`, which the Spark routes pay and receive although the
registry stores it without them. The sync service reads the list from the DFX API of its own environment every five
minutes (docs/sync-service.md, "Swap assets"); a failed read keeps the last list and its time.

An open app does not ask again at an interval: when the stored list changes, is read for the first time, or is fresh
again after it was too old, the live stream sends `changed` with the kind `swapAssets` to every open stream (section
"Live events"), and the app reads this route again. The DFX API itself sends no event when its asset list changes, so a
change there reaches this service with the next read, at most five minutes later (docs/sync-service.md, "Swap assets").

The only error is 403 `WalletFeatureDisabled` while the feature is off.

### The swap of a payment

The app names the swap when it prepares the payment of the deposit: `swap` of `POST prepare` (section "`POST prepare`")
or of `POST /v1/wallet/spark/send` (section "Spark sends"), an object of exactly these three fields:

| Field           | Type   | Meaning                                                                                                                                                                                                         |
| --------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orderUid`      | string | the `uid` of the order as the DFX API answered it, 1 to 64 letters, digits, `_` or `-`                                                                                                                          |
| `targetAssetId` | string | the asset the customer receives: one that `targets` of `GET /v1/wallet/swap/assets` lists at that moment, other than the asset the payment pays                                                                 |
| `targetAmount`  | string | the amount DFX estimated, in units of that asset: a decimal string above zero without a sign or a leading zero, at most 30 digits before the point and as many after it as the asset has decimals (`"0.00019"`) |

Anything else (also `null`, a further field, a target that is not offered now, more decimals than the target has, a
`swap` together with a `sale`, or a `swap` of a payment on a Bitcoin test network, because a swap through DFX is on
production networks only) answers 400 `SwapInvalid`, and nothing is stored. The Spark wallet is on the main network in
every environment, so it has no such case. A repeated Spark send with a known
`clientRequestId` is answered with its send, also when its target is no longer offered. While the feature is off, a
request with `swap` answers 403 `WalletFeatureDisabled`. The swap changes nothing of the payment itself, and it proves
nothing: it is what the client wrote. It is stored with the prepared payment
(`bitcoin_prepared_payment.swap`), copied to the outbox row when the payment is submitted
(`btc_outgoing_transaction.swap`; a speed-up carries the same swap, a cancellation none), or stored with the Spark send
(`spark_send_request.swap`; migration `1799512000000-DfxSwap`). While the feature is on, it is answered wherever the
payment appears:

- `POST account`: `swap` of each row of `outgoing` and of `unresolvedPayment` (null for another payment), and of each
  row of `history` that is a transaction of such a payment (absent on other rows).
- Every answer of a Spark send: `dfxSwap` (null for another send). It is not called `swap` there because `swap` of a
  Spark send is its leaf swap (section "Spark sends").
- The merged history, as one entry of the kind `swap` (next section).

While the feature is off, these fields are absent.

### A swap in the history

While the features `dfxSwap` and `dfxHistory` are both on, the payment of a swap is an entry of the kind `swap` from the
first second, never a `send`, and stays one entry until its end:

| `state`      | When                                                                         | `legs`                                                                                     |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pending`    | the Bitcoin payment waits for a block, or the Spark payment is not completed | the coins paid `out`, and `targetAmount` `in` with `estimated: true`                       |
| `processing` | the payment is made and DFX has not finished                                 | the same, with DFX's amount instead of the estimate once DFX names one                     |
| `completed`  | DFX paid out                                                                 | the coins paid `out` and the coins received `in`                                           |
| `failed`     | the payment failed, or DFX stopped the swap                                  | what was paid and what came back; a payment that failed before anything moved shows no leg |
| `returned`   | DFX sent the deposit back                                                    | the coins paid `out` and what came back `in`                                               |

DFX's transaction and the payment become one entry only when the payment itself proves that it is one of the swap: DFX
names its chain transaction, for Lightning its payment hash, for Spark the id of its transfer. Only a payment that went
out is joined: a chain transaction the wallet sent, a Lightning or Spark payment that is completed. A pending or failed
one proves nothing, because two wallets of one DFX account can try to pay the same invoice, and only the settled payment
paid it; until then it is an entry of its own with its own estimate and shows nothing of DFX's transaction. The
`orderUid` of the payment proves nothing either, because a DFX account may serve several wallets: it neither joins a
payment nor shows a swap of DFX. The payout and the returned deposit belong to the entry in the same way. A payout that
DFX has not named yet is joined when it reached the wallet in exactly the amount of the swap, on Spark only when DFX
names the account's Spark address as the payout address.

A deposit that comes back over Lightning is found by what DFX says of it, because DFX names it by the id of its send
request at Spark, which the wallet never learns. It is joined to the returned swap when the wallet paid that swap over
Lightning, DFX names such a send request, and exactly one Lightning payment of exactly the refunded amount arrived
within 2 hours after DFX approved the refund (`chargebackDate`), one that fits no other returned swap. DFX sends an
approved refund with a job that runs every minute and waits at most 2 hours for its last run. In every other case, also
when DFX sends a refund later, the payment stays a `receive` of its own and the swap shows nothing that came back.

- Until DFX names the payment, the entry is the payment's own: it has the id `c-…` or `s-…`, the state `pending` or
  `processing`, and the estimate. Afterwards it has the id `d-<uid>`, unless the ids are opaque (section "History ids").
  A swap of DFX that is the wallet's by its address and names no payment of the wallet yet is a second entry until DFX
  names the payment, so no payment is ever hidden behind it.
- Every payment and receipt of the wallet is in the history exactly once, with its real amount: as an entry of its own or
  in the swaps it was joined with. On Bitcoin, Lightning and Spark a swap therefore shows coins paid or sent back only
  with a payment of the wallet that moved them. When another wallet paid the swap, or the wallet's own attempt has not
  settled, it shows nothing paid.
- A payment that a speed-up replaced stays one entry: when DFX names an earlier version of the payment, the entry takes
  the version the wallet has now, which it knows from the account's own outbox.
- The entry shows what really left the wallet and the network fee it paid, and what really arrived, also when DFX names
  another amount. When DFX names one payment for several transactions, their entries add up to exactly what the payment
  moved, in the history, on the receipts and in the CoinTracking export: each shows DFX's amount, the first swap with an
  amount also the rest and, alone, the network fee. When DFX names more than was paid, every amount is reduced in
  proportion, rounded down to a satoshi, and that first swap takes the remainder. Several swaps for which DFX names one
  receipt divide it in the same way. When DFX names the same receipt for a purchase as well, the purchase keeps the
  amount DFX names for it and the swaps divide what is left of the receipt; when the purchase has the whole receipt or
  more, the swaps show nothing coming in and no estimate, so the entries of one receipt never show more than it brought
  because of a swap. A refund is in the entry of its swap also when DFX names no asset that was paid, because the wallet
  did not pay the swap. The estimate is shown only on the swap whose order the payment names.
- A swap that pays to or from the account's Spark wallet counts as the wallet's (section "DFX history", "Which DFX
  transactions are the wallet's"); the wallet is recognised by the identity key in the Spark address, and only for swaps.
- A Spark or Lightning payment is no chain transaction: it is not in `chainTxIds`, the detail names it as `spark`.
- A swap stays in the history whole, whatever the switches of its networks say: a swap through DFX names only production
  networks (section "Wallet networks").

The sync service stores the history of such an account twice, with the swaps and without them. Each reader answers by its
own switch, so switching `dfxSwap` off shows every payment as the plain payment it is at once, without a new match.

The entry of a swap follows what happens to it as an event (CONTRIBUTING.md, hard rule on events). Three writes mark the
account's history due and send `NOTIFY history_match` in their own transaction: the one that stores or changes the
payment (the chain transaction of an outbox row with a swap, the payment of the Spark wallet that a send with a swap
names, or that send naming its payment); the one that stores or changes something that came in, on a Bitcoin address or
on the Spark wallet over Spark or Lightning, for an account that paid a swap or has one in DFX's history, so a payout or
a refund is joined to its swap at once; and the one in which the sync service stores, changes or deletes a transaction
of DFX of an account that has a swap: the swap itself, and every other transaction, because a purchase can share a
receipt on a chain with a swap and change what the swap is credited. The sync service starts the matching at once, and
the match's write of the history sends the kind `history` through the live stream (section "Live events"). The interval
of the matching is only the safety net of these writes: each write leaves a mark that its notification names, a later
write of the account adds its own and replaces none, the match takes all marks of its account and hands them on, and
the matching logs each write whose notification the listener has not received 2 seconds after its match, and none
whose notification arrives. An account keeps the marks of its newest 100 writes between two matches; writes beyond
them are logged by their number as not judged (docs/sync-service.md, "The wake of a swap"). When DFX's own history changes is still learned by reading it on
a timer (docs/sync-service.md, "Process").

Without a DFX link (section "DFX history") this service never learns what became of the swap: its entry stays
`processing`, and the payout is a `receive` of its own.

## Spark

The Breez SDK runs in the sync service; the device only signs ([docs/spark-spike.md](docs/spark-spike.md)). These
routes connect the two through the database of wallet-api only: they read and write the Spark tables of migrations
`1798200000000-SparkWallet`, `1798360000000-SparkIdentityProof`, `1799380000000-SparkSendRenew`,
`1799390000000-SparkSendSignContext`, `1799410000000-SparkSendLookup`, `1799420000000-SparkReceiveFiat` and
`1799440000000-SparkSendConfirmation`, read the Lightning-address table of `1799240000000-SparkLightningAddress`, the
lookups of `1799400000000-LnurlLookup` (for a send with `lookupId`) and the current price the sync service
keeps (`price_quote`, for a send amount in fiat), use the challenges of the transaction confirmations for the
confirmation of a send (section "Transaction confirmation"), read `open_crypto_pay_payment` and
`btc_outgoing_transaction` for a send of an OpenCryptoPay link (section "OpenCryptoPay", "Never paid twice"), and reach
nothing else. The wallet's own Lightning address
is described in [docs/lightning-address.md](docs/lightning-address.md).

A Spark identity is bound to an account only when the device proves that it holds the identity key: storing the Spark
address (`PUT /v1/wallet/addresses`) and starting a session each need a signature of a challenge of
`POST /v1/wallet/spark/identity-challenge` (the client contract is section 9 of
[docs/spark-spike.md](docs/spark-spike.md)). An identity has at most one open session, across all accounts.

A send goes to a mainnet Spark address (with an amount) or a mainnet BOLT11 invoice only; a Lightning address, an
LNURL or anything else is refused as `destination` before a request is stored, because the SDK would have to ask a
third-party server about it. A send of an LNURL lookup (`lookupId`) pays the BOLT11 invoice the sync service resolved
("A send of an LNURL lookup" below). What counts as an invoice is decided by the decoder of section "Destination" (the bech32 checksum, the
prefix `lnbc`, the amount, and tagged fields that fill the data exactly), so `POST /v1/wallet/destination` and
`POST /v1/wallet/spark/send` never disagree about one. An invoice has at most one send that is open or whose outcome
is not known yet. A send runs `requested` → `prepared` (the sync service built the package) → `signed` (the device
signed it) → `publishing` → `published`. It ends `refused` when the device declines the package, `expired` when it is
not signed and published within its lifetime, `failed` when the SDK refuses it, and `unknown` when a publish ended
without a certain outcome; the sync service then settles it from the wallet's payments and never publishes it a second
time. A send the device has not signed can be renewed (`POST send/:id/renew`): it goes back to `requested` and gets a
new package. The details of the send routes are in "Spark sends" below.

**Guard order:** the spark family first (403 `WalletFamilyDisabled` while it is off, before the token check and any
lookup), then the session (401 without a valid session), then body and parameter validation (400), then the route.
`GET lightning-address` checks the feature `lightningAddress` between the family and the session (403
`WalletFeatureDisabled` while it is off, before the token check and any lookup).

| Route                                             | Does                                                                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/wallet/spark/identity-challenge`        | a challenge for `identityPublicKey` and `purpose` (`address` or `session`), valid 120 s, single use                                                |
| `PUT /v1/wallet/spark/session`                    | starts the device session for the identity of the account's Spark address, with `challenge`, `signature`                                           |
| `DELETE /v1/wallet/spark/session`                 | ends the session (204)                                                                                                                             |
| `GET /v1/wallet/spark/state`                      | session (live or not), wallet status, balance, sync time                                                                                           |
| `GET /v1/wallet/spark/sign-requests`              | the pending sign requests; `waitSeconds` 0–25 waits on the database; every call marks the session seen                                             |
| `POST /v1/wallet/spark/sign-requests/:id/answer`  | stores the device's answer (204)                                                                                                                   |
| `POST /v1/wallet/spark/sign-requests/:id/refusal` | stores the device's refusal, a short code only (204)                                                                                               |
| `GET /v1/wallet/spark/payments`                   | the received and sent Lightning and Spark payments ("Spark payments" below), `offset` 0–10000, `limit` 1–100                                       |
| `POST /v1/wallet/spark/receive`                   | a receive request (`bolt11` or `sparkAddress`); an invoice's amount in sats or fiat                                                                |
| `GET /v1/wallet/spark/receive/:id`                | its status and, once ready, the invoice or address                                                                                                 |
| `POST /v1/wallet/spark/send`                      | a send request (Spark address with amount, or BOLT11 invoice), amount in sats or fiat, with a request id                                           |
| `GET /v1/wallet/spark/send/:id`                   | its status and, once prepared, the package the device checks and signs with its sign context, or the leaf swap to confirm first; long poll below   |
| `POST /v1/wallet/spark/send/:id/confirm/begin`    | the passkey challenge of a prepared send, bound to its id, request id, destination, amount, fee and swap; feature `transactionPasskeyConfirmation` |
| `POST /v1/wallet/spark/send/:id/confirm`          | stores that the user confirmed a prepared send (with `confirmation` while `transactionPasskeyConfirmation` is on); a leaf swap then runs, once     |
| `POST /v1/wallet/spark/send/:id/signature`        | stores the device's signature of a prepared, unexpired package (while `transactionPasskeyConfirmation` is on: of a confirmed one)                  |
| `POST /v1/wallet/spark/send/:id/refusal`          | closes a prepared send the device will not sign, a short code only: `refused`, or `failed` for the code `answer-too-large`                         |
| `POST /v1/wallet/spark/send/:id/renew`            | sends a prepared send the device has not signed back to be prepared again                                                                          |
| `GET /v1/wallet/spark/sends`                      | the sends that are not final, and those that became final in the last 24 hours                                                                     |
| `GET /v1/wallet/spark/lightning-address`          | the wallet's own Lightning address from its stored row (below); feature `lightningAddress`                                                         |

`GET /v1/wallet/spark/lightning-address` reads the account's stored Spark address and the row of
`spark_lightning_address` of its identity. No route and no process of this service writes that table, so without a
row the answer is `pending`. Response 200, one of:

- `{ "status": "pending" }`: no row of the account, or no Spark address;
- `{ "status": "pending", "id": "<uuid>" }`: the row is `requested`;
- `{ "status": "registered", "address": "<name>@<domain>" }`: the row is `registered`;
- `{ "status": "failed", "errorCode": "<code>" }`: the row is `failed` with this short code.

Error codes of these routes, besides `WalletFamilyDisabled`, `SessionRequired`, and validation errors:

| Code                          | Status | When                                                                                          |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| `SparkAddressMissing`         | 409    | the account has no stored Spark address, so no session can be started                         |
| `SparkIdentityMismatch`       | 409    | the session's identity is not that of the stored Spark address                                |
| `SparkIdentityProofRequired`  | 400    | a Spark address or session without `challenge` or without `signature`                         |
| `SparkIdentityProofInvalid`   | 403    | the challenge is unknown, used, expired or for another purpose, or the signature fails        |
| `SparkIdentityInUse`          | 409    | another account holds a live session on this identity                                         |
| `SparkSessionRequired`        | 409    | sign requests are polled without a live device session                                        |
| `SparkRequestNotFound`        | 404    | no sign, receive, or send request of this id for the account                                  |
| `SparkRequestClosed`          | 409    | the request was already answered, refused, signed, or is not in the state for this step       |
| `SparkRequestExpired`         | 410    | the sign request or the prepared package has expired                                          |
| `SparkAnswerTooLarge`         | 413    | an answer or signature is larger than 512 KiB as serialized JSON, or not JSON                 |
| `SparkTooManyOpenRequests`    | 429    | the account already has 10 open receive requests, or 10 open sends                            |
| `SparkDestinationUnsupported` | 400    | the destination is neither a mainnet Spark address nor a mainnet BOLT11 invoice               |
| `SparkAmountRequired`         | 400    | a send to a Spark address has no amount                                                       |
| `SparkAmountConflict`         | 400    | a send or a receive with `amountSats` and `amountFiat` at once                                |
| `SparkAmountInvalid`          | 400    | `amountFiat` is malformed, worth more than all bitcoin, or given for a Spark-address receive  |
| `SparkInvoiceSendOpen`        | 409    | the account has a send to this invoice that is open or not settled yet; `sendId` names it     |
| `SparkInvoiceExpired`         | 410    | the invoice of a new send, or of a send to renew, has expired                                 |
| `SparkRequestIdConflict`      | 409    | `clientRequestId` belongs to a send of the account with another destination or amount         |
| `PricesNotSynced`             | 503    | `amountFiat` without a real price of the last 120 seconds for its currency (code of "Prices") |

A send of an LNURL lookup and the confirmation of a send add the codes of "A send of an LNURL lookup"
(`SparkLookupConflict`, `LnurlLookupNotFound`, `LnurlLookupNotReady`, `LnurlLookupFailed`) and of the confirmation
below (`TransactionConfirmationRequired`, `TransactionConfirmationInvalid` and the codes of `confirm/begin`).

The limit of an answer and of a signature is 512 KiB (524,288 bytes) of the value as this service serializes it again
(compact JSON, UTF-8), `SPARK_LIMITS.maxAnswerBytes`. An answer grows with the number of leaves it covers: the answer
to `prepareClaim` for a swap of 14 leaves was 74,664 bytes, and under the former limit of 64 KiB every retry was
refused, so the send never ended. The request body adds only its field name (`{"answer":…}`, 11 bytes; `{"signature":…}`,
14 bytes), so the largest accepted answer arrives in a body of 524,299 bytes, about half of the 1 MB (1,048,576 bytes)
JSON body limit. A body over 1 MB is refused before the route with 413 `PayloadTooLarge`, whatever it holds. The sync service keeps the answers below it: it asks a device to sign for at most 48 leaves at once, and a send or
a claim over more ends with the error code `leaf-limit` (a send, `failed`) or `claim-leaf-limit` (the wallet state)
without a sign request ([docs/sync-service.md](docs/sync-service.md), Spark, "Leaf cap"). A device that gets this 413
refuses the sign request with the code `answer-too-large`; it does not send the answer again. For the signature of
a send it closes the send with `POST send/:id/refusal` and the same code. Both end the send the same way: `failed`
with the error code `answer-too-large`. Every other code of `POST send/:id/refusal` ends the send `refused`.

### Spark sends

`POST /v1/wallet/spark/send` takes:

```json
{
  "destination": "lnbc1...",
  "amountFiat": { "amount": "10.50", "currency": "chf" },
  "clientRequestId": "0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01"
}
```

| Field             | Type    | Required          | Meaning                                                                                                                                                                                                                                                                                 |
| ----------------- | ------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookupId`        | string  | no                | instead of `destination`: the id of a resolved LNURL lookup of the account (section "Lookups"); the send pays its invoice ("A send of an LNURL lookup" below)                                                                                                                           |
| `destination`     | string  | unless `lookupId` | 1 to 2048 characters, at least one that is no white space: a mainnet Spark address or BOLT11 invoice, as `normalized` of `POST /v1/wallet/destination` answers it (a `lightning:` prefix, surrounding white space, and an invoice in upper case are taken as well)                      |
| `amountSats`      | integer | no                | 1 to 2,100,000,000,000,000                                                                                                                                                                                                                                                              |
| `amountFiat`      | object  | no                | `{ "amount": string, "currency": string }` instead of `amountSats`: `amount` a decimal string with at most nine digits before the point and at most two after it, without a sign or a leading zero, above zero (`"10.50"`, `"10.5"`, `"10"`); `currency` exactly `chf`, `eur`, or `usd` |
| `clientRequestId` | string  | no                | a UUID the device makes once per payment intent                                                                                                                                                                                                                                         |

A Spark address needs an amount, `amountSats` or `amountFiat` (400 `SparkAmountRequired` without one); for an invoice
both are optional. Both at once answer 400 `SparkAmountConflict`. The JSON type check (400 `BadRequest`) covers
`destination`, `amountSats`, `clientRequestId` (a UUID), and that `amountFiat` is a JSON object; what `amountFiat`
holds is checked by the service (400 `SparkAmountInvalid`). The checks run in this order: both amounts, the shape of
`amountFiat`, the destination, the amount a Spark address needs, the request id, the expiry of the invoice, the price.

**A send that pays a swap.** The optional field `swap` names the swap through DFX whose deposit the send pays (section
"Swap", "The swap of a payment"). It is checked after the shape of `amountFiat` and before the destination: 400
`SwapInvalid`. Whether its target is offered at that moment is checked after the lookup of a known `clientRequestId`, with
the same answer, so a repeated request still finds its send. While the feature `dfxSwap` is off, a request with it answers 403 `WalletFeatureDisabled` before the
checks above. A request with a known `clientRequestId` and another `swap` than that send's (or one of the two without)
answers 409 `SparkRequestIdConflict`. While the feature is on, every answer of a send carries `dfxSwap`, the swap or null.

**A send of an LNURL lookup** ([docs/spark-scan-to-pay.md](docs/spark-scan-to-pay.md)). With `lookupId`
the destination is the invoice of the lookup's offer, which must be `status` `invoice`: 404 `LnurlLookupNotFound`, 403
`WalletFeatureDisabled` for an OpenCryptoPay link while the feature `openCryptoPay` is off, 409
`LnurlLookupNotReady` while it is pending or waits for an amount, 409 `LnurlLookupFailed` for a failed lookup (an
amount the merchant changed, an expired link, no Lightning) and for an offer whose invoice is not the one it describes
(its amount, the description hash of the metadata, the network). A `destination` next to it answers 400
`SparkLookupConflict`, `amountFiat` or an `amountSats` other than the invoice's 400 `SparkAmountConflict`. A lookup
whose quote or invoice has run out answers 410 `SparkInvoiceExpired`, at the send and again at the signature (`POST
send/:id/signature` stores nothing then) and at a renewal of the send: the way on is `POST
/v1/wallet/lnurl/lookups/:id/renew`, a new lookup with the amount the user saw (a changed amount ends it
`amountChanged`), and a new send. The send keeps the lookup and its offer as they were (`spark_send_request.lnurl_lookup_id`,
`lnurl_offer`, migration `1799410000000-SparkSendLookup`) and answers them as `lnurl: { lookupId, offer }` (null for
every other send); `invoiceExpiresAt` is the earlier of the invoice's and the offer's expiry. The offer carries the
invoice, metadata, quote and expiry, and the link, host, link id and callback. The device reads from the send only
the lookup id and the offer's invoice, to bind the send to the lookup it checked (it reads the lookup itself with `GET
/v1/wallet/lnurl/lookups/:id`); it never reads the offer's merchant, fiat, link, host, link id or callback. For its
own request of the same invoice (owner decision D1 of 2026-12-17: the device fetches that invoice from the DFX API and
signs only on an exact match; docs/spark-scan-to-pay.md, section 3) the device takes host and link id from the scanned
text and its own host list, and from the offer only the quote id; an OpenCryptoPay link scanned in the `/v1/plp` or
`/v1/paymentLink/payment` form names no link id and is refused there (`lnurl-direct`), unsigned.

**Amount in fiat.** The service converts `amountFiat` to sats itself, once, with the current price of one bitcoin in
that currency from `price_quote`, and rounds up to the next sat, so the send never falls short of the amount entered
(`"10.50"` at a price of 72514.31 is 14480 sats). The conversion is exact: the amount is counted in cents, the price is
taken as the decimal number it is stored as, and no step uses floating-point arithmetic. A price that is missing, or
whose last sync is more than 120 seconds ago (what `GET /v1/wallet/prices` calls `stale`), answers 503
`PricesNotSynced`: a send is never converted with a stale price. A price of the price simulator (docs/sync-service.md,
"Price simulator") answers the same 503: an invented price never decides how many sats move. The send stores the sats (`amountSats`), the fiat
amount, and the price used; they never change afterwards, also not when the send is renewed.

**Request id.** `clientRequestId` makes the request safe to send again, for example after its answer was lost. The
first request with an id stores the send. Every later request of the same account with that id and the same
`destination` and amount answers that same send as it is now, in whatever state, with 201, and stores nothing; it is
then checked neither against the clock (an invoice that has expired since) nor against the price nor against the open
cap. The same amount means the same `amountSats` (or none in both), or the same `amountFiat` (`"10.5"` equals
`"10.50"`, the currency must match; the sats were fixed by the first request). The same id with another destination or
amount answers 409 `SparkRequestIdConflict`. Ids are compared in lower case and are unique per account, for good: an
id is never free again. Two requests with one id at the same time store one send. A send without an id is never taken
for another one.

**An invoice that has expired** (its timestamp plus its expiry, section "Destination") answers 410
`SparkInvoiceExpired` and stores nothing.

**A second send to the same invoice.** While the account has a send to an invoice that is `requested`, `prepared`,
`signed`, `publishing`, or `unknown`, another `POST /v1/wallet/spark/send` to that invoice (without the request id of
that send) answers 409 `SparkInvoiceSendOpen`, and the error body names that send as `sendId`. This holds also while
the package of that send has run out by time and the sync service has not set it `expired` yet: the invoice is not
free, but the user is not stuck. The client reads the send (`GET send/:sendId`) and renews it
(`POST send/:sendId/renew`), which gives it a new package. Once the sync service has set the send `expired`, it no
longer holds the invoice: a new `POST` to the invoice stores a new send (201), and the expired one can still be renewed
as long as no other send holds the invoice.

**Answer.** `POST send`, `GET send/:id`, `POST send/:id/signature`, `POST send/:id/refusal`,
`POST send/:id/renew`, and `POST send/:id/confirm` answer the send (201 for the five `POST` routes, 200 for `GET`):

```json
{
  "id": "5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11",
  "destination": "lnbc1...",
  "kind": "bolt11",
  "invoiceExpiresAt": "2026-12-11T13:00:00.000Z",
  "amountSats": 14480,
  "amountFiat": { "amount": "10.50", "currency": "chf" },
  "rate": { "currency": "chf", "price": 72514.31, "time": "2026-12-11T11:59:50.000Z" },
  "clientRequestId": "0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01",
  "status": "prepared",
  "package": {},
  "signContext": { "purpose": "send", "leaves": [] },
  "swap": null,
  "lnurl": null,
  "amountSat": 14480,
  "feeSat": 3,
  "target": {},
  "paymentId": null,
  "errorCode": null,
  "createdAt": "2026-12-11T12:00:00.000Z",
  "preparedAt": "2026-12-11T12:00:02.000Z",
  "signedAt": null,
  "publishedAt": null,
  "expiresAt": "2026-12-11T12:02:02.000Z",
  "updatedAt": "2026-12-11T12:00:02.000Z"
}
```

Every field is always present; one without a value is `null`. While the feature `dfxSwap` is on, the answer also has
`dfxSwap` (section "Swap").

| Field              | Type            | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | string (UUID)   | the send                                                                                                                                                                                                                                                                                                                                    |
| `destination`      | string          | the destination as stored: the invoice in lower case, or the Spark address                                                                                                                                                                                                                                                                  |
| `kind`             | string          | `bolt11` or `sparkAddress`                                                                                                                                                                                                                                                                                                                  |
| `invoiceExpiresAt` | string or null  | for `bolt11`: when the invoice expires, ISO 8601; `null` for `sparkAddress`                                                                                                                                                                                                                                                                 |
| `amountSats`       | integer or null | the amount requested, in sats: the request's `amountSats`, or the conversion of `amountFiat`; `null` for an invoice sent without an amount                                                                                                                                                                                                  |
| `amountFiat`       | object or null  | `{ "amount": string, "currency": string }` as stored (`amount` always with two decimal places); `null` when the amount was not entered in fiat                                                                                                                                                                                              |
| `rate`             | object or null  | the price `amountFiat` was converted with: `{ "currency": string, "price": number, "time": string }`, `price` the price of one bitcoin in `currency`, `time` the source time of that quote (ISO 8601); `null` without `amountFiat`                                                                                                          |
| `clientRequestId`  | string or null  | the request id, in lower case                                                                                                                                                                                                                                                                                                               |
| `status`           | string          | `requested`, `prepared`, `signed`, `publishing`, `published`, `unknown`, `failed`, `refused`, or `expired`                                                                                                                                                                                                                                  |
| `package`          | any or null     | once prepared: the unsigned package the device checks and signs; `null` while a prepared send waits for its leaf swap (`swap`)                                                                                                                                                                                                              |
| `signContext`      | object or null  | with `package`: the sign context of the leaves the package gives away, `{ "purpose": "send", "leaves": [...] }` ("The sign context" below). It is handed through as the sync service stored it; the device reads it strictly and signs no package without it                                                                                |
| `swap`             | object or null  | set when the wallet's leaves have to be swapped with the service provider before the package can be built: `{ "sats": integer, "confirmedAt": string or null }`, the value of the leaves the swap gives away, and when the user confirmed the send with it ("Leaf swap after the confirmation" below); `null` for a send that needs no swap |
| `lnurl`            | object or null  | for a send of an LNURL lookup: `{ "lookupId": string, "offer": object }`, the lookup and its offer as they were when the send was made ("A send of an LNURL lookup" above); `null` for every other send                                                                                                                                     |
| `amountSat`        | integer or null | once prepared: the amount of the package, in sats                                                                                                                                                                                                                                                                                           |
| `feeSat`           | integer or null | once prepared: the fee of the package, in sats                                                                                                                                                                                                                                                                                              |
| `target`           | any or null     | once prepared: the target of the package                                                                                                                                                                                                                                                                                                    |
| `paymentId`        | string or null  | the id under which the payment is listed once it is sent                                                                                                                                                                                                                                                                                    |
| `errorCode`        | string or null  | a short code for a send that failed, was refused, or whose outcome is not known                                                                                                                                                                                                                                                             |
| `createdAt`        | string          | ISO 8601                                                                                                                                                                                                                                                                                                                                    |
| `preparedAt`       | string or null  | when the current package was prepared                                                                                                                                                                                                                                                                                                       |
| `signedAt`         | string or null  | when the device signed                                                                                                                                                                                                                                                                                                                      |
| `publishedAt`      | string or null  | when the package was published                                                                                                                                                                                                                                                                                                              |
| `expiresAt`        | string or null  | when the current package expires: it must be signed and published before                                                                                                                                                                                                                                                                    |
| `updatedAt`        | string          | ISO 8601                                                                                                                                                                                                                                                                                                                                    |

To show fiat next to the sats and the fee, the client multiplies with `rate.price` when the send has a `rate`, and
with the price of `GET /v1/wallet/prices` otherwise.

**Waiting for a change.** `GET send/:id?waitSeconds=<0..20>&knownStatus=<status>` is a long poll: `waitSeconds` a
whole number from 0 to 20, `knownStatus` one of the statuses above, as the client last read it. With both, the route
answers as soon as the send changes, and after `waitSeconds` with the send unchanged; the body is the send above. It
answers at once when the status already differs from `knownStatus`. With none of the two, or only one, it answers at
once. A value outside its range answers 400, also when it comes alone. The send changes when its status differs from
`knownStatus`, and also when it changes during the wait under the same status: a prepared send whose leaf swap ends
gets its package (`prepared` before and after), and a send that is renewed or whose swap is offered anew goes back to
`requested` and is prepared again, which can happen between two reads. Status alone cannot tell such a change, so the
route also ends the wait when `updated_at` of the send, which every write of a send sets, is no longer the one it read
first. A change under the same status that lands between an answer and the start of the next wait is not seen by that
wait; the client reads it in the answer that follows the deadline `waitSeconds` (after the last read, the checks and
the answer), and it ends every wait as soon as the status differs. The route registers with the one watch of the
process (`SparkSendWatch`), reads the status and `updated_at` and the whole send, checks the session once more, and
hands its wait to the watch. An event ends the wait: the triggers of the migration `1799573280000-SparkSendWait` send
`NOTIFY spark_send_wait, 'send:<id>'` in the transaction that changes the status or `updated_at` of a send or deletes
it, and `'session:<id>'` in the one that ends or deletes a session, whoever writes. Each process of wallet-api holds
one `LISTEN` connection for this channel while the family `spark` is on (`SparkSendEvents`, taken from its own
database pool), so a change reaches the waits of every process. An event between the registration and the start of
the wait ends the wait as it begins, so no change after the first read is lost. An event only wakes the request, which
reads and checks on its own; when nothing changed for it, because the event was older than its first read, it waits on
up to the same deadline. No statement reads the database for waiting requests, neither per request nor per process. The
connection proves itself by a notification it sends itself every second, whether requests wait or not (`ping:<id>`,
which no wait gets): one that does not receive it within 2 seconds counts as lost, so a connection that went silent is
found within 3 seconds. A lost connection is opened again after 100 ms, then with a backoff of at most 2 s; an attempt
whose connection or `LISTEN` has no answer within 2 seconds is given up and counts as failed. After every connect the
watch compares all waiting requests once, with one statement for the sends and one for the sessions, ends the waits that
missed a change, and logs their number as a defect of the event path; when the comparison fails or has no answer within
2 seconds, the connection counts as lost, so it runs again after the next connect. A change or an ended session that
only the read after the deadline finds, and whose event does not come within another second either, is logged as a
defect of the event path as well; the answer does not wait for that. Its session check waits for no row another
statement holds and checks the idle time again on each row it locks. A wait also ends at its deadline, at the expiry of
the request's token if that comes first, and as soon as the client has gone, each by its own timer or signal, and an
early end stops the timer. The request does nothing
while it waits and holds no database connection; after the wait it reads the status and `updated_at` again,
and the whole send once more after a change, and reads nothing more once the client has gone (also before the wait,
and between the statements of its session check). A `HEAD` request answers at once, as before, and takes no query
values. 404 `SparkRequestNotFound`, the switches (`WalletFamilyDisabled`,
`WalletNetworkDisabled`) and the session (401) answer as they do without a wait, also when they change during it.
After a wait the checks run in the order of a request without a wait: the switches of the route (the family, and the
Spark and Lightning networks together) and the session after each read of the request, so a session that ended ends
the wait with 401 whether the send changes or not; then the 404 of a send that is gone, then the network of the
send, which is also checked before the wait. The switches are read when the service starts, so they do not change
during a wait. At most 10 requests of one account (`SPARK_LIMITS.maxSendWaitsPerAccount`) wait at once in one
process; a further one answers at once. The logged response time (`response-time …`) leaves out the time from the
hand-over to the end the watch names (the time the process took the event, or the deadline; never past the deadline)
and names it at the end of the line (`waited <ms>`); for a client that went during the
wait, the time from the hand-over to the close, at most up to the deadline.

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the long poll of the sign requests finds a new request with a polling loop over the database
(`SPARK_LIMITS.pollIntervalMs`, 250 ms) instead of a database notification. That is today's state, not a pattern for a
new path.

**The sign context.** The device signs a FROST share only for a refund transaction it built itself, so it needs the
data of the leaves it signs for. The sync service hands it over, and the device checks all of it again
([docs/spark-spike.md](docs/spark-spike.md), section 6.3): `signContext` of a send for the leaves of its package
(purpose `send`), and `request.context` of a sign request, next to `request.args`, for the leaves of a
`prepareTransfer` (purpose `swap`) and of a `prepareClaim` (purpose `claim`). The endpoints hand both through
unchanged. Its form, all hex in lower case, with no other field:

```json
{
  "purpose": "send",
  "leaves": [
    {
      "leafId": "019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50",
      "nodeTx": "0300000001...",
      "directTx": "0300000001...",
      "refundSequence": 1073743824,
      "verifyingKey": "02..."
    }
  ]
}
```

| Field            | Type    | Meaning                                                                                |
| ---------------- | ------- | -------------------------------------------------------------------------------------- |
| `purpose`        | string  | `send`, `swap`, or `claim`                                                             |
| `leaves`         | array   | 1 to 48 entries: exactly the leaves the package or the request names, each once        |
| `leafId`         | string  | the id of the leaf                                                                     |
| `nodeTx`         | string  | the leaf's node transaction, raw, as hex (at most 4096 bytes)                          |
| `directTx`       | string  | the leaf's direct transaction, raw, as hex; the field is absent for a leaf without one |
| `refundSequence` | integer | the sequence of input 0 of the leaf's refund transaction as it is before the request   |
| `verifyingKey`   | string  | the leaf's verifying key, 33 bytes compressed, as hex                                  |

**Leaf swap after the confirmation.** A wallet holds its sats in leaves of fixed values. When they do not add up to
amount plus fee, they have to be swapped with the service provider first, and the device signs such a swap only
inside a send the user confirmed. So the send is prepared without a package: `status` `prepared`, `package` `null`,
`amountSat` and `feeSat` set, and `swap: { "sats": ..., "confirmedAt": null }`. The client shows amount, fee and the
swap; after the user's yes the device calls

`POST /v1/wallet/spark/send/:id/confirm` (body `{ confirmation }` while `transactionPasskeyConfirmation` is on, see
below; anything else of a body is ignored). The route only writes the database. The sync service then carries out that one swap and stores the package with its `signContext`; the send
stays `prepared`, now with `package` and `swap.confirmedAt`, and is signed with `POST send/:id/signature` as any
other.

| The send is                                                          | Answer                                        |
| -------------------------------------------------------------------- | --------------------------------------------- |
| `prepared` without a package, `swap` set, not confirmed, not run out | 201, the send with `swap.confirmedAt`         |
| confirmed already (with or without its package by now)               | 201, the send as it is; nothing changes       |
| `prepared` with its package and `swap` `null`                        | 201, the send as it is (no swap to carry out) |
| not `prepared` (requested, signed, failed, refused, expired, ...)    | 409 `SparkRequestClosed`                      |
| `prepared` for its swap, run out before the confirmation             | 410 `SparkRequestExpired`; `renew` it         |
| not a send of the account                                            | 404 `SparkRequestNotFound`                    |

The swap the user confirms is the one shown: the sync service keeps the SDK's swap package of the prepare and carries
out that one, as long as amount and fee are unchanged and its leaves are still held and worth the value shown (SDK
0.28.3 picks the leaves of a swap in an order that changes between two builds, so a swap built anew at the confirmation
could differ with nothing changed). Without a kept package (a send prepared before it was kept) or when the kept one no
longer holds, the swap is built anew and carried out only when it gives away exactly the confirmed value (its leaves may
be others of that value). When neither can be carried out (amount or fee changed, or the swap built anew is worth
something else, is over the cap, covers more leaves than the limit or has no leaf data), nothing is signed and the send
is offered anew: it is `requested` again and prepared with the swap of then, which the user confirms again
(`swap.confirmedAt` is null again); a prepare that cannot offer a swap ends the send with its code before the user is
asked.

One confirmation, one swap: the confirmation is stored once, and the sync service takes it once. `POST
send/:id/signature` for a send without a package answers 409 `SparkRequestClosed`. A renewal clears `signContext`
and `swap` with the package, so a renewed send that still needs a swap is confirmed again. A send that cannot be
prepared or swapped ends `failed` with one of these `errorCode` values, besides the ones above: `sign-context` (the
sync service has no leaf data to hand over), `package-value` (the leaves of the package are not worth exactly amount
plus fee), `swap-cap` (the swap would give away more than 1,000,000 sats), `swap-changed` (after the swap, the package
is not the payment the user confirmed), `swap-incomplete` (the leaves still do not add up after the swap),
and `swap-interrupted` (the outcome of the swap is unknown: its publish failed, or the sync service stopped during
the swap; what it moved comes back with a later sync). The states, what a repeated request does at each
point, and what remains to be trusted are in [docs/spark-spike.md](docs/spark-spike.md), sections 6.4 and 6.5.

`POST /v1/wallet/spark/send/:id/renew` takes no body (one that is sent is ignored). It is for a prepared send the
device has not signed: the package ran out before the user confirmed, or the user wants a current one.

| The send is                                                            | Answer                                                 |
| ---------------------------------------------------------------------- | ------------------------------------------------------ |
| `prepared`, not signed (its package valid or run out by time)          | 201, the send: `requested` again                       |
| `expired`, never signed (the sync service set it so)                   | 201, the send: `requested` again                       |
| `requested` (renewed before, or not prepared yet)                      | 201, the send as it is; nothing changes                |
| `signed`, `publishing`, `published`, `unknown`, `failed`, or `refused` | 409 `SparkRequestClosed`                               |
| `expired` after the device signed it                                   | 409 `SparkRequestClosed`                               |
| to an invoice that has itself expired                                  | 410 `SparkInvoiceExpired`                              |
| `expired`, and another send holds its invoice by now                   | 409 `SparkInvoiceSendOpen`, with that send as `sendId` |
| `expired`, and the account has 10 open sends                           | 429 `SparkTooManyOpenRequests`                         |
| not a send of the account                                              | 404 `SparkRequestNotFound`                             |

A renewed send keeps its `id`, `destination`, `amountSats`, `amountFiat`, `rate`, `clientRequestId`, and `createdAt`.
Its `package`, `amountSat`, `feeSat`, `target`, `paymentId`, `errorCode`, `preparedAt`, and `expiresAt` are `null`
again until the sync service has prepared a new package, and the time the sync service waits for a device session
(`SPARK_REQUEST_TIMEOUT_SECONDS`) starts again. The database carries the renewal out itself (a trigger of migration
`1799380000000-SparkSendRenew`): only a send that is `prepared` or `expired` and has no signature can go back to
`requested`, for the endpoints and the sync service alike, and its old package is cleared in the same step. A send
with a signature is therefore never prepared again, and nothing is published twice: the sync service publishes only a
`signed` send, once (docs/sync-service.md, "Publishing once"). The endpoints need no new right for it: they may still
write only `status`, `signature`, `signed_at`, `error_code`, and `updated_at` of a send, and may newly insert
`client_request_id` and the four fiat columns. Migration `1799390000000-SparkSendSignContext` adds `sign_context`,
`swap_sats`, `confirmed_at`, and `swap_started_at`: the endpoints may update `confirmed_at` and none of the others,
the sync service the other three and never `confirmed_at`, so the sync service cannot confirm a swap for the user.
The later Spark migrations add their own columns: with `1799410000000-SparkSendLookup` the endpoints may insert
`lnurl_lookup_id` and `lnurl_offer`, with `1799430000000-SparkSwapPackage` the sync service may update `swap_package`,
and with `1799440000000-SparkSendConfirmation` the endpoints may update `passkey_confirmed_at`, `confirmed_amount_sat`
and `confirmed_fee_sat`. Migration `1799450000000-SparkLeafKey` adds `spark_leaf_key`, the leaf public keys the device
answered, which only the sync service reads and writes (docs/spark-spike.md, section 4); the endpoints get no right on
it. With `1799556360000-OpenCryptoPaySend` the endpoints may insert `open_crypto_pay_id` (section "OpenCryptoPay").

`GET /v1/wallet/spark/sends` lists the sends of the account, from the database only, so the device needs no storage
of its own for an unfinished payment (owner decision of 2026-12-11: that logic belongs in this service). After a
restart, or on another device of the account, the client reads the list and goes on with each send by its `status`; it
finds the payment intents it started by `clientRequestId`. Guards as every Spark route (family, then session).

- Query `open` (optional): exactly `true` or `false`; anything else answers 400 `BadRequest`.
- Without `open`, or with `open=false`: every send that is not final (`requested`, `prepared`, `signed`, `publishing`,
  `unknown`), and every send that became final (`published`, `failed`, `refused`, `expired`) within the last 24 hours,
  so the client can show the end of a payment it started.
- With `open=true`: only the sends that are not final.
- Bounds: at most 50 sends that are not final (the newest; an account has at most 10 open sends, the rest is room for
  sends with an `unknown` outcome) and at most 20 final ones (those that ended last). There is no paging.
- Order: newest first by `createdAt`.

Response 200, `sends` always present (empty when there is none), each entry exactly the send of `GET send/:id` above,
`clientRequestId` included:

```json
{ "sends": [{ "id": "5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11", "status": "prepared", "clientRequestId": null }] }
```

(The example shows three of the fields of a send.) The route raises no code of its own. The payment history is
`GET /v1/wallet/spark/payments`; a `published` send names its payment there as `paymentId`.

`POST send/:id/signature` answers 410 `SparkRequestExpired` for a package that has run out by time and 409
`SparkRequestClosed` for a send that is not `prepared`; after a 410 the client renews the send.

## Destination

`POST /v1/wallet/destination` tells the wallet's one send field what it was given: the raw text of a QR code, a paste
or a manual entry. The app sends the text as it is and shows what the answer says; it decodes nothing itself
(section "Where the logic lives"). The route decodes its input and reads the family switches. It reaches no other
service and reads no table besides the session and, for a token payment of an EVM network, the asset registry: an LNURL or a Lightning address needs a lookup at another server, and
this route never looks one up ([docs/architecture-rule.md](docs/architecture-rule.md)). The sync service looks up a
target of a listed DFX API host (`resolver` `service`); a third-party LNURL server is asked by the device itself (owner
decision D2, `resolver` `device`), never by this service.

The route is behind the feature switch `destinationCheck` of `walletFeatures` (`GET /v1/wallet/config` answers it
under `features`). Its value per environment is stated only in `src/config/environments/<env>.ts` (section "Features");
the tests of the feature switch it on and off themselves.

**Guard order:** the feature switch first (403 `WalletFeatureDisabled` while it is off, before the session check), then
the session (401 `SessionRequired` without one, 401 `SessionInvalid` for one that is not live), then the JSON type
check of the body (400 `BadRequest`), then the budget of the account (429 `DestinationRateLimited`: 60 requests per
account and minute in each running instance, refusals included), then the classification. The route belongs to no
wallet family: it answers while `bitcoin` or `spark` is off.

Request:

```json
{ "input": "bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.001", "blockchain": "Bitcoin" }
```

- `input` (required): a string of 1 to 2048 characters with at least one character that is no white space. Surrounding
  white space is dropped.
- `blockchain` (optional, default `Bitcoin`): the blockchain id of the Bitcoin routes the wallet pays on, a string of
  at most 64 characters. A Bitcoin address is read for this network, exactly as
  `POST /v1/wallet/bitcoin/:blockchain/prepare` reads its destination. An id the Bitcoin routes do not answer for
  (unknown, or `BitcoinRegtest` on `prd`) answers 404 `EsploraNotConfigured`, their code, whatever the input is.

Response 200 (the route stores nothing, so it does not answer 201):

```json
{
  "kind": "bitcoinAddress",
  "family": "bitcoin",
  "normalized": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
  "blockchain": "Bitcoin",
  "amountSats": 100000,
  "amountSource": "uri"
}
```

| Field           | Type    | Present                                                                      | Meaning                                                                                                                                                                                                   |
| --------------- | ------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`          | string  | always                                                                       | `bolt11`, `sparkAddress`, `bitcoinAddress`, and while the switch of the target is on (`openCryptoPay` or the lookup `lnurl`) `lnurlPay` or `lightningAddress`                                             |
| `family`        | string  | always                                                                       | the wallet family that pays it: `spark` for `bolt11`, `sparkAddress`, `lnurlPay` and `lightningAddress`, `bitcoin` for `bitcoinAddress` and for an OpenCryptoPay link that only Bitcoin can pay           |
| `openCryptoPay` | boolean | `true` on an OpenCryptoPay link, absent otherwise                            | the link is paid through `POST /v1/wallet/open-crypto-pay/payments` (section "OpenCryptoPay")                                                                                                             |
| `resolver`      | string  | for `lnurlPay` and `lightningAddress`                                        | `service`: a pay request of a listed DFX API host, resolved by the sync service in a lookup; `device`: a third-party server, whose invoice the device fetches itself (only a `lnurlPay` can be `service`) |
| `normalized`    | string  | always                                                                       | the destination as the send routes take it: the invoice in lower case without a prefix, the Spark address, or the Bitcoin address in its canonical form (bech32 in lower case)                            |
| `blockchain`    | string  | for `bitcoinAddress`                                                         | the blockchain id for `/v1/wallet/bitcoin/:blockchain/prepare`: the request's, or `Bitcoin`                                                                                                               |
| `amountSats`    | integer | when an amount is named                                                      | the amount to pay, in sats: the amount of the invoice, or the `amount` of a BIP-21 URI                                                                                                                    |
| `amountSource`  | string  | with `amountSats`                                                            | `invoice`: the amount the BOLT11 invoice carries; `uri`: the `amount` of a BIP-21 URI                                                                                                                     |
| `uriAmountSats` | integer | for `bolt11` from a BIP-21 URI whose `amount` differs from the invoice's     | the `amount` of the URI, in sats; `amountSats` is the invoice's                                                                                                                                           |
| `expiresAt`     | string  | for `bolt11`                                                                 | when the invoice expires, ISO 8601                                                                                                                                                                        |
| `address`       | string  | for `lightningAddress`                                                       | the Lightning address in lower case                                                                                                                                                                       |
| `fallback`      | object  | for the `bitcoinAddress` of a BIP-21 URI whose `lightning` value is not paid | `{ "from": "lightning", "reason": string }` (the reasons below, "A BIP-21 URI")                                                                                                                           |

For an EVM destination (`kind` `evmAddress`, `family` `evm`) `normalized` is the recipient with its EIP-55 checksum, and
the answer adds `networks` (string array, always), and for an ERC-681 request `network`, `assetId` and, when it names
one, `amount` (a decimal string in the smallest unit of the asset). It has no `amountSats`.

What the input can be:

- **A BOLT11 invoice** of Bitcoin mainnet (`lnbc...`), in all lower or all upper case, with or without the prefix
  `lightning:` (any letter case): `kind` `bolt11`. The decoder (`src/spark/bolt11.ts`) is pure and checks the form
  only: the bech32 checksum, the prefix, the amount, and that the tagged fields fill the data between the timestamp and
  the signature exactly. It verifies no signature and asks for no field (payment secret, features; it reads the
  payment hash and the description hash for the LNURL checks of the sync service but requires neither); the SDK in
  the sync service does that when it prepares the payment, so an invoice this route accepts can still fail
  there. `amountSats` is the invoice's amount; an invoice without an amount has none. BOLT11 counts millisatoshi: an
  amount that is no whole number of sats is rounded up to the next sat (1500 millisatoshi answer 2). `expiresAt` is
  the invoice's timestamp plus its expiry field `x` (the first one), 3600 seconds without one; an expiry of more than
  100 years is held at 100 years.
- **A Spark address** of mainnet (`spark1...`, lower case only, the rules of section "Spark addresses"), with or
  without the prefix `lightning:`: `kind` `sparkAddress`, never with an amount.
- **A Bitcoin address** on the network of `blockchain` (P2PKH, P2SH, P2WPKH, P2WSH, or P2TR): `kind`
  `bitcoinAddress`.
- **An LNURL-pay or a Lightning address of a reachable host**, only while its switch is on: the feature
  `openCryptoPay` for an OpenCryptoPay link of a listed DFX API host, the lookup `lnurl` of `walletLookups` for every
  other, third-party servers included (section "Lookups"): an LNURL (`lnurl1...`, with or without
  `lightning:`), an `lnurlp://` URI, a link with an LNURL in its `lightning` parameter (the DFX payment page
  `https://app.dfx.swiss/pl?lightning=LNURL1...`), a DFX API payment-link URL (`/v1/lnurlp/<id>`, `/v1/plp`,
  `/v1/paymentLink/payment`): `kind` `lnurlPay`; `name@domain`: `kind` `lightningAddress` with `address`. `normalized`
  is the URL of the pay request. The host must be on the fixed list of the environment (`resolver` `service`: the sync
  service resolves it in a lookup, src/sync/lnurl/lnurl-resolver.ts) or, owner decision D2, a third-party LNURL
  server: a public name over https on the default port without user info (`resolver` `device`: the device fetches the
  pay request and the invoice itself and sends that invoice as a BOLT11 destination; this service asks nothing there;
  `src/config/lnurl-hosts.ts`, [docs/spark-scan-to-pay.md](docs/spark-scan-to-pay.md), section 4; OpenCryptoPay only
  on the fixed list). A listed DFX API host is never a third-party server: only its public `lnurlp` routes (a pay
  request `/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`) are resolved, so a Lightning address of such a host
  (`name@api.dfx.swiss`, `/.well-known/lnurlp/…`; the DFX API has no such route) and every other path of it answer
  `DestinationUnsupported` with `reason` `hostNotAllowed` as well (`LnurlHostList.reachable`); every other host answers `DestinationUnsupported` with `reason` `hostNotAllowed` and the sentence of that
  reason as `userMessage` ("This payment request leads to a server the wallet does not pay. …",
  `WALLET_ERROR_REASONS`), and LNURL-withdraw, -auth and -channel answer `DestinationUnsupported` as well. While the
  switch of a target is off it answers `DestinationUnsupported` as below. An OpenCryptoPay link carries
  `openCryptoPay: true`; while `spark` or the network `Lightning` is off and Bitcoin mainnet is on (on `loc` also
  `BitcoinRegtest`), it is answered with `family` `bitcoin`, also from the `lightning` value of a BIP-21 URI (below).
- **A BIP-21 URI**, `bitcoin:<address>?amount=<BTC>&lightning=<invoice>`; the scheme and the parameter names in any
  letter case, values percent-decoded, unknown parameters ignored. When it carries a `lightning` invoice that a send
  can still pay (a mainnet BOLT11 invoice that has not expired) and the spark family is on, the answer is that invoice
  (Lightning first); the address is then not looked at. Next, when its `lightning` value is an LNURL-pay or a
  Lightning address that the item above would answer (the spark family and the switch of the target on, a reachable host, no
  LNURL-withdraw, -auth or -channel), the answer is that `lnurlPay` or `lightningAddress`, with the URI's `amount` as
  below (Lightning first as well); a `lightning` value that the item above would refuse is not answered as a refusal,
  since the URI names an address to pay instead. That address is never paid silently (owner decision of 2026-12-17):
  the answer carries `fallback: { from: "lightning", reason }`, the reason being `expired` or `otherNetwork` (an
  invoice), `hostNotAllowed` (an LNURL-pay or Lightning address that is neither a public `lnurlp` route of a listed host nor of a
  reachable third-party server), `unsupported` (the spark
  family or the switch of the target is off, LNURL-withdraw, -auth or -channel, a Spark address) or `unrecognized`; the client shows
  the payment as on-chain, not Lightning, with its on-chain fee, and the user confirms that. A URI without a
  `lightning` value has no `fallback`. Otherwise the answer is the address, with `amount` converted to sats digit by digit (no floating point): up to
  eight decimal places, further ones only zeros, at most 21 million BTC; an `amount` of zero counts as none. A URI
  without an address (`bitcoin:?lightning=...`) answers what its `lightning` value is by the rules of this list.
- **An EVM address**, only while the family `evm` is on: `0x` and 40 hex digits, all in one case or with the right
  EIP-55 checksum, and not the zero address. `networks` are the effective EVM networks: the address is the same on each.
- **An ERC-681 request**, only while the family `evm` is on: `ethereum:[pay-]<address>[@<chain id>][?value=<amount>]`
  for the native coin, or `ethereum:[pay-]<contract>[@<chain id>]/transfer?address=<recipient>&uint256=<amount>` for a
  token of the asset registry. Without a chain id it is `Ethereum`; outside `prd` the real and the simulated chain ids
  both name their network ([docs/evm-foundation.md](docs/evm-foundation.md), section 2). An amount may have a fraction
  and an exponent (`2.014e18`) and must be a whole number of the smallest unit; zero counts as none. `networks` holds
  only the network of the request. The gas parameters (`gas`, `gasLimit`, `gasPrice`) are ignored, because the wallet
  sets its own; every other parameter is an argument of the function and has to belong to the payment. `receive` of the asset plays no part: the
  request pays somebody else, and `send` says whether the wallet can.

**The amount of a BIP-21 URI with a Lightning answer** (owner decision of 2026-12-11). `amountSource` says where
`amountSats` comes from, so nothing has to be guessed:

- The invoice carries an amount: `amountSats` is the invoice's amount and `amountSource` is `invoice`. That amount is
  what Lightning pays; the client sends the Spark send without an amount. When the URI names another `amount`, the
  answer also carries it as `uriAmountSats` (the invoice's amount stays `amountSats`), so the client can show that the
  two differ; the URI's amount is never paid and never silently dropped. The two are compared in sats, the invoice's
  rounded up as above; equal amounts answer no `uriAmountSats`.
- The invoice carries no amount and the URI names one: `amountSats` is the URI's `amount`, converted exactly as for
  the address, and `amountSource` is `uri`. The client shows it for confirmation and sends it with the Spark send as
  `amountSats`, because the invoice itself fixes none.
- Neither names an amount: no `amountSats` and no `amountSource`; the user enters one.

For a `bitcoinAddress` answer `amountSource` is always `uri`. A URI without an address whose `lightning` value is a
Spark address or a Bitcoin address takes the URI's `amount` the same way (`amountSource` `uri`).

Errors, besides `WalletFeatureDisabled`, the session codes, `BadRequest`, and `EsploraNotConfigured`. All five are in
the catalog `src/common/wallet-error-catalog.ts`, so the answer adds `userMessage` and `retryable` (section "Bitcoin
on-chain"):

| Code                      | Status | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DestinationUnrecognized` | 400    | the text is none of the above, or a BIP-21 URI that is malformed (an `amount` that is no exact number of sats, `amount` or `lightning` given twice, a value that cannot be percent-decoded, an address that is none)                                                                                                                                                                                                                                                                                                                                                                              |
| `DestinationUnsupported`  | 400    | recognised but not offered: an LNURL (`lnurl1...`, or a URI with the scheme `lnurlp`, `lnurlw`, `lnurlc`, or `keyauth`) or a Lightning address (`name@domain`) while the target's switch is off; while it's on, LNURL-withdraw, -auth and -channel, and (`reason` `hostNotAllowed`) a target that is neither a public `lnurlp` route of a listed DFX API host nor a third-party server the device may ask (a Lightning address of a listed host included); a BOLT11 invoice or Spark address while `spark` is off, a Bitcoin address while `bitcoin` is off, a BIP-21 URI with a `req-` parameter |
| `DestinationOtherNetwork` | 400    | a BOLT11 invoice of testnet, signet, or regtest (`lntb`, `lntbs`, `lnbcrt`), a Spark address of a test network (`sparkt`, `sparks`, `sparkrt`, `sparkl`), or a Bitcoin address that is valid on another Bitcoin network than `blockchain`                                                                                                                                                                                                                                                                                                                                                         |
| `DestinationExpired`      | 400    | a mainnet BOLT11 invoice whose `expiresAt` is not in the future                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DestinationRateLimited`  | 429    | the account used its 60 requests of the last minute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

While the family `evm` is on, an EVM destination is refused with 400 and the first of these that applies. Each `reason`
has a `userMessage` of its own. While the family is off, all such text is `DestinationUnrecognized`.

| Code                      | `reason`            | When                                                                                                                                                                                                                                                                                                                          |
| ------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DestinationUnsupported`  | `notAPayment`       | an `ethereum:` text that is no ERC-681 payment: another function than `transfer(address,uint256)` with exactly these arguments in this order, an argument beside a payment of the native coin, no target or recipient, a wrong amount, `value` or a gas parameter given twice, or a `value` above zero beside a token payment |
| `DestinationOtherNetwork` | none                | the chain id is that of no EVM network of the wallet, or the network is off                                                                                                                                                                                                                                                   |
| `DestinationUnsupported`  | `nameNotSupported`  | an ENS name in place of an address, or a name ending in `.eth` on its own                                                                                                                                                                                                                                                     |
| `DestinationInvalid`      | `evmAddressInvalid` | an address with a wrong checksum, or the zero address                                                                                                                                                                                                                                                                         |
| `DestinationUnsupported`  | `assetNotListed`    | the contract is not in the asset registry of that network                                                                                                                                                                                                                                                                     |
| `DestinationUnsupported`  | none                | an address on its own while no EVM network is effective                                                                                                                                                                                                                                                                       |

The order of the checks for a Spark destination is: family off (`DestinationUnsupported`), other network
(`DestinationOtherNetwork`), expired (`DestinationExpired`); for a Bitcoin address: no address at all
(`DestinationUnrecognized`), family off (`DestinationUnsupported`), other network (`DestinationOtherNetwork`). In an
environment where the spark family is off ("Wallet families"), an invoice or a Spark address answers
`DestinationUnsupported`, and a unified QR code answers its Bitcoin address.

One source of truth: the classifiers are those of the routes that carry the payment out. A `bolt11` or `sparkAddress`
answer is exactly what `POST /v1/wallet/spark/send` takes as `destination` (`readSparkInput`,
`src/spark/spark-destination.ts`), and a `bitcoinAddress` answer exactly what
`POST /v1/wallet/bitcoin/:blockchain/prepare` takes on that blockchain (`readDestination`,
`src/bitcoin/bitcoin-network.ts`). This route does not check what only those routes can know: the balance, the dust
limit, an address of the wallet itself, or whether the SDK can pay the invoice.

### Spark payments

`GET /v1/wallet/spark/payments` lists the Lightning and Spark payments of the account, received and sent, from the
database only: the rows the sync service stored from the wallet's payments (`spark_payment`). It is the list a client
shows as the Lightning part of its history; the client needs no logic of its own and no knowledge of the SDK. Guards as
every Spark route (family, then session).

- Query `offset` (0 to 10000, default 0) and `limit` (1 to 100, default 20); anything else answers 400 `BadRequest`.
- Order: newest first by `time`. `offset` and `limit` count the payments of this list.
- A payment the SDK reports with another method (a token, an on-chain deposit or withdrawal) is not listed: this
  service starts none, and its amount is no amount in sats of this list.

Response 200, `payments` always present (empty when there is none):

```json
{
  "payments": [
    {
      "id": "0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2b",
      "direction": "out",
      "kind": "lightning",
      "status": "completed",
      "amountSats": 2500,
      "feeSats": 3,
      "time": "2026-12-14T10:15:30.000Z",
      "invoice": "lnbc25u1p…",
      "address": null,
      "description": "tea"
    }
  ]
}
```

| Field         | Type           | Meaning                                                                                                                                                      |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`          | string         | the id of the payment, unique per account and stable; `paymentId` of a send (`GET send/:id`) names it                                                        |
| `direction`   | string         | `in` (received) or `out` (sent); no other value                                                                                                              |
| `kind`        | string         | `lightning` (paid over a BOLT11 invoice) or `spark` (a transfer between Spark wallets); no other value                                                       |
| `status`      | string         | `pending` (not final yet), `completed` (final: the amount arrived or left), or `failed` (final: nothing arrived or left); no other value                     |
| `amountSats`  | number         | the amount in sats, without the fee; a whole number                                                                                                          |
| `feeSats`     | number         | the fee the wallet paid in sats                                                                                                                              |
| `time`        | string         | the time of the payment, ISO 8601 in UTC with milliseconds                                                                                                   |
| `invoice`     | string or null | the BOLT11 invoice of the payment: the one the wallet reports, else the invoice of the account's send that made it; `null` when neither names one            |
| `address`     | string or null | the Spark address a sent payment went to, from the account's send that made it; `null` for a received payment and for a payment no send of this service made |
| `description` | string or null | the description of the invoice of a Lightning payment, as the wallet reports it; `null` when it has none                                                     |

Every field is always present. A `pending` payment may still change with a later sync; a final one does not. The
list answers what the sync service stored last: `GET /v1/wallet/spark/state` says when
(`wallet.syncedAt`).

While the feature `transactionPasskeyConfirmation` is on (section "Transaction confirmation"), every prepared send is
confirmed before the device signs anything, with the passkey or, for an e-mail account, with its wallet password:

1. `POST /v1/wallet/spark/send/:id/confirm/begin` (200; 403 `WalletFamilyDisabled` while `spark` is off, then 403
   `WalletFeatureDisabled` while the feature is off, both before the session check) answers the challenge of `TransactionConfirmations.begin` for the send as it is prepared now, in
   the form of the account's kind (`kind` `passkey` with WebAuthn options, or `password` for an e-mail account), with
   `challengeId` and `sendId`. Its last 32 bytes are SHA-256 of `dfx-wallet-spark-send-confirmation:v1`, the lower-case
   send id, the lower-case request id (empty without one), the destination as stored, `amountSat`, `feeSat` and the
   sats of the leaf swap (empty without one), one per line. 404 `SparkRequestNotFound`, `PasskeyCredentialNotFound`;
   409 `SparkRequestClosed` (not prepared, or no amount and fee yet), `ConfirmationKeyMissing` (an e-mail account
   without a stored confirmation key); 410 `SparkRequestExpired`; 429 `PrepareRateLimited` (the budget of the
   confirmation begins), `ChallengeRateLimited`; 503 `ChallengeLockBusy`.
2. `POST /v1/wallet/spark/send/:id/confirm` with `confirmation` (`{ challengeId, response }`, or an e-mail account's
   `signature`): checked as on the Bitcoin submit (403 `TransactionConfirmationRequired` without it, 400
   `TransactionConfirmationInvalid` for one that is not a fresh confirmation of this account and session for exactly
   this send as it is prepared now: another passkey, another send, another fee, a used challenge), then used up in the
   transaction that stores `passkey_confirmed_at`, `confirmed_amount_sat` and `confirmed_fee_sat` (migration
   `1799440000000-SparkSendConfirmation`), only while the send still has exactly that amount, fee and swap. A send that
   waits for its leaf swap is confirmed for the swap in the same statement. A repeat for a send confirmed with its
   current amount and fee answers the send and checks nothing again.
3. `POST /v1/wallet/spark/send/:id/signature` stores only the signature of a package whose `amountSat` and `feeSat` are
   exactly the confirmed ones (403 `TransactionConfirmationRequired` otherwise, nothing stored). A renewal clears the
   confirmation: a send prepared anew is confirmed again.

## OpenCryptoPay

The feature `openCryptoPay` pays an OpenCryptoPay link of the DFX API (section "Lookups" says which links these are) with
every way of paying the link offers and this wallet serves (`OPEN_CRYPTO_PAY_METHODS`,
`src/open-crypto-pay/open-crypto-pay.ts`):

| `id`                 | Family    | Network        | Asset                                  | Carried out by                                                                                         |
| -------------------- | --------- | -------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Lightning:BTC`      | `spark`   | `Lightning`    | `Spark:BTC`                            | an LNURL lookup and a Spark send (sections "Lookups" and "Spark sends")                                |
| `Bitcoin:BTC`        | `bitcoin` | `Bitcoin`      | `Bitcoin:BTC`                          | a Bitcoin payment the device signs and the **provider** broadcasts (below)                             |
| `<network>:<symbol>` | `evm`     | an EVM network | the asset of the registry with that id | a payment of the family `evm` the device signs and the **provider** broadcasts (below, "EVM networks") |

The ways of the EVM networks are not in that list: they follow from the asset registry (`wallet_asset`, section
"Assets"). Each asset the wallet sends (`send`) on an EVM network that pays a link here is a way of paying, with the id of
the registry as its `id` (`Polygon:USDT`; the provider names the method by the network and the asset by the symbol). It is
offered only when the link offers it **and** the wallet serves it: the family `evm` and the network are on, and the
environment is `prd` (`openCryptoPayEvmNetworks`). Everywhere else the EVM networks are simulated (section "EVM
networks"), a payment there is signed for the chain id of the simulation, and no provider could take it, so no EVM way is
offered and nothing is asked for one. A way that was offered while its network paid a link stays in `methods` with
`available` `false` and the `reason` `networkOff` once it does not.

A further asset or network outside the EVM networks is one more entry of that list: the routes, the payment and the table
name a way of paying only by its `id`, family, network, asset and decimals. A way the link offers and the wallet does not
serve is left out.

The environment decides which Bitcoin network pays (`openCryptoPayBitcoin`), never the client: `BitcoinRegtest` where that
network is effective, which it is only on `loc`, else mainnet. On `loc` the way keeps its `id` and is answered with the
network `BitcoinRegtest` and the asset `BitcoinRegtest:BTC`, so a local DFX API that takes regtest coins can be paid.

The routes read and write only the database; the sync service asks the provider ([docs/sync-service.md](docs/sync-service.md),
"OpenCryptoPay"). They are the same for a passkey account and a password account.

**Guard order.** 403 `WalletFeatureDisabled` while the feature is off; 403 `WalletFamilyDisabled` while every family
that pays a link is off (`spark`, `bitcoin`, and `evm` where its networks pay one), 403 `WalletNetworkDisabled` while
each of their networks is switched off (`Lightning`, `Bitcoin`, and the EVM networks that pay a link); the session
(401); the body (400); the budget (429 `OpenCryptoPayRateLimited`: 20 opened, renewed or selected payments per account
and minute in each running instance; the steps that prepare and submit take the budgets of the Bitcoin `POST prepare` and
`POST submit`, as the routes of the EVM networks do). The Bitcoin steps also need the family `bitcoin` and its network,
the EVM steps the family `evm` and the network of the chosen way. A payment of another account is 404
`OpenCryptoPayNotFound`.

| Route (`/v1/wallet/open-crypto-pay/payments`) | Body                                                                                                  | Answer                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `POST /`                                      | `input`: the scanned text (1 to 2048 characters)                                                      | 201, the payment, `resolving`                                                                         |
| `GET /:id?waitSeconds=0..20`                  |                                                                                                       | 200, the payment; waits on the database while it is `resolving`, `selecting` or `submitted`           |
| `POST /:id/renew`                             |                                                                                                       | 201, a new payment of the same link with a fresh quote; one still `resolving` or `selecting` as it is |
| `POST /:id/select`                            | `methodId`                                                                                            | 200, the payment                                                                                      |
| `POST /:id/prepare`                           | `addresses`, `changeAddress`, `feeRate` or `feeRateSatPerVb`, `includeUnconfirmed`, `bip32Derivation` | 201, the answer of the Bitcoin `POST prepare` and `paymentId`                                         |
| `POST /:id/submit`                            | as the Bitcoin `POST submit`                                                                          | 202, the answer of the Bitcoin `POST submit` and `paymentId`                                          |
| `POST /:id/recover/prepare`                   | `changeAddress`, `feeRate` or `feeRateSatPerVb`                                                       | 201, as `prepare`, and `originalFee` (sats) and `originalTransaction` (signed, hex) of the payment    |
| `POST /:id/recover/submit`                    | as the Bitcoin `POST submit`                                                                          | 202, as `submit`                                                                                      |
| `POST /:id/evm/prepare`                       | `fee`: `slow`, `normal` or `fast`                                                                     | 202, the payment of the EVM `POST prepare` (`estimating`) and `paymentId`                             |
| `POST /:id/evm/submit`                        | as the EVM `POST submit`: `prepareId`, `transaction`, `confirmation`                                  | 202 while `queued`, else 200: the payment of the EVM `POST submit` and `paymentId`                    |

A prepared Bitcoin payment is confirmed with the passkey and released through the Bitcoin routes
(`POST /v1/wallet/bitcoin/Bitcoin/prepare/:prepareId/confirm/begin` and `…/cancel`; the network is the `blockchain` of
the prepared payment). A prepared payment of an EVM network is read, confirmed and released through the routes of that
family (`GET /v1/wallet/evm/:network/payments/:prepareId`, `POST …/prepare/:prepareId/confirm/begin` and `…/cancel`;
section "Sending on an EVM network"), with the `network` of the `evm` block. Each answer of such a payment, and of the
cancellation that takes it back, names this payment as `openCryptoPayId`, also in `outgoing` of the account
(`GET /v1/wallet/evm/:network/account`), as the outgoing transactions of the Bitcoin account do.

**The payment.** `id`, `status`, `errorCode`, `link`, `merchant` (`displayName`, `recipientName`), `description`,
`requested` (`currency`, `amount`), `quote` (`id`, `expiresAt`), `methods` (`id`, `family`, `network`, `assetId`,
`symbol`, `decimals`, `amount` in base units, `available`, and `reason` `networkOff` or `providerUnavailable`),
`selectedMethodId`, `amountChanged` (a renewal asks for something else than the user saw), `lightning` (`lookupId`),
`bitcoin` (`address`, `amountSats`, `minFeeRateSatPerVb`, `txid`, `outcomeUnknown`, `recoverableAt`), `evm` (below),
`createdAt`, `updatedAt`.

`evm` is null unless a way of an EVM network is chosen and the provider named where it pays, or a transaction was signed
for it:

| Field            | Content                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `network`        | the EVM network of the way, the `:network` of the routes of the family                                                    |
| `chainId`        | the chain id the provider named, which is the one the payment is signed for (a number)                                    |
| `assetId`        | the asset of the registry that pays                                                                                       |
| `contract`       | the contract of a token with its EIP-55 checksum; null for the coin of the network                                        |
| `recipient`      | the address that is paid, with its EIP-55 checksum                                                                        |
| `amount`         | in the smallest unit of the asset, a decimal string                                                                       |
| `minGasPrice`    | the lowest price per gas the provider takes, in wei, a decimal string; `0` when it names none                             |
| `prepareId`      | the payment of the family `evm` that pays: the one that was signed, else the newest prepared one; or null                 |
| `state`          | the state of the signed transaction (`queued`, `broadcast`, `confirmed`, `rejected`, `reverted`, `replaced`); null before |
| `hash`           | the hash of the signed transaction; null before                                                                           |
| `outcomeUnknown` | it was handed to the provider and nothing is known of it yet                                                              |
| `recoverableAt`  | from when on the nonce may be taken back (ISO 8601); null while it may not                                                |

| `status`    | Meaning                                                                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolving` | the sync service reads the link                                                                                                                                                                                         |
| `offered`   | read: the user chooses a way of paying                                                                                                                                                                                  |
| `selecting` | chosen: the sync service asks the provider for the address                                                                                                                                                              |
| `ready`     | can be paid: through the lookup `lightning.lookupId`, or `prepare`                                                                                                                                                      |
| `submitted` | signed and stored; its outcome is not known                                                                                                                                                                             |
| `accepted`  | the provider took the transaction and broadcast it                                                                                                                                                                      |
| `confirmed` | the Lightning payment went through, or the transaction is in a block (on an EVM network: at the confirmed depth, and it moved the asset)                                                                                |
| `failed`    | `errorCode` `unreachable`, `malformedAnswer`, `nothingToPay`, `alreadyPaid`, `noMethod`, `amountMismatch`, `amountChanged`, `refused`, or `reverted`: the transaction of an EVM network is in a block and moved nothing |
| `expired`   | the quote ran out before it was paid, or the link asks for another payment now                                                                                                                                          |
| `rejected`  | nothing left the wallet: the provider refused the transaction (`refused`), or never got it before the quote ran out (`expired`)                                                                                         |
| `recovered` | the coins were taken back; on an EVM network the nonce was used by the cancellation or by another transaction                                                                                                           |

**Lightning.** `select` writes an LNURL lookup of the link at the offered amount; from `lightning.lookupId` on the
payment is a Spark send like every other of a lookup, the device's direct check included
([docs/spark-scan-to-pay.md](docs/spark-scan-to-pay.md), section 3). A `published` send is `submitted` until its stored
payment (`spark_payment`) went through (`confirmed`); one that came back leaves the payment `ready` again while the quote lasts. The lookup asks
the provider again and may get another quote: when it fails, the payment is `failed` (or `expired`) too, with
`amountChanged` when the merchant changed the amount since the user saw it. `renew` then shows the new amount. It takes
an invoice only of the provider's payment the user was offered (`lnurl_lookup.seen_payment_id`): when the link asks for
another one by then, also of the same amount, it gets no invoice and the payment is `expired`; `renew` shows the new one.
So an offer whose quote names no payment has Lightning not `available` (`providerUnavailable`).

A payment keeps its lookup when another way is chosen, as its Spark send can still be signed: the payment is then
`submitted` or `confirmed` by that send, whatever `selectedMethodId` says, and `lightning` names the lookup. Before that
`lightning` is null while another way is chosen. Choosing Lightning again answers the same lookup; only a failed one,
which has no invoice, is replaced, also when Lightning still is the chosen way. A send of a renewed lookup
(`POST /v1/wallet/lnurl/lookups/:id/renew`) counts for the payment as well: `lightning` then names the lookup of that
send. The lookup, its renewals and their sends keep the payment the lookup was made for (`open_crypto_pay_id`, migration
`1799556360000-OpenCryptoPaySend`), so two payments of the account for the same payment of the provider never show each
other's send. An instance of the version before that migration writes the column empty while a rollout runs. A renewal of
such a lookup takes the payment that names the lookup, and a send without one counts for the payment its lookup names,
else for the one that names its lookup. A lookup such an instance renewed is named by nothing: its send shows on no
payment, and the account still cannot pay a second time (below).

**Bitcoin.**

1. `select` has the sync service ask the provider for the address. It is taken only as an address of the network of the
   way (mainnet everywhere but on `loc`) with exactly the offered amount (`amountMismatch` otherwise). Selecting Bitcoin again after another way answers the stored address.
2. `prepare` pays that address and amount; the client names neither. It ends 15 seconds before the quote, the longest a
   request to the provider may take (410 `OpenCryptoPayExpired` from then on), spends at most 25 outputs, so the signed
   transaction fits the provider's request, and pays at least the provider's lowest fee rate: a chosen speed is raised to
   it, a typed rate below it answers 422 `FeeRateOutOfRange`. A lowest rate above 1000 sat/vB is never paid: the way is
   not `available`, and `prepare` answers 409 `OpenCryptoPayMethodUnavailable`. The transaction does not signal BIP 125
   (`rbf` `false`): the merchant takes it before it is in a block, and the wallet never replaces it.
3. `submit` checks the signed transaction as the Bitcoin `POST submit` does and stores it in the outbox with
   `handover_until`, 15 seconds before the end of the quote. The sync service hands it to the provider. **wallet-api never broadcasts it**:
   its broadcaster leaves out every row with `handover_until`. It can be neither cancelled nor sped up (409
   `PaymentNotCancellable`, `speedUp.possible` `false`).
4. The inputs stay reserved until the outcome is known. After an answer that never came, or a refusal that does not prove
   that nothing was broadcast ([docs/sync-service.md](docs/sync-service.md) lists the ones that do; `outcomeUnknown`), it
   is handed over again until `handover_until`; after that the chain settles it once the transaction is in the mempool or a
   block. For up to an hour other payments of the account answer 409 `PaymentUnresolved`, whose `openCryptoPayId` is the
   `id` of this payment; `outgoing[]` and `unresolvedPayment` of the account carry it too.
5. Recovery: from `recoverableAt` on, and only while neither the mempool nor a block has the transaction,
   `recover/prepare` answers a transaction that spends every input of the payment back to an
   address of the wallet, so at most one of the two is ever in a block; the device proves that from
   `originalTransaction`. `recoverableAt` is one hour after the last hand-over of a payment without a known outcome, and
   14 days after that of one the provider accepted, as the merchant counts on it; that is how long a node keeps a
   transaction in its mempool by default. The only witness is the wallet's own chain sync, which sees the transaction
   neither in its mempool nor in a block. The provider is not asked, as the DFX API has no public read that tells what
   became of a quote: `GET /v1/lnurlp/<id>` and `/v1/lnurlp/wait/<id>` answer only while the payment of the link is
   pending, and one that is paid, expired or cancelled gets the same 404. So nothing proves that the provider's node
   dropped the transaction, nor that the provider did not credit it.
   When a node still holds it, one that replaces transactions without a BIP 125 signal takes the recovery for its higher
   fee, any other keeps the payment. This service broadcasts the recovery; the payment is then `recovered`. Before
   `recoverableAt` 409 `OpenCryptoPayNotRecoverable`. Who takes the coins back must own the inputs at that moment: while
   the key of a device account is bound to another wallet account, the earlier one cannot recover its payment, and it can
   again once a proof brings the key back to it.

**EVM networks.** The way of an asset on an EVM network is carried out like Bitcoin's, with the payments of the family
`evm` (section "Sending on an EVM network").

1. `select` has the sync service ask the provider where the way pays to. The provider answers a payment URI, and the sync
   service reads exactly its two forms and nothing else (`parseEvmPaymentUri`,
   `src/open-crypto-pay/evm-payment-uri.ts`): `ethereum:<address>@<chain id>?value=<wei>` for the coin of the network and
   `ethereum:<contract>@<chain id>/transfer?address=<address>&uint256=<units>` for a token. It is taken only when the
   network is the one of the way, the chain id the one the wallet signs for, the form and the contract those of the asset
   in the registry (the coin has none, a token exactly its own), the recipient a valid address (an EIP-55 checksum has to
   be right) that is no contract of the registry on that network, and the amount exactly the one the user was offered.
   Another amount is `amountMismatch`; everything else (another scheme, a parameter it does not know such as `gas` or
   `gasPrice`, another function, a name in place of an address, an amount with a fraction or an exponent) is
   `malformedAnswer`. Each is stored for the payment (`failed`); nothing is guessed. A way whose asset the registry does
   not send anymore, or has another contract for, ends `noMethod` without a request.
2. `evm/prepare` prepares a transfer of that asset to that recipient with that amount; the client names only `fee`. It is
   estimated and answered as every other payment of the family, and ends 15 seconds before the quote (410
   `OpenCryptoPayExpired` from then on). Its highest price per gas is raised to the lowest one the provider takes
   (`evm.minGasPrice`, the `minFee` of the link); a lowest price above twice the price of `fast` is no price of that
   network anymore and answers 409 `OpenCryptoPayMethodUnavailable`, and one above 1,000,000 gwei makes the way not
   `available` at all. The provider compares with its own price of the moment, so a payment can still be refused for its
   price; then nothing was broadcast (step 4).
3. `evm/submit` checks the signed transaction as the EVM `POST submit` does (exactly the prepared fields, the signature of
   the account's address, the transaction confirmation) and stores it in the outbox with `handover_until`. Only the
   payment that was prepared for what the link asks for now is taken (asset, recipient, amount; else 404
   `PrepareNotFound`), and `POST /v1/wallet/evm/:network/submit` does not take it either (404 `PrepareNotFound`): a
   payment for a provider is never queued for this service's broadcaster, and the other way round. The sync service hands
   it to the provider. **wallet-api never broadcasts it**: every statement that hands a payment to a node leaves out a row
   with `handover_until` (the take of the broadcaster, the note of a start, the second send of a lost transaction and the
   wake-up), also after a restart, a retry or the roll-back of a reorganization. It is never sped up (`speedUp.possible`
   `false`).
4. The nonce and the funds stay reserved until the outcome is known. Until a block has the payment or another version
   of its nonce, every other payment of the account on that network answers 409 `PaymentUnresolved`, also once the
   provider accepted it: this service never sends the transaction, so it cannot fill the nonce itself, and a later
   payment would take the next nonce and wait behind that gap. The provider answers the hash of the
   transaction it took (`accepted`); from then on the chain decides: `confirmed`, or `failed` with `reverted` when the
   transaction is in a block and moved nothing (its fee is paid and the merchant got nothing; the link can be paid
   again). A refusal that proves that nothing was broadcast ends it `rejected` with `refused`
   ([docs/sync-service.md](docs/sync-service.md) lists them, beside Bitcoin's). A transaction that was never handed over
   before `handover_until` ends `rejected` with `expired`, at that moment: the broadcaster of the network is woken for
   it, and sends nothing. After an answer that never came (a timeout, a 5xx) or any
   other refusal nothing is released (`outcomeUnknown`): it is handed over again until `handover_until`, and the sync
   service looks for the transaction on the chain all the while, so a block or a used nonce settles it.
5. Recovery: the nonce of a payment that never got into a block is taken back with the cancellation of the family,
   `POST /v1/wallet/evm/:network/payments/:prepareId/cancel` with `evm.prepareId`, from `evm.recoverableAt` on: one hour
   after the last hand-over of a payment without a known outcome, 14 days after that of one the provider accepted, and
   only while neither a block nor a used nonce says that it went through (409 `PaymentNotCancellable` before). The
   cancellation is an ordinary version of the payment at the same nonce, which this service broadcasts; at most one of
   the two is ever in a block, and the payment is `recovered` once the cancellation is. There is no speed-up: the merchant
   counts on exactly the transaction the provider holds.

   **Accepted and never published.** The provider answers the hash also where its own broadcast failed without a
   definite refusal. The payment is `accepted` then, no node ever gets it, and this service does not send it either. So
   an acceptance no node confirms counts as an outcome nobody knows, with the time of one: while the follower finds the
   transaction at no node and in no block, and the chain does not count its nonce, it notes since when
   (`handover_unseen_since`), and `evm.recoverableAt` is one hour after that first look instead of 14 days after the
   hand-over. A look that finds the transaction at a node, and a block that has it, end the note, so the hour starts
   anew. The cancellation needs a head of the chain sync that is at most 60 seconds old, as every payment does, so it is
   never allowed on an observation the sync service no longer makes. It cannot pay twice: it has the nonce of the
   payment, so a node takes at most one of the two into a block, also when the provider publishes the payment later
   after all; then whichever is mined first decides, and the merchant is paid or the payment is `recovered`, never both.
   A payment a node shows keeps the 14 days: the merchant counts on it. Bitcoin has no such earlier time, because the
   coins of one payment hold no other payment back, while here every later payment of the address waits behind the nonce.

**Never paid twice.** The submit of a payment on Bitcoin or an EVM network and the creation and signing of the Spark send
take one lock per account and ask for each other and for every other Spark send, as two lookups of one payment can hold two invoices
(`src/open-crypto-pay/open-crypto-pay-guard.ts`): 409 `OpenCryptoPayUnresolved` while a
payment of the same link has no known outcome, and for good once one of the same payment of the provider is `accepted` or
`confirmed`, whichever way (one that is `recovered`, or `reverted` on an EVM network, paid nothing). So an account pays a payment of the provider once, also
one for several payers (mode `Multiple`), which the provider would take from the same payer again. This limit stands
because the offer does not say the mode of the payment, and the provider may go on offering a paid payment for one payer:
it ends that one only at the completion status the merchant configured. The block can be lifted only for an offer that
proves the mode `Multiple`, which needs the DFX API to name the payment's mode in the pay request. A new payment of the
same link is not affected.
A payment in one of the states `submitted`, `accepted` and `confirmed` is neither renewed nor paid another way.

Errors of the feature's own: 400 `DestinationUnrecognized` and `DestinationUnsupported` for text that is no OpenCryptoPay
link of a listed host, 404 `OpenCryptoPayNotFound`, 409 `OpenCryptoPayNotReady`, `OpenCryptoPayMethodUnavailable`,
`OpenCryptoPayUnresolved` and `OpenCryptoPayNotRecoverable`, 410 `OpenCryptoPayExpired`, 429 `OpenCryptoPayRateLimited`
(also while the account has 5 payments that are not read yet). The Bitcoin steps add the codes of `POST prepare` and
`POST submit`, the EVM steps those of the prepare and the submit of the family `evm`.

**Storage.** `open_crypto_pay_payment` (migration `1799552160000-OpenCryptoPay`) holds the link, the offer, the choice and
the address. The endpoints may insert the link and write the choice, the sync service writes the offer and the address;
neither may write the other's columns. A payment without a transaction is removed after 24 hours. While the feature is
off nothing is handed over and no link is read; a signed payment the provider never got ends `rejected` when its quote
runs out, whatever the switch says, and one with an unknown outcome keeps its inputs reserved until the chain settles it
or the feature is on again and the user takes them back. The migration cannot be reverted any more once a Bitcoin payment
was handed to the provider, whatever became of it: after a reorganization of the chain even a confirmed one would be
broadcast by this service. The revert then fails and changes nothing; to stop the feature, switch it off.

The payments of the EVM networks are stored as every other one of the family. Migration `1799583000000-OpenCryptoPayEvm`
adds to `evm_prepared_payment` and `evm_outgoing_transaction` the payment they pay (`open_crypto_pay_id`) and
`handover_until`, and to the outbox the hand-over (`handover_sent_at`, `handover_attempts`, `handover_attempt_at`,
`handover_unseen_since`); all are null for every other payment. The same holds as for Bitcoin: a signed payment the provider never got ends `rejected`
when its quote runs out, by the broadcaster of its network and whatever the switch says, and the migration cannot be
reverted once a payment was handed to the provider.

**What the device cannot check.** The address and amount of a Bitcoin payment, and the recipient, asset and amount of a
payment on an EVM network, reach the device through the sync service. The device checks that it signs exactly what the
user saw, not that the provider named it; for Lightning the direct check closes this gap. A client shows recipient and
amount before it signs.

## Esplora proxy

`GET /v1/wallet/esplora/:blockchain/*` needs no session and forwards nothing: it answers exactly these paths from the
database, in Esplora's format, compared exactly and without a query string (trailing `/` characters are dropped
first):

- `blocks/tip/height` (plain text): the tip of the chain index, `btc_chain_tip.height`
- `blocks/tip/hash` (plain text): its hash
- `fee-estimates` (JSON, target blocks to sat/vB): `btc_fee_estimate.estimates`

The sync service writes these rows (docs/sync-service.md). Without them the path answers 503 `ChainNotSynced`. The
answer carries `Cache-Control: no-cache` and `Last-Modified`, the time the sync service wrote the row: the body keeps
Esplora's format, so a client reads the age there (the tip row is rewritten every few seconds while the sync service
runs, the fee row every minute). The only client is `WalletApi.esplora` of @dfx.swiss/core, documented with
`blocks/tip/height`; neither the app nor @dfx.swiss/wallet calls it. The checks run in this order: family (403
`WalletFamilyDisabled`), blockchain (404 `EsploraNotConfigured`: unknown, or not answered in the environment, section "Bitcoin networks"), path and query
shape (400 `EsploraPathInvalid`), allowlist (403 `EsploraPathNotAllowed`); an allowlisted path with a query answers
400 `EsploraPathInvalid`. There is no raw broadcast route: a signed transaction goes out only through
`POST /v1/wallet/bitcoin/:blockchain/submit` and the sync service (step 6 of docs/sync-migration-plan.md).

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the sync service reads the fees at an interval, and no live event tells the open app of new ones.

## Exchange of ZCHF, FPS and WFPS

`GET /v1/wallet/deuro-frankencoin/exchange/quote?route=<route>&amount=<integer>[&slippageBps=<integer>]` (feature
`dEUROFrankencoin`, session) answers what the contracts of Frankencoin on Ethereum give for an amount. `route` is
`zchfToFps` (a purchase of FPS), `fpsToZchf` and `wfpsToZchf` (a sale), `fpsToWfps` or `wfpsToFps` (wrapping, one to
one). Every amount is an integer as a decimal string in the smallest unit of its token (18 decimals).

```json
{
  "route": "zchfToFps",
  "amount": "1000000000000000000000",
  "slippageBps": 50,
  "quote": {
    "expected": "752919581922014451",
    "minimum": "749154984012404378",
    "fee": "3000000000000000000",
    "spotPrice": "1324061251906770474102",
    "priceEffectPpm": "3098"
  },
  "refusal": null,
  "limits": { "maxAmount": null, "slippageBps": { "min": 10, "max": 500, "default": 50 } },
  "risks": ["exchangeFee", "priceMoves", "holdingTime", "holdingTimeReset", "systemLosses", "smartContract"],
  "state": { "block": 26744281, "readAt": "2026-12-31T00:00:11.000Z", "ageSeconds": 12, "stale": false }
}
```

- `quote`: `expected` is the result at the stored state, in the integer arithmetic of the contract; `minimum` is
  `expected` less `slippageBps` basis points, the least result the contract is told to accept; `fee` is the 0.3 % the
  contract keeps, in the token paid in; `spotPrice` is ZCHF for one FPS before the exchange (null where it is one to
  one); `priceEffectPpm` is how much worse than that price the exchange is, fee included, in millionths, an
  integer as a decimal string.
- `refusal`: why the contract would not carry the exchange out at this state; `quote` is null then. `amountTooSmall`
  (the result or its minimum is zero), `amountTooLarge` (a sale leaves more than one FPS in the contract, a purchase no
  supply above 2^96 - 1), or `reserveTooLow` (below 1000 ZCHF).
- `limits`: `maxAmount` is the largest amount of a sale, null for the other routes; `slippageBps` are its bounds.
- `risks`: the codes of the risks a client names before the user confirms (`src/deuro-frankencoin/risks.ts`).
- `state`: the block the state was read at, its time and its age at the time of the request. `stale` is always false
  here: from a state older than 60 seconds (five Ethereum blocks, the bound the chain head has as well) there is no
  quote and no minimum but 503 `ContractStateStale`, because a minimum protects only while it follows from the current
  price.

An open app learns of a new state by the live kind `deuroFrankencoin` (section "Live events") and asks again then: when
the reserve, the supply or the price of FPS changed, and when quotes are answered again after `ContractStateStale`.

The quote is the same for every account and says nothing about the holding time of an address. Checks, in this order:
403 `WalletFamilyDisabled` (`evm` off), 403 `WalletNetworkDisabled` (`Ethereum` off), 403 `WalletFeatureDisabled`
(`dEUROFrankencoin` off), 401 without a live session, 400 `ExchangeRouteInvalid`, 400 `ExchangeAmountInvalid` (missing,
repeated, no integer, with a sign or leading zeros, or above 2^256 - 1), 400 `ExchangeSlippageInvalid` (no integer from
10 to 500), 503 `ContractStateNotSynced` while the sync service has not stored the state yet, 503 `ContractStateStale`
while the stored one is older than 60 seconds. Every answer carries `Cache-Control: no-store`.

**The hard rule on events** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)),
for this route and "dEURO savings": the state follows each new block at once. The provider tells the sync service of the
block over a subscription (docs/sync-service.md, "EVM networks"), and the state is read as soon as that head is stored. A
fresh comparison on demand is the section "Reload of the contract state".

## dEURO savings

`GET /v1/wallet/deuro-frankencoin/savings/rates` (feature `dEUROFrankencoin`, session) answers the rates of the two
savings contracts of dEURO on Ethereum: `v2`, the former one, from which this service only offers to withdraw, and
`v3`, the current one.

```json
{
  "rates": [
    {
      "version": "v2",
      "ratePpm": 100000,
      "pendingRateChange": { "ratePpm": 0, "from": "2026-08-11T02:33:11.000Z", "state": "blocked" },
      "takesDeposits": false,
      "actions": ["withdraw", "collect"],
      "state": { "block": 26744281, "readAt": "2026-12-31T00:00:11.000Z", "ageSeconds": 12, "stale": false }
    }
  ]
}
```

`ratePpm` is the yearly rate in millionths, simple interest. `pendingRateChange` is the next rate that is proposed and
not in force, or null: `announced` before `from`, then `due` (anybody can put it into force) or `blocked` (the contract
refuses it). `takesDeposits` is false at `v2`, at a rate of zero and once a change to zero is due. Both are judged at the
time of the request, not of the stored block. `actions` is what this service offers at the contract. `state`, the
refusals before the session, 401 and 503 `ContractStateNotSynced` are those of the quote above; rates older than 60
seconds are still answered, with `stale` true, because no minimum follows from them. The live kind `deuroFrankencoin`
(section "Live events") tells an open app of a changed rate or pending change; that a pending change comes due is no
event, the app knows the time from `from`.

## Reload of the contract state

`POST /v1/wallet/deuro-frankencoin/reload` (feature `dEUROFrankencoin`, session, no body) starts a fresh comparison of the
stored state behind the two sections above with the chain, for an app whose user reloads. It answers 202 at once, and
`GET` of the same path answers 200 with the progress of the newest reload of the account:

```json
{ "requestedAt": "2026-12-31T00:00:30.000Z", "doneAt": null }
```

`doneAt` is null while the reload runs, then the time it ended; both are null while the account never asked. The request
is a row of the account (`deuro_frankencoin_reload`, migrations `1799555000000-DeuroFrankencoinReload`,
`1799562000000-DeuroFrankencoinReloadTime` and `1799577000000-DeuroFrankencoinReloadId`), so it survives a
lost connection and shows on every device. A request while one runs joins it and moves its `requestedAt`: the last request
counts, so the reload ends only with a run that began after it. Every accepted request reaches all open
streams of the account that asked as the live kind `deuroFrankencoin`, so its other devices show the reload as running. The
request wakes the sync service (`NOTIFY deuro_frankencoin_reload_named`, with an ID that no other request ever gets, the
time of the request and nothing of the account), which starts a run at once, or as soon as a run that
could not know the request has ended. It reads the chain at most once a second for reloads: only while the last read began
less than one second ago does the next one wait for the rest of that second (docs/sync-service.md, "EVM networks").

A reload is done once a run that began after its last accepted request has compared the state, and with it what the
contracts hold of the EVM address of the account, if it has one; while the provider does not
answer, or answers a block older than the stored one or than 60 seconds, it stays pending. Asking again puts the
end off to a run that begins after it. A run that is faster than the requests follow each other ends the reload in
between. The budget below still lets one through every 6 seconds: while a run takes longer than that, the reload stays
pending for as long as the account goes on asking, and ends with the run after its last request. A request whose notification
is lost is still served by the next run, and one a failed run left pending is tried again by it: the next run starts at
the latest 60 seconds after the end of the last one, so a run that is in flight adds its own time. The sync service logs a
lost notification, unless the request was made before its connection to the database listened (docs/sync-service.md, "EVM networks"). Only the sync service may write the end
(`done_at`), wallet-api has no right to; the database clears it with each accepted request. The end reaches the streams of
the account as the same live kind, also when no value changed. The kind itself does not tell a request from an end: the app
reads the `GET` again, and the reload is over only when `doneAt` holds a time; it then reads the quote or the rates again.

The refusals before the session and 401 are those of the quote above; the `POST` answers 429 `ContractReloadRateLimited`
after 10 accepted requests of one account within 60 seconds. The database counts them in the row of the account
(`accepted_at`, which neither service may write), so the budget holds for all instances together and over a restart; a
refused request changes nothing, wakes nobody and does not count. No request waits for one of another account. Each
instance takes one `POST` of an account to the database at a time, so an account whose row is locked cannot use up the
connections the others need; a further one that comes meanwhile answers 503 `ContractReloadBusy` at once. That one `POST`
waits at most 200 ms for a lock on the rows of its own account, which a request through another instance or the end of its
reload holds for a moment; then it answers the same 503. It carries `Retry-After: 1` (also `retryAfter` in the body), and
nothing changes. The `GET` has no budget. Every answer carries `Cache-Control: no-store`.

## Reload of the balances

`POST /v1/wallet/balances/reload` (session, no body, no feature switch) starts a fresh comparison of the stored balances
of the account with their source, for an app whose user reloads. It answers 202 at once, and `GET` of the same path
answers 200 with the progress of the newest reload of the account:

```json
{ "requestedAt": "2026-12-31T00:00:30.000Z", "doneAt": null }
```

`doneAt` is null while the reload runs, then the time it ended; both are null while the account never asked. Both routes
answer from the database only and know no account but that of the session. The request is a row of the account
(`balance_reload`, migration `1799561600000-BalanceReload`), so it survives a lost connection and shows on every device.
A request while one runs joins it and moves its `requestedAt`: the last request counts. The request wakes the sync
service (`NOTIFY balance_reload`), which has each source of balances read the account again through the jobs that read it
anyway (docs/sync-service.md, "Reload of the balances"):

- Bitcoin: every address of the account, those of its descriptors and those it asked for, on each blockchain the service
  syncs; without the addresses it refuses for their long history, which show no balance.
- EVM: the native coin and every token of the registry at the address of the account, on each network the service syncs.
- Spark: the wallet, while the account has a live device session. Without one nobody can ask the operators for it, so the
  reload ends without Spark, and the stored balance keeps the age it had.

It does not read the fiat balances of the linked DFX account, the Waystone test network, or what the contracts of
`dEUROFrankencoin` hold, which has a reload of its own (section "Reload of the contract state"). A family that is off is
not read either.

A reload is done once every source was read by a read that began after it was taken up and its answer is stored, also when
no balance changed. A source that cannot be read does not end it: the reload stays pending until that source answers, and
the other sources are stored meanwhile. A changed balance reaches the app as the live kinds `chain` and `portfolio` as
always; the accepted request and the end of the reload reach the streams of the account as the live kind `balanceReload`
(section "Live events"). The kind does not tell a request from an end: the app reads the `GET` again, and the reload is
over only when `doneAt` holds a time. A request whose notification is lost is served at the latest after 60 seconds, and
the sync service logs the loss. Only the sync service may write the end (`done_at`); the database clears it with each
accepted request.

A password account gets the reload exactly as a PRF account does: it needs no key.

Both need a session (401 otherwise). The `POST` answers 429 `BalanceReloadRateLimited` after 4 accepted requests of one
account within 60 seconds. The database counts them in the row of the account (`accepted_at`, which neither service
may write), so the budget holds for all instances together and over a restart; a refused request changes nothing,
wakes nobody and does not count. The `GET` has no budget. Every answer carries `Cache-Control: no-store`.

## BTC price history

`GET /v1/wallet/prices/btc/history?currency=chf|eur|usd&period=1d|1w|1m|1y|all` needs no session. Both query
parameters are required and are compared exactly, in lower case. Response 200 is the series oldest first:

```json
[{ "time": 1764288000, "price": 72514.31 }]
```

`time` is Unix seconds, `price` the price of 1 BTC in `currency`. The series is read from `price_point`, which the
sync service keeps per (currency, period) and extends with the current price, and downsampled on this server to at most
120 points, evenly spaced by index, always with the first and the last point. The route reaches nothing outside the
database.

How fresh the series is: `Last-Modified` is the write time of its newest point, a point filled from the source counting
at its own time (the current price extends every series, see [docs/sync-service.md](docs/sync-service.md)). A series
counts as fresh for 5 minutes (`1d`), 15 minutes (`1w`), or 1 hour (`1m`, `1y`, `all`). A fresh series carries
`Cache-Control: public, max-age=<seconds>`, what is left of that time, so the CDN may keep it that long; an older one is
still answered, with `Cache-Control: no-cache`. Error answers carry `Cache-Control: no-store`.

Errors:

- 400 `CurrencyInvalid`: `currency` missing, repeated, or not exactly `chf`, `eur`, or `usd`.
- 400 `PeriodInvalid`: `period` missing, repeated, or not exactly `1d`, `1w`, `1m`, `1y`, or `all`.
- 503 `PricesNotSynced`: the sync service has not written this series yet.

## BTC value

`GET /v1/wallet/prices/btc/value?sats=<integer>&currency=chf|eur|usd[&blockchain=<blockchain>]` (feature
`fiatValues`) answers the value of an amount of sats in one currency from `price_quote`, the same price as
`GET /v1/wallet/prices`:

```json
{
  "sats": "150000",
  "currency": "chf",
  "value": "108.77",
  "sourceTime": "2026-12-01T10:00:00.000Z",
  "stale": false,
  "testValue": false
}
```

`value` is a decimal string with 2 decimals, rounded half-up once. It is computed exactly on integers: the price is
taken as the shortest decimal of the stored number (as `GET /v1/wallet/prices` shows it), multiplied with the sats and
divided by 100,000,000, so a value never shows a binary rounding error. `sourceTime` is the source time of the price of
the currency, and `stale` is `true` once that price was synced more than 120 seconds ago; it is still answered. The
DFX Web Wallet shows it next to the amount a user types in.

`blockchain` (optional) names the Bitcoin blockchain of the sats, as the `:blockchain` of the Bitcoin routes does.
`testValue` is `true` for a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`): their coins have no market value, and `value` uses
the BTC mainnet price, as `balance-history` and the portfolio mark it. It is `false` for `Bitcoin` and without
`blockchain`.

The route needs no session, like `GET /v1/wallet/prices`: the answer is the same for every caller and tells nothing
about an account. It reads one table of this service's database and reaches nothing else. It has no rate limit of its
own: a fresh answer carries `Cache-Control: public, max-age=<seconds>` (what is left of the 120 seconds), so the CDN may
keep it that long; a stale one carries `no-cache`. Every error answer carries `no-store`, the 403 of the switched-off
feature included, so no cache keeps a refusal past switching the feature on.

Checks, in this order:

- 403 `WalletFeatureDisabled`: the feature `fiatValues` is off; nothing else is checked or read.
- 400 `CurrencyInvalid`: `currency` missing, repeated, or not exactly `chf`, `eur`, or `usd`.
- 400 `SatsInvalid`: `sats` missing, repeated, or not an integer from 0 to 2,100,000,000,000,000 (21 million BTC)
  without leading zeros or signs (for example `""`, `"01"`, `"1.5"`, `"-1"`).
- 404 `EsploraNotConfigured`: `blockchain` given but empty, repeated, unknown, or not answered in the environment (the
  rule of the `:blockchain` of the Bitcoin routes, section "Bitcoin networks").
- 503 `PricesNotSynced`: no price of `currency` is stored, or only a simulated one (docs/sync-service.md, "Price
  simulator") and `blockchain` names no test network. The DFX Web Wallet turns an amount typed in fiat into sats with the
  value of one bitcoin from this route, so an invented price never answers for real bitcoin.

## Prices

`GET /v1/wallet/prices` needs no session and answers from `price_quote`:

```json
{
  "bitcoin": { "chf": 72514.31, "eur": 77810.2, "usd": 90233.5 },
  "sourceTime": "2026-12-01T10:00:00.000Z",
  "syncedAt": "2026-12-01T10:00:05.000Z",
  "ageSeconds": 12,
  "stale": false
}
```

`sourceTime` is the oldest of the source times the currencies hold, each the newest time the price source gave for that
currency (at most the time of its sync); `syncedAt` the last successful sync of the prices (the oldest of them), also
one that brought no newer price; `ageSeconds` the seconds since then. `stale` is `true` once the prices are older than
120 seconds; they are still answered. That limit is what the source can deliver: its answers reach the sync service
through a cache of 60 seconds, which is read every 30 seconds, and a read of the cached answer renews no sync time
(docs/asset-prices.md, "Known, stale and unknown"). 503 `PricesNotSynced` while no price is stored; a simulated price
(docs/sync-service.md, "Price simulator") counts as none here. The values of an amount of sats in these prices: section
"BTC value".

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the sync service reads the prices at an interval. The live event `assets` names `BTC` when a new price is stored, but it
belongs to the routes of the next section: a cache may still answer the Bitcoin routes with the former price then.

## Prices of the assets

`GET /v1/wallet/assets/:asset/price` answers the current price of one asset in CHF, EUR and USD, and
`GET /v1/wallet/assets/:asset/price/history?currency=chf|eur|usd&period=1d|1w|1m|1y|all` its price history with the
change over the period, for every asset listed in `price_source`, for example `BTC`, `ETH` or `ZCHF`. Both need no
session and have no feature switch. Their `state` is `known`, `stale` or `unknown`; an unknown price is `null` with a
`reason`, never 0 and never a 503. The live event `assets` (section "Live events") names an asset as soon as a new price or
history of it is stored, or its `state` changes with time. Errors: 404 `AssetNotFound` for an asset that is not listed, and for the history 400
`CurrencyInvalid` and 400 `PeriodInvalid`. The assets, their sources, the fields and the caching:
[docs/asset-prices.md](docs/asset-prices.md).

With a session, `POST /v1/wallet/assets/:asset/price/reload?currency=…&period=…` asks for a fresh comparison of both with
their source (202), and `GET` of the same path answers its progress: `state` is `none`, `running`, `unchanged`,
`changed` or `failed` with a `reason`; a reload within 60 seconds of the last answer of the source for the same thing, whichever job
or instance of the sync service asked for it, ends as `failed` with `limit`: that part, the price or the history, is not
compared, while the other one may still be compared and stored. The live event `changed` with the kind `assetReload` tells the account when to read
it. An account has 10 reloads a minute and 100 a day, else 429 `AssetReloadRateLimited`. No request waits for another
account; one whose own account is locked for more than 200 ms, or that comes while another request of the account is
still with the database, answers 503 `AssetReloadBusy` with `Retry-After: 1` (also `retryAfter` in the body), and nothing
changes. Both routes need no key: a password account (e-mail login) gets the
reload exactly as a PRF account does ([docs/asset-prices.md](docs/asset-prices.md#reload)).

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

While the feature `lastPasskeyConfirmation` is on (section "Features"), `POST revoke/finish` refuses to revoke the last
active passkey of an account unless its body carries `"confirmLast": true` (only the JSON value `true` counts); while it
is off, the last passkey is revoked as any other. Without the confirmation the answer is 409 `LastCredential`: the passkey
stays active and the challenge is used up, so it does not hold one of the account's live revoke challenges; the client
shows its warning and starts a new ceremony with the confirmation. After the last passkey is revoked, nothing opens that
wallet account any more; the recovery words still open the funds in another wallet. Revocations of one account run one
after the other: the account row is locked (`FOR NO KEY UPDATE`) before the credential, so two passkeys revoked at the
same time cannot both count the other one as remaining.

Session tokens are HMAC-signed JWTs with issuer `wallet-api`, audience `wallet`, and a 12-hour lifetime. Revoking a
credential locks that row before the clock is read and ends every session row of the account in the same transaction
(see the session rows below). A successful finish deletes the challenge. Storing a challenge deletes expired rows. A challenge lives 5
minutes: the WebAuthn timeout of 60 seconds is only a hint to the browser, and a platform passkey sheet may stay open
longer. Each limit below refuses the insert with 429 `ChallengeRateLimited` (`{ statusCode, code, message }` like
every wallet error), except the per-session limit on revoke challenges and the pool sizes, which make room as
described below:

| Limit                                          | Routes                                           | Limit                      |
| ---------------------------------------------- | ------------------------------------------------ | -------------------------- |
| Per client (see "Client address" below)        | `POST register/begin`, `POST authenticate/begin` | 20 begins in 5 minutes     |
| Per network of the client (IPv4 /24, IPv6 /48) | `POST register/begin`, `POST authenticate/begin` | 500 begins in 5 minutes    |
| Pool size, makes room from an old challenge    | `POST register/begin`                            | 10,000 live challenges     |
| Pool size, makes room from an old challenge    | `POST authenticate/begin`                        | 10,000 live challenges     |
| Per session, the oldest one is replaced        | `POST revoke/begin`                              | 5 live revoke challenges   |
| Per account and client                         | `POST revoke/begin`                              | 20 live revoke challenges  |
| Per account and network of the client          | `POST revoke/begin`                              | 100 live revoke challenges |

`POST /v1/wallet/seed/password/begin` (the step-up of a password change, section "Password wallet") has the three
limits of `revoke/begin`, counted apart under its own purpose `step-up`: 5 live step-up challenges per session (the
oldest one is replaced), 20 per account and client, 100 per account and network of the client.

The client and network limits of register and authenticate count every begin of the last 5 minutes (the challenge
lifetime) that stored a challenge (`passkey_ceremony_begin`), also when a finish used that challenge or a full pool
displaced it since: removing a challenge does not give the budget back, so a client cannot renew its budget as fast
as the pool turns over.

A register or authenticate begin is checked against its client, then its network (without a public client address,
see below, against neither), then the pool of its own route. A revoke begin of a session that holds 5 live revoke
challenges replaces the oldest of them. Every revoke begin is checked against the live revoke challenges of its own
account from its client, then from its network, except a replacing one whose replaced challenges all have its client
key and its network key: that one adds no row to any bucket and is never refused. Revocations count apart from
register and authenticate, and the revocations of other accounts never count.

Every begin stores its challenge under one lock of the database. The client and network limits of a register or
authenticate begin are checked first without the lock, so a client at its limit gets its 429 without waiting for the
lock, using a database connection only for the two counts of begin records; the same check under the lock decides, and
the begin record is written only under the lock. A begin waits at most 2 seconds for the lock and then answers 503
`ChallengeLockBusy` with `Retry-After: 2` and stores nothing, also no begin record, so it does not count against the
limits.

One login or registration needs one begin and a retry a second. The trade-off: everyone behind one IPv4 address (a
carrier-grade NAT, a company NAT, a VPN or iCloud Private Relay exit) shares these 20 begins in 5 minutes, and since a
completed login or registration does not give its begin back, ordinary use alone uses them up: with no abuser at all,
the 21st login or registration begun from that address within 5 minutes gets 429 until the oldest begin is 5 minutes
old. One person behind that address can also block register and login for the others with 20 begins every 5 minutes.
The size of 20 per IPv4 address is a decision for the owner. A fixed-line subscriber or a site often holds a whole
IPv6 /56 or /48 (256 or 65,536 /64 prefixes), and a hoster or a botnet often many addresses of one IPv4 /24, so a
network is held at 500 (25 clients at their limit). The trade-off: a mobile carrier may hand addresses of one network
to many unrelated devices, which then share these 500 begins in 5 minutes, completed ones included; one of them needs
500 begins within 5 minutes to block the others of that network.

Register and authenticate each have a pool of 10,000 live challenges, so a flood of registrations never touches login.
A begin at a full pool makes room by deleting the oldest challenge of its route that is at least 90 seconds old (the
WebAuthn timeout of 60 seconds plus a margin) from one bucket that has such a challenge: the bucket with the most live
challenges of the route, also when it holds fewer than the requester's own; on a tie the one with the smallest key,
and the requests without a client address after all keys; the requester's own bucket only when no other has one. A
bucket is the network key, else the client key, else all requests without a client address together; the
keys are HMACs under the service's secret, so no client can choose its place in that order. The begin answers 429
only when no live challenge of the route is 90 seconds old. A challenge younger than 90 seconds is never displaced; a
slower ceremony, up to the 5-minute lifetime, can be displaced while the pool is full. The pool sizes bound the
register and authenticate challenges of the table; revoke challenges have no total (see below).

The residual: an attacker who keeps all 10,000 challenges of a pool younger than 90 seconds blocks new begins of that
route while this lasts, and a slower ceremony of a user can lose its challenge while the pool is full. Keeping the
pool young needs about 111 begins per second, 33,333 in 5 minutes; since the client and network limits count begins
over 5 minutes, used or displaced challenges included, keeping it up needs at least 1,667 clients in 67 networks. An
attacker with fewer can keep the pool young for at most its begins per 5 minutes divided by 33,333 of the time, in
stretches of 90 seconds: 525 clients in 21 networks (10,500 begins) about 31 % of the time, when all their begins come
at once; spread evenly, they leave old challenges to displace at all times.
The cost under the challenge lock: below a full pool a begin counts its client's and its network's begin records
(indexed, about 0.01 ms each), counts the live challenges of its route (about 0.7 ms at 9,000 rows on Postgres 16) and
writes its record together with the deletion of expired ones (about 0.01 ms). Measured end to end on Postgres 16 with
9,000 live challenges and records, a begin below a full pool takes 3.1 ms on average (2.6 ms median), 0.6 ms more
than without the begin records, mostly for the one statement more. At a full pool one statement also groups the
challenges by bucket (about 3.5 ms). The index `IDX_passkey_challenge_pool` on purpose, bucket and expiry serves the
pool statements once the table is larger than the pools.

Each session token has a row in `wallet_session` (its `jti`, issued and expiry time and `revoked_at`, all in database
time); a session route accepts a token only while that row belongs to the token's account, is not ended and has not
expired. A token without such a row (also one issued before the table existed) answers 401 `SessionInvalid`. A sign-in
deletes the expired rows of its account.

`GET /v1/wallet/credentials` lists the passkeys of the session's account, newest first: `id`, `backupEligible`,
`backedUp`, `revokedAt` (null while active), `createdAt`, and `lastActive`. `lastActive` is `true` for the only active
passkey of the account and `false` on every other row, also on every row while two or more passkeys are active or none
is. The app shows its warning before blocking a passkey from this field and does not count the list itself (measure
M-05).

`POST /v1/wallet/logout` signs out: it needs a session, takes no body and answers 204. It ends exactly the session of
its bearer token (`revoked_at = now()`) and erases its reload secret (section "Reload secret"); the account's other
sessions stay open, and no request can name another session. A second sign-out of the same token answers 401
`SessionInvalid`.

### Reload secret

`POST /v1/wallet/session/reload-secret` (feature `sessionReloadSecret`) answers the reload secret of the session of
its bearer token: `{ "secret": "<43 characters>" }`, 32 random bytes in base64url without padding, with
`Cache-Control: no-store`. It needs a live session and takes no body. The first call creates the secret
(`wallet_session.reload_secret`, migration `1799140000000-SessionReloadSecret`); every later call of the same session
answers the same one, and every session has its own. Once the session is ended or expired it answers 401
`SessionInvalid` and never the secret again. While the feature is off it answers 403 `WalletFeatureDisabled` before
the session check.

Idle limit (SEC-260): the secret is handed out only while the session was used within the last 15 minutes
(`WALLET_SESSION_IDLE_SECONDS` in `src/auth/session.service.ts`, the idle lock of the DFX Web Wallet, decision E-07 of
the app). The last use is `wallet_session.last_used_at` (migration `1799226000000-SessionLastUse`). The first request
of any kind after an idle time erases the secret (the session check), so the token check of a page reload
(`GET /v1/wallet/credentials`) cannot revive it; from then on this route answers 401 `SessionInvalid` for the session,
which stays open for the other routes until it ends. A session without a secret gets one only within the idle limit
after its sign-in (the app asks for it right after the sign-in), so an erased secret is never created again. The
absolute limit stays the session's lifetime of 12 hours.

What counts as use: activity of the user, not an open page. A use is recorded only by

- the sign-in (a new session starts used), and
- `POST /v1/wallet/session/activity` (no feature switch; 401 `SessionRequired` or `SessionInvalid` as every session
  route; 204, no body), which the app sends once when a sign-in opens the wallet and then only when its user touched,
  clicked, typed or scrolled on a visible page since its last signal, at most every 30 seconds; this service writes the
  use at most once a minute per session (below).

No other request records a use: not the session check of the other routes, so neither the polling of balances, prices,
history and sync nor anything else a page sends by itself; not `GET /v1/wallet/events`, neither its reconnects (the
browser's `EventSource` reconnects by itself) nor its timed session check with every heartbeat; and not this route. An
open but abandoned page therefore loses the secret 15 minutes after its user's last activity. The activity route writes
at most once a minute per session (`WALLET_SESSION_TOUCH_SECONDS`), so the limit is measured to within that step; a use
after the limit erases the secret in the same write instead of reviving it.

A page that polls balances, prices, history or sync to learn of a change is a defect against the hard rule
([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)); that such
polling records no use holds whether it exists or not.

The password seed follows the same limit for a session whose client signals activity (`wallet_session.signalled_at`,
set by its first activity signal): the first request that finds such a session idle marks its reload ended for good
(`wallet_session.reload_ended_at`), and from then on `GET /v1/wallet/seed` answers 401 `SessionInvalid` for the
session, also after a later activity signal. A password wallet that a device keeps unlocked ("Keep the wallet
unlocked") keeps only a data key; the ciphertext it opens comes from that route, so after the idle limit a page reload
of such a wallet needs a new sign-in (passkey, or e-mail and password for an e-mail account), which opens a new
session. The app sends its first signal when a sign-in
opens the wallet, before the session can go idle, and never on a restore (a reload is no activity), so a session of
the app with the signal is always tracked. The cost for honest users: after a real idle time of 15 minutes, also with
the page open in the background, the session no longer reads the seed (a password change, an export of the words or an
import with the password then needs a new sign-in).

A session whose client never signals (the app before DFXswiss/app#2058, at most 12 hours old) keeps the seed as
before: only its reload secret ends, counted from the sign-in. So both rollout orders are safe: an app without the
signal never loses the seed of an active user, and the app with the signal works against a wallet-api without the
route (404). The remainder: until the app with the signal is deployed, password wallets kept unlocked are limited only
by the browser.

A client that sends the activity signal without its user gains nothing a token alone did not give before: within the
idle limit the same token reads the secret from this route at once, and the secret alone opens nothing without the
encrypted words and the non-extractable key that only the browser of the session holds. Keeping a stolen token's
session "active" therefore only keeps a secret readable that the thief could read anyway; it cannot revive a secret the
limit erased. What the limit protects is a copy of the browser profile, or an abandoned browser, taken more than 15
minutes after the user's last activity: by then the secret is gone.

What it is for: the DFX Web Wallet of DFXswiss/app keeps the open wallet over a page reload. For a wallet whose seed
comes from the passkey it keeps the recovery words encrypted on the device, under a non-extractable key of the browser
and under this secret, which the device holds only in memory. A copy of the browser profile therefore holds no key that
opens the words once the session has ended: the browser's own key alone does not open them, and this service no longer
hands out the secret. The words, their ciphertext and the browser's key never reach this service; nothing here can
decrypt anything (CONTRIBUTING.md, "Seeds: device-encrypted ciphertext only").

When the secret is erased:

- sign-out (`POST /v1/wallet/logout`) and a passkey revocation erase it together with `revoked_at`;
- the first request of the session after the idle limit erases it (the session check, and the activity route);
- the account's next call of this route erases the secrets of its expired and idle sessions, in the same statement;
- a sign-in deletes the expired session rows of its account and erases the secrets of its idle ones.

What remains: the secret of an expired or idle session of an account that never calls this route again stays in its
row until the account signs in again. Whoever holds both a copy of the database (a backup) and a copy of the browser profile of
such a session can open the words; neither copy alone can. A secret is random and stored, never derived from a key of
this service, so no key of this service can rebuild the secret of a session whose row is gone.

Revoking a credential ends every session of the account; signing out ends one session. One revocation needs one
challenge, and 5 per session allow
retries. A revoke challenge belongs to its account and to the session that began it (`passkey_challenge.session_key`,
the SHA-256 of the session token); a sixth begin of the same session replaces that session's oldest challenge. From
the client and network of the replaced challenge it is never refused; from another client or network it adds a row
there and is checked against the limits below, so a session cannot grow its account by moving its challenges. Whoever
holds a session, also a stolen one, can therefore never use up or replace the revocations of the owner's other
session. The per-session limit alone does not bound the table: every login makes a new session. A begin that adds a row to a client or network is therefore also limited per account and client (20 live
revoke challenges, four sessions at their limit) and per account and network (100). All begins of an account without
a public client address share one such client bucket of 20. These limits count only the caller's own account, so no
other account, wherever it sends from, can fill them for the owner, and an account without a live revoke challenge
is never refused; there is no shared revocation cap. One account holds at most 20 revoke challenges per client and
100 per network, each at most 5 minutes old. There is no total over all accounts: the revoke challenges of all
accounts grow with the number of accounts. The `register/finish` limits below only slow down how fast one client or
network creates accounts (a rate per instance, not a total), and a finish without a public client address is not
limited.
The trade-off: the thief of one session of the owner's account holds at most 5 of the account's 20 on the owner's
client; blocking the owner there needs four stolen sessions of that account, and an owner on another client or
network is not affected.

`POST register/finish` can create a wallet account, and the per-account budgets of `prepare` and `balance-history`
multiply with the accounts one client holds. Each client (as above) may therefore send 10 finishes per hour to each
running instance (a sliding window in memory); the next one answers 429 `RegistrationRateLimited` before the
challenge is checked. Every finish of a client with a public address uses this budget, also one that then fails. All
clients of one network (IPv4 /24, IPv6 /48) together may create 100 accounts per hour on each running instance: a
finish uses this network budget only in the transaction that creates its account, after its challenge is used and its
credential is saved. A finish that fails, also one with a valid attestation that answers 409 for a known credential
or loses its challenge to a simultaneous finish, uses none. Once the budget is used up, the next finish answers 429
`RegistrationRateLimited`, creates no account and leaves its challenge usable until it expires. Failing finishes of
some clients therefore never use up the budget of the other clients of their network. The
trade-off: ten clients of one network that each create 10 accounts per hour block further registrations from that
network on that instance for the rest of the hour. A finish without a public client address is not limited. Each
window tracks at most 100,000 clients or networks per instance; beyond that the least recently used one is dropped
and starts again with a full budget.

Diagnostics accept a missing session. Rows older than 24 hours are deleted, and a further row is refused with 429
`DiagnosticRateLimited` once 500 remain.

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
  not arrive), all requests would share one bucket. Such a request then skips the per-client limits: a register or
  authenticate begin counts in the pool of its route only, a revoke begin against its session's limit and the one
  bucket of 20 its account has for begins without a client address, and a `register/finish` is not limited. A warning
  naming the route is logged at most once a minute per route.

This relies on Cloudflare Tunnel being the only way to the origin; a client that reaches the origin directly can
choose its address. The per-client limit counts an IPv4 address on its own and an IPv6 address by its /64 prefix,
since one subscriber usually holds a whole /64; a client is also counted in its network, the /24 of an IPv4 address
or the /48 of an IPv6 address. The database stores
only an HMAC-SHA256 of each bucket (`passkey_challenge.client_key` and `client_network_key`, and the same in
`passkey_ceremony_begin`), under a key derived from `WALLET_SESSION_SECRET` (the service does not start without one of
at least 32 characters), and deletes them with the expired challenge and the expired begin record.

## Response times

The last measured time and the maximum of every endpoint of this API are in
[docs/response-times.csv](docs/response-times.csv) with its [entries](docs/response-times/README.md)
(`node scripts/response-times/update.js --show` prints both as one list), measured as
[docs/response-time-rule.md](docs/response-time-rule.md), section 2 says. The sync service, a process of its own that answers only its
health check and its metrics, has no row. How to renew the list: [CONTRIBUTING.md](CONTRIBUTING.md), "Affected tests and
response times".

## Browser access (CORS)

Browsers on the app origin call this API through the DFX API host. CORS allows only the environment's app origin (on
`loc`, also `PASSKEY_ORIGIN`; on `stg` and `dev`, also a valid `PASSKEY_LOCAL_ORIGIN`) and no other:

- `prd`: `https://app.dfx.swiss`
- `stg`: `https://stg-app.dfx.swiss` and `PASSKEY_LOCAL_ORIGIN` when set
- `dev`: `https://dev-app.dfx.swiss` and `PASSKEY_LOCAL_ORIGIN` when set
- `loc`: `http://localhost:3000` and `PASSKEY_ORIGIN` when it is a bare origin

Allowed methods are `GET`, `POST`, and `PUT`; allowed request headers are `Authorization` and `Content-Type`. Answers
expose `Content-Disposition`, so the app on its own origin reads the file name of a receipt or an export.
Credentials are not allowed: the wallet session travels in the `Authorization` header. Preflight answers are cached for
600 seconds. A request from another origin receives no `Access-Control-Allow-Origin` header.

CORS stays in this service. The DFX API host (DFXswiss/front-api) forwards `/v1/wallet/*` to Wallet API and passes the
upstream response headers through unchanged; it adds no CORS headers of its own for `/v1/wallet/*`. The CORS headers
the browser sees on `/v1/wallet/*`, including the `/v1/wallet/bitcoin/*` routes and their preflights, are therefore the
ones set here. Moving CORS to the forwarding host would need a change in both repositories at the same time.

## EVM networks

Every route is `/v1/wallet/evm/:network/...`, reads the database only and belongs to the family `evm`
([docs/evm-foundation.md](docs/evm-foundation.md)). `:network` is `Ethereum`, `BinanceSmartChain`, `Polygon`,
`Arbitrum`, `Optimism` or `Base`. Guard order: the family (403 `WalletFamilyDisabled`), the network (404
`EvmNetworkUnknown` for any other id, 403 `WalletNetworkDisabled` while its switch is off), then the session. A password
account gets the same answers as a passkey account. Every amount is a decimal string in the smallest unit of its asset;
every address has the EIP-55 checksum; `assetId` is the id of `GET /v1/wallet/assets`. A token that is not in the
registry is never answered.

`GET account` answers the address of the account on the network and what it holds, 409 `AddressNotRegistered` before the
wallet stored its address (`PUT /v1/wallet/addresses`, chain `ethereum`):

```json
{
  "network": "Base",
  "address": "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  "chainId": 900008453,
  "syncedAt": "2026-12-30T10:00:00.000Z",
  "complete": true,
  "refreshing": false,
  "balances": [
    { "assetId": "Base:ETH", "amount": "2010000000000000000" },
    { "assetId": "Base:USDC", "amount": "250000000" }
  ],
  "outgoing": [],
  "unresolved": false
}
```

- `chainId` is the one a transaction is signed for: that of the real network on `prd`, that of its simulation elsewhere.
- `syncedAt` is null and `balances` empty until the address was read for the first time: that is no balance of zero.
- `complete` is false while that first read, the old history or a difference between balance and history is open, and
  while a token contract does not answer: its balance is then the last one that was read. It is false as well while the
  address sent a payment that is not among the movements yet: the balance is right, the row follows. Say so beside what
  is shown.
- `refreshing` is true while a comparison with the chain the user asked for has not ended. Show it as progress. It is
  false again with the live event `chain`, also when the comparison changed nothing. When it ended without everything it
  looked for, as a token contract that still does not answer or a payment the provider's index does not have yet,
  `complete` stays false, and the live event `chain` tells when the rest is there.
- `balances` has the native coin, also with `0`, and every token above zero, in the order of the registry, also one whose
  `receive` is false in `GET /v1/wallet/assets`. `address` is that of the network, not of an asset: whether it may be
  offered for an asset says `receive` alone.
- `outgoing` are the signed payments of the account on this network, each as `GET payments/:prepareId` answers it (section
  "Sending on an EVM network"): first those that are `queued` or `broadcast`, then those that ended in the last 7 days,
  each newest first, together at most 50. A speed-up and a cancellation are rows of their own. `balances` and `outgoing`
  are of one moment. A payment that pays an OpenCryptoPay payment, and the cancellation that takes it back, has
  `openCryptoPayId` (a UUID, the `:id` of `GET /v1/wallet/open-crypto-pay/payments/:id`), as an outgoing transaction of
  the Bitcoin account has; every other payment has no such field. So a device that was reloaded finds an unfinished
  payment of a link again here and stores nothing for it.
- `unresolved` is true while a payment of the account is `queued`, or was handed to the provider of an OpenCryptoPay
  link and is in no block yet: nobody knows yet whether the network took it, and `prepare` refuses a new one.

**Live events and reload.** An open app never polls these routes. When a block changes a balance or a movement of the
address, or the first read, the old history or an open difference ends, `GET /v1/wallet/events` sends `changed` with the
kind `chain` (section "Live events") within a second of the block. Every other stored head sends the kind `evmHead`,
because `confirmations` grow with each block, and so do fees with another value. It goes to every open stream, also to
that of an account without an EVM address, which can read the fees as well. On both the app reads again what it shows of
these routes, and only that: heads come up to twice a second per network, and the event names no network. `evmHead` says
nothing of Bitcoin, so it leads to no read of a Bitcoin route. While a read is still under way the app waits for it and
reads once more after it, instead of reading in parallel.

`GET account` is also the reload: each call writes the request of the address and wakes the sync service with a `NOTIFY`
for a fresh comparison with the chain, and answers what is stored at once, with `refreshing` true. The sync service then
asks the provider for its newest block and compares the address up to that one, also when it had compared it there
before; a block that was stored before the request ends no comparison. A failed address is read without its pause, and
the provider's index is asked for what the history does not explain. When there is too much to read at once, the
comparison also covers the load of the blocks in between.

Every reload is compared with the chain at once, however soon it follows another one. Only the look at the provider's
index, which can cost several requests, is made for the requests of an address at most once in ten seconds: the look of a
reload within them is not dropped, it follows at the moment they are over, and `refreshing` stays true until then, while
the balances are those of the newest block already. A reload that cannot be noted fails with 500, so the app never shows
a stored state as compared.
After a live event the app reads `GET account?refresh=false`: that answers the same and asks for no comparison, so an
open app does not ask the provider's index again and again. Any other value than `true` and `false` is 400 `BadRequest`.

`GET transactions` answers what moved, newest first, with the same `syncedAt`, `complete` and `refreshing`. `limit` is 1
to 100, 50 without it; `cursor` is the `nextCursor` of the page before, null on the last one; `assetId` answers one asset
of the network alone. Any other value, also an `assetId` of another network, is 400 `BadRequest`. An `assetId` that has
the form of one of this network but is not in the registry is no error: nothing moved of it, so the page is empty. An
account without an address is 409 `AddressNotRegistered`.

```json
{
  "entries": [
    {
      "id": "0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425eb1f1347e8f50882ab:log:4",
      "hash": "0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425eb1f1347e8f50882ab",
      "kind": "token",
      "assetId": "Base:USDC",
      "amount": "-1500000",
      "counterparty": "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
      "fee": "21000000000000",
      "feeKnown": true,
      "time": "2026-12-30T09:58:12.000Z",
      "confirmations": 54,
      "success": true
    }
  ],
  "nextCursor": null,
  "syncedAt": "2026-12-30T10:00:00.000Z",
  "complete": true,
  "refreshing": false
}
```

- One transaction can have several entries: a token payment has one of `kind` `token` and one of `kind` `fee`. `native`
  and `internal` are movements of the coin, the second by a contract.
- `amount` is negative for what left the address. Sum the `amount` of the entries, never `fee`: it repeats, on every
  entry of a transaction, what the address paid for it, and is null when another address paid.
- `feeKnown` is false when the address paid and a part of the fee is not known: the operator fee of an old payment on
  `Optimism` or `Base` that no node can say anymore. `fee` is then null, never a sum that lacks a part, and the `amount`
  of the entry of `kind` `fee` is the known part alone: show it as "at least" and the fee as not fully known, never as 0.
  The missing part is a difference between balance and history (`complete` false) until it is an `adjustment`, so the
  sum of the `amount` values is right then as well. In every other case `feeKnown` is true.
- `adjustment` is a part of the balance no transaction was found for; it alone has no `hash`.
- `success` is false for a transaction that reverted; only its fee was paid.

`GET fees` answers the fees the sync service stored last, 503 `FeeEstimatesUnavailable` before the first ones:

```json
{
  "slow": {
    "type": "eip1559",
    "maxFeePerGas": "21000000000",
    "maxPriorityFeePerGas": "1000000000",
    "transferCost": "441000000000000"
  },
  "normal": {
    "type": "eip1559",
    "maxFeePerGas": "22000000000",
    "maxPriorityFeePerGas": "2000000000",
    "transferCost": "462000000000000"
  },
  "fast": {
    "type": "eip1559",
    "maxFeePerGas": "24000000000",
    "maxPriorityFeePerGas": "4000000000",
    "transferCost": "504000000000000"
  },
  "syncedAt": "2026-12-30T10:00:00.000Z"
}
```

Amounts are decimal strings in wei. On `BinanceSmartChain` `type` is `legacy`, with one `gasPrice` in place of the two
fees. `transferCost` is an estimate for a plain transfer of the native coin to an address without code, and no upper
bound: 21,000 gas at the highest price, and on `Optimism` and `Base` the L1 data fee with 25 % on top. A recipient that is
a contract can need more gas. On `Arbitrum` the L1 part is gas of the transfer itself, which these fees do not know, so
every transfer there can cost more. What a payment costs at most says its own `fee.ceiling` ("Sending on an EVM
network"). The sync service reads the fees with each new block it is told of, at most twice a second, and the live event
`evmHead` tells every open app of new values; `syncedAt` tells their age.

### Sending on an EVM network

This service prepares a payment, the device checks and signs it, and the sync service sends it. Every route reads and
writes the database only; no route passes a request on to a node. The routes are under `/v1/wallet/evm/:network/`:

| Route                                   | Answer                                                                |
| --------------------------------------- | --------------------------------------------------------------------- |
| `POST prepare`                          | 202, the payment, `estimating`                                        |
| `GET payments/:prepareId`               | 200, the state of a payment                                           |
| `POST prepare/:prepareId/cancel`        | 204, releases a payment that was not submitted                        |
| `POST prepare/:prepareId/confirm/begin` | 200, begins its confirmation (section "Transaction confirmation")     |
| `POST submit`                           | 202 while it is `queued`, 200 in every later state                    |
| `POST payments/:prepareId/speed-up`     | 202, a new version with a higher fee, `estimating`                    |
| `POST payments/:prepareId/cancel`       | 202, a new version that pays nothing to the own address, `estimating` |

1. **Prepare** with `assetId`, `recipient`, `fee` (`slow`, `normal` or `fast`) and either `amount`, a decimal string in
   the smallest unit above 0, or `max: true`, which sends everything: of the native coin what the fee ceiling leaves.
   The answer has no gas and nothing to sign yet: only the chain knows the gas.
2. **Wait for the estimate.** When it is there, `GET /v1/wallet/events` sends `changed` with `chain`, and the app reads
   `GET payments/:prepareId`. It never reads in a loop. When nothing came for 30 seconds it reads once more: 503
   `ChainSyncStale` says that the estimate did not come, and the app prepares again. The payment is now `prepared` or
   `refused`.
3. **Check and sign.** `signing.transaction` has everything the signature covers: chain id, nonce, `to`, `value`, `data`,
   gas limit and prices. The device builds the call itself from `action`, compares it, checks that gas limit times
   the highest price plus `l1DataFee` is at most `fee.ceiling`, computes the hash itself and signs its own hash, never the
   answered one ([docs/evm-foundation.md](docs/evm-foundation.md), section 10, "What the device signs").
4. **Confirm**, while `transactionPasskeyConfirmation` is on, as for Bitcoin: with a passkey, an e-mail account with its
   wallet password (section "Transaction confirmation", "EVM networks").
5. **Submit** with `prepareId`, `transaction` (the signed bytes as hex) and, where it is needed, `confirmation`. Each
   field of the signed transaction must be the prepared one and the signature that of the account's address. Then it is
   queued, and the sync service sends it.

```json
{
  "prepareId": "4f0c1c55-6c0e-4b0c-9b0e-6a7b8c9d0e1f",
  "network": "Base",
  "from": "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  "state": "prepared",
  "kind": "payment",
  "replaces": null,
  "versionTransactions": [],
  "action": {
    "type": "transfer",
    "assetId": "Base:ETH",
    "recipient": "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
    "amount": "1000000000000000"
  },
  "signing": {
    "transaction": {
      "type": "eip1559",
      "maxFeePerGas": "22000000000",
      "maxPriorityFeePerGas": "2000000000",
      "chainId": 900008453,
      "nonce": 4,
      "to": "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
      "value": "1000000000000000",
      "data": "0x",
      "gasLimit": "21000"
    },
    "signingHash": "0x6d1f0b6e0f2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5"
  },
  "fee": { "assetId": "Base:ETH", "ceiling": "462001250000000", "l1DataFee": "1250000000" },
  "speedUp": { "possible": false, "reason": "PaymentNotBroadcast" },
  "cancel": { "possible": false, "reason": "PaymentNotBroadcast" },
  "refusal": null,
  "expiresAt": "2027-01-01T10:10:00.000Z",
  "hash": null,
  "confirmations": 0
}
```

- **The fee.** `fee.ceiling` is the most the payment can cost, in the native coin; show this one. It is gas limit times the
  highest price, plus the L1 data fee on `Optimism` and `Base` with 25 % on top. That part, `l1DataFee`, is an estimate no
  signature bounds. On `Arbitrum` the L1 share is part of the gas limit, and `l1DataFee` is `0`. The ceiling is checked
  against the balance before anybody signs.
- **Missing funds.** An amount above the balance is refused by `prepare` itself: 422 `InsufficientFunds`. When the coin
  does not cover the fee, the payment ends as `refused`, and `refusal` has the `code` `InsufficientFundsForFee` with
  `assetId`, `required`, `available` and `missing`. `assetId` is the native coin, also for a token. What open payments
  take, and the balance does not show yet, is not `available`. `submit` checks both again, because the balance can have
  fallen since: then it answers 422 with the same fields and queues nothing. `refusal.code` `WouldRevert` says that the
  chain would not carry it out, for example because the token blocks the recipient, or that with `max` the amount and its
  fee do not settle.
- **States.** `estimating`, then `prepared` or `refused`, then `queued` (not with a node yet), `broadcast`, and at the
  depth of the network `confirmed`. `reverted`: it is in a block, but moved nothing, and cost its fee. `rejected`: no
  node ever took it. `replaced`: its nonce was used and not by this payment, or the very same transaction was
  sent under another `prepareId` after this one was refused or had expired. `expired`: not submitted within 10
  minutes, released, or followed by a new `prepare`. The last two send `changed` with `chain`; the 10 minutes end at
  `expiresAt`, which the app knows, and no event tells of it. After a reorganisation of the chain a payment that had
  ended can be `broadcast` again, with all its versions.
- **Once.** One prepared payment is sent at most once. A repeated submit answers its state, also with another valid
  signature: the first one counts. When the answer was lost, `{ "prepareId" }` alone asks for the outcome: the state, or 409
  `PaymentNotSubmitted`, which also ends the payment, so it can never be sent later.
- **Speed up and cancel.** `speedUp` and `cancel` of each payment say whether they are possible, with the code the route
  would answer: being checked, in a block but not final, confirmed, failed or cancelled are five answers. Both make a new payment with the same nonce, `kind` `speedUp` or `cancel` and `replaces`, which is
  signed and submitted like any other. Only one of the versions can ever be in a block; the others become `replaced`.
  `versionTransactions` has the signed transactions so far: the device takes the nonce from those it signed itself.
  A speed-up of `max` of the native coin pays its higher fee from the amount: `action.amount` is null until the estimate
  is there, and then lower than before, never higher. Show it before the customer confirms. Every other amount stays.
  A cancellation is no guarantee: the payment can be faster.
- **Being checked.** `speedUp.reason` and `cancel.reason` `PaymentBeingChecked`: the chain counts the nonce of the payment
  as used, and the service does not know yet by which transaction. It can be this payment. Its status stays `queued` or
  `broadcast` and its amount reserved until that transaction is proven, without a time limit. The app shows the sentence
  of the code and offers no new payment; the live event `chain` tells when the check begins and ends.
- **Limits.** 10 prepares, speed-ups and cancellations, 30 submits and 10 begins of a confirmation in a minute for an
  account, together with those of Bitcoin. A 429 has `retryAfter`.

Errors, beside those of the guards, each with `userMessage` and `retryable`:

| Status and code                                                                             | Route                                 | Meaning                                                                                                            |
| ------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 400 `AssetUnsupported`                                                                      | prepare                               | no asset of this network that can be sent                                                                          |
| 400 `DestinationInvalid`                                                                    | prepare                               | no address, a wrong checksum, the zero address, or the contract of a token (`reason` `evmAddressInvalid`)          |
| 400 `AmountInvalid`                                                                         | prepare                               | no whole number above 0, or `amount` beside `max` (`reason` `evmAmountInvalid`)                                    |
| 404 `PrepareNotFound`                                                                       | state, release, confirm/begin, submit | no payment of this account on this network; for confirm/begin also one that is not `prepared`                      |
| 404 `PaymentNotFound`                                                                       | speed-up, cancel                      | as above                                                                                                           |
| 409 `AddressNotRegistered`                                                                  | prepare                               | the wallet stored no EVM address yet                                                                               |
| 409 `AccountSyncPending`                                                                    | prepare, speed-up, cancel, submit     | the address, or the asset to pay with, was not read at the newest state yet; the live event `chain` tells when     |
| 409 `PaymentUnresolved`                                                                     | prepare, submit                       | the payment `prepareId` of the account is `queued`                                                                 |
| 409 `NonceTaken`                                                                            | submit                                | another payment of the address took the nonce: prepare again                                                       |
| 409 `PaymentNotSubmitted`                                                                   | submit without `transaction`          | it was never submitted, and is ended now                                                                           |
| 409 `PrepareAlreadySubmitted`                                                               | release, confirm/begin                | it was submitted                                                                                                   |
| 409 `PaymentBeingChecked`                                                                   | speed-up, cancel, and the end of one  | the nonce of the payment is used, maybe by the payment itself: it must not be sent again                           |
| 409 `PaymentInBlock`, `CancellationInBlock`                                                 | speed-up, cancel, and the end of one  | the payment, or its cancellation, is in a block that is not final yet                                              |
| 409 `PaymentReverted`, `PaymentCancelled`                                                   | speed-up, cancel, and the end of one  | the payment failed on the network, or was cancelled (`reason` `evmPaymentCancelled`)                               |
| 409 `PaymentAlreadyConfirmed`, `SpeedUpNotPossible`, `PaymentNotBroadcast`, `CancelPending` | speed-up, submit of one               | as `speedUp.reason`; `PaymentNotBroadcast` has the `reason` `evmPaymentNotBroadcast`                               |
| 409 `PaymentConfirmed`, `PaymentNotCancellable`, `PaymentNotBroadcast`                      | cancel, submit of one                 | as `cancel.reason`; `PaymentNotBroadcast` has the `reason` `evmPaymentNotBroadcast`                                |
| 410 `PrepareExpired`                                                                        | confirm/begin, submit                 | it expired or was released                                                                                         |
| 422 `InsufficientFunds`                                                                     | prepare, submit                       | with `assetId`, `required`, `available`, `missing`                                                                 |
| 422 `InsufficientFundsForFee`                                                               | submit                                | the same fields: the balance fell after the estimate                                                               |
| 422 `DestinationIsOwnAddress`                                                               | prepare                               | send `allowOwnDestination: true` after the user agreed                                                             |
| 422 `TransactionMismatch`                                                                   | submit                                | the signed transaction is not the prepared one                                                                     |
| 422 `SignatureInvalid`                                                                      | submit                                | not signed by the address of the account                                                                           |
| 422 `BroadcastRejected`                                                                     | submit                                | the network refused the payment; nothing was sent (`reason` `evmBroadcastRejected`)                                |
| 422 `BroadcastRejected`                                                                     | submit of a speed-up or cancellation  | it was refused, and the payment before is still on its way (`reason` `evmReplacementRejected`)                     |
| 429 `PrepareRateLimited`, `SubmitRateLimited`                                               | prepare, speed-up, cancel, submit     | too many in a minute                                                                                               |
| 503 `ChainSyncStale`                                                                        | prepare, speed-up, cancel, state      | no head of the network for 60 seconds; for the state: no estimate within 30 seconds (`reason` `evmChainSyncStale`) |
| 503 `FeeEstimatesStale`                                                                     | prepare, speed-up, cancel             | no fees of the last 60 seconds                                                                                     |
| 503 `SpendLockBusy`                                                                         | all but the state and confirm/begin   | the locks of the request were not free within 100 ms together; nothing was written, try again                      |
| 503 `ChallengeLockBusy`                                                                     | confirm/begin                         | the locks of the challenges were not free within 100 ms together; nothing was written, try again                   |

A `reason` has a sentence of its own in `userMessage`, because the sentence of the code names Bitcoin or is not proven.
A speed-up or a cancellation that was not sent says nothing of the payment it belongs to. So each error of such a version
(`PrepareExpired`, `PrepareNotFound`, `PaymentNotSubmitted`, `NonceTaken`, `TransactionMismatch`, `SignatureInvalid`,
`BroadcastRejected` and the errors of the confirmation) has the `reason` `evmPaymentInProgress` while the payment can
still be mined, and `evmPaymentOvertaken` once its nonce is proven to be used without it (a submit answers
`NonceTaken` then). While the payment is being checked, and once it or its cancellation is in a block, the answer is the
code of that instead. The same holds for a payment that was refused or had expired when
the very same transaction was sent under another `prepareId`: its answers tell of that one. An app must not offer to pay again after any of these. An id
nobody knows has the `reason` `evmPrepareNotFound`.

The errors of the confirmation are those of Bitcoin (section "Transaction confirmation").

## Bitcoin on-chain

This service prepares Bitcoin payments; the device signs them. The device derives its BIP-84 addresses (P2WPKH), sends
them with each request, signs the returned PSBT with the key of each input's address, and returns the signed payment.
Seeds and private keys never reach this service in plaintext; a seed or an imported private key is stored only as
device-made ciphertext (sections "Imported seeds", "Password wallet", and "Wallets").

Every route is `/v1/wallet/bitcoin/:blockchain/...` and belongs to the `bitcoin` wallet family: while it is off, after the
JSON body parser (a JSON body that cannot be parsed answers 400, one over 1 MB answers 413 `PayloadTooLarge`;
a body of any other content type, form bodies included, is not read and is not checked for size), every route answers 403 `WalletFamilyDisabled` before the session check, validation, the blockchain lookup, database access,
and any other work. While it is on, every route requires a wallet session (`Authorization: Bearer <token>`).
`:blockchain` is a blockchain of the environment (section "Bitcoin networks" below): `Bitcoin` or `BitcoinMutinynet`
on `dev`, `stg`, and `prd` alike, and also `BitcoinTestnet4` or `BitcoinRegtest` on `loc`; any other id answers 404
`EsploraNotConfigured`. A blockchain of the environment whose switch in `walletNetworks` is off answers 403
`WalletNetworkDisabled` (section "Wallet networks"). For `prepare` and `submit` a known id the sync service does not
sync answers 503 `ChainSyncStale`. Wallet addresses must be P2WPKH on that
network (`bc1q`, `tb1q`, `bcrt1q`); bech32 addresses are accepted in all lower or all upper case and are returned in
lower case. All amounts are integer sats.

### Bitcoin networks

One list decides, per environment, which blockchains the Bitcoin routes (`/v1/wallet/bitcoin/:blockchain/*`, the Ultra
and Esplora routes, `balance-history`, the receipts, `blockchain` of the price value and of the wallets), the asset
list (section "Assets") and the sync service (docs/sync-service.md, `SYNC_BITCOIN_BLOCKCHAINS`) know:
`bitcoinBlockchainsOf` of `src/bitcoin/chain/chain-networks.ts`.

| Blockchain         | Network                                                      | Addresses         | Environments               |
| ------------------ | ------------------------------------------------------------ | ----------------- | -------------------------- |
| `Bitcoin`          | mainnet                                                      | `bc1q`, coin 0'   | `dev`, `stg`, `prd`, `loc` |
| `BitcoinMutinynet` | Mutinynet (<https://mutinynet.com>), a signet of 30-s blocks | `tb1q`, coin 1'   | `dev`, `stg`, `prd`, `loc` |
| `BitcoinTestnet4`  | testnet4                                                     | `tb1q`, coin 1'   | `loc` only                 |
| `BitcoinRegtest`   | regtest                                                      | `bcrt1q`, coin 1' | `loc` only                 |

The hosted environments `dev`, `stg`, and `prd` can answer the same two blockchains. Which of them wallet-api answers is
decided by the switch of each in `walletNetworks` of `src/config/environments/<env>.ts` (section "Wallet networks"):
a blockchain whose switch is off answers 403 `WalletNetworkDisabled`, is not in the asset list and is `false` in
`networks` of `GET /v1/wallet/config`, so the testnet mode (`networkMode` of section "Wallet settings") works only
where `BitcoinMutinynet` is `true` there. Testnet4 and regtest are for local
development and the isolated tests: everywhere else their routes answer 404 `EsploraNotConfigured`, they are not in
the asset list, and the sync service refuses to start with them. The Waystone regtest experiment has its own node,
routes and environments (section "Waystone regtest experiment") and does not depend on this list.

Mutinynet and testnet4 share the address format (`tb`), so an address of one is accepted as a destination on the
other: nothing in an address tells two test networks apart. A `bc1` or a `bcrt1` address on Mutinynet, and a `tb1`
address on mainnet, answer 400 `DestinationWrongNetwork`. A test network without a stored fee estimate uses the fallback
rates (fast 3, normal 2, slow 1 sat/vB) in every environment alike; mainnet never has one. Its coins have no market
value (`testValue: true`).

Errors have the shape `{ statusCode, code, message }`. For the codes listed below, `message` repeats `code`. The codes that `account`,
`prepare`, `prepare/:prepareId/cancel`, `submit` and `outgoing/:txid/cancel` raise themselves are in the catalog `src/common/wallet-error-catalog.ts`; on every route that
raises one of them the answer adds `userMessage` (a sentence meant for the user) and `retryable` (whether the same
request can succeed when it is sent again); `userMessage` is always a fixed sentence (the DFX Web Wallet uses it as its
translation key), and what varies comes as fields of its own (`prepareId` and `openCryptoPayId` of `PaymentUnresolved`, `min` and `max` of
`FeeRateOutOfRange`, `min` of `FeeRateTooLow`, `replacedBy` of `PaymentSpedUp`, a txid, `packageFee` of
`FeeExceedsAmount`, `reason` of `DestinationUnsupported` and `DestinationInvalid` (section "Destination") and of four
codes of the EVM payments (section "Sending on an EVM network"); its sentence replaces the code's `userMessage`, and `retryAfter`, the whole seconds to wait, also sent as the `Retry-After` header: `retryAfter`
comes on the refusals whose throw site sets it, and the sections of the routes name them (those of the password
confirmation of an e-mail account, on every route that checks one, section "E-mail login", "Transaction
confirmation"), and 503 `SpendLockBusy` carries it on every route (5); the fields are those of `WalletErrorResponseDto`,
`src/common/wallet-error.dto.ts`, which also has `sendId` of `SparkInvoiceSendOpen`, a code outside the catalog).
`BadRequest`, `PayloadTooLarge`, the session codes,
`WalletFamilyDisabled` and `WalletFeatureDisabled` are not in the catalog. The life cycle of a payment is
[docs/payment-lifecycle.md](docs/payment-lifecycle.md). The
request body is checked in two steps. First, the JSON types: a missing required field, or a field of the wrong JSON
type (for example a number for `amount`, a string for `historyLimit`, or a non-string entry in `addresses`), answers
400 `BadRequest`, and `message` is then an array of validation messages. An optional field may be left out, but JSON
`null` is a wrong JSON type on every field, optional ones included: `null` never means "not given" or "use the
default" and also answers 400 `BadRequest`. Second, the service checks count, format, and
range and answers the documented codes below, also over HTTP. Unknown fields are dropped. A JSON request body larger
than 1 MB is refused before both steps with 413 `PayloadTooLarge`; every size limit documented below fits within 1 MB.
A body of another content type (form bodies included), or without a content type, is not read and gets no 413; the route then sees an empty
body and answers 400 `BadRequest` for the missing required fields.

`account`, `fees`, and `descriptor` (step 3 of [docs/sync-migration-plan.md](docs/sync-migration-plan.md)),
`balance-history` (step 5), `prepare`, `prepare/:prepareId/cancel` and `submit` (step 6), and `outgoing/:txid/cancel`
answer from the database
of this service; the sync
service fills it and sends the transactions. They depend on no Esplora upstream. So does `transactions/:txid/receipt`.

### `POST descriptor`

Request: `{ "descriptor": string, "importId"?: string }`. Without `importId` it is the public BIP-84 account descriptor
of the DFX Web Wallet's own wallet for receive and change (with `importId` see the paragraph on imported seeds below):
`wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)` (`tpub` on testnet and regtest), checksum optional and checked
when given. The origin is required and is the BIP-84 account path of the network (coin type 0 on `Bitcoin`, 1 on
`BitcoinMutinynet`, `BitcoinTestnet4` and `BitcoinRegtest`), and the key is at its depth (3). Never a private key. Response 201:
`{ descriptorId, descriptor, scannedAt }`; `descriptor` is the stored form (hardened steps written `h`, the fingerprint
in lower case, with its checksum), and `scannedAt` is null until the sync service has scanned the gap limit. The sync
service derives the addresses and keeps 20 unused ones after the last used one per chain. A descriptor is identified
by the chain code and public key of its account key: registering the same key again, also with another origin or with
the key encoded with another parent fingerprint or child number, answers its registration.

An imported seed (section "Imported seeds") registers its descriptors with `"importId"`: the id of one of the account's
imported seeds. Its descriptors may also be `tr([fingerprint/86h/coin h/account h]xpub/<0;1>/*)` (BIP-86, P2TR key path),
`sh(wpkh([fingerprint/49h/coin h/account h]xpub/<0;1>/*))` (BIP-49, P2SH-P2WPKH), and
`pkh([fingerprint/44h/coin h/account h]xpub/<0;1>/*)` (BIP-44, P2PKH), with the same rules for origin, depth, and
checksum; at most one of each type, 4 per import. Without `importId` only the BIP-84 form is accepted (the DFX Web
Wallet's own wallet). The sync service derives and watches the addresses of every type with the same gap limit. Deleting the import
deletes its descriptors and their watched addresses (but for the fixed addresses of wallets, section "Wallets"); the
sync service ends their Electrum subscriptions within an hour
(not after a timeout of its run or while it resubscribes; a notification meanwhile finds no row and books nothing).

Errors: 400 `BadRequest` (no string), 400 `DescriptorInvalid`, 400 `ImportIdInvalid` (`importId` not a lower-case UUID),
404 `EsploraNotConfigured`, 404 `ImportedSeedNotFound` (no imported seed of this account with that id), 409
`DescriptorRegisteredElsewhere` (another wallet account registered it), 409 `DescriptorRegisteredInAccount` (the same
account key is already a wallet of this account: the DFX Web Wallet's own wallet, another import, or an `xpub` wallet of section
"Wallets"), 409 `DescriptorTypeRegistered`
(the import has a descriptor of this script type already), 409 `TooManyDescriptors` (5 per account and blockchain for
the DFX Web Wallet's own wallet; an import never reaches it, its fifth descriptor repeats a type).

### `POST account`

Request: `{ "addresses"?: string[1..50], "receiveAddresses"?: string[1..50], "historyLimit"?: 1..100, "importId"?: string,
"scriptType"?: string }` (default 50), at most one of `addresses` and `receiveAddresses` (both answer 400
`AddressInvalid`). Without either the account answers from the addresses of the registered descriptors (`POST
descriptor`) of one wallet: without `importId` those of the DFX Web Wallet's own wallet, with `importId` only that imported seed's, and with
`scriptType` (`wpkh`, `tr`, `sh-wpkh`, `pkh`; only with `importId`) only its descriptor of that type. `importId` may
also be the id of any other wallet of `GET /v1/wallet/wallets` but the DFX Web Wallet's own wallet (section "Wallets"): a
`private-key`, `address`, or `xpub` wallet answers from its fixed addresses (requested like given addresses). Coins of
different seeds are never answered together. `importId` and `scriptType` do not go with `addresses` or
`receiveAddresses`.

`receiveAddresses` are the device's BIP-84 receive addresses in derivation order from index 0. The service then runs
the gap-limit scan: it reads which of them the account already sees as used (only addresses the account requested and
the sync service synced after that, as below), and treats only the first `max(5, last used index + 1 + 5)` of them
like given `addresses`; the others are not stored, not watched, and not counted. The answer is the account of those
addresses plus `receiveIndex` (the first index after the last used one, at most the last address sent),
`receiveAddress`, and `receiveAddressReused` (every address sent is used). `complete` stays false while an address of
the window syncs or a used address at its end needs a wider window on the next request.

Duplicate addresses (also the same
bech32 address in upper and lower case) are merged. Given addresses the sync service does not watch yet are added
for it. An address the wallet account asks for the first time (or again after its request expired: 30 days after
its last request, 180 for an address with transactions; the request of a fixed address that a wallet of section
"Wallets" holds never expires while the wallet holds it) is answered as `syncing` with no balance, whether or not
the service already watches it for someone else, until the sync service has synced it after that first request (one
pass, normally within seconds); a client shows `syncing` and waits for the live event `chain` (section "Live events"),
which reports the end of the sync, instead of asking again at an interval. That the sync starts only with the next run
of the address job, because no `NOTIFY` announces a newly requested address, is a defect against the hard rule
([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).
A wallet account may have at most 1000 such
addresses per blockchain requested within the last 30 days (counted from each address's last request by this account,
whoever else watches it; the kept requests of the fixed addresses its wallets of section "Wallets" hold count for as
long as a wallet holds them; the addresses of its own registered descriptors are not counted); new ones beyond answer 409
`TooManyAddresses` and are not added. The same answer comes when the new addresses would take the requests of all
accounts of the blockchain waiting for their first sync (made within 24 hours, `syncing` to their account) over 1000,
and one of them is this wallet account's; a wallet account with no address `syncing` is not refused for it, and
addresses it was given before stay. That count reads requests and sync times only, never who owns an address, so this
answer tells nothing about an owner. The sync service reads the addresses on probation (never synced, or failed and
out of quarantine) of all accounts in turns, one per account and turn, after those of registered descriptors
(addresses that failed before come after those that never did). Within a turn the account that has waited longest
comes first: since its request, or since its last address was read if that was later. So a wallet account's oldest
address on probation that never failed waits, from the first round of the sync service that starts after it is due,
after the addresses of registered descriptors and older addresses without a request, for at most one address of each
account that waited before it, also when many accounts asked for many addresses earlier. A round already underway
first finishes the up to 20 addresses it took at its start, possibly several of one account. An address the wallet no longer asks for leaves the count after 30 days, unless a wallet of section "Wallets" holds it; the sync
service stops watching an address without descriptor that no account asked for within 30 days if it never had any
transaction, and within 180 days if it had (so a wallet that comes back within half a year finds its balance at once;
one that comes back later sees its addresses as `syncing` for one pass). An address without
descriptor with more than 5000
transactions is not followed (it stays `syncing`), nor is one whose history the Electrum server failed to answer in
time; the addresses of registered descriptors always are. Everything of
the answer, `outgoing` included, is read in one
read-only snapshot of the database, so balances, outputs, history, and tip are of one moment. Response 200:

- `balance`: `{ confirmed, unconfirmed, total }`. `unconfirmed` is negative while a spend is in the mempool.
- `addresses[]`: `{ address, confirmed, unconfirmed, total, txCount, used, syncing }`.
- `syncedAt`: once every address is synced, the time the sync service last confirmed the chain tip (ISO); null while
  an address is not synced yet. A synced address stays current through its Electrum subscription: the sync service
  reads it again when a payment changes it, not at every block.
- `complete`: true when every address is synced, the sync service confirmed the tip within the last 60 seconds, and
  the chain index is at most 2 blocks behind its node; false while addresses sync, the index catches up, or the sync
  service is down. The answer is then the last synced state.
- `utxos[]`: `{ txid, vout, value, address, confirmed, height, confirmations }`, unconfirmed first. An input of a
  `queued` or `broadcast` transaction of `outgoing` is left out until the chain sync shows its spend; `balance` stays the
  chain's. A zero-value UTXO is
  listed with `value: 0`; it is valid on chain, anyone can send one to a known address, and prepare never spends it.
- `history[]`: `{ txid, confirmed, height, time, confirmations, netAmount, fee, direction }`, unconfirmed first, then
  newest first. `netAmount` is what the given addresses received minus what they spent, so an outgoing payment
  includes its fee. `direction` is `incoming`, `outgoing`, or `self`. `fee` is the whole transaction fee.
- `tipHeight` (the tip of the chain index), `historyLimit`, and `historyComplete`. History is bounded, not paginated:
  the newest `historyLimit` transactions of the addresses are read. `historyComplete` is `false` when older
  transactions exist.
- `outgoing[]`: the submitted transactions of this blockchain (from the database) of the wallet the view answers
  (with `importId` those of that imported seed, private-key wallet or bound device account, none for a watch-only
  wallet, otherwise those of the DFX Web Wallet's own wallet; the wallet is recorded when the transaction is queued and stays when the import or the
  private-key wallet is deleted once its payments are final),
  those not final yet and those that became final in the last 7 days, newest first, at most 50: `{ txid, prepareId, status, amount,
fee, destination, createdAt, broadcastAt, confirmedAt, blockHeight, attempts, reason, replacesTxid, cancellable,
cancellation }`, and `expiresAt` on a `prepared` row alone. `status` is `prepared` (not submitted; only in the view of a
  bound device account, below), `queued` (the
  sync service has not sent it yet), `broadcast` (the node took it), `confirmed` (in a block; back to `broadcast` if a
  reorg removes the block), `rejected` (the node refused it, for example because its inputs were spent elsewhere; or,
  for a replacement, the sync service ended it because an older version of its payment is in a block), `failed` (not
  sent within 24 hours), or `replaced` (a newer version of the payment is in a block: a cancellation, feature
  `bitcoinCancel`, so the payment did not reach its destination; or a speed-up, feature `bitcoinSpeedUp`, so it
  reached its destination as that speed-up; on the payment's own row `cancellation` or `currentTxid` names that
  version, a replaced speed-up row names neither); `reason` is set for `rejected` and `failed` only: for `rejected` the
  node's reason, or, for a replacement the sync service ended,
  `superseded: an older version of the payment is in a block`; for `failed`
  `not accepted by the node within 24 hours`.
  With the `importId` of a bound device account the list also holds its live prepared payments that were not submitted
  yet, in the same shape with `status` `prepared` and `expiresAt` (an ISO 8601 time until when `submit` takes it; only on
  these rows). A client must not show such a row as a payment on its way: nothing was signed or sent.
  Its `attempts` is 0, `broadcastAt`, `confirmedAt`, `blockHeight`, and `reason` are null, and it can be neither cancelled
  nor sped up. A submit turns the row into the `queued` one of the same `prepareId`; it goes when the payment expires or is
  released. No other wallet's view lists prepared payments.
  `replacesTxid` (on a replacement the payment it replaces, a cancellation or a speed-up, else null), `cancellable`
  (always `false` on a replacement and while `bitcoinCancel` is off) and
  `cancellation` (`{ txid, state, fee, refund, reason }` of the payment's newest cancellation, else null) are explained
  in "Cancel a payment". Show a `queued` or
  `broadcast` transaction as pending until `history` has it: its inputs are reserved, and prepare does not spend them.
- `unresolvedPayment`: the account's oldest `queued` transaction of this blockchain, in the shape of `outgoing[]`, or
  null. While there is one, `prepare` (and `submit` of another prepared payment) answers 409 `PaymentUnresolved`. It may
  belong to any wallet of the account (the DFX Web Wallet's own wallet, an imported seed, a private-key wallet or a DFX Ultra
  account): the refusal is
  account-wide, so the
  view of every wallet names it, while `outgoing` lists the payments of the wallet the view answers.
- `historyId` (feature `opaqueHistoryIds`, section "History ids"): while the feature is on, every row of `history[]`
  and `outgoing[]` (but a `prepared` one) and the `unresolvedPayment` carry the opaque id of their transaction's entry of
  `GET /v1/wallet/history`, the id to name the transaction by in a URL; while it is off the field is absent.

Errors:

- 400 `BadRequest`: `addresses` or `receiveAddresses` not an array of strings (including `null`); `historyLimit` not a
  number (including `null`); `importId` or `scriptType` not a string (including `null`).
- 400 `AddressInvalid`: `addresses` or `receiveAddresses` with no address, more than 50, or one that is not P2WPKH on
  the network (including a wrong length); both fields in one request.
- 400 `HistoryLimitInvalid`: `historyLimit` not an integer from 1 to 100 (for example `0`, `101`, `1.5`).
- 400 `ImportIdInvalid`: `importId` not a lower-case UUID.
- 400 `WalletSelectorInvalid`: `scriptType` without `importId` or not one of the four types, or `importId` together
  with `addresses` or `receiveAddresses`.
- 404 `DescriptorNotRegistered`: no `addresses`, no `receiveAddresses` and no registered descriptor of the wallet (also
  for an `importId` that is not the account's), or, for a wallet of section "Wallets", no fixed address of it on the
  blockchain or of the `scriptType`.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 409 `TooManyAddresses`: the addresses new to the wallet account would take it over 1000 addresses of the
  blockchain it requested within the last 30 days (the kept requests of fixed wallet addresses included), or would take the requests of all accounts waiting for their first
  sync over 1000 and one of them is the wallet account's (ask again once its addresses stopped `syncing`, or 24 hours after their request at the latest).
  The live event `chain` reports the end of each address sync, so a client needs no polling to learn that they stopped.
- 429 `AccountRateLimited`: the account sent 60 requests in the last minute to this instance. Every request that
  passes the session check and the JSON type check uses this budget (a sliding window kept in the memory of each
  running instance), also one that is then refused.

### `POST balance-history`

The total balance of the wallet over time, valued in fiat, for the wallet chart. Request:
`{ "addresses"?: string[1..50], "importId"?: string, "scriptType"?: "wpkh" | "tr" | "sh-wpkh" | "pkh", "currency": "chf" | "eur" | "usd", "period": "1d" | "1w" | "1m" | "1y" | "all" }`.
`addresses` follows the rules of `account` (P2WPKH on the network, duplicates merged); without `addresses` the
history is of the addresses of the registered descriptors (`POST descriptor`) of one wallet, chosen with `importId` and
`scriptType` as in `account`. Given addresses the sync service does not watch yet are added for it, as in `account`.
Response 200:

```json
{
  "blockchain": "Bitcoin",
  "currency": "chf",
  "period": "1m",
  "testValue": false,
  "syncedAt": "2026-12-01T12:00:00.000Z",
  "complete": true,
  "pricesSyncedAt": "2026-12-01T11:40:00.000Z",
  "pricesStale": false,
  "points": [{ "time": 1764288000, "btc": "150000", "fiat": 108.77 }]
}
```

- `points[]`: at most 120 points, oldest first, evenly spaced in time from the period start to now (for `all`: from
  the oldest confirmed transaction, or from the first price when the addresses have none). `time` is Unix seconds,
  `btc` the balance in sats as a decimal string, `fiat` that balance valued at the BTC price at `time` (the last price
  at or before it from the price history of the same currency and period, see "BTC price history", or the first price
  of that series when `time` is older than it), rounded to 2 decimals.
- The balance is reconstructed backwards from the current one: at a time before now it is the confirmed balance minus
  the net change of every confirmed transaction with a later block time. A transaction between two wallet addresses
  counts once, with its fee as its change. The last point (now) is the confirmed plus unconfirmed balance, like
  `balance.total` of `account`; unconfirmed transactions appear only there. Block times are not strictly ordered by
  height, so a short negative dip that this can give is shown as 0.
- Everything comes from the database, read in one read-only snapshot: the balances (`btc_watched_address`), the
  transactions (`btc_address_transaction`), and the price series (`price_point`) are of one moment, also while the
  sync service writes. Nothing is asked outside the database.
- `syncedAt` and `complete` as in `account`: `complete` is `false` while an address is not synced (a new one is
  answered with what is known, at first nothing), while the tip is older than 60 seconds or the chain index more than
  2 blocks behind its node, or while a confirmed transaction has no block time yet (it is then left out).
- `pricesSyncedAt` is the write time of the newest point of the price series of `currency` and `period` (a point filled
  from the source counts at its own time), and `pricesStale` is `true` once that series is older than its limit for the
  period (the same limits and values as `freshness` of "BTC price history"). A stale series is still used for `fiat`;
  `complete` is about the chain only.
- `testValue` is `true` on a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`): their coins have no market value, and `fiat` uses
  the BTC mainnet price. It is `false` on `Bitcoin`.
- The answer carries `Cache-Control: no-store`.

Each wallet account may send 10 requests per minute (a sliding window); the next one answers 429
`BalanceHistoryRateLimited` before any database read. The budget is kept in the memory of each running instance, so
with several instances an account can get up to 10 per minute from each, and it starts empty after a restart. Every
request that passes the session check and the JSON type check uses the budget, also one that is then refused with 400
or 404.

The checks run in this order: the per-account budget, blockchain, `importId` and `scriptType`, `addresses`, `currency`,
`period`; then the
database: the registered descriptors when no `addresses` are given, the stored price series. A failure answers an
error and no points.

Errors:

- 400 `BadRequest`: `addresses` not an array of strings (including `null`); `currency` or `period` missing or not a
  string (including `null`); `importId` or `scriptType` not a string (including `null`).
- 400 `AddressInvalid`: as for `account`.
- 400 `CurrencyInvalid`: `currency` is not exactly `chf`, `eur`, or `usd`.
- 400 `PeriodInvalid`: `period` is not exactly `1d`, `1w`, `1m`, `1y`, or `all`.
- 400 `ImportIdInvalid`, 400 `WalletSelectorInvalid`: as for `account`.
- 404 `DescriptorNotRegistered`: no `addresses` and no registered descriptor of the wallet.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 409 `TooManyAddresses`: as for `account`.
- 429 `BalanceHistoryRateLimited`: the account sent 10 requests in the last minute to this instance.
- 503 `PricesNotSynced`: the price series is not in the database yet.

### `GET transactions/:txid/receipt`

The PDF receipt of one transaction of the wallet, for download from the transaction detail. Behind the wallet feature
`chainReceipts` (section "Features"): while it is off the route answers 403 `WalletFeatureDisabled`. Request:
`GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt?currency=chf|eur|usd&language=de|en|fr|it&importId=<id>`
with the wallet session. `currency` is required; `language` is optional, English without it. `importId` is optional
and chooses the wallet as for `account`: without it the DFX Web Wallet's own wallet, with it that imported seed (section "Imported
seeds") or that wallet of section "Wallets", read from its descriptors or its fixed addresses (a fixed address once the
sync service synced it after the account first asked for it, or at once when an own descriptor of the account derives
it; an address the account asked for that a `private-key` wallet of section "Wallets" holds spends for that wallet and
is not one of the given addresses of the DFX Web Wallet's own wallet here, while an address of a watch-only wallet is, as in `account`);
coins of different wallets are never answered together, so a payment between two wallets
of the account is outgoing for the one and incoming for the other. Nothing else of the request is read: no other query parameter, header,
or body reaches the receipt, and the route needs no key, seed, or password of the wallet and accepts none. `:txid` must be 64 hex digits: a WIF key, an extended key, or a mnemonic in its place
answers 400 before anything is read; any 64-hex value is only ever looked up as a transaction id of the account, never
read as a key.

Response 200: `application/pdf`, `Content-Disposition: attachment; filename="transaction-receipt-<blockchain>-<first 16
digits of the txid>-<language>.pdf"`, `Cache-Control: no-store`. The PDF is rendered in this process from the rows of
the database only, read in one read-only snapshot: the transaction (`btc_transaction`), the wallet's part in it
(`btc_address_transaction` of the wallet's addresses), the tip (`btc_chain_tip`), the stored current prices
(`price_tick`), and the price series (`price_point`). It uses the PDF standard fonts only; nothing is loaded or fetched.
It states:

- the receipt number (`<blockchain>-<first 16 digits of the txid>-<first 8 digits of the wallet reference>`), the
  time of issue, and the status: `Confirmed`, or `Pending (not confirmed yet)` for a transaction in the mempool;
- the wallet reference (the first 16 hex digits of the SHA-256 of the wallet account id, for an imported seed or a
  wallet of section "Wallets" of `<wallet account id>:<importId>`, never an id), the network, the asset as the asset
  registry names it (`Bitcoin:BTC`), the type (incoming, outgoing, or a transfer between own addresses of this wallet, as `direction` of
  `account` with the same `importId`), and the block time: `Not in a block yet` while pending, and
  `Block time not known yet` for a confirmed transaction whose block time is not stored yet;
- the amounts from the wallet's point of view, in BTC with all 8 decimals: for an incoming payment what each wallet
  address received; for an outgoing one each output to another wallet (at most 20 one by one, the rest as one line;
  an output without an address as `OP_RETURN` or its script) and the network fee, but only when the wallet funded
  every input (what its addresses sent is the outputs plus the fee); otherwise, or while the fee is not known, what
  each wallet address sent and received, without recipients and fee, with a note saying so; for a transfer between own
  addresses the amount moved and the fee; then the net change of the wallet. Each line with its fiat value in
  `currency`;
- the valuation: the exchange rate and the time of the price it uses: the stored current price (`price_tick`) nearest to
  the block time when it is at most 2 minutes away, otherwise the stored price nearest to the block time from the finest
  series of `price_point` that has one within the tolerance of that series (10 minutes, two steps, for `1d`, an hour for
  `1w` and `1m`, a day for `1y` and `all`). Without such a price the receipt states no fiat value and says why; it never
  estimates one. A pending transaction, a confirmed one whose block time is not known yet, and a transaction on
  a test network (no market value) get no fiat value either, each with its reason. The rate is
  the stored price rounded half up to six significant digits but at least to cents (the price of BTC to cents), and fiat
  values are the amounts times exactly that rate, rounded half up to cents;
- the chain transaction: its id, block, block hash, and confirmations.

The transaction must be one of the chosen wallet's addresses on that blockchain: an address of one of the wallet's
registered descriptors (of the DFX Web Wallet's own wallet, or with `importId` of that imported seed); with `importId` of a wallet
of section "Wallets", one of its fixed addresses that the sync service synced after the account's first request of it
or that an own descriptor of the account derives (a private-key wallet's address that an own descriptor derives
belongs to that descriptor's wallet);
or, for the DFX Web Wallet's own wallet only, an address the account asked for (`account`, `balance-history`, `prepare`) that no
`private-key` wallet of section "Wallets" holds (an address of a watch-only wallet belongs to that own wallet as well, as
in `account`), whose request has not expired, and that the sync service synced after the account's first request of
it; in every case not an address another account owns (`btc_address_owner`). Any other transaction, also one of
another wallet of the account that none of these rules gives to the chosen wallet, or of another account, answers 404
`TransactionNotFound`, the same as a transaction the database does not hold and as an `importId` of no wallet of the
account.

Each wallet account may ask for 10 receipts per minute (a sliding window in the memory of each running instance), one
budget shared with the business receipts and the CoinTracking export (section "Business receipts"); the next request
answers 429 `ReceiptRateLimited` before anything is checked or read. Every request that passes the
session check uses the budget, also one that is then refused.

The checks run in this order: family (403 `WalletFamilyDisabled`), feature (403 `WalletFeatureDisabled`), session
(401), the per-account budget, blockchain, `txid`, `currency`, `language`, `importId`; then the database.

Errors:

- 400 `TxidInvalid`: `:txid` is not 64 hex digits.
- 400 `CurrencyInvalid`: `currency` missing, given twice, or not exactly `chf`, `eur`, or `usd`.
- 400 `LanguageInvalid`: `language` given twice or not exactly `de`, `en`, `fr`, or `it`.
- 400 `ImportIdInvalid`: `importId` given twice or not a lower-case UUID.
- 403 `WalletFeatureDisabled`: the feature `chainReceipts` is off in this environment.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 404 `TransactionNotFound`: no transaction of the chosen wallet with this id on this blockchain.
- 409 `TransactionDropped`: the transaction left the mempool without a block; there is nothing to give a receipt for.
- 429 `ReceiptRateLimited`: the account asked for 10 receipts in the last minute to this instance.
- 503 `PricesNotSynced`: on `Bitcoin`, for a confirmed transaction with a known block time, no price series of
  `currency` (`price_point`) is in the database yet; stored current prices (`price_tick`) alone do not count (a pending
  transaction needs none).

The document model and the renderer (`src/receipts/`) do not depend on the kind of transaction: a receipt of another
kind (a buy, a sell, a swap, a fiat deposit, a bank payout) builds a `ReceiptDocument` from its own rows and renders it
with `renderReceiptPdf`; see [docs/receipts.md](docs/receipts.md).

### `GET fees`

Response 200: `{ blockchain, source, unit: "sat/vB", rates: { fast, normal, slow }, syncedAt, stale }` (with
`custom` and `nextBlock` of the features below). Rates are
multiples of 0.1 sat/vB taken from the node's estimates that the sync service stores (`btc_fee_estimate`) for the
targets 1, 6, and 144 blocks (the next target above, or the largest present), rounded up to the next 0.1 after
subtracting 0.005 sat/vB (no further rounding: 0.2 and 0.2049 give 0.2, 0.2051 gives 0.3, 1.326 gives 1.4), at least
0.1 (the minimum relay fee rate of Bitcoin Core since 29.1), and with `fast >= normal >= slow`. `source` is `sync`; `syncedAt` is when they were stored, and `stale` is true when that is
more than 2 minutes ago.

When there is no estimate (a signet or regtest often has none), the test networks (`BitcoinMutinynet`, `BitcoinTestnet4`,
`BitcoinRegtest`) use the fallback `{ fast: 3, normal: 2, slow: 1 }` with `source: "fallback"`, in every environment
alike. `Bitcoin` has no fallback in any
environment: it answers 503 `FeeEstimatesUnavailable`.

While the feature `customFeeRate` is on (section "Features"), the answer adds `custom: { min, max }`, the bounds
in sat/vB (multiples of 0.1) of a custom rate (`feeRateSatPerVb` of `POST prepare`), both included, from the same
`rates` (the fallback rates included):

- `min` is 0.1, the default minimum relay fee rate of Bitcoin Core since 29.1 (`-minrelaytxfee` of 100 sat/kvB), which
  the DFX node uses: a payment below it is not relayed.
- `max` is `min(1000, max(10, 5 × fast))`: five times the rate for the next block, so a payment can still outbid a
  rising network, at least 10, so a quiet network (`fast` of 1 or 2) still leaves room, and at most 1000, the bound of
  `feeRateSatPerVb`. A rate above it pays far more than the network asks for the next block, which is a typing error
  rather than a choice (100 instead of 10).

For example `rates: { fast: 12, normal: 6, slow: 2 }` gives `custom: { min: 0.1, max: 60 }`, and `fast: 1` gives
`max: 10`. Prepare checks the same bounds against the stored estimates when it runs; with `stale: true` the bounds may
differ from those prepare finds. While the feature is off there is no `custom`.

While the feature `nextBlockFee` is on as well, `max` is 1000 whatever `fast` is: the bound of `feeRateSatPerVb`
itself. The narrow bound follows `fast`, which lags a rising network (the node's estimate comes from blocks already
mined), so it refused the rate a payment needs exactly when the mempool fills up, and it could lie below `nextBlock`.
The guard against a typing error is the app's warning before the payment is confirmed; prepare still refuses a fee
above the amount (422 `FeeExceedsAmount`).

While the feature `nextBlockFee` is on (section "Features"), the answer adds `nextBlock`, the rate in sat/vB for a
payment that should be in the next block (the fee option "Ultra" of the app; not the multisig accounts of section "DFX
Ultra"). The sync service stores the mempool fee histogram of its Electrum server
with the estimates (`mempool.get_fee_histogram`; `btc_fee_estimate.mempool_histogram`, its top 4,000,000 vB).
electrs 0.12 answers one pair per power-of-two band of whole sat/vB, labelled with the band's highest whole rate.
`nextBlock` is one above the label of the band at which the vsize from the top reaches 10,000 vB, so less than
10,000 vB of the mempool pays as much or more; at least `fast`, at most 1000; `fast` when the mempool is smaller.
Without a stored histogram (a server that refuses the method, or before the first fee run) there is no `nextBlock`.
An answer with the fallback rates (`source: "fallback"`, a test network, in every environment alike) still takes
`nextBlock` from a stored histogram, without checking its age (`stale` is false there).

How the depth was chosen, and what it does not promise (DFXswiss/wallet-api#167): on 5,081 mempool states of
mempool.space between 2026-11-06 and 2026-12-14 (its statistics of one day, one week and one month), the rate this
method gives with electrs' bands, without the floor at `fast`, was at least the lowest effective fee rate of the next
block (coinbase left out) in 5,079 (99.96 %, 95 % interval 99.86 % to 99.995 %), and the 1,931 blocks those states
precede had a miss in 2 (99.90 %, 99.63 % to 99.99 %). Both misses were states with less than 10,000 vB above
1 sat/vB, answered 1 sat/vB, before a block with a lowest rate of 1.00 and 1.01 sat/vB some 20 minutes later. 25,000
vB made 99.88 %, 50,000 vB 99.74 %, and the projected first block alone (1,000,000 vB) 86 %. The point estimate
reaches 99.9 %, the lower end of its interval does not, and the period had no fee spike (the highest lowest rate of a
block was 14.4 sat/vB). The price: `nextBlock` was 16 sat/vB in the median, eight times the median rate of the next
block. No fee rate can promise the next block: the next block can be found before the payment has reached the miners'
templates, 14 of the 5,340 blocks of the period were empty (0.26 %), and a miner may leave a payment out.
`nextBlock` is the rate that makes the fee rate no reason to miss the next block.

Limits of that backtest: electrs puts each transaction into a band by its own fee rate (`fees.base` of its mempool
entry over its vsize), not by the rate of its package, while the backtest used mempool.space's effective (package)
rates. A child that pays for a parent (CPFP) lifts the parent's effective rate but not its band in electrs, so the
stored histogram may show less vsize at the top than the miners see, and `nextBlock` may come out lower than the
backtest suggests; the backtest does not cover that difference. mempool.space's mempool is also not the mempool of
DFX's node, whose policy and view of unconfirmed transactions can differ. The statistics of one day, one week and one
month overlap in time; the scripts of the backtest are not kept, so whether overlapping states were counted once can
no longer be verified, and the figures above may count some states twice.

Errors: 404 `EsploraNotConfigured` (unknown `:blockchain`, or one the environment does not answer); 503
`FeeEstimatesUnavailable`.

### `POST prepare`

Request:

- `addresses`: the wallet addresses whose UTXOs may be spent, 1 to 50; duplicates are merged. Each must belong to the
  wallet account (see below).
- `changeAddress`: a P2WPKH address on the network.
- `importId`, in place of `addresses` and `changeAddress` and only with `bip32Derivation: true`: the id of a bound device
  account (section "Hardware wallets", "A payment of a device account"). This service then spends the coins of all of the
  wallet's addresses and chooses the change address. Feature `hardwareWallets`, as `bip32Derivation` below.
- `destination`: a P2PKH, P2SH, P2WPKH, P2WSH, or P2TR address on the network.
- `amount`: integer sats as a decimal string, or `"max"`.
- Exactly one of `feeRate` (`fast`, `normal`, `slow`) and `feeRateSatPerVb` (sat/vB in steps of 0.1, 0.1 to 1000;
  the fee is `ceil(rate × vsize)` sats, so it never pays less than the rate). While the feature
  `customFeeRate` is on, `feeRateSatPerVb` must also lie within `custom` of `GET fees`, which prepare computes from
  the stored estimates as `feeRate` does (see the errors below).
- `rbf` (default `true`): BIP-125 sequence `0xfffffffd`; `false` uses `0xffffffff`.
- `includeUnconfirmed` (default `false`): also spend unconfirmed UTXOs. Confirmed UTXOs come first in the selection, so
  unconfirmed ones are spent only when the confirmed ones do not pay. When the payment spends one, the fee also pays
  what its unconfirmed ancestors (the stored transactions without a block reached through the inputs) lack for the fee
  rate, so the payment and those ancestors together pay it (child pays for parent): ancestors that miners take without
  the payment (repeatedly the one whose not yet taken ancestor set has the highest rate, while that rate meets the
  target) are left out, the rest pays `ceil(rate × vsize) − fee`, an unknown ancestor fee counts as 0. An unconfirmed
  output whose ancestry reaches a transaction with unconfirmed parents the sync service never stored (Electrum's height
  -1, stored as `btc_transaction.unconfirmed_parents`; NULL counts as unknown) is not spent until it confirms. The answer
  then carries `packageFee` (`fee`, the sats of `fee` added for them; `ancestorCount`; `ancestorVsize`, the vB they
  pay for), and `fee` is `feeRate × vsize + changeAddedToFee + packageFee.fee`. More than 25 transactions or 101 kvB in
  the ancestor set (Bitcoin Core's default policy) answers 422 `TooManyUnconfirmedAncestors`.
- `allowOwnDestination` (default `false`): allow a destination that is one of `addresses` or `changeAddress`, or with
  `importId` any address of the wallet.
- `bip32Derivation` (default `false`): for a hardware wallet, add the BIP-32 derivation of every input and of the change
  output to the PSBT (section "Hardware wallets"). Feature `hardwareWallets`: while it is off, `true` answers 403
  `WalletFeatureDisabled` before every check below and before any database read of the payment; the family check, the
  session check, the JSON type check, and the prepare budget come first (a request without budget answers 429
  `PrepareRateLimited`, and a refused request still uses the budget).

Selection is deterministic largest-first. UTXOs worth no more than the cost of spending them (68 vB times the fee rate)
are left out and counted in `uneconomicalUtxos`; zero-value UTXOs always are. Change is created only when it is at least 294 sats; a smaller
remainder goes to the fee and is reported in `changeAddedToFee`. The change output's position is random. `"max"` spends
every spendable UTXO into one output without change. A transaction has at most 200 inputs. `vsize` is an upper
estimate for the signed transaction.

Response 201: `{ prepareId, expiresAt, blockchain, psbt, txid, destination, amount, fee, feeRate, change,
changeAddress, changeAddedToFee, vsize, rbf, totalInput, uneconomicalUtxos, oversizedUtxos, inputs[], outputs[] }`,
and, only for `feeRateSatPerVb` while the feature `customFeeRate` is on, `feeRateLimits: { min, max }`, the bounds the
rate was checked against, and `fiat` while the feature `fiatValues` is on (below). `fee` is the network fee in sats and
`feeRate` the rate in sat/vB that the payment pays.
`psbt` is an unsigned BIP-174 PSBT in base64, version 2, lock time 0; every input carries `witnessUtxo`,
`nonWitnessUtxo` (the previous transaction without witness data, as the sync service stored it), and, unless
`bip32Derivation` is `true`, no BIP-32 derivation. With `nonWitnessUtxo` the device can check each input amount against the txid instead of trusting it;
with DFXswiss/packages#278, @dfx.swiss/wallet refuses an input without it. The witness is left out because neither the
txid nor the outputs depend on it.

Prepare reads only the database, which the sync service fills (docs/sync-migration-plan.md, 1.5): the unspent outputs
of the addresses (`btc_utxo`), their previous transactions (`btc_transaction`), and, for `feeRate`, the fee estimates
(`btc_fee_estimate`). It adds every address and `changeAddress` to the addresses the sync service watches. Then the
wallet account must be allowed to spend from each of `addresses`:

- An address with an owner (`btc_address_owner`) is its owner's only. The owner is the first account whose `submit` of
  a payment with an input of that address passed the signature check, unless a proof of the key says otherwise (the next
  point): it presented a transaction validly signed by
  the address key (which is not always a proof that it holds the key, see "What remains"). Asking for an address (`account`, `balance-history`, or `prepare`), naming it as `changeAddress`, and a
  prepare (refused or not) make no account its owner. Ownership is durable: it survives the sync service's expiry of
  the address. The owner decides also when a descriptor of another account derives the address, since a descriptor
  proves no control of its keys: such an address is no address of that descriptor for prepare, nor for `account` and
  `balance-history` of the descriptor's account (they leave it out of the descriptor's addresses, and a request of it
  is answered like any address the account asks for first). The owner rows of the earlier rule (the first account
  that asked) are removed once by the migration `ProvenAddressOwner1798480000000`, unless a transaction of that
  account from the address has the status `broadcast` or `confirmed` (these follow the txid, so this shows a
  transaction with that txid and the key's signature reached the network, not that the account holds the key); all API containers of the earlier image must be stopped before it runs (deploy
  condition and what happens otherwise: docs/sync-service.md).
- An address of a bound device account (section "Hardware wallets") is the account's that proved the key, now and for
  every address the wallet derives later: which key derives an address is stored when any wallet or registered
  descriptor of any account derives it first, and stays stored whatever becomes of that wallet, that descriptor, or the
  watch of the address (`account_key_address`), and the key has one account (`account_wallet_binding`). The proof goes ahead of all other rules here, for as long as the binding stands:
  an owner by a submitted payment does not count, and an account that asked for the address or registered a descriptor
  that derives it cannot prepare from it any more. Such an account still sees the address, and what it had prepared from
  it ends (410 `PrepareExpired`), also what it had prepared before the wallet derived the address. A payment is stored
  only after this was checked under the spend lock, whichever route prepares it (`prepare`, a cancellation, a speed-up, a
  child).
- An address without owner that a registered descriptor (`POST descriptor`) derives is the descriptor's account's
  only. The sync service does not derive or link an address that another account owns into a descriptor, so
  registering another wallet's public descriptor does not take over the addresses that wallet has spent from.
- An address with neither may be prepared from by every account that asked for it.

An address the account may not spend from is answered exactly like an address that is not synced yet: 409
`AccountSyncPending` with `Retry-After`, after the same reads, and nothing is reserved. So, for an address that no
descriptor of the caller derives, the first answer of prepare does not tell whether another wallet account owns it;
after one sync pass it does, and for an address of the caller's own descriptor it does at once (see "What remains"
below).

What remains concerns every address that no proof of its key binds. A device account has none of it for the addresses of
its key this service knows, that is every one a wallet or a registered descriptor of any account ever derived; one
behind every gap is not known yet (section "Hardware wallets"). A descriptor
proves nothing, and such an address is claimed only once its key holder has submitted a
payment from it. Until then any account that asked for an unclaimed address may prepare from it and so reserve its
outputs for the life of the prepared payment (10 minutes, again and again; it cannot sign them), a descriptor
registered by another account takes it (its key holder's next prepare is then refused; a payment the key holder
prepared before still claims it on submit; from then on the address is the key holder's for prepare and for the read
routes, although its row stays linked to that descriptor), and once the sync service has
synced it for the caller, prepare goes on to the coin selection (201, or 422 `InsufficientFunds` without outputs)
where an owned address stays refused with 409, so a caller that waits for one sync pass can still tell an owned
address from an unclaimed one. An account that registered a descriptor deriving an address sees its ownership at
once: an unclaimed address of its own descriptor is visible without a pass, while an owned one is left out of
`account` and `balance-history` and refused by prepare with 409 where an unclaimed one goes on to the coin selection.
So anyone who knows a wallet's public descriptor can register it and learn which of its addresses an account has spent
from through this service. A valid signature in a submit also does not always come from the submitting account:
everything in a prepared transaction is fixed by the caller's choices (version 2 and lock time 0, and the caller picks
the addresses, the change address, the amount, a fee rate in 0.1 sat/vB steps, and RBF) except the position of the change
output, which is random (one of two). So another account can reach the txid of a transaction the key holder signed
outside this service (the same seed in another wallet) after a few prepares (about two on average), while that
transaction is publicly visible and its inputs still count as unspent here, and then submit the holder's signed
transaction. It becomes the owner of the input
addresses for good and the key holder's prepare is refused. This needs the exact shape to match; a payment sent through
wallet-api is not affected, since the holder's own submit claims first. A proof of the key before the first spend closes
these, as a device account gives it; the wallets of a passkey, a seed, or a private key have none. The DFX Web Wallet
registers no descriptor yet and sends its receive addresses, which it asks `account` about before it shows or spends
them; its first payment from an address claims it. It answers 409
`AccountSyncPending` while one of `addresses` is not synced yet (new, not synced since the wallet account first
asked for it, being synced again after a reorg, or failed last time), and 503 `ChainSyncStale` while the sync service has no chain tip of the last 60 seconds or its Electrum
index is more than 2 blocks behind its node; both carry `Retry-After: 5`. Outputs that an unconfirmed transaction
spends are not used, and neither are the inputs of an unexpired, unsubmitted prepared payment or of a submitted
transaction that is `queued` or `broadcast`: reading the free outputs and storing the prepared payment happen in one
database transaction under a lock per blockchain, so two live prepared payments never spend the same output (a new
prepare first ends the account's earlier ones it replaces, below). Since every prepare and
submit of the blockchain waits for that lock, the work under it is bounded: prepare reads at most the 1,000 free
outputs of largest value (of the requested confirmation state), selects at most twice over them, and reads only the
previous transactions of the selected inputs. A wallet with more outputs prepares from its 1,000 largest, `"max"`
included, and `uneconomicalUtxos` counts among them. A prepare or submit that does not get the lock within 5 seconds
answers 503 `SpendLockBusy` with `Retry-After: 5` and stores nothing.

A new prepare replaces the account's earlier prepared payments of the same addresses: in its database transaction,
before it reads the free outputs, it releases every unsubmitted, unexpired prepared payment of the wallet account on
this blockchain that spends an output of one of `addresses`, as `POST prepare/:prepareId/cancel` would. It does so
whichever coins it then selects, also when the earlier payment holds other coins of those addresses. A client that
names all addresses of a wallet in every prepare, as the DFX Web Wallet does, therefore has at most one live single-key
prepared payment of that wallet per blockchain, and of two payments it prepares one after the other only the newer
can be submitted. So going back from the review, changing the amount or the fee, or leaving the page never keeps the
coins reserved for the next payment, whether or not the client released the earlier payment, and the selection is
never refused with `InsufficientFunds` for coins only that account's own earlier prepare holds. A replaced payment is
never sent: its submit answers 410 `PrepareExpired`. When the new prepare is refused, its transaction rolls back and
the earlier payments stay as they were. A DFX Ultra prepared payment, a submitted one, the prepared payments of other
accounts and of other blockchains, and those whose inputs are at none of `addresses` (a payment of another wallet of
the account, or of other addresses of the same wallet) are left as they are.

Each previous transaction must be stored, have the requested txid, and for every input spending it, output `vout` must
pay exactly the output's value to the wallet address's script; else 409 `AccountSyncPending` (the sync service is in
the middle of an update). The PSBT carries a copy of a previous transaction, without witness data, for every input
that spends it. These copies may add up to 600,000 bytes, which keeps a signed PSBT of up to 200 inputs within the
`psbt` limit of `submit` (1,000,000 base64 characters). The size of each previous transaction is read with its
output. For a fixed amount, while the selected inputs exceed this, the input with the largest previous transaction is
left out and the selection goes on with the next outputs by value; this walks the outputs once, so it costs one
selection however many outputs it leaves out. When the outputs kept that way cannot pay the amount, one more pass keeps
outputs from the smallest previous transaction up as long as they fit, and the selection runs once more on them.
`"max"` makes only that pass (among equal previous transactions, the larger value first), so it spends as many outputs
as fit. Prepare selects at most twice. `oversizedUtxos` counts the outputs left out (after the second pass for a fixed
amount, those left out before its last input).

So anyone who pays a wallet from large transactions cannot block it: `"max"` spends every UTXO that can be used, and a
fixed amount uses others when they suffice. When the UTXOs that can be used cannot pay the amount, the answer is 422
`PsbtTooLarge`. Nothing is stored in these cases. The stored prepared payment keeps the PSBT without the previous
transactions.

Each wallet account may send 10 prepares per minute (a sliding window, in each running instance, like
`balance-history`); the next one answers 429 `PrepareRateLimited` before any database read. Every request that passes
the session check and the JSON type check uses this budget, also one that then fails. An account that already has 20
unexpired, unsubmitted prepared payments, not counting those this prepare replaces (above), is refused with 429
`PrepareRateLimited` after the request checks, and again under the lock, after the release, when the payment is stored.
The confirmation of a prepared payment (`POST prepare/:prepareId/confirm/begin`, section "Transaction
confirmation") does not use this budget: it has one of its own, 10 per minute.

`inputs[]` are `{ txid, vout, value, address }` in transaction order; the device signs input `i` with the key of
`inputs[i].address`. `outputs[]` are `{ address, value, kind }` in transaction order, `kind` being `destination` or
`change`. The prepared payment can be submitted for 10 minutes, unless it is released earlier
(`POST prepare/:prepareId/cancel`, or a later prepare of its addresses replaces it, above); then its submit answers 410
`PrepareExpired`.

Feature `fiatValues`: while it is on, the answer also carries `fiat`, the values of `amount` and `fee` at the stored
prices, as the DFX Web Wallet shows them on its review and confirmation of the payment:

```json
{
  "fiat": {
    "chf": { "amount": "29.01", "fee": "0.20" },
    "eur": { "amount": "31.12", "fee": "0.22" },
    "usd": { "amount": "36.09", "fee": "0.25" },
    "sourceTime": "2026-12-01T10:00:00.000Z",
    "stale": false,
    "testValue": false
  }
}
```

Each value is computed like `GET /v1/wallet/prices/btc/value` (section "BTC value") from the sats of the prepared
payment. A currency without a stored price is left out, on `Bitcoin` also one with a simulated price
(docs/sync-service.md, "Price simulator"); `sourceTime` and `stale` are those of the oldest of the prices,
as `GET /v1/wallet/prices` names them. `testValue` is `true` on a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`): their coins
have no market value and are valued at the BTC mainnet price, as in `balance-history`; it is `false` on `Bitcoin`.
Without any stored price, or when the prices cannot be read, `fiat` is left out:
a payment never fails because of prices. The prices are read after the payment is stored and the spend lock is
released. While the feature is off, prepare reads no price and its answer has no `fiat`.

Errors:

- 400 `BadRequest`: a required field missing or of the wrong JSON type (`addresses` not an array of strings;
  `changeAddress`, `destination`, or `amount` not a string; `feeRate` not a string; `feeRateSatPerVb` not a number;
  `rbf`, `includeUnconfirmed`, `allowOwnDestination`, or `bip32Derivation` not a boolean). An optional field sent as
  `null` is of the wrong JSON type too. Not `sale` and `swap`: every shape of them, `null` included, is checked by the
  service (`SaleInvalid` and `SwapInvalid` below).
- 403 `WalletFeatureDisabled`: `bip32Derivation: true` while the feature `hardwareWallets` is off, or `swap` (whatever
  it holds) while the feature `dfxSwap` is off; nothing is stored.
- 400 `AddressInvalid`: `addresses` empty, more than 50, or with an entry that is not P2WPKH on the network; a
  `changeAddress` that is not P2WPKH on the network.
- 400 `DestinationInvalid`: `destination` is no address of a supported type (including a wrong length).
- 400 `DestinationWrongNetwork`: `destination` is valid on another Bitcoin network.
- 400 `AmountInvalid`: `amount` is neither `"max"` nor an integer from 1 to 21 million BTC in sats without leading
  zeros (for example `"0"`, `"01"`, `"1.5"`).
- 400 `FeeRateChoiceInvalid`: none or both of `feeRate` and `feeRateSatPerVb`, a `feeRate` other than `fast`,
  `normal`, `slow` (for example `"instant"`), or a `feeRateSatPerVb` that is not a multiple of 0.1 from 0.1 to 1000
  (for example `0`, `0.05`, `0.15`, `1001`).
- 400 `SaleInvalid`: `sale` is present (also `null`, a string, a number or a list) but no object of a `currency` of
  three capital letters, an `amount` above zero with at most 2 decimals as a string, and an optional `payoutAccount`
  that is null or masked as section "Sales" says (no other key). Checked with the other 400 checks, before anything is
  read; nothing is stored.
- 400 `SwapInvalid`: `swap` is present (also `null`) but not as section "Swap", "The swap of a payment", says, names a
  target `GET /v1/wallet/swap/assets` does not offer at that moment or the paid coin itself, has more decimals than the
  target, comes together with a `sale`, or pays on a test network. Checked after `sale`; nothing is stored.
- 400 `AddressesOfSeveralWallets`: `addresses` belong to more than one wallet of the account (the DFX Web Wallet's own wallet and
  an imported seed, or two imported seeds; an address derived from a descriptor of an imported seed of this account
  belongs to that import, a fixed address of a private-key wallet of the account to that wallet, any other to the
  DFX Web Wallet's own wallet, also one another account's descriptor derives). A payment spends one wallet; its outgoing row records
  which.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 409 `AccountSyncPending` (with `Retry-After`): a spending address is not synced yet or the wallet account may not
  spend from it (see above; prepare no longer answers 403 `AddressNotOwned`), a stored previous transaction does
  not match its output, or an address of a device account still lacks its stored public key (section "Hardware
  wallets").
- 409 `PaymentUnresolved` (with `Retry-After`, `prepareId`, and `openCryptoPayId` when it belongs to an OpenCryptoPay
  payment): the account has a `queued` payment on this blockchain (`unresolvedPayment` of `account`); its outcome is not
  known yet. Checked under the spend lock.
- 409 `TooManyAddresses`: as for `account` (prepare asks the sync service to watch its addresses as well).
- 422 `DestinationIsOwnAddress`, `InsufficientFunds`, `AmountBelowDust` (below the destination's dust threshold: 546
  P2PKH, 540 P2SH, 294 P2WPKH, 330 P2WSH and P2TR), `FeeExceedsAmount` (with `packageFee`, the sats of the fee that
  pay for unconfirmed parents of the spent outputs; above 0 its `userMessage` says that the fee also pays for an
  unconfirmed incoming payment and names a lower fee, waiting for the confirmation, or a larger amount),
  `TooManyInputs`, `PsbtTooLarge` (the
  UTXOs that can be used within the bound on previous transactions cannot pay the amount),
  `TooManyUnconfirmedAncestors` (`includeUnconfirmed`: the payment would exceed the mempool's ancestor limits;
  `retryable: true`, a confirmation lifts it).
- 422 `FeeRateOutOfRange` (feature `customFeeRate` on): `feeRateSatPerVb` is a multiple of 0.1 from 0.1 to 1000 but outside
  the bounds of section "`GET fees`" that the stored estimates give now. The answer carries `min` and `max`, the
  bounds in sat/vB, besides `userMessage` and `retryable: false` (the same rate fails again; another rate may pass).
  Checked after the 400 checks of the request and the cap of live prepares, before the chain tip and the addresses;
  nothing is stored. While the feature is off this code is never answered.
- 422 `DerivationUnknown`: with `bip32Derivation: true`, a selected input's address or the change address (when the
  payment has change) is no address the sync service derived from a registered descriptor of the wallet account, or
  they come from more than one descriptor (section "Hardware wallets"). Nothing is stored.
- 429 `PrepareRateLimited`: 20 unexpired, unsubmitted prepared payments per wallet account (not counting those this
  prepare replaces), or 10 prepares in the last minute from the wallet account to this instance.
- 503 `ChainSyncStale` (with `Retry-After`): no chain tip of the sync service in the last 60 seconds, or its index more
  than 2 blocks behind its node.
- 503 `FeeEstimatesStale` (with `Retry-After`): `feeRate` was chosen, or `feeRateSatPerVb` while the feature
  `customFeeRate` is on, and the stored estimates are missing or older than 2 minutes.
- 503 `SpendLockBusy` (with `Retry-After`): the spend lock of the blockchain was not free within 5 seconds.
- 503 `FeeEstimatesUnavailable`: `feeRate` was chosen, or `feeRateSatPerVb` while the feature `customFeeRate` is on,
  and the stored estimates have none; a test network uses the fallback rates of `GET fees`
  in every environment alike.

### `POST submit`

Request: `{ "prepareId": uuid }` and at most one of `transactionHex` (the signed transaction) and `psbt` (the signed
PSBT in base64, finalized or not; this service finalizes it, which needs no key), and, while the feature
`transactionPasskeyConfirmation` is on, `confirmation`, the confirmation of exactly this prepared payment
(`{ challengeId, response }` with a passkey, `{ challengeId, signature }` for an e-mail account; section "Transaction
confirmation"; ignored while the feature is off).

Without either, submit answers the stored outcome of the prepared payment, for a client that lost the answer or the
signed transaction (a reload, a new login): the answers of a repeated submit below, or 409 `PaymentNotSubmitted` when
this service never received its signed transaction, 410 `PrepareExpired` when it expired so, 404 `PrepareNotFound`
when there is no such payment. `PaymentNotSubmitted` is answered under the spend lock and ends the prepared payment
(`expires_at` = now), so it stays true: a signed submit of it that arrives later answers 410 and sends nothing, and its
inputs are free again.

The signed transaction must have the prepared `txid`. P2WPKH signatures sit in the witness, which the txid does not
cover, so the txid is equal exactly when the transaction spends the prepared inputs to the prepared outputs with the
prepared sequence, version, and lock time. Because the txid says nothing about signatures, every input must also be a
complete P2WPKH spend of the prepared input: an empty script signature and a witness of exactly two items, a non-empty
signature of at most 73 bytes and a compressed public key whose P2WPKH script is the script of the prepared input's
`address`. This is checked right after the txid, before the repeat and expiry checks.

The service does not send the transaction itself (docs/architecture-rule.md). In one database transaction it makes the
wallet account the owner of every input address that has no owner yet (the account presented a transaction validly
signed by their keys; that this is not always a proof of holding them is in `POST prepare`, "What remains"), writes the signed transaction to the outbox `btc_outgoing_transaction` (status
`queued`), marks the prepared payment submitted, and notifies the sync service, which sends it with Electrum `blockchain.transaction.broadcast` through DFX's own
electrs to its node. The request does not wait for that: it answers with the status the payment has once it is stored,
so a submit that queues the payment answers 202 `queued`. Its result shows in `outgoing` of `POST account` (the live
account events announce the change), and a repeated submit, or a submit of the `prepareId` alone, answers it:

- 202 `{ txid, prepareId, status: "queued", alreadySubmitted }`: stored, the node has not taken it yet. The sync service
  sends it at once; when it is busy, cannot reach electrs, or the node does not answer, it keeps trying, with growing
  pauses up to 5 minutes, for 24 hours. Nothing has to be sent again.
- 200 `{ txid, prepareId, status: "broadcast", alreadySubmitted }`: the node took the transaction (or already had it);
  `status` is `confirmed` once it is in a block.
- 422 `BroadcastRejected`: the node refused the transaction (for example, its inputs were spent elsewhere, or the fee
  is too low); the reason is in `outgoing`. Prepare a new payment; its inputs are free again.
- 502 `BroadcastFailed`: the transaction could not be sent within 24 hours.

While the feature `opaqueHistoryIds` is on, the answers 200 and 202 also carry `historyId`, the opaque id of the
payment's entry of `GET /v1/wallet/history` (section "History ids"), the same id as `historyId` of its row in
`outgoing` of `POST account`; while it is off the field is absent.

A repeated submit of the same payment queues nothing again: it answers the status of the queued transaction with
`alreadySubmitted: true`, also after the prepared payment expired. The outbox holds one row per prepared payment, and
submit reads only the row of its own payment: a row of another payment with the same txid (of another wallet account,
or a rejected or failed earlier one) neither answers it nor keeps it from being queued. A repeat with the unsigned transaction or an
incomplete witness answers 400 `TransactionNotSigned`, and one with an invalid signature 422 `SignatureInvalid`, never
`alreadySubmitted: true`.

While the account has a `queued` payment of this blockchain other than this one, submit answers 409
`PaymentUnresolved` (with `prepareId` of the queued one) and queues nothing; the check runs under the spend lock.

Unsubmitted prepared payments are deleted once they expired more than 24 hours ago. The delete runs in every prepare
and once an hour in each running instance, so such a payment is gone at the latest about 25 hours after it expired even
without further requests; after that, its `prepareId` answers 404 `PrepareNotFound`. A submitted prepared payment is
kept, so its outcome is answered by its `prepareId` at any time. This holds for the DFX Web Wallet's own wallet, the imported
seeds, and the private-key wallets of section "Wallets": a DFX Ultra prepared payment is not found here (404 `PrepareNotFound`, also when it was sent); its status is in
`outgoing` and `unresolvedPayment` of `POST /v1/wallet/ultra/:blockchain/account`, or in the answer of a repeated
Ultra `submit` with its PSBT (section "DFX Ultra").

Errors:

- 400 `BadRequest`: `prepareId` missing or not a string; `transactionHex` or `psbt` present but not a string
  (including `null`).
- 400 `SubmitPayloadInvalid`: both `transactionHex` and `psbt`.
- 400 `TransactionInvalid`: the hex or PSBT cannot be decoded, is too large (`transactionHex` over 800,000
  characters, `psbt` over 1,000,000 characters, or a transaction over 400,000 bytes), or is no valid transaction.
- 400 `TransactionNotSigned`: an input is no complete P2WPKH spend of the prepared input (no witness, a witness not of
  two items, an empty or longer than 73-byte signature, a public key that is not compressed or not the key of the
  prepared input's address), also on a repeat after a successful submit; or the PSBT cannot be finalized.
- 403 `TransactionConfirmationRequired` (feature `transactionPasskeyConfirmation` on): a signed submit that would queue
  the payment without `confirmation`. Nothing is queued (section "Transaction confirmation").
- 400 `TransactionConfirmationInvalid` (feature `transactionPasskeyConfirmation` on): `confirmation` is not a valid
  passkey confirmation of exactly this payment, account and session (another payment, used, expired, without user
  verification, with PRF results, a revoked passkey, a malformed value), or its passkey was revoked before the payment
  was queued; for an e-mail account, not a valid signature of its key over its own challenge of this payment and
  session. Nothing is queued (section "Transaction confirmation").
- 429 `EmailLoginRateLimited` (with `retryAfter`; feature `transactionPasskeyConfirmation` on, an e-mail account): its
  session holds the limit of wrong signatures of the e-mail login (10 in 15 minutes per account and session, section
  "E-mail login"). In the catalog: "Too many attempts. Please try again in a few minutes.", `retryable: true` (the
  same request succeeds after `retryAfter`). Nothing is queued.
- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 404 `PrepareNotFound`: `prepareId` is not a UUID, unknown, deleted, or another wallet's or another blockchain's id,
  or the id of a DFX Ultra prepared payment (submitted or not; section "DFX Ultra").
- 409 `PaymentNotSubmitted`: without a signed transaction, for a payment whose signed transaction never arrived.
- 409 `PaymentUnresolved` (with `Retry-After` and `prepareId`): another payment of the account is `queued`.
- 409 `PaymentCancelled`: the payment is `replaced`, its cancelling replacement is in a block (feature `bitcoinCancel`,
  "Cancel a payment").
- 409 `PaymentSpedUp` (with `replacedBy`): the payment is `replaced`, a speed-up of it is in a block (feature
  `bitcoinSpeedUp`, "Speed up a transaction"): it reached its destination as `replacedBy`.
- For a cancelling replacement only ("Cancel a payment"), checked again under the spend lock before it is queued:
  403 `WalletFeatureDisabled` (the feature `bitcoinCancel` was switched off after it was prepared), 404
  `PaymentNotFound`, 409 `PaymentConfirmed`, `PaymentNotBroadcast`, `PaymentNotCancellable`, `CancelPending`,
  `PaymentHasDescendants`. Nothing is queued.
- 410 `PrepareExpired`: the prepared payment expired before it was submitted, was cancelled, or a later prepare of its
  addresses replaced it (section `POST prepare`), or an input of it is an unconfirmed output of a payment that a newer
  version of it (a speed-up or cancellation) replaces or is replacing ("Speed up a transaction"). Nothing is queued.
- 413 `PayloadTooLarge`: JSON request body larger than 1 MB.
- 422 `TransactionMismatch`: the transaction's txid differs from the prepared one.
- 422 `SignatureInvalid`: a signature is not a valid BIP-143 signature of the input's public key over the prepared
  payment with `SIGHASH_ALL`, in strict DER with a low `s` (for example signed by another key, over other amounts, or
  with another sighash type), also on a repeat after a successful submit. Nothing is queued and the inputs stay
  reserved only by the prepared payment.
- 422 `BroadcastRejected`, 502 `BroadcastFailed`: see above.
- 429 `SubmitRateLimited`: the account sent 30 submits in the last minute to this instance (with or without a signed
  transaction, repeats and refused ones included). The budget applies after the guards and the type check of the body
  and before any database read, and is kept in the memory of each running instance: a submit may wait for the spend
  lock of its blockchain, which the prepares and submits of every account share. Nothing was queued by the refused
  request; a payment queued earlier is unaffected.
- 503 `SpendLockBusy` (with `Retry-After: 5`): the spend lock of the blockchain was not free within 5 seconds; nothing
  was queued.

### `POST prepare/:prepareId/cancel`

`POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel` (no body) releases a prepared payment the user will
not send (the review was cancelled) and answers 204 without a body. The prepared payment expires at once: its inputs
are free for the next prepare instead of staying reserved for the 10 minutes of its life, it no longer counts towards
the 20 live prepares, and its submit answers 410 `PrepareExpired`. A repeat, or the release of an expired one, answers
204 as well and does not move its expiry. It takes the locks of prepare and submit (the account's, then the
blockchain's), so it never releases a payment while that payment is being queued, and it uses no prepare budget. Like
prepare and submit it reads and writes only the database of this service. The next `POST prepare` from one of its input
addresses releases a single-key prepared payment as well (section `POST prepare`); this route frees it without a new
prepare, and it is the only way to free a DFX Ultra prepared payment before it expires.

Errors:

- 404 `EsploraNotConfigured`: unknown `:blockchain`, or one the environment does not answer (section "Bitcoin networks").
- 404 `PrepareNotFound`: `prepareId` is not a UUID, unknown, deleted, or another wallet's or another blockchain's id.
- 409 `PrepareAlreadySubmitted`: the payment was submitted; a submitted payment is never released.
- 503 `SpendLockBusy` (with `Retry-After: 5`): the locks were not free within 5 seconds; nothing was released.

These codes are in the catalog: the answers add `userMessage` and `retryable`, as on prepare and submit.

### Transaction confirmation

Feature `transactionPasskeyConfirmation` (section "Features"). While it is on, a signed payment is queued only with a
fresh confirmation of exactly that payment: a passkey account confirms it with its passkey, an e-mail account, which
has no passkey, with its wallet password ("E-mail accounts" below). For a passkey account this is the owner's order of
2026-12-15 for the DFX Web Wallet: no transaction goes out without a passkey confirmation, and a passkey without PRF
needs no further factor for it. It covers every route that queues a signed payment: `POST submit` of a payment, of a
cancelling replacement ("Cancel a payment"), of a speed-up and of a child that pays for an incoming
transaction ("Speed up a transaction"; both are prepared by their own routes and queued by `POST submit`, each with a
confirmation of its own), and
`POST /v1/wallet/ultra/:blockchain/submit` ("DFX Ultra").

1. After the user saw the final review, the client asks
   `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` (no body; 200) for any live, unsubmitted
   prepared payment of the account on this blockchain: a payment, a cancelling replacement, a speed-up, a child that
   pays for an incoming transaction or a DFX Ultra payment. The
   answer is WebAuthn request options for the active passkeys of the account (`userVerification: "required"`) with
   `kind: "passkey"`, `challengeId`, `prepareId` and `txid` (an e-mail account gets `kind: "password"`, see "E-mail
   accounts" below). The `challenge` is 32 random bytes followed by
   `SHA-256("dfx-wallet-transaction-confirmation:v1\n" + blockchain + "\n" + prepareId + "\n" + txid)` (lower-case
   `prepareId` and `txid`, base64url as a whole), so the passkey signs client data that commits to the prepared payment
   itself; the txid commits to every input and output (destination, amount, change and fee). The challenge is bound to
   the account and the session of the request, lives as long as `transactionConfirmationSeconds` of `walletLifetimes`
   says (section "Configuration", 5 minutes), and counts like a revocation challenge (per session and
   account) under its own purpose `confirm`. The answer of a passkey account names its end as `expiresAt` (ISO 8601), so
   a client that waits for a hardware wallet asks for a new one in time; the answer of an e-mail account has no
   `expiresAt`, and its challenge lives as long. Errors: 403 `WalletFamilyDisabled`, 403 `WalletFeatureDisabled` while the
   feature is off (before the session check and any database access), 401 without a valid session, 404
   `EsploraNotConfigured`, 404 `PrepareNotFound`, 404 `PasskeyCredentialNotFound` (no active passkey), 409
   `PrepareAlreadySubmitted`, 409 `ConfirmationKeyMissing` (an e-mail account without a stored confirmation key: it
   signs in again with its password, section "E-mail login"), 410 `PrepareExpired` (also when it was released), 429 `PrepareRateLimited` (10 begins
   per account and minute in each running instance, a budget of its own apart from that of `POST prepare`, taken after
   the session check and before any database read, also by a begin that then fails), 429 `ChallengeRateLimited`, 503
   `ChallengeLockBusy` (with `Retry-After`).
2. The device runs the ceremony only for a challenge bound to the transaction it signs: the answer names its
   `prepareId` and the txid the device computed from the PSBT it checked, and the last 32 bytes of the challenge are
   the digest above of exactly these (`WalletApiAuth.transactionConfirmation` of `@dfx.swiss/wallet`); otherwise it
   runs no ceremony and releases the prepared payment. It signs the payment only after the ceremony succeeded, and the
   ceremony is pinned to the passkey that opened the session.
3. The signed submit carries `confirmation: { challengeId, response }`, the assertion as JSON without PRF results.
   Submit checks it after the answers of an already submitted payment and before the spend lock: a `confirm` challenge
   of this account and session that carries the digest of exactly this payment, unused and unexpired, answered with user
   verification by an active passkey of the account, verified with the same WebAuthn verifier as a login. It uses the
   challenge up in the database transaction that queues the payment, right before the payment is queued, and only
   while that passkey is still an active passkey of the account: the statement holds the passkey's row against a
   revocation, so a passkey revoked after the check queues nothing (400 `TransactionConfirmationInvalid`); a payment
   refused there (for example 410 `PrepareExpired` or 409 `PaymentUnresolved`) keeps its confirmation, which then
   expires. Errors, in the catalog: 403 `TransactionConfirmationRequired` (no `confirmation`), 400
   `TransactionConfirmationInvalid` (any other refusal: another payment, account or session, used, expired, without user
   verification, with PRF results, a revoked passkey, a malformed value), and for an e-mail account 429
   `EmailLoginRateLimited` while its session holds the limit of wrong signatures. Nothing is queued after any of them.

A repeat of a payment that is queued already, and a submit without a signed transaction (the outcome), answer as
before without a confirmation: a retry of a signed payment whose outcome the client does not know needs no second
ceremony. While the feature is off, `confirm/begin` answers 403 `WalletFeatureDisabled` and submit ignores
`confirmation`, whatever it holds, exactly as before the feature.

**EVM networks.** A payment of `POST /v1/wallet/evm/:network/submit`, also a speed-up and a cancellation, needs the same
confirmation, begun with `POST /v1/wallet/evm/:network/prepare/:prepareId/confirm/begin`. Its answer has no `txid`, and
the digest is SHA-256 of the text `dfx-wallet-evm-confirmation:v1`, the network id, the lower-case `prepareId` and the
lower-case signing hash with `0x`, one per line without a line feed at the end: the hash of an EVM transaction covers its
signature, which does not exist yet, while the signing hash covers everything that is paid. A payment without a signing
hash, because its estimate is open or refused it, answers 404 `PrepareNotFound`.

What it covers: someone at an open wallet who does not hold the passkey, a stolen or replayed session token used to
send through this service, and a click without intent; a confirmation of one payment never confirms another one, also
not its cancellation. What it does not cover: code running in the wallet's origin while the seed is in memory can sign
and broadcast elsewhere, a compromised device, and a user who confirms a payment they did not read. Nor does it keep a
stolen session from slowing the account down: the budget of `confirm/begin` is per account (10 begins per minute in
each running instance), so one stolen session can use up the begins of every session of that account for that minute
(429 `PrepareRateLimited`); this holds for passkey and e-mail accounts alike, and it moves nothing. A password account
confirms with its passkey alone like a PRF account (no password, no PRF output reaches this service); the ceremony
evaluates no PRF.

**E-mail accounts** (feature `emailPasswordLogin`, owner's decisions of 2026-12-15). An e-mail account has no passkey;
it confirms every payment with its wallet password, in a form that is bound to the one transaction and single use
like the passkey form. The provider, `EmailConfirmations` of the e-mail login (section "E-mail login"), owns
everything specific to that form: the key the device derives from the password and how its public key is stored, the
algorithm, the signed message, its challenge store and the throttle of wrong signatures. This service prescribes none
of it. It owns the rest through one interface, frozen as it is, in `src/bitcoin/transaction-confirmations.ts`; the
provider registers under the one token exported there (Nest matches tokens by identity: a symbol of its own would
never be injected):

```ts
export const PASSWORD_CONFIRMATIONS = Symbol('PASSWORD_CONFIRMATIONS');

export type QueryRunnerLike = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

export type VerifiedPasswordConfirmation = {
  kind: 'password';
  challengeId: string;
  walletAccountId: string;
  sessionKey: string;
};

export interface PasswordConfirmations {
  isPasswordAccount(walletAccountId: string): Promise<boolean>;
  beginConfirmation(input: {
    accountId: string;
    sessionKey: string;
    client: ClientKeys | null;
    digest: Uint8Array;
  }): Promise<{ challengeId: string; challenge: string; keyParameters?: Record<string, unknown> }>;
  verifyConfirmation(input: {
    accountId: string;
    sessionKey: string;
    challengeId: unknown;
    digest: Uint8Array;
    signature: unknown;
    client?: ClientKeys | null;
  }): Promise<VerifiedPasswordConfirmation>;
  useConfirmation(runner: QueryRunnerLike, confirmed: VerifiedPasswordConfirmation): Promise<void>;
}
```

What each method must guarantee (`VerifiedPasswordConfirmation` may carry more of the provider's own fields; it gets
the object back in `useConfirmation`):

1. `isPasswordAccount`: true only for an account with e-mail login, read from the database. This service then checks
   itself that the account has never had a passkey credential, not even a revoked one; every other account is a
   passkey account and needs the passkey assertion above, unchanged, whatever the provider says.
2. `beginConfirmation`: called by `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` after it
   checked the prepared payment (live, unsubmitted, of the account), with `digest`, the 32-byte digest of exactly this
   payment (blockchain, prepareId, txid, as above). The provider issues and stores a challenge that carries this
   digest, bound to the account and the session, short-lived and single use.
3. `verifyConfirmation`: called by submit before the spend lock. It refuses (400 `TransactionConfirmationInvalid`)
   unless an unused, unexpired challenge of this account and session carries exactly `digest` and `signature` is a
   signature over that challenge (and so over the digest) that verifies with a public key the provider stored, never
   with a secret that could act for the password. A wrong signature counts in the failure throttle of the e-mail
   login (429 `EmailLoginRateLimited` while it holds). It uses nothing up. This service refuses an answer for another
   account or session.
4. `useConfirmation`: called by this service under the spend lock right before the payment is queued, with the runner
   of that database transaction. The provider uses the challenge up on that runner, so a payment refused later rolls
   the use back and a parallel submit cannot use it twice (400 `TransactionConfirmationInvalid` when it is gone). This
   service calls it only while the account still has no passkey credential.

The answers of this form, as this service passes them through:

- `confirm/begin` answers `{ kind: 'password', challenge, challengeId, prepareId, txid, keyParameters? }`. This service
  defines `kind`, `prepareId` and `txid`; `challenge` and `challengeId` are the provider's, and `keyParameters` is the
  provider's, passed through unchanged and only when it answers one. A passkey account's answer is
  `{ kind: 'passkey', challenge, challengeId, prepareId, txid, rpId?, timeout?, userVerification?, allowCredentials? }`.
  `kind` is required in both and is the discriminator of their `oneOf` in the API documentation.
- The signed submit carries `confirmation: { challengeId, signature }`. This service only refuses one that is no
  object or carries `response` (the passkey form); it hands `challengeId` and `signature` to `verifyConfirmation`
  unchanged, whatever their form.

A retry of a payment that is queued already is answered before step 3, and a retry whose earlier attempt queued it
meanwhile is answered with that payment, as for a passkey. Refusals: 403 `TransactionConfirmationRequired` without
`confirmation`, 429 `EmailLoginRateLimited` (with `retryAfter`) while the session holds the limit of wrong signatures
of the e-mail login, 400 `TransactionConfirmationInvalid` for every other failure, nothing queued after any of them;
`confirm/begin` answers 409 `ConfirmationKeyMissing` for an e-mail account without a stored key.
What it covers for an e-mail account: the same as for a passkey account (a stolen or replayed session token, a click
without intent, a confirmation of another payment, session or account; a captured confirmation confirms exactly one
payment once), and a copy of the database gives nothing that confirms a payment (only a public key). What it does not
cover: the same as for a passkey account, and the password is the only factor, so whoever learns it (phishing, a
keylogger) can confirm payments where a passkey would also need the device.

The provider is `EmailConfirmations` of the e-mail login (`src/email-login/email-confirmation.ts`, README section
"E-mail login", "Transaction confirmation"): it implements `PasswordConfirmations` with the guarantees above, wrapping
the e-mail login's own key, challenge store and throttle, and imports `PasswordConfirmations`,
`VerifiedPasswordConfirmation` and `QueryRunnerLike` from `src/bitcoin/transaction-confirmations.ts`, defining none of
them itself. `EmailLoginModule` provides `{ provide: PASSWORD_CONFIRMATIONS, useExisting: EmailConfirmations }` and
exports `PASSWORD_CONFIRMATIONS`, and `BitcoinModule` imports that module, so the `@Optional()` injection of
`TransactionConfirmations` finds the provider (`test/send/confirmation-wiring.db-spec.ts`).
`test/send/email-confirmation.http.db-spec.ts` tests it on Postgres over the whole service: an e-mail account's payment
is queued with its device's answer to its challenge (the challenge used up with it) and refused with a wrong key, an
answer to another payment's challenge, a used or expired challenge, another session, and a passkey-shaped answer; after
10 wrong signatures in a session the next answer, also a right one, is 429 `EmailLoginRateLimited`, while a right one
before that still queues; a payment refused in the queue transaction after the challenge was used there keeps the
challenge (the use rolls back with it); begin answers 409 `ConfirmationKeyMissing` without a key; a passkey account is
refused with the e-mail form. The counting of each wrong signature is tested in
`test/email-login/email-confirmation.db-spec.ts` of the e-mail login.

Without a registered provider every account would be checked as a passkey account: an e-mail account would get 404
`PasskeyCredentialNotFound` at begin, and a signed submit 403 `TransactionConfirmationRequired` without `confirmation`
and 400 `TransactionConfirmationInvalid` with any `confirmation`, so it could never queue a payment.

A later route that queues a signed payment itself (not through `POST submit`) calls the same check in two places, as `POST
submit` does: `const checked = await this.sendService.confirmationOrQueued(walletAccountId, sessionKey, { blockchain,
prepareId, txid }, dto.confirmation)` after its answer of an already queued payment, then
`if (checked.queued === true) return <the answer of a repeat>;` (an earlier attempt queued it and used the confirmation
up meanwhile; `=== true`, because `tsconfig.json` has no `strictNullChecks` and a truthiness test does not narrow the
union) and `const confirmed = checked.confirmed;`, and `await spend.useConfirmation(confirmed)` under the spend lock
right before `spend.queue(...)`; its prepared
payment is then confirmable through `confirm/begin` as long as it is a row of `bitcoin_prepared_payment`.

The Spark send (family `spark`, section "Spark sends") takes the same confirmation, bound to the send instead of a
txid: a Spark send has no transaction the device signs as a whole, so its target (`SparkConfirmationTarget`) names
what the user is shown and the device signs: the send id, the request id, the destination, the amount, the fee and the
sats of the leaf swap. It is checked and used up at `POST /v1/wallet/spark/send/:id/confirm`, before the device signs
anything, and the signature route stores only the signature of a package with exactly the confirmed amount and fee.
Every other route that
reaches the Spark SDK through the sync service (session, sign requests, receive) moves no value out of the wallet.

### Cancel a payment

Feature `bitcoinCancel` (section "Features"). `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel` (no body, or the optional body of "Hardware wallets" below; 201) prepares the replacement that cancels an unconfirmed outgoing payment of the account, the way the DFX Bitcoin
wallet (BTC Taro) cancels a transaction with RBF: the replacement spends **every** input of the payment and pays
everything but its fee to an own address of the wallet. Once it is in a block, the payment can never be. This service
decides everything: whether the payment can be cancelled, the inputs, the address, and the fee. The device checks
that the replacement pays only back to the wallet, shows the fee and the refund, signs it, and submits it with its
`prepareId` through `POST submit` like any payment. The user declining is a `POST prepare/:prepareId/cancel`.

- **Replacement rules.** The payments of this service signal BIP 125 (`rbf`, default `true`, sequence `0xfffffffd`),
  and the node (Bitcoin Core 31 on dfxnode) takes a replacement of any unconfirmed transaction (full RBF, the default
  since Bitcoin Core 28). A payment prepared with `rbf: false` is cancelled the same way. The replacement signals BIP 125
  too, so it could be replaced again.
- **Fee.** The highest of: the current `fast` rate for the replacement's size; the payment's fee plus 0.1 sat/vB
  (`INCREMENTAL_RELAY_SAT_PER_VB`, the incremental relay fee of Bitcoin Core since 29.1, which version 31 on dfxnode
  uses) for the replacement's size, rounded up to whole sats; and one sat above the payment's fee rate (from the vsize of its signed
  transaction) for the replacement's size. The size is the upper bound of one P2WPKH output and the payment's P2WPKH
  inputs, so the real fee rate is at least the reported one. 422 `CancelNotAffordable` when the refund would be below
  294 sat.
- **The payment it replaces.** The answer carries `originalTransaction`, the signed transaction of the payment as it
  was submitted (hex). Its txid is `replacesTxid` and the PSBT spends every one of its inputs with the previous
  transaction of each, so the device proves the payment's fee (its inputs minus its outputs) and its size from it
  instead of trusting `originalFee`, and bounds the replacement's fee by what the replacement rules ask of that fee.
- **Address.** The change address of the payment, or the address of its first input when it had no change: both are
  provably the wallet's (the wallet chose the one and signed for the other) for every kind of wallet, also for a
  private-key wallet with one address. No new address is derived for it.
- **Which payments.** A payment of a single-key wallet of the account (not DFX Ultra) in the status `broadcast`, that
  cancels nothing itself, whose outputs no queued or broadcast payment spends, and without a replacement that is
  pending or in a block: one replacement at a time, because a second one would be priced against the payment only and
  the node would refuse it. A new cancellation ends a replacement of the payment that was prepared and not submitted
  (a lost answer, a reload, another device): its submit then answers 410 `PrepareExpired`. So does a later `POST
prepare` of the wallet's addresses, which replaces an unsubmitted replacement like any earlier prepared payment of
  those addresses (`POST prepare`). A replacement the node
  refused (or that could not be sent for 24 hours) can be followed by another one. While another payment of the
  account is `queued`, 409 `PaymentUnresolved`. `POST submit` checks the same again for a replacement, under the spend
  lock, so a replacement is never queued for a payment that confirmed, was replaced, got a descendant, or got another
  replacement meanwhile. Nor is a replacement queued after `bitcoinCancel` was switched off (403
  `WalletFeatureDisabled`); one that is queued already is sent and followed (CONTRIBUTING.md, Feature configuration,
  point 5).
- **Hardware wallets.** With the body `{ "bip32Derivation": true }` (feature `hardwareWallets`, 403
  `WalletFeatureDisabled` while it is off) every input and the refund output carry the BIP-32 derivation of the
  registered descriptor of the account, as on `prepare` (422 `DerivationUnknown` otherwise).
- **State.** The replacement is an outbox row with `replacesTxid`. In the account answer every outgoing row carries
  `replacesTxid`, `cancellable` (this service's decision; always `false` while the feature is off), and `cancellation`,
  the replacement that is queued, broadcast or confirmed (else the newest one) with its `state`: `pending` (being sent or waiting for a block), `cancelled` (in a block),
  `confirmedFirst` (the payment, or a speed-up of it, reached a block first: the replacement is refused, its inputs
  are spent), or `failed` (refused while the payment is still unconfirmed). The sync service sets a payment whose
  replacement is in a block to the status `replaced` (and back to `broadcast` if a reorg takes that block away), and
  while its replacement is in the mempool or in a block it does not send the payment again. A submit of a payment
  `replaced` by its cancellation answers 409 `PaymentCancelled` (one `replaced` by its speed-up: 409 `PaymentSpedUp`,
  "Speed up a transaction"). After a speed-up `cancellable` is `false` while the speed-up is `queued` (409
  `PaymentNotBroadcast`) and `true` again once it is broadcast; the cancellation is then requested with the live
  version's txid (`currentTxid`; "Cancel after a speed-up").

The route uses the prepare budget (429 `PrepareRateLimited`) and the cap of live prepares, and runs under the locks of
prepare and submit. Errors (in the catalog): 400 `AddressesOfSeveralWallets` (a wallet of the account was added
for one of the payment's input addresses after the payment), 404 `EsploraNotConfigured`, 404 `PaymentNotFound` (no payment of the
account with this txid on this blockchain), 409 `PaymentSpedUp` (with `replacedBy`: after a speed-up, the txid of the
live version to cancel instead; "Speed up a transaction", "Cancel after a speed-up"), `PaymentConfirmed`,
`PaymentNotBroadcast` (still `queued`; retryable), `PaymentNotCancellable` (rejected, failed, replaced, or a
cancellation itself), `CancelPending`, `PaymentHasDescendants`,
`PaymentUnresolved`, 422 `CancelNotAffordable`, 503 `ChainSyncStale`, `FeeEstimatesStale`, `FeeEstimatesUnavailable`
(the stored estimates hold none; the fallback rates of a test network apply), `SpendLockBusy` (with
`Retry-After: 5`). `test/sync/regtest/bitcoin-cancel.regtest-spec.ts` proves it against Bitcoin Core and electrs:
the replacement evicts the payment from the mempool and is mined instead of it, and when the payment is mined first,
the replacement is refused and the account shows `confirmedFirst`.

### Speed up a transaction

Feature `bitcoinSpeedUp` (section "Features"). Two routes prepare a transaction that gets an unconfirmed transaction
of the account into a block sooner; both are prepares like `POST prepare`: the device checks and signs the answer and
passes it to `POST submit` with its `prepareId`, the broadcaster of the sync service sends it. Both run under the locks
of prepare and submit, use the prepare budget (429 `PrepareRateLimited`) and the cap of live prepares, and read only
the database. The mechanism is the one of "Cancel a payment": the replacement is a prepared payment and an outbox row
with `replacesTxid` (the payment), here with `replacementKind: speedUp`. While the feature
`transactionPasskeyConfirmation` is on, the submit of a speed-up or of a child needs a confirmation of its own, begun
for its `prepareId` (section "Transaction confirmation"); the confirmation of the payment it speeds up does not count.

`POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up` (replace-by-fee), `:txid` an unconfirmed payment of the
account (its outbox row with `replacesTxid: null`), body `{ feeRateSatPerVb, addresses?, bip32Derivation? }`:

- **What is built.** The replacement of the payment's live version (the payment, or its newest speed-up that is
  queued or broadcast; a version in a block always decides, see "Outcome") spends every input of that version, pays
  the same amount to the same destination,
  and keeps the change address. Recipient and amount never change. The higher fee comes from the change first; when
  the change does not cover it, further confirmed coins of `addresses` (P2WPKH addresses of the wallet that sent the
  payment) are added, largest first. No unconfirmed coin is added: a replacement may not add an unconfirmed input
  (BIP 125 rule 2). A remainder below 294 sat goes to the fee. A payment without change and without a further coin is
  refused (422 `SpeedUpSendsEverything`): the amount is never reduced. When a payment that sent everything (no change)
  gets a further coin, the new change goes to the address of the payment's first input, which is the wallet's.
  Change and coins that cannot pay the fee answer 422 `InsufficientFunds`. The PSBT carries the previous transaction
  of every input, so the added coins are bounded as `POST prepare` bounds a payment (600,000 bytes of previous
  transactions, `MAX_PREVIOUS_TRANSACTIONS_BYTES`, less what the live version's inputs carry): a coin whose previous
  transaction does not fit the rest is skipped, and when the coins that fit do not pay the fee the answer is 422
  `PsbtTooLarge` instead of `InsufficientFunds`.
- **Fee.** `feeRateSatPerVb` within the bounds of a custom fee rate (`custom` of `GET fees`, from the stored estimates,
  whatever `customFeeRate` says; 422 `FeeRateOutOfRange` with `min` and `max`), and at least the rate of the live
  version's package plus 0.1 sat/vB. That rate, `currentFeeRate` of the answer, is the score at which a miner takes
  the live version, rounded up to 0.1. Bitcoin Core (v29.0, `BlockAssembler::addPackageTxs`) takes, of the
  transactions not taken yet, the one with the highest score together with its ancestors not taken yet, and scores the
  rest again; the score (`CompareTxMemPoolEntryByAncestorFee`) is the LOWER of a transaction's own rate and its rate
  with its ancestors not taken yet. Of two transactions whose scores tie, Core takes first the one whose txid sorts
  first, its 32 bytes compared in their internal order (the reverse of the hex a txid is shown in); the service orders
  ties among the ancestors the same way, from their txids, so no answer depends on the order in which it read the
  ancestors. Over the live version and its unconfirmed ancestors, ancestors that score higher
  are taken first (with their own ancestors), and the live version is taken at its score then. So it is never above
  its own rate; without such ancestors, and with ancestors that pay at least its own rate, it is its own rate (its fee
  over the vsize of its signed transaction, rounded up to 0.1), and ancestors it pays for make it lower. On a tie of
  the live version itself with a set of ancestors it is counted as taken first, which gives the higher rate. The
  replacement has the same ancestors, so the fee is the higher of two. EXACT in this model: the least fee at which
  Bitcoin Core's block assembly with the chosen rate as its minimum takes the replacement at a score of that rate or
  more (Core itself stops at the first package whose fee with its ancestors left is below that rate, not at a score
  below it: the score is the model's criterion, stricter than Core's stop), a tie of the replacement itself with a set of ancestors counted against
  it (Core breaks it by the replacement's txid, which depends on the inputs, fee and outputs the planner is choosing
  and is known only once the unsigned transaction is built): `packageFee` is that fee less the rate for
  the replacement's size (never below 0), `ancestorVsize` the vsize of the ancestors a miner takes together with it at
  that fee while `packageFee.fee` is above 0, and 0 when it is 0 (the rate for the replacement's own size already
  makes a miner take it, also where it takes ancestors with it then); `ancestorCount` is the number of all its
  unconfirmed ancestors. The device checks only bounds on them (at most 24 ancestors and 101,000 vB, nothing without
  an ancestor, `fee` at most the rate times `ancestorVsize`, rounded up). The ancestors are taken in an order
  the replacement does not change, so the replacement is taken after the first j sets that score at least the rate
  (j from 0), when its score with the ancestors left is at least the rate and above the next set's; each such score
  only rises with the fee, so the least fee is the least of one bound per take-point, and it never
  falls as the rate rises. A FLOOR: the live version's fee plus 0.1 sat/vB for the replacement's size (BIP 125 rules
  3 and 4; 0.1 sat/vB is `INCREMENTAL_RELAY_SAT_PER_VB`, the constant the cancellation uses, the default incremental
  relay fee of Bitcoin Core since 29.1, where v29.0's default is 1 sat/vB), when it is higher; and a remainder below the dust limit goes to the fee. The ancestors are paid for once,
  and the replacement scores at least the rate (`packageFeeRate`). `POST prepare` keeps its own model of what unconfirmed ancestors lack. A replacement larger than the live version (a further
  coin) must also pay a higher rate of its own than the live version, or a node refuses it. Own rates are compared
  in whole sat/kvB, each cut off, as Bitcoin Core v29.0 compares them (`CFeeRate`, `PaysMoreThanConflicts`); a rate
  that is higher cut off is also higher as an exact fraction (a replacement that is higher only as an exact fraction
  is refused here). What this route and the incoming one take from Bitcoin Core
  v29.0 is its block assembly by ancestor score and its comparison of own rates in whole sat/kvB; the increment of
  rule 4 and of the floor of `currentFeeRate` is 0.1 sat/vB, the default since 29.1 (above). Other versions of Bitcoin
  Core order and judge by other rules, and whether they accept and take the same replacements at the same rates is not
  claimed here. Unconfirmed ancestors beyond the limits
  of `POST prepare` (more than 24, or 101,000 vB with the replacement) answer 422 `TooManyUnconfirmedAncestors` first,
  before `AncestryUnknown` and before any rate is computed from them, checked with the smallest replacement (the live
  version's inputs, the destination and a change output), so at every rate; a plan with further coins checks its own
  size. A rate below `currentFeeRate` plus 0.1,
  or one whose replacement pays no higher own rate, answers 422 `FeeRateTooLow` with `min`: the lowest 0.1 step from
  the requested rate (and from `currentFeeRate` plus 0.1) up to `max` of `feeRateLimits` that neither of these two
  guards refuses. A prepare at `min` answers the speed-up, or one of the refusals of the plan at that rate: 422
  `InsufficientFunds`, `SpeedUpSendsEverything`, `PsbtTooLarge`, `TooManyUnconfirmedAncestors`, so a client that shows
  such a refusal names `min` as its rate, not the rate it requested first. Every step between the requested rate and
  `min` answers the same `min`. The accepted rates need not be one range: a lower rate with fewer coins, or one whose
  remainder below the dust limit goes to the fee, may be accepted where a higher one is refused. So when the guards
  refuse the requested rate and every rate above it up to `max` of `feeRateLimits` (a payment whose own rate is far
  above its package rate and whose speed-up needs further coins above some rate), but accept a lower step from
  `currentFeeRate` plus 0.1 up, the answer is 422 `FeeRateOutOfRange` with `min` and `max` the lowest and the highest
  such step below the requested rate: the rates this speed-up can take now lie within them (a step between them that
  the guards refuse answers `FeeRateTooLow` with its `min`, which is at most that `max`), and a prepare at either
  answers the speed-up or one of the refusals of the plan at that rate. Only when the guards refuse every step from
  `currentFeeRate` plus 0.1 up to `max` of `feeRateLimits` the answer is 409 `SpeedUpNotPossible`: no rate a prepare
  accepts speeds it up. The searches plan only the steps at which the plan may change (where the coins worth more than
  their own fee, the number of coins or the change of the plan change, or the own rate first holds; the least fee,
  which includes what the ancestors need, never falls as the rate rises, so the ancestors add no such step; every
  step between is refused the same way), so
  their cost is bounded by the coins alone: the searches make at most `3 × (coins + 1)²` plans upward from the
  requested rate, at most `(coins + 1)²` downward below it and at most `3 × (coins + 1)²` upward from `currentFeeRate`
  plus 0.1, so a prepare makes at most `7 × (coins + 1)² + 1` plans with the one at the requested rate. While an unconfirmed ancestor of its inputs has no stored fee, or its chain may go beyond what
  is stored, the package cannot be priced: 422 `AncestryUnknown` (retryable).
- **Which payments.** A payment of a single-key wallet of the account in the status `broadcast` that signals BIP 125
  (409 `PaymentNotReplaceable` for one prepared with `rbf: false`), none of whose versions is queued (409
  `PaymentNotBroadcast`, retryable) or in a block (409 `PaymentAlreadyConfirmed`), without a cancellation that is
  pending (409 `CancelPending`) or in a block (409 `PaymentCancelled`), and whose live version's outputs no other
  payment spends (409 `PaymentSpentOnward`): no queued or broadcast payment of the outbox, and no mempool transaction
  the sync service stored as spending any stored output of the live version (`spent_by_txid` of `btc_utxo`: its
  change, or its destination when that is an address the sync service watches, for example of another account or of
  another app of the same seed), which the speed-up would evict. A payment of the account that is prepared and not submitted yet and
  spends an output of any version of the payment (its change, prepared with `includeUnconfirmed`) counts as such a
  payment: the speed-up would take its input away, so it is refused until that payment is submitted, released or
  expired; `POST submit` of the speed-up checks it again. A replacement itself, or a rejected or failed payment,
  answers 409 `SpeedUpNotPossible`.
- **Payments on the outputs of a replaced version.** A transaction is out of date once a newer version of its payment
  (a speed-up or cancellation, or a newer speed-up) is queued, broadcast or confirmed, once any other version of its
  payment is confirmed (also an older one), or once it is `replaced`; its outputs vanish with it. `POST prepare` does not offer an unconfirmed output of such a transaction, and `POST submit`
  never queues a payment that spends one (410 `PrepareExpired`, nothing was sent: start a new payment). The outputs of
  the live version and every output in a block stay spendable. This holds whether `bitcoinSpeedUp` and `bitcoinCancel`
  are on or off.
- **One step at a time.** A new speed-up or cancellation ends every replacement of the payment that was prepared and
  not submitted (its submit answers 410 `PrepareExpired`). What the ended one held is free for the new one at once:
  a coin it added can be added again, and it no longer counts toward the cap of live prepares, so the speed-up can be
  prepared again at another rate. A queued payment of the account refuses the next one
  (409 `PaymentUnresolved`); `POST submit` checks the same again under the locks, with the payment's prepared row
  locked. After a speed-up the payment can be cancelled and sped up again; after a cancellation a speed-up is refused.
- **Cancel after a speed-up.** `POST outgoing/:txid/cancel` is called with the txid of the live version (`currentTxid`
  of the outgoing row; the payment's own txid while it has no speed-up). While `bitcoinSpeedUp` is off the rows carry
  no `currentTxid`: a request with the payment's own txid then answers 409 `PaymentSpedUp`, and its `replacedBy` is
  the txid to cancel. The cancellation spends every input of that
  version and is priced against its fee; its answer names that version: `replacesTxid` is the requested txid (the
  live version), `originalTransaction` the signed live version as it was submitted (with witnesses; its txid is
  `replacesTxid`) and `originalFee` its fee, so the device proves what it replaces, and its fee (inputs minus outputs),
  from that version as "Cancel a payment" describes. The cancellation is
  recorded against the payment as before (the prepared row and the outbox row have `replacesTxid` = the payment; the
  payment's outgoing row shows the `cancellation`; history, receipts and views count one payment). A request with the
  txid of an out-of-date version (the payment while a speed-up is live, or an older speed-up) answers 409
  `PaymentSpedUp` with `replacedBy`, the txid of the live version, never an answer for another txid; `cancellable` of
  the payment's row is `true` while the live version is broadcast (`false`, 409 `PaymentNotBroadcast`, while a
  speed-up is still `queued`). Whatever the switch says: a speed-up queued while it was on is cancelled the same way.
- **Outcome.** A version of the payment in a block decides, whichever version is newer: a miner may take the payment
  itself or an older speed-up while a newer speed-up is out. The sync service sets every older version of a payment to
  `replaced` once a newer version is in a block, ends every newer version than the one in a block `rejected` at once
  (`last_error` `superseded: an older version of the payment is in a block`; it can never be in a block, and the
  node would refuse it), and sends no version again while a newer one is in the mempool or a block. A speed-up the node
  refuses ends `rejected` as well; the version before it stays out and followed. Until the sync service has ended a
  newer version, wallet-api reads the same: the live version (`currentTxid` of the outgoing row, and what the route
  replaces) is the version in a block, the route and the row answer `PaymentAlreadyConfirmed` (also while the payment
  is `replaced` by its older speed-up), and the outputs of every other version are out of date (`POST prepare` does
  not offer them, `POST submit` does not queue a payment on them). History, balance, portfolio, receipts and the
  CoinTracking export read the chain tables, so the payment counts once, with the fee of the version in the block. A
  submit of a payment that was replaced by its speed-up answers 409 `PaymentSpedUp` with `replacedBy`. A new speed-up
  or cancellation submitted once a version is in a block is refused (409 `PaymentAlreadyConfirmed`, `PaymentConfirmed`);
  the submit of one that was queued and lost against an older version in a block answers 422 `BroadcastRejected`, as
  when the node refuses it.

`POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up` (child pays for parent), `:txid` an unconfirmed
transaction that pays the wallet, body `{ addresses, feeRateSatPerVb, bip32Derivation? }`. A transfer between own
addresses (history `direction: self`) that was not sent through this service (for example by another app of the same
seed) counts as such a transaction, as long as its output is an unspent unconfirmed output of this wallet; one this
service sent is sped up on the outgoing route (409 `ParentIsOutgoingPayment` here). The child spends every
unspent output of the parent at `addresses` (checked like the addresses of `POST prepare`) that no payment spends or
reserves, to the address of the first of them. The PSBT carries the parent once per input, so the child spends at most
as many of them as copies of the parent fit 600,000 bytes (`MAX_PREVIOUS_TRANSACTIONS_BYTES`, the bound of
`POST prepare`) and at most 200, the largest first; a parent larger than the bound answers 422 `PsbtTooLarge`. Its fee is EXACT in the model of the
outgoing route (Bitcoin Core v29.0, ties among the ancestors ordered by their txids as Core orders them): the least
fee at which Bitcoin Core's block assembly with the chosen rate as its minimum takes the child, with the parent, at
that rate or more, a tie of the child itself with a set of ancestors counted against it; `packageFee` is that fee less the rate for the
child's own size. The one exception: when the child alone at the rate for its own size is already taken at the rate
(the ancestors a miner takes with it pay at least the rate together although the parent's package rate is below
it), it still carries 1 sat in `packageFee`, because a child that pays nothing for its parent is refused by the device;
its `ancestorVsize` then names the ancestors a miner takes with it at the fee it pays, that 1 sat included (with it a
miner may take the child at an earlier point, with more ancestors). `ancestorCount` counts all its unconfirmed
ancestors.
A new child of the same parent ends the account's child that was prepared before and not submitted (its submit
answers 410 `PrepareExpired`), so a child can be prepared again at another rate; for the history such a child reserves
nothing of its parent. 404 `ParentNotFound` when no stored transaction with this txid pays one of `addresses` (or is a
payment of the account): a transaction of another account answers exactly as an unknown txid, whatever its state;
409 `ParentConfirmed`, `ParentReplaced` (it left the mempool, or it is an out-of-date version of a payment that its
sender in this service sped up or cancelled: its outputs leave with it, `POST prepare` does not offer them and `POST
submit` would not queue a child of them), `ParentIsOutgoingPayment` (a payment
of the account: use the outgoing route), `OutputNotSpendable` (no output at `addresses`), `OutputAlreadySpent`; 422
`OutputBelowCost` (less than 294 sat would remain), `TooManyUnconfirmedAncestors` (the limits of `POST prepare`,
checked before `AncestryUnknown` and before any rate is computed from the ancestors, as on the outgoing route),
`AncestryUnknown` (the fee of the transaction or of an unconfirmed ancestor is not stored yet, or an ancestor's chain
may go beyond what is stored: the child cannot know what it pays for; retryable), `ParentFeeSufficient` (the requested
rate is not above the transaction's current fee rate as the answer shows it, `currentFeeRate`, its package rate rounded
up to 0.1; the transaction itself may pay up to 0.1 less: a child needs at least `currentFeeRate` plus 0.1, as a
replacement does, so the answer never shows a new rate equal to the current one).

Both answer 201 with `prepareId`, `expiresAt`, `blockchain`, `kind` (`speedUp` or `childPaysForParent`), `psbt`,
`txid`, `destination`, `amount`, `currentFee` and `currentFeeRate` (what is paid now), `fee` and `feeRate` (the new
transaction), `additionalFee`, `remaining` (what stays in the wallet),
`vsize`, `totalInput`, `inputs`, `outputs`, `feeRateLimits`, `originalTransactionHex` (the signed transaction that is
replaced, or the parent, so the device can check recipient, amount and the current fee itself), `packageFee` when
ancestors are paid for (always for a child), and `fiat` as on `POST prepare` (only while `fiatValues` is on). The
outgoing route adds `replacesTxid`, `currentTxid`, `versionTransactionsHex`, `change`, `changeAddress`,
`changeAddedToFee`, `addedInputs` and `packageFeeRate`; the incoming route adds `parentTxid`. Outgoing, `feeRate` is
the replacement's own rate (its fee, which also pays for unconfirmed ancestors, over its vsize; the device checks it
against the PSBT), and `packageFeeRate` the rate at which a miner takes the replacement with its unconfirmed
ancestors, defined as `currentFeeRate` is for the live version (without such ancestors its own rate):
`currentFeeRate` and `packageFeeRate` are the pair to show as the current and the new rate. Incoming,
`currentFeeRate` is the parent's package rate (the score at which a miner takes it with its unconfirmed ancestors now,
defined as for the live version of a payment, not the sum of their fees over the sum of their sizes) and `feeRate` the
child's, with the parent and those ancestors, at least the chosen rate and above `currentFeeRate`: the pair to show;
the incoming answer has no `packageFeeRate`. Ties among the ancestors are ordered by their txids, as Core orders
them. A tie of the transaction itself with a set of ancestors (Core breaks it by txid) counts
FOR the live version or the parent in `currentFeeRate`, the higher of the two scores it may get, so a rate
above it outscores the version whichever way that tie goes; it counts AGAINST the new transaction in the new rate to
show, the lower score, as it does in the fee (its txid is not available to the fee planner, which chooses the inputs,
fee and outputs it depends on; it is known once the unsigned transaction is built). Rounding to 0.1 sat/vB:
`currentFeeRate` is rounded UP (it may be up to 0.1 above what is paid now, and a speed-up needs at least that figure
plus 0.1), the new rate to show (`packageFeeRate`, and the incoming `feeRate`) is rounded DOWN, so in the
model it is always a rate the new transaction reaches, whichever way its own tie is broken, and still at least the
chosen rate; the outgoing `feeRate` is rounded UP, as the device checks it against the PSBT (it may be
up to 0.1 above the replacement's own rate, and it is not the rate to show). `currentFee` stays the sum of the
fees of the parent and its unconfirmed ancestors. `versionTransactionsHex` (array of hex
strings) holds the signed transactions of every version of the payment, in order, from the payment itself (txid
`replacesTxid`) to the version that is replaced (txid `currentTxid`), both included, so the device can prove that the
version it replaces belongs to the payment the customer named: one element for a first speed-up, and the last element
always equals `originalTransactionHex`. The versions are the payment and its speed-ups of this account that are queued,
broadcast, confirmed or `replaced` (never one the node refused or that failed, never a cancellation), read from the
outbox of this service. At most 25 (`MAX_PAYMENT_VERSIONS`); a payment with more versions, or whose versions cannot be
read as such a chain (a stored transaction whose txid is not its own, a last version that is not `currentTxid`),
answers 409 `SpeedUpNotPossible` instead of a gap. Each version has at most 200 inputs (a speed-up adds coins only up
to that), so a signed version has at most about 30,000 bytes and the array at most about 1.5 MB of hex: an answer,
bounded by these limits, not a request body. Common errors of both: 400 `FeeRateChoiceInvalid`, `AddressInvalid`,
`AddressesOfSeveralWallets`; 403 `WalletFeatureDisabled` (`bip32Derivation` while `hardwareWallets` is off); 409
`AccountSyncPending`, `TooManyAddresses`, `PaymentUnresolved`; 422 `DerivationUnknown`; 503
`ChainSyncStale`, `FeeEstimatesStale`, `FeeEstimatesUnavailable`, `SpendLockBusy` (with `Retry-After: 5`).

While the feature is on, every outgoing row of `POST account` adds `speedUp: { possible, reason? }` (`reason` the code
the route would answer), `replacementKind` (`cancel`, `speedUp` or null), `currentTxid` (the live version: its
speed-up or the payment itself in a block (after a cancellation in a block: the payment's own txid); else the newest
queued or broadcast speed-up; else the payment; on a replacement row its own txid; the txid a cancellation names) and
`parentTxid` (the parent a child pays for, else null), and every history row adds `speedUp` and `replacementKind`.
`possible` covers what is known without a fee rate; the route may still refuse for the rate or the funds. Both read
what the route reads: a payment with more than 25 versions (`MAX_PAYMENT_VERSIONS`, counted as for
`versionTransactionsHex`) makes the outgoing row `SpeedUpNotPossible`, a prepared payment on an output of the payment
or a stored mempool spend of an output of its live version makes it `PaymentSpentOnward`; the outgoing row does not
read the unconfirmed ancestors of the inputs (the route answers `AncestryUnknown`). An unconfirmed incoming or `self`
row says, in the order of the route, `ParentReplaced` when it is an out-of-date version of a payment, then
`OutputAlreadySpent` when its unconfirmed outputs are all spent or reserved by a live prepared payment, then
`TooManyUnconfirmedAncestors` when it and its unconfirmed ancestors exceed the ancestor limits even with the smallest
child (one input, one output, 110 vB; the route answers that at every rate; a child of more inputs is larger, and the
route checks its size), then `AncestryUnknown` while its fee or that of an unconfirmed ancestor is not stored, an
ancestor's chain may go beyond what is stored, or the answer could not read all its unconfirmed ancestors within the
bounds below. `POST account` reads the ancestors of all these rows in one walk of at most 26 statements, within bounds
that all rows of one answer share, each counted over the whole answer: at most 250 unconfirmed transactions read
(`MAX_WALK_UNCONFIRMED`) and 125 kB of them (`MAX_WALK_HEX_CHARS`, 250,000 hex characters), confirmed and unknown
inputs not counted, and at most 1,500 transactions looked up (`MAX_WALK_LOOKUPS`), confirmed ones included. Each level
of the walk serves the rows one after another in txid order of the rows. A row takes its lookups (the transactions it
asks for that were not looked up before) when all of them fit what is left of that bound; a row that needs more does
not finish, and a later row that needs fewer still may. The level then reads the unconfirmed transactions the rows
asked for, in that order, up to the first one that does not fit what is left of the two other bounds: that
transaction and every later one of the level are not read, also one that would fit, and none of them is read at a
later level; a row whose walk needs one of them does not finish. Every level serves every row still walking, so
beyond the bounds every row of the answer may be unfinished (100 rows of 24 unconfirmed transactions each: none
finishes). The bounds are reached
only when the unconfirmed incoming rows of one answer have more than 250 unconfirmed ancestors (the rows themselves
included) or 125 kB of them together, or when the walk would look up more than 1,500 transactions (the rows and the
inputs of every unconfirmed transaction it reads: 100 rows of up to 14 confirmed or unknown inputs each fit). A row
whose walk does not finish within them says `AncestryUnknown` (retryable: the answer ran out of its bounds; the route
decides) when no earlier refusal applies (`ParentReplaced` and `OutputAlreadySpent` come first, in the order above),
and `TooManyUnconfirmedAncestors` when what it found already exceeds the ancestor limits; the route reads one
transaction's ancestors alone and may prepare its child. Figures: `test/send/bitcoin-speed-up-volume.db-spec.ts`.
A history row of a transaction the account sent answers what its outgoing row answers, confirmed or not (a confirmed
replacement: `SpeedUpNotPossible`); a confirmed incoming or `self` row without an outgoing row says `ParentConfirmed`.
One exception: a confirmed outgoing history row without an outgoing row says `PaymentAlreadyConfirmed`, where the
route answers 404 `PaymentNotFound`, because the answer cannot tell a payment older than the recent outgoing rows from
one not sent through this service.
`test/sync/regtest/bitcoin-speed-up.regtest-spec.ts` proves both routes against Bitcoin Core and electrs.

## DFX Ultra

A watch-only 2-of-3 multisig account: two hardware devices of the customer and the DFX co-signer
([docs/ultra-multisig.md](docs/ultra-multisig.md)). Only public keys reach this service; it never signs. The routes
`POST /v1/wallet/ultra/:blockchain/...` need a wallet session, the `bitcoin` family and the feature `ultra` switched on
(`walletFeatures.ultra` in `src/config/environments/<env>.ts`, which alone says where it is on). While the
family is off they answer 403 `WalletFamilyDisabled`, while the feature is off 403 `WalletFeatureDisabled`, both before
the session check and the body. Each one answers from the database only.

- `descriptor` `{ descriptor }`: registers `wsh(sortedmulti(2,K1,K2,K3))`, with each key
  `[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*` and an optional `#checksum`; up to 5 per account and blockchain.
  Answer 201 `{ id, descriptor, firstAddress }`. The same key set again, in any order or spelling, answers the stored
  registration. 400 `DescriptorInvalid`, 409 `DescriptorRegisteredElsewhere`, 409 `TooManyDescriptors`.
- `account` `{ id?, historyLimit? }`: answers `{ wallets: [...] }`, each Ultra account of the wallet account (or the one
  of `id`). Each entry has `id`, `descriptor`, `scannedAt`, and the account view of `POST account` of the Bitcoin routes:
  addresses (receive, then change), balance, UTXOs, history, `syncedAt`, `complete`. It also has `outgoing`, the
  account's transactions from the outbox. Next to `wallets`, `unresolvedPayment` is that of `POST account` of the
  Bitcoin routes: the wallet account's oldest `queued` payment of this blockchain (of any of its wallets), or null.
  While the feature `opaqueHistoryIds` is on, every row of `history` and `outgoing` of every wallet and the
  `unresolvedPayment` carry `historyId` as on `POST account` of the Bitcoin routes (section "History ids").
  404 `DescriptorNotRegistered`.
- `prepare` `{ id, destination, amount | sendAll: true, feeRate? }`: `amount` is integer sats as a string; `feeRate` is
  `fast`, `normal` (the default), `slow`, or sat/vB in steps of 0.1 from 0.1 to 1000. It spends confirmed outputs only. Answer 201 with these
  fields:

  - `preparedId`, `txid`, `expiresAt`;
  - `psbt`: every input with `witnessUtxo`, `nonWitnessUtxo`, `witnessScript`, and the BIP-32 derivations of all three
    keys, and the change output (change chain 1) with its witness script and derivations;
  - `fee`, `feeRate`, `vsize`;
  - `change`, `changeAddress`;
  - `amount`, `destination`;
  - `inputs`, `outputs`.

  409 `AccountSyncPending` (with `Retry-After`) until the sync service scanned the account and synced its addresses.
  409 `PaymentUnresolved` (with `Retry-After` and `prepareId`) while a payment of the wallet account (of any of its
  wallets, an Ultra account too) is `queued` on this blockchain, as on the Bitcoin routes. The other answers are those
  of `POST prepare` of the Bitcoin routes.

- `combine` `{ preparedId, psbts }`: 1 to 3 partially signed PSBTs of that prepared payment. Answer 200
  `{ psbt, signatures, complete }`: `signatures` counts the valid signatures per input, and `complete` is true when every
  input has two. 404 `PrepareNotFound`, 400 `PsbtCountInvalid`, 400 `TransactionInvalid`, 422 `TransactionMismatch` (a
  PSBT of another transaction), 422 `SignatureInvalid` (a key outside the witness script, or a signature that does not
  verify), 410 `PrepareExpired` (expired or cancelled before it was submitted). An input offers at most 3 distinct
  signatures; a finalized input is taken only as `[empty, 1 or 2 signatures, the stored witness script]`; anything
  else answers 400 `TransactionInvalid`. The whole body must fit the 1 MB body limit (413 `PayloadTooLarge` otherwise).
  A device PSBT carries the previous transactions of `prepare` and can come close to that limit alone, so a client
  combines the devices one at a time: it sends the first device's PSBT, then the `psbt` of that answer, which carries
  no previous transactions, together with the second device's PSBT.
- `submit` `{ preparedId, psbt }`, and `confirmation: { challengeId, response }` while the feature
  `transactionPasskeyConfirmation` is on (section "Transaction confirmation": `confirm/begin` with the `preparedId`):
  finalizes a PSBT with two valid signatures on every input (400 `TransactionNotSigned` otherwise) and queues the
  transaction for the broadcaster of the sync service. It answers like `POST submit` of the Bitcoin routes (with
  `historyId` while `opaqueHistoryIds` is on), also 409 `PaymentUnresolved` while another payment of the wallet
  account is `queued`, and 403 `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid` and 429
  `EmailLoginRateLimited` as there.
- `combine` and `submit` share a budget of 20 requests per wallet account and minute in each instance (429
  `SignatureRateLimited`), taken before the PSBTs are decoded.
- An Ultra prepared payment is released like a single-key one with
  `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel` (same rules: 204, 409 `PrepareAlreadySubmitted` once
  submitted); afterwards `combine` and `submit` answer 410 `PrepareExpired`. `POST /v1/wallet/bitcoin/:blockchain/submit`
  does not find an Ultra prepared payment (404 `PrepareNotFound`, by its id alone or with a signed transaction) and
  changes nothing: only the Ultra `submit` sends it.
- The Ultra accounts are wallets of the wallet account in the portfolio (section "Portfolio"): their addresses count in
  the BTC holding of their blockchain like those of every other descriptor, also while the feature `ultra` is off.
- The Ultra accounts are wallets of the wallet account in the DFX history as well (section "DFX history"): the history
  matches the chain transactions of the same address set as the portfolio, so a payment of an Ultra account is an entry
  of the account's history like one of every other descriptor, also while the feature `ultra` is off.

## Hardware wallets

A Ledger, Trezor, or BitBox02 holds the seed and signs on the device; the private keys never leave it and never reach
this service. The device exports its public account key once, the app registers it, and every payment goes through the
same `prepare` and `submit` as the DFX Web Wallet's own wallet, with `bip32Derivation: true` (feature `hardwareWallets`,
section "Features"). An account key is registered in one of two ways: as an `xpub` wallet that a proof of the key binds,
a device account (below), or with the descriptor route. Send, and buy, sell, and swap, which pay the
deposit address that DFX gives as the `destination`, all use this one path; receive uses the addresses the sync service
derives from the registered key.

What the service needs from the device, once: the BIP-84 account key with its origin, as the descriptor
`wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)` (`tpub` on the test networks): the master key fingerprint and the
account extended public key at `m/84'/coin'/account'` (Ledger: `getMasterFingerprint` and `getExtendedPubkey`; Trezor:
`getPublicKey`; BitBox02: `rootFingerprint` and `btcXpub`). A device account is registered as an `xpub` wallet
(`POST /v1/wallet/wallets/descriptor` or `/xpub`, section "Wallets"), which needs the origin to become one; the other way
is `POST descriptor` (section "`POST descriptor`"), where the origin is required, so every address the sync service
derives from it has a known fingerprint and path. A private key, an `xprv`, or a seed is refused there and accepted nowhere else; `prepare` drops unknown fields
and stores nothing of them.

What the device gets: the PSBT of `prepare` with `bip32Derivation: true`. Every input carries `witnessUtxo`,
`nonWitnessUtxo` (so the device checks the amount against the previous transaction), and `bip32Derivation`: its
compressed public key with the master fingerprint and the full path `m/84'/coin'/account'/chain/index`. The change
output carries its derivation the same way, so the device recognises it as its own and shows only the destination as
the payment; the destination never carries one. The derivation comes from the stored descriptor or the account key of a
bound `xpub` wallet and the stored `chain`
and index of each address. The key of an address of a registered descriptor is derived from the public account key again
and checked against the address. The public key of an address of a bound wallet is stored with it when it is derived
(`account_wallet_address.public_key`) and checked by its hash, which the address holds, so `prepare` and its replacements
derive none of up to 200 keys. An address stored without its key gets it from the sync service within seconds; until then
a payment of the wallet, its cancellation, or its speed-up answers 409 `AccountSyncPending` with `Retry-After`. All
inputs and the change must come from one registered descriptor or one bound wallet of the account (one account on the
device); else 422 `DerivationUnknown`. Use a change address of the change chain (`/1/*`): devices treat an address of the receive chain
as their own address, but some show it like a payment. A standard single-key BIP-84 account needs no registered wallet
policy on a Ledger (its default policy `wpkh(@0/**)`), nor any setup on Trezor or BitBox02.

What comes back: a PSBT with partial signatures (Ledger, BitBox02 `btcSignPSBT`), finalized or not, as `psbt`, or the
signed transaction (Trezor `signTransaction`, which takes the paths from the PSBT's derivations and the previous
transactions from its `nonWitnessUtxo`) as `transactionHex`. `submit` finalizes and checks it exactly as for the DFX Web
Wallet's own wallet (section "`POST submit`"): the txid, a complete P2WPKH spend of every prepared input, and a valid signature of
each input's key.

Without `bip32Derivation`, or with `false`, the answer is the same as before the feature: no derivation in the PSBT, and
the DFX Web Wallet's own wallet signs by address as before.

**A device account** is an `xpub` wallet whose key proved itself. Until then the wallet is watch-only, whoever registered
it. It can be one when its account descriptor is `wpkh` of a key at the BIP-84 account path of its network with a real
master fingerprint; the wallet list then carries `device: { bound }`. The proof takes two routes, both of the features
`walletManagement` and `hardwareWallets`, both a write of the wallets' budget (429 `WalletsRateLimited`):

- `POST /v1/wallet/wallets/:id/device/challenge` (no body): 200 with `{ challengeId, message, expiresAt }`. `message` has
  one fixed form, `DFX Web Wallet key proof <checksum> <nonce>`: the eight characters of the checksum of the wallet's
  descriptor and 32 lower-case hexadecimal characters. It is no text of a sign-in, and the device shows it. The
  challenge belongs to this wallet and is removed with it: it binds no other wallet, also none that registers the same
  key later. It binds once, and lives as long as `keyProofChallengeSeconds` of `walletLifetimes` says (section
  "Configuration", 5 minutes). An account holds at most five
  open ones over all of its wallets; the sixth answers 429 `ProofRateLimited` with `Retry-After` until the first expires.
- `POST /v1/wallet/wallets/:id/device`: `{ challengeId, signature }`, the Bitcoin signed message over `message` by the
  P2WPKH key at `<account path>/0/0`, in the compact 65-byte form as base64. This service derives that public key from the
  registered account key and recovers the signer from the signature; the header may be the one of any compressed key (31
  to 42). 200 with the `Wallet`. 400 `ProofInvalid` for a wrong signature and for a challenge that is unknown, expired,
  used, or of another account or wallet; a wrong signature leaves the challenge usable for the right one.

Both answer 404 `WalletNotFound` for an id the account does not hold, 409 `WalletNotDeviceAccount` for a wallet that can be
no device account (another kind, another script type or path, a key without its origin), and 403 `WalletFamilyDisabled` or
`WalletNetworkDisabled` while its network is off. The binding takes the spend lock of the blockchain, so 503
`SpendLockBusy` with `Retry-After` is possible.

What the proof changes, in one database transaction: the wallet is bound to the account (`account_wallet_binding`; a key
is bound to one wallet account at a time). That one row makes the account the owner of every address of the key, now and
later, ahead of any other owner and of every other account that asked for one or registered a descriptor (section "`POST
prepare`"); no address is written. The payments another account had prepared from any address of the key that a wallet
or a registered descriptor of any account ever derived, and not submitted, are released, whichever way they named their
coins: from the commit of the proof on `submit` and the confirmation answer 410 `PrepareExpired`, because the binding
blocks them. Their number and the number of the addresses have no bound, so their end for good is no part of the
request: the same transaction leaves the work to the sync service and wakes its job `.releases`, which ends them right
after it (docs/sync-service.md, "Payments from a bound key"). Then their coins are free for every payment; until
then one that names `addresses` counts them as reserved, and one with the `importId` of the device account does not. A
payment another account had submitted is not: it is signed by the key, so it goes its way, and its
coins stay reserved. In the wallet list the wallet is no longer watch-only: `watchOnly` false, `spendableScriptTypes`
`["wpkh"]`, `readOnlyReason` null. Its addresses no longer count toward the account's cap of requested addresses, so the
cap never hides a coin of it. A later top-up takes no lock of the blockchain: the address is the account's from the
moment the wallet derives it, or from the moment the sync service derives it for a registered descriptor of the key. One
address is left: one behind the gap of every wallet and descriptor of the key, which nobody has derived yet. This
service cannot know whose it is, so an account that asks for it can prepare from it, until a wallet of the key derives
it and ends that payment. When the key was bound to another wallet account, the binding and with it the ownership move,
the earlier account's prepared payments are released, and its wallet stays, watch-only. A later proof of the earlier
account moves it back. A payment released once stays released, whatever becomes of the binding later (a move back, a
move to a third account, the removal), of the watch of the address (it expires, or goes with an imported seed), or of
the wallets that held it: the job ends its lifetime while the binding blocks it, and for an address the wallet derives
later the transaction that adds it does. What a binding blocked never comes back with its end, whether or not the job
ran: a move ends in its own transaction what the new holder had prepared under the earlier binding, after it waited for a
derivation of the key in progress; the binding of the new holder blocks the payments of every other account; and a
removal blocks what the binding blocked until the job has ended it (below, "Removal"). A refused proof releases nothing.
A wallet that is bound already stays as it is after another proof.

The answer of the proof is the wallet as the list shows it, from what is stored. It adds no address: one the wallet
lacks is added by the sync service right after it (job `.gaps`, which the proof wakes as well), with a live event. Until
then `syncState` is `syncing`, and `receive` is the address the list would name. Only where other wallets of the account
hold more than 100 addresses of the key, `receive` is null with `receiveMissing` `scanning` in this answer, whose work
has a bound; the list names the address.

Whose an address is, is stored before the address is answered: the wallet list, the create answers and the candidates of
an extended key name no address of a key before its row of `account_key_address` is committed, also the one after a
transaction that came during the request and one another wallet of the account holds.

**Events.** What the wallet list and `outgoing` answer about these wallets changes with a live event `chain` (section
"Live events") for every account that sees it, sent by the transaction that changes it: the proof, a move (to the
earlier and to the new holder), the removal, a prepared payment of the wallet, and every payment that ends before its
time, whichever account had prepared it (after a proof or a removal the transaction of the job `.releases`). So does an address that
gets its public key, after which a payment answered 409 `AccountSyncPending` can go on. That a prepared payment reaches
its end of life is no event: `expiresAt` in the answer names the moment.

**What `account_key_address` keeps.** One row per address a key derived: blockchain, address, and a hash of the account
key (at most about 150 bytes, with its two indexes about 400). No row names an account. The rows are never deleted, not
with the wallet, the account or the watch of the address, because the ownership has to outlive all of them. They grow by
the addresses derived for the first time: 40 for a new key, then one per address it uses; the same key in a second
wallet or account adds none. The candidates of an extended key add 20 for its `wpkh` form. What one account can add is
bounded by its cap of requested addresses, and for a device account by the addresses its key has used on the chain.

**A payment of a device account** names the wallet: `POST prepare` with `importId`, `bip32Derivation: true`, and neither
`addresses` nor `changeAddress` (any other combination answers 400 `WalletSelectorInvalid`). It spends the coins of all
addresses of the wallet, whose gap it fills up first, and carries the derivation of every input and of the change. The
coins are read by the key they belong to, in the order a payment takes them and no more than a payment can use, so the
request costs the same for a wallet of 50 and of 3,000 addresses; it takes the same coins as `addresses` would. Its
change address is the first one of the change chain that has no transaction and that no live prepared payment of the
wallet itself pays, and no queued or broadcast payment from an address of its key, whichever account submitted it: so the
change of a payment the key signed before it moved to this account is not taken again. The choice is made under the spend
lock. A payment that spends from no address of the key does not count: it is a payment to the wallet like any other and makes the
address used once it is seen in the mempool or in a block. Otherwise anybody who knows the public key could prepare
payments to the free change addresses and so block the payments of the key's holder. As for given addresses, it waits until every address is synced (409
`AccountSyncPending` with `Retry-After`), except those the sync service reads no more for their long history: these are
left out, and their coins are not spent. A new payment of the wallet releases the account's earlier prepared one from the
same addresses. 400 `ImportIdInvalid` for an id that is no UUID, 404 `WalletNotFound` for a wallet the account does not
hold on this blockchain, 409 `ProofRequired` for
one that is not bound (any more). `walletManagement` does not decide here, so switching it off strands no coins.

**Removal.** `POST /v1/wallet/wallets/:id/delete` answers 409 `WalletPaymentPending` while a payment of a bound wallet is
prepared and can still be submitted, or is queued, also one the account prepared by `addresses` before the proof. Else it ends the binding and with it the ownership and deletes the
wallet with its addresses and its open challenges. The coins stay on the chain: whoever registers the key next starts
without a proof, and an owner by a submitted payment from before the proof counts again. What another account had
prepared from an address of the key before the removal and not submitted stays refused (410 `PrepareExpired`): the
transaction of the removal leaves the work to the job `.releases` as a proof does, its row blocks these payments although
the binding is gone, and goes with the transaction that has ended them all. Until then, moments later, a payment that
names `addresses` counts their coins as reserved. What is prepared after the removal is free of it. The deletion of the
whole account removes the binding in the same way.

A password account binds, pays, and removes exactly like a passkey account: the device signs the proof and the payment,
and no step uses the account's own seed.

The descriptor route stays: a hardware wallet registered with `POST descriptor` without `importId`
counts as a descriptor of the DFX Web Wallet's own wallet for `account` and `balance-history` without `addresses`.

Device access from the web (the app is a PWA in the browser):

| Platform                                            | WebHID | WebUSB          | Web Bluetooth      |
| --------------------------------------------------- | ------ | --------------- | ------------------ |
| Chrome, Edge, Opera on Windows, macOS, and ChromeOS | yes    | yes             | yes                |
| Chrome, Edge, Opera on Linux                        | yes    | yes             | only behind a flag |
| Chrome on Android                                   | no     | yes (OTG cable) | yes                |
| Any browser on iOS and iPadOS (all are WebKit)      | no     | no              | no                 |
| Safari on macOS                                     | no     | no              | no                 |
| Firefox (every platform)                            | no     | no              | no                 |

- Ledger (Nano S Plus, Nano X, Stax, Flex): WebHID or WebUSB on desktop Chromium; Web Bluetooth for the models with
  Bluetooth (Nano X, Stax, Flex) on desktop Chromium and Chrome on Android, which is the way on Android.
- Trezor (Model One, Model T, Safe 3, Safe 5): WebUSB on desktop Chromium through Trezor Connect, or Trezor Bridge or
  Suite on the computer; no Bluetooth from the web.
- BitBox02: WebHID on desktop Chromium (`bitbox-api`); otherwise the BitBox Bridge on the computer; no Bluetooth from
  the web.

Finding: the PWA cannot reach a hardware wallet on iOS at all, nor in Safari or Firefox on any platform; there the app
should not offer it and say why. Recommendation, as a later option: air-gapped signing by QR code (the PSBT as an
animated BC-UR code and the signed PSBT back the same way), which works in every browser with a camera and needs no
change of this service, since it is the same PSBT and the same `submit`; Ledger, Trezor, and BitBox02 do not sign by QR,
so it serves devices that do (for example Keystone, Foundation Passport, Blockstream Jade, SeedSigner).

## Portfolio

The total value of all wallets and assets of the account, and its history for the chart, ready when the wallet opens.
The sync service computes the series in advance and keeps them current in the background (docs/sync-service.md,
"Portfolio"); these routes answer the stored rows of the session's account from one read-only snapshot. Opening the
view or changing the period asks nothing outside the database and computes no series. Both routes need a session and
belong to the feature `portfolioHistory` (section "Features"): while it is off they answer 403
`WalletFeatureDisabled` before any other work.

What is covered today: BTC on every Bitcoin blockchain on which the account registered a descriptor or asked for an
address (`account`, `balance-history`, `prepare`): the addresses of its descriptors (without the addresses another
account owns, as in `account`) and the addresses it asked for whose request has not lapsed (`requestLapsed`: expired,
and no wallet of section "Wallets" of the account holds the address; a fixed wallet address counts for as long as a
wallet holds it), each address once. A transaction
between two of these addresses counts once, with its fee. The descriptors of the account's DFX Ultra accounts (section
"DFX Ultra") count like every other descriptor, although the Bitcoin routes leave them out. The stored balances are one
per `assetId` and `source` (`assets` of the answer). A coin's balance carries the id `<network>:<symbol>` of its registry
entry; the EUR and CHF balances of the linked DFX account (below) are `fiat:EUR` and `fiat:CHF` of the source `fiat`,
which are no registry entries. `holdings` of the answer sums them by asset (the rule in "Balances by asset, never by
blockchain" below); no wallet is counted twice.
Only the blockchains the sync service of the environment syncs are valued (`SYNC_BITCOIN_BLOCKCHAINS`,
docs/sync-service.md; on `prd` only `Bitcoin`): the balance of a wallet on another blockchain is never known there, so
it is not part of the portfolio and the answer has no asset for it.

The fiat balances of the linked DFX account (section "Fiat balances") are part of the portfolio while the features
`fiatBalances` and `dfxHistory` are on (with `portfolioHistory`; `src/config/environments/<env>.ts`): the assets `fiat:EUR` and `fiat:CHF` with the source `fiat`, a balance in cents (`decimals` 2), and no `testValue`. The
account's `active` DFX link is then one of its wallets: linking adds it (the answer is `syncing` until the sync service
has computed it), an unlink or a refused credential removes it with its assets, and an account with a link and no chain
wallet has a portfolio of its fiat balances. The value of a fiat balance is `available + reserved` of `GET
/v1/wallet/fiat`; `pending` (sale proceeds not credited yet) is not counted. Its history counts each movement of the
balance at its time with what it moved of `available + reserved`, so a transfer between fiat and crypto counts once on
each side and never twice: a buy from the balance leaves the fiat balance when it settles and arrives as an on-chain
transaction; a sale leaves the chain and arrives as credited sale proceeds; a reservation and its release move nothing.
The movements the DFX API keeps do not always reach back to the first deposit: the difference to the current balance
counts from the oldest stored movement, or, without movements, from the earlier of the balance's source time (`updated`
of the DFX API) and the time of the link, a time that does not move while the amounts stay, whether the DFX API moves
`updated` with each answer or only with a change; so a fiat sync that changes nothing changes neither the history nor
the stored values. A fiat balance is valued in CHF, EUR, and USD at rates derived from the stored BTC prices (BTC in
the currency divided by BTC in EUR or CHF; job `dfx.fiat-rates`, docs/sync-service.md "Fiat balances"), so a total in
EUR counts EUR 1.00 as 1.00. Its state follows
the fiat sync: `syncing` before the first sync of the linked account (its balance is not known, never 0), `stale` once
the last sync is older than five minutes (then `syncedAt` is no later than that sync), else `synced`. While either
switch is off, the link is no wallet of the portfolio and nothing of this paragraph applies.

The account's Spark wallet (Lightning) is part of the portfolio while the spark family is on (`walletFamilies.spark`,
`src/config/environments/<env>.ts`; with `portfolioHistory`): the asset `Spark:BTC` of the registry with the source
`spark`, a balance in sats, valued like BTC. It is a wallet of the account once the sync service keeps its state
(`spark_wallet_state`); its balance is the last balance the sync service stored, `syncing` (never 0) before the first.
The balance changes only with a sync of the wallet, which runs right after the wallet opened for the device's session
and then at an interval while that session is live, and payments to the wallet wait for the device to claim them, so the last stored balance is answered as current. Its history counts each
completed payment at its time (a receive with its amount, a send with its amount and its fee, every payment method); what
the payments do not explain opens at the oldest payment, or without payments at the last sync. A sync that changes
neither the balance nor a payment makes no account due. While the family is off, `spark_wallet_state` and
`spark_payment` are not read and the portfolio is the same as without them.

The account's live address on the Waystone test network (section "Waystone regtest experiment") is part of the portfolio while the network `Waystone` is effective (section "Assets"; with `portfolioHistory`): the asset
`Waystone:BTC` with the source `waystone`, a balance in sats, valued like BTC, always a test value, so it is a part of the
holding `test:BTC`. Its balance is that of `GET /v1/wallet/waystone/regtest/live/account`: the outputs the last scan of the sync service found. It is
`syncing` (never 0) until a scan read the address, and `stale` while `balanceStale` of that route is `true`: the last known
balance stays. It becomes `stale` at the moment that route does, also when the sync service of the network has stopped and
nobody writes anything any more: the portfolio job has a timer for the time at which the last check or scan stops counting
(docs/sync-service.md, "Portfolio"). Its history counts each change of the balance at the time the transaction of the sync service that stored it began (a payment with change
is one change); a balance that was stored before the migration `1799581500000-WaystonePortfolio` starts with one change at
the time of that migration. The address another one replaced is no wallet any more. While the network is off, no Waystone
row is read and the portfolio is the same as without it.

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
only a sync of a Spark wallet that changed its stored balance or a payment, and a change of a Waystone balance or its
state, request the portfolio job at once; every other change of a balance waits for the next run of the job, which runs at an interval. The Spark balance itself changes only
with a sync of the wallet: one runs right after the wallet opened, every later one is started by a job that runs at an interval.

### Balances by asset, never by blockchain

The rule (owner's decision):

- In the portfolio overview of the DFX Web Wallet each asset has exactly one row, with its balance and its value summed
  over all networks. There is never a row, group, section or subtotal per blockchain there.
- It holds always, for every asset and every family, and does not depend on a feature switch.

How the rule is applied (derived from it, not part of the owner's decision):

- This service does the summing and answers the portfolio by asset; the app only shows it (section
  ["Where the logic lives"](#where-the-logic-lives)).
- Which registry entries are the same asset is stated explicitly in the asset registry (section "Assets"), never guessed
  from the symbol while answering. The fiat balances `fiat:EUR` and `fiat:CHF` are no registry entries; each is an asset
  of its own. Assets that DFX lists as different assets stay different, for example WBTC and BTC,
  or USDC.e and USDC. Amounts with different decimals per network are normalised before they are summed.
- The network appears where the user needs it to act or to check: Send, Receive, the details of an asset, a transaction.
- Test coins never add to real money (`countedHoldings`), and an unknown part never yields a partial sum shown as
  complete. Because test coins never add to real money, a test network's coin is never the same asset as the real coin
  and never adds to its row; whether the coins of several test networks are one asset is stated in the registry, as for
  every other asset.

**Known deviations** (app `develop` ff854bbe). The asset list of the app's home takes every amount from `holdings`, on
Mainnet and on Testnet; a test network without an answer shows a notice without an amount. While the asset list is off,
the home shows "Assets not available" in its place and no amount from another source: on Testnet where the list stands, on
Mainnet in the details of the card ("Show wallet"), in both once `GET /v1/wallet/config` has answered. Apart from the list,
with it on or off, Mainnet shows the cash balances in EUR and CHF from `GET /v1/wallet/fiat` while `fiatBalances` is on.
What is left:

- While the feature `portfolioHistory` is off, this service answers no total over the assets. The app's home then shows
  the value of the Bitcoin account as the total, with its chart, but only where that account is the whole asset: while
  Lightning is off and no other network of the same asset is offered (`partOfAsset` in
  `src/components/home/wallet/passkey-desk.tsx`). Otherwise it shows neither.

### `GET portfolio`

`GET /v1/wallet/portfolio?currency=chf|eur|usd`. Response 200:

```json
{
  "currency": "chf",
  "state": "synced",
  "syncedAt": "2026-12-07T12:00:00.000Z",
  "pricesSyncedAt": "2026-12-07T11:59:40.000Z",
  "pricesStale": false,
  "testValue": false,
  "total": 85.5,
  "assets": [
    {
      "assetId": "Bitcoin:BTC",
      "source": "chain",
      "balance": "150000",
      "value": 75,
      "state": "synced",
      "testValue": false
    },
    {
      "assetId": "Spark:BTC",
      "source": "spark",
      "balance": "21000",
      "value": 10.5,
      "state": "synced",
      "testValue": false
    }
  ],
  "holdings": [
    {
      "asset": "BTC",
      "symbol": "BTC",
      "name": "Bitcoin",
      "decimals": 8,
      "balance": "171000",
      "value": 85.5,
      "state": "synced",
      "testValue": false,
      "parts": [
        {
          "assetId": "Bitcoin:BTC",
          "source": "chain",
          "balance": "150000",
          "value": 75,
          "state": "synced",
          "testValue": false
        },
        {
          "assetId": "Spark:BTC",
          "source": "spark",
          "balance": "21000",
          "value": 10.5,
          "state": "synced",
          "testValue": false
        }
      ]
    }
  ]
}
```

- `holdings` is what the portfolio overview shows: one entry per asset, never per blockchain, with balance and value
  summed over all of its networks. It is sorted for display: the order of the registry, then the balances it states
  no asset for, such as the fiat balances. Holdings with the same place are sorted by `asset`, so the order is always the
  same. `parts` are the summed entries of `assets`, unchanged; every entry of `assets` is a part of exactly one holding.
  - `asset` is the opaque key of the holding: an asset of the registry (`BTC`, `test:BTC`), `fiat:EUR` or `fiat:CHF`, or
    a key of its own where the registry states no asset (below). It can differ from `asset` of `GET /v1/wallet/assets`
    of a part, so a client never matches a holding by that; only `parts` names its entries.
  - `balance` is a decimal string in the unit of `decimals`, the most decimals the asset has on any network of the
    registry: the parts are scaled up to it and added as whole numbers, so no digit is lost. `value` is the sum of the
    values of the parts.
  - `state` is `syncing` while a part syncs, else `stale` while a part is stale, else `synced`. While a part syncs,
    `balance` and `value` are `null`, never a partial sum; what is known stays in `parts`. `value` is also `null` while
    the value of a part is not known (an asset without price).
  - A fiat balance is a holding with one part: `asset` `fiat:EUR` or `fiat:CHF`, `decimals` 2.
  - Test coins and real money are never one holding (`testValue`), also when the Spark wallet runs on a test network:
    `Spark:BTC` is then a part of `test:BTC`. A balance the registry states no asset for is a holding of its own, with
    its `assetId` as `asset` (`test:<assetId>` for a test value).
- `assets` has one entry per asset and network, as before `holdings` existed; released apps read it.
- `balance` is in the smallest unit of the asset (sats for BTC) as a decimal string: confirmed plus unconfirmed, like
  `balance.total` of `account`. `value` is that balance at the current price of `currency`, rounded to 2 decimals.
- `total` is the sum of the values of the assets it counts: never real money and test coins together. It counts the
  assets that are no test value (Bitcoin mainnet, the fiat balances) while the account holds one, and the assets of
  test networks only while it holds nothing else; every asset is still listed with its own value. It is `null` while
  a wallet syncs or the value of a counted asset is not known (an asset without price), never a sum that leaves a
  counted asset out. An account without any wallet answers `total` 0 and no assets. The points of `portfolio/history`
  follow the same rule.
- `pricesSyncedAt` is when the sync service wrote the current price of `currency`; `pricesStale` is `true` once it is
  older than 120 seconds (as `GET prices`). The values are still answered.
- `testValue` of an asset marks a test network (`BitcoinMutinynet`, `BitcoinTestnet4`, `BitcoinRegtest`, `Waystone`): its
  coins are valued with the BTC mainnet price, as in `balance-history`. At the top it is `true` when the total is such a
  value, that is when the account holds assets of test networks only.

### `GET portfolio/history`

`GET /v1/wallet/portfolio/history?currency=chf|eur|usd&period=1d|1w|1m|1y|all`. Response 200:

```json
{
  "currency": "chf",
  "period": "1w",
  "state": "synced",
  "syncedAt": "2026-12-07T12:00:00.000Z",
  "pricesSyncedAt": "2026-12-07T11:55:00.000Z",
  "pricesStale": false,
  "testValue": false,
  "points": [{ "time": 1765065600, "value": 1100.5 }]
}
```

- `points[]`: at most 120, oldest first. `time` is Unix seconds, `value` the total of the counted assets (as `total`
  of `GET portfolio`) at that time, valued
  at the price of that time from the price series of the same currency and period (as `balance-history`), rounded to 2
  decimals, or `null` while it is not known. The points lie on a fixed grid: every 15 minutes for `1d`, 2 hours for
  `1w`, 8 hours for `1m`, 4 days for `1y`, and for `all` from the oldest transaction of the account on, every day or a
  power of two days so that at most 119 steps fit. The last point is the time of the last computation, with the current
  balance (unconfirmed included) at the current price, so its value is `total` of `GET portfolio`; the step points
  before it have the confirmed balance at their time.
- `pricesSyncedAt` is the write time of the newest point of the price series of `currency` and `period` (a point filled
  from the source counts at its own time), and `pricesStale` is `true` once it is older than the limit of that period in
  "BTC price history".
- An account without any wallet answers no points.

### States and the initial synchronization

`state` of the answer and of each asset:

- `syncing`: the initial synchronization of a wallet is not finished: a descriptor not yet scanned to its gap limit,
  an address not synced, an address the account asked for that was not synced since its first request (also after an
  expired request starts again), an address of Waystone no scan has read, or a wallet the sync service has not computed
  yet. The asset's `balance` and `value`
  are `null`; `total` is `null`; `points` has every stored point with `value` `null`, and is empty while nothing of
  the account is computed yet; the other assets keep their values. While the account's wallets differ from those the
  stored data was computed from (a wallet added or removed), every asset is `syncing` with `balance` and `value`
  `null`. An address the account asked for that the sync service refused for its long history is never synced while
  the request lives: its asset stays `syncing` (no balance is known, never 0), and the other assets are computed and
  kept current as usual. Never a confirmed 0.
- `stale`: the data is known, but the sync service is behind: it has not looked at the account within 2 minutes, the
  chain tip was not confirmed within the last minute or the index is more than 2 blocks behind its node, a confirmed
  transaction has no block time yet, the last sync of the fiat balances (assets of the source `fiat`) is older than
  five minutes, the node or the last scan of Waystone is not current (`balanceStale` of `GET live/account`; asset of the
  source `waystone`), or a wallet computed before is being synced again (after a reorg, an address
  read again or paused after errors, a descriptor scanned again after its gap grew; then every computed asset of the
  account is `stale`, since none is computed again until that wallet is synced; an asset still in its initial
  synchronization stays `syncing`). The routes answer the last computed values and
  points, with `syncedAt`.
- `synced`: otherwise; the routes answer the values.

The answer is `syncing` when any asset syncs, else `stale` when any asset is stale or the account was not looked at in
time, else `synced`. `syncedAt` is when the sync service last found the stored portfolio current, `null` before its
first computation of the account: the time it last looked at the account, or, while any stored asset is `stale`, the
time it computed the stored values, or, when a chain tip was behind at that computation, the time the sync service
last confirmed that tip, and when the fiat balances were stale then, the time of their last sync, and when the Waystone
balance was stale then, the time it was last known current (the end of the last scan that got through; once a later scan
left the address out, the later of the first scan since the address was last left out (or registered) and the last change of its balance), whichever is earliest (a re-sync moves neither the values nor `syncedAt`, also while a wallet added or removed meanwhile is not
computed yet).

- **A new wallet.** Registering a descriptor or asking for an address writes only the request rows, as before; the
  routes never wait for the sync. The sync service syncs the addresses (their order on probation, docs/sync-service.md),
  then computes the portfolio in its next run. Until then the routes see that the account's wallets differ from the
  wallets the stored data was computed from, and answer `syncing` with `total`, every asset's `balance` and `value`,
  and all point values `null`. A new set of wallets is an initial synchronization: when the sync service computes it
  while a wallet computed before syncs again, that wallet's asset is `syncing` and its stored points are dropped
  until it is synced.
- **A late transaction.** A transaction that the sync service learns of after its block (its address is read again) is
  counted from its block time: the stored points from that time on are written again, the earlier ones stay.
- **A reorg.** The sync service rolls the chain data back to the fork point (the transactions above it become
  unconfirmed) and reads the affected addresses again. While they are synced again, every computed asset of the account
  is `stale`: the last computed balances, values, and points stay as they are (never 0, never removed). Once they are synced, the next
  portfolio run (by default within 30 seconds) computes the account again and writes the points from the first changed
  block time on; the earlier points stay.
- **A new price.** A new current price changes `value`, `total`, and the last point of every period at the next run;
  the step points change only when the price series moves a price at their time.

Each wallet account may send 60 requests per minute to the two routes together (a sliding window per instance, as for
`account`); the next one answers 429 `PortfolioRateLimited`. The checks run in this order: the feature switch, the
session, the budget, `currency`, `period`, then the stored price. Errors:

- 401 `SessionRequired`, `SessionInvalid`: as for every route with a session.
- 400 `CurrencyInvalid`: `currency` is not exactly `chf`, `eur`, or `usd`.
- 400 `PeriodInvalid` (history): `period` is not exactly `1d`, `1w`, `1m`, `1y`, or `all`.
- 403 `WalletFeatureDisabled`: the feature `portfolioHistory` is off in this environment.
- 429 `PortfolioRateLimited`: the account sent 60 requests in the last minute to this instance.
- 503 `PricesNotSynced`: the current price (`portfolio`) or the price series of the currency and period (`history`)
  is not in the database yet.

`POST balance-history` and `POST account` are unchanged.

## Spark state and receive requests

What `GET /v1/wallet/spark/state`, `PUT /v1/wallet/spark/session`, `POST /v1/wallet/spark/receive`, and
`GET /v1/wallet/spark/receive/:id` (section "Spark") answer. All of it comes from the database of this service; the
client converts nothing and decodes nothing (section "Where the logic lives").

**State.** `GET state` and `PUT session` answer:

```json
{
  "session": { "live": true, "startedAt": "2026-12-11T11:59:00.000Z", "lastSeenAt": "2026-12-11T12:00:00.000Z" },
  "wallet": {
    "status": "ready",
    "errorCode": null,
    "balanceSats": 2500,
    "balanceFiat": {
      "chf": "1.81",
      "eur": "1.95",
      "usd": "2.26",
      "priceTime": "2026-12-11T11:59:50.000Z",
      "stale": false
    },
    "syncedAt": "2026-12-11T11:59:58.000Z"
  }
}
```

`wallet.balanceFiat` is the value of `balanceSats` at the current prices the sync service keeps (`price_quote`, the
prices of `GET /v1/wallet/prices`):

| Field               | Type           | Meaning                                                                                                                                                                       |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `balanceFiat`       | object or null | `null` while `balanceSats` is `null` (no balance synced yet); else the object below                                                                                           |
| `chf`, `eur`, `usd` | string or null | the value in that currency, a decimal string with two places, rounded half up; `null` when the price of that currency is missing or was last synced more than 120 seconds ago |
| `priceTime`         | string or null | the oldest source time of the prices the values were computed with, ISO 8601; `null` when no currency has a value                                                             |
| `stale`             | boolean        | `true` when at least one of the three currencies has no value                                                                                                                 |

The freshness rule is the one of the price routes (120 seconds since the last sync of the price, section "Prices").
Unlike `GET /v1/wallet/prices`, which still answers an old price with `stale: true`, a balance is never valued at an
old price: the currency then has no value. The conversion is exact (the price is taken as the decimal number it is
stored as; no floating-point arithmetic).

**Receive requests.** `POST receive` (201) and `GET receive/:id` (200) answer:

```json
{
  "id": "5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11",
  "method": "bolt11",
  "amountSats": 1000,
  "description": "tea",
  "status": "ready",
  "paymentRequest": "lnbc10u1...",
  "errorCode": null,
  "invoiceExpiresAt": "2026-12-11T13:00:00.000Z",
  "paid": true,
  "paidAt": "2026-12-11T12:03:10.000Z",
  "paymentId": "0198f1c2-...",
  "amountFiat": null,
  "rate": null,
  "createdAt": "2026-12-11T12:00:00.000Z",
  "updatedAt": "2026-12-11T12:00:02.000Z"
}
```

**An invoice in fiat.** `POST receive` with `method` `bolt11` takes the amount in sats (`amountSats`) or in fiat
(`amountFiat`, `{ "amount": "10.50", "currency": "chf" }`, the form and currencies of a send's `amountFiat`), never
both (400 `SparkAmountConflict`). An amount in fiat is converted to sats here, once, with the current price of
`price_quote` (rounded up to the next sat, as for a send; 503 `PricesNotSynced` without a price of the last 60
seconds, or with a simulated one), and the invoice the sync service makes asks for exactly those sats. The request keeps the amount and the price
(migration `1799420000000-SparkReceiveFiat`; the endpoints insert them and nobody changes them) and answers them as
`amountFiat` (`{ amount, currency }`, two decimal places) and `rate` (`{ currency, price, time }`, the price of one
bitcoin and its source time), both `null` for a request in sats or without an amount. A malformed `amountFiat`, one
worth more than all bitcoin, and any `amountFiat` with `method` `sparkAddress` (an address is no request for one
amount) answer 400 `SparkAmountInvalid`. The device checks before it shows the invoice that its amount is the answered
`amountSats` and that these sats are the fiat amount at the answered price (DFXswiss/packages, `receive` of the device
session).

Every field is always present. New next to the request itself:

| Field              | Type            | Meaning                                                                                                                                                                                                       |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoiceExpiresAt` | string or null  | for `method` `bolt11` once `paymentRequest` is there: when the invoice expires (its timestamp plus its expiry, 3600 seconds without an expiry field), ISO 8601; `null` before, and for `sparkAddress`         |
| `paid`             | boolean or null | for `bolt11`: `true` once the sync service has stored a completed incoming payment of this invoice, else `false`; `null` for `sparkAddress` (an address is not paid once; its payments are in `GET payments`) |
| `paidAt`           | string or null  | the time of that payment as the SDK reports it, ISO 8601; `null` while not paid                                                                                                                               |
| `paymentId`        | string or null  | the id of that payment in `GET /v1/wallet/spark/payments`; `null` while not paid                                                                                                                              |

How the payment is found: the sync service stores every payment the SDK lists in `spark_payment`, and keeps of a
Lightning payment the invoice it paid (`details.invoice`). The request is paid when the account has an incoming
(`direction` `receive`) payment with `status` `completed` whose invoice is the request's `paymentRequest`, compared
without letter case; of several, the earliest counts. No new column and no new grant is needed: the endpoints only read
`spark_payment`. `paid` turns `true` with the first sync after the payment (the wallet is synced right after it opened
for a live device session; while the session is live, the sync service asks every few seconds whether a transfer waits
and syncs when one does, docs/sync-service.md, "Checks for incoming transfers"); a payment the SDK still lists as `pending` does not count. `status` of the request stays
`ready`: it says that the invoice exists, `paid` says that it was paid.

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the sync service finds the payment by asking at an interval, and no live event tells the open app that `paid` changed.

## Spark addresses

`PUT /v1/wallet/addresses` with chain `spark` stores only a Spark address that the device can have derived. The rules
are those of `decodeSparkAddress` in DFXswiss/packages. Spark runs on mainnet on every deployed server, Develop,
Staging and Production alike (a deviation by the owner's decision from the rule of CONTRIBUTING.md, "External
providers: mocks on Develop and Staging"), so:

- The address is bech32m with the prefix `spark1`, in lower case only, and exactly 68 characters long.
- The payload is exactly the protobuf field 1 (`identity_public_key`) with a 33-byte compressed secp256k1 key (prefix
  `02` or `03`, an x coordinate of a curve point). No other field is allowed, so Spark invoices and signed payloads are
  refused.

Anything else answers 400 `AddressInvalid` before any database access, including upper or mixed case, a bech32
(BIP-173) checksum, a wrong checksum, the prefixes `sparkt`, `sparkrt`, `sparks`, `sparkl` and the legacy `sp1`, and a
key that is not a compressed curve point. A body without an `address` string of 1 to 512 characters answers 400
`BadRequest`. While the `spark` family is off, the route answers 403 `WalletFamilyDisabled` before this check.

A valid address is stored only with a proof that the device holds its identity key: `challenge` and `signature` of a
challenge with purpose `address` (section 9 of [docs/spark-spike.md](docs/spark-spike.md)); without them the route
answers 400 `SparkIdentityProofRequired`, with a proof that does not hold 403 `SparkIdentityProofInvalid`. Every
request takes its challenge, also a refused one.

## Imported seeds

A user can add existing BIP-39 seeds (recovery words of other wallets) to the DFX Web Wallet as further wallets
(measure M-03 part B; decision of the product owner of 2026-12-04, rule change approved by the owner on 2026-12-07).
The rule is CONTRIBUTING.md, section "Seeds: device-encrypted ciphertext only": seeds and
private keys never reach this service in plaintext; an imported seed is stored only as ciphertext made on the device,
never with its key, and nothing in this service can decrypt it.

How the device encrypts (DFXswiss/packages, `@dfx.swiss/wallet`): the words, an optional BIP-39 passphrase, and the
name of the import are encrypted with AES-256-GCM under a random 256-bit data key (`payload`); the data key is wrapped
with AES-256-GCM once per key slot (`slots`). A `passkey-prf` slot's key is derived on the device with HKDF-SHA-256
from the PRF output of one passkey of the account, with a PRF input of its own (not the one the DFX Web Wallet's own wallet derives
its seed from). The associated data binds the format version, the purpose, the wallet account, the import id, and for a
slot its id, kind, and passkey. The
device chooses the import id and the slot ids (lower-case UUIDs) before it encrypts. This service never sees a word, a
passphrase, a name, a PRF output, a data key, or a slot key; after the loss of every passkey of the account nothing can
open the stored imports, and the user adds the words again (no account recovery, decision E-33).

The storage is generic (`encrypted_secret` with a `purpose`, `encrypted_secret_slot`); the wallet seed of a password
account uses it as well (section "Password wallet"). While the feature `passwordWallet` is on, an import may also have
one `passphrase` slot (format in section "Password wallet"), so a user whose passkey has no PRF can import; it belongs
to no passkey and stays when a passkey is revoked. While the feature is off, the routes answer that kind with 400
`SlotKindNotSupported`.

Every route requires a wallet session and reads and writes only the database of this service. Binary fields are
base64url without padding.

- `GET /v1/wallet/imported-seeds`: `{ items: [{ id, createdAt, updatedAt, payload, slots }] }`, oldest first.
  `payload` is `{ v: 1, alg: "A256GCM", nonce, ciphertext }`; each slot `{ v: 1, id, kind, credentialId, kdf, nonce,
wrappedKey, createdAt }`, `credentialId` the WebAuthn credential id of its passkey.
- `POST /v1/wallet/imported-seeds`: `{ id, payload, slots: [{ v: 1, id, kind: "passkey-prf", credentialId, nonce,
wrappedKey }] }`, 1 to 10 slots with distinct ids and passkeys. Answers 201 with the stored import.
- `POST /v1/wallet/imported-seeds/:id/slots`: one more slot (for example for another passkey of the account). 201 with
  the slot.
- `POST /v1/wallet/imported-seeds/:id/delete`: 204. Deletes the import, its slots, and its descriptors with their
  watched addresses (and so their outputs and history rows), except the fixed addresses of wallets (section "Wallets",
  of any account), which stay watched with their rows. An address another account had asked for before the
  import's descriptor covered it is watched again once that account asks for it again. A descriptor deleted while the
  sync service derives its addresses makes one round of the sync fail on the foreign key; the next round goes on.
  Refused with 409 `ImportedSeedPaymentPending` while a payment of the import is live (submitted and still `queued`
  or `broadcast`): its status follows the import's watched addresses. A payment of the import that was prepared and
  never submitted does not keep it: the delete releases it as `POST prepare/:prepareId/cancel` does, so its submit
  answers 410 `PrepareExpired`. The delete takes the account's lock that prepare and submit take as well, so no
  payment of the import is prepared or queued meanwhile; submit judges its prepare live by the time it holds the locks.
- `POST /v1/wallet/imported-seeds/:id/slots/:slotId/delete`: 204. The last slot of an import cannot be deleted (delete
  the import).

Deletes are `POST` routes, because CORS allows no `DELETE`. Limits: `nonce` exactly 12 bytes, `ciphertext` 32 to 4096
bytes, `wrappedKey` exactly 48 bytes, `credentialId` at most 1366 characters (1024 bytes), at most 10 slots per import,
at most 20 imports per wallet account (counted under an advisory lock of the account, so parallel requests cannot pass it).
Each wallet account may send 30 writes and 120 lists per hour to one instance (a sliding window in its memory); the next
one answers 429 `ImportedSeedRateLimited` with `Retry-After` (seconds until the oldest counted request leaves the
window), before any database access. When a passkey is revoked, its slots are deleted in the same transaction; an import
that loses its last slot stays stored but cannot be opened (the app warns before). Deleting the wallet account deletes
everything.

Errors:

- 400 `BadRequest`: a top-level field of the wrong JSON type (including `null`): `id`, `payload` (not an object),
  `slots` (not an array), and the fields of the body of the slot route.
- 400 `EncryptedSecretInvalid`: an id that is not a lower-case UUID, another version or algorithm, a size outside the
  limits, a field that is not canonical base64url, no slot, more than 10, two slots with the same id or passkey, a
  `kdf` on a `passkey-prf` slot, or a field inside `payload` or `slots[]` of the wrong type (including `null`).
- 400 `SlotKindNotSupported`: a `passphrase` slot while the feature `passwordWallet` is off.
- 400 `KdfParametersTooWeak`, 400 `PlaintextSecretRefused` (while `passwordWallet` is on): as in section "Password
  wallet". A second `passphrase` slot is 400 `EncryptedSecretInvalid` in one store and 409 `SlotExists` on the slot
  route.
- 400 `CredentialNotOwned`: a slot's passkey is not an active (not revoked) passkey of this account.
- 404 `ImportedSeedNotFound`: no import of this account with that id (also another account's id).
- 404 `SlotNotFound`: no slot with that id in the import.
- 409 `EncryptedSecretIdTaken`: the import id or a slot id exists already (in any account); nothing is overwritten.
- 409 `TooManyImportedSeeds`: the account has 20 imports.
- 409 `SlotExists`: the passkey has a slot in the import already.
- 409 `TooManySlots`: the import has 10 slots.
- 409 `LastSlot`: the slot is the import's last one.
- 409 `ImportedSeedPaymentPending`: the import has a live payment (see the delete route).
- 429 `ImportedSeedRateLimited`.

The addresses of an import are watched by the sync service from its registered descriptors (`POST descriptor` with
`importId`, all four script types), and `account` and `balance-history` answer one import at a time (`importId`,
`scriptType`). `prepare` spends the wallet addresses the device sends, which today are P2WPKH only: an import spends its
BIP-84 coins; its BIP-86, BIP-49, and BIP-44 coins are shown, not spent (the device moves them with another wallet
until spending of those types is built). The login seed check stays on `passkey_address`; imports never write there.
Buy and sell stay with the DFX Web Wallet's own wallet.

## Fiat balances

The EUR and CHF balances of the DFX account a wallet linked, behind the feature switch `fiatBalances` of
`walletFeatures` (`src/config/environments/<env>.ts`, which alone says where it is on; `GET /v1/wallet/config` answers
it under `features`). The tests of the feature set the switch themselves. Switching it on in Staging and Production
needs the regulatory and contractual check of customer fiat balances first.

While it is off, `GET /v1/wallet/fiat` answers 403 `WalletFeatureDisabled` before the session check (as every
switched-off feature), the sync service has no fiat balance job (`dfx.fiat-balances`) and logs nothing about it, and
the merged history (section "DFX history") shows no movement of the fiat balances.
That job also needs the feature `dfxHistory`, which creates, unlinks, and ends the links it reads; while it is off it
does not run either.

Balances and their history come only from this service's database. The account is linked once, with the DFX link of
section "DFX history": with the DFX login the app creates the read-only credential and hands it to this service
(`PUT /v1/wallet/dfx-link`), which stores it only sealed to the sync service's key (`dfx_link`). The sync service opens
it, reads the balances and their movements from the DFX API with it (`SYNC_DFX_CREDENTIAL_KEY` and `SYNC_DFX_API_URL`,
as for the DFX history), and writes `fiat_balance`, `fiat_balance_movement`, and `fiat_sync_state`
(docs/sync-service.md, "Fiat balances"). An unlink (`POST /v1/wallet/dfx-link/delete`) or a refused credential ends the
link, and the sync service deletes these rows with the credential. Placing an order (deposit instructions, buy from
the balance, sell into the balance, payout) goes from the wallet to the DFX API through the DFX login, the exception of
the architecture rule; it shows here once the sync service has read it. The link routes need the feature `dfxHistory`;
while it is off no account can link, and an account without an `active` link answers `notLinked`.

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
the sync service reads the balances and their movements at an interval, so a new movement waits for the next run.

### `GET /v1/wallet/fiat`

Session required.

```json
{
  "syncedAt": "2026-12-08T10:00:00.000Z",
  "state": "ok",
  "balances": [
    {
      "currency": "EUR",
      "available": "120.50",
      "reserved": "30.00",
      "pending": "0.00",
      "total": "150.50",
      "state": "ok",
      "syncedAt": "2026-12-08T10:00:00.000Z"
    },
    {
      "currency": "CHF",
      "available": "0.00",
      "reserved": "0.00",
      "pending": "12.40",
      "total": "0.00",
      "state": "ok",
      "syncedAt": "2026-12-08T10:00:00.000Z"
    }
  ]
}
```

- Amounts are decimal strings with two places. `total` is `available + reserved`: a reservation (a buy or a payout
  from the balance that is not settled yet) is part of the balance, not a second one. `pending` (sale proceeds not
  credited yet) is shown and never counted.
- `state`: `notLinked` (no `active` DFX link: none, or one that is `revoking`, `refused`, or `revoked`) and
  `notSynced` (linked, not synced yet) answer `syncedAt` null and no balances; `ok` once synced, `stale` once the last
  sync is older than five minutes, with the last synced amounts. Each balance carries its own `state` (`ok` or `stale`)
  and `syncedAt`.

The time of the last sync of the fiat balances of a linked account, its last attempt, and the short code of its last
failure come from `fiat_sync_state` only (`FiatStore.syncState`; no route answers it yet). `last_sync_at` and
`last_error` of `dfx_link` belong to the DFX history's job `dfx.links`.

### For the portfolio and the history

The pre-computed portfolio (section "Portfolio") takes the fiat balances in, for the current and the historic total
value, while the features `fiatBalances` and `dfxHistory` are on: the holdings with the source `fiat` and the assets
`fiat:EUR` and `fiat:CHF` (`fiatHoldings`, `src/sync/dfx/fiat-portfolio-source.ts`), valued at the rates derived from
the stored BTC prices (price assets `eur` and `chf`, job `dfx.fiat-rates`, which the portfolio module schedules with
these holdings, docs/sync-service.md "Fiat balances"); the rules are in section "Portfolio".

The merged DFX history (section "DFX history") shows the movements as business transactions while `fiatBalances` and
`dfxHistory` are both on: a deposit to the balance, a buy from it, a sale into it, and a payout are each an entry
(`deposit`, `buy`, `sell`, `payout`; `fiatHistoryEntries`, `src/fiat/fiat-history.ts`, mapped by
`src/sync/dfx/history-matcher.ts`), the movements of one order one entry. An order the history already shows as a DFX
business transaction keeps that one merged entry, with its movements in the detail.

## Wallets

A wallet account holds several wallets, and `GET /v1/wallet/wallets` lists them with the sources of their balances and
their sync state (the owner's product requirements for the wallet, section 3: import of private keys, seeds, single
addresses, and extended public keys; several wallets per account). The kinds:

- `passkey`: the wallet of the passkey itself (id `passkey`), its registered descriptors without an import.
- `seed`: an imported seed (section "Imported seeds"), its descriptors registered with `importId`.
- `private-key`: a private key (WIF) the device encrypted exactly like an imported seed (purpose `private-key`, the
  name inside the ciphertext). Only its public key arrives in plaintext; this service derives and watches its
  addresses: P2WPKH, P2TR (key path, BIP-86 tweak), P2SH-P2WPKH, and P2PKH of a compressed key, P2PKH only of an
  uncompressed one, each with its single-key descriptor (`wpkh(K)`, `tr(X)`, `sh(wpkh(K))`, `pkh(K)`).
- `xpub`: an account extended public key, watch-only until a proof of its key binds it as a device account (section
  "Hardware wallets"). This service derives its addresses from the account descriptor
  (pure computation) and keeps 20 unused ones after the last used one on each chain (receive and change), as the sync
  service does for a registered descriptor (an address counts as used once the account sees its transaction, after its
  first sync for the account); the wallet list, `POST account`, and `POST balance-history` add the missing
  ones, for a watch-only one as far as the account's 1000 requested addresses allow. It registers no descriptor
  (`POST descriptor`): a watch-only key reserves nothing, so any number of accounts may watch the same key, nobody learns that another account
  holds it, and its holder registers and spends it as before.
- `address`: 1 to 50 addresses of any standard type, watch-only.

The rule of the imported seeds applies to private keys as well (CONTRIBUTING.md, section "Seeds: device-encrypted
ciphertext only"): this service never receives a private key, a seed, or the personal password in
plaintext, and nothing in it can open a ciphertext. Every route below refuses a request that carries one after the
feature and session checks, before validation and the route (see "Errors"). The name of a `seed` or a `private-key`
wallet exists only inside the device's ciphertext, as the imported seeds decided. The name of a watch-only wallet
(`address`, `xpub`) is stored here, in `account_wallet.name` (feature `walletNames`): the device keeps no wallet data
(owner decision of 2026-12-12), so a client shows the `name` of the list and changes it with
`POST /v1/wallet/wallets/:id/name`.

The routes belong to the feature `walletManagement` (section "Features"; its switch is in
`src/config/environments/<env>.ts`). While it is off, every route below answers 403 `WalletFeatureDisabled` before the session check and
any other work, so no wallet is created or deleted and no key slot changes through these routes. The wallets an
account created while it was on stay what they are: `POST account`, `POST balance-history`, and the receipts still
answer for their ids (for an `xpub` wallet `POST account` and `POST balance-history` still top up its derived
addresses), `prepare` still spends the coins of a private-key wallet as that wallet, and the sync service keeps their
addresses watched, so no coin is hidden or stranded on the server (CONTRIBUTING.md, "Feature configuration", point 5).
The slots of these wallets still change outside these routes: a password change (section "Password wallet") replaces
the passphrase slot of a private-key wallet it names, a passkey revocation deletes the slots of that passkey, and the
slot routes of section "Imported seeds" change those of a `seed`. What no route serves while it is off is the list
itself: a device that has no copy of a private-key wallet's id, ciphertext, and slots cannot read them then, so it cannot
spend from that wallet or name its passphrase slot in a password change (409 `PassphraseSlotsMismatch`) until the
feature is on again. While it is on, the
checks run in this order: session (401), the plaintext-secret check (400 `PlaintextSecretRefused`), JSON types (400
`BadRequest`), the budget of the account (60 writes and 600 reads per hour and instance: the list and every
candidate check take a read, every other route a write, and a candidate check that adds requests a write on top; 429
`WalletsRateLimited` with `Retry-After`), then the service, which reads and writes only the database of this service. Creating a wallet answers
403 `WalletFamilyDisabled` while the `bitcoin` family is off and 404 `EsploraNotConfigured` for an unknown
`blockchain`. Deletes are `POST` routes, because CORS allows no `DELETE`.

- `GET /v1/wallet/wallets?kind=&blockchain=`: `{ items: [Wallet] }`, the DFX Web Wallet's own wallet (kind and id
  `passkey`) first, then the others by creation time. Both query parameters are optional, and an empty one is no filter: `kind` (`passkey`, `seed`,
  `private-key`, `xpub`, `address`) keeps the wallets of that kind, `blockchain` those whose `blockchains` hold it (a
  wallet without a descriptor or an address yet, such as the own wallet of a new account, holds none). Another `kind` or a repeated
  parameter answers 400 `WalletFilterInvalid`; `blockchain` is checked as on the create routes (403
  `WalletFamilyDisabled`, 404 `EsploraNotConfigured`). The `xpub` wallets are topped up whatever the filter. A
  `Wallet` is `{ id, kind, createdAt, blockchains, watchOnly, spendableScriptTypes, readOnlyReason, syncState,
descriptor, descriptors: [{ descriptorId, blockchain, descriptor, scriptType, scannedAt }], addresses: [{ blockchain,
address, scriptType, descriptor, chain, index, syncing }], secret }`; an `xpub` wallet carries `receive`,
  `receiveMissing`, and `used` in each address as well, and `device` where it can be a device account.
  - `receive` of an `xpub` wallet is its next receive address, `{ index, address }`: chain 0 at the first index after the
    highest one with a transaction, 0 without one. A transaction counts once the sync service has seen it for the account,
    in the mempool or in a block, also at an index whose address another wallet of the account holds; a transaction only
    another account sees does not count. An index another wallet holds is looked for up to 20 indexes after the highest
    used one, and up to the wallet's last address, not beyond: with 24 the highest used index and a transaction at index
    46, which an address wallet holds, the answer is 25, and 47 once one of the indexes 26 to 44 is used too. So "the
    highest index with a transaction" holds within the gap limit, as for every wallet restored from its key. After a payment that was replaced or dropped, or a transaction a reorg removed, the index goes back to the one
    after the highest index still used, whichever wallet of the account holds that. It is null where none can be named, and `receiveMissing` says why
    (null otherwise): `scanning` until the first scan ended, that is until the 20 addresses after the last used one of
    chain 0 were synced for the first time (stored in `account_wallet.scanned_at`; a gap that grows later does not bring
    it back); `address-cap` for a watch-only wallet whose next address the account's cap of requested addresses stops;
    `sync-error` when the sync service could not read an address of the wallet, whatever its index and chain
    and also where another wallet of the account holds it, until it has read it again, or reads one no more for its long history, and while the wallet's network is switched off. Where
    more than one holds, `sync-error` goes before `address-cap`, and that before `scanning`. For a watch-only wallet a failed read of an address
    the account does not see yet counts as unread, as in `syncState`.
  - `used` in each address of an `xpub` wallet: whether the account sees a transaction of it. Other wallets carry none of
    these fields.
  - `device` is `{ bound }` for an `xpub` wallet that can be a device account (section "Hardware wallets"); absent for
    every other one, and while its network is switched off.
  - `spendableScriptTypes` is `["wpkh"]` where `POST prepare` can spend the wallet's coins (the device signs P2WPKH
    inputs only), else empty. For an `xpub` wallet it follows from its key and its proof alone: a bound device account
    answers `["wpkh"]` also while other wallets of the account hold its addresses. `readOnlyReason` is null when every address and
    descriptor of the wallet is P2WPKH, `WatchOnly` for `address` and an `xpub` wallet that is not bound, and `ScriptTypeNotSpendable` when the wallet has addresses or descriptors of
    other script types, whatever their coins: those coins are shown and not spent (the device moves them with another
    wallet until spending of those types is built).
  - The scan of an `xpub` wallet runs in the sync service to its end once the wallet is added, window after window
    behind each used address (docs/sync-service.md, "Gaps of wallets"); no read of the list drives it. Each step sends
    the live event `chain`: the wallet that comes, every address that was synced, every window that is added, and so the
    last address, with which `syncState`, `receive` and `receiveMissing` have their final value. The client reads the
    list on these events and needs no interval. The same holds for a wallet the account's cap of requested addresses
    stopped (`address-cap`): it goes on with such an event once there is room, at once after the removal of a wallet, a
    proof, a descriptor that takes requested addresses over, or a last used address that loses its transactions, which
    shortens the gap, and otherwise at the moment the next request leaves the
    count, 30 days after it was last made. No transaction happens at that moment, so the sync service, which knows it
    beforehand, runs at exactly that time and sends the event with the addresses it adds.
  - `syncState`: `none` (no descriptor and no address yet), `syncing` (a descriptor not scanned, or an address of a
    descriptor or a fixed address not synced; a fixed address counts as synced only once the sync service synced it
    after the account first asked for it, as in `POST account`), `error` (an address of a descriptor, or a visible
    fixed address, that the sync service could not read; a fixed address it refused for its long history, which it
    reads no more, visible or not; or an `xpub` wallet whose missing addresses the account's cap of requested addresses
    stops), or `synced`. For an `xpub` wallet the addresses of its key that another wallet of the account holds count as
    well, as for `receive`.
  - `descriptor` is the account descriptor of an `xpub` wallet, else null. `descriptors` are the registered descriptors
    of the DFX Web Wallet's own wallet and of a `seed`, whose addresses `POST account` reads; a DFX Ultra descriptor (section "DFX
    Ultra") is none of them and is not listed.
  - `addresses` are the fixed addresses of `private-key`, `address`, and `xpub` wallets; `chain` (0 receive, 1 change)
    and `index` are set for an `xpub` wallet, null otherwise.
  - `secret` is `{ payload, slots }` of a `seed` or `private-key` wallet (the format of "Imported seeds"), else null.
  - `name` (only while the feature `walletNames` is on, else the field is absent): the name of an `address` or `xpub`
    wallet, a string of 1 to 64 characters, or null for none; always null for `passkey`, `seed`, and `private-key`.
    The create answers and `POST :id/name` answer the same `Wallet`.
- `POST /v1/wallet/wallets/addresses`: `{ blockchain, addresses: string[1..50], name? }`, P2PKH, P2SH, P2WPKH, P2WSH,
  or P2TR of the blockchain; duplicates (also bech32 in other case) are merged. 201 with the `Wallet`. The addresses
  are requested from the sync service for the account like given addresses of `POST account` (they count toward its
  1000 requested addresses). `name` (feature `walletNames`): the name of the new wallet, checked as for
  `POST :id/name` (400 `WalletNameInvalid`, also for a value that is no string); absent or null for none. While the
  feature is off it is ignored.
- `POST /v1/wallet/wallets/xpub`: `{ blockchain, extendedKey, scriptType?, name? }`; `name` as for an address wallet,
  stored only with a new wallet (the existing wallet of the 200 answer keeps its name). `extendedKey` is an account key
  (depth 3): `xpub`, `ypub`, `zpub` on `Bitcoin`, `tpub`, `upub`, `vpub` on the test networks, with or without its
  origin `[fingerprint/purpose'/coin'/account']`. The script type comes from the purpose of the origin (44 `pkh`,
  49 `sh-wpkh`, 84 `wpkh`, 86 `tr`), else from the version (`ypub`/`upub` `sh-wpkh`, `zpub`/`vpub` `wpkh`), else from
  `scriptType`, else it is `pkh` (BIP-44); every source given must agree. Without origin the descriptor gets the
  fingerprint `00000000` and the account number of the key, whose child number must then be hardened. 201 with the
  `Wallet` and at least its first 20 addresses of each chain, more when the account already sees a used address of the
  key in another wallet (20 unused after it); an address another wallet of the account holds stays with that wallet and
  is added to the `xpub` wallet by the next top-up after that wallet is deleted. When the key is an `xpub` wallet of
  this account on that blockchain with the same account descriptor already, the answer is 200 with that `Wallet` and no
  wallet is added (also when the account is at its limit of wallets), so a device can register its account again and
  check its addresses on the device. The answer is read like the wallet list, so the account's `xpub` wallets are
  topped up to their gap limit first, as on every list. The key with another descriptor (another origin or script
  type), and a key of the DFX Web Wallet's own wallet or an imported seed of the account, still answer 409
  `DescriptorRegisteredInAccount` without data. Only the wallets of the calling account are read: another account's
  `xpub` wallet of the same key is neither found nor told, and the key is added for the caller as a wallet of its own.
- `POST /v1/wallet/wallets/descriptor`: `{ blockchain, descriptor, name? }`, an output descriptor of one account,
  stored as an `xpub` wallet; `name` as for `POST /v1/wallet/wallets/xpub` (stored only with a new wallet). Accepted
  are `wpkh(KEY)`, `tr(KEY)`, `sh(wpkh(KEY))`, and `pkh(KEY)` (at most 300 characters), where
  `KEY` is `[fingerprint/path]xpub.../<0;1>/*`, `.../0/*`, or `.../1/*`: either form watches receive and change (it is
  stored as `<0;1>`). The origin is optional and may name any path (also another purpose, a deeper path, or unhardened
  steps); the key is an `xpub` on `Bitcoin` and a `tpub` on the test networks (no SLIP-132 version inside a
  descriptor), at the depth its origin names, or at depth 3 with a hardened child number without origin. An optional
  `#checksum` must be right. A descriptor without origin or with the account path `purpose'/coin'/account'` of its
  script type and network is stored exactly as `POST /v1/wallet/wallets/xpub` stores its key (without origin: the
  fingerprint `00000000`), so both routes find the same wallet; another origin is kept as it is. Everything else is as
  for `POST /v1/wallet/wallets/xpub`: the body is the `Wallet` itself (no wrapper), with 201 for the new wallet and 200
  for the account's existing `xpub` wallet of the same account descriptor, the same limits, the same top-up, and the same 409s. 400 `DescriptorChecksumInvalid` for a
  wrong checksum; 400 `DescriptorKindNotSupported` for every other kind: multisig (`multi`, `sortedmulti`), `wsh`, `sh`
  of anything but `wpkh`, `combo`, `raw`, `addr`, miniscript, a script tree, a fixed key, more than one key, a hardened
  wildcard, and every range but `/0/*`, `/1/*`, and `<0;1>/*`; 400 `DescriptorInvalid` for anything else (syntax, a key
  of another network, a key not at the depth of its origin, too long).
- `POST /v1/wallet/wallets/xpub/candidates`: `{ blockchain, extendedKey }`, the key as for `POST
/v1/wallet/wallets/xpub`. It answers which script type of the key is in use and stores no wallet. The candidates are
  the script types the key admits: the one its origin's purpose or its version (`ypub`, `zpub`, ...) fixes, else all
  four, in the order `wpkh`, `tr`, `sh-wpkh`, `pkh`. For each, the first 10 receive and 10 change addresses are
  requested for the account like the given addresses of `POST account` (they count toward its 1000 requested
  addresses: 409 `TooManyAddresses`) and answered from one snapshot of the database, 200 with `{ candidates: [{
scriptType, descriptor, state, txCount, balance: { confirmed, unconfirmed, total } }], complete }`: `descriptor` is
  the account descriptor `POST /v1/wallet/wallets/xpub` with that `scriptType` and `POST /v1/wallet/wallets/descriptor`
  store; `state` is `syncing` while one of its addresses is not synced since the account first asked for it, else
  `used` when one of them has a transaction or the sync service refused one for its long history (more than 5000
  history entries: such an address is never synced again and its transactions are not kept, so it counts as used and
  never as `syncing`, whether it was refused before or after the account saw it), else `unused`; `txCount` counts each
  transaction once and `balance` is in satoshis, both from the addresses the account sees, as in `POST account` (for a
  candidate with a refused address they count only what is known, possibly 0). A candidate check leaves its address
  requests on the account, as `POST account` does: they expire by the usual windows and count in the portfolio until
  then. `complete` is false while a candidate is `syncing`: the client waits for the live event `chain` (section "Live
  events"), which reports the end of an address sync, and reads again at once after each one until it is true. A new head
  of an EVM network is the kind `evmHead` and leads to no such read. The
  service demands no pause between these reads; it limits them only by the budget of the account. Budget: each call takes one of the 600 reads in the order above, as the list does, before the service runs
  (429 `WalletsRateLimited` then, with nothing
  parsed, derived, or read). A call that also adds a request of the account (an address it has not asked for within
  the request window and that its own descriptor does not derive, so normally the first call for a key) takes one of
  the 60 writes on top, before anything is requested (429 `WalletsRateLimited` when they are used up, with nothing
  requested); a call that only asks again about addresses the account requested already (the repeated reads while
  `complete` is false) takes the read alone, so these reads never leave `POST /v1/wallet/wallets/xpub` or `POST
/v1/wallet/wallets/descriptor` without writes. 400 `ExtendedKeyInvalid` as for `POST /v1/wallet/wallets/xpub`.
  The request wakes the address job of the sync service with its commit.
- `POST /v1/wallet/wallets/private-key`: `{ id, payload, slots, blockchain, publicKey }`. `id`, `payload`, and `slots`
  follow `POST /v1/wallet/imported-seeds` (the associated data binds the purpose `private-key`); `publicKey` is the
  public key of the private key in hex, 33 bytes compressed or 65 bytes uncompressed. 201 with the `Wallet`.
- `POST /v1/wallet/wallets/:id/slots` and `POST /v1/wallet/wallets/:id/slots/:slotId/delete`: the key slots of a
  `private-key` or `seed` wallet, as for the imported seeds: `passkey-prf` slots, and `passphrase` slots only while
  `passwordWallet` is on (else 400 `SlotKindNotSupported`), so a user whose passkey has no PRF keeps a private key under
  the personal password as well. A password change (section "Password wallet") names every secret of the account with
  a `passphrase` slot, the private-key wallets included.
- `POST /v1/wallet/wallets/:id/name` (feature `walletNames` as well; 403 `WalletFeatureDisabled` while either is off):
  `{ name: string | null }`, the field required (400 `BadRequest` without it or for another JSON type). Sets the name
  of an `address` or `xpub` wallet of the account, or clears it with null; 200 with the `Wallet`. The name is trimmed
  and must then have 1 to 64 characters (Unicode code points) and no control character, else 400 `WalletNameInvalid`;
  like every field it must not look like a secret (400 `PlaintextSecretRefused`). The DFX Web Wallet's own wallet, a `seed`, and a
  `private-key` wallet of the account answer 409 `WalletNameNotSupported`; another account's id answers 404
  `WalletNotFound` like an unknown one. A write of the account's budget.
- `POST /v1/wallet/wallets/:id/device/challenge` and `POST /v1/wallet/wallets/:id/device` (feature `hardwareWallets` as
  well; 403 `WalletFeatureDisabled` while either is off): the proof that binds an `xpub` wallet as a device account,
  section "Hardware wallets".
- `POST /v1/wallet/wallets/:id/delete`: 204. Deletes a wallet of the account with its rows: an `address` or `xpub`
  wallet with its addresses (the account's requests of them stay and expire as usual), a bound `xpub` wallet also with its
  binding and the ownership of its addresses (409 `WalletPaymentPending` while a payment of it is prepared or queued), a `private-key` wallet or a
  `seed` with its ciphertext, slots, addresses, and descriptors (refused while one of its payments is live, as for the
  imported seeds). Another account's id answers like an unknown one.

Balances and history: `POST account` and `POST balance-history` take the id of any wallet of the list but the DFX Web
Wallet's own wallet as `importId` (the own wallet is the answer without `importId`). A `private-key`, `address`, or `xpub` wallet
answers from its fixed addresses of the blockchain (`scriptType` narrows them). A fixed address is answered `syncing`,
with no balance, until the sync service synced it after the account first asked for it, never as a confirmed zero. The
account's request of a fixed address is kept while a wallet holds it: it never expires, never starts again after a
pause, and never counts as a new request against the caps, and the sync service never stops watching the address
(docs/sync-service.md), like the addresses of a descriptor. When the cap stops the top-up of a watch-only `xpub` wallet,
`POST account` and `POST balance-history` of it answer 409 `TooManyAddresses` instead of an answer that would miss
coins.

Spending: `prepare` spends the P2WPKH coins of a `private-key` wallet as that wallet (the payment and its outgoing
transaction carry the wallet's id, and `outgoing` of `POST account` with its `importId` lists them). An address the
account's own descriptor derives spends for that descriptor's wallet. A bound device account spends as its own wallet
(`importId` of `prepare`, section "Hardware wallets"), and `outgoing` of `POST account` with its `importId` lists its
prepared payments as well. The addresses of watch-only wallets have no key
in any wallet of this service and spend for the DFX Web Wallet's own wallet, as every other requested address, so a watch-only
wallet never blocks a payment of the wallet that holds the key (the client offers no payment from a watch-only
wallet). An address is in at most one `private-key`, `address`, or `xpub` wallet of an account, and a `private-key`
wallet is refused an address the DFX Web Wallet's own wallet or an imported seed of the account derives by its own descriptor. An
earlier signed spend of the account from the address does not refuse it (it proves only that the account holds the
key; a `private-key` wallet that spent, was deleted, and is imported again keeps its addresses), and such an address
then spends for the `private-key` wallet. The list never tells anything about another account, so a `private-key`
wallet whose address another account owns (`btc_address_owner`) or derives by its descriptor is still listed with
`spendableScriptTypes` `["wpkh"]`, while `prepare` refuses its coins with 409 `AccountSyncPending`, as it refuses every
address an account may not spend from (section "`POST prepare`"). When an own descriptor of the account derives an address of a
`private-key` wallet later (the DFX Web Wallet's own wallet or a seed registered after the private key), the address belongs to
that descriptor's wallet, where it also spends: the `private-key` wallet no longer lists it, and its account view and
balance history leave it out.

Limits: 20 watch-only wallets (`xpub` and `address`) and 20 `private-key` wallets per account, over all blockchains;
the slots and sizes of the imported seeds.

Errors:

- 400 `PlaintextSecretRefused`: a string of the body (keys and values at any depth, the ciphertexts and slots
  included), of the path, or of the query is or contains a WIF key or a private extended key (`xprv`, `tprv`, `zprv`, ... of any
  version, also with an origin or inside a descriptor), holds a mnemonic (12 or more words of letters in a row, whatever
  separates them, also numbered, with a label, or spread over the entries of a list or of an object with index keys; a
  word is in lower case, capitalised, or in capitals, or of a script without case), or is 32 bytes (a private key) or
  64 bytes (a BIP-39 seed) in hex, or a field is named like a secret (`password`, `mnemonic`, `privateKey`, `seed`, ...,
  also inside a longer name such as `newPassword`), or the body is nested deeper than 8 levels or needs more than 256
  base58 decodes. Nothing of the request is stored. The password wallet uses the same detector (section "Password
  wallet").
- 400 `BadRequest`: a field of the wrong JSON type (including `null`).
- 400 `AddressInvalid`, 400 `ExtendedKeyInvalid`, 400 `PublicKeyInvalid`, 400 `WalletFilterInvalid`, 400
  `DescriptorInvalid`, 400 `DescriptorChecksumInvalid`, 400 `DescriptorKindNotSupported`, 400 `WalletNameInvalid`.
- 400 `EncryptedSecretInvalid`, 400 `SlotKindNotSupported`, 400 `CredentialNotOwned`: as for the imported seeds.
- 403 `WalletFeatureDisabled`, 403 `WalletFamilyDisabled`; 404 `EsploraNotConfigured`.
- 404 `WalletNotFound`: no wallet of this account with that id (also another account's id). 404 `SlotNotFound`.
- 409 `TooManyWallets`, 409 `TooManyAddresses` (as for `POST account`), 409 `AddressInOtherWallet`, 409
  `DescriptorRegisteredInAccount` (the key is the DFX Web Wallet's own wallet, an imported seed, or an `xpub` wallet with another
  account descriptor of the account on that blockchain already; the same descriptor answers 200 with that wallet), 409 `EncryptedSecretIdTaken`, 409 `SlotExists`, 409 `TooManySlots`, 409
  `LastSlot`, 409 `WalletPaymentPending`, 409 `PasskeyWalletNotRemovable`, 409 `WalletNameNotSupported`.
- 400 `ProofInvalid`, 409 `WalletNotDeviceAccount`, 429 `ProofRateLimited`, 503 `SpendLockBusy`: the proof of a device
  account.
- 429 `WalletsRateLimited`.

## Wallet settings

The settings of a wallet account are stored here, not on the device (owner decision of 2026-12-12: the device keeps no
wallet data): its display currency, its expert mode, and its network mode. They belong to the account of the session
(`walletAccountId`), never to a device or a session. An account that never changed them, and a row stored before a
field existed, has the defaults: `CHF`, no expert mode, `mainnet`. The table is `wallet_account_setting` (migrations
`1799170000000-WalletSettingsNames` and `1799284000000-WalletExpertNetworkMode`), one row per account, written on the
first change and deleted with its account. Its check `CHK_wallet_account_setting_network_mode_expert` holds `testnet`
to the expert mode: no row is ever in the testnet mode without the expert mode.

The routes belong to the feature `walletSettings` (section "Features"; its switch is in
`src/config/environments/<env>.ts`). While it is off, both answer 403 `WalletFeatureDisabled` before the session check
and any other work. While it is on, the checks run in this order: session (401), the fields of a change (400
`BadRequest`), the budget of the account (60 changes and 600 reads per hour and instance; 429
`WalletSettingsRateLimited` with `Retry-After`), then the service, which reads and writes only the database of this
service. The answers carry `Cache-Control: no-store`. A change is a `POST`, as every change of this service.

- `GET /v1/wallet/settings`: 200 `{ currency: 'CHF' | 'EUR' | 'USD', expertMode: boolean, networkMode: 'mainnet' |
'testnet' }`.
- `POST /v1/wallet/settings`: any non-empty subset of `{ currency, expertMode, networkMode }`; answers 200 with all
  settings after the change, in the shape of `GET`.
  - Only the fields the change names change; the others keep their stored value (their default for an account without
    a row). One SQL statement writes the change: it reads no value beforehand and changes the fields of the row it
    locks, so two concurrent changes of different fields (the currency on one device, the expert mode on another) both
    stay.
  - `expertMode: false` also puts the network mode back to `mainnet` in the same statement (unless the change names
    `networkMode` itself): leaving the expert mode always leaves testnet.
  - `networkMode: 'testnet'` needs the expert mode: on already, or turned on in the same change. Otherwise 400
    `NetworkModeRequiresExpertMode` and nothing is stored; the check of the table decides it in the same statement,
    also against a concurrent change that turns the expert mode off.
  - The service answers 400, in this order: `BadRequest` for a field that is no setting (any other field, also next to
    valid ones; `message` names it, never its value) or a body that is no JSON object; `SettingsEmpty` for a change
    without any of the three fields; `CurrencyInvalid` unless `currency` is exactly `CHF`, `EUR`, or `USD`;
    `ExpertModeInvalid` unless `expertMode` is `true` or `false`; `NetworkModeInvalid` unless `networkMode` is exactly
    `mainnet` or `testnet`; then `NetworkModeRequiresExpertMode`. A wrong JSON type or `null` gets the code of its
    field (for example `{ currency: 1 }` 400 `CurrencyInvalid`).

`networkMode` is what the wallet shows: on `testnet` it uses the test network of section "Bitcoin networks"
(`BitcoinMutinynet`), on `mainnet` Bitcoin mainnet. The setting changes no route of this service; it is the account's
choice that every device of the account reads. The testnet mode can be used only while `BitcoinMutinynet` is `true` in
`networks` of `GET /v1/wallet/config` (section "Wallet networks"); otherwise its routes answer 403
`WalletNetworkDisabled`, and the setting itself is still stored.
A password account gets these settings exactly as a PRF account does: they need no key.

## Contacts

The contact book of a wallet account: recipients saved under a name, each with one or more addresses the wallet can pay
again and again. It belongs to the account of the session (`walletAccountId`), so every device of the account has it,
and it is deleted with the account. A password account gets it exactly as a PRF account does: it needs no key. The
tables are `wallet_contact` and `wallet_contact_address` (migration `1799492160000-WalletContacts`).

Every change of the contact book reaches the open wallets of the account as the live event `contacts` (section "Live
events"; migration `1799561300000-ContactLiveEvents`): a contact created, changed or deleted on one device is known to
the others when the write is committed, and they read the list again. The event names the account only. A change or a
deletion that names a `version` sends it exactly when it writes: not when it is refused with `ContactChanged`, and not
when a repeated change finds the contact as asked and writes nothing. `features.contactEvents` of
`GET /v1/wallet/config` is the constant signal, always `true` (section "Features"), by which a client knows that this
service sends the event; the stream itself follows the switch `liveUpdates`.

Names and addresses are stored readable, because this service checks them. They are personal data of third parties: no
log, error text, diagnostic, URL or outbound request carries them. The one answer beside the contacts themselves that
names one is `ContactAddressDuplicate`, which gives the existing contact to its own account.

There is no switch: the routes work in every environment. `features.contacts` of `GET /v1/wallet/config` is a constant
signal, always `true` (section "Features"), by which a client knows that this service has them.

The checks run in this order: session (401), a recovery phrase or a private key anywhere in the request (400
`PlaintextSecretRefused`, section "Wallets"), the fields of a write (400 `BadRequest` for an unknown one), the budget of
the account (300 writes and 600 reads per hour and instance; 429 `ContactsRateLimited` with `Retry-After`), the id (404
`ContactNotFound`), the name, the addresses in their order, then the database. The first refusal answers. The answers
carry `Cache-Control: no-store`. The routes read and write only the database of this service.

- `GET /v1/wallet/contacts`: 200 `{ contacts: Contact[], limits: { contacts: 500, addressesPerContact: 10,
nameLength: 64 } }`, ordered by name without regard to case, then by id.
- `POST /v1/wallet/contacts` with `{ name, addresses: [{ address }] }`: 201 `Contact`.
- `POST /v1/wallet/contacts/:id` with a non-empty subset of `{ name, addresses }`: 200 `Contact` after the change.
  `addresses` replaces the whole list; an address the contact had already keeps its id and its `created`. A body
  without either field answers 400 `BadRequest`. The body may also name `version`, the `version` of the contact the
  change was made from (a text of 1 to 64 characters, else 400 `BadRequest`). The change is then made only while the
  contact still has that version. When another change came first, nothing is written and the answer is 409
  `ContactChanged`; the client reads the list again and lets the user decide. When the contact already has every value
  the body names, the answer is 200 with the contact as it is, so a request repeated after a lost answer succeeds. A
  change without `version` is made whatever the contact is now, and the later of two such changes of a field wins.
- `POST /v1/wallet/contacts/:id/delete`: 204; 404 `ContactNotFound` when the contact is gone already. The contact is
  deleted whatever it is now. The request takes no body, and an empty one counts as none; a body that names a field
  answers 400 `BadRequest`, so a `version` sent to this path is never dropped without a word.
- `POST /v1/wallet/contacts/:id/delete-unchanged` with `{ version }`, the `version` of the contact the user decided to
  delete (a text of 1 to 64 characters; without it, or with another field, 400 `BadRequest`): 204. The contact is
  deleted only while it still has that version. When a change came first, nothing is deleted and the answer is 409
  `ContactChanged`; the client shows the contact as it is now and asks again. A deletion repeated after a lost answer
  finds no contact and answers 404 `ContactNotFound`. The condition has a path of its own because a version of this
  service before it takes no body on `/delete` and would delete the changed contact: while instances of both versions
  answer, as in a rolling deployment or after a rollback, the older one has no route for this path and answers 404
  with the `code` `HttpError`, not `ContactNotFound`, and nothing is deleted. A client never repeats a refused conditional deletion
  on `/delete`; it reads the list again and lets the user decide.

A `Contact` is `{ id, name, version, addresses, created, updated }` (ISO 8601 times), and each of its addresses `{ id,
address, kind, family, network, usable, reason?, created }`:

- `version` is an opaque text computed from the name and the addresses in their order: it is another one whenever one
  of them is another one, and the same again for a contact that is changed back. It is not stored.

- `address` is the canonical form, exactly what the send routes and `POST /v1/wallet/destination` take and what the send
  routes store for a payment to a Bitcoin or a Spark address. A payment to a Lightning address stores the invoice of its
  server instead; a lookup of a listed DFX host (`lnurl_lookup`) stores the address in this form.
- `id` and `created` belong to this address: both stay when the contact gets another name or another list that names the
  address again. Another address is a new entry with a new `id` and a new `created`.
- `kind` is `bitcoinAddress` (`family` `bitcoin`), `sparkAddress` or `lightningAddress` (both `spark`). An address is
  read with the readers of the destination check (section "Destination"). A Lightning address is checked by its form and
  its host only and never looked up.
- `network` is the wallet network it was saved for, an id of section "Wallet networks". An address is taken when it is
  valid on a network that is on here, in the mainnet or the testnet mode. The test networks share their addresses, so
  such an address gets the first of `BitcoinMutinynet`, `BitcoinTestnet4` and `BitcoinRegtest` that it is valid on and
  that is on. A Lightning address also needs the lookup `lnurl`, without which the wallet pays none.
- `usable` says whether the account can pay the address now. `reason` is present exactly while it is `false`:
  `unsupported` when the network or the kind is off here, else `otherNetwork` when the address belongs to the other
  network mode (section "Wallet settings"; `mainnet` while the feature `walletSettings` is off). Such an address stays
  in the list.

Every write of an account is one transaction under an advisory lock of that account, so concurrent requests pass no
limit and store no address twice; the constraints of the tables hold the same (one row per address and account, ten
positions per contact). The comparison of a `version` runs under the same lock, so no other change of the account comes
between it and the write or the deletion. A refused write changes nothing.

Errors, each with a `userMessage` except `BadRequest` and `PlaintextSecretRefused`; one about a single address has
`index`, its position in `addresses`:

- 400 `ContactNameInvalid`: not a text of 1 to 64 characters after trimming, or one with a control character.
- 400 `ContactAddressesInvalid`: `addresses` is missing, no list or empty, or an entry is not exactly `{ address }` with
  a text (then with `index`). 400 `ContactAddressLimit`: more than 10 addresses.
- 400 `ContactAddressUnrecognized`: no address the wallet knows.
- 400 `ContactAddressNotReusable`: an invoice, an LNURL, a DFX payment link, or a `bitcoin:` URI with parameters. A
  `bitcoin:` URI of the address alone is taken as that address.
- 400 `ContactAddressUnsupported`: an address of a kind or network this environment does not pay.
- 409 `ContactAddressDuplicate`: another contact of the account has the address, with `contact: { id, name }`, or the
  request names it twice, without `contact`. 409 `ContactLimit`: the account has 500 contacts.
- 409 `ContactChanged`: the change or the deletion names a `version` and the contact is another one by now.
- 404 `ContactNotFound`: no contact of the account has the id; a contact of another account answers the same.

## Waystone regtest experiment

An experiment for the DFX Web Wallet on the Waystone test network. Its standard (the drafts, the rules version, the chain,
the outputs, keys and signatures, the wallet profile) is defined by waystoneinfo/waystone.info alone, on
<https://waystone.info/standard/>; this service follows it. The contract of the live path (requests, answers and codes)
is in [docs/waystone-rules.md](docs/waystone-rules.md). **The drafts are not active Bitcoin consensus on any network and the
test coins have no value.** Nothing of it reaches a network with real value. `prepare` and
`verify` compute in the process: their spend is synthetic and never broadcast, and they store nothing. The live path
(below) uses a patched regtest node through the sync service. The routes need no key of the account and no secret, so a
password account gets exactly what a PRF account gets.

The routes belong to the feature `waystoneRegtest` (section "Features"; its switch is in
`src/config/environments/<env>.ts`). While it is off, both answer 403 `WalletFeatureDisabled` before the session check
and any other work. While it is on, the checks run in this order: session (401), JSON types (400 `BadRequest`), the
budget of the account (60 `prepare` and 600 `verify` per hour and instance; 429 `WaystoneRateLimited` with
`retryAfter`, the same whole seconds in the body and as `Retry-After`), the network (403 `WaystoneRegtestUnavailable`
in an environment that is none of `prd`, `stg`, `dev` and `loc`), then the computation in the process: no table
is read or written and no other service is reached (docs/architecture-rule.md). The answers carry
`Cache-Control: no-store`.

Both routes follow the standard and are tested against every published vector of the secp521r1 draft and against vectors
made with the reference implementations (`test/waystone/vectors/README.md`).

- `POST /v1/wallet/waystone/regtest/prepare`: `{ publicKey }`, a whole public key of one of the key types of the standard
  in lower-case hex, else 400 `WaystonePublicKeyInvalid`. Every part must be usable: a point of its curve, and a SHRINCS
  key whose stateless root is not zero. Answers 200 with a two-leaf P2MR output of the key and a synthetic spend of it:

  - the `leaves`, in this order: leaf 0 `<public key> OP_CHECKSIG`, leaf 1 `029000b275`
    (`144 OP_CHECKSEQUENCEVERIFY OP_DROP`) and leaf 0. The key is one shortest push. Each leaf comes with its leaf
    version, its leaf hash and its control block;
  - `output`: the Merkle root, the scriptPubKey and the address;
  - `spend`: a version 2 transaction with lock time 0 and one input (sequence `0xfffffffd`, empty scriptSig) that
    spends output 0 of the synthetic previous transaction `SHA256("dfx.swiss/waystone-regtest/synthetic-prevout/v1" ||
root)` (internal byte order), 100000 sats to the P2MR scriptPubKey; its outputs are 99000 sats to the same
    scriptPubKey and 0 sats to `6a1f` with the UTF-8 text `dfx-waystone-regtest-experiment`. `sigHash` is what the first
    scheme of the key signs for leaf 0 with `hashType` 1 (SIGHASH_ALL) and without annex;
  - `network` `regtest`, `blockchain` `BitcoinRegtest`, `broadcast` `false`, `rulesVersion` 3, `sources` (the drafts of
    the standard with their commits, a copy), and `unsupported`: what the experiment does not implement, each part with
    its reason (`generalScripts` and `consensus`).

  The same key gives the same answer.

- `POST /v1/wallet/waystone/regtest/verify`: `{ unsignedTx, prevouts: [{ amountSats, scriptPubKey }], inputIndex,
witness: [hex], annexes?: [hex | null] }` checks the witness of input `inputIndex`. The transaction has no witness data
  and at most 100000 bytes and 8 inputs, one previous output per input (an integer amount of at most 21 million BTC, a
  script of at most 10000 bytes), at most 16 witness elements, none longer than the standard allows; hex in
  either case. `annexes` has one entry per input: the annex of another input that spends a P2MR output, else null;
  without it no other input has one. The annex of the checked input is in its witness. Anything else is
  400 `WaystoneRequestInvalid`. Answers 200 `{ valid, error?, leafVersion?, merkleRoot? }`, the last two once the control
  block has a valid size. The rules are those of the standard; `error` names the first one that fails, in this order:
  - the output: it is no P2MR output (`not-p2mr-output`), the witness is empty (`empty-witness`) or too short, without
    or with an annex (`fewer-than-two-witness-elements`, `annex-with-fewer-than-two-remaining-elements`), the control
    block has no valid size (`invalid-control-block-size`), or the path leads to another root
    (`witness-program-mismatch`);
  - what the experiment does not judge fails closed, also where the standard lets a spend succeed for later upgrades: an
    undefined leaf version (`unsupported-leaf-version`), a script other than exactly one push and `OP_CHECKSIG`
    (`unsupported-script`) and an undefined key type (`unsupported-key-type`);
  - the signature: none or an empty one (`missing-signature`), more than one element (`unexpected-stack-size`), a key
    without the size of its type (`invalid-public-key-size`), an undefined hash type or SIGHASH_SINGLE without an output
    at the input's index (`invalid-hash-type`), or a scheme of the key that does not verify (`invalid-signature`).

### Live regtest path

The live path lets the device fund an address on a patched regtest node that enforces the rules of the standard, and spend
from it. It is regtest play money only. In the isolated mode the node mines every block itself, nothing reaches another
node or network, and nothing here is consensus, relay or broadcast support; the shared mode (below) reads the shared
Waystone test network and hands payments to its block producer. The routes read and write only the database of this
service; only the sync service talks to the node (docs/sync-service.md, "Waystone regtest node";
docs/architecture-rule.md). The routes need no key of the account and no secret, so a password account gets exactly what
a PRF account gets. Every answer with status 200 carries `rulesVersion: 3` (section "Rules generations"), which the
answers below leave out.

In the isolated mode it is on only on `dev` and `loc`, never on `stg` or `prd` (logged, 503 `WaystoneNodeUnavailable`,
no sync job), and only while the feature `waystoneRegtest` is on, the mode is `isolated` (named, or unset on
`loc`) and both of these variables are set, for wallet-api and the sync service alike; the node is always on
`127.0.0.1` (there is no host or URL variable):

- `WAYSTONE_REGTEST_NODE_RPC_PORT`: the RPC port of the node, an integer from 1 to 65535.
- `WAYSTONE_REGTEST_NODE_COOKIE_PATH`: the cookie file of the node, read by the sync service for every call.
- `WAYSTONE_REGTEST_EXPLORER_URL` (optional): answered as `explorerUrl` only when it is exactly
  `http://127.0.0.1:<port>/`; any other value is ignored and logged.

The checks run in this order: the feature (403 `WalletFeatureDisabled`), the session (401), the JSON types (400
`BadRequest`), the budget of the account (120 writes and 600 reads of the live routes per hour and instance; 429
`WaystoneRateLimited` with `retryAfter`, the same whole seconds in the body and as `Retry-After`), the network (403
`WaystoneRegtestUnavailable` in an environment that is none of `prd`, `stg`, `dev` and `loc`), the node (503
`WaystoneNodeUnavailable` without the two variables, and, on every route but `account`, while the sync service has not
seen the node usable within the last minute), on `address` and `prepare` the `rulesVersion` of the request (503
`WaystoneNodeUnavailable` unless it is the JSON number 3), then the route. The node is usable while it
names the chain, the rules version and the genesis block of the standard; the sync service checks it before every run. The answers carry `Cache-Control: no-store`.

Every route that writes (`address`, `faucet`, `prepare`, `submit`) looks at the node a second time in its transaction,
under its locks: a node that became unavailable during the wait for a lock or the check of the signatures answers 503
`WaystoneNodeUnavailable` as well, and nothing is changed, also no confirmation used. `prepare` and `submit` read the
height of the node and the coins in one statement, `address` so the height and the grant it answers, and `account` reads
all it answers in one snapshot, so nothing is judged or shown with the height of another chain. A new address, grant, faucet
request or payment wakes the sync service in the same transaction (docs/sync-service.md, "Events of the Waystone jobs"),
and every change of what `account` answers reaches the open app as an event of the kind `chain` (section "Live events").

- `POST /v1/wallet/waystone/regtest/live/address`: `{ rulesVersion: 3, keyType, publicKey, address, stableAddress? }`
  stores the one live address of the account (a new one replaces a disposable one) and answers 200
  `{ address, scriptPubKey, keyType, welcomeGrant }`. `stableAddress` and `welcomeGrant` belong to the shared mode
  (section "Welcome grant"): a stable address is not replaced (409 `WaystoneStableAddressLocked` for any other
  registration of the account, in every mode), except once when it is of an earlier rules generation (section "Rules
  generations"), and `welcomeGrant` is null outside the shared mode and while the grant is off. `keyType` is
  `secp256k1+secp521r1+shrincs`, the only one (section "The key"); `secp521r1` and `secp256k1+secp521r1` answer 400
  `WaystoneKeyTypeRetired` and any other name 400 `WaystonePublicKeyInvalid`. `publicKey` is the whole public
  key in lower-case hex, else 400 `WaystonePublicKeyInvalid`. The service computes the output itself; another `address`
  is 400 `WaystoneAddressMismatch`.
- `POST /v1/wallet/waystone/regtest/live/faucet`: `{}` queues a request for coins to the live address (409
  `WaystoneAddressMissing` without one) and answers 200 `{ requestId, status: 'queued' }`. At most 2 requests per
  account and 20 of all accounts per hour, else 429 `WaystoneFaucetLimited` with `Retry-After` (and `retryAfter`). The
  sync service pays it with `generatetoaddress(1, address)` and then mines blocks to a burn address of this mode
  (one leaf `OP_TRUE`) until the coinbase output is mature; the request becomes `paid` (txid, block hash, height) or
  `failed` with the node's reason when it refuses the address, or with `subsidy exhausted, reset the regtest chain` once the coinbase
  subsidy has halved to nothing. A request is never paid twice: the tip
  before its payout and the block of the payout are recorded, and a retry reads that block or finds the payout in the
  blocks after that tip before it mines (docs/sync-service.md, "Waystone regtest node"). One block pays one request,
  and the request is `paid` only while that block is on the best chain with its coinbase mature; when the block leaves
  the chain before, the request stays `queued` and gets another payout.
- `GET /v1/wallet/waystone/regtest/live/account`: 200 `{ address, keyType, balanceSats, balanceStale, balanceSyncedAt, utxos: [{ txid, vout,
amountSats, height, confirmations }], faucet: { available, remaining, nextAt, requests: [...] }, payments: [{ id, txid,
status, amountSats, feeSats, blockHash, height, confirmations, reason, createdAt }], incoming: [...], welcomeGrant,
node: { status, height }, explorerUrl, mode }` from the database: the UTXOs of the live address as the sync service
  last scanned them (`scantxoutset` of the stored scripts), the last 20 faucet requests and payments, and the state of
  the node. `faucet.remaining` is that of this answer: requests of other accounts lower it too and send this account no
  event, so `POST live/faucet` decides. `faucet.available` is true and `mode` is `isolated` here, `incoming` is empty (the isolated mode records
  none) and `welcomeGrant` null (shared mode below). Every payment and faucet request carries the `rulesVersion` of its
  row; one of an earlier generation is history, with 0 confirmations.
  `balanceStale` is `true` while `balanceSats` and `utxos` may be old, so they can still count coins that a `confirmed`
  payment spent or miss coins that came in: the last scan of the live addresses was missed (the node was busy or slow),
  the last one that got through is more than 60 seconds old, there was none yet, no scan has read this address yet or
  the last one had to leave it out (its own outputs are more than one answer of the node takes, or all live addresses
  together have more than the 400000 outputs a scan keeps and it is one of those with the most), or `node.status` is `unavailable`. Show such a balance as not up to date, never as the current one. It is `false` again
  after the next scan that gets through, and without an address. `balanceSyncedAt` is when the last scan got through
  (ISO 8601), or null without one, without an address, or while no scan has read this address. A missed scan alone
  closes no route: `node.status` stays `ok`, and `address`, `prepare` and `submit` go on.
  - A scan reads the addresses that were registered when it chose them. An address registered after that is in no
    answer of that scan, so it has no outputs stored and no scan behind that, although the scan of all live addresses
    got through: its balance is stale until a scan has read it, which the sync service records per registration
    (`waystone_address_scan`, migration `1799561400000-WaystoneAddressScan`). Another address of the account, and the
    same address registered again after another one, is a new registration without that proof.
  - A time in the future of the database clock is no scan and no check of the node: after the clock was set back, a
    sync service that has stopped never counts as current for longer than the 60 seconds.
  - The answer is read from one snapshot of the database, so it holds everything a run of the sync service wrote (the
    outputs, the proof and how its scan ended) or nothing of that run.
  - Every change of `balanceStale` that the sync service causes is pushed as `chain` over `GET /v1/wallet/events`
    (section "Live events") in the transaction that causes it: a scan that is missed after one that got through, one
    that gets through again, the first scan that reads an address, and the node that becomes unavailable or available.
    A full run that is rolled back counts as a missed scan. A short run, which an event starts between two full ones,
    scans at most new addresses, so one that is rolled back counts as none.
  - Two things come without an event: a scan that ends like the one before, which only makes `balanceSyncedAt` newer, and
    the age of the last scan, because a sync service that has stopped sends nothing. So a client that keeps an answer
    with `balanceStale` `false` open reads `account` once 60 seconds after it got that answer, and shows what the new one
    says: with a sync service that runs it is current, and the 60 seconds count again from it; else it has `balanceStale`
    `true`, and the next event tells when that ends. The client measures the time that has passed on its own device and
    never compares `balanceSyncedAt` with its own clock, which may be ahead: every answer would look old at once, and it
    would read in a loop. (The `Date` header is no help: a page of another origin cannot read it.) So the balance of a sync
    service that has stopped is shown as current for at most about two minutes after the last scan. The age alone is no
    reason to show a balance as stale.
- `POST /v1/wallet/waystone/regtest/live/prepare`: `{ rulesVersion: 3, destination, amountSats }`, a P2MR address of
  the network (`bcrt1z...`, else 400 `WaystoneDestinationInvalid`) and a whole number of sats between 1000 sats and 21 million BTC
  (else 400 `WaystoneAmountInvalid`). It spends
  the confirmed UTXOs of the live address, largest first, at most 8, without immature coinbase
  outputs, pays the fee (section "The key") and the change back to the live
  address, and answers 200 `{ prepareId,
unsignedTx, prevouts, inputs: [{ index, leafScript, controlBlock }], hashType: 1, keyVersion, feeSats, changeSats,
expiresAt }` (`keyVersion` is the key type byte). Its UTXOs are held for 10 minutes or, once submitted, until the
  payment is rejected. 409 `WaystoneAddressMissing` without a live address, 409 `WaystoneUtxoLocked` when only held
  UTXOs would be enough, 422 `WaystoneInsufficientFunds` otherwise.
- `POST /v1/wallet/waystone/regtest/live/submit`: `{ prepareId, signedTx, confirmation? }` queues the signed payment
  once and answers 200 `{ paymentId, txid, status: 'queued' }`. `confirmation` is needed only for a payment of a stable
  address while `transactionPasskeyConfirmation` is on (section "Welcome grant": 403
  `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`, checked after the 409 of a second submit),
  and ignored otherwise. 404 `WaystonePrepareNotFound` for a prepare of another account or none,
  409 `WaystonePrepareUsed` for a second submit, 410 `WaystonePrepareExpired` after 10 minutes, 400
  `WaystoneRequestInvalid` for a transaction that cannot be read, 400 `WaystoneTransactionMismatch` when the
  transaction without its witnesses is not the prepared one, 400 `WaystoneWitnessInvalid` unless every witness is
  exactly `[signature, leafScript, controlBlock]` of the prepared leaf with a signature whose three parts are all valid
  (section "The key"), and 409 `WaystonePrepareStale` for a prepare of an earlier key or rules generation, and for one
  whose coins are not all there any more: under the locks every input must still be an unspent output of generation 3 as
  it was prepared, a coinbase output must still be mature at the node's current height (a
  reorganisation may shorten the chain), and no other queued or confirmed payment may spend it. Such a refusal queues nothing and leaves the
  confirmation and the prepare as they were; the app starts a new payment. The sync
  service mines the transaction alone into a block with `generateblock` (no mempool), and the payment becomes
  `confirmed` (block hash, height) or `rejected` with the node's reason when that lies in the transaction itself, for
  example `block-script-verify-flag-failed`; while the node cannot be reached, or its answer
  leaves open whether the payment was mined, it stays `queued`, and a payment found in a block is never `rejected`. It
  also stays `queued` while the chain lacks its input or the input is immature: a fork under way may be the reason.
  When its block leaves the best chain, a `confirmed` payment is `queued` again and looked for, or mined, on the new one.
  A submit and a prepare of an account run one after the other, and the expiry is judged at the time of the check, so
  a submit at the expiry and a prepare of the same UTXOs never both succeed.

#### Shared mode

Everything above is the isolated mode (`WAYSTONE_REGTEST_MODE=isolated`; unset or empty means `isolated` only on
`loc`, the environment of the harnesses). On every other environment the mode must be named: unset there turns the live
path off (logged, 503 `WaystoneNodeUnavailable`, no sync job), so the switch `waystoneRegtest` alone connects no node.
The shared mode
(`WAYSTONE_REGTEST_MODE=shared`) connects the same routes to the shared Waystone test network (explorer
`https://waystone.info/`), whose rules and chain parameters the [Waystone standard](https://waystone.info/standard/) defines. It is an
explicit opt-in on every environment (`prd`, `stg`, `dev`, `loc`) and the only mode of `stg` and `prd`. All of them reach
the one test network, each with a node login, a submission token and a reserve key of its own; its coins have no value.
They are in tables of their own (`waystone_*`) that no balance, history, price or limit of another network reads; the
portfolio takes their balance only as a test value, through a source of its own (section "Portfolio"). A `bcrt1z` address is a destination on no other network. Any other value of
`WAYSTONE_REGTEST_MODE` turns the live path off (logged, 503 `WaystoneNodeUnavailable`, no sync job).

- wallet-api needs only `WAYSTONE_REGTEST_MODE=shared` (and the feature `waystoneRegtest`): it never talks to the node
  or the producer; whether a route may go on is decided by the node state the sync service writes, as above.
- The sync service needs four more variables; the node and the queue are always on `127.0.0.1`, the loopback end of an
  authenticated private tunnel (there is no host or URL variable):
  - `WAYSTONE_SHARED_NODE_RPC_PORT` (1 to 65535) and `WAYSTONE_SHARED_NODE_COOKIE_PATH`: the node's RPC and a file
    with the sync service's own login, `user:password` (the form of a cookie file), read for every call. The login is
    meant to be limited by the node's `rpcwhitelist` to the methods the sync service calls (docs/sync-service.md, "Shared
    mode"), among them `waitfornewblock`, without which no new block and no reorg is announced.
  - `WAYSTONE_SHARED_SUBMIT_PORT` (1 to 65535) and `WAYSTONE_SHARED_SUBMIT_TOKEN_PATH`: the private submission queue
    of the block producer and a file (0600) with its bearer token, read for every call.
  - The isolated variables are never read in the shared mode, and the shared ones never in the isolated mode.
- `WAYSTONE_REGTEST_EXPLORER_URL` is answered only when it is exactly `https://waystone.info/`; any other value is
  ignored and logged.
- No faucet: `POST live/faucet` answers 403 `WaystoneFaucetUnavailable` (after the budget and the regtest check, without
  looking at the node), the account answers `faucet.available` false (true in the isolated mode) and
  `faucet.remaining` 0, and the sync service fails a queued request with
  `the shared network has no faucet`. The operator funds a test address privately (one producer coinbase to it); the
  account shows the UTXO, and `prepare` spends it once it is mature.
- The account answer carries `mode` (`isolated` or `shared`) in both modes.
- Payments: `submit` queues the signed payment as in the isolated mode. The sync service never mines and never relays
  through the node's mempool, which takes no spend of a P2MR output: it hands the signed transaction to the producer's queue (`POST /v1/submit` with `{ hex }`, idempotent by
  txid; `GET /v1/submit/<txid>`). A payment becomes `confirmed` only when its txid is in a block of the node's best
  chain that the sync service read; the queue's `mined` is never taken as a confirmation. It becomes `rejected` with
  the queue's reason (or `submission refused: <code>` when the queue refuses the transaction itself, naming one of its codes)
  only after the sync service has read every block up to the node's tip; a block of the best chain that holds it after
  all (after a reorg) still makes it `confirmed`. A 429 of the queue is honoured with its
  `Retry-After`. Details:
  docs/sync-service.md, "Waystone regtest node".
- Wallet to wallet: `prepare` takes any `bcrt1z` address, also the live address of another account, so two wallets
  pay each other on the shared network. The account answer lists, besides `payments` (each with `amountSats`,
  `feeSats` and `confirmations`), `incoming`: the outputs to the live address in the blocks of the best chain the sync
  service scanned, newest first, at most 20, each `{ txid, vout, amountSats, height, confirmations, kind }` with
  `kind` `welcomeGrant`, `change` (of an own payment) or `received`. An output in a block that leaves the best chain
  leaves the list with it. The isolated mode records no incoming outputs.

#### Welcome grant

The shared mode pays each wallet account that opens Waystone, new or existing, one real, confirmed grant of exactly
10000 sats on the shared Waystone test network, once, with no action of the user to claim it and no public faucet
(feature `waystoneWelcomeGrant`, its switch in `src/config/environments/<env>.ts`). It is test money of the shared test
network only: there is no grant in the isolated mode or with the switch off.

The stable address. `POST live/address` takes the optional `stableAddress` (boolean): `true` says that the key is the
wallet's stable live key (the same on every unlock and device), not a disposable key of one run. It is honoured only
in the shared mode; in the isolated mode it is ignored. The shared mode takes only a stable address (400
`WaystoneStableAddressRequired` without `stableAddress: true`); in the isolated mode, where the opt-in is ignored,
every address is disposable. A stable address is fixed:

- a later registration of the same stable address (`stableAddress: true`, the same key) changes nothing (the wallet
  opened again, another unlock, another device);
- any other registration of the account, a disposable one or another key, answers 409 `WaystoneStableAddressLocked`,
  in every mode, so no registration replaces a funded stable address or the confirmation its payments need. The one
  exception is a stable address of an earlier rules generation, which is replaced once (section "Rules generations");
- the coins belong to the address, not to an account: while any account holds an address as stable, no account
  registers it as disposable (409 `WaystoneStableAddressLocked`; two accounts of one seed may both hold it as stable,
  as one wallet), and every payment that spends it needs the transaction confirmation (below), whichever account
  prepared it and also when it was prepared before the address became stable.

The grant. A stable registration of an account that has no grant of this rules generation yet creates it in the same
database transaction (and answers it as `welcomeGrant`) when all of these hold: the switches `waystoneRegtest` and
`waystoneWelcomeGrant` are on, the mode is `shared`, and the request has a session of the account. The age of the account
does not matter: the first stable registration while the grant is on creates it, also for an account that registered its
stable address before; nothing reads `waystone_grant_state`. The state of the reserve does not matter either: a grant
created while the reserve is empty stays `pending` and is paid once the reserve is funded. A registration that does not
qualify still succeeds, without a grant. Within a rules generation an account has at most one grant that counts, and an
address at most one grant (unique constraints, also between concurrent calls: two accounts of one seed are one wallet),
always of exactly 10000 sats (a check of the database), to its stable address. The coins of an earlier generation ended
with its chain, so an account gets the grant once on the chain of this generation as well; its earlier grant stays as
history. Historic disposable registrations are never paid. The rule is the same in every environment. The registration
that creates a grant wakes the sync service with its commit, so the grant is signed and handed out without waiting for a
scheduled run (docs/sync-service.md, "Events of the Waystone jobs").

The reserve of each environment signs at most 600 grants per hour, and signs no further one while 10 grants signed
within the last hour wait for a block. A grant that waits longer no longer counts among the 10, so a stuck one does not
stop the others; it can still be mined, so more than 10 may wait at the same time. The ones beyond the limits
stay `pending` and are signed later, oldest first; with many new accounts at once that can take hours or days
(docs/sync-service.md, "Capacity"). Such a grant is never lost, never paid twice and never an error: the registration
and the account answer 200 with `status: "pending"`, `amountSats: 10000`, the `address`, `confirmations: 0`,
`retired: false`, `rulesVersion: 3`, and `txid`, `height` and `reason` null.

`welcomeGrant` of `POST live/address` and `GET live/account` is null without a grant (and while the switch is off), else
`{ status, amountSats, address, txid, height, confirmations, reason, retired, rulesVersion }` (`retired`: the grant is
not to the account's current live address, so it is one of an earlier rules generation, and its coins are no receipt of
that address):

- `pending`: not signed yet: it waits its turn (the limits above), the reserve is low, not configured or has more outputs
  than the node can answer at once (docs/sync-service.md, "Welcome grant"), or the sync service has not run yet; `reason`
  is null;
- `queued`: signed, on its way to or at the block producer; `txid` is final from here on;
- `confirmed`: in a block of the node's best chain (`height`, `confirmations`); after a reorg it is `queued` again
  with the identical transaction;
- `failed`: the producer refused the transaction for good, the account was deleted before it was signed, or its rules
  generation ended before its block was read (`reason`); a failed grant is never paid again. Only a block of the
  best chain that holds its transaction after all (after a reorg) makes it `confirmed`.

The sync service pays it from the operator's test reserve (docs/sync-service.md, "Welcome grant"): a dedicated
secp256k1 key, `WAYSTONE_GRANT_RESERVE_KEY` (64 lower-case hex digits, delivered to the sync process by the device's
secret process; never read by wallet-api, never logged, answered or stored). Its compressed public key gives the native
P2WPKH address of the chain (`bcrt1q...`), with no seed and no derivation; the sync service logs that address when it
starts, and the operator funds it through the producer's private operator path. One transaction per grant: exactly
10000 sats to the stable address, a fee of 1000 sats, the change back to the reserve (in one or more outputs; a change
below 546 sats goes into the fee as well, so 11000 sats is the base cost of a grant and not always the whole), signed
with `@scure/btc-signer`, handed to the producer's private submission queue and confirmed only by a block of the node's
best chain.

Transaction confirmation of a stable payment. While `transactionPasskeyConfirmation` is on, a payment prepared from a
stable address is queued only with the established confirmation (section "Transaction confirmation"), the same
protocol, the same answers and the same use as a Bitcoin payment:

- begin: `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin` with the `prepareId` of
  `live/prepare`. The route first looks for a Bitcoin prepared payment of the account; only when there is none (404
  `PrepareNotFound`, or 404 `EsploraNotConfigured` where the Bitcoin routes do not answer `BitcoinRegtest`, section
  "Bitcoin networks") it looks for a prepare of the account's stable address, and only in the shared mode
  and only for `BitcoinRegtest`, the chain below the shared network and the label the clients already confirm
  with. It never answers for a disposable prepare, and never shadows a Bitcoin payment. The answer is the Bitcoin one
  (`kind` `passkey` or `password`, `challengeId`, `prepareId`, `txid`; 409 `PrepareAlreadySubmitted`, 410
  `PrepareExpired`), the target `BitcoinRegtest`, the `prepareId` and the txid of the prepared transaction.
- submit: `POST live/submit` takes `confirmation`, in the form of the Bitcoin submit (a passkey assertion, or
  `{ challengeId, signature }` of an e-mail account). It is checked for exactly this payment, account and session
  (403 `TransactionConfirmationRequired` without it, 400 `TransactionConfirmationInvalid` otherwise) and used up in the
  transaction that queues the payment, so it is single use, and a payment refused afterwards leaves it usable until it
  expires. A repeated submit of a queued payment answers 409 `WaystonePrepareUsed` before any check. A password
  account confirms with its passkey exactly as a PRF account does.

A disposable address (isolated mode) needs no confirmation; while the feature is off, `confirmation` is ignored. The begin route belongs to the Bitcoin routes and needs the family `bitcoin` (section "Wallet families"):
while that family is off and `transactionPasskeyConfirmation` is on, a payment of a stable address cannot be
confirmed and is not queued.

#### The key

Both modes take one key, the one of the wallet profile of the standard (<https://waystone.info/standard/>, "Wallet
profile"), here named `secp256k1+secp521r1+shrincs`. Its bytes, its one leaf, its witness and what each scheme signs are
defined there; the signer (DFXswiss/packages) follows the same definition. It is not Bitcoin consensus.

`submit` checks the form first (the sizes, the hash type, the leaf, the control block, no annex) and then all three
signatures of every input (`src/waystone/p2mr-verify.ts`), and queues nothing otherwise (400 `WaystoneWitnessInvalid`).
The signatures are checked before any lock is taken, one input per turn of the event loop, so other requests go on in
between, and one payment after the other in the order of arrival. At most 16 inputs of all accounts (two payments of the
largest size) wait at once in each instance, so no payment waits for more checks than these. A payment beyond them is
refused with 429 `WaystoneRateLimited` and `retryAfter` 1, and its prepare and its confirmation stay usable. Where the
feature is on, the service runs the arithmetic of both curves on fixed values while it starts
(`src/waystone/signature-warm-up.ts`), so the first payment does not wait for their tables. A payment is confirmed only
by a block of the node's best chain.

The fee is the exact virtual size at 1 sat/vB with a change output counted, at least 1000 sats: 1670 sats for one input,
12685 sats for eight. Every witness has the same size, so the size is known before it is signed; the largest payment
(eight inputs) is about 49.5 kB, below the 100000 bytes `submit` takes and the 1 MB of the body parser.

In the shared mode (`stableAddress` honoured) a prepare is usable only while it was made from the
account's current key: `submit` answers 409 `WaystonePrepareStale` for any other prepare without a payment (checked
before the confirmation and again under the locks of the account), and the begin of the transaction confirmation does not
find it (404 `PrepareNotFound`). A repeated submit of a queued payment still answers 409 `WaystonePrepareUsed`.

#### Rules generations

The rules of the network and its chain are one generation: the rules version of the standard
(<https://waystone.info/standard/>), `rulesVersion` in the answers and `rules_version` in the database, now 3. Rows of
the chain before it carry 2 (docs/waystone-rules.md, "Generations"). No client, server, sync service or node of another generation can
act on this one, and none is taken for it:

- The sync service takes only a node of generation 3 (section "Live regtest path"). With any other node the routes that
  write answer 503 `WaystoneNodeUnavailable`, and nothing is signed, submitted, queued or rolled back. Two routes answer
  as with any unavailable node: `account` answers 200 with `node.status` `unavailable`, and `faucet` in the shared mode
  403 `WaystoneFaucetUnavailable`, since that network has no faucet whatever its node.
- `address` and `prepare` without `rulesVersion` 3 answer 503 `WaystoneNodeUnavailable` and change nothing: a client of
  an earlier generation shows the path as not available.
- Payments, faucet requests, grants, scanned blocks, outputs and incoming outputs of an earlier generation are never
  queued, submitted, confirmed or rolled back again. Payments and grants stay in the answers as history with their
  `rulesVersion` and 0 confirmations; `height` and `blockHash` are those of their own chain. Balance, `utxos`, `incoming`
  and `height` count generation 3 only.
- An address of an earlier generation is no live address: `account` answers `address` null, and `faucet` and `prepare`
  409 `WaystoneAddressMissing`, until the account registers its key again. That registration replaces the earlier
  address once, stable or not, in every mode, and archives it (`waystone_retired_address`, with `funded` as a record of
  whether it had coins); an address of generation 3 is never replaced this way. No coins carry over.
- A prepare of an earlier generation answers 409 `WaystonePrepareStale` in every mode.

The migration `1799561961000-WaystoneRulesVersion` marks every stored row as generation 2, deletes none, and ends what
was still open with the reason `ended with the earlier generation of the DFX test network before its block was read`:
queued payments become `rejected`, pending and queued grants and queued faucet requests `failed`. Every container of an
image before it is stopped before it runs. The order in which this service, the node and the app change does not matter:
every pairing of an earlier with a current one answers "not available". The migration's `down` refuses, before it changes
anything, while a row of generation 3 exists. The one exception is the state of the node, one row that every check of
the sync service writes anew: `down` keeps it as `unavailable`. So the way back is open until the first address is
registered or, in the shared mode, the first block of the new chain is scanned; from then on it is a new migration.

The error codes of the live path, each with a sentence and a retry hint in the error catalog
(`src/common/wallet-error-catalog.ts`):

- 400 `WaystonePublicKeyInvalid`, `WaystoneAddressMismatch`, `WaystoneKeyTypeRetired`, `WaystoneStableAddressRequired`
  (shared mode), `WaystoneDestinationInvalid`, `WaystoneAmountInvalid`, `WaystoneRequestInvalid`,
  `WaystoneTransactionMismatch`, `WaystoneWitnessInvalid`, `TransactionConfirmationInvalid` (stable payment).
- 403 `WaystoneRegtestUnavailable`, `WaystoneFaucetUnavailable` (shared mode), `TransactionConfirmationRequired`
  (stable payment); 404 `WaystonePrepareNotFound`; 409 `WaystoneAddressMissing`, `WaystoneUtxoLocked`,
  `WaystonePrepareUsed`, `WaystonePrepareStale`, `WaystoneStableAddressLocked`; 410
  `WaystonePrepareExpired`; 422 `WaystoneInsufficientFunds`.
- 429 `WaystoneRateLimited`, `WaystoneFaucetLimited` (both with `retryAfter` in the body and as `Retry-After`); 503
  `WaystoneNodeUnavailable`.

The tables are those of the migrations `1799240000000-WaystoneRegtest`, `1799250000000-WaystoneSharedMode`,
`1799260000000-WaystoneQueueCheck`, `1799270000000-WaystoneWelcomeGrant`, `1799280000000-WaystoneTripleKey`,
`1799561400000-WaystoneAddressScan`, `1799561961000-WaystoneRulesVersion` and `1799581500000-WaystonePortfolio`
(`1799578260000-WaystoneScanRights` says which roles may call the functions of a scan); they go with their account, except a grant, which keeps its row without the account (its reserve outputs stay held while its
transaction may be mined), and except what the next scan of all live addresses removes once the address is gone: the proof
that a scan read it, the record that one ever did (`waystone_address_read`), and with its outputs the changes of its
balance (`waystone_balance_change`): a script, an amount and a time, without the account. `waystone_portfolio_mark` holds the
number of each transaction that changed one of these, or the time of the last check of the node or the last scan, with the channel it was announced on and without the account or the script (two rows for a
transaction that did both), until the next run of the portfolio takes it, or a full scan after an hour. With neither a run of the portfolio nor a full scan the table grows by one row per check of the node. No role reads these last three tables itself.

## DFX history

The wallet shows one history of business transactions: the chain transactions of the wallet and the business
transactions of the user's DFX account (buys, sells, swaps, referral rewards, waiting orders, unassigned bank deposits)
merged into one entry per business transaction, without double counting. A buy is one entry with the bank payment,
the fiat amount paid, the BTC received and its status, not a bare incoming 0.1 BTC; a sell is the outgoing chain
transaction together with the sale and the bank payout; a swap of 1 BTC to 22 ETH is exactly one entry (-1 BTC,
+22 ETH). A business transaction without a chain transaction yet (a buy waiting for the payment, a payout in
progress) appears with its status and is updated; an unassigned bank deposit appears on its own. The decision is the
owner's order of 8 December 2026 to implement the wallet product requirements without gaps; it also covers the DFX
link below.

The switch is the feature `dfxHistory` (`src/config/environments/<env>.ts`, which alone says where it is on; the tests
set it themselves). While it is off, every route of this section
answers 403 `WalletFeatureDisabled` before the session check, validation, and database access, and the sync service
runs none of its jobs.

How it works, under the architecture rule:

1. **Link.** The app is signed in to the DFX API through the DFX login (the first exception of the rule). With that login
   it asks the DFX API for a read-only history credential of the user's DFX account (`dfxh_` and 43 base64url
   characters; the user can revoke it at the DFX API) and hands it to this service with `PUT /v1/wallet/dfx-link`.
   This service never receives the DFX login itself. It seals the credential at once to the public X25519 key of the
   sync service (`WALLET_DFX_CREDENTIAL_PUBLIC_KEY`; ECDH with a fresh key, HKDF-SHA-256, AES-256-GCM, bound to the
   wallet account, `src/dfx-history/credential-seal.ts`) and stores only the sealed bytes (`dfx_link`). This service
   cannot open them again; only the sync service holds the private key (`src/sync/dfx/credential-box.ts`, the one file
   of the repository that decrypts, and only this format).
2. **Sync.** The sync service reads the account's business transactions from the DFX API with the credential
   (`dfx.links`, every 30 s while a business transaction of the last day is open, else every 5 minutes, and at most 50
   requests per route of the DFX API and minute for all links together; docs/sync-service.md, "Request budget") and
   replaces the account's rows of `dfx_transaction`. A credential the DFX API refuses (401, 403) or that does not open with the
   sync service's key is deleted, and the link becomes `refused`. With the same credential the sync service also reads
   the EUR and CHF balances of the account (section "Fiat balances"), so the user links once.
3. **Matching.** The sync service joins them with the wallet's chain transactions (`history.match`,
   `src/sync/dfx/history-matcher.ts`) and stores the result in `wallet_history_entry` (and with the swaps of
   the wallet in `wallet_history_swap_entry`, section "Swap"). Matching runs whenever the DFX
   rows of an account or the movements of its fiat balances change, a chain transaction of its addresses is stored or
   its link changes after its last match (once more a minute later for a write that committed during the match), and
   at least every 10 minutes.
4. **Answers.** The routes answer the stored entries; they never ask the DFX API or a chain.

**Defect against the hard rule** ([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)):
step 2 runs at an interval, so a new business transaction or a new status of one waits for the next read of the DFX API.
Step 3 starts at once when that read changed the DFX rows or ended a link, and when a sync of a Spark wallet changed its
balance or a payment; a chain transaction, a movement of the fiat balances, a Spark payment that the publish of a send
stored (until the next sync of the wallet), and a link or unlink through this service wait for the next run of the matching.
Not so the payments of a swap through DFX, which start the matching themselves (section "A swap in the history").

Which DFX transactions are the wallet's: a DFX account may serve several wallets and addresses (another wallet, an
asset such as XMR, an address outside the DFX Web Wallet), so the history of a wallet account and both CoinTracking exports
take only the business transactions of the wallet (`ownDfxRows`, `src/sync/dfx/history-matcher.ts`): one whose crypto
input came from an address of the account (`sourceAccount` of the DFX API, stored as `input_address`; DFX may list
several senders, separated by commas) or whose crypto output went to one (`targetAccount`, the payout address, stored as
`output_address`), or one that names a chain transaction of the account (below), or a row on no blockchain at all (a
bank deposit to the fiat balance, for example) that a movement of the account's fiat balance names (section "Fiat
balances": the balance belongs to the account's own link). An address DFX answers that cannot be read (no text, longer
than 2048 characters) is stored as none, and the rest of the answer is stored; the bank side is never read. The
addresses are the account's
address set of the chain transactions (below). They are compared by the rules of their chain: an EVM hex address without
letter case, a bech32 address in its all lower or all upper case form, every other address (base58, Monero) exactly.
Every other DFX row is left out, with the movements of the fiat balances that belong to it: a row without an address of
the account, such as an unassigned bank deposit no movement of the balance names, or a row stored before the addresses were (migration
`1799180000000-DfxTransactionAddress`), until the next sync of its link stores them (every sync writes every row again,
at the latest after 5 minutes). This is a bug fix and has no feature switch.

Matching rules: a DFX business transaction names its chain transactions by network and transaction id: its pay-in
(the wallet's outgoing transaction of a sell or swap), its payout (the incoming transaction of a buy, a swap, or a
referral reward), and a crypto chargeback. Each named transaction that the wallet's own chain data holds becomes part of
the DFX entry and gets no entry of its own; several DFX transactions paid out in one chain transaction each name it, and
it is still counted once. Until DFX names the pay-in of a sell or a swap, its entry has no crypto `out` leg: the
wallet's payment is an entry of its own meanwhile (a `sell` when the wallet named the sale, section "Sales", else a
`send`), and a request that was never paid shows no coins leaving. A payment of a named sale that DFX lists without
naming it yet (an open sell with a native-coin input on that network, oldest first) whose amount paid away is exactly
the sell's input amount is that sell's pay-in: one entry, with the `out` leg. A payout
that reaches the wallet before DFX names it (a buy, swap, or referral reward being paid out or completed) is part of
that entry as well: the incoming transaction on its network, seen after the business transaction was created, with
exactly its amount, that no DFX transaction names, or one that pays exactly the oldest such business transactions
together (the business transactions oldest first, the transactions earliest first). The amounts of a DFX entry are the amounts of the business transaction; the wallet's own
amount and network fee of each named transaction are in the detail. A named transaction on a network the wallet does
not sync is listed with `synced: false` and the amount DFX reported. Every other chain transaction of the wallet is an
entry of its own: `receive`, `send` (the amount without the network fee), or `self` (only the fee left the wallet).
The network fee counts as the wallet's only when the wallet's own outflow exceeds it (it funded the transaction) or when
only the fee left the wallet; for a spend of which the wallet owns only some inputs (an address another account owns,
or a wallet that asked for some of its addresses only) its share of the fee is unknown, so the `send` shows the wallet's
whole outflow and no fee, and one that gave the wallet back exactly what it put in is a `self` without a fee. A transaction dropped from the mempool is no longer the wallet's: the sync service deletes its
address rows, so it leaves the history with the next match (at the latest after 10 minutes).

Fiat balances (section "Fiat balances"), only while the features `fiatBalances` and `dfxHistory` are both on: the
movements of the EUR and CHF balances of the linked DFX account (`fiat_balance_movement` of the `active` link, read in
the same snapshot as the DFX rows) are business transactions as well. A movement that belongs to one of the account's
DFX business transactions (rule below) adds no entry and no amount of its own, and the DFX entry lists it in its
detail (`fiatMovements`), so a buy paid from the balance is one entry, counted once.
Every other movement is an entry of its own, the movements of one order one entry: a deposit to the balance
(`deposit`), a buy from it (`buy`: reserved, then settled or released), sale proceeds credited to it (`sell`), and a
payout to the user's bank account (`payout`: reserved, then sent or returned). Its id is `f-` and the base64url
SHA-256 of its order (or of its single movement), so it stays the same while the order goes on. Its state comes from
the types of its movements, whatever order the DFX API reports them in: a buy is `completed` once settled, else
`failed` once released, else `processing`; a payout is `returned` once returned, else `completed` once sent, else
`processing`; a deposit and sale proceeds are `completed`. So an open order appears with its status and is updated.
Its legs are fiat legs only, each the sum of what its movements moved: for a deposit and sale proceeds the sum of their
credits (`in`), for a buy and a payout the sum settled or sent once there is any, else the sum reserved (`out`). A
failed buy and a returned payout show, as every failed or returned business transaction, what was paid and what came
back: the `out` leg and an `in` leg of the sum released or returned. So does a failed or returned DFX business
transaction paid from the balance: an `in` leg of what its movements returned, unless DFX reports a chargeback in that
currency. A buy's crypto arrives as a chain transaction of its own, a sale's crypto left as one. A movement that names
the uid of a DFX business transaction (as order id or transaction uid) goes to that one; the other movements of its
order (one DFX order id) follow the oldest movement of the order that names one, so an order never goes partly into
an entry of its own. Movements of the same time are taken in the order of their life (reserved or credited, then
settled or sent, then released or returned). `dfxReference` is the DFX order id, else the transaction uid, else null.
While either feature is off, the history is the same as without the fiat balances.

Payments of the Spark wallet, only while the spark family is on (`walletFamilies.spark`): every payment the payment
list answers (`GET /v1/wallet/spark/payments`, section "Spark payments": the methods `lightning` and `spark`) is an
entry of its own in the same list, so the wallet shows Lightning and Bitcoin in one history from this service, and the
client merges nothing. Its id is `s-` and the base64url SHA-256 of the payment's id; its kind `receive` or `send`; its
state the payment's (`pending`, `completed`, `failed`); its time the time of the payment. A received or sent payment
has one leg of BTC on the network `Spark` (`Spark:BTC`, the asset of the registry) with its amount, a send its fee as
the `network` fee; a failed payment moved nothing and shows no leg and no fee. The detail names the payment as
`spark`: `{ paymentId, method, invoice, address, description }` with the invoice the SDK reports, else the one the
account's send named, and the Spark address a send went to, as the payment list names them. An account with a Spark
payment has a history, and a payment the sync service stores or changes after the last match makes the account due.
While the family is off, `spark_payment` is not read and the history is the same as without it. A payment of a swap
through DFX, and the payout or the returned deposit of one, is part of the entry of the swap instead while the feature
`dfxSwap` is on (section "Swap", "A swap in the history"); no other DFX business transaction is merged with a Spark
payment.

Every wallet has this history, with or without a registered descriptor. The chain transactions are those of the
account's addresses, the same address set the portfolio values (`accountAddressesSql`,
`src/bitcoin/chain/account-addresses.ts`): the addresses of its registered descriptors (the DFX Web Wallet's own wallet, its
imported seeds and its DFX Ultra accounts) that no other account owns, and the addresses it asked for (`account`, `balance-history`, `prepare`)
whose request has not lapsed (`requestLapsed`: expired, and no wallet of section "Wallets" of the account holds the
address), among them the fixed addresses of the wallets of section "Wallets", which never lapse while a wallet holds
them; today on the Bitcoin
networks. A requested address counts once the sync service synced it after the account first asked for it, the rule by
which `account` answers it `pending` until then, so the history does not tell either whether another account watched it
before. The matching is the same for both kinds of wallet. An account with a current request of an address is matched
like one with a descriptor: once its address is synced, and an address whose request lapsed (expired, and no wallet of
the account holds it) leaves its history with the next match (at the latest after 10 minutes), also when the account
has no other source left.

States: `pending` (DFX `Created`, `WaitingForPayment`; a transaction in the mempool), `processing` (every other open
DFX state, for example `KycRequired` or `PayoutInProgress`; the DFX state itself is in the detail), `completed`,
`failed` (DFX `Failed`, `Stopped`), `returned`, `unassigned`. A failed or returned business
transaction shows what was paid and what came back, never what it would have delivered.

Every route requires a wallet session. Amounts are positive decimal strings, `direction` is `in` (the wallet or the
user's DFX account gains) or `out`. Asset ids are `<network id>:<symbol>` (for example `Bitcoin:BTC`,
`Ethereum:ETH`), fiat currencies their ISO code.

- `GET /v1/wallet/dfx-link`: `{ state, linkedAt, lastSyncAt, lastError }`. `state` is `none`, `active`, `revoking`
  (unlinked, the sync service revokes the credential), `refused`, or `revoked`; `lastError` a short code of the last
  failure (`credential-refused`, `credential-unreadable`, `unreachable`, `malformed`, `http-<status>`,
  `revoke-failed`) or null.
- `PUT /v1/wallet/dfx-link` `{ credential }`: links the DFX account. 200 with the link. 400 `BadRequest` for a body
  without a string `credential`, 400 `DfxCredentialInvalid` for a string that is not such a credential, 409
  `DfxLinkActive` while a link is `active` or `revoking` (unlink first), 503 `DfxLinkNotConfigured` without
  `WALLET_DFX_CREDENTIAL_PUBLIC_KEY`.
- `POST /v1/wallet/dfx-link/delete`: 204. Unlinks: the sync service revokes the credential at the DFX API, deletes it
  and the account's DFX rows (its fiat balances included), and the history keeps only the chain transactions. A
  credential the DFX API does not take back within a day is deleted all the same. Without an active link nothing
  changes.
- `GET /v1/wallet/history?limit=1..100&cursor=`: `{ entries, nextCursor, matchedAt }`, newest first (default 50).
  `nextCursor` is passed as `cursor` for the next page and is null on the last one; `matchedAt` is the last match of
  the account, null before the first. Each entry: `{ id, kind, state, time, legs: [{ assetId, amount, direction }],
fiatLegs: [{ currency, amount, direction }], chainTxIds: [{ networkId, txId }], dfxReference }`. `kind` is `buy`,
  `sell`, `swap`, `deposit` (a deposit to the fiat balance; an unassigned bank deposit names no address of the wallet
  and is left out, see "Which DFX transactions are the wallet's"), `send`, `receive`, `self`,
  `referral`, or `payout` (a bank payout from the fiat balance); `id` is the opaque id of section "History ids" while
  the feature `opaqueHistoryIds` is on, else `d-<DFX uid>`, `c-<network id>-<txid>`, `f-<hash>` for an entry of the
  fiat balance, or `s-<hash>` for a payment of the Spark wallet; `dfxReference` is the DFX uid, for an entry of the fiat balance its DFX order id or transaction uid, or
  null. 400 `HistoryLimitInvalid`, 400 `HistoryCursorInvalid` (while `opaqueHistoryIds` is on, also for a cursor that
  does not name an entry by an opaque id of the account).
- `GET /v1/wallet/history/:id`: the entry and its detail: `fees` (`[{ kind, amount, assetId? , currency? }]`, `kind`
  `network` for the wallet's own network fee, `dfx`, `payoutNetwork`, `bank`, `platform` for the fees DFX charged in
  the unit of the input), `rates` (`[{ from, to, rate, kind }]`, `exchange` and `final` with fees, units of `from` per
  unit of `to`), `paymentMethod` (`bank`, `instant`, `card`, `crypto`, or null), `times` (`created`, `updated`,
  `completed`), `chainTransactions` (`[{ networkId, txId, direction, assetId, amount, synced, confirmed, blockTime }]`),
  `dfx` (`{ uid, state, reason }` of DFX, or null), and on an entry that has any, `fiatMovements`
  (`[{ id, type, currency, amount, direction, time }]`, the movements of the fiat balance it is made of or that belong
  to it, oldest first; `type` as the DFX API names it, `amount` positive with two places, `direction` `in` when it
  adds to the available balance and `out` when it takes from it); an entry without movements has no such field; and on
  an entry of a Spark payment `spark` (`{ paymentId, method, invoice, address, description }`, above), absent on every
  other entry. 404
  `HistoryEntryNotFound`, also for another account's id, and while `opaqueHistoryIds` is on for every id that is not
  an opaque id of the account (the old forms `d-`, `c-`, `f-` included). On the entry of a sale the wallet paid
  (section "Sales") also `payoutAccount`, and its fiat leg may carry `estimated: true`; so may the `in` leg of a swap
  (section "Swap").

### Sales

A sale the user started on the Sell page of the app is a sale of the coin for fiat from the first second: while its
payment waits for a block, after it, before DFX processed it, and once DFX processed, failed or returned it, never a
payment to a third party (owner's decision of 15 December 2026). The wallet knows it without waiting for DFX's history:
it names the sale when it prepares the payment (`sale` of `prepare`: `{ currency, amount, payoutAccount }`, the fiat
currency, the proceeds DFX quoted as a decimal string, and the payout account masked on the device to its country code,
`…` and its last four characters, `CH…2957`, or null; the full IBAN never reaches this service). It is stored with the
prepared payment (`bitcoin_prepared_payment.sale`), copied to the outbox row when the payment is submitted
(`btc_outgoing_transaction.sale`; a speed-up of the payment carries the same sale, a cancellation none; migration
`1799230000000-BitcoinSale`), and answered everywhere the payment appears:

- `account`: `sale` of each row of `outgoing` and of `unresolvedPayment` (null for an ordinary payment), and of each
  row of `history` that is a transaction of such a payment (absent on other rows).
- The merged history: a payment of a sale that no DFX transaction names yet is a `sell` entry (never a `send`), with the
  id of its chain transaction, the coins paid away as its `out` leg and the quoted proceeds as its fiat `in` leg with
  `estimated: true`; its state is `pending` while the transaction waits for a block and `processing` once it is in
  one; its detail has the network fee, the payment method `bank`, and `payoutAccount`. Once DFX names the transaction
  (or the open sell of DFX is matched to it, section "DFX history"), DFX's entry takes it with DFX's amounts, rate and
  state (`completed`, `failed`, `returned`), and keeps `payoutAccount`. No feature switch: this is a bug fix.

### History ids

Feature `opaqueHistoryIds` (section "Features"). The app opens a transaction at a URL that holds its id, so the id
stays in the browser history; while the feature is on, no id of the history reveals the txid:

- Every entry of `GET /v1/wallet/history` and `GET /v1/wallet/history/:id` has as `id` an opaque id: `h-` and 22
  base64url characters (`^h-[A-Za-z0-9_-]{22}$`), 16 random bytes drawn by wallet-api. It is random: no hash or
  encoding of the txid, the DFX uid, or any other value, so it cannot be checked against known txids. It is stable:
  an entry keeps its id across reads, pages, and matches. It is unique and per account: two accounts never get the
  same id, also not for the same chain transaction, and an id of another account answers like an unknown one.
- The ids are stored in this service's database (`wallet_history_id`: account, internal key of the entry, id). The
  routes add the id of an entry the first time they answer it and never change or delete one; deleting the account
  deletes its ids. The internal key is the id the sync service gives the entry (`d-<DFX uid>`, `c-<network id>-<txid>`,
  `f-<hash>`, `s-<hash>` for a payment of the Spark wallet) and is never answered.
- `GET /v1/wallet/history/:id` and `GET /v1/wallet/history/:id/receipt` take only the opaque id; any other text,
  among it the old forms, answers 404 `HistoryEntryNotFound`. The receipt's file name holds the opaque id, also the one
  of a chain entry. The `cursor` of `GET /v1/wallet/history` names its last entry by the opaque id as well.
- A chain transaction has its id before the sync service matched it: `historyId` on every row of `history[]` and
  `outgoing[]` and on `unresolvedPayment` of `POST /v1/wallet/bitcoin/:blockchain/account` and of each wallet of
  `POST /v1/wallet/ultra/:blockchain/account`, and on the answers 200 and 202 of both `submit` routes. It is the id of
  the transaction's entry once the sync service matched it (at the latest after 10 minutes). Once a chain transaction
  is part of a DFX entry (a sell's pay-in, a buy's payout), its `historyId` stays valid: `GET /v1/wallet/history/:id`
  answers the DFX entry that holds it, with that entry's own id. An id whose transaction is not matched yet answers
  404 `HistoryEntryNotFound` from the history routes, while the account route answers its row.
- A payment of the Spark wallet that became part of a swap (section "Swap") keeps its id valid in the same way: it answers
  the entry of the swap, which stores the ids its payments had (`wallet_history_swap_entry.joined`).
- While the feature is off, every answer is as before the feature: the ids of the sync service, no `historyId`, and
  nothing is read from or written to `wallet_history_id`. Switching it off does not delete the stored ids, so an
  entry gets its old id again when it is switched on again.

Each wallet account may send 20 link writes and 1200 reads per hour to one instance; the next one answers 429
`DfxHistoryRateLimited` with `Retry-After`, before any database access.

Tables (other parts of the wallet, the fiat balance and the accounting, read them as they are):

- `dfx_link`: per wallet account the state, the sealed credential (exactly while `active` or `revoking`), its key id,
  and the sync times and last failure. wallet-api writes the link, the sync service its sync columns.
- `dfx_transaction`: per wallet account and DFX uid one business transaction as the DFX API reported it: `kind`
  (`buy`, `sell`, `swap`, `referral`, `deposit`), the DFX `state` and `reason`, `input_*` and `output_*` (amount as
  numeric, asset, network as the DFX blockchain name or null for fiat, payment method, transaction id, and the address
  `input_address` / `output_address`, only for a side on a blockchain, never a bank account), `output_date`,
  `exchange_rate`, `rate`, `fees` (jsonb, decimal strings of `dfx`, `network`, `bank`, `platform`, `total` in the unit
  of the input), `chargeback_*`, `created_at` (the DFX date), and `synced_at`. Only the sync service writes it. Its
  rows stay while the link is `active` or `revoking` and are deleted when the link ends (`revoked`, `refused`); a
  reader that shows the linked account's transactions joins `dfx_link` with `state = 'active'`, as the matching does.
- `wallet_history_entry`: the merged entries (`entry` and `detail` as the routes answer them), always as without the
  feature `dfxSwap`; `wallet_history_swap_entry`: the whole history of an account once more with the swaps of the wallet,
  only where the two differ, which the readers take while `dfxSwap` is on (section "Swap"); `wallet_history_state`:
  the last match per account (`matched_at` null before the first) and `due` once the DFX rows or the movements of the
  fiat balances changed after it. Only the sync service writes them.
- `wallet_history_id`: the opaque id per account and internal key of an entry (section "History ids"). Only
  wallet-api reads and adds them; the sync service has no access.
- `fiat_sync_state`, `fiat_balance`, `fiat_balance_movement` (section "Fiat balances"): the fiat balances read with the
  same credential. Only the sync service writes them; they are deleted with the DFX rows when the link ends, and their
  readers treat every state but `active` as not linked.

### Business receipts

Documents of the merged history, behind the feature `businessReceipts` and the feature `dfxHistory` (section
"Features"): while either is off, both routes answer 403 `WalletFeatureDisabled` before the session check. Both need a
wallet session and are rendered in this process from the rows of this service's database only (`wallet_history_entry`
or `wallet_history_swap_entry`, `price_tick`, `price_point`, and for a chain entry the rows of its chain receipt), each read in one read-only snapshot;
nothing else is reached and nothing is written. They share the receipt budget of the chain receipt: 10 requests per
wallet account and minute across the three receipt routes, then 429 `ReceiptRateLimited`. Answers carry `Cache-Control:
no-store`.

- `GET /v1/wallet/history/:id/receipt?currency=chf|eur|usd&language=de|en|fr|it`: the PDF receipt of the entry `:id`
  of `GET /v1/wallet/history`, `Content-Disposition: attachment; filename="receipt-<id>-<language>.pdf"`. Checks in
  this order: `currency` (400 `CurrencyInvalid`), `language` (400 `LanguageInvalid`), then the entry: one the account
  does not have, also another account's or a malformed id, answers 404 `HistoryEntryNotFound`. A chain entry (`send`,
  `receive`, `self`) answers the chain receipt of its transaction, of the wallet of the account that holds it (the
  DFX Web Wallet's own wallet first, else the imported seed, else the wallet of section "Wallets" that holds it as a fixed address,
  as the chain receipt takes its `importId`), with the answers of that route
  (section "`GET transactions/:txid/receipt`") and under its switches: 403 `WalletFamilyDisabled` while the bitcoin
  family is off, 403 `WalletFeatureDisabled` while `chainReceipts` is off. A business transaction of DFX (`buy`, `sell`, `swap`,
  `deposit`, `referral`, `payout`, among them the entries of the fiat balance: a deposit to it, a buy from it, sale
  proceeds credited to it, a bank payout from it) gets the receipt of that transaction: its status, type, times, and
  payment method; its amounts as DFX reported them from the wallet's point of view (what was paid to DFX, what came
  from it, as `Expected from DFX (estimated)` what it has only estimated so far, a chargeback, a bank payout, and as `Returned` what came back of a returned payout or of a released buy
  from the fiat balance), the fees DFX charged as included in the amount paid, and the wallet's own
  network fee as a debit on top; the DFX reference, state, and reason (for an entry of the fiat balance its DFX
  order); each chain transaction with its network, id, direction, the wallet's amount, and block time
  (`Reported by DFX` for one the wallet does not sync); and each movement of the fiat balance of the entry
  (`fiatMovements`) with its type, direction, amount, and booking time. Only a `completed` or `returned` transaction
  gets fiat values, each asset at its own rate: the rate of the DFX transaction between the asset and `currency` where
  it has one (taken the way that matches the transaction's own amounts), else BTC at the stored price at the time it
  was completed (as for the chain receipt), an amount in EUR or CHF other than `currency` at the stored value of one
  unit in `currency` at that time (the series of the price assets `eur` and `chf` that `dfx.fiat-rates` derives from
  the BTC prices; they exist only while `fiatBalances`, `dfxHistory`, and `portfolioHistory` are on, section
  "Portfolio"; within the tolerance of each series, as for BTC), and an amount in `currency` at its face value. Each
  rate is stated as the chain receipt states its rate (six significant digits, at least cents), so an asset priced
  below one keeps its digits. An amount without such a rate is listed without a value, with a note; without any rate
  the receipt states no fiat value and says why. It never estimates one.
- `GET /v1/wallet/history/export/cointracking?scope=all|withoutDfxExport`: the completed entries as a CoinTracking CSV
  (`text/csv; charset=utf-8`, `attachment; filename="cointracking-dfx-wallet-<scope>-<UTC date>.csv"`), newest first,
  with the exchange `DFX Wallet` and the columns `type`, `buyAmount`, `buyAsset`, `sellAmount`, `sellAsset`, `fee`,
  `feeAsset`, `exchange`, `tradeGroup`, `comment` (`DFX <uid>` or empty), `date` (the completion time, ISO 8601),
  `txid`, `buyValueInEur`, `sellValueInEur`. The amounts are what moved the balance, as CoinTracking books them; the
  fee column is information only. A buy, sell, or swap is a `Trade` (sold is the whole amount paid, in which the fees
  of DFX are included, plus the wallet's own network fee in that unit; the fees of DFX plus that network fee are named
  as the fee), a referral reward `Reward / Bonus`, an incoming payment or bank deposit `Deposit`, a sent payment
  `Withdrawal` of the payment plus its network fee, and a transfer between own addresses `Other Fee`. An entry of the
  fiat balance has its fiat leg only: a deposit to it and sale proceeds credited to it are a `Deposit` of the currency,
  a bank payout from it and a buy from it that the history shows without a DFX business transaction (its crypto arrives
  as an entry of its own) a `Withdrawal` of the currency; a returned payout and a released buy are not `completed`,
  so they are not exported (nothing left the balance). EUR values: an amount in EUR at its face value, an amount in
  CHF at the stored value of one CHF in EUR at the entry's time (`dfx.fiat-rates`, as for the receipt), BTC at the
  stored EUR price at the entry's time, else empty; a trade against EUR or CHF has the EUR value of its fiat side on
  both sides once that side has one (the amount DFX booked defines the trade's value), else each side its own.
  `withoutDfxExport` leaves out the buys, sells, swaps, and referral rewards that the CoinTracking export of the DFX
  account already holds, the buys from and sales into the fiat balance with them (that export's trade moves their fiat
  side), and keeps the deposits to and the payouts from the fiat balance, bank transfers that export does not hold, so
  the two exports together count nothing twice. The file holds amounts, symbols, times, transaction ids, and the DFX
  reference only; a field a spreadsheet would read as a formula is prefixed with an apostrophe. 400 `ScopeInvalid` for
  any other `scope`.

## Password wallet

The DFX Web Wallet derives the seed of an account whose passkey has PRF on the device from the PRF output of the passkey.
Some passkeys give no PRF output.
Such a passkey still registers and signs in (this service checks no PRF; it refuses PRF results in a ceremony response,
400 `PrfResultsRefused`), and the wallet then needs a mandatory personal password: the device draws the seed, encrypts
it, and stores the ciphertext here; a passkey with PRF stays usable without a password. The rule is CONTRIBUTING.md,
section "Seeds: device-encrypted ciphertext only" (this extension approved by the owner on 2026-12-08). Every route of
this section belongs to the feature `passwordWallet` (section "Features": while it is off, 403 `WalletFeatureDisabled`
before any other work), needs a wallet session, and reads and writes only the database of this service. Binary fields
are base64url without padding.

How the device encrypts (the same envelope as an imported seed): the seed under a random 256-bit data key with
AES-256-GCM (`payload`); the data key wrapped with AES-256-GCM under a key the device derives from the password with
Argon2id (a `passphrase` slot). The associated data binds the format version, the purpose `wallet-seed`, the wallet
account, the secret id, and for the slot its id, kind, and key derivation; the key derivation enters it as its JSON
text without white space, fields in the order `name, version, memoryKiB, iterations, parallelism, salt` (the order in
which this service answers `kdf`, whatever order the device sent). This service never receives the password,
the derived key, the data key, or the seed, and contains no code that could open the ciphertext or derive a key from a
password.

### Seed protection

`POST /v1/wallet/register/finish` takes an optional `seedProtection`: `prf` (the default, and every account made before
this feature) or `password`. The account keeps it for good, so a device knows which unlock to use, and a `prf` account
never gets a stored seed. While the feature is off, a request that carries the field answers 403
`WalletFeatureDisabled` before the registration limits and any database access (only the check of the relying party
comes first: 503 `PasskeyNotConfigured` on an instance without one), so a device that asks for a password wallet never
gets a `prf` account; another value answers 400 `SeedProtectionInvalid`. The response is unchanged.

### Routes

- `GET /v1/wallet/seed`: `{ seedProtection: "prf" | "password", walletSeed }`. `walletSeed` is the stored seed in the
  form of an imported seed (`{ id, createdAt, updatedAt, payload, slots }`), or null for a `prf` account and for a
  `password` account that has not stored its seed yet (the device then sets it up before it shows an address). Only
  while the session's reload is live (SEC-260, section "Reload secret"): once a request found a session that signals
  activity idle for 15 minutes it answers 401 `SessionInvalid` for good, before the read budget.
- `POST /v1/wallet/seed`: `{ id, payload, slots: [PassphraseSlot] }`, exactly one slot. 201 with the stored seed. One
  seed per account, only for a `password` account; it is never replaced or deleted through a route (deleting the account
  deletes it).
- `POST /v1/wallet/seed/password/begin`: the step-up of a password change. 200 with WebAuthn request options for the
  account's active passkeys (`userVerification: "required"`) and a `challengeId`, bound to the account and the session
  (counted like revoke challenges, per session and per client and network of the account, under their own purpose).
- `POST /v1/wallet/seed/password`: `{ slots: [{ secretId, slot: PassphraseSlot }], challengeId, response }`, where
  `response` is the assertion of an active passkey of the account on that challenge, without PRF results. `slots`
  holds one new passphrase slot (new id and salt, the same data key wrapped under the new password) for every secret of
  the account that has a passphrase slot, the wallet seed and every import and private-key wallet (section "Wallets")
  with one, and for no other secret: 1 to 41 entries, distinct secret ids and slot ids. The slots are checked first; then the assertion is checked and used up
  (400 `ChallengeInvalid`, 400 `PrfResultsRefused`, 404 `PasskeyCredentialNotFound`, 401 `PasskeyCredentialRevoked`);
  then all passphrase slots are replaced in one transaction, under the account's lock, and no payload is touched. A
  request that does not name exactly those secrets changes nothing and answers 409 `PassphraseSlotsMismatch`, so no
  secret stays under the old password (the device reads them with `GET /v1/wallet/seed`,
  `GET /v1/wallet/imported-seeds`, and `GET /v1/wallet/wallets`). 200 with `{ slots: [{ secretId, slot }] }`. This service cannot check that a new
  slot wraps the same data key, and a wrong one leaves its secret unopenable, so a session token alone (12 hours) is not
  enough: a fresh passkey assertion is, as for a passkey revocation. A lost password cannot be recovered: there is no
  reset. The slot routes of the imports never put a second passphrase slot next to one (409 `SlotExists`) and never
  remove the only slot of an import (409 `LastSlot`); an import that also has a passkey slot may have its passphrase
  slot removed and a new one added there, which needs no step-up because the import stays openable with its passkey.

`PassphraseSlot`: `{ v: 1, id, kind: "passphrase", kdf, nonce, wrappedKey }` with `credentialId` absent or null
(answered as null), and `kdf` exactly `{ name: "argon2id", version: 19, memoryKiB, iterations, parallelism: 1, salt }`:

| Field        | Floor (400 `KdfParametersTooWeak` below it) | Ceiling (400 `EncryptedSecretInvalid` above it) |
| ------------ | ------------------------------------------- | ----------------------------------------------- |
| `memoryKiB`  | 65536 (64 MiB)                              | 262144 (256 MiB)                                |
| `iterations` | 3                                           | 64                                              |
| `salt`       | 16 bytes                                    | 64 bytes                                        |

The floor takes the memory (64 MiB), the passes (3), and the salt (128 bits) of the second recommended option of RFC
9106 (section 4), but one lane instead of its four: the device computes Argon2id in one JavaScript thread, where more
lanes give no speed-up, and a fixed `parallelism` keeps one parameter set. So a device must send `parallelism: 1`, not
the RFC's 4. `parallelism` other than 1, another name or version, a missing or extra field, or a value that is no
integer answers 400 `EncryptedSecretInvalid`. The parameters are stored with the slot, so a later pull request can
raise the floor for new slots while old ones stay readable; a password change re-wraps the data key with the current
parameters. The memory ceiling was 1 GiB until 2026-12-11; it is 256 MiB because phones and browser extensions run
Argon2id in one JavaScript thread and must unlock what a desktop set up (CONTRIBUTING.md, section "Frozen derivations
and formats"). Floor and ceilings are checked on every slot a route is sent, never on a stored one: a slot stored under
the former ceiling is answered as stored, and the device moves it below 256 MiB with the next password change. Until
then a new `passphrase` slot under the same parameters (an import, its further slot, a private-key wallet) answers 400
`EncryptedSecretInvalid`, because the device wraps every further secret under the parameters of the account's password
key. The app has never passed parameters of its own (it builds `PasswordWallet` of `@dfx.swiss/wallet` with the
package defaults, 64 MiB and 3 passes), so the slots it stored stay below the ceiling. Sizes as for imported seeds:
`nonce` 12 bytes, `ciphertext` 32 to 4096 bytes, `wrappedKey` 48 bytes; ids lower-case UUIDs chosen by the device.

Plaintext guard: the writes that take a key slot (`POST seed`, `POST seed/password`, and, while the feature is on,
`POST imported-seeds` and `POST imported-seeds/:id/slots`) refuse a raw body with 400 `PlaintextSecretRefused` by the
same detector as the routes of section "Wallets" (`src/encrypted-secret/plaintext-secret.ts`; what it refuses is listed
there under "Errors"): a field named like a secret (also inside a longer name such as `newPassword`), a text that is or
contains a recovery phrase, a WIF or extended private key, a 32-byte key or a 64-byte seed in hex of any case, with or
without `0x`, a body nested deeper than 8 levels, and a body that needs more than 256 base58 decodes. Nothing is
stored. The WebAuthn assertion (`response`) of a
password change is left to the passkey check, which refuses PRF results with 400 `PrfResultsRefused` as on the other
ceremonies; it is never stored.

Each wallet account may send 30 reads and 10 writes per hour to one instance (a sliding window in its memory); the next
one answers 429 `WalletSeedRateLimited` with `Retry-After`, before any database access. The writes are `POST seed`,
`POST seed/password/begin`, and `POST seed/password`, so one password change takes two of them.

Errors: 400 `BadRequest` (a top-level field of the wrong JSON type), 400 `EncryptedSecretInvalid`, 400
`KdfParametersTooWeak`, 400 `PlaintextSecretRefused`, 403 `WalletFeatureDisabled`, 409 `PassphraseSlotsMismatch` (a
password change that does not name exactly the secrets with a passphrase slot), 409 `SeedProtectionMismatch` (a seed
for a `prf` account), 409 `WalletSeedExists`, 409 `EncryptedSecretIdTaken` (the seed id or the slot id exists already,
in any account), 429 `WalletSeedRateLimited`. The step-up adds: on `password/begin` 404 `PasskeyCredentialNotFound`
(the account has no active passkey), 429 `ChallengeRateLimited` (its limits, below the limits table of the passkey
begins), and 503 `ChallengeLockBusy` with `Retry-After: 2` (the challenge lock, as on every begin); on `password` 400
`ChallengeInvalid`, 400 `PrfResultsRefused`, 404 `PasskeyCredentialNotFound`, and 401 `PasskeyCredentialRevoked`; on
both 503 `PasskeyNotConfigured` on an instance without a relying party, as on the other passkey routes.

### Threat model and decisions

- The ciphertext is released only to a session of its own account, and a session needs a passkey sign-in with user
  verification or, for an e-mail account, the e-mail login (section "E-mail login"). Another account's seed is never answered.
- The one change that could cost the user the seed, the password change, needs a fresh passkey assertion of the
  account in the same session. Storing the seed needs only the session: an attacker who holds the session of a new
  `password` account before its device stored the seed can store one the user cannot open; no funds are at stake then
  (the device shows no address before its seed is stored), and the user registers again.
- A guess at the password needs the ciphertext: an attacker needs the user's passkey (or a live session) or a copy of
  the database, and then guesses offline at the cost of Argon2id. The per-account limit bounds how often a session can
  fetch it, not the offline guessing; the Argon2id floor and a strong password do that.
- Password verification on the server (OPAQUE, RFC 9807) is not used. It would turn offline guessing after a database
  copy into online guessing, but it needs a server secret of its own and a further dependency in this service; that is
  a decision of the owner for a later pull request, which can add it next to the stored seed without changing it.
- Caching on the device (recommendation for the client): after the password, keep the unwrapped data key only as a
  non-extractable WebCrypto `CryptoKey` in memory, and drop it with the existing auto-lock after 15 minutes. An optional
  "stay unlocked on this device" keeps a device-bound wrapping of the data key, opened only after a passkey sign-in with
  user verification, for at most 7 days, off by default. The password itself is never stored, and nothing is stored in
  plaintext.

## E-mail login

A wallet account that signs in with an e-mail address and a password instead of a passkey (feature
`emailPasswordLogin`, which also needs `passwordWallet`; section "Features": while either is off, every route of this
section answers 403 `WalletFeatureDisabled` before any other work, and without the two secrets of section
"Configuration" 503 `EmailLoginNotConfigured`). Whether the routes work is answered by `GET /v1/wallet/config`:
`features.emailPasswordLogin` is the effective state, `true` exactly while both switches are on and both secrets are
set (section "Features"); the client offers the e-mail login only then. It is the password wallet (section "Password
wallet") with the passkey replaced by the address and a login proof: an account with seed protection `password` and no
passkey, whose seed is stored with `GET` and `POST /v1/wallet/seed` in exactly the password wallet's envelope. Nothing
of the seed format changes. Every route reads and writes only the database of this service. Binary fields are
base64url without padding.

### Keys

- The device derives a login proof from the password, independent of the key of its passphrase slot:
  `loginKey = Argon2id(password, kdf.salt, kdf)` (32 bytes) and `loginProof` = HKDF-SHA-256 of `loginKey` with an empty
  salt and the info `dfx-wallet-email-login-v1`, 32 bytes. `kdf` has the form and the floor and ceilings of the `kdf`
  of a passphrase slot (section "Password wallet"); a new proof uses `memoryKiB` 65536, `iterations` 3, `parallelism`
  1 and a random 16-byte salt of its own, never the slot's salt. The password, `loginKey` and every key that wraps or
  opens the seed stay on the device; the proof cannot open the seed.
- From the same `loginKey` the device derives the confirmation key of the account (section "Transaction
  confirmation"): the 32-byte Ed25519 private key HKDF-SHA-256 of `loginKey` with an empty salt and the info
  `dfx-wallet-email-confirm-v1`; its public key (32 bytes, base64url) is `confirmPublicKey`. Only the public key
  reaches this service; it derives nothing.
- This service stores one row per e-mail account (`email_login`, migration `1799231000000-EmailLogin`): the account,
  `email_key` = HMAC-SHA-256 under `WALLET_EMAIL_LOOKUP_SECRET` of the address trimmed, in Unicode NFC and in lower
  case (unique), `auth_kdf` (the public parameters of the proof), `verifier` = HMAC-SHA-256 under
  `WALLET_EMAIL_VERIFIER_SECRET` of the proof, `confirm_public_key`, the Ed25519 public key of the confirmation key
  (null only for an account registered before the key existed), and `confirm_key_version` (1: the derivation above). No address in
  clear, no password, no private key or other key derived from one. It derives no
  key from a password and only compares HMACs in constant time (`src/email-login/email-login.keys.ts`); nothing logs an
  address, a proof or a verifier.
- An address is checked exactly as the client library (`normalizeEmail` of `@dfx.swiss/wallet`) checks it, after
  the normalisation above (Unicode NFC, trimmed, lower case): at most 254 characters (Unicode code points), no white
  space and no control character, and `local@domain.tld`, that is `^[^@]+@[^@.]+(\.[^@.]+)+$`: one `@` with at least
  one character before it and at least two non-empty dot-separated labels after it. Anything else, also a value that
  is no text, answers 400 `EmailInvalid`. A proof that is not exactly 32 bytes in canonical base64url answers 400
  `LoginProofInvalid`, a confirmation public key that is not 32 bytes in canonical base64url 400 `ConfirmPublicKeyInvalid`.
- Every refusal of these routes that asks the client to wait carries the wait twice: as the `Retry-After` header and
  as `retryAfter` (whole seconds, at least 1) in the JSON error body, for a client that cannot read response headers:
  429 `ChallengeRateLimited` and 503 `ChallengeLockBusy` (`retryAfter` 2) of `prelogin`, 429
  `RegistrationRateLimited` of `register`, 429 `EmailLoginRateLimited` of `login` and `password`, and 429
  `WalletSeedRateLimited` of `password`. `EmailLoginRateLimited` is a code of the error catalog
  (`src/common/wallet-error-catalog.ts`), so it also carries its `userMessage` and `retryable: true` on every route that
  answers it (also a payment's `submit`, section "Transaction confirmation"). For example
  `{ "statusCode": 429, "code": "EmailLoginRateLimited", "message": "EmailLoginRateLimited", "userMessage": "Too many attempts. Please try again in a few minutes.", "retryable": true, "retryAfter": 840 }`.
- Every route answers success with 200, `register` included (as `register/finish` and `authenticate/finish` do).

### Routes

- `POST /v1/wallet/email/prelogin`: `{ email }` -> 200 `{ kdf }`, no session. For an account, its stored parameters,
  in the field order `name, version, memoryKiB, iterations, parallelism, salt`. For an address no account has, stand-in
  parameters of the same form: the default parameters above with a salt of 16 bytes that is an HMAC of the address key
  under a key derived from the lookup secret, so the same address always gets the same answer and the answer does not
  tell whether an account exists. Each request with a valid address counts as a sign-in begin of its client in the
  client and network budget of `register/begin` and `authenticate/begin` (20 per client and 500 per network in 5
  minutes, section "Client address"; 429 `ChallengeRateLimited` with `retryAfter` until the oldest counted begin of the
  client or network at its limit leaves the window, and 503 `ChallengeLockBusy` with `retryAfter` 2 when the challenge
  lock is busy); without a public client address it is not counted. The answer is exactly `{ "kdf": { ... } }`.
- `POST /v1/wallet/email/register`: `{ email, kdf, loginProof, confirmPublicKey, walletName? }` -> 200
  `{ token, accountId }`, the answer of `register/finish`. Creates the account (seed protection `password`) and its row
  (with the confirmation key) in one transaction and opens a
  session there; the device then stores its seed with `POST /v1/wallet/seed`, as a password wallet does. 409
  `EmailTaken` when an account has the address (however it is written), and nothing is created. `walletName` is
  optional, 1 to 64 characters without control characters (400 `WalletNameInvalid`); this service stores no wallet name,
  so it is only checked (the device keeps the name). The plaintext guard of section "Password wallet" runs on the raw
  body first (400 `PlaintextSecretRefused`), on every field but `email`: the address is only the input of its HMAC and
  holds no white space, and a valid address of many dotted parts (such as
  `jean.pierre.de.la.fontaine@mail.informatik.uni.example.ac.co.uk`) would otherwise read as recovery words. A
  `walletName` that looks like recovery words is refused with 400 `PlaintextSecretRefused`, as on the other wallet-name
  routes. The route has the budget of `register/finish` and shares it (10 per client and
  hour, charged before the body is checked; 100 accounts per network and hour, charged only by a registration that
  creates its account; 429 `RegistrationRateLimited` with `retryAfter` until the oldest counted registration leaves
  the hour). The status is 200, as for `register/finish`.
- `POST /v1/wallet/email/login`: `{ email, loginProof, confirmPublicKey? }` -> 200 `{ token, accountId }`, the answer of
  `authenticate/finish`. The optional `confirmPublicKey` (400 `ConfirmPublicKeyInvalid` when malformed, checked before the proof
  and not counted as a failure) is stored only while the account has no confirmation key (one registered before the
  key existed), in the transaction that opens the session after the proof matched; an existing key is never replaced
  here, only by `POST /v1/wallet/email/password`. A wrong proof and an address no account has answer the same 401 `EmailLoginFailed` after the
  same work: one transaction with one indexed read, one HMAC and one constant-time comparison (with a random stand-in
  when there is no row). The proof is compared with the row read `FOR SHARE` (`FOR NO KEY UPDATE` when the request carries
  `confirmPublicKey`, which may write the row, so two such sign-ins wait for each other instead of deadlocking) in the
  transaction that opens the session,
  so a sign-in with the old proof never outlives a concurrent password change: when the change commits first the old
  proof fails (401 `EmailLoginFailed`), and when the sign-in commits first the change ends its session.
  Each failure counts in the sign-in bucket, against the address (under its `email_key`, whether an account has it or
  not) and against the client: while the address holds 10 failures, or the client 20, within the last 15 minutes, every
  further sign-in, also with the right proof, answers 429 `EmailLoginRateLimited` with `Retry-After` (seconds until the
  oldest counted failure leaves the window) before the proof is checked. Without a public client address only the
  address counts. The bucket is checked again, compared and counted without a pause in between, so parallel wrong
  proofs get no more guesses than sequential ones. The sign-in bucket holds sign-ins only: anyone who knows the address
  can fill it, so it never holds a password change or a transaction confirmation of an open session (they have the
  session bucket of `password` below). The windows are kept in the memory of each instance (at most 100,000 addresses,
  clients and sessions each, the least recently used dropped beyond). A malformed address or proof (400) counts nothing.
- `POST /v1/wallet/email/password` (session): `{ loginProof, kdf, newLoginProof, newConfirmPublicKey, slots: [{ secretId,
slot }] }` -> 200 `{ slots: [{ secretId, slot }] }`, the password change of an e-mail account. Its step-up is the current
  login proof instead of a passkey assertion. `slots` follows the rules of `POST /v1/wallet/seed/password`: one new
  passphrase slot for every secret of the account that has one, 1 to 41 entries. `kdf`, `newLoginProof` and
  `newConfirmPublicKey` are the parameters, the proof and the confirmation public key of the new password; the key is
  replaced with the verifier in the same transaction. In one transaction under the account's lock: the current proof is checked against the
  stored verifier (401 `EmailLoginFailed`), every passphrase slot is replaced (409 `PassphraseSlotsMismatch` when the
  request does not name exactly the secrets with a passphrase slot, 409 `EncryptedSecretIdTaken`), `verifier` and
  `auth_kdf` are replaced, and every other session of the account ends (its reload secret erased); the session of the
  request stays. Anything refused changes nothing. 409 `EmailAccountRequired` for an account without e-mail login
  (it changes its password with `POST /v1/wallet/seed/password`). It is one of the writes of the wallet seed's budget
  (429 `WalletSeedRateLimited` with `Retry-After`, section "Password wallet"), and the plaintext guard runs on its raw
  body. A wrong current proof counts in the session bucket, per account and session (the session of the request), which
  it shares with the wrong signatures of the transaction confirmation (section "Transaction confirmation"): while the
  session holds 10 such failures within the last 15 minutes, every further password change and confirmation of that
  session, also with the right proof or signature, answers 429 `EmailLoginRateLimited` with `Retry-After`. Only a
  holder of that session fills it: failed sign-ins never do, and it holds neither the sign-in of the address nor another
  session. It is checked before the transaction and again under the row lock right before the comparison, without a
  pause between check, comparison and count.

Sessions are the `wallet_session` rows of every sign-in (described with the passkey sessions above): logout, expiry, the reload
secret, every account route (seed, imported seeds, wallets, Bitcoin, portfolio, history) and the DFX sign-in by wallet
signature work unchanged, since none of them reads a passkey. An e-mail session follows the idle limit of section
"Reload secret" like a passkey session: after it, a page reload needs a new `POST /v1/wallet/email/login`. `GET /v1/wallet/credentials` answers `[]` for an e-mail
account. The passkey routes of an account do not apply to it: `revoke/begin` and `seed/password/begin` answer 404
`PasskeyCredentialNotFound` (the account has no active passkey), `revoke/finish` and `seed/password` 404
`PasskeyCredentialNotFound` for any assertion.

Errors, in the order they are checked: 403 `WalletFeatureDisabled`; on `password` 401 `SessionRequired` or
`SessionInvalid`; 400 `BadRequest` (a field of the wrong JSON type); on `register` 503 `EmailLoginNotConfigured`; on
`password` 429 `WalletSeedRateLimited`; on `register` and `password` 400 `PlaintextSecretRefused`; on the other routes
503 `EmailLoginNotConfigured` (without the two secrets); on `register` 429 `RegistrationRateLimited`; the values (400
`EmailInvalid`, `EncryptedSecretInvalid`, `KdfParametersTooWeak`, `LoginProofInvalid`, `ConfirmPublicKeyInvalid`,
`WalletNameInvalid`); on
`prelogin` 429 `ChallengeRateLimited` and 503 `ChallengeLockBusy`; on `password` 409 `EmailAccountRequired`; on `login`
and `password` 429 `EmailLoginRateLimited`, then 401 `EmailLoginFailed`; on `register` 409 `EmailTaken`; on `password`
409 `PassphraseSlotsMismatch` and `EncryptedSecretIdTaken`.

### Transaction confirmation

Owner decisions of 15.12.2026, in the contract of DFXswiss/wallet-api#176 (feature `transactionPasskeyConfirmation`;
its README, "Transaction confirmation", paragraph "E-mail accounts"): where the wallet asks a passkey account for a
passkey to confirm a payment, an e-mail account, which has no passkey, confirms with its wallet password, one time and
bound to the one transaction like the passkey form. #176 decides which payment is confirmed (`digest`, the 32-byte
digest of its blockchain, prepareId and txid), the account and session, when it is checked, and that the
confirmation is used up in the database transaction that queues the payment; it prescribes no algorithm. This service
owns the rest: the key and its storage (`confirm_public_key`, `confirm_key_version`), the algorithm (Ed25519), the
signed message, the challenge and its purpose, and the throttle of wrong signatures. Opening the wallet needs no
server: the device opens its seed with the password, as a password wallet does.

The device derives the Ed25519 confirmation key from the password (section "Keys") and signs the UTF-8 text
`dfx-wallet-email-transaction-confirmation:v1`, a line feed, then the 64 bytes of the challenge; the challenge holds
the digest, so the signature covers the challenge and the digest. This service verifies it with Node's own crypto
(`crypto.verify` with the stored Ed25519 public key, `verifyEmailConfirmationSignature` of
`src/email-login/email-confirmation.ts`) and adds no library.

`EmailConfirmations` (`src/email-login/email-confirmation.ts`, provided and exported by `EmailLoginModule`) implements
#176's `PasswordConfirmations`:

- `isPasswordAccount(walletAccountId)`: true only for an account with an e-mail login row that has never had a passkey
  credential, not even a revoked one; decided from the database, whatever the switches say.
- `beginConfirmation({ accountId, sessionKey, client, digest })`, in `confirm/begin` after #176 checked the prepared
  payment: stores the challenge, 32 random bytes followed by `digest`, as a `passkey_challenge` row of purpose
  `password-confirm`, bound to the account and the session, as long as `transactionConfirmationSeconds` of
  `walletLifetimes` says (5 minutes), single use, with the limits of a revoke
  challenge under its own purpose (5 live per session, the oldest replaced; 20 per account and client; 100 per account
  and network). It answers `{ challengeId, challenge, keyParameters }` with `keyParameters` =
  `{ kdf, algorithm: "Ed25519", keyInfo: "dfx-wallet-email-confirm-v1" }` (`kdf` the account's `auth_kdf` in canonical
  order), so the device needs no prelogin after a reload or on another device. Refusals: 409 `ConfirmationKeyMissing`
  (catalog: "Please sign in again to confirm payments.") for an account without a public key, 409
  `EmailAccountRequired` for an account that is no e-mail account, 429 `ChallengeRateLimited`, 503 `ChallengeLockBusy`
  with `retryAfter` 2. It reads neither `emailPasswordLogin` nor `passwordWallet`: an existing e-mail account keeps
  confirming its payments while either switch is off, so switching `emailPasswordLogin` off never strands its coins.
  While `passwordWallet` is off its seed routes answer 403 `WalletFeatureDisabled` like those of every password wallet,
  so it cannot load its seed and reaches its coins only with its recovery words.
- `verifyConfirmation({ accountId, sessionKey, challengeId, digest, signature, client? })`, in submit before the spend
  lock with the submit's `confirmation: { challengeId, signature }`: every refusal is 400
  `TransactionConfirmationInvalid` (a `challengeId` that is no UUID; no e-mail account or no key; no
  unused, unexpired `password-confirm` challenge of this account and session that ends with exactly `digest`, none of
  these counted; a signature that is not 64 bytes of canonical base64url or does not verify, counted in the session
  bucket of the account and session, shared with the current proof of `POST /v1/wallet/email/password`). While that
  bucket holds the session (10 failures in 15 minutes): 429 `EmailLoginRateLimited` with `retryAfter`, checked before
  the challenge is read and again right before the signature is verified, without a pause between check, verification
  and count. Failed sign-ins of the address never hold it. `client` is not used. Nothing is used up; the answer is #176's `VerifiedPasswordConfirmation` with the challenge and the
  key added.
- `useConfirmation(runner, confirmed)`, under the spend lock right before the payment is queued, with the runner of
  that transaction: deletes the challenge there, only while `confirm_public_key` is still the key that verified (read
  `FOR SHARE`; a password change in progress makes it wait and then refuse), so a payment refused later rolls the use
  back and a parallel submit cannot use it twice; 400 `TransactionConfirmationInvalid` when it is gone.

`EmailConfirmations` imports `PasswordConfirmations`, `VerifiedPasswordConfirmation` and `QueryRunnerLike` from
`src/bitcoin/transaction-confirmations.ts`; `EmailLoginModule` provides
`{ provide: PASSWORD_CONFIRMATIONS, useExisting: EmailConfirmations }` with the token of that file and exports it, and
`BitcoinModule` imports `EmailLoginModule`, so `TransactionConfirmations` checks an e-mail account with it
(`test/send/confirmation-wiring.db-spec.ts`). `test/send/email-confirmation.http.db-spec.ts` covers it on Postgres over
the whole service: an e-mail account's payment queued with the signature of its key over its challenge, refused with a
wrong key, a signature of another payment's challenge, a used or expired challenge, another session and a
passkey-shaped answer; a passkey account refused with a signature.

An account registered before its key existed (`confirm_public_key` null, a development row) sends `confirmPublicKey`
with its next `POST /v1/wallet/email/login`; it is stored only after the proof matched and only while the column is
empty. A registration always sets the key and a password change replaces it with the verifier (`newConfirmPublicKey`).

### Threat model

- A copy of the server or the database holds no password, no key and no address in clear. With the database alone an
  attacker cannot test guesses against `verifier` (an HMAC under a server secret) but can against the passphrase slot
  of the seed, at the cost of Argon2id, exactly as for the password wallet today.
- A stolen login proof or session gives the ciphertext, not the seed: guessing the password stays offline at the cost
  of Argon2id, as for a stolen password-wallet session.
- Online guessing: one uniform 401 and the sign-in bucket per address and per client; the Argon2id cost of each
  guess lies on the guesser's device. Parallel attempts get no more guesses than sequential ones. Residual: the
  buckets are per instance, so N instances allow N times the failures, and whoever knows an address can hold its
  sign-in for 15 minutes at a time with 10 wrong proofs (from any clients). The owner's open sessions are not touched
  by that: their password change and their transaction confirmation count in the session bucket, which only a holder of
  the session fills.
- A stolen session guesses the password through the step-up of `password` or a confirmation signature at most 10 times
  per 15 minutes per instance (the session bucket); it cannot hold the owner's other sessions or the sign-in.
- Enumeration: `prelogin` answers stand-in parameters for an unknown address, the failures of unknown addresses count
  like those of accounts, and `login` answers both alike. Residual: `register` answers 409 `EmailTaken` for a known
  address (limited like `register/finish`); an account registered with other parameters than the defaults, and the
  salt of an account that changed its password, differ from what an unknown address gets over time.
- A password can be phished, a passkey not: the seed protection equals the password wallet's, the assurance of the
  sign-in is lower (the owner's order of 15.12.2026).
- Transaction confirmation (section above): a copy of the database gives `confirm_public_key`, a public key: like the
  passphrase slot it is a target for guessing the password offline at the cost of Argon2id, and it cannot confirm a
  payment, which needs the private key. A stolen session cannot send: a payment needs a signature of the password's
  key. An intercepted signature is useless: it signs one challenge of one session for one payment, used up when that
  payment is queued. A wrong signature counts in the session bucket of its session. Whoever knows the password (and holds
  a session) can confirm, as they can sign in; a password can be phished, a passkey not.

### Out of scope

Verifying the address and any mail (this service sends no mail), a password reset (a lost password is recovered only
with the recovery words), changing the address, adding a passkey to an e-mail account or an address to a passkey
account, OPAQUE, and any link to an account of the DFX API with the same address: the wallet's e-mail account is an
account of this service only.

## Live events

`GET /v1/wallet/events` (feature `liveUpdates`, section "Features") tells the open wallet within about a second that
something of its account changed, so it reloads that part at once instead of polling. It needs a session in the
`Authorization: Bearer` header, like the account routes; a token in the URL is not read. Before the stream starts it
answers like every other route, as JSON: 403 `WalletFeatureDisabled` while the feature is off (before the session
check), 401 `SessionRequired` or `SessionInvalid`, and 503 `LiveEventsBusy` when the process holds its maximum of open
streams (2000). Then it answers 200 with `Content-Type: text/event-stream; charset=utf-8`,
`Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`, sends the headers and
the first event at once, and keeps the stream open:

```text
event: ready
data: {}

event: changed
data: {"kinds":["chain","portfolio"]}

event: assets
data: {"price":["BTC","ETH","test:BTC"],"history":["ETH"]}

: hb
```

- `ready` comes first and again whenever notifications may have been lost (the server's database listener connected,
  also for the first time, or was reconnected; a listening connection that answers no `SELECT 1` within 10 seconds,
  sent every 30 seconds, counts as lost, and an attempt to connect without an answer within 10 seconds is given up and
  repeated): the client reloads everything on every `ready`. There is no replay of past
  events.
- `changed` names what changed, a subset of `chain` (a transaction of an address of the account seen in the mempool,
  confirmed, replaced or dropped, a balance, the end of an address sync, an outgoing payment queued or moved to another
  status, a wallet that comes or goes, addresses added to an `xpub` wallet, the binding of a device account, a payment of
  it that is prepared, a prepared payment that ends before its time; while `evm` is on also a payment of an EVM network whose estimate ended, that was released or ended before its time, that is queued or that has another state
  or block, and of the EVM address of the account, on any network: a balance or its open difference, a
  transfer that is new, changed or gone, a transaction that left its block or is in one again or whose fee is known only
  now or not anymore, the end of the first sync, a history that is complete or read again, a token that cannot be read
  or can again; on the live path of Waystone whatever changes the answer of `live/account`: the address, an output, a
  payment, the welcome grant, a faucet request, or the status or height of the node; the return of that node reaches
  every account, also one without an address there, which then registers it), `history` (the merged history and the DFX
  link), `fiat` (the fiat balances and their movements), and
  `portfolio` (the pre-computed portfolio). It carries no amount, address, txid, or other id; the client reads the
  data from the usual routes. The changes of one account within 100 ms come as one `changed`.
- `assets` names the assets whose answer of the price (`price`) or price history (`history`) route changed, by asset key
  (section "Prices of the assets"): because a new one was stored, because time alone made it `stale` or `unknown`,
  which this service tells at that instant, or because it is `known` again. Prices are the same for every account, so every open stream gets it, those
  of 100 ms in one event. It carries no price; the client reads the routes of the assets it shows and ignores the other
  keys ([docs/asset-prices.md](docs/asset-prices.md), "Live event").
- The kind `deuroFrankencoin` is a further one. It belongs to no account, so every open
  stream gets it: the reserve, the supply or the price of FPS changed, a rate of the dEURO savings or its pending
  change, or the state is fresh again after more than 60 seconds. An app that shows a quote or the rates reads them
  again (sections "Exchange of ZCHF, FPS and WFPS" and "dEURO savings"); any other ignores it. A new block that changes
  none of them sends nothing. The streams of one account get it as well when a reload was accepted for it and when that
  reload has ended; the progress tells which (section "Reload of the contract state"). They also get it when what the
  contracts hold of the account's EVM address changed: an allowance, whether or since when FPS can be redeemed, or its
  savings; no route answers these yet. While the feature `dEUROFrankencoin`, the network `Ethereum` or the family `evm` is
  off in this service, no stream gets the kind, whatever the sync service stores.
- The kind `evmHead` belongs to no account either, so every open stream gets it, also that of an account without an EVM
  address: an EVM network has another newest block, or its fees have another value. It says that `confirmations` and
  `GET fees` of the section "EVM networks" may have changed, and nothing of a Bitcoin network; it names no network. It
  comes up to twice a second per network. While the family `evm` or every one of its networks is off in this service, no
  stream gets it. A client that does not know the kind ignores it.
- The kind `contacts` tells the streams of one account that its contact book changed (section "Contacts"): a contact or
  an address of one was added, changed or deleted, on this device or another one. It carries no name, no address and no
  id of a contact; the client reads `GET /v1/wallet/contacts` again. A write that was refused sends nothing.
- The kind `swapAssets` is another one that belongs to no account (feature `dfxSwap`), so every open stream gets it: the
  list behind `GET /v1/wallet/swap/assets` changed (an asset was added or removed, or its network, name, contract
  address, `buyable` or `sellable` changed), was read for the first time, or is fresh again after it was older than 60
  minutes and the route offered nothing. An app that shows what can be swapped reads the route again (section "Swap");
  any other ignores it. A read of the sync service that changes nothing sends nothing, and neither does the moment a
  list turns 60 minutes old, which no write marks: `updated` of the route tells the app when that is.
- The kind `assetReload` belongs to one account: a reload of an asset was accepted for it, or has ended. The app reads the
  progress of the reload it shows (section "Prices of the assets"); it also does so after `ready`. What the reload found
  new comes as `assets`.
- The kind `balanceReload` belongs to one account: a reload of its balances was accepted, or has ended; the progress tells
  which (section "Reload of the balances"). An app that shows the reload as running reads the progress again; any other
  ignores it.
- Spark (feature `spark`) sends no notification to the streams yet: a change of `spark_wallet_state`, `spark_payment`,
  `spark_send_request`, or `spark_receive_request` (written by the Spark sync, `src/sync/spark/spark-store.ts`) reaches
  no stream, so a client that shows Spark data still reloads it by itself.
- `: hb` is a comment every 15 seconds, so proxies keep the connection; each heartbeat also checks the session.
- The server ends a stream after 30 minutes, as soon as a heartbeat finds its session ended (sign-out, passkey
  revocation) or expired, when its reader stops reading, and when one account opens a sixth stream (the oldest of its
  five ends). The client then opens a new one, which starts with `ready`.

How it works: the triggers of the migration `1799210000000-LiveAccountEvents` send
`NOTIFY wallet_account_changed, '<account id>:<kinds>'` in the same database transaction that changes a row the wallet
shows (except the Spark tables, above), so a notification arrives exactly when the change is committed. The chain triggers sit on the row of a watched
address, which the sync service updates in the transaction of every address sync, also of a mempool transaction that
its Electrum subscription reported; a filter in the database lets only a change of its status, balances, Electrum
status or sync time through. The other triggers sit on `btc_outgoing_transaction`, `wallet_history_entry`, `dfx_link`,
`fiat_balance`, `fiat_balance_movement`, `fiat_sync_state`, `portfolio_account`, and `portfolio_holding`, each
filtered to the columns the wallet shows. The migration `1799470000000-DeviceAccounts` adds those on `account_wallet`,
`account_wallet_binding`, `account_wallet_address`, and `bitcoin_prepared_payment`. Postgres sends equal notifications of
one transaction once, and none of a transaction that rolls back. For the EVM networks (family `evm`) the migration `1799541600000-EvmAccounts`
puts triggers of the same kind on `evm_address`, `evm_balance`, `evm_transfer`, and `evm_transaction`: they send `chain`
to every account that has the address, and the app reads the routes of section "EVM networks" again. Those of
`1799580060000-EvmPayments` on `evm_prepared_payment` send it to the account of the payment, those on
`evm_outgoing_transaction` to every account that has the address of the payment. The migration
`1799557300000-EvmLiveHeads` adds some on `evm_address`, which send `chain` for the end of a comparison the user asked
for and for a history that is complete again after a reorg, and those on `evm_chain_head` and `evm_fee`, which send `*:evmHead` for another block and for other fees: one
notification per write, whatever number of accounts there is, and no table is read for it.
Those of the migration `1799553700000-DeuroFrankencoinState` sit on
`frankencoin_state` and `deuro_savings_state` and send `*:deuroFrankencoin`: `*` stands for every account and may name
only `deuroFrankencoin`, `swapAssets`, `evmHead` and `chain`, else the whole payload is ignored. Those of `1799555000000-DeuroFrankencoinReload`
sit on `deuro_frankencoin_reload` and name the account that asked, and so do those of `1799561600000-BalanceReload` on
`balance_reload`, with the kind `balanceReload`. Those of `1799561200000-DeuroFrankencoinAccount` sit
on `deuro_frankencoin_account` and `deuro_savings_account` and name every account that has the address. Those of the
migration `1799561961000-WaystoneRulesVersion` sit on the Waystone tables (`waystone_live_address`, `waystone_payment`,
`waystone_grant`, `waystone_faucet_request`, `waystone_utxo`, `waystone_incoming`, `waystone_node_state`); a new height
of the node goes to every account with a live address of its rules generation. When the node becomes usable or stops
being it, `*:chain` goes to every open stream, so a wallet whose registration was refused meanwhile, which has no such
address yet, registers at once. While the network `Waystone` or its feature `waystoneRegtest` is off in this service, no
stream gets a `chain` of `*`, whatever the sync service stores. Those of the
migration `1799512000000-DfxSwap` sit on `wallet_history_swap_entry`, the history with the swaps (section "A swap in the
history"), and send `history` like those of `wallet_history_entry` (a match that replaces both sends one notification),
and on `dfx_swap_asset` and `dfx_swap_asset_state`, where they send `*:swapAssets`. Those of
`1799561300000-ContactLiveEvents` sit on `wallet_contact` and `wallet_contact_address` and send `contacts` to the
account of the contact for every row that is written or deleted. Those of
`1799561400000-WaystoneAddressScan` send `chain` to the accounts with a live address of the Waystone test network
whenever `balanceStale` of `GET /v1/wallet/waystone/regtest/live/account` changes by a run of the sync service: its
trigger sits on the row `waystone.utxos` of `sync_job_state` (how the last scan of the live addresses ended) and names
every account with a live address, and its functions `waystone_scan_covered` and `waystone_scan_uncovered` name the
account of an address a scan read for the first time or had to leave out. The state of the node is told by the trigger
of `1799561961000-WaystoneRulesVersion` on `waystone_node_state`. A scan or a check that ends as the one before sends nothing.
Each process of wallet-api holds one
`LISTEN` connection for this channel, taken from its own database pool (it reads nothing but its database,
docs/architecture-rule.md), and hands each notification to the open streams of that account only, one of `*` to all. The
waiting `GET /v1/wallet/spark/send/:id` have a channel and a connection of their own (section "Spark sends", "Waiting
for a change"): its payloads name a send or a session, which no stream gets, and it does not depend on `liveUpdates`.
The triggers of the migration `1799535000000-AssetPrice` on `price_quote`, `price_point` and `price_contract_quote` send
`asset:<price|history>:<asset key>` on the same channel, which goes to every open stream, and
`asset:synced:<asset key>[,<asset key>]`, which goes to none and lets each process compare the stored times with what it
last told. Those of the migration `1799561500000-AssetReload` sit on `asset_reload` and send `assetReload` to the account
that asked. While a stream is open, each
process also waits for the next instant at which a stored price or history grows too old, and sends the same event then
([docs/asset-prices.md](docs/asset-prices.md), "Live event").

This stream is the open connection to the app that the hard rule asks for
([CONTRIBUTING.md](CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)): what the
user sees has to change in the open app in under one second. Data the user sees that sends no notification, as named
above for Spark, is a defect against that rule; a client that reloads by itself at an interval does not repair it.

## Database

The schema belongs to this service. Run migrations before starting a deployed instance:

```sh
npm run typeorm -- migration:run
```

One runner of a database runs migrations at a time: instances that start together wait for each other, and the later
one finds nothing pending (docs/sync-service.md, "One migration run at a time").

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

The branches follow the A38 method, chapters
[Branch flow](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#branch-flow) and
[Ready and who merges](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#ready-and-who-merges), each branch
deploying only its own environment. The release automation of this repository is `auto-release-pr.yaml`
(CONTRIBUTING.md, "Branch flow and deployments").

- `develop` is the integration branch.
- `staging` is the pre-production line; a push to `staging` builds `stg`.
- `main` is the release line. A push to `main` creates `develop` and `staging` when they are absent.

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
branch publishes the tag `stg`, and `main` publishes the tag `latest`. Publishing `latest` is no production rollout:
Production is rolled out only after two valid approvals from whitelisted keys, and no tool for these
approvals exists yet (CONTRIBUTING.md, "Production rollout"). `staging` moves only through the release pull
request from `develop` and never follows `main` (CONTRIBUTING.md, "Branch flow and deployments"). Every run pushes the
commit SHA tag; each run points the channel tag at the image of the
branch's current head once that image exists;
a manual run publishes only from the channel's own branch. The publishing jobs run in the GitHub environments
`development`, `staging` and `production`. These protect the release secrets only once the settings in
[docs/release-image.md](docs/release-image.md), "GitHub settings of the release workflows", are applied: the
environments with their branch policy and secrets, the repository secrets deleted, separate credentials per
environment and branch protection by an admin of this repository, and the check of `image-published` per tag by the owner
of the repository in `DISPATCH_REPO`; until then the
`environment:` lines alone protect nothing. Separate credentials keep the `staging` and `development` jobs from
writing `latest` only once `stg` and `beta` are published to repositories of their own; until then that residual
stays. The image is built for
linux/arm64 only. The workflows of `develop` and `staging` also publish the EVM simulator, an image of its own under the
tags `evm-simulator-beta` and `evm-simulator-stg` ([docs/sync-service.md](docs/sync-service.md), "EVM simulator");
Production never builds it.
The container runs the application's own configuration check before the migrations, then listens. A
failed check or migration does not listen. Started with the command `sync`, the same image runs the sync service
instead ([docs/sync-service.md](docs/sync-service.md)): no migrations, no API, health and metrics on port 3001.

## Breez SDK key

This service does not read `WALLET_BREEZ_API_KEY`. Wallet API configuration stays the required and optional
lists above.
